/**
 * Unified turn pipeline replacing the 3 duplicated turn paths in `computer-host.ts`
 * (`direct_submit`, Stage A `voice_utterance`, Stage B `handleLiveTranscriptAdmitted`).
 *
 * Guarantees:
 * - Immediate ack: Stage B collapses listening + working + user_text into ONE single
 *   non-blocking `POST /voice/cue` (`cue: "working"`, `user_text`) fired in parallel
 *   with activating the turn observer on the persistent SSE stream.
 * - 180ms `"Thinking…"` / `"Updating…"` step-only `/hud/display` fallback (`state: "streaming"`,
 *   `announce: false`), cancelled immediately when the first streaming delta arrives.
 * - Streaming `/hud/display` (`state: "streaming"`, `announce: false`, stable `messageId`)
 *   followed by final `/hud/display` (`announce: true`, same `messageId`).
 * - True `<300ms` steering: typed `direct_submit` sends `mode: stream.isStreaming ? "steer" : "prompt"`
 *   with single 409 state-flip retry; active `ComputerUseWorker` receives non-blocking backup
 *   `POST /v1/desktop/computer/workers/{id}/steer`; `turnSeq` advances synchronously so late
 *   deltas from superseded turns are immediately dropped.
 * - D4 safe error copy: NEVER forwards raw HTTP `detail.message` or internal error codes to
 *   `/direct/ack` or Response Card HUD copy (logs full diagnostics via `log.warn`).
 */

import { randomUUID } from "node:crypto";
import type {
	ComputerDirectEvent,
	ComputerVoiceCaptureId,
	ComputerVoiceUtteranceRequest,
	ComputerVoiceUtteranceResponse,
} from "../../shared/computer-use";
import type { VoiceLockLiveTranscriptAdmittedEvent } from "../voice-lock-live-bridge";
import {
	type BackendRelay,
	type BoundSessionInfo,
	type ComputerSessionLeaseManager,
	ComputerSessionRelayError,
	safeDirectAckError,
} from "./session-lease";
import {
	type ComputerSessionStreamManager,
	extractSynchronousAssistantReply,
} from "./session-stream";

const TRAILING_SLASH_RE = /\/$/;
export const THINKING_FALLBACK_DELAY_MS = 180;

export interface TurnVoiceOwner {
	id: ComputerVoiceCaptureId;
	controller: AbortController;
}

export interface ActiveDirectTask {
	bindingId: string;
	requestId: string;
	sessionId: string | null;
	controller: AbortController;
	/** A live turn keeps its original wire identity even if the mic is restarted. */
	voiceOwner?: TurnVoiceOwner;
	/** True once `/messages` or `/v1/desktop/voice/utterance` POST has been dispatched. */
	submitted: boolean;
}

export interface HudDisplayOptions {
	announce?: boolean;
	step?: string;
	persist?: boolean;
}

export interface TurnDispatcherDeps {
	leaseManager: ComputerSessionLeaseManager;
	streamManager: ComputerSessionStreamManager;
	getFetch: () => typeof fetch;
	getBackendRelay: () => { url: string; token: string | null } | null;
	getVoiceOwner: () => TurnVoiceOwner | null;
	displayHud: (
		bindingId: string,
		messageId: string,
		text: string,
		requestId?: string,
		state?: string,
		owner?: TurnVoiceOwner | null,
		options?: HudDisplayOptions,
	) => Promise<{ displayed: boolean }>;
	postVoiceCue: (
		bindingId: string,
		cue: string,
		extra?: {
			code?: string;
			text?: string;
			userText?: string;
			requestId?: string;
			task?: ActiveDirectTask;
		},
	) => Promise<"applied" | "stale" | "unsupported">;
	ackDirectEvent: (
		requestId: string,
		accepted: boolean,
		error?: string | null,
		partialTranscript?: string | null,
	) => Promise<void>;
	relayVoiceUtterance: (
		req: ComputerVoiceUtteranceRequest,
		signal?: AbortSignal,
		pinnedRelay?: BackendRelay,
	) => Promise<ComputerVoiceUtteranceResponse>;
	handleVoiceLockRefusal: (
		bindingId: string,
		requestId: string,
		ackId: string,
		relayRes: ComputerVoiceUtteranceResponse,
		task: ActiveDirectTask,
	) => Promise<boolean>;
	recordVoiceUtteranceMetrics: (
		event: ComputerDirectEvent,
		receivedAtMs: number,
	) => void;
	onTaskLaunched: () => void;
	onMarkLiveCueConsumed: () => void;
	thinkingFallbackDelayMs?: number;
	log: {
		info: (msg: string) => void;
		warn: (msg: string) => void;
		error: (msg: string, err?: unknown) => void;
	};
}

