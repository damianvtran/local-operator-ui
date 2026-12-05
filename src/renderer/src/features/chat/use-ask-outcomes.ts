/**
 * ONE STATE PATH FOR "WHAT BECAME OF THE ASK THIS SURFACE JUST ACTED ON".
 *
 * WHY IT EXISTS. Every surface that hosts `AskPanel` over rows it READ (rather
 * than over the live session stream) has the same problem: the owner accepts an
 * answer, decline or dismissal, and the rows on screen still say `open` until
 * the next read lands. The fleet pane papered over it with a refetch; the
 * Notifications detail pane kept only `{sending, refused}`, so its card went on
 * offering live options, a countdown and `Send answer` after the answer had been
 * accepted - and a press that changes nothing on screen reads as one that did
 * nothing, which is how an operator ended up answering the same ask twice
 * (the Notifications ask-pane bug). Two hand-rolled copies of this record had
 * already drifted (one recorded the owner/transport split, one did not), so the
 * record now lives here and both surfaces call it.
 *
 * WHAT IT RECORDS, per ask id (`AskOutcome`):
 *  - `sending` while the POST is out - the card disables its controls and says so;
 *  - on acceptance, `settled` (status, stamp, answers or reason), which
 *    `askQueueView` paints over a frame that still says `open`
 *    (`askWithLocalSettle`), so the card, its Pending/Settled filter and the
 *    counts move in the frame the owner answered rather than on the next read;
 *  - on failure, the refusal sentence, whether it was the owner's verdict, and -
 *    for a transport failure only - `retry`, which re-sends the SAME act. Nothing
 *    reverts silently: the draft is the caller's and is never cleared here, so a
 *    typed `Other` answer is still in its field next to the Retry.
 *
 * A FIRST ORDINARY ANSWER MAY LEAVE THIS HOOK ENTIRELY (core #4847). When the
 * surface established that the press can be SAVED (`act.hold`), the act is handed
 * to the app's one submission store (`ask-submissions.ts`) and this mount keeps no
 * state for it: the card leaves Pending on the frame of the press, and the
 * request, its retries and its verdict no longer need this component - or any
 * card - to exist. The store's record is merged over this mount's own
 * (`outcomes`), so the panel reads one map either way; a later local act on the
 * same ask (a change, a decline) takes the card's record back (`yieldCard`).
 *
 * CONSTRAINTS. One lock per hosting surface (the caller's `lock`), taken by the
 * `send` thunks, so one act is in flight at a time whichever card started it. The
 * session-scope drawer in `chat-page.tsx` keeps its own awaited handlers because
 * its frame IS the live stream (it never shows a stale `open`); it shares the
 * `AskOutcome` shape, not this hook.
 */
