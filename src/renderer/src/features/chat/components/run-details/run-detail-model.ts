import {
	type DurationUnit,
	type WithParams,
	currentLocale,
	formatCompactDuration,
	formatDate,
	formatDurationParts,
	formatDurationUnit,
	formatTime,
	t,
} from "@shared/i18n";
import type {
	TranscriptRecord,
	TranscriptState,
} from "../../canonical/transcript-reducer";
import type {
	WorkingActivity,
	WorkingLineState,
} from "../../canonical/working-line-model";

/**: the arithmetic behind the header popover.
 *
 * Ported from the TUI's dock panels, which are the reference implementation for
 * both data models. Source of truth: `local_operator/tui/widgets/subagent_panel.py`
 * (roster rank, row grammar, the omission rule) and
 * `local_operator/tui/widgets/todo_panel.py` (phased plan, the luminance-plus-a-word
 * encoding, the row budget). Pure functions, no React and no DOM, so the rules
 * that have a right answer can be asserted against the Python semantics they
 * mirror — `scripts/run-detail-model.test.mjs` bundles and exercises them.
 *
 * Why port the rules at all rather than invent web-native ones: the desktop
 * surface is a second view of the same wire state (`CanonicalFrontendState.jobs`
 * and `.todos`), and a user who has learned to read the roster in the terminal
 * must not have to learn it again in the app. Which fact lands where, and which
 * fact is dropped first when there is no room, stay identical; the medium does
 * not.
 *
 * ## The one rule everything else hangs off
 *
 * **A number that is unknown is omitted, never zeroed.** `subagent_panel.py:429-450`
 * gives the reason: a child whose provider has not reported usage has no cost,
 * and `$0.0000` on a row that has spent money reads as "this was free". So every
 * optional figure here is `null` rather than `0`, and the row drops the segment.
 *
 * ## Unknown wire fields
 *
 * The wire is `Array<Record<string, unknown>>` on both lists — a runtime older
 * or newer than this renderer is normal, and `JobState`/`TodoPhaseState` both
 * carry `extra='allow'`. So every read is defensive: a missing field degrades to
 * an omitted segment or a named fallback, never to a crash or a confident zero.
 */

/* ------------------------------------------------------------------ */
/* Vocabulary                                                          */
/* ------------------------------------------------------------------ */

/**
 * The states a child row can render, enumerated from the WORDS THE WIRE CAN
 * CARRY rather than from `subagent_panel.status_glyph`'s table — which answers
 * a different question and is one branch short of this one.
 *
 * There are two producers of `frontend.jobs` rows, and the second is why this
 * list is longer than `JobState.status`:
 *
 * - The execution ledgers: `JobState.status` is
 *   `running|completed|failed|cancelled|interrupted`
 *   (`harness/jobs.py:215`, `session/frontend_state.py:1279-1291`) plus the
 *   `queued` flag.
 * - The DURABLE GRAPH, for the cold-restart case: `frontend_state._jobs`
 *   appends one `JobState` per `SubagentNode` whose id is not already in the
 *   live rows, with `status=getattr(node, "status", "gone")`, and
 *   `SubagentNode.status` is `SubagentComms._describe(record, now).status`
 *   (`harness/comms.py:793`) — the roster vocabulary `_describe` derives
 *   (`comms.py:1207-1345`):
 *   `pausing|paused|running|queued|starting|completed|failed|cancelled|interrupted|gone`.
 *   The `ChildInfo.status` docstring (`comms.py:288-299`) enumerates nine of
 *   those and omits `interrupted`, which reaches a row from a restored outcome
 *   and from `JobStatus` — `harness/jobs.py:205-215` documents it as
 *   RESTORE-only, so it is in this union on the same authority as `paused`. A
 *   nested child is exactly one whose job row never reaches the root's sidecar,
 *   so this is the branch that materialises them.
 *
 * So the words that can arrive here are `running`, `queued`, `starting`,
 * `pausing`, `paused`, `completed`, `failed`, `cancelled`, `interrupted` and
 * `gone`, and `foldStatus` below folds every one of them explicitly. `paused`
 * is in that list from the restored path and NOT from a live pause: a live
 * pause is mechanically a cancel and still arrives as `cancelled`.
 *
 * The two remaining states are this model's own, for words it has not been
 * taught: `gone` is the graph's own word for a row swept without an outcome,
 * and `unknown` is what a word from a runtime this renderer has never seen
 * becomes. **Neither is `done`** — see `foldStatus` for why that rule is worth
 * the extra mark.
 */
export type ChildStatus =
	| "running"
	| "queued"
	| "paused"
	| "interrupted"
	| "done"
	| "cancelled"
	| "gone"
	| "unknown"
	| "failed";

/**
 * The statuses that mean "this child has not settled", which is what §3.3's
 * visibility rule and the roster's rank both turn on.
 *
 * `paused` is one of them, and it is reachable: a restored record whose child
 * was paused before the process ended comes back through the durable-graph
 * branch with the word `paused` (`_ChildRecord.paused` outranks the recorded
 * outcome in `_describe`, and `record_outcome` deliberately does not clear the
 * flag). A row the user parked to come back to is open work — excluding it
 * would let a restored pause hide the trigger and render the child as a settled
 * green check, which is the defect this membership fixes.
 *
 * A LIVE pause still arrives as `cancelled` and is still indistinguishable
 * from a cancel: nothing publishes `_ChildRecord.paused` onto the job row or
 * the desktop frontend, and §10 records that follow-up with the mechanism the
 * harness actually allows.
 */
export const OPEN_CHILD_STATUSES = ["running", "queued", "paused"] as const;

/**
 * The three states a row can be in and still be OPEN work — the mark's own union.
 *
 * It is DERIVED from the list above rather than written beside it, and that is
 * the point of the double assertion: `ActivityTally.mark` and the clause's table
 * lookup are both over this type, so the word a chip prints is a total lookup with
 * no fallback arm to be unreachable (agent review round 2, n2).
 */
export type OpenChildStatus = (typeof OPEN_CHILD_STATUSES)[number];

/** Whether a folded state is one of the three open ones. */
export const isOpenChildStatus = (
	status: ChildStatus,
): status is OpenChildStatus =>
	OPEN_CHILD_STATUSES.some((open) => open === status);

/** Every to-do state the panel draws, from the TUI's `STATUS_MARKS` (`:177`). */
export type TodoItemStatus = "pending" | "done" | "dropped" | "blocked";

/** The to-do states that are still asking for something (`todo_panel.py:283-284`). */
export const OPEN_TODO_STATUSES: readonly TodoItemStatus[] = [
	"pending",
	"blocked",
];

/**
 * The band's roster vocabulary, in its own words (`status_glyph:371-391`), for
 * every state that HAS a word of its own.
 *
 * `unknown` is deliberately not a key: that state's word is the wire's, not this
 * table's, so a fixed entry here would be a word the model invented for a status
 * it has just said it does not know (`SubagentRow.stateWord`). `satisfies` keeps
 * the completeness check that the `Record` would have given, so adding a state
 * without a word is still a compile error.
 */
const CHILD_STATE_WORD = {
	running: "running",
	queued: "queued",
	paused: "paused",
	interrupted: "interrupted",
	done: "done",
	cancelled: "cancelled",
	gone: "gone",
	failed: "failed",
} as const satisfies Record<Exclude<ChildStatus, "unknown">, string>;

/**
 * The DISPLAY spelling of a row's `stateWord`, keyed at render time.
 *
 * `CHILD_STATE_WORD` above stays English on purpose: its values are the
 * model's CODES — grouped on (`subagentTally`), compared against the wire's
 * own word (`unrecognisedStateWord`) and pinned by the TUI-parity tests — so
 * translating them in the table would change what the model compares. Every
 * surface that PAINTS a state word goes through `stateWordLabel` instead; a
 * word this table does not know is the wire's own and is shown as sent.
 */
const STATE_WORD_KEY = {
	running: "ui.chat.run_details.state.running",
	queued: "ui.chat.run_details.state.queued",
	paused: "ui.chat.run_details.state.paused",
	interrupted: "ui.chat.run_details.state.interrupted",
	done: "ui.chat.run_details.state.done",
	cancelled: "ui.chat.run_details.state.cancelled",
	gone: "ui.chat.run_details.state.gone",
	failed: "ui.chat.run_details.state.failed",
	"cancelled before it started":
		"ui.chat.run_details.state.cancelled_before_start",
} as const satisfies Record<string, WithParams>;

/** `{count} <state>` per known word: a full phrase each, so ru/hi can agree. */
const STATE_TALLY_KEY = {
	running: "ui.chat.run_details.tally.running",
	queued: "ui.chat.run_details.tally.queued",
	paused: "ui.chat.run_details.tally.paused",
	interrupted: "ui.chat.run_details.tally.interrupted",
	done: "ui.chat.run_details.tally.done",
	cancelled: "ui.chat.run_details.tally.cancelled",
	gone: "ui.chat.run_details.tally.gone",
	failed: "ui.chat.run_details.tally.failed",
	"cancelled before it started":
		"ui.chat.run_details.tally.cancelled_before_start",
} as const satisfies Record<string, WithParams>;

/**
 * Which list a state word or tally is painted in: the Subagents roster or the
 * Jobs section.
 *
 * Both lists draw the SAME row (`SubagentRowBody`) over the same `SubagentRow`
 * and the same state vocabulary, and the row itself does not know which list it
 * is in — so the caller says. English reads identically for both, but in a
 * gendered language the participle agrees with the noun the row stands for (fr
 * « 2 sous-agents annulés » vs « 2 tâches annulées »), and one catalogue string
 * cannot do both. Every `state.*` / `tally.*` key therefore carries a
 * `{kind, select, subagent {…} job {…} other {…}}` argument instead of a
 * duplicated `tally.job.*` family: one key per fact keeps the TUI-parity tables
 * above single, and a locale that needs no agreement writes one arm three times
 * (i18n audit FR-W2-1).
 */
export type RunRowKind = "subagent" | "job";

const isKnownStateWord = (word: string): word is keyof typeof STATE_WORD_KEY =>
	Object.prototype.hasOwnProperty.call(STATE_WORD_KEY, word);

/** A row's state word as painted: localized when known, the wire's otherwise. */
export const stateWordLabel = (word: string, kind: RunRowKind): string =>
	isKnownStateWord(word) ? t(STATE_WORD_KEY[word], { kind }) : word;

/** `3 running` / `1 reticulating`: a count of rows sharing one state word. */
const stateTally = (count: number, word: string, kind: RunRowKind): string =>
	isKnownStateWord(word)
		? t(STATE_TALLY_KEY[word], { count, kind })
		: t("ui.chat.run_details.tally.unrecognised", { count, word });

/**
 * The runtime's own stamp for a job cancelled BEFORE its runner was entered.
 *
 * `harness/jobs.py`'s `CANCELLED_BEFORE_START`, written by `cancel()` at
 * `:1166-1167` when `started_at is None`, and it rides `result_text` — but it
 * is NOT a result. It is a state word the manager stamps on the row so the one
 * fact the cancellation destroys (that the child never ran, and so burned
 * nothing) survives on every settled surface. The TUI spends it as the page
 * title's state word rather than as an outcome body (`subagent_view.py:3371-3391`),
 * and it matches the constant rather than sniffing the text, because `cancel`
 * is its only writer.
 *
 * The desktop's slot for it is the row's own `stateWord`, the same field the
 * TUI spends it in, and this model keeps that recognition in ONE place: the row
 * carries it as its state word and does NOT carry it as `resultText`, which is
 * what stops the reader's foot painting a status stamp under a result label.
 * The alternative — leaving it in `resultText` and re-matching the constant in
 * the reader — is two recognitions of one fact, free to disagree.
 *
 * EXPORTED because the fixtures and the reader's own test have to SPELL it: this
 * renderer cannot import the runtime's constant the way the TUI does
 * (`harness/jobs.CANCELLED_BEFORE_START`), so the literal lives here once and
 * every desktop caller reads it from this module. A story that hand-wrote the
 * sentence would be a second spelling free to drift from the one the model
 * matches.
 */
export const CANCELLED_BEFORE_START = "cancelled before it started";

/**
 * How long a failed subagent keeps attention-window prominence after it settles.
 *
 * 15 minutes: long enough that a failure the user has not looked at yet still
 * surfaces beside live work, short enough that a session with dozens of old
 * failures does not pin red rows above running children forever. Mirrored from
 * `local_operator/harness/jobs.py:SUBAGENT_FAILURE_ATTENTION_S` and shared with
 * the TUI (`subagent_panel.py`) and mobile daemon projection — change all four
 * surfaces together.
 */
export const SUBAGENT_FAILURE_ATTENTION_S = 15 * 60;

/** Rows the subagents section shows before it starts disclosing (`§6.3`). */
export const SUBAGENT_ROW_CAP = 6;

/** Item rows the to-dos section shows before it starts disclosing (`§6.3`). */
export const TODO_ITEM_CAP = 10;

/**
 * Wake rows the Wakes section shows before its overflow marker.
 *
 * The number is **the wire's own limit**, `MAX_WAKE_SCHEDULES = 16`
 * (`local_operator/harness/wake.py:47`), and it is deliberately not a smaller
 * house number (UX round 1's U1). **It is a ceiling on the tool path, not a
 * guarantee about the payload** (QA round 2's Q3): `build_wake_schedule` refuses
 * past it, while `lop wake create` on the CLI writes past it — QA armed a
 * seventeenth and the backend published it. So the reader does not assume the
 * bound and the marker stays reachable by design. The first version capped at six, borrowed from
 * the roster (`SUBAGENT_ROW_CAP`), on the argument that "this section is one list
 * inside a pane that scrolls" — and the review measured that argument false in
 * every state it could reach: with a 24-item plan the WHOLE pane region had 9px
 * of scroll, because the plan sheds per phase instead of scrolling, so the six
 * did not buy the space they claimed. What they did buy was the operator's own
 * ask, unkept: they asked to "see all the armed wakes", and above six the section
 * told the reader more existed and could not show which.
 *
 * Sixteen is the honest number because it is the ceiling `MAX_WAKE_SCHEDULES`
 * declares and the agent-tool path enforces: a full session is sixteen rows,
 * about 600-850px, which this region holds by
 * scrolling. The marker below the list stays as the footer for a payload that
 * exceeds the DECLARED bound — a hand-edited index, or a future backend that
 * raises the limit — rather than as a routine truncation of the shipping wire.
 */
export const WAKE_ROW_CAP = 16;

/**
 * Monitor rows the Monitors section shows before its overflow marker.
 *
 * The number is the arm path's own ceiling, `values.monitor.maxMonitors`
 * (`monitor/settings.py::DEFAULT_MAX_MONITORS = 8`) — the same "the wire's own
 * limit" rule `WAKE_ROW_CAP` states for wakes, and it carries the same caveat:
 * it is a ceiling on the TOOL path, not a guarantee about the payload.
 * `build_monitor_spec` refuses past it, while the setting is per-session
 * config a hand-edit can raise — so the reader does not assume the bound and
 * the marker below the list stays reachable by design.
 */
export const MONITOR_ROW_CAP = 8;

/**
 * The seam between two facts on one line. The same ` · ` the TUI's row and the
 * app's own stats runs use (`STATS_SEAM`), so a numbers run punctuates the way
 * every other run of numbers in the app does.
 */
const SEAM = " · ";

/** The seam between two clauses of a sentence, which is not the counts seam. */
const CLAUSE_SEAM = ", ";

/**
 * The action each state of the toggle names.
 *
 * A toggle's accessible name has to say what a press WILL do, so it flips with
 * the pane rather than naming the surface (`§3.3`). The canvas button beside it
 * carries no pressed state and no flipping label because it is a one-way door;
 * this one is not, and a control whose name did not flip would tell a reader
 * that pressing it opens something they are already looking at.
 */
const labelOpen = (): string => t("ui.chat.header.open_run_details");
const labelClose = (): string => t("ui.chat.header.close_run_details");
/**
 * The seam between the action and its first clause.
 *
 * An em dash rather than `CLAUSE_SEAM`'s comma: the clauses are the run's state
 * and the verb is the control's, so this boundary is a different kind of join
 * from the comma between two counts — the same distinction `SEAM` (the counts
 * seam) draws for the tallies.
 */
export const LABEL_SEAM = " — ";

/**
 * The TUI's name for a plan that arrived with no phases of its own.
 *
 * Not UI copy: it is only COMPARED against the wire's phase name (to hide the
 * implicit phase's header), never painted, so it stays the wire's English.
 */
export const IMPLICIT_PHASE_NAME = "Todos";

/* ------------------------------------------------------------------ */
/* Derived rows                                                        */
/* ------------------------------------------------------------------ */

/**
 * One child, as the roster draws it.
 *
 * Identity and the numbers run are separate fields rather than one pre-joined
 * string because each takes its own ink and the elapsed value its own
 * `tabular-nums`; the row's grammar is `§4.1`, not a format string.
 */
export type SubagentRow = {
	id: string;
	/** Falls back to the job id when the wire carries no label, as the TUI does. */
	label: string;
	/** `agent_role`, or `null` when it is absent or is the default `task`. */
	role: string | null;
	/**
	 * The wire's own `type` word (`bash`/`task`/`video`), or `null` when the wire
	 * carried none — the JOBS list's discriminator, kept on the row because the
	 * row is the only per-row carrier the section holds.
	 *
	 * ONE reader branches on it: the Jobs section offers its cancel control on
	 * the VIDEO row family only (`job-controls-model.ts`). That is the family
	 * the post-turn cancel was designed for (contract §4.2's rail); the other
	 * families' cancel rails are not this surface's to invent, and a row whose
	 * type the wire did not state is treated as a non-video row — the control
	 * is withheld rather than guessed onto it.
	 */
	jobType: string | null;
	/** Structured progress, not the human-readable activity or result text. */
	video?: { job: string; stage: string };
	music?: {
		/**
		 * The music job this row carries (`latest_details.music.job`). Differs
		 * from `id` on a successor observer Core registers after a cancel
		 * request (see `music-generating-model.ts`); "" when unstated.
		 */
		job: string;
		stage: string;
		completed: number;
		total: number;
		attribution: string;
	};
	status: ChildStatus;
	/** `7m49s`, or `null` when the job has no trustworthy launch clock. */
	elapsedLabel: string | null;
	/**
	 * The clock `elapsedLabel` was measured from, kept so the label can be
	 * re-measured at a later instant without re-reading the wire. `null` when the
	 * job has no launch time at all; `settledSeconds` is read independently, so a
	 * row settled on the wire keeps its settle stamp even without `start_time`.
	 */
	startSeconds: number | null;
	/** Settle instant in epoch seconds (`settled_at > 0`), else `null`. */
	settledSeconds: number | null;
	/** The child's point-in-time occupancy, not the accumulated input-token bill. */
	contextTokens: number | null;
	contextWindow: number | null;
	/** The runtime's own whole-subtree spend and its provenance. */
	subtreeCost: number | null;
	subtreeCostKnowledge: "unknown" | "exact" | "partial" | "floor";
	/** `46%`, or `null` when either half of the fraction is unknown. */
	contextLabel: string | null;
	/** `$0.31`, or `null` when no cost has been reported. */
	costLabel: string | null;
	/** `latest_details.progress`, while the child is running or queued. */
	activity: string | null;
	/** The first line of `error_text`, on a failed child. */
	errorLine: string | null;
	/**
	 * `error_text`, the WHOLE thing, on a failed child.
	 *
	 * `errorLine` stays the ROSTER's field — a list row's summary is one line
	 * (`§4.1`) — and this is the reader's, whose failure block prints the
	 * exception verbatim (`§5.1`). Two fields rather than one because the two
	 * surfaces want different amounts of the same string, and a row that carried
	 * only the full text would make the roster's shed rule a formatting decision
	 * inside a list row.
	 *
	 * It is the ONE outcome the child's conversation does not also hold: the
	 * runtime's wire bound for it exists precisely because `error_text` is
	 * `str(exc)` from the parent's runner and is in no child transcript
	 * (`frontend_state.py`'s comment on `JOB_ERROR_WIRE_CHARS`), so the reader
	 * cannot prefer the page to it the way it now prefers the page to
	 * `resultText`.
	 *
	 * CARRIED AS FAR AS THE WIRE CARRIES IT, which is the same 2_000 characters
	 * `resultText` gets and not a larger allowance: the field is the wire's, and
	 * its docstring's old word for the bound ("generous") described its
	 * RATIONALE rather than its size. The reader prints what arrives and says so
	 * when the value carries the wire's clip marker (`run-child-reader.tsx`),
	 * because an exception is the only copy of why a child failed.
	 */
	errorText: string | null;
	/**
	 * `result_text`, as far as the wire carries it, on a settled child.
	 *
	 * AS FAR AS THE WIRE CARRIES IT, and that is the whole reason this field is
	 * now a PREVIEW rather than the reader's answer: the runtime truncates it at
	 * `JOB_RESULT_WIRE_CHARS = 2_000` (`frontend_state.py:143-164`, cut mid-word)
	 * because both free-text fields live verbatim in the CHILD's own transcript,
	 * which the reader pages in. The child's last durable row therefore states the
	 * result the reader shows, and this field is read only for the states where no
	 * conversation can be painted at all (`run-child-reader.tsx`).
	 *
	 * `null` for a child cancelled before its runner was entered, whose
	 * `result_text` is the manager's own STATE stamp rather than an outcome: that
	 * value is spent as this row's `stateWord` instead (see
	 * `CANCELLED_BEFORE_START`), so no reader can paint it as a result.
	 */
	resultText: string | null;
	/**
	 * The child's own durable session directory name, from `session_id`.
	 *
	 * It is the READER's key: the transcript route is addressed by
	 * `(session_id, child_id)` ids and never by a path, so this is what the
	 * reader can hand it. `session_dir` also rides the wire and is deliberately
	 * NOT read — the renderer must never be able to submit a path.
	 */
	childSessionId: string | null;
	/** The job that launched this child, or `null` for a root child. */
	parentJobId: string | null;
	/**
	 * How many children this child launched.
	 *
	 * Derived in the renderer by grouping the session's `task` rows on
	 * `parent_job_id` (`lineage`) rather than read from the wire, because the wire
	 * carries the lineage and not the count: a `childCount` field would be a
	 * second statement of a fact the parent/child edges already make, and two
	 * statements can disagree. Counted over the whole LINEAGE rather than the
	 * roster, so a parent's control counts the descendants the roster does not
	 * list (`§ 4`'s membership rule).
	 */
	childCount: number;
	/** `model_label` — the child's own model, read only by the reader's facts row. */
	modelLabel: string | null;
	/**
	 * The child's authored brief (`§5.1`): `launch_prompts[launch_message_id]`
	 * when the map carries the current launch, else `prompt`.
	 *
	 * `null` when the wire carries neither — a restored row from a runtime that
	 * predates both fields.
	 */
	brief: string | null;
	/**
	 * The launch identity of the CURRENT launch turn, or `""`.
	 *
	 * The reader uses it for ONE decision: whether the durable transcript already
	 * holds that turn. When it does, the row is reconciled in place and the
	 * synthetic brief head is suppressed, because rendering both is what makes a
	 * reader open on a duplicated full role/team/system preamble (`§5.1`).
	 */
	launchMessageId: string;
	/**
	 * Every launch identity in this lineage mapped to its concise authored
	 * prompt — `launch_prompts`, which the runtime stamps with one entry per
	 * collapsed ATTEMPT rather than only the newest.
	 *
	 * That is what makes "every attempt alias is reconciled the same way" need no
	 * second mechanism: `attempt_aliases` names earlier JOBS, and each alias's
	 * launch entry id (`subagent-launch:<job_id>`) is itself a key of this map,
	 * so a row left alone here is a row no alias could have named either.
	 */
	launchPrompts: Readonly<Record<string, string>>;
	/**
	 * The state in words, for the reader who cannot see the mark (`§6.4`).
	 *
	 * The band's own word for a state this model knows, and the WIRE's own word
	 * for one it does not: a status nobody has taught this renderer is announced
	 * exactly as it arrived rather than translated into a word the model
	 * invented. That is the same rule the failure row's exception follows — a
	 * fabricated rendering of machine text is a claim nobody can check — and it
	 * is what makes `unknown` falsifiable in the panel instead of being a
	 * second, vaguer vocabulary for the same fact.
	 *
	 * The parked cancel is the third case and it follows the same rule: the
	 * runtime publishes `cancelled before it started` as that row's own stamp, so
	 * the row says it rather than the fold's generic `cancelled`
	 * (`CANCELLED_BEFORE_START`).
	 */
	stateWord: string;
	/**
	 * The child's LIVE input facts (`docs/SUBAGENT_COMPOSER.md` § 3.5), read off
	 * the additive `JobState` fields a messaging-capable runtime publishes:
	 * `streaming` (the child's model is mid-call — the composer's `isLoading`),
	 * `paused`, `input_ready` (live and taking a message without a resume) and
	 * `queued_steers` (how many steers wait on it).
	 *
	 * ALL OPTIONAL, and `undefined` means "this runtime did not say": an older
	 * runtime publishes none of them, and the composer then falls back to the
	 * folded `status` alone. They are not folded into `status` because a child
	 * that is `running` and one that is `running` with its model mid-call are
	 * the same roster row and two different composer states.
	 */
	streaming?: boolean;
	paused?: boolean;
	inputReady?: boolean;
	queuedSteers?: number;
};

