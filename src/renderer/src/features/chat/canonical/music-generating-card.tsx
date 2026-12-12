import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { useContext } from "react";
import { MediaJobsLiveContext, useMediaJob } from "./media-job-model";
import {
	type MusicGeneratingView,
	musicGeneratingView,
	musicJobIdOf,
} from "./music-generating-model";
import { MusicJobMotif } from "./music-job-motif";

const stateLine = (view: MusicGeneratingView): string => {
	switch (view.state) {
		case "queued":
			return t("ui.music.queued");
		case "generating":
			if (view.modify) return t("ui.music.modifying");
			return view.total > 1
				? t("ui.music.generating_tracks", { count: view.total })
				: t("ui.music.generating");
		case "cancel_requested":
			return t("ui.music.cancel_requested");
		case "done":
			return t("ui.music.ready");
		case "partial":
			return t("ui.media_jobs.music.partial", {
				ready: view.ready ?? 0,
				total: view.total,
			});
		case "save_failed":
			// The per-track receipt owns the retrieval instruction and the bill.
			return t("ui.chat.canonical.sound.batch_attachment_unavailable");
		case "failed":
			return t("ui.music.job_failed");
		case "cancelled":
			return t("ui.music.job_cancelled");
		case "finished_after_cancel":
			return t("ui.music.finished_after_cancel");
		case "unavailable":
			return t("ui.music.job_status.unavailable");
	}
};

/** States in which the job is over and its motif rests (D1, design r17). */
const SETTLED_STATES: ReadonlySet<MusicGeneratingView["state"]> = new Set([
	"done",
	"partial",
	"save_failed",
	"failed",
	"cancelled",
	"finished_after_cancel",
]);

/**
 * The in-chat generating card for one detached music job (see
 * `music-generating-model.ts` for where each state comes from).
 *
 * Every state keeps the same responsive 240×44 motif seat. Multi-track jobs
 * add the actual settled count, never a second line for a single track.
 * Cancel owns its own column so the wave shrinks before the button clips.
 * The finished audio is NOT drawn here: it stays
 * on the existing `job_result` row (`MusicResult`), unchanged, so the transcript
 * never paints one purchased track twice. The motif animates only while the
 * provider is working, and only without reduced motion, so reduced motion paints
 * the identical box at rest; a finished job's motif rests dimmed in that box.
 */
export const MusicGeneratingCard = ({
	view,
	onCancel,
}: {
	view: MusicGeneratingView;
	/** Asks the chat's confirm flow to cancel `view.cancelRow`; absent = no control. */
	onCancel?: (rect: DOMRect) => void;
}) => {
	const cost = view.cost;
	return (
		<div
			data-music-generating={view.jobId}
			data-music-state={view.state}
			className={cn("mt-2 flex min-w-0 flex-wrap items-start gap-2")}
		>
			<div
				className={cn(
					"flex min-w-0 flex-[1_1_9rem] flex-col [overflow-wrap:anywhere]",
				)}
			>
				<p
					aria-live="polite"
					className={cn(
						"text-body-sm",
						view.state === "failed" || view.state === "save_failed"
							? "text-danger"
							: "text-ink",
					)}
				>
					{stateLine(view)}
					{cost && <span className={cn("text-ink-muted")}> {cost}</span>}
				</p>
				<MusicJobMotif
					active={view.state === "generating"}
					settled={SETTLED_STATES.has(view.state)}
					completed={view.completed}
					total={view.total}
				/>
			</div>
			{view.cancelRow && onCancel && (
				<Button
					variant="ghost"
					size="sm"
					data-music-cancel={view.jobId}
					data-media-cancel={view.cancelRow.id}
					aria-label={t("ui.chat.run_details.job_cancel_aria", {
						label: view.cancelRow.label,
					})}
					// The Jobs row's own control styling: the same act, one surface over.
					className={cn(
						"h-6 shrink-0 px-1.5 hover:bg-danger-wash hover:text-danger",
					)}
					onClick={(event) =>
						onCancel(event.currentTarget.getBoundingClientRect())
					}
				>
					{t("ui.common.actions.cancel")}
				</Button>
			)}
		</div>
	);
};

/**
 * The transcript's mount: derives the view from the call's record plus the two
 * contexts, or renders nothing (null) so the caller keeps the ordinary row.
 */
export const useMusicGeneratingView = (
	toolName: string,
	details: unknown,
): MusicGeneratingView | null => {
	const job = useMediaJob(musicJobIdOf(details), "music");
	return musicGeneratingView({ toolName, details, ...job });
};

export const ConnectedMusicGeneratingCard = ({
	view,
}: {
	view: MusicGeneratingView;
}) => {
	const live = useContext(MediaJobsLiveContext);
	const request = live?.request ?? null;
	const row = view.cancelRow;
	return (
		<MusicGeneratingCard
			view={view}
			onCancel={
				request && row
					? (rect) =>
							// The rect is frozen at the press, as the Jobs row does: the
							// card can re-render under the canonical re-read a cancel fires.
							request(row, {
								left: rect.left,
								top: rect.top,
								bottom: rect.bottom,
								right: rect.right,
							})
					: undefined
			}
		/>
	);
};
