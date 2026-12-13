/**
 * Goal and Loop sections inside `<OverviewCard>` (`redesign-spec.md` §3.4).
 *
 * Preserves every wire safety invariant from the retired `ComposerStatusRow`:
 * - Goal uses THREE independent `useSessionCommand` channels (`goalCommand`,
 *   `goalDoneCommand`, `goalDismissCommand`) so an in-flight command on one
 *   control never disables another.
 * - `Done` and `Dismiss` are strictly gated on `goalCapability(frontend)` —
 *   NEVER sent to backends that predate `goal_status` (which would overwrite
 *   the standing goal with the literal word `"done"`).
 * - Clear-Goal Undo checks `observedWireGoal(sessionId) === ""` (maintained by
 *   the always-mounted `useWireGoalUndoGuard` in `ChatContent`!) before writing.
 * - Settled loops NEVER send `loop clear` over the wire: dismissal is strictly
 *   local `acknowledgedLoop` state keyed by `loopSignature(loop)`.
 */

import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { showErrorToast, showInfoToast } from "@shared/utils/toast-manager";
import { Check, CircleCheck, Repeat, Target, X } from "lucide-react";
import { type FC, memo, useEffect, useState } from "react";
import {
	type CanonicalFrontendState,
	goalCapability,
	goalPresent,
} from "../../../../../../shared/desktop-session-contract";
import { useSessionCommand } from "../../pickers/use-picker-backend";
import {
	GOAL_CLEAR_ARGS,
	GOAL_COMMAND,
	GOAL_DISMISS_ARGS,
	GOAL_DONE_ARGS,
	LOOP_COMMAND,
	goalClearLabel,
	goalClearedText,
	goalDismissLabel,
	goalDoneLabel,
	goalStateWord,
	loopActionLabel,
	loopAffordance,
	loopClause,
	loopIsRunning,
	loopSignature,
	observedWireGoal,
	registerPendingGoalUndo,
	retirePendingGoalUndos,
} from "./goal-side-effects";
import {
	OverviewSectionHeader,
	OverviewSectionShell,
} from "./overview-section-shell";

export type OverviewGoalsSectionProps = {
	frontend: CanonicalFrontendState | null | undefined;
	onOpenGoalsHistory: () => void;
};

