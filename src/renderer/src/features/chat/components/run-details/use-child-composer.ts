/**
 * The child composer's host hook (`docs/SUBAGENT_COMPOSER.md` § 5): everything
 * `MessageInput` needs to address ONE subagent from its reader, built on the
 * parent composer's own pipeline so the two boxes cannot drift apart.
 *
 * WHAT IS THE PARENT'S, REUSED. The attachment encoder (`encodeAttachments`:
 * inline images, uploads through `/v1/desktop/attachments`, the same three
 * refusals), the busy-delivery resolver (`resolveBusyDelivery`, so Enter / the
 * steer chord / the queue chord mean on a child exactly what they mean on the
 * parent), the draft store (keyed `subagent:<sid>:<jobId>`, so a draft survives
 * the reader closing and reopening on the same child) and the speech manager
 * (registered under `subagent:<jobId>`, so push-to-talk reaches THIS box while
 * the parent's composer is also mounted — `MessageInputProps.speechRegistrationId`
 * carries the one-handler-per-key reason).
 *
 * WHAT IS THE CHILD'S. The wire is `subagents.message` and its siblings, never
 * `sessions.message`: a child is addressed by its JOB id on the parent's
 * session, and the runtime decides whether the message is `injected` into a
 * running turn, `queued` on one that has not started, or `resumed` a settled one.
 * `resume` rides ONLY when the snapshot shows the child settled or paused
 * (`childComposerMode`), or after the runtime has told this composer the child
 * settled under it (`child_not_live (resumable)`) — never inferred from a stale
 * row, which is § 8's first risk.
 *
 * RE-KEYING AFTER A RESUME. The ack's `job_id` is canonical: a resumed child is
 * a NEW job, and the hook hands the id to `onResumed` so the pane opens the new
 * row (the reader is keyed by row id, so the page, the draft key and the pulse
 * watch all follow the new id, § 3.5's rule). The old id stays only as the
 * roster's alias.
 *
 * Nothing here subscribes to a second stream: the live facts (`streaming`,
 * `paused`, `input_ready`, `queued_steers`) arrive on the roster row through the
 * session's existing `frontend_update` channel, and the strip's model/effort
 * come from one `subagents.status` read per open (and one more after each
 * model/effort pick).
 */
import {
	DesktopControlError,
	desktopResult,
} from "@shared/api/local-operator/desktop-api";
import type { MessageInputProps } from "@shared/components/composer";
import { t } from "@shared/i18n";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type {
	CanonicalModel,
	DesktopChildInputAck,
	DesktopChildStatus,
} from "../../../../../../shared/desktop-session-contract";
import type { DeliveryMode } from "../../composer-send-key";
import type { DurationReading } from "../../session-status/session-duration";
import { encodeAttachments } from "../../utils/attachment-encode";
import {
	fileOverflowRefusal,
	imageOverflowRefusal,
	unreadableAttachmentRefusal,
} from "../../utils/attachment-read";
import {
	type ChildComposerMode,
	childComposerMode,
	childDraftKey,
	childSendFailure,
	childSpeechRegistrationId,
	childStatusFrontend,
	childSteerHintKey,
	resolveChildSend,
} from "./child-composer-model";
import type { SubagentRow } from "./run-detail-model";

export type UseChildComposerInput = {
	/** The PARENT session the child belongs to; `null` means nothing can be sent. */
	sessionId: string | null;
	/** The roster row for the child this composer addresses (`row.id` is its job id). */
	row: SubagentRow;
	/** Reader-owned job clock; this host does not measure parent active time. */
	jobDuration?: DurationReading | null;
	/** `features.subagent_messaging` negotiated. */
	messagingEnabled: boolean;
	/** The `delivery.busy_default` setting, resolved by the page. */
	busyDefault: DeliveryMode;
	/**
	 * The story/test seam, mirroring the reader's `previewPage`: a previewed
	 * composer reads no status and sends nothing, so a frame costs no request.
	 */
	preview?: boolean;
	/**
	 * Called with the NEW job id after a `resumed` ack, so the pane re-keys its
	 * reader (and with it this composer) to the row the runtime now owns.
	 */
	onResumed: (jobId: string) => void;
};

