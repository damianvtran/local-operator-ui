import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { formatTurnTimestamp } from "@shared/utils/date-utils";
import {
	CircleAlert,
	CircleCheck,
	CircleDot,
	Pencil,
	Play,
	Square,
	Target,
	X,
} from "lucide-react";
import {
	type FC,
	type KeyboardEvent,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import {
	type CanonicalFrontendState,
	type CanonicalGoalHistoryEntry,
	goalPresent,
} from "../../../../../../shared/desktop-session-contract";
import {
	GOAL_CLEAR_ARGS,
	GOAL_COMMAND,
	GOAL_DISMISS_ARGS,
	GOAL_DONE_ARGS,
	GOAL_EDIT_COMMAND,
	goalStateWord,
} from "../../pickers/session-commands";
import {
	isNativeAction,
	useSessionCommand,
} from "../../pickers/use-picker-backend";

export type GoalFrontend = Pick<
	CanonicalFrontendState,
	"session_id" | "goal" | "goal_status" | "goal_edit_revision" | "goal_judge"
>;

// Match session/goal.py: whole arguments, not prefixes, are commands. The
// owner's cap counts Unicode code points, not textarea.maxLength's UTF-16 units.
const MAX_GOAL_CHARS = 2000;
const RESERVED_ARGUMENT =
	/^(?:clear|none|reset|delete|done|history|dismiss|--\S*)$/i;
const goalError = (text: string) => {
	if (Array.from(text).length > MAX_GOAL_CHARS)
		return t("ui.canvas.goals_viewer.too_long", { limit: MAX_GOAL_CHARS });
	if (RESERVED_ARGUMENT.test(text)) return t("ui.canvas.goals_viewer.reserved");
	return null;
};

type Draft = { text: string; revision?: string; conflicted?: boolean };
type Action = "start" | "edit" | "finish" | "stop" | "dismiss";

/** One editor per session, never rebound to a replacement objective. */
export const CanvasCurrentGoal: FC<{
	frontend: GoalFrontend;
	sessionId?: string;
	finished?: CanonicalGoalHistoryEntry;
}> = ({ frontend, sessionId, finished }) => {
	const command = useSessionCommand(sessionId ?? "");
	const [draft, setDraft] = useState<Draft | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [confirming, setConfirming] = useState<string | null>(null);
	const [awaitingFrame, setAwaitingFrame] = useState<string | null>(null);
	const pending = useRef(false);
	const editor = useRef<HTMLTextAreaElement>(null);
	const objective = useRef<HTMLButtonElement>(null);
	const returnFocus = useRef<HTMLButtonElement>(null);
	const cancelStop = useRef<HTMLButtonElement>(null);
	const restore = useRef<"edit" | "action" | null>(null);
	const errorId = useId();
	const goal = goalPresent(frontend) ? frontend.goal.trim() : "";
	const state = goalStateWord(frontend.goal_status, frontend.goal_judge?.state);
	const done = state === "done";
	const revision =
		frontend.goal_status === "active" && goal
			? frontend.goal_edit_revision
			: null;
	const identity = JSON.stringify([goal, frontend.goal_status, revision]);
	const live = Boolean(sessionId && sessionId === frontend.session_id);
	const busy = command.busy || awaitingFrame === identity;
	const canAct = live && !busy;
	const editing = draft !== null || !goal;
	const confirmingStop = confirming === identity;
	const text = draft?.text.trim() ?? "";
	const stale =
		draft &&
		(draft.conflicted ||
			(draft.revision ? draft.revision !== revision : Boolean(goal)));
	const validation = goalError(text);
	const problem = stale
		? t("ui.canvas.goals_viewer.changed")
		: (validation ?? error);
	const canSave =
		canAct && !stale && text.length > 0 && !validation && text !== goal;

	// A receipt may beat its frame. Do not offer another Start or settle the old
	// objective twice in that window. Judge-only ticks leave identity unchanged.
	useLayoutEffect(() => {
		if (awaitingFrame && awaitingFrame !== identity) setAwaitingFrame(null);
		if (confirming && confirming !== identity) setConfirming(null);
	}, [identity, awaitingFrame, confirming]);
	useLayoutEffect(() => {
		if (confirmingStop) cancelStop.current?.focus();
		else if (editing && draft?.revision) editor.current?.focus();
		else if (restore.current && !busy) {
			const target =
				restore.current === "edit" ? objective.current : returnFocus.current;
			restore.current = null;
			(
				target ??
				editor.current ??
				objective.current ??
				returnFocus.current
			)?.focus();
		}
	}, [draft?.revision, confirmingStop, busy, editing]);

	const cancel = () => {
		if (busy) return;
		if (!goal && !confirmingStop) editor.current?.focus();
		else restore.current = editing ? "edit" : "action";
		setDraft(null);
		setConfirming(null);
		setError(null);
	};
	const act = async (action: Action) => {
		if (!canAct || pending.current) return;
		const writing = action === "edit" || action === "start";
		if (writing && !canSave) return;
		const args = {
			edit: JSON.stringify({ expected_revision: draft?.revision, text }),
			start: text,
			finish: GOAL_DONE_ARGS,
			stop: GOAL_CLEAR_ARGS,
			dismiss: GOAL_DISMISS_ARGS,
		}[action];
		pending.current = true;
		setError(null);
		try {
			const { outcome, result } = await command.run(
				action === "edit" ? GOAL_EDIT_COMMAND : GOAL_COMMAND,
				args,
			);
			// A warning, a native-action fallback or a lost reply is not proof of
			// a write. In particular, never retry an edit as a submitting /goal.
			if (
				!outcome ||
				isNativeAction(outcome) ||
				result.tone !== "success" ||
				(action === "edit" && outcome.data.type !== "goal_edited") ||
				(action === "start" &&
					(outcome.data.type !== "goal_set" ||
						outcome.admission?.status === "failed"))
			) {
				// A conflict can arrive before the canonical frame. Even another
				// keystroke must not turn the obsolete revision into a fresh one.
				if (
					draft &&
					outcome &&
					!isNativeAction(outcome) &&
					outcome.data.code === "goal_changed"
				) {
					setDraft({ ...draft, conflicted: true });
				} else {
					setError(
						{
							edit: t("ui.canvas.goals_viewer.failed"),
							start: t("ui.canvas.goals_viewer.failed"),
							stop: t("ui.notices.chat.goal_clear_failed"),
							finish: t("ui.notices.chat.goal_done_failed"),
							dismiss: t("ui.notices.chat.goal_dismiss_failed"),
						}[action],
					);
				}
				return;
			}
			restore.current = writing ? "edit" : "action";
			setAwaitingFrame(identity);
			setDraft(null);
			setConfirming(null);
		} finally {
			pending.current = false;
		}
	};
	const save = () => void act(draft?.revision ? "edit" : "start");
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === "Escape" && !draft && !confirmingStop && !busy) return;
		if (
			event.key !== "Escape" &&
			!(editing && event.key === "Enter" && (event.metaKey || event.ctrlKey))
		)
			return;
		// Do not let the canvas's window listener close the pane during composition.
		event.stopPropagation();
		if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
			return;
		event.preventDefault();
		if (event.key === "Escape") cancel();
		else save();
	};
	const Mark = done
		? CircleCheck
		: state === "stalled"
			? CircleAlert
			: state === "working"
				? CircleDot
				: Target;
	const status = done
		? t("ui.canvas.goals_viewer.finished")
		: state === "stalled"
			? t("ui.canvas.goals_viewer.stalled")
			: state === "working"
				? t("ui.canvas.goals_viewer.working")
				: t("ui.canvas.goals_viewer.active");
	const edit = t("ui.canvas.goals_viewer.edit");
	const stop = t("ui.canvas.goals_viewer.stop");
	const finish = t("ui.canvas.goals_viewer.finish");
	const dismiss = t("ui.chat.composer.status.goal_dismiss_name");
	const start = t("ui.canvas.goals_viewer.start");
	const objectiveClass =
		"block w-full min-w-0 whitespace-pre-wrap rounded-sm p-1 text-start font-medium text-heading text-ink leading-relaxed [overflow-wrap:anywhere]";
	return (
		<div
			aria-busy={busy}
			className="flex min-w-0 flex-col gap-2 px-3"
			onKeyDown={editing || confirmingStop ? onKeyDown : undefined}
		>
			<div className="flex min-h-7 items-center gap-2 ps-1 text-body-sm text-ink-muted">
				<Mark
					aria-hidden
					className={cn(
						"size-4 shrink-0",
						state === "stalled" ? "text-warning" : "text-accent",
					)}
				/>
				<output>
					{goal ? status : t("ui.chat.composer.status.session_goal")}
				</output>
				{!editing && !confirmingStop && live && (
					<div className="ms-auto flex gap-1">
						{done ? (
							<Button
								ref={returnFocus}
								type="button"
								variant="ghost"
								size="icon"
								aria-label={dismiss}
								title={dismiss}
								disabled={busy}
								onClick={() => void act("dismiss")}
							>
								<X aria-hidden />
							</Button>
						) : (
							<>
								<Button
									ref={returnFocus}
									type="button"
									variant="ghost"
									size="icon"
									aria-label={stop}
									title={stop}
									disabled={busy}
									onClick={() => {
										setError(null);
										setConfirming(identity);
									}}
								>
									<Square aria-hidden />
								</Button>
								<Button
									type="button"
									variant="ghost"
									size="icon"
									aria-label={finish}
									title={finish}
									disabled={busy}
									onClick={() => void act("finish")}
								>
									<CircleCheck aria-hidden />
								</Button>
							</>
						)}
					</div>
				)}
			</div>
			{editing ? (
				<textarea
					ref={editor}
					dir="auto"
					aria-label={draft?.revision ? edit : start}
					aria-describedby={problem ? errorId : undefined}
					placeholder={t("ui.canvas.goals_viewer.prompt")}
					value={draft?.text ?? ""}
					onChange={(event) => {
						setDraft({ ...draft, text: event.target.value });
						setError(null);
					}}
					readOnly={!canAct}
					rows={2}
					className={cn(
						objectiveClass,
						"max-h-[50vh] min-h-16 resize-none bg-transparent placeholder:text-ink-dim [field-sizing:content]",
					)}
				/>
			) : revision && live && !confirmingStop ? (
				<button
					type="button"
					ref={objective}
					title={edit}
					disabled={busy}
					onClick={() => {
						setError(null);
						setDraft({ text: goal, revision });
					}}
					className={cn(
						objectiveClass,
						"group flex cursor-text items-start gap-2 hover:bg-row-hover",
					)}
				>
					<span dir="auto" className="min-w-0 flex-1">
						{goal}
					</span>
					<span className="sr-only">{edit}</span>
					<Pencil
						aria-hidden
						className="m-1 size-4 shrink-0 text-ink-muted group-hover:text-ink"
					/>
				</button>
			) : (
				<p dir="auto" className={objectiveClass}>
					{goal}
				</p>
			)}
			{finished && (
				<p
					className="px-1 text-body-sm text-ink-muted [overflow-wrap:anywhere]"
					title={finished.settled_at}
				>
					{finished.reason && <bdi>{finished.reason}</bdi>}{" "}
					{formatTurnTimestamp(finished.settled_at)}
				</p>
			)}
			{confirmingStop && (
				<p className="px-1 text-body-sm text-ink-muted">
					{t("ui.canvas.goals_viewer.confirm_stop")}
				</p>
			)}
			{problem && (
				<p role="alert" id={errorId} className="px-1 text-body-sm text-danger">
					{problem}
				</p>
			)}
			{(editing || confirmingStop) && (
				<div className="flex flex-wrap justify-end gap-2">
					{(draft || confirmingStop) && (
						<Button
							ref={cancelStop}
							type="button"
							variant="ghost"
							onClick={cancel}
							disabled={busy}
						>
							{t("ui.canvas.variable_form_dialog.cancel")}
						</Button>
					)}
					{confirmingStop ? (
						<Button
							type="button"
							variant="ghost"
							className="text-danger"
							disabled={!canAct}
							onClick={() => void act("stop")}
						>
							<Square aria-hidden />
							{stop}
						</Button>
					) : (
						<Button
							type="button"
							variant="tonal"
							disabled={!canSave}
							onClick={save}
						>
							{draft?.revision ? (
								t("ui.canvas.variable_form_dialog.save")
							) : (
								<>
									<Play aria-hidden />
									{start}
								</>
							)}
						</Button>
					)}
				</div>
			)}
		</div>
	);
};
