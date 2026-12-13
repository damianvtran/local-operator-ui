import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Disclosure } from "@shared/components/ui/disclosure";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { formatTurnTimestamp } from "@shared/utils/date-utils";
import { CircleCheck, History } from "lucide-react";
import type { FC } from "react";
import type { CanonicalGoalHistoryEntry } from "../../../../../../shared/desktop-session-contract";
import { CanvasCurrentGoal, type GoalFrontend } from "./canvas-current-goal";

/** Current and settled goals come from one frame; no second history fetch or cache. */
export const CanvasGoalsViewer: FC<{
	sessionId?: string;
	frontend?: GoalFrontend | null;
	entries: CanonicalGoalHistoryEntry[];
	truncated: boolean;
}> = ({ sessionId, frontend, entries, truncated }) => {
	useI18nLocale();
	// A navigation can update the selected session before its frame. Neither
	// the old draft nor another conversation's history belongs in that gap.
	if (frontend && sessionId && frontend.session_id !== sessionId) return null;
	// A done goal stays in the live slot until dismissed. Promote only the newest
	// matching row (history clips objectives to 400 code points); a repeat of the
	// same objective further down represents different work and must stay.
	const latest = entries[0];
	const finished =
		frontend?.goal_status === "done" &&
		latest?.status === "done" &&
		latest.text === Array.from(frontend.goal.trim()).slice(0, 400).join("")
			? latest
			: undefined;
	const history = finished ? entries.slice(1) : entries;
	return (
		<section
			className={cn(
				"flex min-h-0 min-w-0 flex-1 flex-col gap-6 overflow-y-auto py-3",
				USER_CONTENT_CLASS,
			)}
		>
			{frontend && (
				<CanvasCurrentGoal
					key={frontend.session_id}
					frontend={frontend}
					sessionId={sessionId}
					finished={finished}
				/>
			)}
			{/* A capped list can carry zero entries. The notice is independent of the count. */}
			{(history.length > 0 || truncated) && (
				<div className="flex flex-col gap-1">
					<div className="flex items-baseline justify-between gap-2 px-4 text-meta text-ink-muted">
						<h3>{t("ui.canvas.goals_viewer.history")}</h3>
						<span>
							{truncated
								? t("ui.canvas.goals_viewer.count_shown", {
										count: history.length,
									})
								: t("ui.canvas.goals_viewer.count", { count: history.length })}
						</span>
					</div>
					{truncated && (
						<p className="max-w-80 px-4 text-meta text-ink-dim">
							{t(
								"ui.canvas.goals_viewer.older_settled_goals_are_not_carried_here_this_list_is_capped",
							)}
						</p>
					)}
					<ul className="flex flex-col">
						{history.map((entry) => (
							<GoalHistoryRow key={entry.id} entry={entry} />
						))}
					</ul>
				</div>
			)}
		</section>
	);
};

/**
 * One settled goal, in the to-do row's grammar: a 16px state mark, the text, and a
 * trailing `state · time` tag.
 *
 * THE TAG IS THE ONLY PLACE THE STATE IS SPELT, and the word is the wire's
 * `status` verbatim (the loop chip's rule), so the pane and the `/goal --history`
 * receipt cannot describe one goal differently. It is `title`-d so a clipped tag
 * still states itself on hover, and it is never struck: a tag that crossed out its
 * own word would be unreadable exactly where it matters.
 */
const GoalHistoryRow: FC<{ entry: CanonicalGoalHistoryEntry }> = ({
	entry,
}) => {
	const done = entry.status === "done";
	const Mark = done ? CircleCheck : History;
	const tag = goalHistoryTag(entry);
	/*
	 * `disabled` when there is nothing behind the row: a goal the wire settled
	 * without a reason has no detail, and a row that expands to an empty box claims
	 * otherwise. It is still a row of the same height, which is what `disabled`
	 * exists for on this primitive.
	 */
	const hasDetail = Boolean(entry.reason?.trim() || entry.settled_at);
	return (
		<li className={cn("flex flex-col")}>
			<Disclosure
				disabled={!hasDetail}
				rowClassName={cn("h-6 rounded-sm px-3 py-0")}
				summaryAlign="center"
				triggerLabel={`${entry.text} — ${tag}`}
				triggerTooltip={entry.text}
				summary={
					<span className={cn("flex min-w-0 flex-1 items-center gap-2")}>
						{/*
						 * The mark column is `aria-hidden`: the state is said in the tag and in
						 * the trigger's own name, and a screen reader reading a glyph's
						 * `CircleCheck` announces a component name rather than a fact.
						 */}
						<span
							aria-hidden={true}
							className={cn(
								"flex size-4 shrink-0 items-center justify-center text-ink-dim",
							)}
						>
							<Mark className={cn("size-4")} />
						</span>
						<span
							className={cn(
								"min-w-0 flex-1 truncate text-body-sm leading-5",
								done && "line-through text-ink-dim",
							)}
							title={entry.text}
						>
							{entry.text}
						</span>
						<span className={cn("shrink-0 text-meta text-ink-dim")} title={tag}>
							{tag}
						</span>
					</span>
				}
			>
				<div className={cn("flex flex-col gap-1 px-3 pb-1.5")}>
					{entry.reason?.trim() && (
						/*
						 * The judge's reason, as the todo row treats a variable-length
						 * sentence: clamped to two lines for the eye, `title` for the pointer,
						 * and an `sr-only` twin so assistive tech gets the whole sentence
						 * rather than the clamp.
						 */
						<span
							aria-hidden={true}
							className={cn("line-clamp-2 text-ink-muted text-meta leading-4")}
							title={entry.reason}
						>
							{entry.reason}
						</span>
					)}
					{entry.reason?.trim() && (
						<span className={cn("sr-only")}>{entry.reason}</span>
					)}
					{/*
					 * The exact instant in the machine voice, under the human one: the tag
					 * above is the app's existing short stamp (a locale-shaped, relative
					 * thing), and the ISO instant is what a reader who needs to reconcile
					 * this row against a log actually needs. `text-mono` is `branding.md`'s
					 * role for a machine value.
					 */}
					{entry.settled_at && (
						<span className={cn("text-mono text-2xs text-ink-dim")}>
							{entry.settled_at}
						</span>
					)}
				</div>
			</Disclosure>
		</li>
	);
};

/**
 * The row's trailing tag: `<status> · <short stamp>`, the wire's word then the app's
 * existing short timestamp helper.
 *
 * The word is NOT title-cased, translated or mapped — R9's aliases live on the
 * backend and the wire publishes one word per state; a surface that renamed
 * `superseded` to something friendlier would be the second vocabulary for one state
 * the design record refuses. The stamp is `formatTurnTimestamp`, which is the app's
 * one short form for a moment (and the reason this is not a second `Intl` call): it
 * already reads "2:03 PM" for today, "Yesterday 2:03 PM" for yesterday and a dated
 * form beyond that, so a goal settled this morning and one settled in March are
 * distinguishable without a new format.
 */
export const goalHistoryTag = (
	entry: CanonicalGoalHistoryEntry,
	now: Date = new Date(),
): string => {
	const stamp = formatTurnTimestamp(entry.settled_at, now);
	return stamp ? `${entry.status} · ${stamp}` : entry.status;
};
