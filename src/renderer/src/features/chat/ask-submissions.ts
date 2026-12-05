/**
 * ONE IN-MEMORY RECORD OF THE QUEUED-ASK ANSWERS THIS APP HAS PRESSED AND NOT YET
 * SEEN THE INDEX CONFIRM (core #4847, "save first, deliver from the owner").
 *
 * WHY IT IS NOT THE CARD'S STATE. The operator's report was a press in the
 * Notifications asks inbox that failed with "Session owner is unavailable" and
 * had to be babysat: the provisional state lived in the card (`useAskOutcomes`'
 * `useState`), so leaving the pane dropped it, and the request's fate was only
 * ever reported to a component that might no longer exist. A hold-capable
 * backend now answers a first ordinary answer with 202 as soon as it is on disk,
 * so the press can be treated as an act of the APP rather than of a mounted
 * card: it leaves Pending on the frame of the press, survives navigation between
 * Notifications, the chat and the fleet pane, and is retried from here.
 *
 * WHAT IT HOLDS, keyed by origin/session/ask (the press's own `submissionId` is
 * the record's identity within that key):
 *  - a SUBMISSION while the answer is provisional - `sending` (POST out, nothing
 *    claimed about disk), `held` (202: on disk, owner has not consumed it),
 *    `sent` (a live owner accepted it: the backend chose its live path) or
 *    `delivered` (the owner consumed it);
 *  - a REFUSAL once the backend definitively refused the press, addressed to the
 *    ORIGINAL ask so a late 409 can never land on whichever card is selected now.
 *
 * WHAT IT DOES NOT HOLD. Nothing here is written to `localStorage` or any other
 * storage: the submitted body exists in this module's memory until the backend
 * acknowledges or refuses it and is dropped then. After a quit the saved state is
 * rebuilt from the index (`submission_id` on the row), and a press that never
 * reached disk is simply open again - it is never described as saved. A SECRET
 * answer never enters this store at all (`askSubmissionEligible`).
 *
 * RETRY IS EVENT-DRIVEN, WITH NO CLOCK OF ITS OWN. A transient failure (the
 * backend's `ask_store_busy`, a lost connection before the acknowledgement, a
 * 5xx) leaves the record `sending` and marks it `unconfirmed`; `backendAnswered`
 * - called when an index read lands, which is the app's existing evidence that
 * the backend is reachable again - re-sends the SAME id. The backend's replay rule
 * makes that safe: the same id and payload answer the same 202/200, never a
 * second answer. No timer and no retry cap were added, so there is no
 * distribution to bound; the cadence is whatever the existing reads already are.
 */
import { DesktopControlError } from "@shared/api/local-operator/desktop-api";
import { DESKTOP_REFUSAL_CODE } from "../../../../shared/desktop-contract";
import type {
	PendingAsk,
	PendingAskQuestion,
} from "../../../../shared/desktop-session-contract";
import {
	ASK_ANSWER_LIVE_ONLY_CODE,
	ASK_STORE_BUSY_CODE,
	type GateAnswerRequest,
	answerOutcomeIsUnknown,
	answerQueuedAsk,
	createSendLock,
} from "./ask-answer";
import {
	askPaintableAnswers,
	askRefusalIsOwner,
	askRefusalSentence,
} from "./ask-queue";
import {
	ASK_LOCAL_ORIGIN,
	type AskSubmission,
	type AskSubmissionPhase,
	type AskSubmissionRefusal,
	type AskSubmissionSnapshot,
	type AskSubmissionTarget,
	askRowOrigin,
	askSubmissionKey,
} from "./ask-submission-rows";

/* One import site for the store's consumers; the pure half lives beside it. */
export {
	ASK_LOCAL_ORIGIN,
	askRowOrigin,
	askRowWithDeliveryProof,
	askRowWithStoredDelivery,
	askRowWithSubmission,
	askSubmissionKey,
	askSubmissionOutcome,
	askSubmissionOutcomes,
	askSubmissionTarget,
} from "./ask-submission-rows";
export type {
	AskSubmission,
	AskSubmissionPhase,
	AskSubmissionRefusal,
	AskSubmissionSnapshot,
	AskSubmissionTarget,
} from "./ask-submission-rows";

/** What became of one press, told to the closure the PRESS captured. */
export type AskSubmissionSettle =
	| { status: "accepted"; phase: Exclude<AskSubmissionPhase, "sending"> }
	| { status: "refused"; sentence: string; error: unknown };