import {
	useCallback,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { PendingAskQuestion } from "../../../../shared/desktop-session-contract";
import { askOutcomeOf } from "./ask-address";
import {
	type AnswerOutcome,
	type GateAnswerRequest,
	answerOwnerIsBusy,
	createSendLock,
} from "./ask-answer";
import {
	type AskDismissReason,
	type AskOutcome,
	type AskRevisionEvidence,
	askFailureEarnsRetry,
	askPaintableAnswers,
	askRefusalIsOwner,
	askRefusalSentence,
} from "./ask-queue";
import {
	type AskSubmissionStore,
	type AskSubmissionTarget,
	askSubmissionOutcomes,
	askSubmissions,
} from "./ask-submissions";

/** Which door an act went through: the receipt each surface prints is keyed by it. */
export type AskActKind = "answered" | "changed" | "declined" | "dismissed";

/**
 * What an acceptance adds to the act: for a SAVED press, the phase the backend
 * acknowledged. `held` is "on disk, owner has not consumed it" - a surface that
 * would say "sent" must not for it. Absent for every live acceptance.
 */
export type AskAcceptedInfo = { phase: "held" | "sent" | "delivered" };

export type AskAct = {
	askId: string;
	kind: AskActKind;
	/** The request itself, behind the caller's lock (`answerQueuedAsk` and siblings). */
	send: () => Promise<AnswerOutcome>;
	/**
	 * The map an answer or change carried. NEVER painted as is: a SECRET question's
	 * cell holds the typed value here (only core swaps it for a key name), so the
	 * record keeps `askPaintableAnswers(questions, answers)` instead.
	 */
	answers?: Record<string, string[]>;
	/** The ask's questions, so the record can tell which cells are secret. */
	questions?: readonly PendingAskQuestion[];
	/** First acceptance seeds future revision ancestry; all evidence is already masked. */
	decision?: AskRevisionEvidence;
	/** The reason a dismissal carried. */
	reason?: AskDismissReason;
	/**
	 * The ask this act addresses, captured at the press. Lets a later local act
	 * take the card's record back from a saved submission, and tells the store an
	 * accepted change so its overlay never paints the answer the user replaced.
	 */
	target?: AskSubmissionTarget;
	/**
	 * Present ONLY when the surface established this first answer may be saved
	 * (`askSubmissionEligible`): the transport for the app's submission store,
	 * which then owns the request. `send` above is not called for such an act.
	 */
	hold?: { send: (request: GateAnswerRequest) => Promise<unknown> };
};

export const useAskOutcomes = ({
	onAccepted,
	onRefused,
	now = Date.now,
	sessionId,
	holdAdvertised = false,
	store = askSubmissions,
}: {
	/** After the owner accepted an act: the surface's receipt and refresh. */
	onAccepted?: (act: AskAct, info?: AskAcceptedInfo) => void;
	/**
	 * After the backend definitively refused a SAVED submission: the surface's
	 * refresh, so the ask's real state replaces the overlay that was removed.
	 */
	onRefused?: (act: AskAct) => void;
	/** Injectable clock, for the settled card's stamp. */
	now?: () => number;
	/**
	 * The one conversation this surface shows, or absent for a surface that spans
	 * them (the fleet pane). Scopes which of the store's records are merged in: two
	 * conversations may each hold an `a-0001`.
	 */
	sessionId?: string | null;
	/** Whether the backend saves answers (`features.ask_answer_hold`). */
	holdAdvertised?: boolean;
	/** Injectable for a DOM-free rig; the app has exactly one. */
	store?: AskSubmissionStore;
} = {}) => {
	const lock = useRef(createSendLock()).current;
	const [local, setOutcomes] = useState<Record<string, AskOutcome | undefined>>(
		{},
	);
	const saved = useSyncExternalStore(
		store.subscribe,
		store.getSnapshot,
		store.getSnapshot,
	);
	/*
	 * ONE MAP FOR THE PANEL. The store's record wins where it has one: it exists
	 * only for the ask's most recent act (a held press clears this mount's entry,
	 * and a later local act yields the store's), so the two never both speak.
	 */
	const outcomes = useMemo(() => {
		const shared = askSubmissionOutcomes(saved, sessionId);
		return Object.keys(shared).length === 0 ? local : { ...local, ...shared };
	}, [local, saved, sessionId]);
	const merged = useRef(outcomes);
	merged.current = outcomes;
	const refused = useRef(onRefused);
	refused.current = onRefused;
	const hold = useRef(holdAdvertised);
	hold.current = holdAdvertised;
	const [answering, setAnswering] = useState(false);
	/*
	 * The callback is read through a ref so `run` keeps one identity: the fleet
	 * pane's receipt closes over labels that change every poll, and a `run` that
	 * changed with them would re-render every card on each one.
	 */
	const accepted = useRef(onAccepted);
	accepted.current = onAccepted;

	const run = useCallback(
		(act: AskAct) => {
			if (lock.held) return;
			if (act.kind === "answered" && act.hold && act.target) {
				/*
				 * THE SAVED DOOR. The callbacks are read NOW and travel with the press:
				 * the store may settle after this component re-rendered for another
				 * selection or unmounted, and a callback read then would refresh - or
				 * print a receipt for - whichever target is current instead of the one
				 * that was pressed. This mount's own entry for the ask is dropped so the
				 * store's record is the card's only one.
				 */
				const acceptedAtPress = accepted.current;
				const refusedAtPress = refused.current;
				const submitted = store.submit({
					...act.target,
					answers: act.answers ?? {},
					questions: act.questions ?? [],
					send: act.hold.send,
					onSettle: (settle) =>
						settle.status === "accepted"
							? acceptedAtPress?.(act, { phase: settle.phase })
							: refusedAtPress?.(act),
				});
				if (submitted)
					setOutcomes((current) => {
						if (current[act.askId] === undefined) return current;
						const { [act.askId]: _dropped, ...rest } = current;
						return rest;
					});
				return;
			}
			/*
			 * A LOCAL ACT TAKES THE CARD'S RECORD BACK from a saved submission, and
			 * carries its receipt along: the change door on a held answer must keep
			 * the card in its slot exactly as it does after a live acceptance.
			 */
			const carried = askOutcomeOf(merged.current, {
				ask_id: act.askId,
				session_id: act.target?.sessionId,
				origin: act.target?.origin,
			})?.settled;
			if (act.target) store.yieldCard(act.target);
			setAnswering(true);
			setOutcomes((current) => ({
				...current,
				[act.askId]: {
					sending: true,
					refused: null,
					/* Revising an accepted decision is not reopening it. Keep only the
					 * already-masked receipt, never the typed request or retry closure. */
					...(act.kind === "changed" && (current[act.askId]?.settled ?? carried)
						? { settled: current[act.askId]?.settled ?? carried }
						: {}),
				},
			}));
			void (async () => {
				let outcome: AnswerOutcome;
				try {
					outcome = await act.send();
				} catch (error) {
					/* The thunks never throw; a defect here must still not strand `sending`. */
					outcome = { status: "failed", request: {} as never, error };
				} finally {
					setAnswering(false);
				}
				if (outcome.status === "failed") {
					const byOwner = askRefusalIsOwner(outcome.error);
					/*
					 * A PAIRING REFUSAL IS NOT A RETRYABLE FAILURE (U2, UX review round 2). The
					 * classification and the retry decision read ONE predicate, so a 503 the
					 * contract calls `planeClosed` can no longer earn a control whose only
					 * outcome is the sentence above it. The owner's own verdict is still the
					 * other half of the rule; both live in `askFailureEarnsRetry`.
					 */
					const retryable = askFailureEarnsRetry(outcome.error);
					setOutcomes((current) => ({
						...current,
						[act.askId]: {
							sending: false,
							refused: askRefusalSentence(outcome.error),
							/* The ink's half of the same classification; see `AskOutcome.busy`. */
							busy: answerOwnerIsBusy(outcome.error),
							/*
							 * THE LIVE-ONLY CASE SAYS SO. Against a backend that saves answers,
							 * a secret is the one submission it does not save; a failure that
							 * reached no verdict leaves nothing on disk to deliver later, and
							 * the card must not let the rest of the queue's durability imply
							 * otherwise. Never against an older backend, which promised none.
							 */
							...(hold.current &&
							!byOwner &&
							(act.kind === "answered" || act.kind === "changed") &&
							act.questions?.some((question) => question.secret === true)
								? { secretNotHeld: true }
								: {}),
							...(act.kind === "changed" && current[act.askId]?.settled
								? { settled: current[act.askId]?.settled }
								: {}),
							/*
							 * ONLY THE OWNER'S OWN REFUSAL CLOSES §10's CHANGE DOOR, and only a
							 * transport failure earns a Retry: an owner's verdict (`already
							 * answered`, `expired`) would refuse the same press again.
							 */
							refusedByOwner: byOwner,
							...(retryable ? { retry: () => run(act) } : {}),
						},
					}));
					return;
				}
				if (outcome.status === "refused") {
					/*
					 * Nothing left the client (the lock was taken, or the session id is
					 * gone): clear the in-flight flag so the card is not disabled for the
					 * mount's life, and record nothing else.
					 */
					setOutcomes((current) => ({
						...current,
						[act.askId]: {
							sending: false,
							refused: null,
							...(act.kind === "changed" && current[act.askId]?.settled
								? { settled: current[act.askId]?.settled }
								: {}),
						},
					}));
					return;
				}
				setOutcomes((current) => {
					const previous = current[act.askId]?.settled?.revision;
					const evidence = act.decision;
					const acknowledged = previous?.acknowledged;
					/* This branch runs ONLY after successful acceptance: attempts/refusals
					 * must not become predecessors. Keep A even if wire B later confirms;
					 * the first ANSWERED/A read can arrive after either B or C. Editing an
					 * unfamiliar authoritative U starts a new chain, never inherits A/B. */
					const keepChain =
						evidence &&
						previous?.identity === evidence.identity &&
						(previous.accepted === evidence.before ||
							previous.superseded.includes(evidence.before) ||
							(!evidence.hasRevisionMarker &&
								acknowledged?.unmarked === true &&
								(acknowledged.current === evidence.beforeAnswers ||
									acknowledged.predecessors.includes(evidence.beforeAnswers))));
					const revision = evidence
						? {
								identity: evidence.identity,
								superseded: [
									...new Set([
										...(keepChain ? previous.superseded : []),
										evidence.before,
									]),
								],
								accepted: evidence.after,
								acknowledged: {
									current: evidence.afterAnswers,
									predecessors:
										keepChain && acknowledged
											? [
													...new Set([
														...acknowledged.predecessors,
														acknowledged.current,
													]),
												]
											: [],
									unmarked:
										!evidence.hasRevisionMarker &&
										(!keepChain || acknowledged?.unmarked !== false),
								},
							}
						: undefined;
					return {
						...current,
						[act.askId]:
							act.kind === "changed"
								? {
										sending: false,
										refused: null,
										changed: true,
										/* A revision has its own receipt even when the aggregate
										 * still says open. Successful sends update only public/masked
										 * answer cells; refusal and Retry retain the prior decision. */
										settled: {
											status: current[act.askId]?.settled?.status ?? "answered",
											at: now(),
											...(revision ? { revision } : {}),
											answers: askPaintableAnswers(
												act.questions ?? [],
												act.answers ?? {},
											),
										},
									}
								: {
										sending: false,
										refused: null,
										...(act.kind === "dismissed" && act.reason !== undefined
											? { dismissed: act.reason }
											: {}),
										settled: {
											status: act.kind,
											at: now(),
											...(revision ? { revision } : {}),
											/*
											 * A SECRET'S TYPED VALUE NEVER REACHES STATE (agent review
											 * round 1, R1-1). The overlay paints this map on the settled
											 * card, and the first cut copied it verbatim, so the value a
											 * user typed into a secret field was drawn in clear until the
											 * next read replaced the row. The record keeps the masked key
											 * form core itself returns; the typed value lived only in
											 * `act.send`'s closure, which leaves state with `retry` below.
											 */
											...(act.answers === undefined
												? {}
												: {
														answers: askPaintableAnswers(
															act.questions ?? [],
															act.answers,
														),
													}),
											...(act.reason === undefined
												? {}
												: { reason: act.reason }),
										},
									},
					};
				});
				/* The store's overlay must not go on painting the cells this change replaced. */
				if (act.kind === "changed" && act.target && act.answers)
					store.revised(
						act.target,
						askPaintableAnswers(act.questions ?? [], act.answers),
					);
				accepted.current?.(act);
			})();
		},
		[lock, now, store],
	);

	return { lock, outcomes, answering, run };
};