export const OverviewGoalsSection: FC<OverviewGoalsSectionProps> = memo(
	({ frontend, onOpenGoalsHistory }) => {
		useI18nLocale();
		const sessionId = frontend?.session_id ?? "";
		// Three independent command channels so one busy press never locks another.
		const goalCommand = useSessionCommand(sessionId);
		const goalDoneCommand = useSessionCommand(sessionId);
		const goalDismissCommand = useSessionCommand(sessionId);

		const goal = frontend?.goal?.trim() ?? "";
		const showGoal = goalPresent(frontend);
		if (!showGoal) return null;

		const goalStatus = frontend?.goal_status;
		const goalJudge = frontend?.goal_judge ?? null;
		const goalDone = goalStatus === "done";
		const goalCapable = goalCapability(frontend);
		const goalState = goalStateWord(goalStatus, goalJudge?.state);

		const restoreGoal = async (text: string) => {
			if (observedWireGoal(sessionId) !== "") {
				retirePendingGoalUndos(sessionId);
				return;
			}
			const result = await goalCommand.run(
				GOAL_COMMAND,
				text,
				t("ui.notices.chat.goal_restore_failed"),
			);
			if (result.result.tone === "error") showErrorToast(result.result.text);
		};

		const runGoalAction = async (
			channel: ReturnType<typeof useSessionCommand>,
			args: string,
			failure: string,
			outcome: "cleared" | "done" | "dismissed",
		) => {
			const settled = goal;
			const result = await channel.run(GOAL_COMMAND, args, failure);
			if (result.result.tone === "error") {
				showErrorToast(result.result.text);
				return;
			}
			if (outcome !== "cleared") return;
			const toastId = showInfoToast(goalClearedText(settled), {
				action: {
					label: t("ui.notices.chat.undo"),
					onClick: () => void restoreGoal(settled),
				},
			});
			registerPendingGoalUndo(sessionId, toastId);
		};

		const stateTone =
			goalState === "stalled"
				? "bg-warning-wash text-warning"
				: "bg-row-hover text-ink-dim";

		return (
			<OverviewSectionShell sectionId="goals">
				<OverviewSectionHeader
					title={
						goalCapable ? (
							<button
								type="button"
								onClick={onOpenGoalsHistory}
								className="h-6 cursor-pointer rounded-sm hover:text-ink"
							>
								{t("ui.chat.overview.section.goals")}
							</button>
						) : (
							t("ui.chat.overview.section.goals")
						)
					}
					trailing={
						goalState ? (
							<span
								data-overview-goal-state={goalState}
								className={cn(
									"inline-flex h-4 items-center rounded-xs px-1.5 text-meta",
									stateTone,
								)}
							>
								{goalState}
							</span>
						) : null
					}
				/>
				<div
					className={cn("flex flex-col gap-1 px-1 pt-0.5", USER_CONTENT_CLASS)}
				>
					<button
						type="button"
						data-overview-goal-text=""
						aria-label={
							goalCapable ? t("ui.canvas.goals_viewer.open") : undefined
						}
						disabled={!goalCapable}
						onClick={onOpenGoalsHistory}
						className={cn(
							"group flex w-full cursor-pointer items-start gap-2 rounded-sm px-1.5 py-1 text-start",
							"text-body-sm transition-colors duration-fast ease-out-quart hover:bg-row-hover",
						)}
					>
						{goalDone ? (
							<CircleCheck
								aria-hidden="true"
								className="mt-0.5 size-3.5 shrink-0 text-ink-dim"
							/>
						) : (
							<Target
								aria-hidden="true"
								className="mt-0.5 size-3.5 shrink-0 text-ink-dim transition-colors group-hover:text-ink-muted"
							/>
						)}
						<span
							title={goal}
							className={cn(
								"line-clamp-2 min-w-0 flex-1 transition-colors",
								goalDone
									? "text-ink-dim line-through"
									: "text-ink-muted group-hover:text-ink",
							)}
						>
							{goal}
						</span>
					</button>
					<div className="flex items-center justify-end gap-1 px-1">
						{!goalDone && goalCapable && (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								data-status-goal-done=""
								disabled={goalDoneCommand.busy}
								aria-label={goalDoneLabel(goal)}
								title={goalDoneLabel(goal)}
								onClick={() =>
									void runGoalAction(
										goalDoneCommand,
										GOAL_DONE_ARGS,
										t("ui.notices.chat.goal_done_failed"),
										"done",
									)
								}
								className="h-6 px-1.5 text-ink-dim text-meta hover:text-ink"
							>
								<Check aria-hidden="true" className="size-3" />
								{t("ui.chat.overview.goal_done")}
							</Button>
						)}
						{!goalDone && (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								data-status-goal-dismiss=""
								disabled={goalCommand.busy}
								aria-label={goalClearLabel(goal)}
								title={goalClearLabel(goal)}
								onClick={() =>
									void runGoalAction(
										goalCommand,
										GOAL_CLEAR_ARGS,
										t("ui.notices.chat.goal_clear_failed"),
										"cleared",
									)
								}
								className="h-6 px-1.5 text-ink-dim text-meta hover:text-ink"
							>
								<X aria-hidden="true" className="size-3" />
								{t("ui.chat.overview.goal_clear")}
							</Button>
						)}
						{goalDone && goalCapable && (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								data-status-goal-dismiss=""
								disabled={goalDismissCommand.busy}
								aria-label={goalDismissLabel(goal)}
								title={goalDismissLabel(goal)}
								onClick={() =>
									void runGoalAction(
										goalDismissCommand,
										GOAL_DISMISS_ARGS,
										t("ui.notices.chat.goal_dismiss_failed"),
										"dismissed",
									)
								}
								className="h-6 px-1.5 text-ink-dim text-meta hover:text-ink"
							>
								<X aria-hidden="true" className="size-3" />
								{t("ui.chat.overview.goal_dismiss")}
							</Button>
						)}
					</div>
				</div>
			</OverviewSectionShell>
		);
	},
);
OverviewGoalsSection.displayName = "OverviewGoalsSection";