/**
 * The working line a RUNNING child's reader paints at the foot of its page
 * (`docs/run-sidebar.md` § 5), or `null` when there is nothing to claim.
 *
 * WHY THIS IS NOT `deriveWorkingLine`, AND WHAT OMISSION WOULD ACTUALLY PAINT.
 * The parent transcript derives its foot from the pane's own live records
 * (`canonical/working-line-model.ts`). The reader's records are the child's
 * DURABLE page, and `transcript-reducer.ts` maps every durable tool row to
 * `phase: "done"` — the tool arm of `durableRecord` (`:1867`, declared `:1661`)
 * — so over those records the parent's derivation answers NOTHING for the props
 * this reader passes: `waiting` and `starting` are both false, so it returns
 * `null` (`working-line-model.ts:600`) and the foot stays empty. Driving it from
 * `waiting` instead — the one change that would make it speak — is what could
 * only ever have said `thinking`, because a durable page holds no running tool
 * row for the batch arm to count. Neither is the child's real activity, and that
 * is on the wire: this row's own `activity` is `latest_details.progress`, fed by
 * the child relay's `report_progress` into `job.latest_details = {"progress":
 * details}` (`harness/jobs.py:1341`), and the reader already receives the
 * row.
 *
 * THE VOCABULARY IS THE PARENT WORKING LINE'S OWN, by the relay's own design
 * (`harness/subagent.py`'s `_make_relay`, defined `:1244`, docstring `:1254-1284`):
 * the model's
 * stated intent while a tool runs, `running N tools` for a batch, `responding`
 * while prose is actually streaming, `thinking` for a model call in flight with
 * nothing streamed yet — "a reader watching both surfaces at once should not
 * have to learn two vocabularies for one state". The constants live in
 * `harness/intent.py`: `ACTIVITY_THINKING`, `ACTIVITY_RESPONDING`,
 * `tool_activity` and `batch_activity` (`:298-340`), which is also the set the
 * parent's own derivation reconstructs from its live records.
 *
 * THE PHASE IS A CLASSIFICATION, NOT A GUESS, and what it buys HERE is a stable
 * phase across a moving label. `working-line.tsx`'s contract (points 2 and 3) is
 * phase-keyed — it restarts the clock when the PHASE changes and never when the
 * label alone does — and that contract is the PARENT row's: this row withholds
 * its clock (below), so what the classification buys here is the phase itself,
 * the identity a viewer, a test and a later anchor read. It is what keeps a
 * batch that sheds its calls one by one from re-classifying the line as its
 * label narrows to a survivor.
 * The relay calls `tool_activity`/`batch_activity` from exactly three places —
 * the `ToolExecutionStartEvent` and `ToolExecutionEndEvent` arms and the
 * empty-batch fallback (`subagent.py:1325-1334`) — and the arms that emit the two
 * named constants are the ones that do NOT call them. So every progress string
 * that is neither exactly `thinking` nor exactly `responding` was emitted while
 * at least one tool call was running, and the mapping is closed over the
 * vocabulary the relay can produce: `thinking` -> `thinking`, `responding` ->
 * `responding`, anything else -> `running`. One ambiguity is tolerated and
 * recorded rather than hidden: a model-authored INTENT string that is exactly
 * `thinking` or `responding` misfiles the phase, never the label.
 *
 * WHAT THE CLASSIFICATION DOES NOT BUY, since the paragraph above could be read
 * as more than it is: it does not make the NUMBER true. It decides which phase
 * this line is in — the identity a viewer, a test and a later anchor all read —
 * and nothing about it can supply a zero, which is why the number is withheld
 * below rather than counted.
 *
 * THE CLOCK IS WITHHELD, and it is the one field of this state that is neither
 * the wire's nor the classification's. `clock: false` makes `WorkingLine` paint
 * no number and run no interval (`working-line.tsx`; the slot stays RESERVED, so
 * nothing on the row moves). The reason is that the wire carries NO anchor for a
 * child's phase: the relay's progress value is a string (`harness/jobs.py`),
 * and `SubagentRow.startSeconds` is the child's LAUNCH clock, not the phase's.
 * A number seeded from this component's mount would therefore report the age of
 * the READER — the shipped `reader-live` frame printed `0s` beside a header
 * reading `1m36s` for the same child — which is precisely the class the working
 * line's own type calls wrong (`working-line-model.ts:64-74`, design round 2's
 * D3) and the one its `clock` field exists for: "the phase edge is the moment
 * the LABEL changed — so any number here is the seat of an age nothing did".
 *
 * THE TUI — THE ROW THIS PORTS — RESOLVED THE SAME SHAPE AND RECORDED THE
 * ALTERNATIVE AS THE DEFECT. `set_activity(clock=False)` for a `running` phase
 * any of whose cards was adopted mid-execution: "the phase changes when the
 * viewer arrives, not when the tool started, so the number would count from the
 * switch while naming a tool that may be half an hour old"
 * (`tui/app.py:41670-41678`), and "a clock started from the wrong zero is worse
 * than no clock" (`tui/widgets/transcript.py:3361-3380`) — which is also where
 * every child row inside `subagent_view` is named in the population that has no
 * timestamp "at any price", so the number is "withheld rather than invented".
 * Recording an anchor instead is not available here: there is nothing on the wire
 * to record.
 *
 * THE TWO CONSEQUENCES, recorded rather than left to be discovered. The pane is
 * not left dead: the reader's HEADER keeps the child's own elapsed label ticking
 * at 1 Hz from the child's launch clock (`useChildRowClock`, § 5.3), which is the
 * honest duration for that surface and which no reader-arrival zero can fake.
 * And under `prefers-reduced-motion` the spinner holds its frame as always, so
 * this row becomes a static statement — the activity word alone — accepted
 * because that word is the fact the row exists to carry.
 *
 * WHY `activity || "thinking"`. `thinking` is the relay's own word for a child
 * with nothing to report yet, and the relay is where it is minted: the
 * `ToolExecutionEndEvent` arm answers `ACTIVITY_THINKING` the moment the batch
 * empties (`subagent.py:1334`), and the two message arms do the same for a model
 * call with nothing streamed (`:1343`, `:1364`) — because `batch_activity` has
 * no word of its own for "nothing is running" and says so, naming this very
 * constant as the caller's answer (`intent.py:335-336`). So this is the wire's
 * default, not a fallback the renderer invented. The classification below reads the RESOLVED label rather
 * than the raw field, which is the same statement made once: an absent field and
 * the word `thinking` are one state, and a phase keyed to the raw field would
 * put the fallback's own label in the `running` phase and restart the clock on
 * nothing.
 *
 * WHY A QUEUED CHILD PAINTS NOTHING. `status` is the gate, and `running` is the
 * only value that passes: `activity` is non-null while a child is queued too,
 * but `thinking` over a child that has not started is a claim the wire never
 * made — the relay emits nothing before the child's first event. The reader's
 * header already says `queued`/`paused` in its `stateWord`, which is the honest
 * statement of that state. The TUI paints its tail row for a queued child
 * (`subagent_view.py:2864-2868`); departing from it is deliberate, as is the
 * phase classification above.
 *
 * The LABEL is passed through untouched. No intent is re-derived here and no
 * display-name layer is applied, because the relay has none: it hands
 * `tool_activity` the tool name as called (`intent.py:310-327`), so a child's
 * label reads `running mcp__linear_create_issue` where the parent's reads
 * `running create_issue`. That divergence is recorded in `docs/run-sidebar.md`
 * § 5.8 rather than repaired here — the roster row above the reader prints the
 * identical wire string (`run-detail-row-parts.tsx:140-146`, the row body
 * `run-detail-subagents.tsx` renders), so the child's own surfaces keep saying
 * one thing.
 */
export const deriveChildWorkingLine = (
	row: SubagentRow,
): WorkingLineState | null => {
	if (row.status !== "running") return null;
	// The label the relay would have sent for this state, and the phase the
	// classification reads: see the docstring on why the fallback is classified
	// rather than the raw field.
	const wire = row.activity || "thinking";
	// Only the two words the relay's own constants (`ACTIVITY_THINKING`,
	// `ACTIVITY_RESPONDING`) put on the wire are KEYED, so the reader speaks the
	// viewer's language for them exactly as the parent line does. Everything else
	// the relay can send - a tool's `running <name>`, a batch's `running N tools`,
	// the model's own intent - is shown as the wire wrote it (`text`): the
	// roster row above the reader prints the same string, and re-deriving a
	// translation from English words would be guessing at a vocabulary this side
	// does not own. The phase classification reads the same two words, so it is
	// unchanged by the keying.
	const activity: WorkingActivity =
		wire === "thinking"
			? { kind: "thinking" }
			: wire === "responding"
				? { kind: "responding" }
				: { kind: "text", text: wire };
	return {
		activity,
		// A clock-reset KEY (`WorkingLine`'s `phase`), never painted: the label
		// the line shows is `activity`, keyed at render. So no catalogue entry.
		phase:
			activity.kind === "thinking"
				? "thinking"
				: activity.kind === "responding"
					? "responding"
					: "running",
		// No anchor for this phase exists on the wire, so this row carries no
		// number: a mount-seeded one would report when the reader arrived.
		clock: false,
	};
};

/**
 * One ARMED wake schedule, as the pane and the composer's chip read it.
 *
 * One row per SCHEDULE rather than per occurrence, which is the TUI band's own
 * rule (`wake_panel.WakePanel`): a wake that fires every hour for a week is one
 * schedule carrying one next-due instant, not seven rows.
 *
 * The row keeps BOTH the wire's figures (`nextDueAt`, `everyMs`, `remaining`)
 * and the labels derived from them (`dueLabel`, `cadence`), which is
 * `SubagentRow`'s own shape and for its reason: the figures are facts about the
 * schedule that a re-measure or a test can read, and the labels are what a row
 * draws — so a test can assert `epoch-ms -> label` without re-deriving the
 * whole row, and the surface does no formatting of its own.
 *
 * `nextDueAt` is epoch MILLISECONDS. Every other clock this model reads
 * (`start_time`, `settled_at`) is epoch SECONDS and is divided by 1000 on the
 * way in (`readClock`); a wake's due instant is not, and the unit is stated on
 * both this field and `formatWakeDue` because getting it wrong is a factor of
 * 1000 with nothing on screen to say so — the label would simply be a 1970 date.
 *
 * `dueLabel` is "" rather than a placeholder when the row carries no usable
 * instant, and `cadence` is "once" for a row with no `every_ms`.
 */
export type WakeRow = {
	id: string;
	/**
	 * The schedule's own prompt: what a delivery would carry.
	 *
	 * Kept VERBATIM rather than flattened, matching `TodoItemView.reason` — the
	 * pane's rule for a variable-length authored string is CSS clamping with the
	 * whole text in a `title` and an `sr-only` twin, and a flattening here would
	 * destroy the author's own line breaks in the one home that keeps them.
	 * Empty is a real wire state (a schedule created with no prompt), not an
	 * error: the row then draws no message line.
	 */
	message: string;
	/** The next fire instant, epoch MILLISECONDS, or `null` when unreadable. */
	nextDueAt: number | null;
	/** The local-time label for `nextDueAt`, or `""` when there is none. */
	dueLabel: string;
	/** The recurrence interval in milliseconds, or `null` for a single shot. */
	everyMs: number | null;
	/**
	 * When the schedule was planted, epoch MILLISECONDS, or `null` when the wire
	 * did not carry it.
	 *
	 * THE ROW'S IDENTITY BEYOND ITS HANDLE, and the reason it is on this type: the
	 * backend mints the LOWEST FREE id (`w{i}` for the first free slot,
	 * `harness/wake.py`), so a wake cancelled and re-armed in the same
	 * conversation gets the SAME `w1` back. Anything that remembers a row across
	 * a write (the cancellation marks) has to tell the successor from the
	 * predecessor, and `created_at` is what the wire carries for that
	 * (`WakeState.created_at`, the schedule's own field).
	 */
	createdAt: number | null;
	/** Deliveries left, or `null` when the recurrence is not limit-bounded. */
	remaining: number | null;
	/**
	 * The cadence as a reader reads it: `once`, `every 1h30m`, or
	 * `every 1h30m · 3 left` for a limit-bounded recurrence.
	 */
	cadence: string;
};

/**
 * One ARMED monitor, as the pane and the composer's chip read it.
 *
 * One row per MONITOR rather than per check, the rule `WakeRow` states for
 * schedules: a monitor that checks every 60s is one row carrying one next-due
 * instant and one health word, not a row per tick.
 *
 * The row ports the TUI band's monitor tuple
 * (`tui/widgets/wake_panel.py::_monitor_fingerprint`), because the two surfaces
 * read the same list and must not disagree about a monitor's state:
 *
 * - `whenLabel` is the band's due-or-state SLOT — `disabled` when the failure
 *   ladder parked it, else the local due label, else `waiting` — one slot
 *   because a pane row cannot afford a health column of its own, exactly as
 *   the band's own comment says;
 * - `healthLabel` is the band's health TAIL — the disabled reason, or `3
 *   failed` while the ladder walks — and `alerting` is the band's ink rule
 *   (`warning` for a disabled monitor or one mid-ladder);
 * - `interval` is the band's `every {duration}` with its `once` fallback.
 *
 * Two fields are the DESKTOP row's own, and each is argued rather than
 * inherited:
 *
 * - `lastCheckLabel` — the CLI's `last check …` fact, which the band has no
 *   room for. It is stated as an ABSOLUTE local instant (`last check 9:25 AM
 *   EDT`), not the CLI's relative `2m ago`: this pane does not tick (see
 *   `run-detail-wakes.tsx`'s own "Nothing here ticks" note), and a relative age
 *   would silently age with nothing on screen to say so. An absolute instant
 *   stays true for as long as it is shown.
 * - `description` — the authored `What to watch for` line, kept VERBATIM like
 *   `WakeRow.message` and for its reason: the pane's rule for a variable-length
 *   authored string is CSS clamping with the whole text in a `title` and an
 *   `sr-only` twin, and a flattening here would destroy the author's own line
 *   breaks in the one home that keeps them.
 *
 * The figures (`nextDueAt`, `everyMs`, `lastCheckAt`, `checks`, `failures`,
 * `disabled`) ride beside the labels for `WakeRow`'s own reason: the figures are
 * facts about the watch that a re-measure or a test can read, and the labels are
 * what a row draws.
 *
 * `nextDueAt` and `lastCheckAt` are epoch MILLISECONDS, like a wake's due
 * instant and unlike every second-stamped clock this model reads. `lastCheckAt`
 * is `null` until the first check, and `nextDueAt` is `null` for a disabled
 * monitor or one whose next tick is not yet known — both are real wire states
 * that render as stated absences, not errors.
 */
export type MonitorRow = {
	id: string;
	/** A replacement watch can reuse a cancelled handle before the list settles. */
	createdAt: number | null;
	/** The short label, e.g. `loom-pr-1710`. Never empty on a kept row. */
	name: string;
	/** `What to watch for`, verbatim; `""` when the arm carried none. */
	description: string;
	/**
	 * The due-or-state slot: a local due label, `disabled`, or `waiting`.
	 * Nothing else reaches a kept row — a monitor with no due slot and no
	 * disabled state reads `waiting`, the band's own word for it.
	 */
	whenLabel: string;
	/** The interval as a reader reads it: `every 60s`, or `once` (the band's fallback). */
	interval: string;
	/** `last check 9:25 AM EDT`, or `""` before the first check. */
	lastCheckLabel: string;
	/** The health tail: `3 failed`, the disabled reason, or `""`. */
	healthLabel: string;
	/** Whether the row takes the warning ink (`disabled` or mid-ladder). */
	alerting: boolean;
	/** The next check instant, epoch MILLISECONDS, or `null` while unknown. */
	nextDueAt: number | null;
	/** The check interval in milliseconds, or `null` when unreadable. */
	everyMs: number | null;
	/** The last check instant, epoch MILLISECONDS, or `null` before the first. */
	lastCheckAt: number | null;
	/** Checks run so far. */
	checks: number;
	/** Consecutive failures; non-zero is the row's `failing` state. */
	failures: number;
	/** Whether the failure ladder auto-disabled this monitor. */
	disabled: boolean;
};
export type TodoItemView = {
	/** Optional working-set hint, not another lifecycle status. */
	active?: boolean;
	text: string;
	status: TodoItemStatus;
	reason: string | null;
};

/**
 * One phase of a plan.
 *
 * `name` is `null` for a phase that renders headerless: the flat single-phase
 * case, and every phase of a mixed plan whose name IS the implicit one (`§6.2`
 * applies the test per phase rather than to the whole plan, because a plan the
 * backend lazily grew an implicit phase in beside a named one used to render a
 * `To-dos` section over a `Todos` phase — the same plan named twice).
 *
 * There is no per-phase count here, and its absence is the fix rather than an
 * omission: the phase header's `n/n resolved` was a partition of the section
 * tally's own number, stated in the same weight one line below it, so the plan
 * measured one closure twice ({@link todoTally}). The TUI's header count exists
 * because its dock HIDES a settled phase after 60s and the count is the only
 * evidence it was complete; this panel hides no phase, so the count had no job.
 */
export type TodoPhaseView = {
	name: string | null;
	items: TodoItemView[];
};

/**
 * A phase as the CAPPED list renders it.
 *
 * `items` are the rows that survived the item cap and `hidden` is how many of
 * this phase's own closed rows it hid, so the disclosure can sit inside the
 * phase that lost them (`§6.3`).
 */
export type TodoPhaseSlice = TodoPhaseView & {
	hidden: number;
};

/**
 * Everything the panel and the trigger read, derived once per wire frame.
 *
 * The counts are over the WHOLE wire lists, not the visible slice: a capped
 * list still describes the same run, and `+N more` is the row that confesses
 * what is not on screen. Counting the slice instead would make the header's
 * tally shrink as rows overflow, which reads as work disappearing.
 */
export type RunDetails = {
	/**
	 * The ROSTER: one row per member (`§ 4`'s membership rule, `rosterMembers`).
	 *
	 * This is what the roster renders, what the tally counts and what the
	 * `danger` dot's ledger is built from — one list, so the three cannot
	 * disagree. It is NOT every `task` row on the wire: a grandchild is a
	 * descendant reachable through its parent's control (`lineage`, below).
	 */
	subagents: SubagentRow[];
	/**
	 * Every `task` row on the wire, members and descendants alike.
	 *
	 * The reader navigates THIS list and never the roster: a path is walked over
	 * `parent_job_id` (`§ 5.5`), and a walk that could only see members would
	 * stop at the first level — taking the breadcrumb's ancestors, the peer
	 * stepper and the `N children` control with it. So the roster is a VIEW of
	 * the lineage (`subagents ⊆ lineage`) and the reader is a walk over it.
	 */
	lineage: SubagentRow[];
	todos: TodoPhaseView[];
	/**
	 * The session's ARMED wake schedules, soonest fire first.
	 *
	 * The list itself is the gate for both surfaces that read it — the composer's
	 * wake chip and this pane's Wakes section — so "there is at least one" is
	 * spelled `wakes.length` and not a second count field. That is deliberately
	 * unlike `openChildren`/`openJobs` beside it: those are FILTERED counts over
	 * lists that also hold settled rows, while every row here is armed by
	 * definition, so a parallel number could only ever disagree with the list.
	 */
	wakes: WakeRow[];
	/**
	 * The session's ARMED MONITORS, soonest check first — `wakes`' sibling, and
	 * the same one-list rule: the list itself is the gate for both surfaces that
	 * read it (the composer's monitor chip and the pane's Monitors section), so
	 * "there is at least one" is spelled `monitors.length` and not a second
	 * count field.
	 */
	monitors: MonitorRow[];
	/** Children that have not settled: running or queued (`§3.3`). */
	openChildren: number;
	/**
	 * The session's TOOL jobs: every `bash` row on the wire, settled or not.
	 *
	 * The session's SECOND kind of activity, and a different list from the roster
	 * beside it — the partition is in `deriveRunDetails`, and this field exists
	 * because a `bash` row is the one thing that partition keeps out of the
	 * roster: a backgrounded shell and a background `eval` both register as
	 * `type: "bash"` (`harness/jobs.py:216`, `tools/builtin.py:2186`,
	 * `tools/eval.py:937`), which is why the composer's jobs chip and the pane's
	 * Jobs section need a list of their own to count and to draw.
	 *
	 * NOT part of `lineage`, deliberately. The lineage is the reader's walk over
	 * `parent_job_id` (`§ 5.5`), and a tool row has no `session_id` to open a
	 * conversation on and no role to state — it is a row to read, never a page to
	 * visit (`childOpenable` is false for every one of them, which is why the
	 * section renders them without an open control).
	 */
	jobs: SubagentRow[];
	/** Tool jobs that have not settled: running or queued (`§3.3`). */
	openJobs: number;
	/** Ids of every failed child, in roster order — the "unseen failure" ledger. */
	failedChildIds: string[];
	/** To-do items still open — pending or blocked (`§3.3`). */
	openTodos: number;
	doneTodos: number;
	droppedTodos: number;
	totalTodos: number;
	/**
	 * The instant this model was measured at, in EPOCH MILLISECONDS — the unit
	 * the model's own arithmetic works in, and NOT the unit the wire uses.
	 *
	 * Every clock on the wire (`start_time`, `settled_at`) is epoch SECONDS, so
	 * the derivation divides this by 1000 before comparing (`readClock`). A
	 * caller that passed milliseconds where the wire's unit was expected, or
	 * seconds here, would be off by three orders of magnitude with nothing on
	 * screen to say so — which is why the unit is spelled out on both sides of
	 * that division rather than only on the wire's.
	 *
	 * The second stamp is the wall-clock instant the derivation actually ran.
	 * Two stamps rather than one because only the first is a fact about the
	 * session: a story PINS it so its frames are reproducible, and cannot pin the
	 * second. Adding real elapsed time to the pinned instant is what lets the
	 * same 1Hz tick advance a fixture and a live session alike; reading the wall
	 * clock directly against a pinned fixture would report the months between.
	 */
	measuredAtMs: number;
	measuredAtRealMs: number;
};

/**
 * The failures a trigger has already acknowledged, and the same shape for the
 * MCP ledger: two key spaces (failed child job ids, MCP server names) that the
 * one seen-set TYPE serves, each with its own VALUE so the two ledgers cannot
 * acknowledge each other's rows.
 */
export type SeenFailures = ReadonlySet<string>;

/** Acknowledged MCP server names. See `SeenFailures` for why it is a type.
 *
 * A separate value rather than one shared set: a job id and a server name are
 * both strings, and folding them into one set would make "a server called
 * `job-ledger`" able to acknowledge a failed child.
 */
export type SeenMcpProblems = ReadonlySet<string>;

/** The empty acknowledgement set. Never mutated; `Set` is not frozen in place. */
export const NOTHING_SEEN: SeenFailures = new Set<string>();

/* ------------------------------------------------------------------ */
/* Wire reading                                                        */
/* ------------------------------------------------------------------ */

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A wire string, trimmed; `""` for anything else. */
const wireText = (value: unknown): string =>
	typeof value === "string" ? value.trim() : "";

/** The first line of a multi-line string, trimmed. */
const firstLine = (text: string): string => text.split("\n")[0].trim();

/**
 * A finite wire number, or `null`.
 *
 * `null` rather than a defaulted `0` for every figure that would otherwise be
 * invented: see the header. A boolean is refused because `true` stringifying to
 * `1` is a number the wire never sent.
 */
const wireNumber = (value: unknown): number | null => {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	return value;
};

/**
 * Flatten model-written text to one line.
 *
 * The activity string is a model's own sentence and may arrive with newlines or
 * control characters in it; a row that grows to three lines because the model
 * wrote one would break the pitch of the whole list. Whitespace runs collapse to
 * a single space and control characters are dropped — the same boundary the
 * TUI's `clean_intent` runs before painting intent text.
 */
export const oneLine = (text: string): string =>
	text
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

/**
 * How long a job has run, in the ledger's own grammar (`7m49s`).
 *
 * Re-implemented rather than imported from `trace/tool-row-model.ts` for the
 * reason that file gives for its own settled format: this is the CHILD clock,
 * derived from `start_time`/`settled_at`, and the tool row's function takes a
 * slightly different input (a live `startedAt` in ms). Two call sites one
 * import apart that must agree is the drift these two helpers already
 * document; the shape of the string is identical, and the shared test asserts
 * the same expectations against both.
 */
const formatElapsed = (seconds: number): string =>
	formatCompactDuration(seconds);

/**
 * Context occupancy as a percentage, or `null` when it cannot be stated.
 *
 * `status_line.context_spelling(form="short")` is the spelling the TUI's
 * narrowest rows use: `46%`, never `46%/200k` — the denominator is the half a
 * reader can recover elsewhere and the row has no room for it. Two refusals are
 * ported with it:
 *
 * - **A zero reading is not reported.** `tokens <= 0` is "nothing reported yet",
 *   not "empty context", and the TUI returns `""` for it so every caller's
 *   segment disappears on the same test.
 * - **A rounded `0%` over a non-zero reading is refused** — a child holding
 *   three thousand tokens is not holding none — so a non-zero spend below 1%
 *   reads `<1%`.
 *
 * The one departure: with no `context_window` the TUI falls back to a token
 * count against an explicit unknown (`300k/—`). That spelling is six cells of a
 * terminal's compromise; in a percent slot a bare `300k` would misread as one,
 * and inventing a denominator is the thing the rule exists to prevent. So the
 * segment is omitted, which is the same answer the row already gives for a
 * child that has reported nothing.
 */
const formatContext = (
	tokens: number | null,
	window: number | null,
): string | null => {
	if (tokens === null || tokens <= 0) return null;
	if (window === null || window <= 0) return null;
	const percent = (tokens / window) * 100;
	if (percent < 1) return "<1%";
	return `${Math.round(percent)}%`;
};

/**
 * A cost in the row's dollar grammar: `$0.0021` under a cent, `$0.31` above.
 *
 * `null` is unknown — omitted — while a reported `0` is a real zero and renders
 * as one, because the wire said so. Both decimals below a cent and two above is
 * the design's own example (`§4.1`: `reviewer · 1m 12s · 46% · $0.31`) and a
 * deliberate departure from `status_line.format_cost:671-677`, which spends
 * three decimals up to a dollar. The sub-cent case keeps four, because rounding
 * a real $0.004 to `$0.00` states a cost of nothing — the same refusal the
 * omission rule makes from the other side.
 */
