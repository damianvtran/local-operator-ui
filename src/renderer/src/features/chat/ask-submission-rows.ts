/**
 * THE PURE HALF OF THE SUBMISSION STORE: addresses, records and the overlay that
 * paints them over a row. Split from `ask-submissions.ts` because the session and
 * fleet ask readers (`session-asks.ts`, `fleet-asks.ts`) need the overlay and must
 * stay free of the transport graph (`ask-answer` -> the sessions store), which the
 * store itself legitimately reaches. Read `ask-submissions.ts` for what the record
 * means; nothing here sends a request or holds state.
 */
import type { PendingAsk } from "../../../../shared/desktop-session-contract";
import { type AskOutcome, askWithLocalSettle } from "./ask-queue";

/**
 * The origin of every ask this app can answer today: the paired backend's own
 * index. A row that names another origin (a mesh mirror) keys under that name, so
 * two devices' `a-0001` in one session id space can never share a record.
 */
export const ASK_LOCAL_ORIGIN = "local";

export type AskSubmissionTarget = {
	origin: string;
	sessionId: string;
	askId: string;
};

export const askSubmissionKey = (target: AskSubmissionTarget): string =>
	JSON.stringify([target.origin, target.sessionId, target.askId]);

/** The origin a row belongs to, for the key above. */
export const askRowOrigin = (row: PendingAsk): string =>
	typeof row.origin === "string" && row.origin.length > 0
		? row.origin
		: ASK_LOCAL_ORIGIN;

/** The store address of a row, for a surface that knows which session it reads. */
export const askSubmissionTarget = (
	row: PendingAsk,
	sessionId: string,
): AskSubmissionTarget => ({
	origin: askRowOrigin(row),
	sessionId,
	askId: row.ask_id,
});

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
 * The cards' records this store speaks for, keyed by ask id.
 *
 * `sessionId` scopes a single-conversation surface (the Notifications detail,
 * the session drawer); the fleet pane passes none and reads every conversation,
 * under the same one-id-per-fleet assumption its own row lookup makes
 * (`fleetAskSessionFor`). A record that yielded its card is skipped.
 */
export const askSubmissionOutcomes = (
	snapshot: AskSubmissionSnapshot,
	sessionId?: string | null,
): Record<string, AskOutcome> => {
	const outcomes: Record<string, AskOutcome> = {};
	for (const refusal of snapshot.refusals.values()) {
		if (sessionId != null && refusal.sessionId !== sessionId) continue;
		outcomes[refusal.askId] = {
			sending: false,
			refused: refusal.sentence,
			refusedByOwner: refusal.byOwner,
		};
	}
	for (const submission of snapshot.submissions.values()) {
		if (submission.yielded) continue;
		if (sessionId != null && submission.sessionId !== sessionId) continue;
		outcomes[submission.askId] = askSubmissionOutcome(submission);
	}
	return outcomes;
};