/** One model/effort pick the picker card asks the hook to apply. */
export type ChildModelPick =
	| { kind: "model"; provider: string; modelId: string }
	| { kind: "effort"; effort: string };

export type ChildComposerHost = {
	/** The composer's own state for this child (§ 3.1). */
	mode: ChildComposerMode;
	/** The job id this composer currently addresses (re-keyed after a resume). */
	jobId: string;
	/** The props `MessageInput` takes; the component spreads them and adds its chrome. */
	input: Pick<
		MessageInputProps,
		| "onSendMessage"
		| "isLoading"
		| "conversationId"
		| "canonicalStop"
		| "sendError"
		| "busyDefaultMode"
		| "speechRegistrationId"
		| "sessionStatus"
		| "paneHasSession"
		| "unavailable"
		| "interruptNotice"
		| "controlHints"
	>;
	/** The last `subagents.status` answer, or `null` before/without one. */
	status: DesktopChildStatus | null;
	/** Whether the status read is in flight (the picker's busy line). */
	statusLoading: boolean;
	/** Which picker the strip asked for, and the chip it was asked from. */
	picker: { kind: "model" | "effort"; anchor: HTMLElement | null } | null;
	closePicker: () => void;
	/**
	 * Apply one pick; resolves to the refusal sentence or `null`. On a LIVE child
	 * it is one `subagents.set_model` call. On a settled or paused child (§ 3.1
	 * row 3) the runtime refuses `set_model` with `child_not_live`, so the pick is
	 * STASHED (`pendingPick`) and rides the resume instead — the model as
	 * `child_input.model`, the effort as one `set_model` on the NEW job after the
	 * `resumed` ack (the wire has no effort on a resume).
	 */
	applyPick: (pick: ChildModelPick) => Promise<string | null>;
	/** Whether a pick is being applied. */
	picking: boolean;
	/**
	 * The model/effort chosen for the NEXT resume and not yet in force (agent
	 * review round 1, M3): painted on the strip as the pending spec, sent with
	 * the resume, cleared after `outcome: resumed`.
	 */
	pendingPick: { model: ChildModelPick | null; effort: string | null };
	/**
	 * The composer wrapper's keydown handler. EVERY `Escape` whose target is
	 * inside this box is `preventDefault`ed: with a steer this composer queued
	 * it recalls the newest (and stops the press); with nothing queued the
	 * pane's own ladder still leaves the reader. Never left unclaimed — the
	 * page's window-level listener reads an unclaimed Escape as "interrupt the
	 * PARENT's turn", which is the one thing this composer must never do
	 * (agent review round 1, M2).
	 */
	onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
};

/** The status read's own id, so a late answer for a previous child is dropped. */
type StatusRead = { sessionId: string; jobId: string };