const formatCost = (cost: number | null): string | null => {
	if (cost === null) return null;
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(2)}`;
};

/**
 * Fold the job manager's word plus the capacity flag into one renderable state.
 *
 * Every word the wire can put on a row is folded here EXPLICITLY (the union is
 * enumerated on `ChildStatus`), because a fall-through is a guess about a state
 * nobody has reasoned about. The two rules that need stating:
 *
 * - The capacity flag is read BEFORE the word: a queued child's live status is
 *   still `running`, and the flag is the only thing that distinguishes it.
 * - **An unrecognised word is never `done`.** The TUI's `status_glyph` ends
 *   `GLYPH_DONE, status or "completed"` — an unknown status painted the
 *   completed check with its own word — and that default is the one branch of
 *   its table this port refuses. Silently promoting a state to "finished" is
 *   how a row the user is waiting on disappears: it stops counting as open work
 *   in §3.3's visibility rule, it is ranked with the settled rows in the slice,
 *   and it renders as a green check. An unrecognised word instead gets its own
 *   quiet settled mark and ITS OWN WORD (`SubagentRow.stateWord`), so the row
 *   stays visible and says what the wire actually said. Same reason `gone` —
 *   the graph's word for a row swept without an outcome — is its own state
 *   rather than the TUI's default check.
 *
 * `paused` is folded from the WORD, which is the shape the restored path sends
 * (`_describe` returns it ahead of the recorded outcome, and `record_outcome`
 * keeps the flag set across the child's exit). A live pause never carries it:
 * pause is mechanically a cancel, so a live pause still arrives as `cancelled`.
 */
const foldStatus = (raw: string, queued: boolean): ChildStatus => {
	const status = raw.toLowerCase();
	if (queued) return "queued";
	switch (status) {
		case "running":
			return "running";
		// `pausing`: the pause flag is set before the cancel it awaits, so the
		// child is demonstrably still going. `status_glyph:371-376` gates its
		// paused branch on `status != "running"` for exactly this window; folding
		// `pausing` to `running` is that guard expressed once, in the model.
		case "pausing":
			return "running";
		// The bare WORD, which the durable graph's rows can carry: `_describe`
		// returns `queued` as text, and the restored branch copies it onto the row
		// verbatim. The flag is read first (above), so this is the same state
		// arriving the other way — and without this case it fell to `unknown`, a
		// word `_describe` can emit landing on the branch this model reserves for
		// words it has NOT been taught (§3.3).
		case "queued":
			return "queued";
		// `starting`: the capacity gate has admitted the child but its runner has
		// not been entered. It takes the `queued` mark ("has not started") and
		// stays OPEN, which is the fact §3.3's visibility rule needs.
		case "starting":
			return "queued";
		case "paused":
			return "paused";
		case "failed":
			return "failed";
		case "cancelled":
		// The other spelling of the same word, so a runtime that sends it lands on
		// the same mark rather than on `unknown`.
		case "canceled":
			return "cancelled";
		case "interrupted":
			return "interrupted";
		// The wire's own word for a clean finish (`JobStatus`) and the dock band's
		// word for the same fact: both are accepted so the two spellings cannot
		// diverge into two states.
		case "completed":
		case "done":
			return "done";
		case "gone":
			return "gone";
		default:
			return "unknown";
	}
};

/** Whether a folded state has settled. */
const isSettled = (status: ChildStatus): boolean => !isOpenChildStatus(status);

/**
 * Whether a row is still OPEN — running, queued or paused (`§3.3`).
 *
 * Exported because the question is now asked in three places that must not
 * disagree: the roster's own `openChildren`, `openJobs` over the tool rows
 * (`deriveRunDetails`), and the Jobs section's own slice. One spelling, so a
 * later definition of "open" cannot leave the composer's number counting rows
 * the pane refuses to draw — which is the class of drift the model's
 * "one tally" rule exists to stop.
 */
export const isOpenRow = (row: SubagentRow): boolean => !isSettled(row.status);

/**
 * The state mark an activity chip LEADS with, over the rows that chip counts.
 *
 * The composer's two activity chips each lead with a state mark rather than with
 * a digit (`docs/composer-activity-chips.md`), and the mark IS the "animation
 * while active": `SubagentStateIcon` spins a `running` row and nothing else, so
 * the chip moves exactly while the work it names is moving. Nothing new is
 * invented for it — no keyframe, no token — because the roster has carried this
 * mark since the pane was the popover.
 *
 * The precedence IS `OPEN_CHILD_STATUSES`' own order — running, then queued,
 * then paused — and that is not a coincidence to preserve twice: an open set is a
 * subset of that list, so walking it is a total function over any non-empty set.
 * With one row open, which is the ordinary case, the mark is simply that row's
 * own. With several, the busiest wins: a spinner beside a queued sibling is the
 * honest reading of "something here is running", and the alternative — the
 * first row on the wire — would make the mark depend on the ledger's ordering.
 *
 * `null` when NOTHING is open, and the chips use that as their gate rather than
 * re-deciding from a count: it is the same predicate the count is derived from
 * (`isOpenRow`), so "the chip renders" and "the number it prints is positive"
 * cannot come apart. `run-detail-model.test.mjs` pins that equivalence for both
 * lists.
 */
export function activityMark(
	rows: readonly SubagentRow[],
): OpenChildStatus | null {
	const open = rows.filter(isOpenRow);
	for (const status of OPEN_CHILD_STATUSES) {
		if (open.some((row) => row.status === status)) return status;
	}
	return null;
}

/**
 * An activity chip's whole reading: how many rows are open, and the state its
 * mark shows — DERIVED TOGETHER so the sentence and the glyph cannot disagree.
 *
 * Design review round 1 (D1) and UX's U4 are the same defect, found from the
 * pixels and from the copy: the chips printed `N running` for any unsettled row
 * while `activityMark` drew `Clock` for a capacity-queued child or `CirclePause`
 * for a parked one — and the mark is `aria-hidden`, so the words were not merely
 * a second opinion, they were the only thing a screen reader heard: "1 subagent
 * running" for a child that has not started.
 *
 * The fix is structural rather than a second string. The count and the mark come
 * out of ONE call, and the clause takes the TALLY rather than a bare number, so
 * a caller cannot spell a sentence that disagrees with the glyph it is about to
 * draw: it has no number to pass and no state to invent. `null` when nothing is
 * open, which is the gate both chips and the trigger read.
 *
 * `count` is the same measure `openChildren`/`openJobs` publish, so the chips'
 * gate and the model's counts remain one predicate (`isOpenRow`).
 */
export type ActivityTally = {
	count: number;
	mark: OpenChildStatus;
	/**
	 * How many of the open rows are in `mark`'s own state.
	 *
	 * Carried because `count` alone cannot say whether the set is UNIFORM, and the
	 * sentence needs to: `mark` is the busiest state (`activityMark`'s ladder), so
	 * with `DEFAULT_MAX_RUNNING_JOBS = 15` (`harness/jobs.py:36`) any fan-out above
	 * fifteen children spends most of its life with rows parked behind the running
	 * ones, and a clause that puts the busiest state's word beside the OPEN total
	 * then claims work that is not happening (design round 2, D6: the chip read
	 * `40 subagents running` while the pane two inches away read `15 running ·
	 * 25 queued · 17 interrupted · 5 done`).
	 *
	 * `markCount === count` is the uniform case and the only one that may use the
	 * state word; `markCount < count` is the mixed case, whose word is the family's.
	 */
	markCount: number;
};

export function activityTally(
	rows: readonly SubagentRow[],
): ActivityTally | null {
	const open = rows.filter(isOpenRow);
	const mark = activityMark(rows);
	if (mark === null) return null;
	return {
		count: open.length,
		mark,
		markCount: open.filter((row) => row.status === mark).length,
	};
}

/* ------------------------------------------------------------------ */
/* Derivation                                                          */
/* ------------------------------------------------------------------ */

/**
 * The wire's own word for a row whose state the fold did NOT recognise (§3.3).
 *
 * Verbatim is a claim about the WORD, not about the bytes: the string is painted
 * in the visible tally and in a row's `sr-only` label, so it goes through the
 * same display boundary as the activity and error lines
 * (`oneLine(firstLine(...))`) — a word carrying a newline or a control character
 * would otherwise break both lines.
 *
 * Flattening alone is not enough, because the fold reads the WHOLE raw string
 * while the word is its first line: `"done\u0000"` folds to `unknown`, and the
 * surviving `done` would then be a RECOGNISED state word on a row drawn as the
 * question mark — with the tally's `1 done` stating exactly the count
 * `foldStatus` reserves for words it has not been taught. So a sanitised word is
 * kept only when the fold does not recognise it either, which is the rule that
 * keeps a row's word and its mark saying the same thing. A word with nothing
 * readable left in it takes the union's own name for the state (`"unknown"`),
 * which is what the row's mark already says.
 */
const unrecognisedStateWord = (rawStatus: string): string => {
	const sanitised = oneLine(firstLine(rawStatus));
	return sanitised !== "" && foldStatus(sanitised, false) === "unknown"
		? sanitised
		: "unknown";
};

export type RunDetailsInput = {
	jobs: Array<Record<string, unknown>>;
	todos: Array<Record<string, unknown>>;
	/**
	 * The session's armed wake schedules, off the canonical frontend.
	 *
	 * Optional so the two dozen fixture builders and the model's own tests that
	 * predate wakes do not have to thread an empty list; absent and empty are the
	 * same state here, which is the state a session with no wakes is in and the
	 * state absence is rendered as.
	 */
	wakes?: Array<Record<string, unknown>>;
	/**
	 * The session's armed monitors, off the canonical frontend.
	 *
	 * Optional for the reason `wakes` states for itself: absent and empty are
	 * the same state — the state a session with no monitors is in and the
	 * state absence is rendered as — and a backend predating the field omits it
	 * entirely.
	 */
	monitors?: Array<Record<string, unknown>>;
	/**
	 * Epoch milliseconds to measure a RUNNING child against.
	 *
	 * Only a running child depends on it: a settled one is measured against its
	 * own `settled_at`, so its duration is a fact about the job rather than
	 * about when the frame happened to be derived. It is a parameter rather
	 * than a call to `Date.now()` inside the loop so a story or a test can pin
	 * the frame it is describing.
	 */
	nowMs?: number;
};

const readLatestDetails = (value: unknown): string => {
	// `JobState.latest_details` is a mapping on the live path and a bare string
	// on the replayed one, so both are read rather than only the shape this
	// renderer happens to see today.
	if (typeof value === "string") return value;
	if (isRecord(value)) return wireText(value.progress);
	return "";
};

type JobClock = {
	/** Launch instant in epoch seconds, or `null` when the job has no clock. */
	startSeconds: number | null;
	/** Settle instant in epoch seconds, or `null` while the job is still open. */
	settledSeconds: number | null;
};

/**
 * A job's own clock inputs, read from the wire.
 *
 * The elapsed LABEL is a string because that is what a row draws, but a running
 * child's duration is the one figure in this model that is a function of WHEN
 * the model is read; every other field is a fact about the job. Keeping the two
 * inputs as well is what lets that one figure be re-measured later from the
 * model itself (`retimeRunDetails`), so the 1Hz clock can live in the panel
 * that draws it rather than in a parent — where a tick would re-render the
 * transcript's own tree once a second to move one number.
 */
const readClock = (job: Record<string, unknown>): JobClock => {
	const start = wireNumber(job.start_time);
	const settled = wireNumber(job.settled_at);
	const settledSeconds = settled !== null && settled > 0 ? settled : null;
	// `job_elapsed:414-417`: epoch zero is not a launch time, and "0s" would
	// invent a duration for a row that has no clock at all. The settle stamp is
	// read independently of launch: a row that settled without a usable launch
	// clock still has a real `settled_at`, which both the failure attention
	// window and recency tie-breaking need.
	if (start === null || start <= 0) {
		return { startSeconds: null, settledSeconds };
	}
	return {
		startSeconds: start,
		settledSeconds,
	};
};

/**
 * The clock's own word: a settled job measured against its settle time, an open
 * one against the instant the model was read.
 */
const clockLabel = (clock: JobClock, nowSeconds: number): string | null => {
	if (clock.startSeconds === null) return null;
	const end = clock.settledSeconds ?? nowSeconds;
	return formatElapsed(Math.max(end - clock.startSeconds, 0));
};

const readUsage = (value: unknown): Record<string, unknown> | null =>
	isRecord(value) ? value : null;

const deriveChild = (
	job: Record<string, unknown>,
	nowSeconds: number,
): SubagentRow => {
	const id = wireText(job.id);
	const label = wireText(job.label) || id;
	const rawRole = wireText(job.agent_role);
	// `subagent_view.py:3168-3196` suppresses the default role in the child's own
	// title: "task" is what every child with no role of its own is called, so
	// printing it spends the row's scarcest column saying nothing.
	const role = rawRole === "" || rawRole === "task" ? null : rawRole;
	const clock = readClock(job);
	const rawStatus = wireText(job.status) || "running";
	const status = foldStatus(rawStatus, job.queued === true);
	const usage = readUsage(job.usage);
	// `job_stats:504`: context is the last point-in-time reading, falling back to
	// `input_tokens` — a running sum, so only an approximation of occupancy, used
	// because a provider that reports no context size still reports what it was
	// billed for. Same precedence the parent's band uses.
	const contextTokens = wireNumber(usage?.context_tokens);
	const contextWindow = wireNumber(job.context_window);
	const subtreeCost = wireNumber(job.direct_cost);
	const knowledge = job.direct_cost_knowledge;
	const subtreeCostKnowledge =
		knowledge === "exact" || knowledge === "partial" || knowledge === "floor"
			? knowledge
			: knowledge == null && subtreeCost !== null
				? // Older rosters published the figure without a provenance field.
					"exact"
				: "unknown";
	const tokens = contextTokens ?? wireNumber(usage?.input_tokens);
	// The first line first, THEN flattened: `oneLine` collapses newlines, so
	// taking the line after it would return a "first line" that is the whole
	// error stuffed onto one row.
	const errorText = oneLine(firstLine(wireText(job.error_text)));
	const fullErrorText = wireText(job.error_text).trim();
	const fullResultText = wireText(job.result_text).trim();
	/*
	 * A parked cancel's stamp is a STATE, not a result (see the constant).
	 * It is read off `result_text` here, moved to the state word below, and kept
	 * OUT of `resultText`, so the reader cannot paint it as an outcome in any
	 * state — the pane's own body line is where the missing conversation is
	 * stated, and a second copy under a result label would be that fact twice
	 * plus a shortening claim over a 27-character value the wire never clipped.
	 */
	const cancelledBeforeStart = fullResultText === CANCELLED_BEFORE_START;
	const launchPrompts = toWireStringMap(job.launch_prompts);
	// The runtime OMITS `launch_message_id` whenever the job id implies it
	// (`frontend_state.py` `_elide_derivable_launch_id_in_place`: the launch row
	// is minted as `subagent-launch:<job id>`), so an absent field means the
	// derived identity, not "no launch". Without this every task child read as
	// launch-less, and the reader could never ask for its launch row (R1).
	// Derived only when `launch_prompts` names that identity: a runtime that
	// predates both fields keeps `""`, and its reader keeps the old fallback.
	const derivedLaunchId = id ? `${LAUNCH_MESSAGE_ID_PREFIX}${id}` : "";
	const launchMessageId =
		wireText(job.launch_message_id) ||
		(derivedLaunchId && launchPrompts[derivedLaunchId] !== undefined
			? derivedLaunchId
			: "");
	const rawPrompt = wireText(job.prompt).trim();

	return {
		id,
		label,
		role,
		jobType: wireText(job.type) || null,
		...(wireText(job.type) === "video" &&
		isRecord(job.latest_details) &&
		isRecord(job.latest_details.video)
			? {
					video: {
						job: wireText(job.latest_details.video.job),
						stage: wireText(job.latest_details.video.stage),
					},
				}
			: {}),
		...(wireText(job.type) === "music" &&
		isRecord(job.latest_details) &&
		isRecord(job.latest_details.music)
			? {
					music: {
						job: wireText(job.latest_details.music.job),
						stage: wireText(job.latest_details.music.stage),
						total: Array.isArray(job.latest_details.music.tracks)
							? job.latest_details.music.tracks.length
							: 0,
						completed: Array.isArray(job.latest_details.music.tracks)
							? job.latest_details.music.tracks.filter(
									(track: unknown) => isRecord(track) && track.settled === true,
								).length
							: 0,
						attribution: wireText(job.latest_details.music.attribution),
					},
				}
			: {}),
		status,
		// The band's word for a state this model knows; the wire's own word for one
		// it does not (`SubagentRow.stateWord`) — sanitised, and refused when the
		// sanitised text is itself a state the fold recognises
		// (`unrecognisedStateWord`). The parked cancel is the one exception, and it
		// is ahead of both branches: the stamp IS the state word the runtime
		// publishes for that state, so spending the fold's generic `cancelled`
		// would say strictly less than the wire does (`CANCELLED_BEFORE_START`).
		stateWord: cancelledBeforeStart
			? CANCELLED_BEFORE_START
			: status === "unknown"
				? unrecognisedStateWord(rawStatus)
				: CHILD_STATE_WORD[status],
		elapsedLabel: clockLabel(clock, nowSeconds),
		startSeconds: clock.startSeconds,
		settledSeconds: clock.settledSeconds,
		contextTokens:
			contextTokens !== null && contextTokens >= 0 ? contextTokens : null,
		contextWindow:
			contextWindow !== null && contextWindow > 0 ? contextWindow : null,
		subtreeCost:
			subtreeCostKnowledge !== "unknown" &&
			subtreeCost !== null &&
			subtreeCost >= 0
				? subtreeCost
				: null,
		subtreeCostKnowledge,
		contextLabel: formatContext(tokens, contextWindow),
		costLabel: formatCost(subtreeCost),
		// Line 2 belongs to live work: a settled row's activity was blanked by the
		// TUI (`:653-660`) to keep the settled tail of the list quiet, and the
		// failure case takes its own field instead.
		activity: isSettled(status)
			? null
			: oneLine(readLatestDetails(job.latest_details)) || null,
		// `§8`: the first line of `error_text` is a failure's one-line summary —
		// the row is the summary, the child's page is the detail.
		errorLine: status === "failed" && errorText ? errorText : null,
		// The failure's WHOLE text and the settled run's wire-clipped result: the
		// reader prints either verbatim (`§5.1`), which is why these are not derived
		// from `errorLine`. `error_text` is NOT gated on the folded status: a runtime
		// whose word this renderer does not recognise still failed, and the reader
		// must be able to show why.
		errorText: fullErrorText || null,
		resultText: cancelledBeforeStart ? null : fullResultText || null,
		childSessionId: wireText(job.session_id) || null,
		parentJobId: wireText(job.parent_job_id) || null,
		// Filled in by `deriveRunDetails`, which is the layer that can see the
		// whole roster: a row cannot count its own children.
		childCount: 0,
		modelLabel: wireText(job.model_label) || null,
		// § 3.5's additive live-input fields: carried only when the wire states
		// them, so an older runtime's row reads `undefined` and not `false`.
		...(typeof job.streaming === "boolean" ? { streaming: job.streaming } : {}),
		...(typeof job.paused === "boolean" ? { paused: job.paused } : {}),
		...(typeof job.input_ready === "boolean"
			? { inputReady: job.input_ready }
			: {}),
		...(typeof job.queued_steers === "number"
			? { queuedSteers: job.queued_steers }
			: {}),
		// `frontend_state.py:1413`, `:1461-1486`: the authoured prompt of the
		// CURRENT launch when the map carries it, else the row's own `prompt`.
		// The brief is ABSENT rather than empty when the wire reported neither: an
		// empty string renders a folded block with one blank row, which claims the
		// parent delegated nothing in as many words.
		// The launch entry is clipped to 200 chars on the wire while `prompt` carries
		// up to 1,000: when the longer one extends the clip, show that, so a reader
		// that cannot point-read the launch row (an older runtime) still degrades to
		// the longest text the roster already holds (review round 1, R1).
		brief:
			launchPrompts[launchMessageId] !== undefined
				? recoverClippedBrief(launchPrompts[launchMessageId], rawPrompt)
				: rawPrompt || null,
		launchMessageId,
		launchPrompts,
	};
};

const deriveTodoItem = (item: unknown): TodoItemView => {
	const record = isRecord(item) ? item : {};
	const rawStatus = wireText(record.status).toLowerCase();
	const known =
		OPEN_TODO_STATUSES.includes(rawStatus as TodoItemStatus) ||
		rawStatus === "done" ||
		rawStatus === "dropped";
	return {
		text: wireText(record.text),
		...(rawStatus === "pending" && record.active === true
			? { active: true }
			: {}),
		// An unrecognised status falls back to the OPEN rendering, never the
		// settled one (`todo_panel.py:1785-1788`): a future status must not
		// silently read as finished work. The child roster now makes the same
		// call, by its own route: an unrecognised status is its own quiet
		// settled state carrying the wire's own word, never `done` (`foldStatus`).
		status: known ? (rawStatus as TodoItemStatus) : "pending",
		reason: wireText(record.reason) || null,
	};
};

export const deriveTodoPhase = (phase: unknown): TodoPhaseView => {
	const record = isRecord(phase) ? phase : {};
	const rawItems = Array.isArray(record.items) ? record.items : [];
	return {
		// Headerless whenever the phase is not NAMED — the implicit phase the
		// backend lazily creates is the one whose name would restate the section
		// label immediately above it (`§6.2`). Applied per PHASE rather than to the
		// whole plan: the single-phase case this used to cover is the same case, and
		// a plan that mixes the implicit phase with a named one now folds only the
		// implicit half instead of heading a `Todos` phase with `To-dos`.
		name: isNamedPhase(phase) ? wireText(record.name) : null,
		items: rawItems.map(deriveTodoItem),
	};
};

/**
 * A wire `Record<string, string>`, ignoring anything that is not a string.
 *
 * `launch_prompts` is `dict[str, str]` on this runtime and a plain object on a
 * newer one; a value the renderer cannot use is dropped rather than coerced, so
 * a malformed map degrades to "no reconciliation" — which the reader treats as
 * "keep the brief and whatever the transcript holds", the safe direction.
 */
const toWireStringMap = (value: unknown): Record<string, string> => {
	if (!isRecord(value)) return {};
	const map: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (key && typeof entry === "string") map[key] = entry;
	}
	return map;
};

const toWireList = (value: unknown): Array<Record<string, unknown>> =>
	Array.isArray(value) ? value.filter(isRecord) : [];

/**
 * Everything the panel draws, from the two lists the renderer already holds.
 *
 * `§8`: the view model is derived, never stored. Child lineage
 * (`parent_job_id`) and a child's own `todos` plan both ride the wire and are
 * deliberately unused here — the roster is flat, as the TUI's is, and the
 * popover shows the SESSION's plan rather than each child's.
 */
/**
 * The duration units `formatWakeDuration` decomposes over, largest first.
 *
 * Milliseconds, and the ORDER is the algorithm: the walk takes the largest unit
 * the value reaches, so a week reads as `1w` rather than `7d`.
 */
const WAKE_DURATION_UNITS: ReadonlyArray<readonly [DurationUnit, number]> = [
	["week", 604_800_000],
	["day", 86_400_000],
	["hour", 3_600_000],
	["minute", 60_000],
	["second", 1_000],
];

/**
 * A wake interval as the TUI spells it (`1h`, `45s`, `1h30m`, `1w`) — a port of
 * `local_operator/harness/wake.py::format_duration`.
 *
 * A PORT rather than the app's own `formatDuration`
 * (`features/chat/session-status/session-duration.ts`), and the choice is the
 * point of that file's own docblock: two spellings of one number is how a
 * desktop app and a terminal come to disagree about the same session's same
 * fact. That helper is a port of `tool_card.py`, it takes SECONDS, it stops at
 * days — a weekly wake would read `7d` where the TUI's band beside the same
 * schedule reads `1w` — and its `100d+` cap is a width device belonging to a
 * six-cell reading in a status strip. The duration a wake's cadence needs is the
 * one `wake.py` defines, so that is the one ported.
 *
 * The two rules the Python carries and this keeps:
 *
 * - **Exact single unit first, but only at the largest unit the value reaches.**
 *   `8h30m` is also exactly `510m`, and rendering it that way round-trips
 *   through the parser while reading nothing like what was asked for.
 * - **Two terms at most, and the second must be a natural count of its unit**,
 *   so `30m` rather than `1h90m`. For `s` — which has no smaller wake unit —
 *   that means under a minute, because `1h61s` reads as a carry error.
 *
 * The `ms` fallback is unreachable for a wake (every `every_ms` is at least
 * `MIN_WAKE_INTERVAL_MS`, one minute) and is kept because a fallback that renders
 * SOMETHING beats one that throws on a value the wire should not have sent.
 */
export const formatWakeDuration = (ms: number): string => {
	for (let index = 0; index < WAKE_DURATION_UNITS.length; index++) {
		const [unit, step] = WAKE_DURATION_UNITS[index];
		if (ms < step) continue;
		// Spelled through the shared localized helper: English stays `1h30m`
		// (narrow CLDR units, compact join), other locales take their own units.
		if (ms % step === 0) return formatDurationUnit(ms / step, unit);
		const head = Math.floor(ms / step);
		const remainder = ms % step;
		for (const [smaller, subStep] of WAKE_DURATION_UNITS.slice(index + 1)) {
			if (remainder % subStep !== 0) continue;
			const quotient = remainder / subStep;
			const cap = smaller === "second" ? 60_000 / subStep : step / subStep;
			if (quotient < cap)
				return formatDurationParts(
					[
						[head, unit],
						[quotient, smaller],
					],
					{ compact: true },
				);
		}
		break;
	}
	return formatDurationUnit(ms, "millisecond");
};

/**
 * The zone a due label shows, as a name where the platform has one.
 *
 * The TUI keeps the zone VISIBLE even on today's instants so UTC is never
 * implied (`format_wake_time`), and `tzname()` is what it prints. A zone name is
 * what makes that readable; the numeric offset is the same fallback the TUI
 * keeps for a zone that has no name.
 *
 * The name is spelled in the ACTIVE locale (`EDT` under `en-US`, `UTC−4` under
 * `fr`), and the formatter is built here rather than asked of the shared layer
 * because `formatDate` returns a whole formatted string: with `timeZoneName` as
 * its only option it prints the DATE beside the zone on every locale measured,
 * and this label needs the one part. `locale` is a parameter rather than a
 * second read of the store, so the caller's tag is the only one this can use.
 */
const wakeZone = (due: Date, locale: string): string => {
	const named = new Intl.DateTimeFormat(locale, { timeZoneName: "short" })
		.formatToParts(due)
		.find((part) => part.type === "timeZoneName")?.value;
	if (named) return named;
	const offset = -due.getTimezoneOffset();
	const sign = offset < 0 ? "-" : "+";
	const abs = Math.abs(offset);
	return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}${String(
		abs % 60,
	).padStart(2, "0")}`;
};

