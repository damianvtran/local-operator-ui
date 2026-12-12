import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { Film } from "lucide-react";
import { useContext } from "react";
import { BrokenAttachment } from "../components/message-item/attachment-frame";
import { jobRowCanCancel } from "../components/run-details/job-controls-model";
import { CanonicalVideo } from "./canonical-video";
import type { VideoJob } from "./image-gen-card-model";
import {
	MediaJobSettlementsContext,
	MediaJobsLiveContext,
	useMediaJob,
} from "./media-job-model";
import { type MediaCost, mediaCostAmount } from "./sound-cost-caption";
import type { VideoReceipt } from "./transcript-reducer";
import type { AttachmentScope } from "./use-attachment-url";

/** The submit call has already returned. A completed *task* is not proof of a
 * playable movie: a provider may deliver bytes we could not register. */
export function videoJobState({
	settlement,
	row,
	successorRow,
	liveLoaded,
}: ReturnType<typeof useMediaJob>) {
	const outcome = settlement?.successor ?? settlement;
	if (outcome) {
		if (outcome.status === "failed") return "failed";
		if (outcome.status === "cancelled") return "cancel_requested";
		return outcome.video?.clip ? "done" : "unavailable";
	}
	const live = successorRow ?? row;
	if (!live) return liveLoaded ? "unavailable" : "queued";
	if (live.status === "failed") return "failed";
	if (
		live.status === "cancelled" ||
		(live.status === "running" && live.video?.stage === "cancel_requested")
	)
		return "cancel_requested";
	if (
		live.status === "queued" ||
		(live.status === "running" && live.video?.stage === "queued")
	)
		return "queued";
	return live.status === "running" ? "running" : "unavailable";
}

function stateLine(state: ReturnType<typeof videoJobState>): string {
	switch (state) {
		case "queued":
			return t("ui.media_jobs.video.queued");
		case "running":
			return t("ui.chat.canonical.image_gen.state.running", {
				material: "video",
			});
		case "cancel_requested":
			return t("ui.media_jobs.video.stop_requested");
		case "done":
			return t("ui.chat.canonical.image_gen.state.done", { material: "video" });
		case "failed":
			return t("ui.chat.canonical.image_gen.state.failed", {
				material: "video",
			});
		case "unavailable":
			return t("ui.media_jobs.video.unavailable");
	}
}

function costLabel(cost: MediaCost): string {
	return t("ui.chat.session_spend.summary.basis_amount", {
		label:
			cost.basis === "billed"
				? t("ui.chat.session_spend.basis.billed")
				: t("ui.chat.session_spend.basis.estimated"),
		amount: mediaCostAmount(cost.amount),
	});
}

export const VideoJobCard = ({ job }: { job: VideoJob }) => {
	const facts = useMediaJob(job.id, "video");
	const request = useContext(MediaJobsLiveContext)?.request;
	const row = facts.successorRow ?? facts.row;
	const state = videoJobState(facts);
	const working = state === "queued" || state === "running";
	const label = job.preview ? `${job.preview} · ${job.id}` : job.id;
	return (
		<div
			data-video-job={job.id}
			data-video-state={state}
			className={cn("mt-4 flex min-w-0 flex-col gap-2 text-body-sm")}
		>
			<div className={cn("flex min-w-0 flex-wrap items-start gap-2")}>
				<p
					aria-live="polite"
					className={cn(
						"min-w-0 flex-[1_1_9rem] [overflow-wrap:anywhere]",
						state === "failed"
							? "text-danger"
							: state === "done"
								? "text-ink-muted"
								: "text-ink",
					)}
				>
					<span className={cn("flex min-w-0 gap-1 text-ink-muted")}>
						{job.preview && <bdi className={cn("truncate")}>{job.preview}</bdi>}
						<bdi className={cn("shrink-0")}>{job.id}</bdi>
					</span>
					{stateLine(state)}
					{(working || state === "cancel_requested") && job.estimate && (
						<span className={cn("text-ink-muted")}>
							{" "}
							· {costLabel(job.estimate)}
						</span>
					)}
				</p>
				{working && row && request && jobRowCanCancel(row) && (
					<Button
						variant="ghost"
						size="sm"
						data-video-cancel={job.id}
						data-media-cancel={row.id}
						aria-label={t("ui.chat.run_details.job_cancel_aria", {
							label,
						})}
						className={cn(
							"h-6 shrink-0 px-1.5 hover:bg-danger-wash hover:text-danger",
						)}
						onClick={(event) =>
							request(
								{ ...row, label },
								event.currentTarget.getBoundingClientRect(),
							)
						}
					>
						{t("ui.common.actions.cancel")}
					</Button>
				)}
			</div>
			{working && (
				<div
					aria-hidden={true}
					data-video-loading=""
					className={cn(
						"relative grid aspect-video w-[240px] max-w-full place-items-center overflow-hidden rounded-sm bg-sunken text-ink-dim",
					)}
				>
					{state === "running" && (
						<span
							className={cn(
								"absolute inset-0 bg-gradient-to-r from-transparent via-elevated to-transparent bg-[length:200%_100%] bg-no-repeat motion-safe:animate-shimmer",
							)}
						/>
					)}
					<Film className={cn("relative")} size={24} strokeWidth={1.5} />
				</div>
			)}
		</div>
	);
};

/** The durable receipt owns playback, not the submit call. It works even when
 * the call is on an older page. An observer or redelivery must not mount a
 * second player; only the indexed outcome for this job gets the seat. */
export const VideoResult = ({
	receipt,
	scope,
}: { receipt: VideoReceipt; scope: AttachmentScope | null }) => {
	const settlement = useContext(MediaJobSettlementsContext).get(receipt.job);
	const outcome = settlement?.successor ?? settlement;
	if (outcome && outcome.video !== receipt) return null;
	const label = t("ui.chat.canonical.image_gen.result_label", {
		material: "video",
		count: 1,
		position: 1,
	});
	return (
		<div
			data-video-result={receipt.job}
			className={cn("flex min-w-0 flex-col gap-1")}
		>
			{receipt.clip ? (
				<CanonicalVideo
					key={receipt.clip.id}
					video={receipt.clip}
					scope={scope}
					label={label}
				/>
			) : (
				<BrokenAttachment name={label} kind="media_unavailable" />
			)}
			{receipt.cost && (
				<p className={cn("text-body-sm text-ink-muted")}>
					{costLabel(receipt.cost)}
				</p>
			)}
		</div>
	);
};