export function useChildComposer({
	sessionId,
	row,
	messagingEnabled,
	busyDefault,
	jobDuration = null,
	preview = false,
	onResumed,
}: UseChildComposerInput): ChildComposerHost {
	/*
	 * THE JOB ID IS STATE, seeded from the row and advanced by a `resumed` ack:
	 * between the ack and the pane re-keying the reader, a second send must
	 * already address the new job (the old id resolves through the alias map, but
	 * the ack's id is the canonical one and this hook speaks it from the moment it
	 * learns it).
	 */
	const [jobId, setJobId] = useState(row.id);
	useEffect(() => {
		setJobId(row.id);
	}, [row.id]);

	/*
	 * `settledHint`: the runtime refused a send with `child_not_live (resumable)`
	 * while the row still read live. The next press carries `resume`; the hint
	 * clears when the row itself moves to a settled word or a send succeeds.
	 */
	const [settledHint, setSettledHint] = useState(false);
	useEffect(() => {
		if (row.status !== "running" && row.status !== "queued")
			setSettledHint(false);
	}, [row.status]);
	const mode = childComposerMode(row, messagingEnabled, settledHint);

	const [sendError, setSendError] = useState<
		MessageInputProps["sendError"] | undefined
	>(undefined);
	const [interruptNotice, setInterruptNotice] = useState<string | null>(null);
	const [stopping, setStopping] = useState(false);

	/* THE STATUS READ (§ 3.5): once per open, and again after a pick. */
	const [status, setStatus] = useState<DesktopChildStatus | null>(null);
	const [statusLoading, setStatusLoading] = useState(false);
	const statusReadRef = useRef<StatusRead | null>(null);
	/*
	 * `targetId` exists for ONE caller: the post-resume effort apply, which runs
	 * in the closure of the send that was keyed to the OLD job and must read the
	 * NEW one. Every other call reads the composer's own `jobId`.
	 */
	const readStatus = useCallback(
		async (targetId: string = jobId) => {
			if (!sessionId || !messagingEnabled || preview) return;
			const read: StatusRead = { sessionId, jobId: targetId };
			statusReadRef.current = read;
			setStatusLoading(true);
			try {
				const answer = await desktopResult<DesktopChildStatus>({
					op: "subagents.status",
					sessionId,
					childId: targetId,
				});
				if (statusReadRef.current !== read) return;
				setStatus(answer ?? null);
			} catch {
				/*
				 * A failed status read is NOT a failed composer: the strip falls back
				 * to the roster row's own `model_label`, and the next pick re-reads.
				 * Reported nowhere because there is nothing for the user to do about
				 * it that the next send would not also reveal.
				 */
				if (statusReadRef.current === read) setStatus(null);
			} finally {
				if (statusReadRef.current === read) setStatusLoading(false);
			}
		},
		[jobId, messagingEnabled, preview, sessionId],
	);
	useEffect(() => {
		void readStatus();
	}, [readStatus]);

	/*
	 * THE STEERS THIS COMPOSER QUEUED, by the request id each was sent under —
	 * Esc's recall target. Trimmed against the row's `queued_steers` count: when
	 * the runtime says fewer are queued than this list holds, the OLDEST were
	 * consumed (a queue drains in order), so the list keeps its newest entries.
	 */
	const [queuedIds, setQueuedIds] = useState<string[]>([]);
	const queuedSteers = row.queuedSteers;
	useEffect(() => {
		if (typeof queuedSteers !== "number") return;
		setQueuedIds((ids) =>
			ids.length > queuedSteers ? ids.slice(ids.length - queuedSteers) : ids,
		);
	}, [queuedSteers]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `jobId` is the trigger, not a value the body reads — a re-keyed composer addresses a new job with an empty queue.
	useEffect(() => {
		setQueuedIds([]);
	}, [jobId]);

	/*
	 * THE PICK A RESUME CARRIES (M3). `set_model` needs a live child; on a
	 * settled one the pick is held here, shown on the strip as pending, and sent
	 * as `child_input.model` ("provider/model_id", § 3.1 row 3). Effort has no
	 * resume field, so it is applied with one `set_model` on the new job once
	 * the ack names it. Cleared on the ack and whenever the composer is re-keyed
	 * to another job: a stash for job A must not ride a resume of job B.
	 */
	const [pendingModel, setPendingModel] = useState<Extract<
		ChildModelPick,
		{ kind: "model" }
	> | null>(null);
	const [pendingEffort, setPendingEffort] = useState<string | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `jobId` is the trigger — a stash belongs to the job it was picked on.
	useEffect(() => {
		setPendingModel(null);
		setPendingEffort(null);
	}, [jobId]);

	const onSendMessage = useCallback<MessageInputProps["onSendMessage"]>(
		async (
			content,
			attachments,
			onEchoPainted,
			_typed,
			_beforeAdmission,
			inputMode,
			_options,
			delivery,
		) => {
			const text = content.trim();
			if (!sessionId || preview || mode === "unsupported") return false;
			if (!text && attachments.length === 0) return false;
			setSendError(undefined);
			const { images, files, failures, overflow, fileOverflow } =
				await encodeAttachments(attachments, content);
			/*
			 * The encoder's three refusals, in the parent's own words and with the
			 * parent's own answer (`false`: the text stays in the box) — a message
			 * whose attachment could not be read or did not fit must not leave as a
			 * different message than the one the user assembled.
			 */
			const refusal =
				unreadableAttachmentRefusal(failures) ??
				imageOverflowRefusal(overflow) ??
				fileOverflowRefusal(fileOverflow);
			if (refusal) {
				setSendError({ message: refusal, retry: false });
				return false;
			}
			const resolution = resolveChildSend({
				mode,
				chordDelivery: delivery ?? null,
				busyDefault,
			});
			const requestId = crypto.randomUUID();
			/*
			 * The stashed model rides ONLY a resume: a live send has no `model`
			 * field (a live pick went through `set_model` directly), and sending it
			 * anywhere else would be the second authority § 8 warns against.
			 */
			const resumeModel =
				resolution.resume && pendingModel
					? `${pendingModel.provider}/${pendingModel.modelId}`
					: null;
			try {
				const ack = await desktopResult<DesktopChildInputAck>({
					op: "subagents.message",
					sessionId,
					childId: jobId,
					requestId,
					text,
					...(images.length > 0 ? { images } : {}),
					...(files.length > 0 ? { files } : {}),
					...(inputMode ? { inputMode } : {}),
					...(resolution.delivery ? { delivery: resolution.delivery } : {}),
					...(resolution.resume ? { resume: true } : {}),
					...(resumeModel ? { model: resumeModel } : {}),
				});
				/*
				 * NOT `onEchoPainted`: the shared composer's contract for that callback
				 * is "the host has painted the user's row", and this host paints no
				 * echo — the operator's row appears when the pulse watch refreshes the
				 * child's transcript (as the "You" receipt). Claiming otherwise would
				 * skip the composer's own post-send scroll for a row that is not there
				 * (agent review round 1, n2).
				 */
				void onEchoPainted;
				setSettledHint(false);
				if (ack?.outcome === "resumed" && ack.job_id && ack.job_id !== jobId) {
					const newId = ack.job_id;
					const effortToApply = pendingEffort;
					setPendingModel(null);
					setPendingEffort(null);
					setJobId(newId);
					onResumed(newId);
					if (effortToApply) {
						/*
						 * The effort half of the stash, on the job that now exists. The
						 * send itself has already landed, so this never fails the press;
						 * but it is not fire-and-forget either (agent review round 2, m5):
						 * the re-key's own status read races this call at ~20 ms each, so
						 * a success re-reads the NEW job's status once the effort is on it
						 * (the same "apply, then re-read" the live pick does), and a
						 * refusal is painted as a polite, non-retryable notice in the
						 * backend's own words — the register the live pick's refusal uses —
						 * instead of dropping the pick silently. The child runs on its
						 * launch effort either way, which is true and visible.
						 */
						void desktopResult({
							op: "subagents.set_model",
							sessionId,
							childId: newId,
							requestId: crypto.randomUUID(),
							effort: effortToApply,
						})
							.then(() => readStatus(newId))
							.catch((error: unknown) => {
								const failure = childSendFailure(error);
								const message =
									failure.message ??
									(error instanceof Error && error.message
										? error.message
										: "");
								if (!message) return;
								setSendError({
									message,
									...(failure.code ? { code: failure.code } : {}),
									retry: false,
									polite: true,
								});
							});
					}
				} else if (ack?.outcome === "queued" || resolution.delivery) {
					/*
					 * A `queued` ack and a `queue`/`both` delivery both leave a row the
					 * runtime has not consumed yet; `steer` (the busy default) is
					 * consumed at the next model call and is not recallable in practice,
					 * so it is not listed — Esc must not promise a recall the runtime
					 * answers "nothing queued" to.
					 */
					if (ack?.outcome === "queued" || resolution.delivery !== "steer")
						setQueuedIds((ids) => [...ids, requestId]);
				}
				return true;
			} catch (error) {
				const failure = childSendFailure(error);
				if (failure.resumable) setSettledHint(true);
				setSendError({
					...(failure.messageKey ? { messageKey: failure.messageKey } : {}),
					...(failure.message ? { message: failure.message } : {}),
					code: failure.code,
					retry: failure.retry,
				});
				return false;
			}
		},
		[
			busyDefault,
			jobId,
			mode,
			onResumed,
			pendingEffort,
			pendingModel,
			preview,
			readStatus,
			sessionId,
		],
	);

	/* STOP → PAUSE (§ 3.1): resumable, so the control promises what it does. */
	const pause = useCallback(async () => {
		if (!sessionId || preview || mode !== "live") return;
		setStopping(true);
		setInterruptNotice(null);
		try {
			await desktopResult({
				op: "subagents.pause",
				sessionId,
				childId: jobId,
				requestId: crypto.randomUUID(),
			});
		} catch (error) {
			const failure = childSendFailure(error);
			setInterruptNotice(
				failure.message ??
					(error instanceof DesktopControlError ? error.message : null),
			);
		} finally {
			setStopping(false);
		}
	}, [jobId, mode, preview, sessionId]);

	/* ESC → RECALL (§ 3.3): the newest steer this composer queued. */
	const recall = useCallback(async () => {
		if (!sessionId || preview) return;
		const commandId = queuedIds[queuedIds.length - 1];
		if (!commandId) return;
		// Dropped optimistically: a recall that fails is reported, and the id
		// is not re-added — the runtime consumed or refused it either way.
		setQueuedIds((ids) => ids.filter((id) => id !== commandId));
		try {
			await desktopResult({
				op: "subagents.recall",
				sessionId,
				childId: jobId,
				requestId: crypto.randomUUID(),
				commandId,
			});
		} catch (error) {
			const failure = childSendFailure(error);
			setSendError({
				...(failure.messageKey ? { messageKey: failure.messageKey } : {}),
				...(failure.message ? { message: failure.message } : {}),
				code: failure.code,
				retry: false,
			});
		}
	}, [jobId, preview, queuedIds, sessionId]);
	const onKeyDown = useCallback(
		(event: ReactKeyboardEvent<HTMLElement>) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			/*
			 * `preventDefault` ON EVERY PRESS, queued or not: it is what the
			 * window-level turn interrupt reads (`interruptEscapeApplies`), and the
			 * child's textarea matches the parent's `COMPOSER_TEXTAREA_SELECTOR`, so
			 * an unclaimed press from this box used to reach `useInterruptOnEscape`
			 * and STOP THE PARENT'S TURN while its child was live (agent review
			 * round 1, M2).
			 *
			 * With nothing to recall the press is NOT stopped: the pane's
			 * document-level ladder (`run-panel.tsx`) still answers a prevented press
			 * whose target is inside the pane, and leaves the reader — the TUI's
			 * `esc` leaves the mode — while the parent's interrupt stays untouched.
			 * With a steer to take back, `stopPropagation` keeps the ladder off the
			 * same key: one press, one effect.
			 */
			event.preventDefault();
			if (queuedIds.length === 0) return;
			event.stopPropagation();
			void recall();
		},
		[queuedIds.length, recall],
	);

	/* THE STRIP'S DISPATCHER: `/model` and `/effort` open THIS child's picker. */
	const [picker, setPicker] = useState<ChildComposerHost["picker"]>(null);
	const closePicker = useCallback(() => setPicker(null), []);
	const [picking, setPicking] = useState(false);
	const applyPick = useCallback(
		async (pick: ChildModelPick): Promise<string | null> => {
			if (!sessionId || preview) return null;
			if (mode === "resume") {
				/*
				 * No live child to switch: the runtime answers `set_model` with
				 * `child_not_live` and a sentence the UI could not act on ("send with
				 * resume to pick it back up"). The pick is stashed for the resume
				 * instead — § 3.1 row 3's "model on the resume" — and the strip paints
				 * it as pending until the ack. No request leaves here.
				 */
				if (pick.kind === "model") setPendingModel(pick);
				else setPendingEffort(pick.effort);
				return null;
			}
			setPicking(true);
			try {
				await desktopResult({
					op: "subagents.set_model",
					sessionId,
					childId: jobId,
					requestId: crypto.randomUUID(),
					...(pick.kind === "model"
						? { provider: pick.provider, modelId: pick.modelId }
						: { effort: pick.effort }),
				});
				await readStatus();
				return null;
			} catch (error) {
				const failure = childSendFailure(error);
				return (
					failure.message ??
					(error instanceof Error && error.message ? error.message : "")
				);
			} finally {
				setPicking(false);
			}
		},
		[jobId, mode, preview, readStatus, sessionId],
	);
	const onCommand = useCallback<
		NonNullable<NonNullable<MessageInputProps["sessionStatus"]>["onCommand"]>
	>(
		(invocation, anchor) => {
			if (invocation.name === "model" || invocation.name === "effort") {
				const args = invocation.args.trim();
				if (!args) {
					setPicker({ kind: invocation.name, anchor: anchor ?? null });
					return;
				}
				/*
				 * A typed argument applies directly — `/model provider/id`,
				 * `/effort high` — the same shape the parent's dispatcher accepts.
				 */
				if (invocation.name === "effort") {
					void applyPick({ kind: "effort", effort: args });
					return;
				}
				const slash = args.indexOf("/");
				if (slash > 0) {
					void applyPick({
						kind: "model",
						provider: args.slice(0, slash),
						modelId: args.slice(slash + 1),
					});
				}
			}
			/*
			 * `/context` and anything else the strip could dispatch has no child
			 * route (§ 3.3 names five ops) and is ignored rather than sent to the
			 * parent — the one thing this composer must never do.
			 */
		},
		[applyPick],
	);

	const frontend = useMemo(
		() => (sessionId ? childStatusFrontend({ sessionId, status, row }) : null),
		[row, sessionId, status],
	);
	/*
	 * The stashed pick as the strip's `pendingModel` (the parent's own
	 * "chosen, not yet confirmed" treatment), so the chip names what the NEXT
	 * send will ask for rather than the model the settled child last ran on.
	 */
	const stripPendingModel = useMemo<CanonicalModel | null>(
		() =>
			pendingModel
				? {
						provider: pendingModel.provider,
						model_id: pendingModel.modelId,
						display_name: null,
						reasoning_effort: pendingEffort,
						reasoning_efforts: null,
					}
				: null,
		[pendingEffort, pendingModel],
	);
	const effortEntities = useMemo<readonly unknown[]>(
		() =>
			(status?.effort_choices ?? []).map((rung) => ({
				name: rung,
				description: "",
			})),
		[status?.effort_choices],
	);

	const streaming = row.streaming === true;
	const input = useMemo<ChildComposerHost["input"]>(
		() => ({
			onSendMessage,
			isLoading: streaming,
			conversationId: sessionId ? childDraftKey(sessionId, jobId) : undefined,
			canonicalStop: {
				active: mode === "live",
				stopping,
				onStop: () => void pause(),
			},
			sendError,
			busyDefaultMode: busyDefault,
			speechRegistrationId: childSpeechRegistrationId(jobId),
			sessionStatus: frontend
				? {
						frontend,
						onCommand,
						effortEntities,
						pendingModel: stripPendingModel,
						pendingEffort,
						// The roster has a reading, not a child-scoped `/context` route.
						contextReadOnly: true,
						withholdContext: frontend.context_tokens == null,
						jobDuration,
						// This roster has a reported subtree amount, not a channel ledger.
						costChannels: false,
					}
				: undefined,
			paneHasSession: Boolean(sessionId) && mode !== "unsupported",
			unavailable: mode === "unsupported" || !sessionId,
			interruptNotice,
			/*
			 * The slot-B hints in the CHILD'S terms (design round 1, D1): the shared
			 * composer's own say "Stop this session's current work (Esc)" and "… ·
			 * Esc stops the turn", and neither holds here — Stop PAUSES the child
			 * (resumable), Esc never does (it recalls a queued steer or is spent),
			 * and the Send hint names what Enter does under the busy default.
			 */
			controlHints: {
				stop: t("ui.chat.run_details.composer.stop_hint"),
				steer: t(childSteerHintKey(busyDefault)),
				stopKeyshortcuts: null,
			},
		}),
		[
			busyDefault,
			effortEntities,
			frontend,
			interruptNotice,
			jobDuration,
			jobId,
			mode,
			onCommand,
			onSendMessage,
			pause,
			pendingEffort,
			sendError,
			sessionId,
			stopping,
			streaming,
			stripPendingModel,
		],
	);

	return {
		mode,
		jobId,
		input,
		status,
		statusLoading,
		picker,
		closePicker,
		applyPick,
		picking,
		pendingPick: { model: pendingModel, effort: pendingEffort },
		onKeyDown,
	};
}
