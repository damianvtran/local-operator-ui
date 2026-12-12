import { createContext, useContext, useEffect, useState } from "react";
import {
	type JobCancelSection,
	MUSIC_JOB_TYPE,
	VIDEO_JOB_TYPE,
} from "../components/run-details/job-controls-model";
import type { SubagentRow } from "../components/run-details/run-detail-model";
import type { MusicReceipt } from "./music-receipt-model";
import type { TranscriptRecord, VideoReceipt } from "./transcript-reducer";

/**
 * The status word Core's frozen job_result sentence carries
 * (`background job '<label>' <status>[ (pinned …)][:\n…|.| — …]`). The label
 * is quoted and may itself contain quotes, so the match is anchored on the
 * LAST `' ` before the status word rather than the first — but only on the
 * HEADER line. The summary after `:\n` is free text (a provider error can say
 * "track 'Dawn' completed early"), so a match allowed to cross the newline
 * would read the summary's last quoted word as the job's status (R15-1).
 */
const LEGACY_JOB_STATUS =
	/^background job '[^\n]*' (completed|failed|cancelled|paused)\b/;
export function jobResultStatus(text: string): string | null {
	const match = LEGACY_JOB_STATUS.exec(text);
	return match ? match[1] : null;
}

export type MediaJobOutcome = {
	status: string | null;
	receipt: MusicReceipt | null;
	video?: VideoReceipt;
};

export type MediaJobSettlement = MediaJobOutcome & {
	/**
	 * The settlement of the SUCCESSOR observer job that carried this media job
	 * on after a cancel, when one has landed (see `mediaJobSettlementsOf`).
	 */
	successor?: MediaJobOutcome;
};

/*
 * WHY A MUSIC JOB CAN SETTLE TWICE. Core's music runner (`music/jobs.py`,
 * `runner`'s `CancelledError` arm, Core 859729bd) treats a cancel as a REQUEST:
 * it asks the provider to stop, then registers a NEW observer `AsyncJob` (the
 * record's `watcher`) because a running provider can still finish and bill. So
 * the job the call registered settles `cancelled` - true of that task - while
 * the paid outcome, if any, settles later on a different job id whose receipt
 * still names the original music job (`music_receipt.job`, and
 * `latest_details.music.job` on the live row). Native run 42779240064 showed
 * exactly this: job 8b1723b0f326 cancelled, its observer 5d2b5eecaee0 finished
 * track aud_serving_8, billed. Keying the card by the call's job id alone told
 * the operator "cancelled" for music they were charged for. The successor is
 * found through that receipt/live `job` field, never guessed from timing.
 */

/**
 * Settled detached jobs by the original media job they belong to, from the transcript's
 * `job_result` rows. A row whose receipt names a different media job than its
 * own `job_id` is that job's successor observer and is attached as
 * `successor` (in either arrival order), so it never overwrites the call's own
 * settlement nor masquerades as a separate job.
 */
const EMPTY_SETTLEMENTS: ReadonlyMap<string, MediaJobSettlement> = new Map();

export function mediaJobSettlementsOf(
	records: readonly TranscriptRecord[],
): ReadonlyMap<string, MediaJobSettlement> {
	let own: Map<string, MediaJobSettlement> | null = null;
	let successors: Map<
		string,
		NonNullable<MediaJobSettlement["successor"]>
	> | null = null;
	for (const record of records) {
		if (record.kind !== "custom" || !record.jobId) continue;
		const settled = {
			status: record.jobStatus ?? jobResultStatus(record.text),
			...(record.video ? { video: record.video } : {}),
			receipt: record.music ?? null,
		};
		const originalJob = record.music?.job ?? record.video?.job;
		if (originalJob && originalJob !== record.jobId) {
			successors ??= new Map();
			successors.set(originalJob, settled);
		} else {
			own ??= new Map();
			own.set(record.jobId, settled);
		}
	}
	if (own === null && successors === null) return EMPTY_SETTLEMENTS;
	const result = own ?? new Map<string, MediaJobSettlement>();
	if (successors !== null) {
		for (const [originalJob, successor] of successors) {
			// A successor with no own settlement yet (the cancelled row has not been
			// delivered) still settles its job: status unknown, receipt absent.
			result.set(originalJob, {
				...(result.get(originalJob) ?? { status: null, receipt: null }),
				successor,
			});
		}
	}
	return result;
}

