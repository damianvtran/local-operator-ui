/**
 * THE PURE HALF OF THE SUBMISSION STORE: addresses, records and the overlay that
 * paints them over a row. Split from `ask-submissions.ts` because the session and
 * fleet ask readers (`session-asks.ts`, `fleet-asks.ts`) need the overlay and must
 * stay free of the transport graph (`ask-answer` -> the sessions store), which the
 * store itself legitimately reaches. Read `ask-submissions.ts` for what the record
 * means; nothing here sends a request or holds state.
 */
import type { PendingAsk } from "../../../../shared/desktop-session-contract";
import {
	ASK_LOCAL_ORIGIN,
	type AskSubmissionTarget,
	askRowOrigin,
	askSubmissionKey,
	askSubmissionTarget,
} from "./ask-address";
import { type AskOutcome, askWithLocalSettle } from "./ask-queue";

/* One import site for the pure half's consumers; the address lives beside it. */
export {
	ASK_LOCAL_ORIGIN,
	askRowOrigin,
	askSubmissionKey,
	askSubmissionTarget,
	type AskSubmissionTarget,
};

export type AskSubmissionPhase = "sending" | "held" | "sent" | "delivered";

export type AskSubmission = AskSubmissionTarget & {
	/** The press. Unchanged across every retry of it. */
	submissionId: string;
	phase: AskSubmissionPhase;
	/** Client epoch ms of the press: the card's stamp until the wire's. */
	at: number;
	/** PUBLIC cells only - an eligible submission has no secret question. */
	answers: Record<string, string[]>;
	/**
	 * An attempt failed without a verdict, and the next reconnect/read re-sends
	 * the same id. The phase stays `sending`: nothing is known about disk.
	 */
	unconfirmed: boolean;
	/**
	 * A later act on this ask's card (a change, a decline) has taken the card's
	 * own record over. The ROW overlay continues - the answer is still what the
	 * frame must not show as open - but this record stops speaking for the card.
	 */
	yielded: boolean;
};

export type AskSubmissionRefusal = AskSubmissionTarget & {
	submissionId: string;
	/** The ask's own sentence, or the app's for a refusal that never reached it. */
	sentence: string;
	byOwner: boolean;
};

export type AskSubmissionSnapshot = {
	submissions: ReadonlyMap<string, AskSubmission>;
	refusals: ReadonlyMap<string, AskSubmissionRefusal>;
};

/** The card's record for one submission, in the shape every ask surface reads. */
export const askSubmissionOutcome = (
	submission: AskSubmission,
): AskOutcome => ({
	sending: submission.phase === "sending",
	refused: null,
	settled: {
		status: "answered",
		at: submission.at,
		answers: submission.answers,
		/*
		 * `sent` is a live owner's acceptance: today's `Answered — delivering`,
		 * with no saved-submission claim, because nothing was saved beside it.
		 */
		...(submission.phase === "sent"
			? {}
			: {
					submission: { id: submission.submissionId, phase: submission.phase },
				}),
	},
});

/**
 * The row as this app knows it: a provisional or saved answer painted over a
 * frame that still says `open`.
 *
 * ONLY AN UNDECIDED ROW IS PAINTED (`askWithLocalSettle`'s own rule). A row the
 * wire already calls answered, late, declined or delivered is returned untouched,
 * which is the whole of "a stale answer never overwrites a later revision or
 * delivery": this record is only ever older than a settled wire row.
 */
export const askRowWithSubmission = (
	row: PendingAsk,
	snapshot: AskSubmissionSnapshot,
	sessionId?: string | null,
): PendingAsk => {
	if (snapshot.submissions.size === 0) return row;
	const owner = row.session_id ?? sessionId;
	if (typeof owner !== "string" || owner.length === 0) return row;
	const submission = snapshot.submissions.get(
		askSubmissionKey({
			origin: askRowOrigin(row),
			sessionId: owner,
			askId: row.ask_id,
		}),
	);
	return submission === undefined
		? row
		: askWithLocalSettle(row, askSubmissionOutcome(submission), owner);
};