export type OverviewLoopSectionProps = {
	frontend: CanonicalFrontendState | null | undefined;
};

export const OverviewLoopSection: FC<OverviewLoopSectionProps> = memo(
	({ frontend }) => {
		useI18nLocale();
		const sessionId = frontend?.session_id ?? "";
		const loopCommand = useSessionCommand(sessionId);
		const loop = frontend?.loop ?? null;
		const loopStatus =
			typeof loop?.status === "string" ? loop.status.trim() : "";

		const settledLoopSignature =
			loop !== null &&
			loopStatus !== "" &&
			loopStatus !== "idle" &&
			!loopIsRunning(loop.status)
				? loopSignature(loop)
				: null;
		const [acknowledgedLoop, setAcknowledgedLoop] = useState<string | null>(
			null,
		);

		useEffect(() => {
			if (settledLoopSignature === null) setAcknowledgedLoop(null);
		}, [settledLoopSignature]);

		if (
			loop === null ||
			loopStatus === "" ||
			loopStatus === "idle" ||
			(settledLoopSignature !== null &&
				settledLoopSignature === acknowledgedLoop)
		) {
			return null;
		}

		const running = loopIsRunning(loop.status);
		const affordance = loopAffordance(loop);
		const actionLabel = loopActionLabel(loop);
		const clause = loopClause(loop);
		const prompt = loop.goal?.trim() ?? "";

		const handleAction = async () => {
			if (affordance.args === null) {
				// Local-only dismiss for settled loops — NEVER send `loop clear`.
				setAcknowledgedLoop(settledLoopSignature);
				return;
			}
			const result = await loopCommand.run(
				LOOP_COMMAND,
				affordance.args,
				affordance.failure,
			);
			if (result.result.tone === "error") showErrorToast(result.result.text);
		};

		return (
			<OverviewSectionShell sectionId="loop">
				<OverviewSectionHeader
					title={t("ui.chat.overview.section.loop")}
					trailing={
						<Button
							type="button"
							variant="ghost"
							size="sm"
							data-status-loop-dismiss=""
							disabled={loopCommand.busy}
							aria-label={actionLabel}
							title={actionLabel}
							onClick={() => void handleAction()}
							className={cn(
								"h-6 min-w-6 px-2 text-meta",
								running
									? "text-ink-dim hover:bg-danger-wash hover:text-danger"
									: "text-ink-dim hover:text-ink",
							)}
						>
							{running
								? t("ui.chat.overview.loop_stop")
								: t("ui.chat.overview.loop_dismiss")}
						</Button>
					}
				/>
				<div className="flex items-start gap-2 px-2 py-1">
					<Repeat
						aria-hidden="true"
						className="mt-0.5 size-3.5 shrink-0 text-ink-dim"
					/>
					<div className="flex min-w-0 flex-1 flex-col gap-0.5">
						<span className="truncate text-body-sm text-ink-muted">
							{clause}
						</span>
						{prompt && (
							<span
								title={prompt}
								className={cn(
									"line-clamp-2 text-ink-dim text-meta",
									USER_CONTENT_CLASS,
								)}
							>
								{prompt}
							</span>
						)}
					</div>
				</div>
			</OverviewSectionShell>
		);
	},
);
OverviewLoopSection.displayName = "OverviewLoopSection";