/**
 * The Jobs rows a chat's media cards read: by job id, plus successor observer
 * rows by the media job they carry (`music.job` differs from the row's id).
 */
export function mediaJobsLiveRowsOf(rows: readonly SubagentRow[]): {
	rows: Map<string, SubagentRow>;
	successors: Map<string, SubagentRow>;
} {
	const byId = new Map<string, SubagentRow>();
	const successors = new Map<string, SubagentRow>();
	for (const row of rows) {
		if (row.jobType !== MUSIC_JOB_TYPE && row.jobType !== VIDEO_JOB_TYPE)
			continue;
		const originalJob = row.music?.job ?? row.video?.job;
		if (originalJob && originalJob !== row.id) successors.set(originalJob, row);
		else byId.set(row.id, row);
	}
	return { rows: byId, successors };
}

/** What a chat mount knows live about media jobs; null = no run details here. */
export type MediaJobsLive = {
	rows: ReadonlyMap<string, SubagentRow>;
	/** Successor observer rows by the media job they carry (`mediaJobsLiveRowsOf`). */
	successors?: ReadonlyMap<string, SubagentRow>;
	/** The chat's own confirm flow (`useJobCancel`); absent = no control. */
	request: JobCancelSection["request"] | null;
	/**
	 * Whether the chat holds a run-details snapshot at all. With one, a job id
	 * that has neither a live row nor a settlement is a job this runtime no
	 * longer knows (e.g. lost across a restart): the card says its status is
	 * unavailable instead of repeating "queued" forever (R15-4). Without one
	 * there is nothing to contradict the call's own queued receipt.
	 */
	loaded: boolean;
};

export const MediaJobsLiveContext = createContext<MediaJobsLive | null>(null);
export const MediaJobSettlementsContext = createContext<
	ReadonlyMap<string, MediaJobSettlement>
>(new Map());

/**
 * How long a job id may be missing from loaded run details before the card
 * calls its status unavailable. The call's result (carrying the job id) and the
 * run-details frame that first lists the job arrive separately, so a freshly
 * launched job is briefly absent from a loaded list; without this window every
 * launch would flash "status unavailable" before "queued". A job lost across a
 * restart stays absent, so it still reaches the unavailable state (R15-4).
 */
export const MEDIA_JOB_MISSING_GRACE_MS = 5000;

/** Both detached card families read the same snapshots and use the same
 * handoff grace. Never offer Cancel against a row of the wrong type. */
export function useMediaJob(jobId: string | null, type: "music" | "video") {
	const live = useContext(MediaJobsLiveContext);
	const settlements = useContext(MediaJobSettlementsContext);
	const own = jobId ? live?.rows.get(jobId) : undefined;
	const observer = jobId ? live?.successors?.get(jobId) : undefined;
	const row = own?.jobType === type ? own : undefined;
	const successorRow = observer?.jobType === type ? observer : undefined;
	const settlement = jobId ? settlements.get(jobId) : undefined;
	const missing =
		jobId !== null &&
		live?.loaded === true &&
		!row &&
		!successorRow &&
		!settlement;
	// Keyed by job id so a recycled row never inherits another job's elapsed grace.
	const [graceOver, setGraceOver] = useState<string | null>(null);
	useEffect(() => {
		if (!missing || jobId === null) return;
		const timer = setTimeout(
			() => setGraceOver(jobId),
			MEDIA_JOB_MISSING_GRACE_MS,
		);
		return () => clearTimeout(timer);
	}, [missing, jobId]);
	return {
		row,
		successorRow,
		settlement,
		liveLoaded: missing && graceOver === jobId,
	};
}