export class ComputerTurnDispatcher {
	private readonly deps: TurnDispatcherDeps;
	private readonly thinkingFallbackDelayMs: number;

	/** Tracked concurrent tasks keyed by bindingId (publicly inspectable via manager). */
	readonly activeDirectTasks = new Map<string, ActiveDirectTask>();
	private readonly bargeInPendingBindings = new Set<string>();
	private readonly turnTimers = new Map<
		string,
		ReturnType<typeof setTimeout>
	>();

	constructor(deps: TurnDispatcherDeps) {
		this.deps = deps;
		this.thinkingFallbackDelayMs =
			deps.thinkingFallbackDelayMs ?? THINKING_FALLBACK_DELAY_MS;
	}

	isDirectTaskActive(bindingId: string, task: ActiveDirectTask): boolean {
		return (
			!task.controller.signal.aborted &&
			this.activeDirectTasks.get(bindingId) === task
		);
	}

	/** Fence HUD updates for a binding when barge-in speech starts (keeps session/worker running). */
	markBargeInPending(bindingId: string): void {
		this.bargeInPendingBindings.add(bindingId);
		this.clearThinkingTimer(bindingId);
		this.deps.streamManager.fenceForBargeIn();
	}

	/** Abort and remove any active task for `bindingId` synchronously. */
	abortBindingTask(bindingId: string): ActiveDirectTask | undefined {
		this.clearThinkingTimer(bindingId);
		const existing = this.activeDirectTasks.get(bindingId);
		if (existing) {
			existing.controller.abort();
			this.activeDirectTasks.delete(bindingId);
		}
		return existing;
	}

	/** Abort all tasks belonging to a revoked session ID. */
	abortTasksForSession(sessionId: string): void {
		for (const [bindingId, task] of this.activeDirectTasks) {
			if (task.sessionId === sessionId) {
				this.clearThinkingTimer(bindingId);
				task.controller.abort();
			}
		}
	}

	/** Abort all active tasks on poller stop / shutdown. */
	abortAll(): void {
		for (const timer of this.turnTimers.values()) {
			clearTimeout(timer);
		}
		this.turnTimers.clear();
		this.bargeInPendingBindings.clear();
		for (const task of this.activeDirectTasks.values()) {
			task.controller.abort();
		}
		this.activeDirectTasks.clear();
	}

	private clearThinkingTimer(bindingId: string): void {
		const timer = this.turnTimers.get(bindingId);
		if (timer) {
			clearTimeout(timer);
			this.turnTimers.delete(bindingId);
		}
	}

	private armThinkingTimer(params: {
		bindingId: string;
		task: ActiveDirectTask;
		messageId: string;
		requestId: string;
		isSteer: boolean;
		owner: TurnVoiceOwner | null;
	}): void {
		this.clearThinkingTimer(params.bindingId);
		if (this.thinkingFallbackDelayMs <= 0) return;
		const timer = setTimeout(() => {
			if (this.turnTimers.get(params.bindingId) === timer) {
				this.turnTimers.delete(params.bindingId);
			}
			if (
				!this.isDirectTaskActive(params.bindingId, params.task) ||
				this.bargeInPendingBindings.has(params.bindingId)
			) {
				return;
			}
			void this.deps
				.displayHud(
					params.bindingId,
					params.messageId,
					"",
					params.requestId,
					"streaming",
					params.owner,
					{
						announce: false,
						step: params.isSteer ? "Updating\u2026" : "Thinking\u2026",
					},
				)
				.catch(() => {});
		}, this.thinkingFallbackDelayMs);
		timer.unref?.();
		this.turnTimers.set(params.bindingId, timer);
	}