/**
 * A wake's next fire, in the OS local zone where it will actually fire — a port
 * of `local_operator/wakes/display.py::format_wake_time`.
 *
 * The app's other local-time helper (`features/schedules/…/schedule-list-item`)
 * does NOT fit and is not reused, deliberately: it formats through
 * `toLocaleTimeString(navigator.language, …)`, which spells the same instant
 * differently per machine, and it prints NO ZONE — so a reader in a UTC locale
 * gets a bare `9:30` that implies UTC when the wake fires at 09:30 local. This
 * label exists to answer "when does this actually fire", so it keeps the TUI's
 * four rules and hands their SPELLING to the locale the app already renders in:
 *
 * - the local clock, converted from the instant rather than from today's offset,
 *   so the label is right across a DST transition;
 * - a date when the due instant is not on today's local date, and a year when it
 *   is not this year, in the active locale's own month name and element order
 *   (`Mar 14 2026`, `14 mars 2026`, `2026年3月14日`);
 * - the clock in that locale's own convention — a day period where it writes one
 *   (`9:30 AM` under `en`), a 24-hour clock where it does not (`21:30` under
 *   `fr`) — instead of the TUI's fixed `%I:%M %p`;
 * - the zone, always, as the platform's SHORT zone name, in the same locale.
 *
 * The last rule is the one this label does not take verbatim, and the difference
 * is stated rather than glossed (agent review round 1's minor 3): the Python
 * prints `due.tzname()`, the tz database's abbreviation (`AEST`, `CET`), while
 * this formats through `Intl.DateTimeFormat(<locale>, { timeZoneName: "short" })`,
 * whose answer is the ACTIVE LOCALE's name for the zone and is frequently an
 * offset — measured: `en-US`/Sydney gives `GMT+11` where Python gives `AEST`, and
 * `de-DE`/Berlin gives `MEZ` where Python gives `CET`. An offset is still a zone
 * token and it is the same fallback the Python keeps for a nameless zone, so the
 * label stays unambiguous and the divergence is one of SPELLING; a table of
 * abbreviations would be a second tz database in the renderer, which is not a
 * price this label is worth paying.
 *
 * `24h` is the TUI's `display.time_format` setting and this app has no such
 * setting, so the LOCALE's default — not the TUI's fixed 12-hour rule — decides
 * the clock, and the month names and day order come from that same locale.
 * Stated because a reader who has set the terminal to 24-hour will see the two
 * spellings differ: that is a missing preference in this app, not a disagreement
 * about the instant. English is unchanged byte for byte, which
 * `scripts/run-detail-wake-label-locale.test.mjs` pins next to the French case
 * that proves the month name and the clock are locale-driven.
 *
 * The locale is READ from the one store (`currentLocale`, the same one `t()`
 * reads) rather than passed in: a parameter would be a second place to get it
 * wrong, and the components that render this label subscribe through
 * `useI18nLocale()`, so a language change re-renders it with the rest of the
 * pane. The signature stays the two instants the model is derived from.
 *
 * `nowMs` is passed rather than read from the clock for the model's own rule:
 * the derivation is a function of the wire FRAME, so a story that pins `nowMs`
 * (`FIXTURE_NOW_MS`) gets a reproducible label and its frames can be compared.
 * The cost, stated rather than hidden: a session left open across local midnight
 * keeps yesterday's date rule until the next frame arrives — there is no timer
 * here, and `run-details-clock.ts` measures elapsed time, not the date.
 */
export const formatWakeDue = (epochMs: number, nowMs: number): string => {
	const due = new Date(epochMs);
	const now = new Date(nowMs);
	const locale = currentLocale();
	const sameDay =
		due.getFullYear() === now.getFullYear() &&
		due.getMonth() === now.getMonth() &&
		due.getDate() === now.getDate();
	const sameYear = due.getFullYear() === now.getFullYear();
	const date = sameDay ? "" : `${wakeDate(due, locale, sameYear)} `;
	return `${date}${wakeClock(due, locale)} ${wakeZone(due, locale)}`;
};

/**
 * The date half — the locale's own month name and element order.
 *
 * `formatDate` is the shared Intl layer (RFC §2.8: it owns locale resolution and
 * the formatter cache), so the only thing this helper decides is the comma: the
 * label is EMBEDDED in a sentence (`Cancel the wake that fires {due}`), and
 * English's `Mar 14, 2026` would put sentence punctuation inside the
 * placeholder. Stripping it leaves every locale's own order intact —
 * `Mar 14 2026`, `14 mars 2026`, `14. März 2026`, `2026年3月14日` — and keeps the
 * English label byte-identical to the hand-built one it replaces.
 */
const wakeDate = (due: Date, locale: string, sameYear: boolean): string =>
	formatDate(
		due,
		sameYear
			? { month: "short", day: "2-digit" }
			: { month: "short", day: "2-digit", year: "numeric" },
		locale,
	).replace(/,/g, "");

/**
 * The clock half — the locale's own convention: `9:30 AM` where it writes a day
 * period, `21:30` where it writes a 24-hour clock.
 *
 * No `hour12` is pinned, deliberately: pinning it would carry the TUI's fixed
 * 12-hour rule into every locale, and this app has no time-format preference of
 * its own to impose (`formatWakeDue` states the cost).
 */
const wakeClock = (due: Date, locale: string): string =>
	formatTime(due, { hour: "numeric", minute: "2-digit" }, locale);

/**
 * A schedule's recurrence as a reader reads it: `once`, `every 1h30m`, or the
 * bounded form `every 1h30m · 3 left`.
 *
 * `once` for a row with no `every_ms` is the TUI band's own word for the same
 * case (`wake_panel`), so the two surfaces agree about a single-shot schedule.
 *
 * The bounded clause is appended only to a RECURRING schedule: `--limit` rides a
 * `--every` on the wire's create path, so a single shot's `remaining` restates
 * what `once` has already said, and `once · 1 left` is a row saying one thing
 * twice. It is ignored rather than asserted away, because the two fields are
 * independent on the wire and a rarer shape must not blank the label.
 *
 * The count is spelled `3 left` and not the receipt row's `(1, every 6h)`: that
 * envelope is MODEL-FACING markup (`receipt-row-model.ts`'s `wakeReceiptHeadline`
 * strips it off the delivery row for exactly that reason), so it is not a shape
 * a user-facing label should copy.
 *
 * **A spent budget is named as spent** (QA round 1's Q1). `remaining` is derived
 * as `max(limit - fired_count, 0)`, and zero is a reachable state: a bounded
 * schedule fires its last delivery at `next_due_at`, the supervisor retires it on
 * the next pass, and in that window the wire carries the schedule with no budget
 * left. Printing `every 1h · 0 left` there would be arithmetic for a fire that is
 * NOT coming, so zero takes its own word — the reader is told the schedule is
 * finished rather than promised one more delivery. A NEGATIVE count cannot reach
 * this function (the clamp is one line up) and is not defended against here: the
 * wire's own bound is the reader's trust boundary, and a payload below it is a
 * backend defect rather than a label this function should spell — the clamp covers
 * the DERIVED count only (`limit - fired_count`), so a negative sent ON THE WIRE
 * prints as sent, which is round 2's correction to the sentence this replaced.
 */
export const formatWakeCadence = (
	everyMs: number | null,
	remaining: number | null,
): string => {
	if (everyMs === null) return t("ui.chat.run_details.wake.cadence_once");
	// Whole messages per shape rather than `${cadence} · …` glued here, so a
	// locale can reorder the interval and the remaining count.
	const duration = formatWakeDuration(everyMs);
	if (remaining === null)
		return t("ui.chat.run_details.wake.every", { duration });
	if (remaining === 0)
		return t("ui.chat.run_details.wake.cadence_finished", { duration });
	return t("ui.chat.run_details.wake.cadence_remaining", {
		duration,
		remaining,
		// Raw interpolation, as before: a negative wire count prints as sent.
		remaining_display: String(remaining),
	});
};

/**
 * The count clause: `1 wake armed` / `2 wakes armed`.
 *
 * ONE spelling, used by the composer's chip and by the Wakes section's trailing
 * tally. `docs/composer-activity-chips.md` § 2 states the rule this follows —
 * "the count is the model's clause and nothing here tallies" — and the failure
 * it prevents is `1 wake armeds` reaching a user on whichever of the two
 * surfaces was written second.
 *
 * `armed` is the operator's own word for this state ("how many wakes are
 * armed"), and it is the right one here because the chip sits on a composer
 * where the neighbouring counts (`3 to-dos open`, `2 subagents running`) all
 * state a condition. The TUI band's tally says `N scheduled` of the same list,
 * which is that surface's word for its own heading (`wakes/display`'s panel);
 * this is one vocabulary, not two, because both describe an ARMED schedule and
 * neither describes a delivery — `formatWakeCadence` carries the note on why the
 * wake-delivery row's envelope vocabulary is not the one either surface uses.
 */
export const wakeClause = (count: number): string =>
	t("ui.chat.run_details.wake.armed_count", {
		count,
		count_display: String(count),
	});

/**
 * The count clause: `1 monitor armed` / `2 monitors armed`.
 *
 * ONE spelling, used by the composer's chip and by the Monitors section's
 * trailing tally — the rule `wakeClause` states for wakes, and the failure it
 * prevents is the same (`1 monitor armeds` reaching a user on whichever of the
 * two surfaces was written second).
 *
 * `armed` is the design contract's own word for this state ("render armed
 * monitors with health"; `Armed monitor 'loom-pr-1710' (m1)`), and it keeps
 * the composer row's one grammar: beside `2 wakes armed`, a reader reads both
 * counts as "how many X are set up". The TUI band's heading says `N watching`
 * of the same list, which is that surface's word for a header its rows sit
 * directly under; the divergence is stated rather than shared, matching
 * `wakeClause`'s own note about the band's `N scheduled`.
 */
export const monitorClause = (count: number): string =>
	t("ui.chat.run_details.monitor.armed_count", {
		count,
		count_display: String(count),
	});

/**
 * One wire schedule as a row, or `null` when the record carries nothing a user
 * could recognise.
 *
 * The survival rule is deliberately generous and its boundary is written down,
 * because the two ways to get it wrong are both silent: dropping a malformed row
 * hides a wake that WILL fire, and keeping an empty one draws a row with no
 * content under a heading that claims a schedule.
 *
 * - A row with NEITHER a message NOR a readable due instant is dropped. There is
 *   nothing to recognise it by: it has no prompt to read and no time to fire at,
 *   so it could only render as a blank line the section counts.
 * - Everything else is kept, including a row with a prompt and no instant (the
 *   `dueLabel` is `""` and the row leads with its cadence) and a row with an
 *   instant and no prompt (the empty-prompt state the receipt row model records
 *   as reachable: "a wake with no prompt has no body to disclose").
 * - A missing `id` falls back to the row's POSITION in the wire list, which is
 *   also the row's React key — the section is a keyed list and two rows sharing a
 *   key is how one row's content renders in another's place. The fallback is
 *   positional rather than invented because the position is the only thing about
 *   such a row that is genuinely known.
 * - An unrecognised `status`, an extra field or a `remaining` of `0` is NOT a
 *   reason to drop anything: the wire's `WakeState` is `extra="allow"` and these
 *   fields are the backend's, so a stricter reader here would blank a real
 *   schedule the moment the runtime adds a field.
 *
 * A NON-POSITIVE `every_ms` reads as no recurrence at all (`once`, and
 * `everyMs: null`), which is the TUI band's own test for the same field —
 * `if schedule.every_ms` is Python truthiness, so a `0` there renders `once` too.
 * The wire cannot produce one (`every_ms` is declared `ge=MIN_WAKE_INTERVAL_MS`,
 * `harness/wake.py:91`) and the case is written rather than left to fall through
 * because the fall-through is `every 0ms`, a row that states a cadence no
 * scheduler has. The row and its label are decided in ONE place so the two cannot
 * disagree about whether there is a recurrence.
 */
const deriveWake = (
	record: Record<string, unknown>,
	index: number,
	nowMs: number,
): WakeRow | null => {
	const nextDueAt = wireNumber(record.next_due_at);
	const message = wireText(record.message);
	if (message === "" && nextDueAt === null) return null;
	const interval = wireNumber(record.every_ms);
	const everyMs = interval !== null && interval > 0 ? interval : null;
	/*
	 * `remaining` FIRST, and the scheduler's own arithmetic when it is absent.
	 *
	 * The wire's `WakeState` DECLARES `remaining` and neither publishing path ever
	 * fills it (`frontend_state.py::_wake_state` and `attached.py::_cold_wakes` both
	 * validate the schedule's own dump, and the schedule carries `limit` and
	 * `fired_count` rather than a remaining count) — measured on a live backend, a
	 * schedule created with `--limit 3` publishes `limit: 3, fired_count: 0,
	 * remaining: null`. Reading only `remaining` would therefore make the bounded
	 * clause unreachable in the product while it rendered in every fixture that
	 * filled the field, which is the worst shape a defect can take.
	 *
	 * The fallback is the BACKEND's own arithmetic and not an invention:
	 * `harness/wake.py::due_while_down` bounds a catch-up by
	 * `max(schedule.limit - schedule.fired_count, 0)` for exactly this reason. One
	 * expression, so the row and its label cannot disagree about whether the
	 * schedule is bounded; `remaining` wins when a future runtime starts populating
	 * it, so this becomes the fallback rather than a second opinion.
	 */
	const limit = wireNumber(record.limit);
	const remaining =
		wireNumber(record.remaining) ??
		(limit === null
			? null
			: Math.max(limit - (wireNumber(record.fired_count) ?? 0), 0));
	return {
		id: wireText(record.id) || `wake-${index}`,
		createdAt: wireNumber(record.created_at),
		message,
		nextDueAt,
		/*
		 * A schedule with no budget left carries NO due label (QA round 1's Q1).
		 *
		 * `remaining === 0` is reachable: the last bounded delivery fires at
		 * `next_due_at` and the supervisor retires the schedule on its next pass, so
		 * the wire carries it for a while with nothing left to fire. Printing the
		 * instant there would promise a delivery the schedule has no budget for — the
		 * row's cadence ("no deliveries left") is the honest statement, and this is
		 * the same rule the section already follows for a row whose instant is not
		 * readable: the label is what is TRUE, not what the payload happens to hold.
		 */
		dueLabel:
			nextDueAt === null || remaining === 0
				? ""
				: formatWakeDue(nextDueAt, nowMs),
		everyMs,
		remaining,
		cadence: formatWakeCadence(everyMs, remaining),
	};
};

/**
 * The session's armed wakes, soonest fire first.
 *
 * Ordering is by the DUE INSTANT and not by the wire, because the one question
 * this list answers is "what fires next": `frontend.wakes` is published in the
 * backend's own schedule order (`w1`..`w16`), which is creation order, and a
 * reader scanning for the next interruption would have to compare every label
 * themselves.
 *
 * A row with no readable instant sorts LAST rather than first. `Array.sort` is
 * stable, so those rows keep the wire's order among themselves, and the
 * alternative — treating an unknown instant as epoch 0 — would put a row the
 * renderer could not date at the top of a soonest-first list.
 */
export const deriveWakes = (
	wakes: Array<Record<string, unknown>>,
	nowMs: number,
): WakeRow[] =>
	wakes
		.map((record, index) => deriveWake(record, index, nowMs))
		.filter((row): row is WakeRow => row !== null)
		.sort(
			(a, b) =>
				(a.nextDueAt ?? Number.POSITIVE_INFINITY) -
				(b.nextDueAt ?? Number.POSITIVE_INFINITY),
		);

/**
 * The rows the Wakes section shows, and how many it hid.
 *
 * The slice is the model's, matching `visibleSubagents`/`visibleTodoPhases`: the
 * section renders `rows` and its overflow marker counts `hidden`, so the number
 * in the marker and the rows above it cannot come from two different slices.
 * There is no priority carve-out here — unlike the roster, no row of this list
 * is asking for anything (`hasRunDetails`' question), so the honest slice is the
 * first `cap` in fire order.
 */
export const visibleWakes = (
	rows: readonly WakeRow[],
	cap: number = WAKE_ROW_CAP,
): { rows: WakeRow[]; hidden: number } => {
	if (rows.length <= cap) return { rows: [...rows], hidden: 0 };
	return { rows: rows.slice(0, cap), hidden: rows.length - cap };
};

/**
 * One wire monitor as a row, or `null` when the record carries nothing a user
 * could recognise.
 *
 * The survival rule is `deriveWake`'s test with the monitor's own identity
 * field: a row with NEITHER a name NOR a readable due instant has nothing to
 * recognise it by — no label to read and no time to watch — so it could only
 * render as a blank line the section counts. Everything else is kept, including
 * a disabled monitor (the state the design's § 11.3 says must not be invisible
 * on any surface) and a monitor that has not checked yet (its slot reads
 * `waiting`). A missing `id` falls back to the row's POSITION in the wire list,
 * which is the row's React key and the only thing such a row genuinely has.
 *
 * Health follows the band's precedence exactly (`_monitor_fingerprint`), stated
 * once because the pane and the terminal are two readers of one list:
 * `disabled` wins over everything — the ladder parked it, so a failure count
 * would point the reader at the wrong remedy — then the failure count the
 * ladder is walking, else nothing, because an armed monitor that is simply due
 * needs no state word. The reason is whitespace-normalised to one line (the
 * band's own `" ".join(reason.split())`), because it is written from a check's
 * last error and this is a row, not a transcript.
 */
const deriveMonitor = (
	record: Record<string, unknown>,
	index: number,
	nowMs: number,
): MonitorRow | null => {
	const name = wireText(record.name);
	const nextDueAt = wireNumber(record.next_due_at);
	if (name === "" && nextDueAt === null) return null;
	const everyRaw = wireNumber(record.every_ms);
	const everyMs = everyRaw !== null && everyRaw > 0 ? everyRaw : null;
	const disabled = record.disabled === true;
	const failuresRaw = wireNumber(record.consecutive_failures);
	const failures =
		failuresRaw !== null && failuresRaw > 0 ? Math.floor(failuresRaw) : 0;
	const failing = failures > 0;
	const lastRaw = wireNumber(record.last_check_at);
	const lastCheckAt = lastRaw !== null && lastRaw > 0 ? lastRaw : null;
	const checksRaw = wireNumber(record.checks);
	const checks =
		checksRaw !== null && checksRaw > 0 ? Math.floor(checksRaw) : 0;
	return {
		id: wireText(record.id) || `monitor-${index}`,
		createdAt: wireNumber(record.created_at),
		name,
		description: wireText(record.description),
		whenLabel: disabled
			? t("ui.chat.run_details.monitor.disabled")
			: nextDueAt === null
				? t("ui.chat.run_details.monitor.waiting")
				: formatWakeDue(nextDueAt, nowMs),
		interval:
			everyMs === null
				? t("ui.chat.run_details.wake.cadence_once")
				: t("ui.chat.run_details.wake.every", {
						duration: formatWakeDuration(everyMs),
					}),
		lastCheckLabel:
			lastCheckAt === null
				? ""
				: t("ui.chat.run_details.monitor.last_check", {
						when: formatWakeDue(lastCheckAt, nowMs),
					}),
		healthLabel: disabled
			? oneLine(wireText(record.disabled_reason))
			: failing
				? t("ui.chat.run_details.monitor.failed_count", {
						count: failures,
						count_display: String(failures),
					})
				: "",
		alerting: disabled || failing,
		nextDueAt,
		everyMs,
		lastCheckAt,
		checks,
		failures,
		disabled,
	};
};

/**
 * The session's armed monitors, soonest check first.
 *
 * Ordering is by the DUE INSTANT — the rule `deriveWakes` states for schedules,
 * and the one the CLI's own listing applies to monitors
 * (`cli.py::_monitor_rows`: "Soonest first; a monitor with no due time …
 * trails") — so the desktop list and `lop monitor status` cannot disagree about
 * which watch is next. A row with no readable instant sorts LAST rather than
 * first: it is a disabled or not-yet-due monitor, and treating an unknown
 * instant as epoch 0 would put the row a reader cannot date at the top of a
 * soonest-first list. `Array.sort` is stable, so those rows keep the wire's
 * order among themselves.
 */
export const deriveMonitors = (
	monitors: Array<Record<string, unknown>>,
	nowMs: number,
): MonitorRow[] =>
	monitors
		.map((record, index) => deriveMonitor(record, index, nowMs))
		.filter((row): row is MonitorRow => row !== null)
		.sort(
			(a, b) =>
				(a.nextDueAt ?? Number.POSITIVE_INFINITY) -
				(b.nextDueAt ?? Number.POSITIVE_INFINITY),
		);

/**
 * The rows the Monitors section shows, and how many it hid.
 *
 * `visibleWakes`' rule: the slice is the model's, so the section renders `rows`
 * and its overflow marker counts `hidden` from one slice. There is no priority
 * carve-out — no row of this list is asking for anything — so the honest slice
 * is the first `cap` in check order.
 */
export const visibleMonitors = (
	rows: readonly MonitorRow[],
	cap: number = MONITOR_ROW_CAP,
): { rows: MonitorRow[]; hidden: number } => {
	if (rows.length <= cap) return { rows: [...rows], hidden: 0 };
	return { rows: rows.slice(0, cap), hidden: rows.length - cap };
};

export function deriveRunDetails(input: RunDetailsInput): RunDetails {
	const jobs = toWireList(input?.jobs);
	const rawTodos = Array.isArray(input?.todos) ? input.todos : [];
	const nowMs = input?.nowMs ?? Date.now();
	const nowSeconds = nowMs / 1000;

	/*
	 * The wire's rows are an execution snapshot, not a roster.
	 *
	 * `frontend.jobs` is `comms.job_rows()`, which walks the ROOT session's job
	 * manager AND every live child's (`harness/comms.py:799-815`) — so the list
	 * carries, beside the delegated children, the parent's own tool jobs and each
	 * child's own tool calls, all minted by the same ledger as the task rows. A
	 * roster that painted them answered "which sub-agents are running" with the
	 * one child's `bash` call (round 1, Q1/U1-4: `2 running` over a single
	 * delegation, with the bash row sorted above the child it belonged to), and
	 * the same list inflated the tally.
	 *
	 * The discriminator is the row's own `type`, which the wire already stamps,
	 * and the vocabulary is three words as of the video phase: `JobType =
	 * Literal["bash", "task", "video"]` (`harness/jobs.py:216`; the third
	 * literal is the video lane's register type, contract §1.7 G1). A delegated
	 * child's row is `task` (`harness/subagent.py:546`), and EVERY tool row is
	 * `bash` — not the tool's name. A background `eval` registers as `bash`
	 * deliberately, because a settled job's completion is auto-delivered only
	 * for types in `("task", "bash")` and a third literal would silently strip
	 * that delivery (`tools/eval.py:938-945`); the label carries the distinction
	 * instead (`bash: <command>`, `tools/builtin.py:2187`). And a foreground
	 * `read` never gets a row at all: the only two register paths a tool call
	 * has are the shell's own detach moments (`tools/builtin.py:2250`, `:2306`).
	 * The video row joins the JOBS list rather than the roster because it is the
	 * same kind of thing a bash row is — a detached runtime job with no child
	 * conversation to open, whose post-turn rail is this section — and NOT a
	 * delegating child (`deriveChild` needs no second derivation for it: label,
	 * status, `start_time` and `latest_details` are the same fields).
	 *
	 * Membership is therefore a filter on `type` — NOT on `agent_role`, which is a
	 * display field whose default value `task` is suppressed, and NOT on
	 * `session_id`, which a restored row can lack while still being a real child.
	 *
	 * A row with NO `type` at all is kept. Every `JobState` this wire has shipped
	 * carries one, so the case is a runtime this renderer has not met; keeping the
	 * row shows a child that a stricter filter would hide, and the failure this
	 * rule exists to stop is over-reporting work, not losing it.
	 */
	const taskWire: Array<Record<string, unknown>> = [];
	const jobWire: Array<Record<string, unknown>> = [];
	for (const job of jobs) {
		const type = wireText(job.type);
		if (type === "bash" || type === "video" || type === "music") {
			jobWire.push(job);
			continue;
		}
		/*
		 * Every row lands in exactly ONE of the two lists, which is why this is a
		 * PARTITION and not the membership filter it used to be: the rows that are
		 * not children used to be dropped here, and they are now the session's own
		 * activity — the composer's jobs chip counts them and the pane's Jobs section
		 * draws them (`docs/composer-activity-chips.md`).
		 *
		 * Four cases, and the last is written rather than left to a `filter`:
		 *
		 * - `bash` -> `jobWire`, the tool jobs.
		 * - `video` -> `jobWire`, the video lane's detached jobs (contract §1.7
		 *   G1). The video row family's rail — its per-job cancel — lives in this
		 *   section (design spec §2.2), and the row renders through the same
		 *   derivation as its bash siblings.
		 * - `""` or `task` -> `taskWire`, the roster's candidates (the rule above:
		 *   a row with no `type` may be a child this renderer has not been taught).
		 * - any OTHER word -> NEITHER list. An unrecognised `type` is not evidence
		 *   that a row is a delegating child, and it is not evidence that it is a
		 *   shell or video job either; putting it in the roster would repeat round 1's
		 *   over-reporting, and putting it under the Jobs heading would give that
		 *   section a row its own tally does not count. `JobType` has exactly three
		 *   words today (`harness/jobs.py:216`), so this branch is unreachable on the
		 *   wire — which is precisely why it is stated: `frontend.jobs` is a field
		 *   whose vocabulary the RUNTIME owns, and the two lists must not both claim
		 *   a row a future runtime invents.
		 */
		if (type === "" || type === "task") taskWire.push(job);
	}
	const taskRows = taskWire.map((job) => deriveChild(job, nowSeconds));
	/*
	 * The tool jobs, derived through the SAME `deriveChild`. It is type-agnostic
	 * and reads only fields a `bash` row supplies — `label`, `status`,
	 * `start_time`, `settled_at`, and a `latest_details` the tool register paths
	 * leave null — so a second derivation for this list would be a second place
	 * for a state to lose its mark.
	 *
	 * What a bash row can never do is fold to `queued`: the flag is minted only for
	 * a `task` row the capacity gate parked (`harness/jobs.py:1006-1029`,
	 * `harness/subagent.py:655`), so that rung of `activityMark`'s ladder is
	 * unreachable on this list. The ladder is shared anyway — one spelling of "the
	 * busiest open row" is worth more than the rung it cannot reach.
	 */
	const jobRows = jobWire.map((job) => deriveChild(job, nowSeconds));
	/*
	 * `childCount` is the parent/child edges counted over the WHOLE lineage — see
	 * `SubagentRow.childCount` for why it is derived rather than read, and
	 * `rosterMembers` below for why the count and the roster are two different
	 * questions about the same edges.
	 */
	const childrenByParent = new Map<string, number>();
	for (const row of taskRows) {
		if (!row.parentJobId) continue;
		childrenByParent.set(
			row.parentJobId,
			(childrenByParent.get(row.parentJobId) ?? 0) + 1,
		);
	}
	const lineage = taskRows.map((row) => ({
		...row,
		childCount: childrenByParent.get(row.id) ?? 0,
	}));
	const roster = rosterMembers(lineage);
	// The implicit phase is folded per PHASE (`§6.2`), which is `deriveTodoPhase`'s
	// own rule now: it needs no whole-plan flag.
	const todos = rawTodos.map(deriveTodoPhase);
	return {
		subagents: roster,
		lineage,
		jobs: jobRows,
		...todoPlan(todos),
		wakes: deriveWakes(toWireList(input?.wakes), nowMs),
		monitors: deriveMonitors(toWireList(input?.monitors), nowMs),
		openChildren: roster.filter(isOpenRow).length,
		openJobs: jobRows.filter(isOpenRow).length,
		failedChildIds: roster
			.filter((row) => row.status === "failed")
			.map((row) => row.id),
		measuredAtMs: nowMs,
		measuredAtRealMs: Date.now(),
	};
}