/**
 * Whether this press may carry a `submission_id` at all.
 *
 * The backend keeps its live path for everything else, and for two of those the
 * reason is one this client must enforce rather than leave to the server:
 *
 *  - A SECRET question keeps the WHOLE submission live-only. The typed value must
 *    never be staged for a retry - not on disk, and not in this store.
 *  - A Team Bridge / site card (`question_id` on a question) answers through its
 *    own authority path.
 *
 * A revision, a decline, a dismissal and the native Confirm never reach here:
 * they are different acts with their own doors (`reviseQueuedAsk`,
 * `confirmQueuedAsk`), and the Confirm in particular is main's own forward, which
 * must never opt in - a saved Submit is not destructive consent. Only an `open`
 * ask is a FIRST answer the surfaces offer.
 */
export const askSubmissionEligible = (args: {
	/** `features.ask_answer_hold`, as the capabilities read resolved it. */
	holdAdvertised: boolean;
	ask: Pick<PendingAsk, "status" | "questions"> &
		Partial<Pick<PendingAsk, "origin" | "locality" | "relay">>;
	/**
	 * The placement the app already holds for this ask's conversation
	 * (`askApprovalIsRemote`): `true` only on POSITIVE evidence of a peer or a
	 * non-loopback backend, so an unknown placement does not forbid the save.
	 */
	remote?: boolean;
}): boolean =>
	args.holdAdvertised &&
	args.remote !== true &&
	!askRowIsLiveOnly(args.ask) &&
	args.ask.status === "open" &&
	!args.ask.questions.some(
		(question: PendingAskQuestion) =>
			question.secret === true ||
			(question as { question_id?: unknown }).question_id != null,
	);

/**
 * A row the app KNOWS the backend can only answer live.
 *
 * The capability says the paired daemon can hold an answer, not that every ask it
 * lists is held by it: an ask whose agent works on a PEER, and one projected from
 * a relay record, keep the live path on core (#4847 refuses to write them
 * without a live attempt). Sending an id for those could only earn the
 * `ask_answer_live_only` refusal below at best, so they never carry one - the
 * press takes today's body and today's classification. Read from the row's own
 * facts: a non-local origin (a mesh mirror), a `remote` locality, or a relay mark.
 * Placement facts held by the sessions store arrive as `remote` beside this.
 */
export const askRowIsLiveOnly = (
	ask: Partial<Pick<PendingAsk, "origin" | "locality" | "relay">>,
): boolean =>
	askRowOrigin(ask) !== ASK_LOCAL_ORIGIN ||
	ask.locality === "remote" ||
	(ask.relay !== undefined && ask.relay !== null && ask.relay !== false);

const PAIRING_REFUSALS: ReadonlySet<string> = new Set([
	DESKTOP_REFUSAL_CODE.noCredential,
	DESKTOP_REFUSAL_CODE.refused,
	DESKTOP_REFUSAL_CODE.planeClosed,
]);

/**
 * Whether a failed attempt says nothing final, so the SAME id goes out again.
 *
 * Three families: the backend's own "not saved yet" (`ask_store_busy`, lock
 * contention or a storage fault), every shape in which the app lost sight of the
 * request before its acknowledgement (`answerOutcomeIsUnknown`: no response, the
 * app's deadline, main's transport failure, and the two owner-hop codes a
 * live-path backend answers), and any other 5xx.
 *
 * WHAT IS NOT TRANSIENT. A 4xx is a verdict (the ask's own sentence, or
 * `ask_submission_conflict`). A PAIRING refusal is a 503 by status and a refusal
 * by meaning - the daemon will not admit this app, and repeating the press
 * changes nothing. And a plain `Error` is this renderer's own fault (a body the
 * contract refused, a defect): repeating it on every read would loop on a bug
 * with "Sending…" on screen, so it is reported instead.
 */
export const askSubmissionFailureIsTransient = (error: unknown): boolean => {
	if (!(error instanceof DesktopControlError)) return false;
	if (error.code !== undefined && PAIRING_REFUSALS.has(error.code))
		return false;
	if (error.code === ASK_STORE_BUSY_CODE) return true;
	if (answerOutcomeIsUnknown(error)) return true;
	return error.status !== null && error.status >= 500;
};

/** The one refusal that says "nothing was written; this cannot be held". */
export const isLiveOnlyRefusal = (error: unknown): boolean =>
	error instanceof DesktopControlError &&
	error.status === 409 &&
	error.code === ASK_ANSWER_LIVE_ONLY_CODE;

type Job = {
	answers: Record<string, string[]>;
	send: (request: GateAnswerRequest) => Promise<unknown>;
	onSettle?: (settle: AskSubmissionSettle) => void;
	inFlight: boolean;
};

export type AskSubmissionStore = ReturnType<typeof createAskSubmissionStore>;