	private launchDirectTask(
		bindingId: string,
		requestId: string,
		run: (task: ActiveDirectTask) => Promise<void>,
	): void {
		this.clearThinkingTimer(bindingId);
		this.bargeInPendingBindings.delete(bindingId);
		const previous = this.activeDirectTasks.get(bindingId);
		if (previous) {
			previous.controller.abort();
		}
		const task: ActiveDirectTask = {
			bindingId,
			requestId,
			sessionId: this.deps.leaseManager.getBindingSessionId(bindingId),
			controller: new AbortController(),
			submitted: false,
		};
		this.activeDirectTasks.set(bindingId, task);
		this.deps.onTaskLaunched();
		void (async () => {
			try {
				await run(task);
			} catch (error) {
				if (!task.controller.signal.aborted) {
					this.deps.log.warn(
						`[computer] direct task (${bindingId}/${requestId}) failed: ${String(error)}`,
					);
				}
			} finally {
				if (this.activeDirectTasks.get(bindingId) === task) {
					this.clearThinkingTimer(bindingId);
					this.activeDirectTasks.delete(bindingId);
				}
			}
		})();
	}

	/**
	 * Fire non-blocking backup worker steer when a `ComputerUseWorker` is active.
	 * Core's `mode="steer"` forwards in-process once Wave D is live; this backup
	 * guarantees `<300ms` mid-flight steering without blocking the turn pipeline.
	 */
	private fireBackupWorkerSteer(
		relay: BackendRelay,
		workerId: string | null,
		instruction: string,
	): void {
		if (!workerId) return;
		const trimmed = instruction.trim();
		if (!trimmed) return;
		const baseUrl = relay.url.replace(TRAILING_SLASH_RE, "");
		const fetchImpl = this.deps.getFetch();
		void fetchImpl(
			`${baseUrl}/v1/desktop/computer/workers/${encodeURIComponent(workerId)}/steer`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${relay.token}`,
				},
				body: JSON.stringify({
					command: "instruct",
					instruction: trimmed,
				}),
				signal: AbortSignal.timeout(3_000),
			},
		)
			.then(async (res) => {
				await res.arrayBuffer().catch(() => {});
			})
			.catch(() => {
				// Best-effort backup steer; Core handles in-process forwarding too.
			});
	}

	/**
	 * Shared streaming observation & HUD display tail used by all 3 entry points.
	 * Returns `true` iff a final answer was displayed on `/hud/display`.
	 */
	private async observeAndDisplayTurn(params: {
		bindingId: string;
		requestId: string;
		sessionId: string;
		bound: BoundSessionInfo;
		task: ActiveDirectTask;
		userPrompt?: string;
		syncReply: string;
		isSteer: boolean;
		owner: TurnVoiceOwner | null;
		beforeFinalDisplay?: () => Promise<boolean>;
	}): Promise<boolean> {
		const {
			bindingId,
			requestId,
			sessionId,
			bound,
			task,
			userPrompt,
			syncReply,
			isSteer,
			owner,
			beforeFinalDisplay,
		} = params;
		const messageId = randomUUID();

		if (syncReply) {
			if (beforeFinalDisplay) {
				const ok = await beforeFinalDisplay();
				if (!ok) return false;
			}
			if (
				!this.isDirectTaskActive(bindingId, task) ||
				this.deps.leaseManager.getBindingSessionId(bindingId) !== sessionId
			) {
				return false;
			}
			return await this.deps
				.displayHud(
					bindingId,
					messageId,
					syncReply,
					requestId,
					undefined,
					owner,
					{
						announce: true,
					},
				)
				.then(
					(result) => result.displayed !== false,
					() => false,
				);
		}

		// Arm 180ms `"Thinking…"` / `"Updating…"` fallback timer; cancelled immediately on first delta.
		this.armThinkingTimer({
			bindingId,
			task,
			messageId,
			requestId,
			isSteer,
			owner,
		});

		try {
			const assistantReply = await this.deps.streamManager.observeTurn({
				lease: bound.lease,
				relay: bound.relay,
				requestId,
				baselineAssistantIds: bound.baselineAssistantIds,
				signal: task.controller.signal,
				userPrompt,
				onStreamingDelta: (deltaText) => {
					this.clearThinkingTimer(bindingId);
					if (
						!this.isDirectTaskActive(bindingId, task) ||
						this.bargeInPendingBindings.has(bindingId) ||
						this.deps.leaseManager.getBindingSessionId(bindingId) !== sessionId
					) {
						return;
					}
					void this.deps
						.displayHud(
							bindingId,
							messageId,
							deltaText,
							requestId,
							"streaming",
							owner,
							{ announce: false },
						)
						.catch(() => {});
				},
			});

			this.clearThinkingTimer(bindingId);
			if (
				!assistantReply ||
				!this.isDirectTaskActive(bindingId, task) ||
				this.deps.leaseManager.getBindingSessionId(bindingId) !== sessionId
			) {
				return false;
			}
			if (beforeFinalDisplay) {
				const ok = await beforeFinalDisplay();
				if (!ok) return false;
			}
			if (
				!this.isDirectTaskActive(bindingId, task) ||
				this.deps.leaseManager.getBindingSessionId(bindingId) !== sessionId
			) {
				return false;
			}
			return await this.deps
				.displayHud(
					bindingId,
					messageId,
					assistantReply,
					requestId,
					undefined,
					owner,
					{ announce: true },
				)
				.then(
					(result) => result.displayed !== false,
					() => false,
				);
		} finally {
			this.clearThinkingTimer(bindingId);
		}
	}

	/** Path 1: Typed `direct_submit` from Pill (supports `<300ms` steering with 409 state-flip retry). */
	dispatchDirectSubmit(
		bindingId: string,
		requestId: string,
		ackId: string,
		rawText: string,
	): void {
		const promptText = rawText.trim();
		if (!promptText) {
			void this.deps.ackDirectEvent(ackId, false, "empty_prompt", null);
			return;
		}
		const initialRelay = this.deps.getBackendRelay();
		if (!initialRelay?.url || !initialRelay.token) {
			void this.deps.ackDirectEvent(ackId, false, null, null);
			return;
		}

		// Synchronously advance turnSeq so any late deltas from a superseded turn drop immediately.
		this.deps.streamManager.advanceTurnSequence();

		this.launchDirectTask(bindingId, requestId, async (task) => {
			let bound: BoundSessionInfo | null;
			try {
				bound = await this.deps.leaseManager.bindSessionOnce(
					bindingId,
					task.controller.signal,
					true,
				);
			} catch (error) {
				if (!this.isDirectTaskActive(bindingId, task)) return;
				this.deps.log.warn(
					`[computer] direct_submit bind failed (${error instanceof ComputerSessionRelayError ? `${error.code}/${error.status ?? "none"}: ${error.message}` : String(error)})`,
				);
				await this.deps.ackDirectEvent(
					ackId,
					false,
					safeDirectAckError(error),
					null,
				);
				return;
			}
			if (!this.isDirectTaskActive(bindingId, task)) return;
			if (!bound) {
				await this.deps.ackDirectEvent(ackId, false, "no_active_session", null);
				return;
			}
			const { sessionId, lease, relay, requestSeq } = bound;
			task.sessionId = sessionId;

			// SEC-2: Re-verify lease freshness immediately before `/messages`.
			if (
				!this.isDirectTaskActive(bindingId, task) ||
				!this.deps.leaseManager.isLeaseStillCurrent(
					lease,
					bindingId,
					requestSeq,
				)
			) {
				return;
			}

			const activeWorkerId = this.deps.streamManager.activeWorkerId;
			const wasStreaming =
				this.deps.streamManager.isStreaming || activeWorkerId !== null;
			const initialMode: "prompt" | "steer" = wasStreaming ? "steer" : "prompt";

			try {
				const baseUrl = relay.url.replace(TRAILING_SLASH_RE, "");
				const endpoint = `${baseUrl}/v1/desktop/sessions/${encodeURIComponent(sessionId)}/messages`;
				const fetchImpl = this.deps.getFetch();
				task.submitted = true;

				// Parallel backup steer for an active ComputerUseWorker while Core processes /messages.
				if (activeWorkerId) {
					this.fireBackupWorkerSteer(relay, activeWorkerId, promptText);
				}

				const postMessage = async (
					mode: "prompt" | "steer",
					reqId: string,
				): Promise<{ res: Response; body: Record<string, unknown> }> => {
					const res = await fetchImpl(endpoint, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: `Bearer ${relay.token}`,
						},
						body: JSON.stringify({
							request_id: reqId,
							text: promptText,
							images: [],
							mode,
						}),
						signal: task.controller.signal,
					});
					const parsed = (await res.json().catch(() => ({}))) as Record<
						string,
						unknown
					>;
					return { res, body: parsed };
				};

				let effectiveMode = initialMode;
				let { res, body } = await postMessage(effectiveMode, requestId);
				if (!this.isDirectTaskActive(bindingId, task)) return;

				// Single automatic 409 state-flip retry (`prompt <-> steer`) when turn state
				// flipped between client check and Core admission (never retries approval_pending).
				if (res.status === 409 && shouldFlipModeOn409(body)) {
					effectiveMode = effectiveMode === "steer" ? "prompt" : "steer";
					({ res, body } = await postMessage(effectiveMode, randomUUID()));
					if (!this.isDirectTaskActive(bindingId, task)) return;
				}

				if (res.status === 404 || res.status === 410) {
					await this.deps.leaseManager.revokeMatchingLease(
						lease.rootKey,
						lease.revision,
						lease.sessionId,
					);
					await this.deps.ackDirectEvent(
						ackId,
						false,
						"no_active_session",
						null,
					);
					return;
				}

				if (!res.ok) {
					const detailCode = extractBodyErrorCode(body);
					this.deps.log.warn(
						`[computer] direct_submit /messages rejected status=${res.status} code=${detailCode || "unknown"}`,
					);
					// D4: NEVER forward raw HTTP detail.message onto /direct/ack or Response Card!
					await this.deps.ackDirectEvent(
						ackId,
						false,
						safeDirectAckError(detailCode),
						null,
					);
					return;
				}

				// Admit confirmed -> clear pill draft via `/direct/ack`.
				await this.deps.ackDirectEvent(ackId, true, null, null);
				if (!this.isDirectTaskActive(bindingId, task)) return;

				const syncReply = extractSynchronousAssistantReply(
					body.result ?? body,
					promptText,
				);
				await this.observeAndDisplayTurn({
					bindingId,
					requestId,
					sessionId,
					bound,
					task,
					userPrompt: promptText,
					syncReply,
					isSteer: effectiveMode === "steer",
					owner: null,
				});
			} catch (error) {
				if (task.controller.signal.aborted) return;
				this.deps.log.warn(
					`[computer] direct_submit transport error: ${error instanceof Error ? error.message : String(error)}`,
				);
				await this.deps.ackDirectEvent(ackId, false, null, null);
			}
		});
	}

	/** Path 2: Stage A local VAD `voice_utterance` from companion. */
	dispatchVoiceUtterance(
		bindingId: string,
		requestId: string,
		ackId: string,
		event: ComputerDirectEvent,
		receivedAtMs: number,
	): void {
		const initialRelay = this.deps.getBackendRelay();
		if (!initialRelay?.url || !initialRelay.token) {
			void this.deps.ackDirectEvent(ackId, false, null, event.text ?? null);
			return;
		}

		this.deps.streamManager.advanceTurnSequence();

		this.launchDirectTask(bindingId, requestId, async (task) => {
			let bound: BoundSessionInfo | null;
			try {
				bound = await this.deps.leaseManager.bindSessionOnce(
					bindingId,
					task.controller.signal,
					true,
				);
			} catch (error) {
				if (!this.isDirectTaskActive(bindingId, task)) return;
				this.deps.log.warn(
					`[computer] voice_utterance bind failed (${error instanceof ComputerSessionRelayError ? `${error.code}/${error.status ?? "none"}: ${error.message}` : String(error)})`,
				);
				await this.deps.ackDirectEvent(
					ackId,
					false,
					safeDirectAckError(error),
					event.text ?? null,
				);
				return;
			}
			if (!this.isDirectTaskActive(bindingId, task)) return;
			if (!bound) {
				await this.deps.ackDirectEvent(
					ackId,
					false,
					"no_active_session",
					event.text ?? null,
				);
				return;
			}
			const { sessionId, lease, relay, requestSeq } = bound;
			task.sessionId = sessionId;

			// SEC-2: Re-verify lease freshness immediately before `/utterance`.
			if (
				!this.isDirectTaskActive(bindingId, task) ||
				!this.deps.leaseManager.isLeaseStillCurrent(
					lease,
					bindingId,
					requestSeq,
				)
			) {
				return;
			}

			if (
				String(event.text ?? "").trim() ||
				String(event.audio_b64 ?? "").trim()
			) {
				task.submitted = true;
			}
			this.deps.recordVoiceUtteranceMetrics(event, receivedAtMs);

			const activeWorkerId = this.deps.streamManager.activeWorkerId;
			const isSteer =
				this.deps.streamManager.isStreaming || activeWorkerId !== null;
			if (activeWorkerId && event.text?.trim()) {
				this.fireBackupWorkerSteer(relay, activeWorkerId, event.text);
			}

			// SEC-1: Pass the pinned operation relay into `relayVoiceUtterance`.
			const relayRes = await this.deps.relayVoiceUtterance(
				{
					sessionId,
					requestId,
					text: event.text ?? "",
					audioBase64: event.audio_b64 ?? undefined,
					sampleRate: event.sample_rate ?? undefined,
				},
				task.controller.signal,
				relay,
			);
			if (!this.isDirectTaskActive(bindingId, task)) return;

			if (relayRes.status === 404 || relayRes.status === 410) {
				await this.deps.leaseManager.revokeMatchingLease(
					lease.rootKey,
					lease.revision,
					lease.sessionId,
				);
			}

			if (
				await this.deps.handleVoiceLockRefusal(
					bindingId,
					requestId,
					ackId,
					relayRes,
					task,
				)
			) {
				return;
			}

			if (!relayRes.ok) {
				this.deps.log.warn(
					`[computer] voice_utterance rejected status=${relayRes.status} code=${relayRes.errorCode ?? "unknown"}`,
				);
				// D4: Never forward raw server error copy onto /direct/ack or Response Card!
				await this.deps.ackDirectEvent(
					ackId,
					false,
					safeDirectAckError(relayRes.errorCode ?? null),
					relayRes.text ?? null,
				);
				return;
			}

			// If STT produced text while a worker is active, steer it too!
			if (activeWorkerId && !event.text?.trim() && relayRes.text?.trim()) {
				this.fireBackupWorkerSteer(relay, activeWorkerId, relayRes.text);
			}

			// U2: Pass dictated transcript ONLY as `partial_transcript` in `/direct/ack`.
			await this.deps.ackDirectEvent(ackId, true, null, relayRes.text ?? null);
			if (!this.isDirectTaskActive(bindingId, task)) return;

			const syncReply = extractSynchronousAssistantReply(
				relayRes.admission,
				relayRes.text,
			);
			await this.observeAndDisplayTurn({
				bindingId,
				requestId,
				sessionId,
				bound,
				task,
				userPrompt: relayRes.text,
				syncReply,
				isSteer,
				owner: null,
			});
		});
	}

	/**
	 * Path 3: Stage B Voice Lock live `transcript.admitted` turn.
	 *
	 * Collapses `listening` + `working` + `user_text` into ONE single non-blocking
	 * `POST /voice/cue` (`cue: "working"`, `user_text: text`) fired in parallel with
	 * activating the turn observer on the persistent SSE stream!
	 */
	dispatchLiveTranscriptAdmitted(
		bindingId: string,
		bound: BoundSessionInfo,
		event: VoiceLockLiveTranscriptAdmittedEvent,
	): void {
		const owner = this.deps.getVoiceOwner();
		if (!owner) return;
		const requestId = randomUUID();
		const trimmedUserText = event.text.trim();
		const activeWorkerId = this.deps.streamManager.activeWorkerId;
		const isSteer =
			this.deps.streamManager.isStreaming || activeWorkerId !== null;

		// Synchronously advance turnSeq so late deltas from a superseded turn drop immediately.
		this.deps.streamManager.advanceTurnSequence();
		// Collapse listening+working into ONE cue: mark live cue consumed without emitting a separate `"listening"` POST!
		this.deps.onMarkLiveCueConsumed();

		// Backup worker steer in parallel if a ComputerUseWorker is currently active.
		if (activeWorkerId && trimmedUserText) {
			this.fireBackupWorkerSteer(bound.relay, activeWorkerId, trimmedUserText);
		}

		this.launchDirectTask(bindingId, requestId, async (task) => {
			task.voiceOwner = owner;
			task.sessionId = bound.sessionId;
			task.submitted = true;

			// Fire ONE single non-blocking `/voice/cue` (`working` + `user_text`) in
			// parallel with activating the SSE turn observer!
			const workingCuePromise = this.deps.postVoiceCue(bindingId, "working", {
				requestId,
				...(trimmedUserText ? { userText: trimmedUserText } : {}),
				task,
			});

			let answered = false;
			let workingResult: "applied" | "stale" | "unsupported" = "applied";
			try {
				const syncReply = extractSynchronousAssistantReply(
					event.admission,
					event.text,
				);
				answered = await this.observeAndDisplayTurn({
					bindingId,
					requestId,
					sessionId: bound.sessionId,
					bound,
					task,
					userPrompt: event.text,
					syncReply,
					isSteer,
					owner,
					// Guarantee `"working"` cue lands before final `"answer"` even for 0ms sync replies!
					beforeFinalDisplay: async () => {
						workingResult = await workingCuePromise;
						return workingResult !== "stale";
					},
				});
				workingResult = await workingCuePromise;
			} finally {
				workingResult = await workingCuePromise.catch(() => "unsupported");
				const current = this.activeDirectTasks.get(bindingId);
				if (
					!answered &&
					workingResult !== "stale" &&
					this.deps.leaseManager.getBindingSessionId(bindingId) ===
						bound.sessionId &&
					(current === undefined || current === task)
				) {
					await this.deps.postVoiceCue(bindingId, "settled", {
						requestId,
						task,
					});
				}
			}
		});
	}
}

function extractBodyErrorCode(body: Record<string, unknown>): string {
	const detail = body.detail;
	if (typeof detail === "string") return detail.trim();
	if (detail && typeof detail === "object" && !Array.isArray(detail)) {
		const code = (detail as Record<string, unknown>).code;
		if (typeof code === "string") return code.trim();
	}
	return "";
}

function shouldFlipModeOn409(body: Record<string, unknown>): boolean {
	const code = extractBodyErrorCode(body).toLowerCase();
	if (
		code === "approval_pending" ||
		code === "computer_session_receipt_unsafe" ||
		code === "duplicate_different_input" ||
		code === "receipt_conflict"
	) {
		return false;
	}
	const detail = body.detail;
	const msg =
		typeof detail === "string"
			? detail.toLowerCase()
			: detail &&
					typeof detail === "object" &&
					typeof (detail as Record<string, unknown>).message === "string"
				? String((detail as Record<string, unknown>).message).toLowerCase()
				: "";
	if (msg.includes("already used with different input")) {
		return false;
	}
	return true;
}