/**
 * The cards' records this store speaks for.
 *
 * `sessionId` scopes a single-conversation surface (the Notifications detail,
 * the session drawer): there the session is the context, every row is that
 * conversation's, and a record is keyed by the bare ask id its rows carry.
 *
 * WITHOUT a session (the fleet pane, which shows every conversation) a record is
 * keyed by its FULL address (`askOutcomeKey`) and NEVER by the bare id: core's ids
 * are unique only within a session, so a bare key would hand one conversation's
 * verdict - a refusal above all - to another conversation's `a-0012`, whether or
 * not the original is still on screen. Readers fetch it with `askOutcomeOf`.
 * A record that yielded its card is skipped.
 */
export const askSubmissionOutcomes = (
	snapshot: AskSubmissionSnapshot,
	sessionId?: string | null,
): Record<string, AskOutcome> => {
	const outcomes: Record<string, AskOutcome> = {};
	const keyOf = (target: AskSubmissionTarget): string =>
		sessionId != null ? target.askId : askSubmissionKey(target);
	for (const refusal of snapshot.refusals.values()) {
		if (sessionId != null && refusal.sessionId !== sessionId) continue;
		outcomes[keyOf(refusal)] = {
			sending: false,
			refused: refusal.sentence,
			refusedByOwner: refusal.byOwner,
		};
	}
	for (const submission of snapshot.submissions.values()) {
		if (submission.yielded) continue;
		if (sessionId != null && submission.sessionId !== sessionId) continue;
		outcomes[keyOf(submission)] = askSubmissionOutcome(submission);
	}
	return outcomes;
};

/** The wire's own revision stamp of a row's cells: `null` when it was never revised. */
const revisionOf = (row: PendingAsk): number | null =>
	typeof row.revised_at === "number" ? row.revised_at : null;

/**
 * DELIVERY IS MONOTONIC FOR THE SAME ANSWER: `delivered` never goes back to
 * `false`, so a row that says an answer is saved and not yet consumed must yield
 * to a source that proves the SAME submission was consumed - whichever of the two
 * sources the surface happened to read first (the live frame, a detail read, the
 * index).
 *
 * `proof` is another reading of the same ask. It counts only when ALL of these
 * hold, each of which keeps a stale reading from rewriting a newer one:
 *  - both rows are `answered`, and `proof` says delivered;
 *  - both carry the SAME `submission_id` (a different press is not evidence about
 *    this one, and a row with none is not a saved answer at all);
 *  - they agree on the revision of the cells (`revised_at`). A proof of an older
 *    revision says nothing about the newer cells, so the row stays as it is; a
 *    proof of a strictly NEWER revision is the newer fact and is returned whole.
 * Otherwise the row is returned untouched, by identity. The delivered row keeps
 * the row's own cells and stamps.
 */
export const askRowWithDeliveryProof = (
	row: PendingAsk,
	proof: PendingAsk | undefined,
): PendingAsk => {
	if (proof === undefined || proof === row) return row;
	if (row.status !== "answered" || row.delivered === true) return row;
	if (proof.status !== "answered" || proof.delivered !== true) return row;
	const id = row.submission_id;
	if (typeof id !== "string" || id.length === 0 || proof.submission_id !== id)
		return row;
	const mine = revisionOf(row);
	const theirs = revisionOf(proof);
	if (mine === theirs) return { ...row, delivered: true };
	return theirs !== null && (mine === null || theirs > mine) ? proof : row;
};

/**
 * The same proof, from THIS APP's own record: a submission the store has seen the
 * index deliver (`reconcile`). The store holds no revision stamp, so it speaks
 * only for a row that was never revised - once a change exists, only a wire row
 * can say which cells were delivered.
 */
export const askRowWithStoredDelivery = (
	row: PendingAsk,
	snapshot: AskSubmissionSnapshot | undefined,
	sessionId: string,
): PendingAsk => {
	if (snapshot === undefined || snapshot.submissions.size === 0) return row;
	if (row.status !== "answered" || row.delivered === true) return row;
	if (revisionOf(row) !== null) return row;
	const held = snapshot.submissions.get(
		askSubmissionKey({
			origin: askRowOrigin(row),
			sessionId,
			askId: row.ask_id,
		}),
	);
	return held !== undefined &&
		held.phase === "delivered" &&
		typeof row.submission_id === "string" &&
		row.submission_id === held.submissionId
		? { ...row, delivered: true }
		: row;
};
