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
import {
	type KeyboardEvent as ReactKeyboardEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type {
	DesktopChildInputAck,
	DesktopChildStatus,
} from "../../../../../../shared/desktop-session-contract";
import type { DeliveryMode } from "../../composer-send-key";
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
	resolveChildSend,
} from "./child-composer-model";
import type { SubagentRow } from "./run-detail-model";

export type UseChildComposerInput = {
	/** The PARENT session the child belongs to; `null` means nothing can be sent. */
	sessionId: string | null;
	/** The roster row for the child this composer addresses (`row.id` is its job id). */
	row: SubagentRow;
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
	>;
	/** The last `subagents.status` answer, or `null` before/without one. */
	status: DesktopChildStatus | null;
	/** Whether the status read is in flight (the picker's busy line). */
	statusLoading: boolean;
	/** Which picker the strip asked for, and the chip it was asked from. */
	picker: { kind: "model" | "effort"; anchor: HTMLElement | null } | null;
	closePicker: () => void;
	/** Apply one pick through `subagents.set_model`; resolves to the refusal sentence or `null`. */
	applyPick: (pick: ChildModelPick) => Promise<string | null>;
	/** Whether a pick is being applied. */
	picking: boolean;
	/**
	 * The composer wrapper's keydown handler: `Escape` recalls the newest steer
	 * THIS composer queued and the runtime has not yet consumed, and claims the
	 * press (so the pane's own Escape ladder leaves the reader alone). With
	 * nothing to recall the press is left to the ladder.
	 */
	onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
	/** How many steers this composer sent that are still queued (Esc's target). */
	recallable: number;
};

/** The status read's own id, so a late answer for a previous child is dropped. */
type StatusRead = { sessionId: string; jobId: string };

export function useChildComposer({
	sessionId,
	row,
	messagingEnabled,
	busyDefault,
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
	const readStatus = useCallback(async () => {
		if (!sessionId || !messagingEnabled || preview) return;
		const read: StatusRead = { sessionId, jobId };
		statusReadRef.current = read;
		setStatusLoading(true);
		try {
			const answer = await desktopResult<DesktopChildStatus>({
				op: "subagents.status",
				sessionId,
				childId: jobId,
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
	}, [jobId, messagingEnabled, preview, sessionId]);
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
				});
				onEchoPainted?.();
				setSettledHint(false);
				if (ack?.outcome === "resumed" && ack.job_id && ack.job_id !== jobId) {
					setJobId(ack.job_id);
					onResumed(ack.job_id);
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
		[busyDefault, jobId, mode, onResumed, preview, sessionId],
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
			if (queuedIds.length === 0) return;
			/*
			 * Claimed on BOTH axes: `preventDefault` is what the window-level turn
			 * interrupt reads (`interruptEscapeApplies`), and `stopPropagation` is
			 * what keeps the press from the pane's document-level ladder, which
			 * would otherwise leave the reader on the same key.
			 */
			event.preventDefault();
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
		[jobId, preview, readStatus, sessionId],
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
					}
				: undefined,
			paneHasSession: Boolean(sessionId) && mode !== "unsupported",
			unavailable: mode === "unsupported" || !sessionId,
			interruptNotice,
		}),
		[
			busyDefault,
			effortEntities,
			frontend,
			interruptNotice,
			jobId,
			mode,
			onCommand,
			onSendMessage,
			pause,
			sendError,
			sessionId,
			stopping,
			streaming,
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
		onKeyDown,
		recallable: queuedIds.length,
	};
}