/**
 * Which of the session's `task` rows the ROSTER owns (`§ 4`'s membership rule).
 *
 * A roster member is a `task` row whose PARENT is not itself a task row on the
 * wire: its parent is the session, so it launched from the top level. A row
 * whose parent IS present launched from another child and is a DESCENDANT — a
 * grandchild. Painting it as a top-level row double-reported the same work in
 * the tally and beside its own parent (round 1, Q2), and `job-5`'s `N children`
 * control is the documented way to reach it (`§ 5.5`).
 *
 * The absent-parent test rather than `parent_job_id == null`, and the difference
 * is real rather than defensive: `comms.job_rows()` returns a child's raw
 * `parent_job_id` when the record it names is no longer in the graph
 * (`_record(...) is None`, `harness/comms.py:800-812`), and resumed attempts
 * have their predecessor ids dropped from the snapshot entirely
 * (`key not in self._aliases`). A row whose parent is not in the list has no
 * control anywhere that could reach it, so it is a member by construction —
 * which is also why this is expressed as a question about the LIST rather than
 * about the row alone.
 */
const rosterMembers = (lineage: readonly SubagentRow[]): SubagentRow[] => {
	const ids = new Set(lineage.map((row) => row.id));
	return lineage.filter(
		(row) => row.parentJobId === null || !ids.has(row.parentJobId),
	);
};

/**
 * The same model re-measured against a later instant.
 *
 * Only elapsed labels move, and only on children whose clock is still live (no
 * `settled_at`): a settled child's duration is a fact about the job, and
 * everything else here — statuses, activity, error lines, counts, the plan — is
 * likewise a fact about the run rather than about when it was read. So nothing
 * else is recomputed and the wire is never re-read.
 *
 * `nowMs` is passed in the model's own clock, normally as
 * `measuredAtMs + (real elapsed since measurement)`; see `measuredAtMs`.
 *
 * Returns the SAME object when no open child carries a clock, so the ordinary
 * case — a settled roster, or a plan being read with nothing running — takes no
 * re-render at all.
 */
export function retimeRunDetails(
	details: RunDetails,
	nowMs: number,
): RunDetails {
	const subagents = retimeRows(details.subagents, nowMs);
	const lineage = retimeRows(details.lineage, nowMs);
	/*
	 * The tool jobs are re-measured on the same tick, and the rule is the one
	 * above: a running `bash` job's clock is live, and the Jobs section draws its
	 * elapsed label (`NumberRun`). Leaving this list on the wire's own reading
	 * would put the two lists of live work the panel draws side by side — both
	 * measured against the same `measuredAtMs` — on two different clocks.
	 */
	const jobs = retimeRows(details.jobs, nowMs);
	return subagents === details.subagents &&
		lineage === details.lineage &&
		jobs === details.jobs
		? details
		: { ...details, subagents, lineage, jobs };
}

/** One row, re-measured at `nowMs`; returns the same row when nothing moved. */
export function retimeChildRow(row: SubagentRow, nowMs: number): SubagentRow {
	if (row.startSeconds === null || row.settledSeconds !== null) return row;
	const label = clockLabel(row, nowMs / 1000);
	return label === row.elapsedLabel ? row : { ...row, elapsedLabel: label };
}

/**
 * A list of rows re-measured, identity-preserving in BOTH directions.
 *
 * It returns the same ARRAY when no row moved, which is what keeps
 * `retimeRunDetails` on the no-re-render path, and the same ROW objects for the
 * rows that did not move, which keeps a memoised row from repainting beside one
 * that had to.
 */
const retimeRows = (rows: SubagentRow[], nowMs: number): SubagentRow[] => {
	let moved = false;
	const next = rows.map((row) => {
		const retimed = retimeChildRow(row, nowMs);
		if (retimed !== row) moved = true;
		return retimed;
	});
	return moved ? next : rows;
};

/** The transcript and Run details count the whole plan, never its visible slice. */
export function todoPlan(todos: TodoPhaseView[]) {
	const items = todos.flatMap((phase) => phase.items);
	return {
		todos,
		openTodos: items.filter((item) => OPEN_TODO_STATUSES.includes(item.status))
			.length,
		doneTodos: items.filter((item) => item.status === "done").length,
		droppedTodos: items.filter((item) => item.status === "dropped").length,
		totalTodos: items.length,
	};
}
export type TodoPlan = ReturnType<typeof todoPlan>;

/** Whether a phase carries a name of its own rather than the implicit default. */
const isNamedPhase = (phase: unknown): boolean => {
	if (!isRecord(phase)) return false;
	const name = wireText(phase.name);
	return name !== "" && name !== IMPLICIT_PHASE_NAME;
};

/* ------------------------------------------------------------------ */
/* Visibility                                                          */
/* ------------------------------------------------------------------ */

/** The failures among `failedChildIds` the caller has not acknowledged yet. */
export function unseenFailures(
	details: RunDetails | null | undefined,
	seen: SeenFailures = NOTHING_SEEN,
): string[] {
	if (!details) return [];
	return details.failedChildIds.filter((id) => !seen.has(id));
}

/**
 * The failure set a panel that is OPEN acknowledges, continuously (`§3.4`).
 *
 * The rule, in one sentence: **while the panel is open, every failed child whose
 * row is in the rendered slice is acknowledged; when it is closed, nothing is.**
 *
 * `shown` is the rendered slice — `onScreenFailures` over `panelSlice` — and it
 * is accumulated rather than replaced, so a failure whose row leaves the slice
 * for a frame (a roster that sheds, a reconnect that republishes) cannot re-light
 * a dot the reader has already read.
 *
 * **What this replaces, and why the old pair is gone rather than ported.** The
 * popover's rule was bound to two INSTANTS (`acknowledgedOnOpen` at the open,
 * `acknowledgedOnClose` at the close) because opening a transient surface is an
 * event. A persistent pane is not opened, so the transitions have no successor
 * in that shape and both functions are deleted. What survives untouched is the
 * question they were both asked — `onScreenFailures`, the slice the panel
 * actually renders — and `accumulateSeen`, the union they both performed.
 *
 * The property the old design protected is preserved: a failure that arrives
 * while the panel is open and IS in the slice is acknowledged because it is
 * genuinely on screen, which is what the dot claims. The old objection ("the
 * reader may be scrolled down in the plan") was an argument about a popover that
 * could place a row outside the viewport; the roster is the panel's scroll owner
 * and a row in its slice is a row in the list it scrolls.
 *
 * It is a pure function rather than three lines inside a component because the
 * claim being made is about a RULE, and a rule that lives only in a render
 * cannot be asserted — which is exactly how the version this replaces recorded
 * the whole failure set on every change while the panel was open and marked
 * failures the reader had never been shown as read.
 */
export function acknowledgeWhileOpen(
	shown: readonly string[],
	alreadySeen: ReadonlySet<string> = NOTHING_SEEN,
): ReadonlySet<string> {
	return accumulateSeen(alreadySeen, shown);
}

/**
 * Add ids to a seen set, handing back the SAME set when nothing is new.
 *
 * The union every acknowledgement performs, named once because four call sites
 * need it and they have to agree: the failure ledger's continuous
 * acknowledgement, the MCP ledger's, and the tests that pin both. A second
 * implementation beside this one is how the two instants drifted in the first
 * place — the open half was asking a different question from the close half
 * (`onScreenFailures`).
 *
 * It takes the bare `ReadonlySet<string>` rather than `SeenFailures` because the
 * MCP ledger is the same TYPE over a different KEY SPACE: failed child job ids
 * and MCP server names. Sharing the union is safe; sharing the VALUE would not
 * be, which is why each ledger keeps its own set.
 *
 * The identity guarantee is load-bearing rather than tidy: handing back the SAME
 * set when an acknowledgement adds nothing is what lets React bail out of the
 * state update instead of re-rendering the header for a change that did not
 * happen.
 */
export function accumulateSeen(
	previous: ReadonlySet<string>,
	added: readonly string[],
): ReadonlySet<string> {
	if (added.every((id) => previous.has(id))) return previous;
	const next = new Set(previous);
	for (const id of added) next.add(id);
	return next;
}

/**
 * Whether any row's clock is still running, which is the ONE condition that

/**
 * Whether any row's clock is still running, which is the ONE condition that
 * justifies a 1Hz timer (`§8`).
 *
 * A settled child is measured against its own `settled_at`, and a child with no
 * launch time shows no duration at all, so neither of them can go stale and
 * neither of them can pay for a timer. Extracted from `useRunDetailsClock` so
 * the predicate is a rule a test can hold rather than a claim in a comment; what
 * remains outside this file is the timer's LIFETIME — that it starts, ticks and
 * is cleared when the panel closes — which is a behaviour, and is exercised live
 * rather than asserted here.
 */
export function hasLiveChildClock(rows: readonly SubagentRow[]): boolean {
	return rows.some(
		(row) => row.startSeconds !== null && row.settledSeconds === null,
	);
}

/**
 * Whether a child has failed and nobody has looked (`§3.3`).
 *
 * This is the TUI's `note_child_failed` rule (`:1837-1852`) carried over: it is
 * the one state the dock refuses to let the user miss, and the precedent for the
 * trigger's `danger` dot.
 */
export function hasUnseenFailure(
	details: RunDetails | null | undefined,
	seen: SeenFailures = NOTHING_SEEN,
): boolean {
	return unseenFailures(details, seen).length > 0;
}

/**
 * Whether the session has anything OUTSTANDING at all.
 *
 * **No longer a visibility predicate.** The trigger is gated on `details !== null`
 * alone (`§3.3`): a persistent pane's button is not raised by work, it is simply
 * there in a canonical session, so this stopped deciding whether that button
 * exists. What it still answers — "is anything asking for something right now?"
 * — is a fact the PANEL states instead, and the panel's quiet state is the only
 * place it is read (`run-details-panel.tsx`).
 *
 * Settled work alone does not make it true: a finished roster is history, and
 * history lives in the transcript.
 */
export function hasRunDetails(
	details: RunDetails | null | undefined,
	seen: SeenFailures = NOTHING_SEEN,
): details is RunDetails {
	if (!details) return false;
	return (
		details.openChildren > 0 ||
		/*
		 * A running tool job makes the panel non-empty in its own right, which is why
		 * it is in here: without it the pane's quiet line would claim "Nothing in
		 * flight" while the Jobs section directly beneath it draws rows
		 * (`docs/composer-activity-chips.md`; the panel's own note at that branch
		 * says the second sentence must never disagree with what is rendered).
		 */
		details.openJobs > 0 ||
		details.openTodos > 0 ||
		hasUnseenFailure(details, seen)
	);
}

/** `frontend_state.py` `LAUNCH_MESSAGE_ID_PREFIX`: a child's launch row id. */
const LAUNCH_MESSAGE_ID_PREFIX = "subagent-launch:";

type UserRecord = Extract<TranscriptRecord, { kind: "user" }>;

/**
 * Whether the reader should point-read the child's launch row
 * (`subagents.transcript` with `entryId`, review round 1, R1).
 *
 * WHY: the reader loads only the newest page (100 rows), so a busy child's
 * launch row — the one place the WHOLE brief lives — is not on screen, and the
 * roster only carries a 200-char clip of it. Asked only when the tail is known
 * to be partial (`hasMore`) and the row is not already loaded: a short child's
 * first page already holds it, and a finished history without it (a record
 * that predates `launch_message_id`, or a compacted head) has nothing to find.
 */
export function wantsLaunchRow(
	transcript: Pick<TranscriptState, "hasMore" | "index">,
	launchMessageId: string,
): boolean {
	return (
		Boolean(launchMessageId) &&
		transcript.hasMore &&
		!transcript.index.has(launchMessageId)
	);
}

/**
 * The launch row out of a point-read page, or `null`.
 *
 * Matched by id, never by position: a runtime that predates `entry_id`
 * ignores the parameter and answers its newest row instead, and painting that
 * as the brief would be the wrong text with the right label.
 */
export function launchRecordFrom(
	records: readonly TranscriptRecord[],
	launchMessageId: string,
): UserRecord | null {
	for (const record of records)
		if (record.kind === "user" && record.id === launchMessageId) return record;
	return null;
}

/**
 * The reader's transcript with the launch turn placed first when the loaded
 * pages do not hold it.
 *
 * The brief then renders as an ordinary user turn through `CanonicalTranscript`
 * — the parent's own bubble: 8-line clamp, mask fade, Show more, markdown and
 * Copy of the painted text — instead of the mono "Delegated with" block. First
 * is chronologically right: the launch is the child's oldest turn, so older
 * pages, when loaded, land after it. `launch` is the point-read row when the
 * runtime served it, else a stand-in carrying the longest text the roster holds
 * (`row.brief`), so an older runtime degrades to the 1,000-char preview or the
 * clip rather than to nothing. Once paging reaches the real row it is loaded,
 * and the transcript is returned untouched.
 */
export function withLaunchRecord(
	transcript: TranscriptState,
	launch: UserRecord | null,
): TranscriptState {
	if (!launch || transcript.index.has(launch.id)) return transcript;
	const index = new Map<string, number>([[launch.id, 0]]);
	for (const [id, position] of transcript.index) index.set(id, position + 1);
	return { ...transcript, records: [launch, ...transcript.records], index };
}

/**
 * The stand-in launch turn for `withLaunchRecord`, from the roster's brief.
 *
 * `startSeconds` is the job's wire `start_time` in epoch SECONDS (`readClock`),
 * but a record's `ts` is epoch MILLISECONDS — the reducer scales every durable
 * entry the same way (`transcript-reducer.ts`, `Math.round(entry.ts * 1000)`).
 * Passing seconds through stamped the bubble "Jan 21, 1970" (QA Q2 on #1752),
 * so the stand-in converts with the reducer's exact rounding; no clock keeps
 * the reducer's own `0` fallback.
 */
export function standInLaunchRecord(
	launchMessageId: string,
	brief: string | null,
	startSeconds: number | null,
): UserRecord | null {
	if (!launchMessageId || !brief) return null;
	return {
		kind: "user",
		id: launchMessageId,
		ts: startSeconds === null ? 0 : Math.round(startSeconds * 1000),
		text: brief,
		images: [],
	};
}

/**
 * Replace the child's durable launch turns with their concise authored prompts.
 *
 * The port of `SubagentView._chronological_entries` (`subagent_view.py:2520-2570`),
 * and its reason is the one recorded there: the durable launch row carries the
 * full role/team/system preamble, so a reader that does not reconcile it opens
 * on a wall of wrapper text instead of on what the parent actually asked for.
 *
 * The match is a STRING IDENTITY: a durable user row's entry id is the launch's
 * message id (`session/transcript.py:656-672`), and `launch_prompts` holds one
 * entry per collapsed ATTEMPT — so "every attempt alias is reconciled" needs no
 * second lookup here, because each alias's own `subagent-launch:<job_id>` id is
 * already a key of this map.
 *
 * A child whose record predates `launch_message_id` matches nothing and keeps
 * both its brief and whatever the transcript holds. That is the TUI's own chosen
 * failure mode: duplicating wrapper text is safer than rewriting a user row the
 * map cannot actually vouch for.
 *
 * Identity is preserved when nothing matched, because the reader hands the
 * result to a memoised transcript renderer and a fresh array every render would
 * repaint every row for no change.
 */
export function reconcileLaunchTurns(
	records: TranscriptRecord[],
	launchPrompts: Readonly<Record<string, string>>,
): TranscriptRecord[] {
	let changed = false;
	const next = records.map((record) => {
		if (record.kind !== "user") return record;
		const concise = launchPrompts[record.id];
		if (concise === undefined) return record;
		const text = recoverClippedBrief(concise, record.text);
		if (text === record.text) return record;
		changed = true;
		return { ...record, text };
	});
	return changed ? next : records;
}

/**
 * The whole authored brief, recovered from the durable launch row when the
 * wire clipped the concise copy.
 *
 * WHY: `launch_prompts` is bounded at the wire (`JOB_LAUNCH_PROMPT_WIRE_CHARS =
 * 200`, cut as `text[:200] + "…"` by `frontend_state._wire_launch_prompts`), so
 * reconciling the launch row with it alone left the reader's opening bubble at
 * ~3 lines ending `…` — under the user bubble's 8-line clamp, so no Show more
 * ever appeared and the rest of the brief was unreachable (and Copy copied the
 * prefix). The list frame must stay cheap, so raising that bound is the wrong
 * fix; the full text already arrives LAZILY, in the child transcript page the
 * reader fetches anyway: the durable launch row is `preamble + prompt`, and
 * every branch of `harness/subagent.py::_effective_prompt` (and the resume path
 * that prepends `effective_resume`) APPENDS the authored prompt last. So the
 * brief is the suffix of the row starting at the clipped head.
 *
 * CONSTRAINTS: only a value carrying the wire's marker is treated as clipped; a
 * bare `…` is the budget-elided placeholder (`LAUNCH_PROMPT_ELIDED_PLACEHOLDER`)
 * and has no head to match, so it — like a head under `BRIEF_PREFIX_FLOOR`, or
 * one the row does not contain — keeps the concise value exactly as before
 * (never the preamble). The FIRST occurrence is used: preambles are fixed
 * role/team text that cannot carry a 200-char slice of this prompt, but the
 * prompt itself can repeat its own opening (a brief that restates the
 * operator's request later), and the last match would cut it at the
 * restatement while looking complete (review round 1, R2).
 *
 * The same rule recovers from `job.prompt` (the roster's 1,000-char preview),
 * which is how a runtime without the point read still shows more than the clip.
 */
export function recoverClippedBrief(concise: string, durable: string): string {
	if (!BRIEF_TRAILING_ELLIPSIS.test(concise)) return concise;
	const head = concise.replace(BRIEF_TRAILING_ELLIPSIS, "");
	if (head.trim().length < BRIEF_PREFIX_FLOOR) return concise;
	const at = durable.indexOf(head);
	if (at < 0) return concise;
	const full = durable.slice(at);
	// Recovery must only ever ADD text: a suffix no longer than the head means
	// the row held nothing past what the wire already sent.
	return full.length > head.length ? full : concise;
}

/**
 * Whether the transcript already carries the brief, so the reader does not say it
 * twice.
 *
 * It usually does. `launch_prompts` holds the CONCISE authored prompt, the same
 * string `row.brief` is read from (`§5.1`), and `reconcileLaunchTurns` rewrites the
 * durable launch row with it — so in the ordinary case the instruction is already
 * on screen, in its own chronological place, as a normal user turn. Rendering the
 * brief block above it put the same sentence in the pane twice, 12px mono and
 * 14px prose apart (`reader-resumed`), which is the sort of near-duplication that
 * reads as a rendering fault rather than as emphasis.
 *
 * The brief block is therefore the FALLBACK: it renders when the transcript does
 * not already say it — a child whose record predates `launch_message_id` and
 * matched no launch row, exactly the case `reconcileLaunchTurns` documents.
 * Comparing the RECONCILED list (not the raw one) is what makes this agree with
 * what is painted; comparing the brief against the raw rows would keep the block
 * for a preamble the reader never renders.
 *
 * Whitespace-insensitive comparison, because a trailing newline in a stored
 * prompt is not a difference a reader can see — and NOT plain equality, because
 * the wire ABBREVIATES `launch_prompts`. Measured: the live pairing behind
 * `docs/evidence/chat-run-panel-live/README.md` delivered a 201-character entry
 * ending `…` where the row's own `prompt` carries all 264, so the reconciled
 * launch row is a TRUNCATED copy of the brief and equality failed on two strings
 * that say the same thing — the duplication this rule exists to prevent, back
 * through the one path it did not cover. A record whose whole text is a prefix
 * of the brief is that same instruction.
 */
export function briefIsInTranscript(
	records: readonly TranscriptRecord[],
	brief: string | null,
): boolean {
	const wanted = normalizeBrief(brief);
	if (!wanted) return false;
	return records.some((record) => {
		// Only a USER turn can be the launch: an assistant quoting the
		// instruction back at itself is not the instruction.
		if (record.kind !== "user") return false;
		const painted = normalizeBrief(record.text);
		if (!painted) return false;
		if (painted === wanted) return true;
		const head = painted.replace(BRIEF_TRAILING_ELLIPSIS, "").trim();
		// A short prefix is a coincidence (`Run`, `Check the`), not a copy of the
		// same instruction: the floor is what stops a two-word record from
		// silencing a paragraph the reader still needs.
		if (head.length >= BRIEF_PREFIX_FLOOR && wanted.startsWith(head)) {
			return true;
		}
		// The converse: `recoverClippedBrief` now paints the WHOLE brief while
		// `row.brief` is still the wire's clipped copy, so the painted row is
		// the longer of the two and the clipped brief is its prefix.
		const wantedHead = wanted.replace(BRIEF_TRAILING_ELLIPSIS, "").trim();
		return (
			wantedHead !== wanted &&
			wantedHead.length >= BRIEF_PREFIX_FLOOR &&
			painted.startsWith(wantedHead)
		);
	});
}

/*
 * Top-level literals, not inline ones: the project's linter asks for it, and the
 * reason is real rather than stylistic — a regex constructed per call in a
 * function the roster calls per row is a per-row allocation for a constant.
 */
const BRIEF_WHITESPACE = /\s+/g;
const BRIEF_TRAILING_ELLIPSIS = /…+$/;

/** Whitespace-insensitive: two copies of one instruction may wrap differently. */
const normalizeBrief = (text: string | null): string =>
	(text ?? "").replace(BRIEF_WHITESPACE, " ").trim();

/** Shortest prefix that counts as the same instruction (see the rule above). */
const BRIEF_PREFIX_FLOOR = 32;

/**
 * How many lines of the brief are shown before the expander offers the rest.
 *
 * A handful rather than a fixed height: the block is the child's authored
 * instruction, and the design's requirement is only that it reads as a head
 * block and states what expanding would cost (`§5.1`). The TUI states the count
 * for the same reason — `⟨expand⟩` alone cannot tell two more lines from fifty.
 */
export const BRIEF_PREVIEW_LINES = 6;

/** The brief, folded to a summary plus the number of lines withheld. */
export function foldBrief(
	text: string | null,
	maxLines = BRIEF_PREVIEW_LINES,
): { lines: string[]; hidden: number } {
	const lines = (text ?? "").split("\n");
	if (lines.length <= maxLines) return { lines, hidden: 0 };
	return { lines: lines.slice(0, maxLines), hidden: lines.length - maxLines };
}

/* ------------------------------------------------------------------ */
/* MCP servers                                                         */
/* ------------------------------------------------------------------ */

/**
 * The transport states `mcp/manager.py:1330-1341` can report, plus the cold
 * facade's `cold`, which is not a transport state at all: it says no runtime is
 * attached, so there is nothing to be connected TO rather than something wrong.
 *
 * `auth-required` is deliberately its own state on the wire because its fix
 * differs from a dead process's, and a server the operator cannot authenticate
 * is exactly the failure they reported as invisible.
 */
export type McpStatus =
	| "connected"
	| "connecting"
	| "auth-required"
	| "disconnected"
	| "cold";

/**
 * The states that are NOT problems, stated as a negative (`§ 7.3`).
 *
 * The predicate is written as a negation rather than as a positive list of
 * problems, and the reason is the TUI band's own recorded bug on this same data:
 * its `== "failed"` test "only ever matched the projection's own placeholder …
 * so an auth-blocked server projected as `auth-required` and this band stayed calm
 * while the owner's went red" (`tui/app.py:8498-8504`), and `_mcp_status`'s
 * docstring (`:14650`) states the rule the fix adopted: *"Every TERMINAL
 * non-connected state is a failure, named as a negative rather than as equality
 * with "disconnected": the status vocabulary grew `auth-required`, and an
 * equality test on the old string silently stops counting a server whose grant
 * expired."* A two-word positive list has that same defect one vocabulary change
 * later, and the operator's complaint is a MISSED problem: a spurious dot costs
 * one glance and self-clears when the panel is opened, while a missed one is
 * invisible forever.
 *
 * `connecting` is not a problem: the startup gate leaves slow OAuth servers here
 * on every launch, and lighting for it would make a red lamp the normal boot. A
 * queued child is not a failed one, and the same ladder applies. `cold` is not
 * either — no runtime is attached, which is a fact about the session rather than
 * a fault of the server.
 *
 * An unrecognised word IS a problem, and stays QUIET while taking attention: the
 * renderer must not claim a `danger` failure it cannot name (see `MCP_INK`'s
 * fallback in `run-detail-mcp.tsx`), and the two refusals agree on the thing that
 * matters, which is never to claim the GOOD state. `foldStatus` refuses to call
 * an unrecognised child status `done` for the same reason.
 */