export const createAskSubmissionStore = ({
	uuid = () => globalThis.crypto.randomUUID(),
	now = Date.now,
}: {
	uuid?: () => string;
	now?: () => number;
} = {}) => {
	let snapshot: AskSubmissionSnapshot = {
		submissions: new Map(),
		refusals: new Map(),
	};
	/*
	 * The retry material - the full answers map and the transport - lives BESIDE
	 * the snapshot, never in it: the snapshot is what React paints from, and a
	 * closure in it would make every reader a holder of the request. Dropped the
	 * moment the backend acknowledges or refuses, so nothing outlives its use.
	 */
	const jobs = new Map<string, Job>();
	const listeners = new Set<() => void>();

	const publish = (
		submissions: Map<string, AskSubmission>,
		refusals: Map<string, AskSubmissionRefusal> = new Map(snapshot.refusals),
	) => {
		snapshot = { submissions, refusals };
		for (const listener of [...listeners]) listener();
	};
	const patch = (key: string, change: Partial<AskSubmission>) => {
		const current = snapshot.submissions.get(key);
		if (current === undefined) return;
		const next = new Map(snapshot.submissions);
		next.set(key, { ...current, ...change });
		publish(next);
	};

	const attempt = async (key: string): Promise<void> => {
		const job = jobs.get(key);
		const submission = snapshot.submissions.get(key);
		if (job === undefined || submission === undefined || job.inFlight) return;
		job.inFlight = true;
		if (submission.unconfirmed) patch(key, { unconfirmed: false });
		/*
		 * `answerQueuedAsk` is the one builder of this body and the one reader of
		 * its receipt, so the store cannot drift from the door every other surface
		 * uses. Its lock is a fresh one: this press's exclusivity is the record
		 * itself (`submit` refuses a second press on a key that has one), and a
		 * surface's lock must not be held across a retry that may wait for a
		 * reconnect.
		 */
		let outcome = await answerQueuedAsk(
			{
				taskId: submission.askId,
				answers: job.answers,
				sessionId: submission.sessionId,
				lock: createSendLock(),
				submissionId: submission.submissionId,
			},
			job.send,
		);
		/*
		 * THE BACKEND'S OWN "I CANNOT HOLD THIS" (`409 ask_answer_live_only`, core
		 * #4847): it answers it BEFORE any live attempt, for a request WITH an id
		 * that it cannot save (a peer, a legacy owner, a live-only record). It is
		 * the ONLY refusal read as "nothing was written, send it the old way": the
		 * same press goes once more WITHOUT the id, on the same pressed target, and
		 * is classified as the old live path has always been. That second request
		 * is a live write, so it is never repeated automatically - whatever it
		 * says (including a lost response) is final for this press, and the user
		 * decides whether to press again. No other code is trusted as proof that
		 * nothing was written.
		 */
		let liveWrite = false;
		if (
			outcome.status === "failed" &&
			isLiveOnlyRefusal(outcome.error) &&
			snapshot.submissions.get(key)?.submissionId === submission.submissionId
		) {
			liveWrite = true;
			outcome = await answerQueuedAsk(
				{
					taskId: submission.askId,
					answers: job.answers,
					sessionId: submission.sessionId,
					lock: createSendLock(),
					singleAttempt: true,
				},
				job.send,
			);
		}
		job.inFlight = false;
		/* The record may have been reset under the request (tests, a sign-out). */
		if (snapshot.submissions.get(key)?.submissionId !== submission.submissionId)
			return;
		if (outcome.status === "sent") {
			jobs.delete(key);
			const phase = outcome.receipt?.state ?? "sent";
			patch(key, { phase, unconfirmed: false });
			job.onSettle?.({ status: "accepted", phase });
			return;
		}
		if (outcome.status === "refused") {
			/*
			 * Nothing left the client (`submit` checks the same preconditions, so
			 * this is unreachable short of a defect): the overlay comes off and
			 * nothing is said, exactly as `useAskOutcomes` treats the same status.
			 */
			jobs.delete(key);
			const cleared = new Map(snapshot.submissions);
			cleared.delete(key);
			publish(cleared);
			return;
		}
		const error = outcome.error;
		if (!liveWrite && askSubmissionFailureIsTransient(error)) {
			patch(key, { unconfirmed: true });
			return;
		}
		/*
		 * DEFINITIVE. Only THIS press's overlay comes off, and the sentence is
		 * recorded against the ask it was pressed on - the key was captured at the
		 * press, so whichever card is selected now is not in this path at all.
		 */
		jobs.delete(key);
		const submissions = new Map(snapshot.submissions);
		submissions.delete(key);
		const refusals = new Map(snapshot.refusals);
		const sentence = askRefusalSentence(error);
		refusals.set(key, {
			origin: submission.origin,
			sessionId: submission.sessionId,
			askId: submission.askId,
			submissionId: submission.submissionId,
			sentence,
			byOwner: askRefusalIsOwner(error),
		});
		publish(submissions, refusals);
		job.onSettle?.({ status: "refused", sentence, error });
	};

	return {
		subscribe: (listener: () => void): (() => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		getSnapshot: (): AskSubmissionSnapshot => snapshot,
		/**
		 * Record a press and send it. SYNCHRONOUS up to the first publish, which is
		 * the instant reaction: by the time this returns, every subscribed surface
		 * has been told the ask is no longer pending, before any network reply.
		 *
		 * Returns `false` when nothing was recorded: the target cannot be addressed,
		 * the map is empty, or this ask already has a press in flight or saved (a
		 * second press must not mint a second id for one decision).
		 */
		submit: (
			args: AskSubmissionTarget & {
				answers: Record<string, string[]>;
				/** The ask's questions, so only PUBLIC cells are kept for painting. */
				questions: readonly PendingAskQuestion[];
				send: (request: GateAnswerRequest) => Promise<unknown>;
				/** Bound to the PRESSED target by its caller; may outlive the card. */
				onSettle?: (settle: AskSubmissionSettle) => void;
			},
		): boolean => {
			const { origin, sessionId, askId, answers, questions } = args;
			if (!sessionId || !askId || Object.keys(answers).length === 0)
				return false;
			const key = askSubmissionKey({ origin, sessionId, askId });
			if (snapshot.submissions.has(key)) return false;
			jobs.set(key, {
				answers,
				send: args.send,
				onSettle: args.onSettle,
				inFlight: false,
			});
			const submissions = new Map(snapshot.submissions);
			submissions.set(key, {
				origin,
				sessionId,
				askId,
				submissionId: uuid(),
				phase: "sending",
				at: now(),
				answers: askPaintableAnswers(questions, answers),
				unconfirmed: false,
				yielded: false,
			});
			/* A new press on this ask answers its previous refusal. */
			const refusals = new Map(snapshot.refusals);
			refusals.delete(key);
			publish(submissions, refusals);
			void attempt(key);
			return true;
		},
		/**
		 * The backend just answered a read: re-send every unconfirmed press with
		 * its SAME id. Called from the index read (`useFleetAsks`), the app's
		 * existing reconnect evidence - this store starts no timer of its own.
		 */
		backendAnswered: (): void => {
			for (const [key, submission] of snapshot.submissions)
				if (submission.unconfirmed) void attempt(key);
		},
		/**
		 * Fold what the index now says about the asks this store holds. A row the
		 * owner has delivered moves its record to `delivered`; nothing else is
		 * inferred - an absent or capped row is NOT proof of delivery or refusal.
		 */
		reconcile: (rows: readonly PendingAsk[]): void => {
			if (snapshot.submissions.size === 0) return;
			let next: Map<string, AskSubmission> | null = null;
			for (const row of rows) {
				if (row.delivered !== true || typeof row.session_id !== "string")
					continue;
				const key = askSubmissionKey({
					origin: askRowOrigin(row),
					sessionId: row.session_id,
					askId: row.ask_id,
				});
				const held = snapshot.submissions.get(key);
				if (
					held === undefined ||
					held.phase === "delivered" ||
					held.phase === "sending" ||
					(typeof row.submission_id === "string" &&
						row.submission_id !== held.submissionId)
				)
					continue;
				next ??= new Map(snapshot.submissions);
				next.set(key, { ...held, phase: "delivered" });
			}
			if (next !== null) publish(next);
		},
		/**
		 * A later act on this ask's card takes the card's record over: the stored
		 * refusal is answered, and a submission stops speaking for the card.
		 */
		yieldCard: (target: AskSubmissionTarget): void => {
			const key = askSubmissionKey(target);
			const submission = snapshot.submissions.get(key);
			const refused = snapshot.refusals.has(key);
			if (!refused && (submission === undefined || submission.yielded)) return;
			const submissions = new Map(snapshot.submissions);
			if (submission !== undefined)
				submissions.set(key, { ...submission, yielded: true });
			const refusals = new Map(snapshot.refusals);
			refusals.delete(key);
			publish(submissions, refusals);
		},
		/**
		 * An accepted CHANGE replaces the cells this record paints over a stale
		 * open frame, so the overlay can never show the answer the user replaced.
		 */
		revised: (
			target: AskSubmissionTarget,
			answers: Record<string, string[]>,
		): void => patch(askSubmissionKey(target), { answers }),
		/** Tests and a backend switch: forget everything, in flight included. */
		reset: (): void => {
			jobs.clear();
			publish(new Map(), new Map());
		},
	};
};

/** The app's one store. Module scope is the point: it outlives every card. */
export const askSubmissions = createAskSubmissionStore();