const MCP_NOT_A_PROBLEM: readonly string[] = [
	"connected",
	"connecting",
	"cold",
];

/**
 * The remedy on a problem row, as ONE field with three cases (`§ 7.2` amended).
 *
 * One field rather than a hint string plus a control flag, because a row must not
 * be able to render a control and a sentence at the same time. `words` is the
 * case the panel cannot act on — a stdio server or one whose config declares
 * another `auth.type`, where a browser flow is a hard refusal
 * (`server_rejects_oauth`) — and it carries the sentence instead, in the app's own
 * control vocabulary, because a fix the reader cannot find is not a hint.
 *
 * The panel STARTS these two operations and the backend owns them: the panel
 * never writes configuration (`docs/run-sidebar.md` § 7.2, amended in this
 * change).
 */
export type McpRemedy =
	| { kind: "grant" }
	| { kind: "key" }
	| { kind: "reconnect" }
	| { kind: "words"; label: string };

/**
 * The remedy sentence for a state no control on this surface can fix.
 *
 * `auth-required` is an OAuth-grant condition, so for a server whose transport
 * cannot do OAuth the configuration surface is where its credentials live —
 * which is the section's own control vocabulary (`Grant account access` lives
 * there, over the same `env`/`headers` map).
 */
const MCP_WORDS: Record<string, string> = {
	// A getter so the sentence resolves in the locale active when the row is
	// derived (per render), not the one active when this module loaded.
	get "auth-required"() {
		return t("ui.chat.run_details.mcp.credentials_in_settings");
	},
};

/**
 * The app's own control words for the remedies a problem row can carry out.
 *
 * Here rather than beside either control that renders one, because two surfaces
 * now speak them: the run panel's action line and the sign-in dialog's failure
 * state (`mcp-failure.ts` routes the reader to the same remedies). One state must
 * not acquire two spellings, and a table copied into the second surface is how
 * `Grant account access` becomes `Sign in` on one screen and not the other.
 *
 * `reload` is a READ of the config from disk — it writes nothing — so it is
 * offered from a failure state next to the operations the panel already starts:
 * a `${NAME}` reference added to the server's config is picked up by it and by
 * nothing else this surface owns.
 */
export const MCP_CONTROL_WORD = {
	/*
	 * Getters, not values: both surfaces read a word at render, and a value
	 * resolved at import time would keep the start-up language after a live
	 * locale switch.
	 */
	get grant(): string {
		return t("ui.chat.run_details.mcp.control.grant");
	},
	get key(): string {
		return t("ui.chat.run_details.mcp.control.key");
	},
	get reconnect(): string {
		return t("ui.chat.run_details.mcp.control.reconnect");
	},
	get reload(): string {
		return t("ui.chat.run_details.mcp.control.reload");
	},
};

/**
 * A sign-in this surface started, as the READ carries it (`mcp.list` returns
 * `operations`, `MCPDesktop.snapshot()` at `mcp/desktop.py:152`).
 *
 * Rendered from the polled list rather than from the POST's response, because
 * the pane must also show a grant started elsewhere — the TUI, another
 * conversation — and a second source could disagree with the first about whether
 * a sign-in is running.
 */
export type McpGrantState = {
	id: string;
	action: string;
	/**
	 * The states a ROW can be in — and `complete` is deliberately not one of them.
	 *
	 * The backend keeps settled operations for the rest of the session (they are
	 * evicted only when the dict reaches 64, `mcp/desktop.py`), so a completed
	 * `reauth` from twenty minutes ago sits in the read beside a server whose
	 * credential has since expired. Rendering that op would say "the sign-in
	 * finished" about a row that is a problem AGAIN — and, because the action line
	 * gates on the op before the remedy, it would delete the row's control and its
	 * sentence for the rest of the session (code review round 1, finding 1). What a
	 * finished sign-in means for a row is the row's own status on the next read, and
	 * that read is 5 s away, so the fold DROPS `complete` rather than inventing a
	 * fifth rendering for it (`mcpGrantStates`).
	 */
	status: "running" | "failed" | "cancelled";
	/**
	 * Whether the grant deleted the stored credential before it re-consented.
	 *
	 * `grants.py:168-175` records that a cancel between the delete and the
	 * reconnect leaves the server with NO credential, so "cancelled" alone would
	 * send the reader to a server that cannot connect.
	 */
	credentialRemoved: boolean;
};

/** One configured MCP server, as the panel's MCP section renders it. */
export type McpServerRow = {
	name: string;
	/**
	 * The wire's own status word, VERBATIM.
	 *
	 * A word this renderer has not been taught is carried through rather than
	 * folded, because folding it is how a broken server comes to read as a
	 * working one — the failure the operator reported.
	 */
	status: string;
	/** Whether this row is asking for something (see `MCP_PROBLEM_STATUSES`). */
	problem: boolean;
	/** `tool_count`, on a connected server only; `null` when nothing reported it. */
	toolCount: number | null;
	/**
	 * The quiet qualifier: the config's owned scope, else the source it came from.
	 *
	 * One string rather than two because both answer the same reader question —
	 * "where is this server configured?" — and a row that printed both would spend
	 * its scarcest column on a distinction only the settings page acts on.
	 */
	scope: string | null;
	/**
	 * The server's transport, verbatim (`stdio` / `http`), or `null` when the
	 * payload did not say.
	 *
	 * Read because the OAuth decision turns on it (`§ 3.3`): a stdio child can
	 * never complete a browser sign-in, which the backend's own
	 * `server_rejects_oauth` states as a hard refusal.
	 */
	transport: string | null;
	/**
	 * The credential REFERENCE IDs the server's own config declares — `secret_refs[].id`,
	 * deduped, and never `environment_keys`/`header_keys`.
	 *
	 * Those two are the config MAP KEYS, i.e. the destination a value is bound INTO
	 * (`Authorization`, `API_KEY`), not the name the resolver looks up: seeding a form
	 * from them wrote `Authorization` while `#1125` read `${HUBSPOT_TOKEN}`, and the save
	 * looked successful while the reference stayed unresolved (code review round 2,
	 * R2-2). `public_secret_refs` publishes `{id, bindings}` from pristine config, so the
	 * ID here is the one the store and the resolver share; a backend that sends no refs
	 * yields NO fields rather than a guessed binding.
	 *
	 * The payload publishes IDs and bindings only — never a value and never a
	 * template — which is exactly what a key-entry form needs: one field per
	 * declared ID, no value to pre-fill and none to leak into a frame.
	 */
	keyNames: string[];
	/**
	 * Whether this server's transport can do OAuth, or `null` for "unknown".
	 *
	 * `null` is the NORMAL state, not an error: `public_server_config` publishes
	 * `False` only when `server_rejects_oauth` says never
	 * (`mcp/desktop.py:104-116`), so an http server with no explicit refusal
	 * arrives as unknown and is offered the control (`§ 3.3-2`).
	 */
	oauthSupported: boolean | null;
	/** The sign-in this server has in flight, or `null` when it has none shown. */
	grant: McpGrantState | null;
	/** The remedy for a problem row, `null` on every row the panel cannot fix. */
	remedy: McpRemedy | null;
	/**
	 * The wire's own failure text for this server, when the read carries one.
	 *
	 * `mcp.list` does NOT carry it — `MCPDesktop.snapshot()` publishes name,
	 * status, tool count and config, and nothing else — so this comes from the
	 * canonical projection's `frontend.mcp_servers[].error`
	 * (`frontend_state._mcp_state`, fed from `mcp_startup.failures`), which is the
	 * only place the runtime states WHY a server failed to come up: QA's dead
	 * command produced `[Errno 2] No such file or directory: '/nonexistent/…'`
	 * and the pane offered a reconnect hint instead (round 1, U1-8).
	 *
	 * That projection is otherwise a CHANGE SIGNAL and never a rendering source
	 * (`use-mcp-servers.ts`: it can be minutes stale and cannot build this row).
	 * The error is the one field it can state and this read cannot, so it is
	 * rendered — but only on a row the RENDERED read already calls a problem, so
	 * a startup failure cannot contradict a live `connected`.
	 */
	errorText: string | null;
};

/**
 * Fold the `mcp.list` payload's server rows (`mcp/desktop.py:127-152`).
 *
 * Deliberately tolerant, like `deriveRunDetails`: this is JSON off a backend
 * that may be older or newer than the renderer, so a row missing every field
 * still renders as a named server in an unknown state rather than throwing.
 *
 * A row with NO NAME is dropped instead: it cannot be pointed at, and a nameless
 * "problem" would light a dot no surface could ever acknowledge.
 *
 * Sorted by name so the list is stable across refetches — the payload's own
 * order is config load order, which shifts as configuration is edited, and a
 * section that reorders itself every 15 s is a section nobody can read.
 */
export function deriveMcpServers(
	rows: unknown,
	/**
	 * The canonical projection's per-server failure text, keyed by name.
	 *
	 * Optional, and absent from every caller that has no canonical session (the
	 * story set, the legacy path): a row then falls back to its remedy line, which
	 * is the behaviour this section shipped with.
	 */
	errors: Readonly<Record<string, string>> = {},
	/**
	 * The `mcp.list` document's own `operations`, from the read the panel already
	 * polls.
	 *
	 * A SECOND ARGUMENT rather than a second query: one read answers "is this
	 * server connected" and "is a sign-in running for it", so the two facts cannot
	 * disagree on screen, and the pane costs no extra timer (`§ 3.2`). Optional
	 * because a caller with no operations still builds rows — it just shows no
	 * grant state.
	 */
	operations: unknown = [],
): McpServerRow[] {
	const grants = mcpGrantStates(operations);
	return toWireList(rows)
		.map((row) => {
			const name = wireText(row.name);
			if (!name) return null;
			// `cold` is the documented default for a payload that does not say: it
			// claims nothing about a server it knows nothing about, where a default of
			// `connected` would be a lie and `disconnected` a false alarm.
			const status = wireText(row.status) || "cold";
			const problem = !MCP_NOT_A_PROBLEM.includes(status);
			const transport = wireText(row.transport) || null;
			const oauthSupported =
				typeof row.transport_oauth_supported === "boolean"
					? row.transport_oauth_supported
					: null;
			/*
			 * The SECRET-REFERENCE IDs, deduped, in the backend's declared order —
			 * never `environment_keys`/`header_keys`, which are the config map keys
			 * (the destination field a value is bound INTO).
			 *
			 * `headers: {"Authorization": "Bearer ${HUBSPOT_TOKEN}"}` must store
			 * `HUBSPOT_TOKEN`. Seeding the form from the map keys wrote
			 * `Authorization` instead, so the resolver still reported the reference
			 * missing after a save the dialog called successful (review R2-2), and a
			 * shared wrong ID could overwrite an unrelated server's credential. One ID
			 * can be bound into several fields, so the dedupe is by ID.
			 *
			 * An older backend sends no `secret_refs` at all: that yields NO fields
			 * rather than a guessed binding, because a form that writes an invented ID
			 * is worse than one honest sentence about needing a newer backend.
			 */
			const keyNames = (Array.isArray(row.secret_refs) ? row.secret_refs : [])
				.map((ref) =>
					wireText(
						ref && typeof ref === "object" && "id" in ref ? ref.id : null,
					),
				)
				.filter((name, index, all) => name && all.indexOf(name) === index);
			return {
				name,
				status,
				problem,
				// Only a connected server has a meaningful tool count: a disconnected
				// one reports the tools its last session knew about, and printing that
				// beside `disconnected` would claim tools that are not reachable.
				toolCount: status === "connected" ? wireNumber(row.tool_count) : null,
				keyNames,
				transport,
				oauthSupported,
				// Only while this row is still asking for something, unless the sign-in is
				// still RUNNING: a terminal `failed` op must not sit under a live
				// `connected` row until the backend evicts it (64 ops,
				// `mcp/desktop.py:222-228`), which is what `§ 3.2`'s rule prevents.
				grant:
					grants.get(name) &&
					(problem || grants.get(name)?.status === "running")
						? (grants.get(name) as McpGrantState)
						: null,
				// `owned_scope` is the field the route actually sends (`§ 7.1`: the
				// Settings section reads a `scope` key that does not exist on this
				// payload, and that bug is deliberately not copied here). The fallback is
				// the source config's BASENAME: a full path in the qualifier column would
				// spend the row's widest segment on something the reader cannot act on,
				// and its tail is the only part that says which file it came from.
				scope: wireText(row.owned_scope) || sourceBasename(row.source) || null,
				remedy: problem
					? mcpRemedyFor({
							status,
							transport,
							oauthSupported,
							keyNames,
						})
					: null,
				// Renderable only on a problem row: see the field's own note for why a
				// stale startup failure must not sit under a healthy word.
				errorText: problem ? wireText(errors[name]) || null : null,
			};
		})
		.filter((row): row is McpServerRow => row !== null)
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** Both separators, at module level: a regex literal inside the function would be
 * rebuilt per call, which is the lint rule this satisfies (`useTopLevelRegex`). */
const PATH_SEPARATORS = /[\\/]/;

/**
 * The remedy this surface can carry out for one problem state, or the sentence
 * for the states it cannot (`§ 3.3`).
 *
 * The decision is made from the ROW'S OWN PAYLOAD, in this order:
 *
 * 1. **A declared secret reference wins over the status word**, for every
 *    not-working state (`disconnected`, `auth-required`) on a server whose config
 *    DECLARES it cannot do OAuth. This ordering IS the fix for review R2-4: a
 *    server whose key is missing or wrong does not report `auth-required` at
 *    all. Isolated loopback servers answering a real 401 and a real 403, and a
 *    real failed stdio initialize, each produced `disconnected` — so judging
 *    `disconnected` first offered Reconnect, and only Reconnect, to precisely
 *    the rows a key would fix.
 *
 *    The OAuth half is a KNOWN-IMPOSSIBLE test — `transport_oauth_supported ===
 *    false`, which `public_server_config` publishes for a config that rejects
 *    OAuth (`mcp/desktop.py:115`), plus the stdio transport — and deliberately
 *    NOT "not known to be supported". An unknown-OAuth http server that also
 *    declares a reference is genuinely ambiguous, and claiming `Enter API key`
 *    on the row while the dialog's own probe then opens the browser would put
 *    two labels on one press. Unknown therefore keeps the grant, and the SHARED
 *    dialog resolves the real answer from its probe.
 *
 *    `cold` is deliberately NOT here: a cold read is the facade saying it could
 *    not reach a live runtime, so it is not a problem row at all
 *    (`MCP_NOT_A_PROBLEM`) and this function is never asked about one. Offering
 *    a key control there would claim a diagnosis nobody made. The first-run
 *    case the operator asked for — `/mcp login <name>` on a server that has
 *    never started — is served instead by the shared dialog, which probes the
 *    NAMED server itself and opens the key popout on its answer rather than on
 *    a row's status word.
 * 2. `disconnected` with nothing declared is transport-level, and the shipped
 *    control for it is `connect` (`manager.reconnect_server`), so: Reconnect.
 * 3. `auth-required` on a transport that cannot do OAuth — a stdio child, or a
 *    config that declares another `auth.type` (`server_rejects_oauth`) — can
 *    never complete a browser flow, and by (1) has no reference to offer, so it
 *    keeps words and points at the surface that owns the configuration.
 * 4. every other `auth-required` gets the grant. `transport_oauth_supported` is
 *    `null` for an http server in the normal case (`§ 1.5`: the backend
 *    publishes `False` only for a definite refusal), so "unknown" must be
 *    offered the control rather than treated as a refusal.
 * 5. an unrecognised word gets nothing: a fix for a word this build cannot name
 *    would be a guess.
 *
 * The remedy chooses which control the row offers. It never decides the outcome:
 * the shared dialog re-probes the named server and resolves the real transition
 * there (`mcp-auth-dialog.tsx`), so a stale remedy cannot start the wrong flow
 * (R2-6).
 */
export const mcpRemedyFor = (server: {
	status: string;
	transport: string | null;
	oauthSupported: boolean | null;
	/**
	 * The secret-reference IDs this server's config declares, if any.
	 *
	 * A stdio child's `env` and an HTTP server's `headers` hold `${NAME}`
	 * references; the VALUES live in the ENCRYPTED secret store, which the owner
	 * writes through its own bounded MCP credential op. So a server whose
	 * transport cannot do OAuth is not unfixable from here: where the backend
	 * publishes a reference, this surface can write that secret and reconnect.
	 *
	 * Empty means the backend declared nothing (or is too old to publish
	 * references), and then no key control is offered at all.
	 */
	keyNames: readonly string[];
}): McpRemedy | null => {
	if (
		["disconnected", "auth-required"].includes(server.status) &&
		server.keyNames.length > 0 &&
		(server.oauthSupported === false || server.transport === "stdio")
	)
		return { kind: "key" };
	if (server.status === "disconnected") return { kind: "reconnect" };
	if (server.status !== "auth-required") return null;
	if (server.transport === "stdio" || server.oauthSupported === false) {
		if (server.keyNames.length > 0) return { kind: "key" };
		return {
			kind: "words",
			label: MCP_WORDS["auth-required"],
		};
	}
	return { kind: "grant" };
};

/** The four operation states this build has been taught, and no others. */
const MCP_GRANT_STATUSES = [
	"running",
	"complete",
	"failed",
	"cancelled",
] as const;

/**
 * The newest grant operation per server name, from the read's own `operations`.
 *
 * Newest by `created_at`, because the backend keeps 64 operations and evicts the
 * oldest (`mcp/desktop.py:222-228`): a name can hold a `failed` op beside a later
 * `complete` one, and the row has to render the LATEST statement about it —
 * including that the credential was removed, which is the one thing that
 * distinguishes "cancelled, try again" from "cancelled, and your credential is
 * gone" (`grants.py:168-175`).
 *
 * An operation whose status this build has not been taught is DROPPED rather than
 * folded to the nearest word: the same refusal an unrecognised server status
 * gets, and for the same reason — a row must not claim a sign-in is running when
 * the word is one it cannot read.
 *
 * And a newest op that is `complete` yields NO entry at all, which is a decision
 * rather than an omission: `complete` is a statement about a sign-in that
 * finished, not about the server now, and every row that carries it is judged by
 * its own status on the next read. Keeping it would blank a problem row's remedy
 * for the rest of the session (`McpGrantState["status"]`). The word stays in the
 * PARSED vocabulary above so a stale `failed` op beside a newer `complete` one
 * cannot win the fold by the `complete` one being dropped early.
 */
/**
 * One operation, with the status word still as the WIRE spells it.
 *
 * The wire vocabulary is wider than the rendered one on purpose: `complete` is
 * parsed so that a stale `failed` beside it cannot win the newest-wins fold, and
 * then dropped when the map is built (`McpGrantState["status"]`). Comparing
 * against `McpGrantState["status"]` here would ask the compiler whether a
 * rendered state is a wire state, which is the question this split answers.
 */
type WireGrantState = Omit<McpGrantState, "status"> & {
	status: (typeof MCP_GRANT_STATUSES)[number];
	createdAt: number;
};

export const mcpGrantStates = (
	operations: unknown,
): Map<string, McpGrantState> => {
	const newest = new Map<string, WireGrantState>();
	for (const row of toWireList(operations)) {
		const name = wireText(row.name);
		const id = wireText(row.id);
		const status = wireText(row.status);
		if (!name || !id) continue;
		if (
			!MCP_GRANT_STATUSES.includes(
				status as (typeof MCP_GRANT_STATUSES)[number],
			)
		) {
			continue;
		}
		const createdAt = wireNumber(row.created_at) ?? 0;
		const current = newest.get(name);
		if (current && current.createdAt > createdAt) continue;
		newest.set(name, {
			id,
			action: wireText(row.action) || "reauth",
			status: status as WireGrantState["status"],
			credentialRemoved: row.credential_removed === true,
			createdAt,
		});
	}
	const states = new Map<string, McpGrantState>();
	for (const [name, { createdAt: _createdAt, ...state }] of newest) {
		if (state.status === "complete") continue;
		// The cast is the `continue` above, spelled for the compiler: a state that is
		// not `complete` is one of the three the row can render.
		states.set(name, state as McpGrantState);
	}
	return states;
};

/**
 * Whether ANY operation in the read is still running.
 *
 * The backend allows one grant per session under `self.lock` (`mcp/desktop.py`),
 * and the lock is the reason every control must be disabled while one runs: a
 * press from another row is refused with the route's single opaque 409 sentence,
 * which this surface cannot turn into a cause. Read off the DOCUMENT's own
 * `operations` rather than off the folded rows, because a row exists only where
 * the read carries a server: an operation for a server that was removed, renamed
 * or written out of `mcp.json` by another window still holds the backend lock
 * while no row would show it (code review round 1, finding 5).
 *
 * `operations` is unknown-shaped on purpose — it comes straight off the wire —
 * and anything this build cannot read counts as not running, which is the same
 * direction the fold refuses in.
 */
export const mcpGrantInFlight = (operations: unknown): boolean =>
	toWireList(operations).some((row) => wireText(row.status) === "running");

/** The last path segment of a config source, or `""` when there is none.
 *
 * The qualifier column wants `mcp.json`, not
 * `/Users/someone/.local-operator/mcp.json`: a full path spends the row's widest
 * segment on something the reader cannot act on, and its tail is the only part
 * that says which file the server came from.
 */
const sourceBasename = (value: unknown): string => {
	const source = wireText(value);
	if (!source) return "";
	const parts = source.split(PATH_SEPARATORS);
	return parts[parts.length - 1] ?? "";
};

/**
 * Whether the whole payload is the cold facade's.
 *
 * The route's cold branch stamps `"status": "cold"` on every configured server
 * and `cold: true` on the envelope (`desktop_lifecycle.py:111-134`), so the rows
 * already say it and the envelope's flag cannot disagree with them — both come
 * from the same branch. Reading it off the rows avoids threading a second field
 * through the hook, the page and the pane for a fact the rows carry.
 *
 * It matters because `cold` is the SECTION's state rather than the row's: a
 * per-row status column would print one jargon word N times, and the tally would
 * read `0 of N connected`, which claims three servers are down when in truth none
 * was asked to be up.
 */
export function mcpServersAreCold(rows: readonly McpServerRow[]): boolean {
	return rows.length > 0 && rows.every((row) => row.status === "cold");
}

/**
 * The canonical projection's per-server failure text, keyed by name.
 *
 * The DIAGNOSIS half of an MCP problem row (`McpServerRow.errorText`), and the
 * only field of `frontend.mcp_servers` this pane renders: `mcp.list` reports
 * status, tool count and config and nothing about WHY a server is down, while
 * the canonical state carries the runtime's own failure strings from
 * `mcp_startup.failures` (`frontend_state._mcp_state`). Without it the section
 * offered a remedy that cannot work for a server broken by its own command
 * (round 1, U1-8).
 *
 * Names with no error are absent rather than empty, so a lookup miss and an
 * empty failure are the same thing to the caller — there is nothing to print
 * either way. The projection is otherwise a CHANGE SIGNAL and not a rendering
 * source (it can be minutes stale), so nothing else from it is carried here.
 */
export function mcpErrorTexts(rows: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	for (const row of toWireList(rows)) {
		const name = wireText(row.name);
		const error = wireText(row.error);
		if (name && error) out[name] = error;
	}
	return out;
}

/**
 * A server row's tool count (`1 tool` / `12 tools`), one spelling for the row's
 * trailing value and its expanded detail line. `count_display` is the raw
 * `String(count)` the template literal printed, so English stays ungrouped.
 */
export const mcpToolCount = (count: number): string =>
	t("ui.chat.run_details.mcp.tool_count", {
		count,
		count_display: String(count),
	});

/**
 * The MCP section's trailing tally, in the model because the TRIGGER already
 * counts the same servers there and the two must not disagree.
 *
 * Same grammar as its two sibling sections (label left, quiet right-aligned
 * tally) and its own rule: the connected count against the whole list, plus the
 * problem count when there is one. Those are two different facts rather than one
 * restated — `connecting` is neither connected nor a problem, so the healthy
 * count does not imply the problem count — which is why `§ 6.2`'s
 * de-duplication argument does not apply here.
 *
 * The problem clause AGREES with the trigger's own label, and the agreement is
 * enforced by construction rather than by two spellings that happen to match:
 * `runDetailTriggerLabel` says `1 MCP server needs attention` while this section
 * said `1 need attention` for the same server (round 1, U1-7/Q7) — one count,
 * two spellings, one of them ungrammatical, on the two surfaces a single reader
 * sees together. Both now call `attentionClause`/`attentionVerb` below, which is
 * the only place the verb is chosen (round 3's last nit).
 */
export function mcpTally(
	rows: readonly McpServerRow[],
	maxChars?: number,
): string {
	if (mcpServersAreCold(rows)) return t(MCP_COLD_LINE);
	const connected = rows.filter((row) => row.status === "connected").length;
	const problems = rows.filter((row) => row.problem).length;
	const base = t("ui.chat.run_details.mcp.connected_tally", {
		total: rows.length,
		connected_display: String(connected),
		total_display: String(rows.length),
	});
	if (problems === 0) return base;
	const full = `${base} · ${attentionClause(problems)}`;
	/*
	 * The ATTENTION CLAUSE sheds first, and it is the only term that can: the base
	 * is the number the reader acts on (`2 of 11 connected`), while the clause says
	 * which of them are asking for something — useful, and the first thing to give
	 * when the pane is too narrow to hold both. This is the same eviction rule the
	 * other sections' tallies follow, applied at the one segment boundary this
	 * sentence has.
	 *
	 * WHY IT NEEDS A BUDGET AT ALL (`§ 8`, design round 2's D8): the warm header is
	 * the only section header in the pane that never called `tallyBudget`, and it
	 * shares its line with a `shrink-0` label. At the 303px the fit change renders
	 * at 1024x673 with the rail expanded, CSS `truncate` cut it mid-word —
	 * `2 of 11 connected · 8 need atte…` — where the same string is complete at 419.
	 * A BUDGET cannot make the sentence fit; it makes the SECTION decide what to
	 * drop, which is the difference between `2 of 11 connected` and a word cut in
	 * half.
	 *
	 * The base is left un-shed even when it exceeds the budget: it is 17 characters
	 * against a 37-character budget at the pane's own 320px floor, so the case does
	 * not arise, and inventing a shorter form would replace the count the reader
	 * wants with one they have to decode.
	 */
	if (maxChars !== undefined && full.length > maxChars) return base;
	return full;
}

/**
 * The cold sentence, and why it replaces the tally rather than annotating it.
 *
 * With no runtime attached there IS no status to report, so the section shows
 * which servers are CONFIGURED — worth having on its own — and says plainly that
 * nothing was checked. It is one line for the whole section because the route's
 * cold branch stamps `status: "cold"` on EVERY row, so a per-row word would
 * print one jargon term N times and the tally would read `0 of N connected`,
 * claiming three servers are down when none was asked to be up. It lights no
 * dot, because nothing is wrong.
 */
export const MCP_COLD_LINE = "ui.chat.run_details.mcp.cold_label";

/** Every MCP name that is asking for something right now. */
export function mcpProblemNames(rows: readonly McpServerRow[]): string[] {
	return rows.filter((row) => row.problem).map((row) => row.name);
}

/**
 * The MCP ledger's whole rule, in one pure function: **prune, then union**.
 *
 * `seen' = seen ∩ problems(rows)`, and then the rows on screen are acknowledged.
 *
 * The prune is the RE-ARM rule (`§ 7.3`) and it exists because this ledger's key
 * space is one that RECURS: a server NAME outlives the problem. A server
 * acknowledged while `auth-required`, whose grant is later repaired and which
 * then breaks again, would stay silent forever under `accumulateSeen`'s
 * union-never-subtract rule — and that failure is invisible by construction,
 * since no frame of a correctly-quiet dot can distinguish "acknowledged" from
 * "never re-armed". `auth-required` is re-checked on the backend's own 60s clock
 * (`AUTH_REVALIDATE_INTERVAL_S`), so a heal-and-break-again cycle is ordinary,
 * not hypothetical.
 *
 * The CHILD ledger needs no such rule and the asymmetry is not an oversight: a
 * job id names one EPISODE, so a set that never subtracts is exactly right for
 * it.
 *
 * The caller evaluates this only while the list is on screen (`§ 3.4`), so a
 * reader covering the section neither acknowledges nor prunes — the set is left
 * exactly as the reader found it.
 */
export function acknowledgeMcpWhileShown(
	rows: readonly McpServerRow[],
	seen: ReadonlySet<string> = NOTHING_SEEN,
): ReadonlySet<string> {
	const problems = mcpProblemNames(rows);
	const stillBroken = new Set(problems.filter((name) => seen.has(name)));
	const next = accumulateSeen(stillBroken, problems);
	/*
	 * Hand back the CALLER's set when nothing changed — no new problem, nothing
	 * pruned. The identity guarantee is the same one `accumulateSeen` makes and for
	 * the same reason: the trigger updates state during its own render, so a fresh
	 * set on the ordinary evaluation (the rows did not move) would re-render the
	 * header on every frame for a status nobody learned.
	 */
	if (next.size === seen.size && [...next].every((name) => seen.has(name))) {
		return seen;
	}
	return next;
}

/**
 * The MCP rows that are asking for something and nobody has looked at yet.
 *
 * The failure dot's rule (`§ 3.4`) applies unchanged, over this key space. The
 * rendered slice and the whole set are the same list here: the MCP section has NO
 * CAP (`§ 7.2`), because a cap is an answer to an unbounded stream of children
 * rather than to the finite servers a user configured — and a cap here would put
 * a problem behind a control.
 */
export function unseenMcpProblems(
	rows: readonly McpServerRow[],
	seen: ReadonlySet<string> = NOTHING_SEEN,
): string[] {
	return rows
		.filter((row) => row.problem && !seen.has(row.name))
		.map((row) => row.name);
}

/** Whether the MCP section has a problem nobody has looked at. */
export function hasUnseenMcpProblem(
	rows: readonly McpServerRow[],
	seen: ReadonlySet<string> = NOTHING_SEEN,
): boolean {
	return unseenMcpProblems(rows, seen).length > 0;
}

/* ------------------------------------------------------------------ */
/* Section tallies                                                     */
/* ------------------------------------------------------------------ */

/**
 * Keep whole segments from the front until the run stops fitting.
 *
 * Clause shedding, never truncation (`§4.1`, `§6.2`): a tally cut mid-segment
 * reads as a broken count — `2 running · 1 do…` states a number and hides what
 * it counts — so segments go whole, worst-first, from the end. The first segment
 * always survives, even alone over budget: dropping it would leave the label
 * saying nothing, which is worse than saying the most important thing at full
 * width.
 */
const shedSegments = (segments: string[], maxChars?: number): string => {
	if (segments.length === 0) return "";
	if (maxChars === undefined) return segments.join(SEAM);
	let kept = segments.slice(0, 1);
	for (const segment of segments.slice(1)) {
		if ([...kept, segment].join(SEAM).length > maxChars) break;
		kept = [...kept, segment];
	}
	return kept.join(SEAM);
};

/**
 * The header's own paddings (`px-3`) plus the 8px gap between the label and the
 * tally: the fixed steal every tally pays before its own text. */
const TALLY_CHROME_PX = 12 + 8 + 12;

/**
 * `Subagents` at `text-meta` — the WIDER of the two section labels (`To-dos` is
 * the other), so one budget fits both sections.
 */
const TALLY_LABEL_PX = 66;

/**
 * The advance of one `text-meta` character in the average tally string.
 *
 * Measured, not chosen: the committed `chat-run-panel/narrow-800` frame draws
 * `2 running · 1 queued · 1 failed · 1 interr…` across x562-784, i.e. 222px for
 * 43 characters = 5.16px. Rounded UP to 6px so the budget errs short — an
 * under-budget sheds one whole segment earlier, while an over-budget is the
 * mid-word ellipsis this exists to prevent.
 */
const TALLY_CHAR_PX = 6;

/**
 * The fewest characters a tally is worth drawing: four, so `2 of …` is the
 * shortest thing that still carries a count and a denominator. Below this the
 * header shows its label alone — see `tallyFitsInline`.
 */
const MIN_TALLY_CHARS = 4;

/**
 * Whether the pane can show a section's label AND any tally at all on one line.
 *
 * A section header is a `shrink-0` label beside a `min-w-0 flex-1 truncate` tally,
 * so below the width where the two can share the line the TALLY is the box that
 * gives: it shrinks to ZERO, which is not an elision the reader can see but a
 * value that is gone and looks like nothing was ever there. Measured at the app's
 * own 800x600 floor with the rail expanded (79px pane): `2 of 8 closed` and
 * `2 of 11 connected` were both `clientWidth 0`. A value that cannot be shown is
 * therefore NOT DRAWN rather than collapsed — the same rule the row grammar above
 * applies to a trailing value, one element along.
 *
 * The budget is the chart the tallies themselves already use (`tallyBudget`'s own
 * chrome plus label width), so the two cannot disagree about how much room the
 * line has: a section that sheds a segment for its budget sheds the whole tally
 * here for the same reason.
 */
export const tallyFitsInline = (paneWidth: number): boolean => {
	const width =
		Number.isFinite(paneWidth) && paneWidth > 0 ? paneWidth : FALLBACK_PANE_PX;
	return (
		width - TALLY_CHROME_PX - TALLY_LABEL_PX >= MIN_TALLY_CHARS * TALLY_CHAR_PX
	);
};

/**
 * The fallback for a pane width that is not a usable number at all: 420, the
 * rung the record's default state measured (the pane is resizable over a
 * continuous 320..1200 range, `§ 8`).
 *
 * It USED to mirror the store's run-panel default, which was 420; the slot's one
 * default is 640 now (`DEFAULT_RIGHT_SLOT_WIDTH`, #872 follow-up) and this is
 * deliberately NOT moved with it: a fallback decides how much a pane that has no
 * width sheds, and 420 is the middle of the three widths the record does
 * measure, whereas a width nobody could measure is not evidence the pane is
 * wide. Duplicated rather than imported for the reason it always was: importing
 * the store here would drag zustand into a module that is otherwise pure
 * arithmetic — the module the model test bundles and runs without a DOM. The
 * real width is passed in by the pane (`chat-content.tsx`).
 */
const FALLBACK_PANE_PX = 420;

/**
 * How many characters a section's trailing tally may occupy, from the PANE's own
 * width.
 *
 * The pane is resizable over a continuous 320..1200 range (`§ 8`), so a budget
 * pinned to the default was wrong at the pane's own floor: `subagentTally`'s 48
 * characters fit 420px and burst 320px, where the CSS `truncate` then cut the
 * value mid-word (`… 1 interr…`) — the failure clause shedding exists to
 * prevent, arriving through the one path shedding does not cover.
 *
 * A width that is not a finite positive number falls back to the design's
 * default rather than propagating: `Math.max(1, NaN)` is `NaN`, and a `NaN`
 * budget makes the shedding comparison false for every segment — i.e. it would
 * silently degrade to "shed nothing", which is the clipping failure again.
 */
export const tallyBudget = (paneWidth: number): number => {
	const width =
		Number.isFinite(paneWidth) && paneWidth > 0 ? paneWidth : FALLBACK_PANE_PX;
	return Math.max(
		1,
		Math.floor((width - TALLY_CHROME_PX - TALLY_LABEL_PX) / TALLY_CHAR_PX),
	);
};

/**
 * The subagents section's trailing tally: `2 running · 1 done`.
 *
 * Order is the eviction ladder read left to right — the states that need
 * attention first — so shedding from the end drops the quietest fact first and
 * the tally degrades toward the one number that matters. `gone` and an
 * unrecognised word sort last for the same reason: they are rare, quiet, and
 * neither of them is a count the reader acts on.
 */
export function subagentTally(
	rows: SubagentRow[],
	maxChars?: number,
	/*
	 * Defaults to the roster this function is named for; the Jobs section passes
	 * `"job"` so its tally's participles agree with « tâche » rather than with
	 * « sous-agent » (`RunRowKind`).
	 */
	kind: RunRowKind = "subagent",
): string {
	const segments: string[] = [];
	for (const status of [
		"running",
		"queued",
		"failed",
		"interrupted",
		"paused",
		"cancelled",
		"done",
		"gone",
		"unknown",
	] as ChildStatus[]) {
		const matched = rows.filter((row) => row.status === status);
		if (matched.length === 0) continue;
		/*
		 * Grouped by the row's own WORD rather than by the folded state, because
		 * an unrecognised word is the wire's and two rows can carry two of them
		 * (`"1 reticulating · 1 frobnicating"`) — one segment saying "2
		 * unrecognised" would be a number the reader cannot trace to a row.
		 */
		const words = new Map<string, number>();
		for (const row of matched) {
			words.set(row.stateWord, (words.get(row.stateWord) ?? 0) + 1);
		}
		for (const [word, count] of words) {
			segments.push(stateTally(count, word, kind));
		}
	}
	return shedSegments(segments, maxChars);
}

/**
 * The to-dos section's trailing tally: `10 of 14 closed · 1 dropped`.
 *
 * **`closed` is closure — done OR dropped — and it is the word the phase model
 * already uses** (`TodoPhaseView.closed`). One word for one fact, or the section
 * and the model beneath it disagree: a tally that said `9 of 14 done` over a
 * phase closure of `4/5` was counting two different things under two spellings,
 * with nothing on screen saying which was which.
 *
 * `resolved` was that word and it was WRONG, not merely redundant: `3 of 3
 * resolved · 1 dropped` is uncheckable against the three rows under it when one
 * of them is the dropped one (3 + 1 > 3), and `§8`'s "every claim checkable" is
 * the clause it broke. `closed` is true of both settled states, which is what
 * the count actually means.
 *
 * The `dropped` segment is the breakdown of that closure, not a second count:
 * `closed` says how much of the plan is finished with, and `dropped` says how
 * much of it was abandoned rather than done. Both facts are worth stating — a
 * plan that quietly abandoned a third of itself should not read like one that
 * completed — which is why the word survives alongside the count that contains
 * it.
 */
export function todoTally(
	details: TodoPlan | null | undefined,
	maxChars?: number,
): string {
	if (!details) return "";
	const segments = [
		t("ui.chat.run_details.todos.tally_closed", {
			closed: closedTodos(details),
			total: details.totalTodos,
		}),
		...(details.droppedTodos > 0
			? [
					t("ui.chat.run_details.todos.tally_dropped", {
						count: details.droppedTodos,
					}),
				]
			: []),
	];
	return shedSegments(segments, maxChars);
}

/**
 * How much of the plan is finished with, in the one sense of "finished with"
 * this surface uses: done plus dropped. The TUI's `RESOLVED_STATUSES`.
 */
export function closedTodos(details: TodoPlan): number {
	return details.doneTodos + details.droppedTodos;
}

/* ------------------------------------------------------------------ */
/* Overflow                                                            */
/* ------------------------------------------------------------------ */

/**
 * The clock a row is ranked by when ranks tie: when it settled, or when it
 * started if it has not. Both are epoch SECONDS on the wire.
 *
 * The TUI ties by `-index`, and that is correct THERE because `job_ids` is its
 * own list in start order, so a later index IS a later start. It is wrong here:
 * `frontend.jobs` is not append-ordered. QA measured a nine-child live roster as
 * `Hold, Canvas failure, Role, Slow, File inventory, Arithmetic, Broken tier,
 * Quiet window, Clock` — no time order in either direction — because the list is
 * whatever the comms graph and the execution ledgers hand back. Index is not a
 * timestamp, and reading it as one selected an arbitrary subset of settled rows
 * (the two MOST RECENT completions ended up behind `+N more` while the two
 * oldest stayed on screen) and let the list's own order change between frames.
 */
const recencyKey = (row: SubagentRow): number | null =>
	row.settledSeconds ?? row.startSeconds;

/**
 * `b` before `a` when `b` is newer, with no clock at all ordered last.
 *
 * "No clock at all" is the epoch-zero row — a child that never launched
 * (`init`'s own `start_time: 0`) — and it is not a timestamp either: ranking it
 * by the wire's position would reinstate the bug above for exactly the rows that
 * have nothing to be newest BY. It goes after every row that does have a clock,
 * and rows with no clock keep the wire's order between themselves.
 */
const byRecency = (a: SubagentRow, b: SubagentRow): number => {
	const at = recencyKey(a);
	const bt = recencyKey(b);
	if (at !== null && bt !== null) return at === bt ? 0 : bt - at;
	if (at === null && bt === null) return 0;
	return at === null ? 1 : -1;
};

/**
 * Whether a failed row is still inside its attention window at `nowSeconds`.
 *
 * Only `failed` rows are in the failure attention window (`false` for any other
 * status). A failed row with no usable `settledSeconds` stamp stays in the
 * window as a safe fallback — without a settle clock we cannot prove it has
 * aged out — and a future stamp (`age < 0`) likewise counts as fresh. The
 * boundary is INCLUSIVE at exactly `SUBAGENT_FAILURE_ATTENTION_S`.
 */
export function isFailureInAttentionWindow(
	row: SubagentRow,
	nowSeconds: number,
): boolean {
	if (row.status !== "failed") return false;
	if (row.settledSeconds === null || row.settledSeconds <= 0) return true;
	return nowSeconds - row.settledSeconds <= SUBAGENT_FAILURE_ATTENTION_S;
}

/**
 * The shared cross-surface priority ladder, evaluated at `nowSeconds` (epoch s):
 *
 * - `0`: `running`, `queued` — live work always outranks failures;
 * - `1`: `failed` still inside `SUBAGENT_FAILURE_ATTENTION_S` of settling;
 * - `2`: `interrupted`, `paused` — open/parked work that is not live-running;
 * - `3`: `done`, `cancelled`, `gone`, `unknown` — quietly settled / default;
 * - `4`: `failed` past its attention window — floats to the bottom.
 *
 * Mirrors the TUI's time-windowed priority rank (`subagent_panel.py`) and the
 * daemon projection's `SUBAGENT_FAILURE_ATTENTION_S` ordering in
 * `local_operator/harness/jobs.py`.
 */
export function subagentPriorityRank(
	row: SubagentRow,
	nowSeconds: number,
): number {
	switch (row.status) {
		case "running":
		case "queued":
			return 0;
		case "failed":
			return isFailureInAttentionWindow(row, nowSeconds) ? 1 : 4;
		case "interrupted":
		case "paused":
			return 2;
		default:
			return 3;
	}
}

/** Rank at `nowSeconds`, then recency. Stable, so equal rows keep input order. */
export const compareSubagentsByPriority = (
	a: SubagentRow,
	b: SubagentRow,
	nowSeconds: number,
): number =>
	subagentPriorityRank(a, nowSeconds) - subagentPriorityRank(b, nowSeconds) ||
	byRecency(a, b);

/**
 * The rows the roster shows, and how many it had to hide.
 *
 * Ordering is `compareSubagentsByPriority` at `nowMs`: running/queued first,
 * then recent failures (inside `SUBAGENT_FAILURE_ATTENTION_S`), then
 * interrupted/paused, then quietly settled, and finally aged-out failures,
 * ties to the NEWEST by the child's own clock. It is applied to the WHOLE
 * roster rather than only to the overflowing one, so the slice simply takes the
 * first `cap` rows of that order.
 *
 * There is deliberately NO failure-reservation swap. The old backward walk
 * swapped dropped failures into `kept` over any `status !== "failed"` row —
 * which could evict a RUNNING child to pin an arbitrarily old failure on screen
 * forever. Under the time-windowed ladder a recent failure beyond `cap` already
 * sits behind only running/queued or other recent failures, so plain slicing
 * can never put a quiet settled row ahead of a recent failure while old
 * failures drop out first.
 */
export function visibleSubagents(
	rows: readonly SubagentRow[],
	/**
	 * How many rows fit. The collapsed roster's cap by default, and the `+N more`
	 * disclosure's own bound when the reader expands it (`§ 4`, item 3) — a bound
	 * the reader asked for rather than one the surface decided.
	 */
	cap: number = SUBAGENT_ROW_CAP,
	/** Epoch milliseconds the attention window is evaluated at. */
	nowMs: number = Date.now(),
): {
	rows: SubagentRow[];
	hidden: number;
} {
	const nowSeconds = nowMs / 1000;
	const ordered = [...rows].sort((a, b) =>
		compareSubagentsByPriority(a, b, nowSeconds),
	);
	return {
		rows: ordered.slice(0, cap),
		hidden: Math.max(0, ordered.length - cap),
	};
}

/**
 * The subagents section's slice: the rows it renders, and how many it hid.
 *
 * This is the ONE slice the section and the `danger` dot are both built from, and
 * it is named rather than spelled at each end because the two ends can drift: a
 * filter or a cap applied at the PANEL's call site would leave the
 * acknowledgement predicates counting a slice the reader was never shown, so past
 * the cap a failure behind `+N more` would be marked read by a panel that never
 * displayed it (`§3.3`). The panel renders `panelSlice(...).rows` and
 * `visibleFailures` counts failures out of the same call, so the two are one
 * expression — and `scripts/run-detail-model.test.mjs` pins BOTH call sites by
 * source text, because a model test cannot see which slice a component renders.
 *
 * A renamed or re-tuned slice still has to come through here, which is the point:
 * the cap and the time-windowed priority order all live in `visibleSubagents`,
 * and nothing but the panel's own rendering may narrow them further.
 */
export function panelSlice(
	rows: readonly SubagentRow[],
	/**
	 * The cap to slice by. Defaulted, and defaulted to the COLLAPSED one on
	 * purpose: this function is what the `danger` dot's acknowledgement counts
	 * out of, and `§ 3.4` fixes that slice as the collapsed roster's. An expanded
	 * roster therefore renders more rows than the dot's slice holds — expanding
	 * reveals a row without acknowledging it — which is the design's own
	 * definition of "the rendered slice" rather than an oversight here.
	 */
	cap: number = SUBAGENT_ROW_CAP,
	/** Epoch milliseconds the attention window is evaluated at. */
	nowMs: number = Date.now(),
): {
	rows: SubagentRow[];
	hidden: number;
} {
	return visibleSubagents(rows, cap, nowMs);
}

/**
 * `<OverviewCard>`'s subagent partition at `nowSeconds` (epoch seconds).
 *
 * - `activeRows`: open rows (`running`, `queued`, `paused` — `isOpenRow`) plus
 *   failures still inside the attention window, ordered by
 *   `compareSubagentsByPriority`: live work first, then recent failures, then
 *   `paused`. Old failures can never crowd running sessions out of the active
 *   list or its `OVERVIEW_SECTION_ROW_CAP` preview.
 * - `settledRows`: everything else — quietly settled rows (`done`, `cancelled`,
 *   `interrupted`, `gone`, `unknown`) PLUS aged-out failed rows — in their
 *   existing input order so settled history does not churn. Aged-out failures
 *   fold behind the existing `Show {count} finished` disclosure.
 */
export function overviewSubagentSlices(
	rows: readonly SubagentRow[],
	nowSeconds: number,
): {
	activeRows: SubagentRow[];
	settledRows: SubagentRow[];
} {
	const activeRows: SubagentRow[] = [];
	const settledRows: SubagentRow[] = [];
	for (const row of rows) {
		if (
			isOpenRow(row) ||
			(row.status === "failed" && isFailureInAttentionWindow(row, nowSeconds))
		) {
			activeRows.push(row);
		} else {
			settledRows.push(row);
		}
	}
	activeRows.sort((a, b) => compareSubagentsByPriority(a, b, nowSeconds));
	return { activeRows, settledRows };
}

/** Cushion past the inclusive expiry instant before re-reading the clock. */
const FAILURE_EXPIRY_CUSHION_MS = 25;

/**
 * Model-clock epoch milliseconds of the next upcoming failure-window expiry
 * among `rows`, or `null` when no row has a finite one ahead.
 *
 * Used to schedule a SINGLE one-shot timer at the exact boundary rather than a
 * 1Hz interval: the inclusive boundary (`age <= 900`) leaves the window just
 * after `settled_at + SUBAGENT_FAILURE_ATTENTION_S`, so the returned instant
 * includes a small cushion past the exact edge (also absorbing float rounding
 * when epoch ms is divided back to seconds). Failed rows without a positive
 * `settledSeconds` never expire on a clock and therefore schedule nothing —
 * they must not spin an immediate timer loop.
 */
export function nextSubagentFailureExpiryMs(
	rows: readonly SubagentRow[],
	nowMs: number,
): number | null {
	const nowSeconds = nowMs / 1000;
	let soonestMs: number | null = null;
	for (const row of rows) {
		if (
			row.status !== "failed" ||
			!isFailureInAttentionWindow(row, nowSeconds)
		) {
			continue;
		}
		if (row.settledSeconds === null || row.settledSeconds <= 0) continue;
		const expiryMs =
			row.settledSeconds * 1000 +
			SUBAGENT_FAILURE_ATTENTION_S * 1000 +
			FAILURE_EXPIRY_CUSHION_MS;
		if (soonestMs === null || expiryMs < soonestMs) soonestMs = expiryMs;
	}
	return soonestMs;
}

/**
 * The failed children the roster's VISIBLE slice puts on screen (`§3.3`).
 *
 * The other half of the `danger` dot's promise, and the reason it is a function
 * here rather than a few lines in the trigger: "a child failed and you have not
 * looked" is answered by which rows the reader could actually see, and the
 * slice that decides that is the same one the panel renders (`panelSlice`) —
 * the cap and the time-windowed rank order both apply at `nowMs`, so a failure
 * behind `+N more` is not in this list and keeps its dot.
 */
export function visibleFailures(
	rows: readonly SubagentRow[],
	nowMs: number = Date.now(),
): string[] {
	return panelSlice(rows, undefined, nowMs)
		.rows.filter((row) => row.status === "failed")
		.map((row) => row.id);
}

/**
 * The failures a panel OPEN at this instant puts on screen — the ONE predicate
 * both acknowledgement ledgers are asked about (`§3.3`).
 *
 * It is `visibleFailures(details.subagents)` and nothing more, and it is a named
 * function rather than that expression written twice because two instants of the
 * RETIRED trigger drifted apart over exactly this expression: its close half
 * asked `visibleFailures` while its open half asked `details.failedChildIds` —
 * the WHOLE roster — so past the cap a failure behind the disclosure was marked
 * read by an open that never displayed it. A name both call sites share is what
 * makes that a compile-visible edit rather than a silent difference, and it is
 * still the single expression the two ledgers on the live trigger share, so the
 * name is kept even though the popover that motivated it is gone.
 *
 * `details` may be null (the trigger's ref is read at click time), and a null
 * view model has no rows to show.
 */
export function onScreenFailures(
	details: RunDetails | null | undefined,
	nowMs: number = Date.now(),
): string[] {
	return visibleFailures(details?.subagents ?? [], nowMs);
}

/**
 * The rows the to-dos section shows, and how many it hid.
 *
 * `§6.3`: cap the item rows at `TODO_ITEM_CAP`, **never dropping an open or
 * blocked item**. Within that, the OLDEST closed rows go first — earliest phase
 * first, and within a phase the earlier item first — so a long plan sheds the
 * settled work at its start and keeps its recent end plus every item that is
 * still asking for something.
 *
 * **The direction is load-bearing and is not interchangeable.** Shedding the
 * NEWEST closed rows instead reads as a plan that stopped recording: the recent
 * end is the part a reader is checking against the live work, and a phase that
 * keeps its oldest rows while losing the ones just finished looks like it lost
 * track. It is also what the TUI's own budget does (`todo_panel.py`), which is
 * the model this ports.
 *
 * The hidden rows are attributed per phase rather than only totalled: a plan
 * that went from fourteen rows to ten has to say WHERE the four went, or every
 * phase header below the cut is silently unaccountable to the rows under it.
 *
 * The cap is a ceiling, not a guarantee: ten open items are ten rows, because
 * the alternative is hiding work the user has to act on.
 */
export function visibleTodoPhases(phases: TodoPhaseView[]): {
	phases: TodoPhaseSlice[];
	hidden: number;
} {
	const total = phases.reduce((sum, phase) => sum + phase.items.length, 0);
	if (total <= TODO_ITEM_CAP) {
		return {
			phases: phases.map((phase) => ({ ...phase, hidden: 0 })),
			hidden: 0,
		};
	}

	const isOpen = (item: TodoItemView): boolean =>
		OPEN_TODO_STATUSES.includes(item.status);
	const closedCount = phases.reduce(
		(sum, phase) => sum + phase.items.filter((item) => !isOpen(item)).length,
		0,
	);
	const openCount = total - closedCount;
	const closedBudget = Math.max(0, TODO_ITEM_CAP - openCount);
	// How many of the plan's closed rows fall off the FRONT: the oldest first.
	const shed = Math.max(0, closedCount - closedBudget);

	let seenClosed = 0;
	const slices = phases.map((phase) => {
		const items: TodoItemView[] = [];
		let hidden = 0;
		for (const item of phase.items) {
			if (isOpen(item)) {
				items.push(item);
				continue;
			}
			// A closed row's position in the plan's own closed sequence decides
			// whether it survives, which is what makes the shed oldest-first
			// across phase boundaries rather than per phase.
			const index = seenClosed++;
			if (index < shed) hidden += 1;
			else items.push(item);
		}
		return { ...phase, items, hidden };
	});
	return {
		phases: slices,
		hidden: slices.reduce((sum, phase) => sum + phase.hidden, 0),
	};
}

/* ------------------------------------------------------------------ */
/* Trigger copy                                                        */
/* ------------------------------------------------------------------ */

/**
 * The state word in a clause, from the mark the chip leads with.
 *
 * `CHILD_STATE_WORD` is the roster's own table, so the chips say what a roster
 * row says about the same state — `queued` and `paused` included, which is the
 * half that was missing while the clause hardcoded `running`.
 *
 * The parameter is `OpenChildStatus`, the mark's own union, rather than a looser
 * `ChildStatus` with a cast: `activityMark` can only return one of the three, all
 * three are keys of the table, so the lookup is total and there is no
 * unreachable `?? state` arm (agent review round 2, n2).
 */

/**
 * The word a clause uses for the set: the STATE's word when every open row is in
 * that state, the FAMILY's word when they are not.
 *
 * `open` is the model's own vocabulary (`openChildren`, `openJobs`,
 * `OPEN_CHILD_STATUSES`), and it is the word the plan chip one slot to the left
 * already teaches (`1 to-do open`). It is true of all three open states by
 * construction, so the mixed case cannot drift back into a claim the rows deny
 * (design round 2, D6). It is also NARROWER than the state word it replaces, so it
 * cannot cost the row a line.
 */
const tallyWord = (tally: ActivityTally): OpenChildStatus | "open" =>
	tally.markCount === tally.count ? tally.mark : "open";

/**
 * The busiest state, for the strings that have room for it: the chip's accessible
 * name and its tooltip, one line above it in the same column.
 *
 * The ON-SURFACE text stays the narrow one, and the mark itself is `aria-hidden`
 * by the roster's contract — so without this the only reading a screen reader gets
 * of a mixed set would be the family word, which names the count and not the work
 * that is running. It is the same derivation over the same tally as the clause, so
 * the two strings cannot state different numbers.
 */
export const busiestClause = (
	tally: ActivityTally,
	/* The chip's own family, so the state agrees with its noun (`RunRowKind`). */
	kind: RunRowKind,
): string =>
	tally.markCount === tally.count
		? ""
		: t("ui.chat.run_details.chip.busiest", {
				clause: stateTally(tally.markCount, CHILD_STATE_WORD[tally.mark], kind),
			});

/**
 * The subagent clause: `1 subagent running`, `2 subagents queued` when the open set
 * is uniform, `40 subagents open` when it is not.
 *
 * EXPORTED for the same reason as `todoClause` below, and by the same precedent:
 * the composer's subagents chip states the fact the trigger's tooltip states, one
 * above the other in the same column, and a second pluralisation is how the two
 * come to disagree about one number.
 *
 * It takes the TALLY and not a count (see `activityTally`), and it takes the WORD
 * from `tallyWord` rather than from the mark directly: the count is every OPEN row
 * and the mark is the busiest one, so the mark's own word beside the open total
 * would claim work that is not happening whenever rows are parked behind a running
 * few (design round 2, D6). Uniform, the state's word; mixed, the family's — and
 * the busiest state then travels in `busiestClause`, on the accessible name.
 */
export const childClause = (tally: ActivityTally): string =>
	// One full-sentence ICU plural per state word, never an English noun and
	// state spliced into a frame: the noun's form agrees with the count AND the
	// state (ru `2 субагента выполняются`), which only the translator can spell.
	t(SUBAGENT_CLAUSE_KEY[tallyWord(tally)], { count: tally.count });

const SUBAGENT_CLAUSE_KEY = {
	running: "ui.chat.run_details.chip.subagents_running",
	queued: "ui.chat.run_details.chip.subagents_queued",
	paused: "ui.chat.run_details.chip.subagents_paused",
	open: "ui.chat.run_details.chip.subagents_open",
} as const satisfies Record<OpenChildStatus | "open", WithParams>;

const JOB_CLAUSE_KEY = {
	running: "ui.chat.run_details.chip.jobs_running",
	queued: "ui.chat.run_details.chip.jobs_queued",
	paused: "ui.chat.run_details.chip.jobs_paused",
	open: "ui.chat.run_details.chip.jobs_open",
} as const satisfies Record<OpenChildStatus | "open", WithParams>;

/**
 * The tool-job clause: `1 job running`, `3 jobs running`.
 *
 * `job` rather than `bash`, which is the word the WIRE uses for the row
 * (`harness/jobs.py:216`): `bash` is the runtime's name for the mechanism and
 * this is a sentence a user reads above their composer. The pane's section is
 * headed `Jobs` for the same reason, and these two are the pair that has to
 * agree — the chip names the count and the section names the rows.
 *
 * The clause carries the LADDER's word rather than a hardcoded `running`, and the
 * docblock that used to argue `running` was "safe here" because a tool row is
 * running-or-queued is gone with the argument: the ladder is shared, the wire's
 * `queued` flag is minted only for `task` rows today, and a sentence that is true
 * because of a claim about the backend is the kind of thing this file exists to
 * avoid. If a future `JobType` can be parked, the clause already says so.
 *
 * Since design round 2's D6 the word comes from `tallyWord`, so what the clause
 * says is the state's word when every open tool row shares it and the family's
 * (`3 jobs open`) when they do not — the same rule as the subagent clause, one
 * surface over, and the busiest state reaches the chip's accessible name through
 * `busiestClause`.
 */
export const jobClause = (tally: ActivityTally): string =>
	t(JOB_CLAUSE_KEY[tallyWord(tally)], { count: tally.count });

/**
 * The two counts that decide the plan's clause: how much is still open, and how
 * much was abandoned rather than finished.
 *
 * Both are read off one `RunDetails`, and the pair is the parameter's whole
 * point: a settled plan's clause depends on how it settled, so there is no
 * shape of this call that can claim the plan finished cleanly without being
 * handed the dropped count that would contradict it.
 */
type TodoClauseCounts = Pick<RunDetails, "openTodos" | "droppedTodos">;

/**
 * The plan's clause, in the app's one spelling of it: `1 to-do open`,
 * `4 to-dos open`, `All to-dos resolved`, `All to-dos closed`.
 *
 * EXPORTED, and deliberately not re-derived anywhere (round 1's U1-7/Q7 is the
 * precedent this follows): the composer's plan chip states the very fact the
 * trigger's tooltip states, and those two surfaces are read together in one
 * glance — the chip above the box and the button's tooltip two rows below it.
 * A second pluralisation, or a second tally, is how `1 to-dos open` reaches a
 * user on one of them and nothing but review would catch it. Callers pass a
 * `RunDetails` — `openTodos` is pending plus blocked over the WHOLE wire list,
 * `droppedTodos` its abandoned items — so the count has exactly one derivation
 * and this function only spells it.
 *
 * A SETTLED plan stops spelling a count (operator follow-up, in their words:
 * "instead of saying 0 to-dos open, show better copy like All to-dos
 * resolved"). `0 to-dos open` states the remainder and leaves the reader to do
 * the subtraction that turns it into a fact about the plan, and on the plan
 * chip it read as the absence of a plan rather than the end of one. What a
 * settled plan may SAY depends on HOW it settled, which is why this reads the
 * counts instead of a numeral and why it has two settled spellings rather than
 * one:
 *
 * - nothing open and nothing dropped — every item finished, so `All to-dos
 *   resolved` is a claim a reader can check against the pane.
 * - nothing open with items dropped — `All to-dos closed`, the word the pane's
 *   own tally already uses for done plus dropped (`todoTally`, and the TUI's
 *   `RESOLVED_STATUSES` behind it). "Resolved" here would be an adjective doing
 *   a verb's job: it would report a plan that abandoned part of itself as one
 *   that got everything done, which is the reading `todoTally`'s own docblock
 *   refuses when it keeps `dropped` beside the fraction.
 *
 * A settled plan prints a clause rather than nothing: see
 * `docs/composer-status-tabs.md` § 5.1 for why the composer's chip must not
 * vanish when the last item closes.
 *
 * BOTH settled spellings assume the plan has at least one ITEM, and this
 * function cannot know that: a plan that arrived as one named empty phase has
 * `openTodos === 0` and `droppedTodos === 0` too, and `All to-dos resolved` over
 * it would be a claim about work that does not exist. The ONLY thing keeping
 * that case off screen is the caller's own item-count gate —
 * `composer-status-row.tsx`'s `showPlan`, `totalTodos > 0`, pinned by
 * `scripts/composer-tabs.test.mjs` — so the coupling is recorded here rather
 * than left for whoever relaxes that gate to rediscover (agent review round 1,
 * nit 3). Widening it is not a copy change: it needs a spelling for "a plan with
 * nothing in it", which is a state this row deliberately does not render.
 */
export const todoClause = (counts: TodoClauseCounts): string => {
	if (counts.openTodos > 0) {
		// ICU, not a hand-built plural: the arms carry this locale’s CLDR
		// categories and translators receive the count as an argument.
		return t("ui.chat.run_details.chip.todos_open", {
			count: counts.openTodos,
		});
	}
	return counts.droppedTodos > 0
		? t("ui.chat.run_details.chip.todos_closed")
		: t("ui.chat.run_details.chip.todos_resolved");
};

const failureClause = (count: number): string =>
	t("ui.chat.run_details.chip.subagents_failed", { count });

/**
 * The attention GRAMMAR, stated once (`§ 3.4`, `§ 7.2`; round 3's nit).
 *
 * Three surfaces report an MCP problem with the same two words and differ only
 * in what they name — the trigger's clause names the servers (`1 MCP server needs
 * attention`), the section's tally states the count against the list
 * (`1 of 3 connected · 1 needs attention`) — so the verb lives here and the
 * clauses are built from it. Two copies of one rule is how round 1's U1-7/Q7
 * happened: `1 need attention` drifted from `1 MCP server needs attention` on the
 * two surfaces a single reader sees together, and nothing but review would have
 * caught it. `needs` for a count of one, `need` otherwise.
 */
/** The clause that names no subject: `1 needs attention`, `3 need attention`. */
const attentionClause = (count: number): string =>
	t("ui.chat.run_details.chip.attention", { count });

/** The MCP ledger's clause, with the protocol's own name left singular. */
const mcpClause = (count: number): string =>
	t("ui.chat.run_details.chip.mcp_attention", { count });

/**
 * The tooltip and `aria-label` copy (`§3.3`, `§6.2`).
 *
 * Built as ordered clauses rather than as a sentence so that pressure sheds a
 * whole clause instead of truncating one: the count is the first thing the
 * label exists to say, and `Open run details — 2 subag…` says nothing at all.
 *
 * **The two ATTENTION clauses — an unseen failure and an MCP problem — are the
 * last the budget may shed** (`§ 3.4`): they are what explains the dot, and a lit
 * dot whose accessible name lost its reason is the unreadable state this surface
 * exists to prevent. They therefore LEAD the list and are kept before any count
 * is added, while the counts (`n subagents running`, `n to-dos open`) queue
 * behind them and shed first.
 *
 * `MCP` stays singular as the protocol's own name, and the clause is spent after
 * the failure clause: `§ 3.4` fixes both, and a tooltip that reported a broken
 * server before a failed child would rank two facts the design merges rather than
 * ranks.
 *
 * The verb is the toggle's own state, and it is spent before everything: the
 * action is the one clause that may never be shed, because a control whose name
 * lost its verb names nothing.
 *
 * The clause counts children that have not settled, not only those whose status is
 * literally `running`, and it says WHICH state that count is in rather than
 * assuming the busiest one: `§6.2` fixes the product's word for a child at work,
 * but a queued or parked child is neither, and the sentence and the mark one line
 * below it are built from the same `ActivityTally` so they cannot disagree
 * (design review round 1, D1). The alternative — omitting unsettled rows from the
 * count — would under-report work the user is waiting on.
 *
 * The job clause is spelled the same way and for the same reason: `openJobs` is
 * the count of tool rows that have not settled, and a backgrounded shell that has
 * been admitted is work the user is waiting on. It is built from a tally too, so
 * the day a tool row can be parked the tooltip says so instead of saying
 * "running" on the strength of a claim about the runtime. Both lists are still
 * counted SEPARATELY — one clause each, never a summed "4 jobs" that would put a
 * delegated child and a `sleep 150` under one noun the app does not use.
 */
export function runDetailTriggerLabel(
	details: RunDetails | null | undefined,
	seen: SeenFailures = NOTHING_SEEN,
	options: {
		open?: boolean;
		/**
		 * Name the pane instead of the action: the head is the keyed pane label
		 * (`Run details`) rather than the Open/Close verb. The rail item exposes
		 * `aria-pressed`, so its accessible name drops the verb (UX round 1, U2) -
		 * and takes the bare noun from the catalogue rather than by rewriting the
		 * English verb phrase after the fact, which left it English in every locale.
		 */
		name?: boolean;
		maxChars?: number;
		/** Problem servers nobody has looked at, from the MCP ledger's own set. */
		mcpProblems?: number;
		/**
		 * The action's BOUND chord, already in display spelling, or `null` when the
		 * action is unbound (issue #928). It rides the verb clause —
		 * `Open run details (⌘R)` — the family shape the panel rail's labels share,
		 * so the item's tooltip and accessible name print the same promise the
		 * dispatcher answers.
		 */
		cap?: string | null;
	} = {},
): string {
	const chord = options.cap ?? null;
	const head = options.name
		? t("ui.chat.run_details.pane_label")
		: options.open
			? labelClose()
			: labelOpen();
	const prefix = `${head}${chord === null ? "" : ` (${chord})`}`;
	if (!details) return prefix;
	const attention: string[] = [];
	const counts: string[] = [];
	const failures = unseenFailures(details, seen).length;
	if (failures > 0) attention.push(failureClause(failures));
	if ((options.mcpProblems ?? 0) > 0) {
		attention.push(mcpClause(options.mcpProblems ?? 0));
	}
	/*
	 * The two activity clauses are built from the SAME tally the chips and the
	 * trigger's own dot read (`activityTally`), not from the bare counts: the
	 * tooltip and the row one line below it must not state one number two ways,
	 * and the STATE in the sentence has to be the state of the mark the row draws
	 * (design round 1, D1). Guarded, because a tally is `null` exactly when the
	 * count is zero.
	 */
	const children = activityTally(details.subagents);
	if (children) counts.push(childClause(children));
	/*
	 * The tool jobs sit between the two child-side clauses, and the order is the
	 * composer's own ("children, then jobs, then to-dos"): the trigger's tooltip is
	 * read directly above the chips that state the same three facts, and a label
	 * that ranked them differently from the row below it would be a second, quieter
	 * statement about which of the two counts matters more.
	 */
	const jobs = activityTally(details.jobs);
	if (jobs) counts.push(jobClause(jobs));
	/*
	 * Guarded on `openTodos`, so the trigger's name is UNCHANGED by the settled
	 * spellings above: the trigger answers "is anything asking for something right
	 * now?" (`hasRunDetails`' own rule, a few hundred lines up), and a settled
	 * plan is not asking for anything — its outcome is the composer chip's to
	 * state. Passing the whole `details` is what keeps the two surfaces one
	 * spelling if that ever changes; keeping the guard is the choice to leave
	 * this path exactly as it was.
	 */
	if (details.openTodos > 0) counts.push(todoClause(details));

	const clauses = [...attention, ...counts];
	if (clauses.length === 0) return prefix;

	if (options.maxChars !== undefined) {
		/*
		 * What the dot needs is kept before anything is added, and the COUNTS queue
		 * behind it. When there is no attention clause the first count takes the
		 * leading slot, which is this budget's pre-existing behaviour.
		 */
		const leading = attention.length > 0 ? attention : counts.slice(0, 1);
		const rest = attention.length > 0 ? counts : counts.slice(1);
		let kept = [...leading];
		for (const clause of rest) {
			if (
				(prefix + LABEL_SEAM + [...kept, clause].join(CLAUSE_SEAM)).length >
				options.maxChars
			) {
				break;
			}
			kept = [...kept, clause];
		}
		return prefix + LABEL_SEAM + kept.join(CLAUSE_SEAM);
	}
	return prefix + LABEL_SEAM + clauses.join(CLAUSE_SEAM);
}

/**
 * The state word a row carries for a reader who cannot see its icon (`§6.4`).
 *
 * Read off the row rather than derived from the folded status: an unrecognised
 * word's own word is the WIRE's (`SubagentRow.stateWord`), and a table lookup
 * here would announce this model's guess about a state it has just said it does
 * not know.
 */
export function childStateLabel(row: SubagentRow, kind: RunRowKind): string {
	return stateWordLabel(row.stateWord, kind);
}

/**
 * A row's own `childCount` as the row says it — `2 children` — or `null`.
 *
 * Heir to `SubagentRow.childCount`, which was derived and rendered nowhere until
 * the reader's own subagents section existed: on the page that lists a child's
 * own subagents, the count is what tells a reader there is ANOTHER level below
 * the row they are looking at (the row opens that child's page, where the level
 * below is listed in turn).
 *
 * The word is the chrome bar's, deliberately: `N children` is what the pane says
 * about the page's own child two rows above this list, so the same relation one
 * level down reads as the same relation rather than as a second vocabulary.
 * Hand-pluralised rather than through `plural`, which appends an `s` and would
 * print `2 childs`.
 *
 * `null` at zero rather than `0 children`: absence is the model's own answer for
 * a fact a row does not have (every figure in `NumberRun` is omitted rather than
 * zeroed), and a mark on every leaf row would be the opposite of the signal the
 * mark exists to be.
 */
export const childCountLabel = (row: SubagentRow): string | null =>
	row.childCount > 0
		? t("ui.chat.run_details.children.count", { count: row.childCount })
		: null;

/**
 * What the count mark costs a row's first line, and the label floor it may not
 * spend (design review round 1, D1).
 *
 * The mark is the LAST segment on a line that has already spent most of its
 * width on things which cannot shed: the pane's `px-3` both sides, the 16px
 * state mark and its 8px gutter come to 48px before a character is drawn, and
 * the numbers run behind the label is 122-172px across the pane's states
 * (measured in the committed `reader-descendants` and `reader-deep-children`
 * frames). `shrink-0` with no rule of its own therefore charged the whole mark
 * to the label, which is the one segment on the line that says WHICH child this
 * row is: at the pane's 320px floor the same rows held 7-11 characters behind
 * the mark where they hold 15-19 without it, and below the width at which the
 * label reaches zero the mark was the first thing the pane clipped off its own
 * edge, because this pane clips rather than sheds (`reader-deep-floor`).
 *
 * The mark's own width is the count WORD's 36px (design round 1's measurement,
 * x1232-1267 of `reader-descendants/localOperatorDark`) plus the 14px depth cue
 * and its 4px gap that D2 added (`run-child-subagents.tsx`), and its gutter is
 * the line's `gap-2` plus the mark's own 4px, i.e. the 12px which is wider than
 * the ~11px the numbers run spends on its internal `·` seam.
 */
const CHILD_COUNT_MARK_PX = 14 + 4 + 36;
/** The pane's `px-3` both sides, the row's state mark, and its gutter. */
const CHILD_COUNT_CHROME_PX = 12 + 12 + 16 + 8;
/** The line's own `gap-2` plus the mark's 4px lead-in. */
const CHILD_COUNT_GAP_PX = 8 + 4;
/**
 * The WIDEST numbers run measured behind the mark, charged to every row.
 *
 * Deliberately the worst case rather than the row's own figures: the run is 122
 * (`reader-deep-children`: `40s · 3% · $0.01`) to 172px (`reader-descendants`:
 * `reviewer · 1m7s · 21% · $0.19`), and charging the ceiling is what makes the
 * rule err SHORT — the direction `TALLY_CHAR_PX` errs in for the same reason. A
 * row with a short run sheds the mark slightly before it has to; a row the rule
 * guessed long would lose label characters for a mark it did not need.
 */
const CHILD_COUNT_NUMBERS_PX = 172;
/**
 * The fewest pixels a row's label is worth: 92px, 15-19 characters at the 6.2px
 * advance `Re-total the unpaid rows by customer` measures (216px for 35
 * characters) — the width these same rows hold at the pane's floor when the mark
 * is NOT drawn, i.e. what the label already gets and may not be charged below.
 */
const CHILD_COUNT_LABEL_FLOOR_PX = 92;

/**
 * Whether a row's first line can host the count mark and still keep its label.
 *
 * A floor-and-shed rule of the pane's own kind, and the same shape as
 * `tallyFitsInline`: the question is the PANE's width rather than the row's
 * contents, because the numbers run varies row by row and a per-row answer would
 * draw the mark on one row and not on its neighbour AT THE SAME WIDTH, which
 * reads as an inconsistency rather than as a shed.
 *
 * Which wins at what width, in the numbers above. The line has `paneWidth - 48`
 * for the label, the numbers run and the mark together, so the mark is drawn
 * from `48 + 172 + 12 + 54 + 92` = **378px** and not below it. At the 320px floor
 * the line holds 272px: the numbers run takes 172, the gutter and the mark 66,
 * and the label 34px — far under its floor, so the MARK sheds whole (`§ 4.1`'s
 * numbers rule, one element along: a value is dropped whole, never cut) and the
 * label takes all 66px back, reaching 92-118px. At the 420px default the same
 * arithmetic leaves the label 134px, so the mark stays, and 640px is wider
 * still. The pane is resizable over a continuous 320..1200 range (`§ 8`), not
 * three sizes: the mark is drawn from 378px, so the shed above is what every
 * width under 378 does, and no other width's.
 *
 * A mark that is not drawn also cannot be clipped at the pane's edge: at the app's
 * window floor with the rail expanded (79px pane) the line overflows for other
 * reasons and this mark is already gone, which is the state D1 measured as the
 * mark being the first thing cut off.
 *
 * A width that is not a usable number falls back to the design's default rather
 * than propagating, for `tallyBudget`'s reason: `NaN` makes every comparison
 * false, i.e. it would silently degrade to "shed nothing".
 */
export const childCountFitsInline = (paneWidth: number): boolean => {
	const width =
		Number.isFinite(paneWidth) && paneWidth > 0 ? paneWidth : FALLBACK_PANE_PX;
	return (
		width -
			CHILD_COUNT_CHROME_PX -
			CHILD_COUNT_NUMBERS_PX -
			CHILD_COUNT_GAP_PX -
			CHILD_COUNT_MARK_PX >=
		CHILD_COUNT_LABEL_FLOOR_PX
	);
};

/**
 * Whether a row has a conversation the reader could actually open.
 *
 * `childSessionId` is the READER's key — the transcript route is addressed by
 * `(session_id, child_id)` and never by a path — and the wire leaves it null for
 * a job the runtime has not given a durable directory yet (a child the manager
 * has queued but not started). A row with no key is not a control: pressing it
 * mounted a reader whose loader returned immediately on every read, so the pane
 * sat on `Loading this subagent's conversation…` for as long as it was open. The
 * honest thing to say about a row that cannot be read is nothing at all, which
 * is what the roster's quiet (non-button) branch already says — and the reader
 * keeps its own terminal line for the one way in this cannot cover
 * (`run-child-reader.tsx`, the breadcrumb and the sibling stepper).
 */
export const childOpenable = (row: SubagentRow): boolean =>
	row.childSessionId !== null;

/**
 * The rows `row` launched, in the WIRE's own order.
 *
 * This is the LIST half of what `SubagentRow.childCount` is the count half of:
 * one predicate — a candidate's `parentJobId` IS this row's id — which is why it
 * lives here rather than beside either caller. Two callers need it and they need
 * different halves of the same answer: the reader's chrome bar renders a count
 * and descends into `children[0]`, and the reader's own subagents section renders
 * the rows themselves. A second spelling of "which rows are my children" is how a
 * count and the list printed under it come to disagree.
 *
 * DIRECT children only, and deliberately in the wire's order rather than the
 * roster's priority slice: a grandchild is reached a level down (the row's own
 * count says one exists) or by the peer stepper, and the stepper walks THIS
 * order — a list sorted here would step through a different sequence than it
 * draws, which is the oscillation `run-panel.tsx`'s `siblingsOf` rejects for the
 * same reason (`app.py:24187-24215`).
 */
export function childrenOf(
	lineage: readonly SubagentRow[],
	row: SubagentRow,
): SubagentRow[] {
	return lineage.filter((candidate) => candidate.parentJobId === row.id);
}
