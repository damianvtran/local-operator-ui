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
import type {
	VoiceLockLiveInterruptedUtterance,
	VoiceLockLiveTranscriptAdmittedEvent,
} from "../voice-lock-live-bridge";
import {
	type BackendRelay,
	type BoundSessionInfo,
	type ComputerSessionLeaseManager,
	ComputerSessionRelayError,
	safeDirectAckError,
} from "./session-lease";
import {
	type ComputerHudDisplayEvent,
	type ComputerSessionStreamManager,
	type ObserveTurnSettlement,
	extractSynchronousAssistantReply,
} from "./session-stream";

const TRAILING_SLASH_RE = /\/$/;
export const THINKING_FALLBACK_DELAY_MS = 180;
/**
 * Diagnostic code for the retry note shown when the assistant reply timeout ends a
 * voice turn with nothing to display. The companion renders `voice_lock.refused.generic`
 * for every code except `approval_pending`, so this adds no localized copy.
 */
const VOICE_REPLY_TIMEOUT_NOTE_CODE = "reply_timeout";
/**
 * Diagnostic code for the retry note shown when an utterance the live bridge
 * was carrying could not be replayed to the Stage A utterance door. Same note
 * as the other "not sent, try again" outcomes: the companion renders
 * `voice_lock.refused.generic` for every code except `approval_pending`.
 */
const VOICE_LIVE_REPLAY_FAILED_NOTE_CODE = "live_replay_failed";
/**
 * Voice Lock verdicts that return quietly to listening with no operator-facing
 * note: ambient sound, an empty transcript, a filtered bystander and a clip too
 * short to judge. Stage A takes ack them silently and keep continuous listening
 * armed; the companion shows no card for them. Shared with `computer-host.ts`
 * so a replayed utterance the utterance door refuses the same way stays quiet.
 */
export const QUIET_VOICE_REFUSALS: ReadonlySet<string> = new Set([
	"computer_ambient",
	"empty_transcript",
	"voice_lock_filtered",
	"voice_lock_insufficient_audio",
]);

/**
 * The outcome code a refused replay surfaces with: the same refusal path a
 * native Stage A take gets. A pending approval keeps its own copy and paused
 * card, a quiet verdict (a bystander clip the live check was still verifying)
 * stays silent, and every other refusal shows the existing retry note.
 */
export function replayRefusalNoteCode(errorCode: string | undefined): string {
	if (errorCode === "approval_pending") return errorCode;
	if (errorCode && QUIET_VOICE_REFUSALS.has(errorCode)) return errorCode;
	return VOICE_LIVE_REPLAY_FAILED_NOTE_CODE;
}

export interface HudStepLabels {
	thinking: string;
	working: string;
	updating: string;
}

/** Result of one observed turn: did anything reach the HUD, and did the run end. */
export interface ObserveTurnOutcome {
	answered: boolean;
	terminalRun: boolean;
	/** The reply timeout ended the observation with nothing shown. */
	timedOut: boolean;
	/**
	 * A terminal answer reached the `/hud/display` pipeline this turn (queued,
	 * posted, or landed). A stop that arrives after the answer was shown must still
	 * settle the Pill: the terminal write chains behind the working cue, so an
	 * abort can drop it after Swift already entered the working state.
	 */
	terminalDisplayAttempted: boolean;
}

export const DEFAULT_HUD_STEP_LABELS: HudStepLabels = {
	thinking: "Thinking\u2026",
	working: "Working\u2026",
	updating: "Updating\u2026",
};

/** Lowercased word tokens of a spoken utterance (punctuation and spacing ignored). */
export function liveUtteranceTokens(text: string): string[] {
	return (
		text
			.normalize("NFKC")
			.toLowerCase()
			.match(/[\p{L}\p{N}]+/gu) ?? []
	);
}

/**
 * True when `candidate` restates the in-flight live utterance `active`: the same
 * words, or one sentence's trailing words (the operator repeating a command more
 * briefly or more fully, e.g. "Can you go to Slack?" then "Go to Slack.").
 * Derived from the words themselves, never from a fixed phrase list.
 */
export function isRepeatOfLiveUtterance(
	active: string,
	candidate: string,
): boolean {
	const activeTokens = liveUtteranceTokens(active);
	const candidateTokens = liveUtteranceTokens(candidate);
	if (activeTokens.length === 0 || candidateTokens.length === 0) return false;
	const shorter =
		candidateTokens.length <= activeTokens.length
			? candidateTokens
			: activeTokens;
	const longer =
		candidateTokens.length <= activeTokens.length
			? activeTokens
			: candidateTokens;
	const offset = longer.length - shorter.length;
	for (let i = 0; i < shorter.length; i += 1) {
		if (longer[offset + i] !== shorter[i]) return false;
	}
	return true;
}

export interface MappedSwiftHudDisplay {
	text: string;
	state: string | undefined;
	step: string | undefined;
	announce: boolean;
	persist: boolean;
}

/**
 * Authoritative mapping from Core `computer_hud_display` events to Swift `/hud/display`.
 *
 * CRITICAL SWIFT SUBTLETY (`AppDelegate.swift:1960-1987`):
 * - Swift clears `activeDirectRequestId = nil` the instant any `/hud/display` maps to
 *   `taskState == .idle`, causing later frames on the same turn to fail `409 stale_request`.
 * - Furthermore, `AppDelegate.swift:1963` checks `else if let step = params.step, !step.isEmpty`
 *   BEFORE `state == "error"` and the `.idle` fallback!
 * - Therefore:
 *   1. ALL non-terminal states (`ack`, `thinking`, `acting`, `delegated`, `answering`) MUST map
 *      to `state: "streaming"`, keeping `activeDirectRequestId` live across System-1 -> System-2!
 *   2. Terminal `"done"` and `"error"` omit `step` (falling back into `text` only when `text` is
 *      empty) so Swift is guaranteed to transition to `.idle` cleanly even if a model supplied `step`.
 */
export function mapHudDisplayToSwift(
	ev: ComputerHudDisplayEvent,
	labels: HudStepLabels = DEFAULT_HUD_STEP_LABELS,
): MappedSwiftHudDisplay {
	if (ev.mode === "clear") {
		return {
			text: "",
			state: undefined,
			step: undefined,
			announce: false,
			persist: false,
		};
	}
	switch (ev.state) {
		case "ack":
		case "thinking":
			return {
				text: ev.text,
				state: "streaming",
				step: ev.step ?? labels.thinking,
				announce: false,
				persist: true,
			};
		case "acting":
		case "delegated":
			return {
				text: ev.text,
				state: "streaming",
				step: ev.step ?? labels.working,
				announce: false,
				persist: true,
			};
		case "answering":
			return {
				text: ev.text,
				state: "streaming",
				step: ev.step ?? undefined,
				announce: false,
				persist: true,
			};
		case "done":
			return {
				text: ev.text || ev.step || "",
				state: undefined,
				step: undefined,
				announce: true,
				persist: false,
			};
		case "error":
			return {
				text: ev.text || ev.step || "",
				state: "error",
				step: undefined,
				announce: true,
				persist: true,
			};
	}
}

/** Review text stays on the native acknowledgment path, never the shared IPC contract. */
export interface DirectVoiceResponse extends ComputerVoiceUtteranceResponse {
	reviewDraft?: string;
}

export interface TurnVoiceOwner {
	id: ComputerVoiceCaptureId;
	controller: AbortController;
}

/** Fixed vocabulary only. No prompt, worker, request, or server-supplied string enters a trace. */
export type LiveTurnStage =
	| "dispatch"
	| "working_applied"
	| "working_stale"
	| "working_unsupported"
	| "first_hud"
	| "first_activity"
	| "terminal"
	| "undelivered"
	| "cancelled";

export interface ActiveDirectTask {
	bindingId: string;
	requestId: string;
	sessionId: string | null;
	controller: AbortController;
	/** A live turn keeps its original wire identity even if the mic is restarted. */
	voiceOwner?: TurnVoiceOwner;
	/** One observation of an actual companion display, not just a queued write. */
	onFirstHud?: () => void;
	/**
	 * First evidence the turn itself produced output (a streamed delta or a non-clear
	 * `computer_hud_display` frame) — distinct from `onFirstHud`, which the local
	 * `Thinking…` fallback also satisfies. Fires once.
	 */
	onFirstActivity?: () => void;
	/** Never let a superseded POST's cleanup discard the next turn's early ACK. */
	preObserveSeq?: number;
	/** True once `/messages` or `/v1/desktop/voice/utterance` POST has been dispatched. */
	submitted: boolean;
	/**
	 * Live Stage B speech episode that owns this turn (`null` when the daemon sent no
	 * episode id). Absent on typed and Stage A turns. A later `transcript.admitted`
	 * for the same episode is a continuation segment of this one utterance.
	 */
	liveEpisodeId?: number | null;
	/** Highest `segment_seq` admitted into this turn for its episode. */
	liveEpisodeSegmentSeq?: number;
	/** The admitted live words of this turn, including folded continuation segments. */
	liveUtteranceText?: string;
	/**
	 * True once this live turn has begun producing response output (a streamed delta
	 * or a `computer_hud_display` event). A repeat admitted after that point replaces
	 * the turn instead of folding into it: the operator is asking again over an answer
	 * that has already started, not restating a command still being thought about.
	 */
	responseStarted?: boolean;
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
		owner?: TurnVoiceOwner,
		nativeAckId?: string,
	) => Promise<DirectVoiceResponse>;
	handleVoiceLockRefusal: (
		bindingId: string,
		requestId: string,
		ackId: string,
		relayRes: DirectVoiceResponse,
		task: ActiveDirectTask,
		owner?: TurnVoiceOwner,
	) => Promise<boolean>;
	recordVoiceUtteranceMetrics: (
		event: ComputerDirectEvent,
		receivedAtMs: number,
	) => void;
	onTaskLaunched: () => void;
	onMarkLiveCueConsumed: () => void;
	/**
	 * Invoked when Stage B `POST /voice/cue("working")` returns `"stale"`/`"unsupported"`
	 * or rejects before applying so the host clears dedup state and relays `"listening"`
	 * if the live bridge is still open, preventing Swift from stranding in `.verifying`.
	 */
	onResetStaleLiveCue?: (bindingId: string) => void;
	/** Check whether voice output is currently enabled and unmuted for this session (V8). */
	isVoiceSpeakEligible?: (bindingId: string, sessionId: string) => boolean;
	/**
	 * Trigger server-verified voice output for an assistant `messageId` via
	 * `POST /v1/desktop/voice/text` -> `voice/speakable.py` (V8 — never raw HUD prose).
	 */
	requestVoiceSpeak?: (params: {
		bindingId: string;
		sessionId: string;
		messageId: string;
		relay: BackendRelay;
		signal: AbortSignal;
	}) => Promise<void> | void;
	/**
	 * Show the existing self-dismissing "not sent, try again" note for a voice turn
	 * that ended without an answer (`POST /voice/cue(refused)`). The host owns the
	 * note copy and throttle so no new localized strings are needed.
	 */
	noteVoiceOutcome?: (bindingId: string, code: string) => void;
	/** Optional localized HUD step fallback labels (`Thinking…`, `Working…`, `Updating…`). */
	getHudStepLabels?: () => HudStepLabels;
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
	// The dedicated session outlives a Pill binding. Keep only the last submitter,
	// not the task (or its voice owner), while a worker can outlive the HUD ACK.
	private lastSubmission: { bindingId: string; sessionId: string } | null =
		null;
	private readonly bargeInPendingBindings = new Set<string>();
	private readonly bargeInReleaseWaiters = new Map<string, Set<() => void>>();
	private readonly turnTimers = new Map<
		string,
		ReturnType<typeof setTimeout>
	>();
	/** Per-binding FIFO promise tail serializing Stage A `/v1/desktop/voice/utterance` admissions. */
	private readonly stageAUtteranceQueues = new Map<string, Promise<void>>();
	/**
	 * Dedicated AbortControllers for queued/in-flight Stage A utterance admissions per binding.
	 * Cancelled ONLY on explicit stop/cancel (`abortBindingTask`), session revocation
	 * (`abortTasksForSession`), or shutdown (`abortAll`) — NEVER when phrase #2 arrives!
	 */
	private readonly stageAUtteranceControllers = new Map<
		string,
		Set<{ controller: AbortController; sessionId: string | null }>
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

	private markSubmitted(task: ActiveDirectTask, sessionId: string): void {
		this.deps.streamManager.clearStopOnlyWorker();
		task.submitted = true;
		this.lastSubmission = { bindingId: task.bindingId, sessionId };
	}

	canStopWork(bindingId: string, sessionId: string): boolean {
		return (
			this.lastSubmission?.sessionId !== sessionId ||
			this.lastSubmission.bindingId === bindingId
		);
	}

	/** Fence HUD updates for a binding when barge-in speech starts (keeps session/worker running). */
	markBargeInPending(bindingId: string): void {
		this.bargeInPendingBindings.add(bindingId);
		this.clearThinkingTimer(bindingId);
		this.deps.streamManager.fenceForBargeIn();
	}

	/** Whether interrupting speech is still being evaluated for this binding (D7 hold). */
	isBargeInPending(bindingId: string): boolean {
		return this.bargeInPendingBindings.has(bindingId);
	}

	/**
	 * D7: Release temporary barge-in HUD hold when interrupting speech was NOT admitted
	 * (`filtered_bystander`, `insufficient_audio`, `transcript.refused`, or Stage A filter),
	 * letting the still-running backend task resume HUD updates and paint its final answer.
	 */
	releaseBargeInPending(bindingId: string): void {
		if (!this.bargeInPendingBindings.delete(bindingId)) {
			this.deps.streamManager.releaseBargeInFence();
			return;
		}
		this.deps.streamManager.releaseBargeInFence();
		const waiters = this.bargeInReleaseWaiters.get(bindingId);
		if (waiters) {
			this.bargeInReleaseWaiters.delete(bindingId);
			for (const wake of waiters) {
				wake();
			}
		}
	}

	private waitForBargeInRelease(
		bindingId: string,
		signal: AbortSignal,
	): Promise<boolean> {
		if (!this.bargeInPendingBindings.has(bindingId)) {
			return Promise.resolve(!signal.aborted);
		}
		if (signal.aborted) {
			return Promise.resolve(false);
		}
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const finish = (released: boolean) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				const set = this.bargeInReleaseWaiters.get(bindingId);
				set?.delete(onRelease);
				if (set && set.size === 0) {
					this.bargeInReleaseWaiters.delete(bindingId);
				}
				resolve(released);
			};
			const onRelease = () => finish(!signal.aborted);
			const onAbort = () => finish(false);
			let set = this.bargeInReleaseWaiters.get(bindingId);
			if (!set) {
				set = new Set();
				this.bargeInReleaseWaiters.set(bindingId, set);
			}
			set.add(onRelease);
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	/** Abort and clear all queued/in-flight Stage A `/utterance` admissions for `bindingId`. */
	abortQueuedStageAUtterances(bindingId: string): void {
		const queuedStageA = this.stageAUtteranceControllers.get(bindingId);
		if (!queuedStageA) return;
		for (const entry of queuedStageA) {
			entry.controller.abort();
		}
		this.stageAUtteranceControllers.delete(bindingId);
	}

	/** Abort and remove any active task and queued Stage A utterances for `bindingId` synchronously. */
	abortBindingTask(bindingId: string): ActiveDirectTask | undefined {
		this.clearThinkingTimer(bindingId);
		const held = this.bargeInPendingBindings.delete(bindingId);
		this.bargeInReleaseWaiters.delete(bindingId);
		this.abortQueuedStageAUtterances(bindingId);
		const existing = this.activeDirectTasks.get(bindingId);
		if (existing) {
			existing.controller.abort();
			this.activeDirectTasks.delete(bindingId);
		}
		// Release only after abort: no held delta may repaint a dismissed task.
		if (held) this.deps.streamManager.releaseBargeInFence();
		return existing;
	}

	/** Abort all tasks and queued Stage A utterances belonging to a revoked session ID. */
	abortTasksForSession(sessionId: string): void {
		if (this.lastSubmission?.sessionId === sessionId)
			this.lastSubmission = null;
		for (const entries of this.stageAUtteranceControllers.values()) {
			for (const entry of entries) {
				if (entry.sessionId === sessionId) {
					entry.controller.abort();
				}
			}
		}
		for (const [bindingId, task] of this.activeDirectTasks) {
			if (task.sessionId === sessionId) {
				this.clearThinkingTimer(bindingId);
				task.controller.abort();
			}
		}
	}

	/** Abort all active tasks and queued Stage A utterances on poller stop / shutdown. */
	abortAll(): void {
		this.lastSubmission = null;
		for (const timer of this.turnTimers.values()) {
			clearTimeout(timer);
		}
		this.turnTimers.clear();
		this.bargeInPendingBindings.clear();
		this.bargeInReleaseWaiters.clear();
		for (const entries of this.stageAUtteranceControllers.values()) {
			for (const entry of entries) {
				entry.controller.abort();
			}
		}
		this.stageAUtteranceControllers.clear();
		this.stageAUtteranceQueues.clear();
		for (const task of this.activeDirectTasks.values()) {
			task.controller.abort();
		}
		this.activeDirectTasks.clear();
	}

	/**
	 * Marks the turn's first real activity exactly once: a streamed delta or a non-clear
	 * `computer_hud_display` frame means the turn itself began producing output. Tracing
	 * it separates "the daemon never answered this turn" from "the answer never reached
	 * the HUD" when the Pill sits on `Thinking…` (`first_hud` alone only proves the local
	 * fallback frame was displayed).
	 */
	private markTurnActivity(task: ActiveDirectTask): void {
		const notify = task.onFirstActivity;
		if (!notify) return;
		task.onFirstActivity = undefined;
		notify();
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
		enqueueHudWrite: (work: () => Promise<void>) => void;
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
			const labels = this.deps.getHudStepLabels?.() ?? DEFAULT_HUD_STEP_LABELS;
			params.enqueueHudWrite(async () => {
				if (
					!this.isDirectTaskActive(params.bindingId, params.task) ||
					this.bargeInPendingBindings.has(params.bindingId)
				) {
					return;
				}
				await this.deps
					.displayHud(
						params.bindingId,
						params.messageId,
						"",
						params.requestId,
						"streaming",
						params.owner,
						{
							announce: false,
							step: params.isSteer ? labels.updating : labels.thinking,
						},
					)
					.catch(() => {});
			});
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
		this.bargeInReleaseWaiters.delete(bindingId);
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
						task.voiceOwner
							? "[computer] live voice turn failed"
							: `[computer] direct task (${bindingId}/${requestId}) failed: ${String(error)}`,
					);
				}
			} finally {
				if (task.preObserveSeq !== undefined) {
					this.deps.streamManager.clearPreObserveBuffer(task.preObserveSeq);
				}
				if (this.activeDirectTasks.get(bindingId) === task) {
					this.clearThinkingTimer(bindingId);
					this.activeDirectTasks.delete(bindingId);
				}
			}
		})();
	}

	/**
	 * Fire non-blocking backup worker steer when a `ComputerUseWorker` is active.
	 * Carries `steer_id` matching the turn's `request_id` so Core deduplicates
	 * cleanly against in-process `POST /messages` (`mode="steer"`) forwarding while
	 * keeping `<300ms` mid-flight steering responsive.
	 */
	private fireBackupWorkerSteer(
		relay: BackendRelay,
		workerId: string | null,
		instruction: string,
		steerId: string,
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
					steer_id: steerId,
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
	 * `answered` is true iff a final answer was displayed on `/hud/display`.
	 * `terminalRun` mirrors `ObserveTurnSettlement.terminalRun`: false when the
	 * observer was released mid-run (superseded / interrupted replay), so a caller
	 * must not conclude "nothing to show" from that settle.
	 * `terminalDisplayAttempted` survives an abort mid-observation: it records that
	 * a terminal answer already reached the HUD pipeline, so the caller can settle
	 * the Pill even though the observer was released before the turn ended.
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
		/**
		 * CODE-W2-2: Promise that registers `activeDirectRequestId` in Swift
		 * (e.g. `POST /voice/cue(working, request_id)` or `/direct/ack`). Every
		 * `/hud/display` write (180 ms fallback, streaming deltas, `computer_hud_display`,
		 * and terminal frames) chains behind this while SSE subscription starts immediately!
		 */
		beforeFirstDisplay?: Promise<unknown>;
		beforeFinalDisplay?: () => Promise<boolean>;
		/**
		 * Voice follow-up queued onto a still-running turn: keep observing through
		 * the reply timeout so its later answer still reaches the HUD.
		 */
		retainOnReplyTimeout?: boolean;
		/** Invoked once when that retained observation reaches its reply timeout. */
		onReplyTimeout?: () => void;
	}): Promise<ObserveTurnOutcome> {
		let terminalDisplayAttempted = false;
		const outcome = (
			answered: boolean,
			terminalRun = false,
			timedOut = false,
		): ObserveTurnOutcome => ({
			answered,
			terminalRun,
			timedOut,
			terminalDisplayAttempted,
		});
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
			beforeFirstDisplay,
			beforeFinalDisplay,
			retainOnReplyTimeout,
			onReplyTimeout,
		} = params;
		// An old POST can finish while the next utterance is being evaluated.
		// Keep its own early frames fenced until refusal, or exit on supersession.
		if (
			this.bargeInPendingBindings.has(bindingId) &&
			!(await this.waitForBargeInRelease(bindingId, task.controller.signal))
		)
			return outcome(false);
		const messageId = randomUUID();

		if (syncReply && !this.deps.streamManager.hasBufferedSettlementAck) {
			await beforeFirstDisplay;
			if (beforeFinalDisplay) {
				const ok = await beforeFinalDisplay();
				if (!ok) return outcome(false);
			}
			if (
				!this.isDirectTaskActive(bindingId, task) ||
				this.deps.leaseManager.getBindingSessionId(bindingId) !== sessionId
			) {
				return outcome(false);
			}
			// A synchronous reply is the whole answer; there is no observer to settle.
			terminalDisplayAttempted = true;
			return outcome(
				await this.deps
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
					),
				true,
			);
		}

		// Serialize `/hud/display` writes per turn behind `beforeFirstDisplay` so fast
		// Stage B `computer_hud_display` / delta frames NEVER overtake `POST /voice/cue(working)`
		// (zero `409 stale_request`) while SSE subscription starts immediately with zero drop!
		let hudChain: Promise<void> = beforeFirstDisplay
			? beforeFirstDisplay.then(
					() => undefined,
					() => undefined,
				)
			: Promise.resolve();
		// Boxed in a mutable holder so TypeScript does not narrow `onTurnSettled` writes to `never`.
		const settlementRef: { current: ObserveTurnSettlement | null } = {
			current: null,
		};
		let terminalHudDispatched = false;
		let terminalHudDisplayed = false;
		let pendingSpeakAfterMessageId = false;
		const spokenMessageIds = new Set<string>();

		// Stop or stream loss may overtake any queued write, including a
		// terminal, while the companion registers the active request.
		const isStopped = () => settlementRef.current?.outcome === "stopped";
		const enqueueHudWrite = (work: () => Promise<void>): void => {
			const deliver = () => (isStopped() ? undefined : work());
			hudChain = hudChain.then(deliver, deliver);
		};

		// Arm 180ms `"Thinking…"` / `"Updating…"` fallback timer; cancelled immediately on
		// the VERY FIRST streaming delta OR accepted `computer_hud_display` (either lane).
		this.armThinkingTimer({
			bindingId,
			task,
			messageId,
			requestId,
			isSteer,
			owner,
			enqueueHudWrite,
		});

		const tryRequestServerVoiceSpeak = (durableMessageId: string): void => {
			const cleanId = durableMessageId.trim();
			if (!cleanId || spokenMessageIds.has(cleanId)) return;
			if (
				!this.isDirectTaskActive(bindingId, task) ||
				this.bargeInPendingBindings.has(bindingId) ||
				this.deps.leaseManager.getBindingSessionId(bindingId) !== sessionId
			) {
				return;
			}
			if (this.deps.isVoiceSpeakEligible?.(bindingId, sessionId) !== true) {
				return;
			}
			spokenMessageIds.add(cleanId);
			void Promise.resolve(
				this.deps.requestVoiceSpeak?.({
					bindingId,
					sessionId,
					messageId: cleanId,
					relay: bound.relay,
					signal: task.controller.signal,
				}),
			).catch(() => {});
		};

		try {
			const assistantReply = await this.deps.streamManager.observeTurn({
				lease: bound.lease,
				relay: bound.relay,
				requestId,
				baselineAssistantIds: bound.baselineAssistantIds,
				signal: task.controller.signal,
				userPrompt,
				isSteer,
				...(retainOnReplyTimeout ? { retainOnReplyTimeout: true } : {}),
				...(onReplyTimeout ? { onReplyTimeout } : {}),
				onStreamingDelta: (deltaText) => {
					task.responseStarted = true;
					this.markTurnActivity(task);
					this.clearThinkingTimer(bindingId);
					if (
						!this.isDirectTaskActive(bindingId, task) ||
						this.bargeInPendingBindings.has(bindingId) ||
						this.deps.leaseManager.getBindingSessionId(bindingId) !== sessionId
					) {
						return;
					}
					enqueueHudWrite(async () => {
						if (
							!this.isDirectTaskActive(bindingId, task) ||
							this.bargeInPendingBindings.has(bindingId) ||
							this.deps.leaseManager.getBindingSessionId(bindingId) !==
								sessionId
						) {
							return;
						}
						await this.deps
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
					});
				},
				onHudDisplay: (ev) => {
					if (ev.mode !== "clear") {
						task.responseStarted = true;
						this.markTurnActivity(task);
					}
					// Cancel generic `"Thinking…"` timer immediately on the VERY FIRST HUD event!
					this.clearThinkingTimer(bindingId);
					// While a ComputerUseWorker is actively running, let live non-terminal HUD
					// progress flow through during non-stopping steering speech; keep terminal
					// frames and non-worker turns held behind the barge-in fence.
					const suppressForBargeIn =
						this.bargeInPendingBindings.has(bindingId) &&
						(ev.isTerminal || this.deps.streamManager.activeWorkerId === null);
					if (
						!this.isDirectTaskActive(bindingId, task) ||
						suppressForBargeIn ||
						this.deps.leaseManager.getBindingSessionId(bindingId) !== sessionId
					) {
						return;
					}
					const labels =
						this.deps.getHudStepLabels?.() ?? DEFAULT_HUD_STEP_LABELS;
					const mapped = mapHudDisplayToSwift(ev, labels);
					if (ev.isTerminal) {
						terminalHudDispatched = true;
						terminalDisplayAttempted = true;
					} else {
						terminalHudDispatched = false;
						terminalHudDisplayed = false;
					}
					enqueueHudWrite(async () => {
						if (ev.isTerminal && beforeFinalDisplay) {
							const ok = await beforeFinalDisplay();
							if (!ok || isStopped()) return;
						}
						const suppressQueuedForBargeIn =
							this.bargeInPendingBindings.has(bindingId) &&
							(ev.isTerminal ||
								this.deps.streamManager.activeWorkerId === null);
						if (
							!this.isDirectTaskActive(bindingId, task) ||
							suppressQueuedForBargeIn ||
							this.deps.leaseManager.getBindingSessionId(bindingId) !==
								sessionId
						) {
							return;
						}
						const displayed = await this.deps
							.displayHud(
								bindingId,
								messageId,
								mapped.text,
								requestId,
								mapped.state,
								owner,
								{
									announce: mapped.announce,
									persist: mapped.persist,
									...(mapped.step !== undefined ? { step: mapped.step } : {}),
								},
							)
							.then(
								(result) => result.displayed !== false,
								() => false,
							);
						if (ev.isTerminal && displayed) {
							terminalHudDisplayed = true;
						}
						// Speech is an effect of an accepted display, not of receiving SSE.
						// Stay behind working/ack even for a buffered frame with a durable ID,
						// and never speak over active barge-in speech even when visual progress stays live.
						if (
							displayed &&
							!isStopped() &&
							!this.bargeInPendingBindings.has(bindingId) &&
							ev.speak &&
							ev.mode !== "clear"
						) {
							if (ev.messageId) {
								tryRequestServerVoiceSpeak(ev.messageId);
							} else {
								pendingSpeakAfterMessageId = true;
							}
						}
					});
				},
				onTurnSettled: (settled) => {
					settlementRef.current = settled;
				},
			});

			this.clearThinkingTimer(bindingId);
			await hudChain;

			// D7: If this turn settled while interrupting speech is still being evaluated,
			// wait for the barge-in hold to either clear (bystander/refused -> paint final
			// answer!) or abort (new turn admitted -> exit silently without touching Turn 2).
			if (this.bargeInPendingBindings.has(bindingId)) {
				const resumed = await this.waitForBargeInRelease(
					bindingId,
					task.controller.signal,
				);
				if (!resumed) return outcome(false);
				await hudChain;
			}

			const settled = settlementRef.current;
			if (
				!this.isDirectTaskActive(bindingId, task) ||
				this.deps.leaseManager.getBindingSessionId(bindingId) !== sessionId
			) {
				// An abort (or supersession) mid-observation: keep the fact that a
				// terminal answer already reached the HUD so the caller can settle it.
				return outcome(terminalDisplayAttempted, settled?.terminalRun === true);
			}

			const stopped = settled?.outcome === "stopped";
			if (
				!stopped &&
				pendingSpeakAfterMessageId &&
				settled?.latestAssistantMessageId
			) {
				tryRequestServerVoiceSpeak(settled.latestAssistantMessageId);
			}

			if (settled?.explicitHudSeen) {
				// Terminal `done`/`error`/`clear` already transitioned Swift cleanly to `.idle`.
				// A queued terminal isn't proof of delivery. After Stop, only a
				// terminal that actually landed makes the silent clear redundant.
				if (
					settled.lastHudTerminal &&
					(stopped ? terminalHudDisplayed : terminalHudDispatched)
				) {
					return outcome(terminalHudDisplayed, true);
				}
				// Terminal safety net on `turn_end`/`agent_end`: emit ONE final `.idle` frame
				// carrying `lastHudText` (or fallback assistant text) so Swift never stays stuck
				// in `.thinking` / holding a stale `activeDirectRequestId`.
				// On a negotiated turn the stream returns only safe card text, or
				// empty on stop/loss (Swift's silent clear, not a new card).
				const safetyText = settled.outcome
					? assistantReply
					: settled.system2HudOwned
						? settled.lastHudText || assistantReply
						: assistantReply || settled.lastHudText;
				if (beforeFinalDisplay) {
					const ok = await beforeFinalDisplay();
					if (!ok) return outcome(false, true);
				}
				if (
					!this.isDirectTaskActive(bindingId, task) ||
					this.deps.leaseManager.getBindingSessionId(bindingId) !== sessionId
				) {
					return outcome(false, true);
				}
				terminalDisplayAttempted = true;
				return outcome(
					await this.deps
						.displayHud(
							bindingId,
							messageId,
							safetyText,
							requestId,
							undefined,
							owner,
							{ announce: !stopped, persist: false },
						)
						.then(
							(result) => result.displayed !== false,
							() => false,
						),
					true,
				);
			}

			if (!assistantReply) {
				// Nothing to show. Only the run's own end (`terminalRun`) may tell the
				// caller to settle the Pill; a mid-run release must leave it alone.
				// `timedOut` marks the reply-timeout settle, where silence would read
				// as the working card simply vanishing.
				return outcome(
					false,
					settled?.terminalRun === true,
					settled?.timedOut === true,
				);
			}
			if (beforeFinalDisplay) {
				const ok = await beforeFinalDisplay();
				if (!ok) return outcome(false, true);
			}
			if (
				!this.isDirectTaskActive(bindingId, task) ||
				this.deps.leaseManager.getBindingSessionId(bindingId) !== sessionId
			) {
				return outcome(false, true);
			}
			terminalDisplayAttempted = true;
			return outcome(
				await this.deps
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
					),
				true,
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
			void this.deps.ackDirectEvent(
				ackId,
				false,
				safeDirectAckError("empty_prompt"),
				null,
			);
			return;
		}
		const initialRelay = this.deps.getBackendRelay();
		if (!initialRelay?.url || !initialRelay.token) {
			void this.deps.ackDirectEvent(ackId, false, null, null);
			return;
		}

		// Explicit typed submit supersedes any queued/in-flight Stage A voice utterances
		// so a slower voice upload cannot overwrite or abort the newer typed turn.
		this.abortQueuedStageAUtterances(bindingId);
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
				await this.deps.ackDirectEvent(
					ackId,
					false,
					safeDirectAckError("no_active_session"),
					null,
				);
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
				this.markSubmitted(task, sessionId);

				// Parallel backup steer for an active ComputerUseWorker while Core processes /messages.
				// Uses matching `steer_id: requestId` so Core deduplicates cleanly against /messages.
				if (activeWorkerId) {
					this.fireBackupWorkerSteer(
						relay,
						activeWorkerId,
						promptText,
						requestId,
					);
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
				task.preObserveSeq = this.deps.streamManager.armPreObserveBuffer({
					isSteer: effectiveMode === "steer",
				});
				let { res, body } = await postMessage(effectiveMode, requestId);
				if (!this.isDirectTaskActive(bindingId, task)) return;

				// Single automatic 409 state-flip retry (`prompt <-> steer`) when turn state
				// flipped between client check and Core admission (never retries approval_pending).
				if (res.status === 409 && shouldFlipModeOn409(body)) {
					effectiveMode = effectiveMode === "steer" ? "prompt" : "steer";
					task.preObserveSeq = this.deps.streamManager.armPreObserveBuffer({
						isSteer: effectiveMode === "steer",
					});
					({ res, body } = await postMessage(effectiveMode, randomUUID()));
					if (!this.isDirectTaskActive(bindingId, task)) return;
				}

				if (res.status === 404 || res.status === 410) {
					this.deps.streamManager.clearPreObserveBuffer(task.preObserveSeq);
					await this.deps.leaseManager.revokeMatchingLease(
						lease.rootKey,
						lease.revision,
						lease.sessionId,
					);
					await this.deps.ackDirectEvent(
						ackId,
						false,
						safeDirectAckError("no_active_session"),
						null,
					);
					return;
				}

				if (!res.ok) {
					this.deps.streamManager.clearPreObserveBuffer(task.preObserveSeq);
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

				// Admit confirmed -> clear pill draft via `/direct/ack` IN PARALLEL with
				// registering the SSE turn observer so 0 ms Lane-1 HUD updates are never
				// delayed or missed behind the companion `/direct/ack` round-trip!
				const ackPromise = this.deps
					.ackDirectEvent(ackId, true, null, null)
					.catch(() => {});
				if (!this.isDirectTaskActive(bindingId, task)) {
					await ackPromise;
					return;
				}

				const syncReply = extractSynchronousAssistantReply(
					body.result ?? body,
					promptText,
				);
				try {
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
						beforeFirstDisplay: ackPromise,
						beforeFinalDisplay: async () => {
							await ackPromise;
							return this.isDirectTaskActive(bindingId, task);
						},
					});
				} finally {
					await ackPromise;
				}
			} catch (error) {
				if (task.controller.signal.aborted) return;
				this.deps.log.warn(
					`[computer] direct_submit transport error: ${error instanceof Error ? error.message : String(error)}`,
				);
				await this.deps.ackDirectEvent(ackId, false, null, null);
			}
		});
	}

	/**
	 * Path 2: Stage A local VAD `voice_utterance` from companion.
	 *
	 * Uses a per-binding FIFO promise queue with dedicated `AbortController`s so speaking
	 * phrase #2 while phrase #1's `POST /v1/desktop/voice/utterance` is still in flight
	 * NEVER aborts phrase #1: phrase #1 completes admission and starts its turn observer,
	 * then phrase #2 submits and steers right behind it in spoken order. Explicit Stop/Esc/
	 * HUD-close (`abortBindingTask`) cancels every queued and in-flight utterance immediately.
	 */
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

		// Pin the capture before either bind awaits. Its 409 retry must not
		// acquire the slot on behalf of a re-press or a retired microphone.
		const owner = event.voice_capture
			? (this.deps.getVoiceOwner() ?? undefined)
			: undefined;

		const utteranceController = new AbortController();
		const queueEntry: {
			controller: AbortController;
			sessionId: string | null;
		} = {
			controller: utteranceController,
			sessionId: this.deps.leaseManager.getBindingSessionId(bindingId),
		};
		let controllers = this.stageAUtteranceControllers.get(bindingId);
		if (!controllers) {
			controllers = new Set();
			this.stageAUtteranceControllers.set(bindingId, controllers);
		}
		controllers.add(queueEntry);
		this.deps.onTaskLaunched();

		const hasLaterQueuedUtterance = (): boolean => {
			const set = this.stageAUtteranceControllers.get(bindingId);
			if (!set) return false;
			for (const item of set) {
				if (item !== queueEntry && !item.controller.signal.aborted) {
					return true;
				}
			}
			return false;
		};

		const releaseBargeInIfIdleQueue = (wasBargeInHeld: boolean): void => {
			if (wasBargeInHeld && !hasLaterQueuedUtterance()) {
				this.releaseBargeInPending(bindingId);
			}
		};

		const runQueuedUtterance = async (): Promise<void> => {
			let preObserveSeq: number | undefined;
			let transferredPreObserveToTask = false;
			let wasBargeInHeld = false;
			let ackSent = false;
			try {
				if (
					utteranceController.signal.aborted ||
					owner?.controller.signal.aborted
				) {
					return;
				}

				wasBargeInHeld = this.bargeInPendingBindings.has(bindingId);
				let bound: BoundSessionInfo | null;
				try {
					bound = await this.deps.leaseManager.bindSessionOnce(
						bindingId,
						utteranceController.signal,
						true,
					);
				} catch (error) {
					if (utteranceController.signal.aborted) return;
					this.deps.log.warn(
						`[computer] voice_utterance bind failed (${error instanceof ComputerSessionRelayError ? `${error.code}/${error.status ?? "none"}: ${error.message}` : String(error)})`,
					);
					ackSent = true;
					await this.deps.ackDirectEvent(
						ackId,
						false,
						safeDirectAckError(error),
						event.text ?? null,
					);
					releaseBargeInIfIdleQueue(wasBargeInHeld);
					return;
				}
				if (
					utteranceController.signal.aborted ||
					owner?.controller.signal.aborted
				) {
					return;
				}
				if (!bound) {
					ackSent = true;
					await this.deps.ackDirectEvent(
						ackId,
						false,
						safeDirectAckError("no_active_session"),
						event.text ?? null,
					);
					releaseBargeInIfIdleQueue(wasBargeInHeld);
					return;
				}
				const { sessionId, lease, relay, requestSeq } = bound;
				queueEntry.sessionId = sessionId;

				// SEC-2: Re-verify lease freshness immediately before `/utterance`.
				if (
					!this.deps.leaseManager.isLeaseStillCurrent(
						lease,
						bindingId,
						requestSeq,
					)
				) {
					releaseBargeInIfIdleQueue(wasBargeInHeld);
					return;
				}

				const existingTask = this.activeDirectTasks.get(bindingId);
				const hasLiveTask =
					existingTask !== undefined && !existingTask.controller.signal.aborted;
				const activeWorkerId = this.deps.streamManager.activeWorkerId;
				const isSteer =
					wasBargeInHeld ||
					hasLiveTask ||
					this.deps.streamManager.isStreaming ||
					activeWorkerId !== null;
				// A queued admission: this utterance waits behind a turn already running,
				// so its answer can only arrive after that run ends (a lingering
				// `isStreaming` flag alone is not a running turn).
				const queuedBehindRunningTurn = hasLiveTask || activeWorkerId !== null;

				// D7 + FIFO safety: when a turn is already active (or held under barge-in),
				// evaluate admission BEFORE advancing turnSeq/replacing `activeDirectTasks`
				// so bystander/filtered clips leave Turn 1 intact! When idle, advance turnSeq
				// and arm pre-observe buffering before POST /utterance to capture 0ms Lane-1 ACKs.
				const preserveExistingTurnDuringAdmission =
					wasBargeInHeld || hasLiveTask;
				if (!preserveExistingTurnDuringAdmission) {
					this.deps.streamManager.advanceTurnSequence();
					preObserveSeq = this.deps.streamManager.armPreObserveBuffer({
						isSteer,
						requireAck: true,
					});
				}

				if (
					String(event.text ?? "").trim() ||
					String(event.audio_b64 ?? "").trim()
				) {
					this.deps.streamManager.clearStopOnlyWorker();
					this.lastSubmission = { bindingId, sessionId };
				}
				this.deps.recordVoiceUtteranceMetrics(event, receivedAtMs);

				// SEC-1: Pass the pinned operation relay into `relayVoiceUtterance`.
				const relayRes = await this.deps.relayVoiceUtterance(
					{
						sessionId,
						requestId,
						text: event.text ?? "",
						audioBase64: event.audio_b64 ?? undefined,
						sampleRate: event.sample_rate ?? undefined,
					},
					utteranceController.signal,
					relay,
					owner,
					event.request_id ?? undefined,
				);
				if (
					utteranceController.signal.aborted ||
					owner?.controller.signal.aborted ||
					!this.deps.leaseManager.isLeaseStillCurrent(
						lease,
						bindingId,
						requestSeq,
					)
				) {
					return;
				}

				if (relayRes.status === 404 || relayRes.status === 410) {
					await this.deps.leaseManager.revokeMatchingLease(
						lease.rootKey,
						lease.revision,
						lease.sessionId,
					);
				}

				const admissionTask: ActiveDirectTask = {
					bindingId,
					requestId,
					sessionId,
					controller: utteranceController,
					submitted: true,
				};
				if (
					await this.deps.handleVoiceLockRefusal(
						bindingId,
						requestId,
						ackId,
						relayRes,
						admissionTask,
						owner,
					)
				) {
					ackSent = true;
					releaseBargeInIfIdleQueue(wasBargeInHeld);
					return;
				}

				if (!relayRes.ok) {
					this.deps.log.warn(
						`[computer] voice_utterance rejected status=${relayRes.status} code=${relayRes.errorCode ?? "unknown"}`,
					);
					// D4: Never forward raw server error copy onto /direct/ack or Response Card!
					ackSent = true;
					await this.deps.ackDirectEvent(
						ackId,
						false,
						safeDirectAckError(relayRes.errorCode ?? null),
						relayRes.text ?? null,
					);
					releaseBargeInIfIdleQueue(wasBargeInHeld);
					return;
				}

				// Both native text and uploaded audio require daemon admission. Never
				// steer with the raw event or retarget a worker that has since changed.
				// Carries `steer_id: requestId` so Core deduplicates cleanly against /messages.
				const steerWorkerId = this.deps.streamManager.activeWorkerId;
				if (
					steerWorkerId &&
					(!activeWorkerId || steerWorkerId === activeWorkerId) &&
					relayRes.text?.trim()
				) {
					this.fireBackupWorkerSteer(
						relay,
						steerWorkerId,
						relayRes.text,
						requestId,
					);
				}

				if (preserveExistingTurnDuringAdmission) {
					this.deps.streamManager.advanceTurnSequence({
						admitBargeIn: wasBargeInHeld,
					});
				}

				const syncReply = extractSynchronousAssistantReply(
					relayRes.admission,
					relayRes.text,
				);
				// U2: Pass dictated transcript ONLY as `partial_transcript` in `/direct/ack`.
				// Await the fast loopback ack before releasing the FIFO queue so Swift receives
				// back-to-back utterance acks in spoken order while the SSE observer runs in parallel.
				ackSent = true;
				const ackPromise = this.deps
					.ackDirectEvent(ackId, true, null, relayRes.text ?? null)
					.catch(() => {});

				transferredPreObserveToTask = true;
				const handedPreObserveSeq = preObserveSeq;
				this.launchDirectTask(bindingId, requestId, async (task) => {
					task.sessionId = sessionId;
					task.preObserveSeq = handedPreObserveSeq;
					this.markSubmitted(task, sessionId);
					if (!this.isDirectTaskActive(bindingId, task)) {
						await ackPromise;
						return;
					}
					try {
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
							// Same queued-follow-up rule as the live path: a steer
							// admitted while an earlier turn runs must keep its answer
							// past the reply timeout, with the retry note once.
							...(queuedBehindRunningTurn
								? {
										retainOnReplyTimeout: true,
										onReplyTimeout: () => {
											this.deps.noteVoiceOutcome?.(
												bindingId,
												VOICE_REPLY_TIMEOUT_NOTE_CODE,
											);
										},
									}
								: {}),
							beforeFirstDisplay: ackPromise,
						});
					} finally {
						await ackPromise;
					}
				});

				await ackPromise;
			} catch (error) {
				if (!utteranceController.signal.aborted) {
					this.deps.log.warn(
						`[computer] voice_utterance (${bindingId}/${requestId}) failed: ${String(error)}`,
					);
					if (!ackSent) {
						ackSent = true;
						await this.deps
							.ackDirectEvent(ackId, false, safeDirectAckError(error), null)
							.catch(() => {});
					}
					releaseBargeInIfIdleQueue(wasBargeInHeld);
				}
			} finally {
				if (preObserveSeq !== undefined && !transferredPreObserveToTask) {
					this.deps.streamManager.clearPreObserveBuffer(preObserveSeq);
				}
				const set = this.stageAUtteranceControllers.get(bindingId);
				set?.delete(queueEntry);
				if (set && set.size === 0) {
					this.stageAUtteranceControllers.delete(bindingId);
				}
			}
		};

		const prevTail =
			this.stageAUtteranceQueues.get(bindingId) ?? Promise.resolve();
		const nextTail = prevTail.then(runQueuedUtterance, runQueuedUtterance);
		const cleanedTail = nextTail.finally(() => {
			if (this.stageAUtteranceQueues.get(bindingId) === cleanedTail) {
				this.stageAUtteranceQueues.delete(bindingId);
			}
		});
		this.stageAUtteranceQueues.set(bindingId, cleanedTail);
	}

	/**
	 * Path 4: replay ONE utterance the live bridge was still carrying when the
	 * live service failed mid-sentence (`4503 upstream_error` while verifying).
	 *
	 * The bridge holds only the in-flight utterance's PCM, only until its verdict,
	 * so this is bounded to the words actually dropped. Stage A is already
	 * listening on the same session and authority; uploading the recording to
	 * `/v1/desktop/voice/utterance` is the SAME STT + admission the companion's
	 * own Stage A recording takes, so the spoken command becomes the turn the
	 * operator asked for. A replay the utterance door refuses is a turn that
	 * ended with nothing to show: the working card settles and the refusal
	 * follows the Stage A refusal path (`approval_pending` keeps its paused
	 * card, quiet verdicts stay silent, anything else shows the existing retry
	 * note) — a dropped utterance is never silent.
	 */
	replayInterruptedLiveUtterance(params: {
		bindingId: string;
		bound: BoundSessionInfo;
		owner: TurnVoiceOwner;
		audio: VoiceLockLiveInterruptedUtterance;
		trace?: (stage: LiveTurnStage) => void;
	}): void {
		const { bindingId, bound, owner, trace } = params;
		const requestId = randomUUID();
		const audioBase64 = Buffer.from(
			params.audio.pcm.buffer,
			params.audio.pcm.byteOffset,
			params.audio.pcm.byteLength,
		).toString("base64");
		// The replay supersedes any lingering Stage A utterance queue on this
		// binding, and a late delta from a superseded turn must drop immediately.
		this.abortQueuedStageAUtterances(bindingId);
		this.deps.streamManager.advanceTurnSequence({ admitBargeIn: true });
		this.deps.onMarkLiveCueConsumed();
		// A dropped utterance is often the operator barging in on a running turn (the
		// incident's own shape): derive `isSteer` the way Path 3 does BEFORE
		// `launchDirectTask` replaces the active task, so the still-running turn's HUD
		// frames cannot be accepted as this replay's answer. (`bargeInBuffer` is no
		// help here: `switchToStageA` already released it.)
		const isSteer =
			this.deps.streamManager.isStreaming ||
			this.deps.streamManager.activeWorkerId !== null ||
			this.activeDirectTasks.has(bindingId);

		this.launchDirectTask(bindingId, requestId, async (task) => {
			task.voiceOwner = owner;
			task.onFirstHud = () => trace?.("first_hud");
			task.onFirstActivity = () => trace?.("first_activity");
			trace?.("dispatch");
			task.sessionId = bound.sessionId;
			this.markSubmitted(task, bound.sessionId);
			const workingCuePromise = this.deps
				.postVoiceCue(bindingId, "working", { requestId, task })
				.then(
					(result) => {
						trace?.(`working_${result}`);
						if (result === "stale") task.controller.abort();
						return result;
					},
					() => "unsupported" as const,
				);
			let outcome: ObserveTurnOutcome = {
				answered: false,
				terminalRun: false,
				timedOut: false,
				terminalDisplayAttempted: false,
			};
			// Outcome code for a replay that ended with nothing to show. Shown after
			// the settle, the order Path 3's reply timeout already uses.
			let noteCode: string | null = null;
			try {
				// SEC-2: `failOpenToStageAWithUtterance` awaits the Stage A toggle and
				// status refresh between the bind and this upload, so a session re-bound
				// in that window must never receive the utterance audio on the old relay.
				if (
					!this.deps.leaseManager.isLeaseStillCurrent(
						bound.lease,
						bindingId,
						bound.requestSeq,
					)
				) {
					this.deps.log.warn(
						"[computer] live utterance replay dropped: lease is no longer current",
					);
					outcome = { ...outcome, terminalRun: true };
					noteCode = VOICE_LIVE_REPLAY_FAILED_NOTE_CODE;
					return;
				}
				const relayRes = await this.deps.relayVoiceUtterance(
					{
						sessionId: bound.sessionId,
						requestId,
						text: "",
						audioBase64,
						sampleRate: params.audio.sampleRateHz,
					},
					task.controller.signal,
					bound.relay,
					owner,
				);
				if (!relayRes.ok || !isUtteranceAdmitted(relayRes.admission)) {
					const refusalCode = relayRes.errorCode ?? "admission_failed";
					this.deps.log.warn(
						`[computer] live utterance replay not admitted status=${relayRes.status} code=${refusalCode}`,
					);
					// A refused replay is a turn that ended with nothing to show: mark the
					// run terminal so the finally settles the working card (an unsettled
					// `working` cue becomes Swift's persistent "Thinking…" fallback card)
					// and post the note after that settle.
					outcome = { ...outcome, terminalRun: true };
					noteCode = replayRefusalNoteCode(relayRes.errorCode);
					return;
				}
				const syncReply = extractSynchronousAssistantReply(
					relayRes.admission,
					relayRes.text,
				);
				outcome = await this.observeAndDisplayTurn({
					bindingId,
					requestId,
					sessionId: bound.sessionId,
					bound,
					task,
					userPrompt: relayRes.text,
					syncReply,
					isSteer,
					owner,
					beforeFirstDisplay: workingCuePromise,
					beforeFinalDisplay: async () => (await workingCuePromise) !== "stale",
				});
			} finally {
				const workingResult = await workingCuePromise.catch(
					() => "unsupported" as const,
				);
				const aborted = task.controller.signal.aborted;
				const current = this.activeDirectTasks.get(bindingId);
				const settleDue = aborted
					? outcome.terminalDisplayAttempted
					: !outcome.answered && outcome.terminalRun;
				if (
					settleDue &&
					workingResult !== "stale" &&
					this.deps.leaseManager.getBindingSessionId(bindingId) ===
						bound.sessionId &&
					(current === undefined || current === task)
				) {
					// Same rule as the live admitted path: a turn that ends with nothing
					// to show settles the working card instead of stranding it.
					await this.deps.postVoiceCue(bindingId, "settled", {
						requestId,
						task,
					});
					if (!aborted && noteCode) {
						// After the settle: Swift cancels the working card's delayed
						// fallback on `settled`, so the note cannot be covered by a
						// persistent "Thinking…" card (Path 3's reply-timeout order).
						this.deps.noteVoiceOutcome?.(bindingId, noteCode);
					}
				}
				if (!aborted && outcome.timedOut && !outcome.answered) {
					this.deps.noteVoiceOutcome?.(
						bindingId,
						VOICE_REPLY_TIMEOUT_NOTE_CODE,
					);
				}
				trace?.(
					aborted ? "cancelled" : outcome.answered ? "terminal" : "undelivered",
				);
			}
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
		trace?: (stage: LiveTurnStage) => void,
	): void {
		const owner = this.deps.getVoiceOwner();
		if (!owner) return;
		const requestId = randomUUID();
		const trimmedUserText = event.text.trim();
		const episodeId =
			typeof event.episode_id === "number" &&
			Number.isSafeInteger(event.episode_id)
				? event.episode_id
				: null;
		const segmentSeq =
			typeof event.segment_seq === "number" &&
			Number.isSafeInteger(event.segment_seq) &&
			event.segment_seq > 0
				? event.segment_seq
				: 0;

		// One live utterance owns one turn. Two shapes arrive while its turn is still
		// active, and neither is a new request:
		// - a CONTINUATION segment of the SAME episode: a pause-split sentence and the
		//   short-command fallback STT emit e.g. "Can you go to…" then "OpenTable."
		//   under one episode_id, and the daemon already admitted the segment into the
		//   same run as a steer;
		// - a REPEAT of the in-flight live utterance: the operator restates the command
		//   after a provisional retry note, and its words are already in the same run.
		// Launching a second turn for either one aborts the active task and discards the
		// observer of the answer the utterance already has (2026-12-26: episode 4's
		// "Can you go to…" + "OpenTable." and the repeated "Go to Slack.").
		const activeTask = this.activeDirectTasks.get(bindingId);
		if (
			activeTask &&
			!activeTask.controller.signal.aborted &&
			typeof activeTask.liveEpisodeId === "number" &&
			episodeId !== null
		) {
			const sameEpisode = activeTask.liveEpisodeId === episodeId;
			const isContinuation =
				sameEpisode &&
				(segmentSeq === 0 ||
					activeTask.liveEpisodeSegmentSeq === undefined ||
					segmentSeq > activeTask.liveEpisodeSegmentSeq);
			const isRepeat =
				!isContinuation &&
				!activeTask.responseStarted &&
				trimmedUserText.length > 0 &&
				Boolean(activeTask.liveUtteranceText) &&
				isRepeatOfLiveUtterance(
					activeTask.liveUtteranceText ?? "",
					trimmedUserText,
				);
			if (isContinuation || isRepeat) {
				if (trimmedUserText) {
					activeTask.liveUtteranceText = activeTask.liveUtteranceText
						? `${activeTask.liveUtteranceText} ${trimmedUserText}`
						: trimmedUserText;
				}
				if (isContinuation && segmentSeq > 0) {
					activeTask.liveEpisodeSegmentSeq = segmentSeq;
				}
				// The speech onset marks a barge-in hold while the interruption is
				// unverified. This segment is not an interruption (it is the active
				// utterance's own continuation, or a repeat of it), so release the hold
				// the way launching a superseding turn did: the active turn's HUD updates
				// and final answer must not stay fenced behind it.
				this.releaseBargeInPending(bindingId);
				this.deps.log.info(
					isContinuation
						? "[computer] live voice segment joined its episode's active turn"
						: "[computer] live voice repeat joined the turn already answering it",
				);
				return;
			}
		}
		const activeWorkerId = this.deps.streamManager.activeWorkerId;
		const isSteer =
			this.deps.streamManager.isStreaming ||
			activeWorkerId !== null ||
			this.activeDirectTasks.has(bindingId);
		// A queued admission: this utterance waits behind a turn already running,
		// so its answer can only arrive after that run ends (a lingering
		// `isStreaming` flag alone is not a running turn).
		const currentTask = this.activeDirectTasks.get(bindingId);
		const queuedBehindRunningTurn =
			activeWorkerId !== null ||
			(currentTask !== undefined && !currentTask.controller.signal.aborted);

		// Stage B admission supersedes any lingering Stage A utterance queue on this binding.
		this.abortQueuedStageAUtterances(bindingId);
		// Synchronously advance turnSeq so late deltas from a superseded turn drop immediately.
		this.deps.streamManager.advanceTurnSequence({ admitBargeIn: true });
		// Collapse listening+working into ONE cue: mark live cue consumed without emitting a separate `"listening"` POST!
		this.deps.onMarkLiveCueConsumed();

		// Backup worker steer in parallel if a ComputerUseWorker is currently active.
		// Prefer Core's admitted `request_id` as `steer_id` so Core deduplicates cleanly.
		if (activeWorkerId && trimmedUserText) {
			const admissionObj =
				event.admission && typeof event.admission === "object"
					? (event.admission as Record<string, unknown>)
					: null;
			const admissionRequestId =
				typeof admissionObj?.request_id === "string" &&
				admissionObj.request_id.trim()
					? admissionObj.request_id.trim()
					: null;
			this.fireBackupWorkerSteer(
				bound.relay,
				activeWorkerId,
				trimmedUserText,
				admissionRequestId ?? requestId,
			);
		}

		this.launchDirectTask(bindingId, requestId, async (task) => {
			task.voiceOwner = owner;
			// Live voice identity of this turn, read by the continuation/repeat fold above.
			task.liveEpisodeId = episodeId;
			task.liveEpisodeSegmentSeq = segmentSeq > 0 ? segmentSeq : undefined;
			task.liveUtteranceText = trimmedUserText;
			task.onFirstHud = () => trace?.("first_hud");
			task.onFirstActivity = () => trace?.("first_activity");
			trace?.("dispatch");
			task.sessionId = bound.sessionId;
			this.markSubmitted(task, bound.sessionId);

			let resetStaleLiveCueCalled = false;
			const resetStaleLiveCueOnce = (): void => {
				if (resetStaleLiveCueCalled) return;
				// If a newer turn already superseded this task on the same binding, never
				// send a stale `"listening"` recovery over the newer turn's `"working"` cue.
				const current = this.activeDirectTasks.get(bindingId);
				if (current && current !== task) return;
				resetStaleLiveCueCalled = true;
				this.deps.onResetStaleLiveCue?.(bindingId);
			};

			// Fire ONE single non-blocking `/voice/cue` (`working` + `user_text`) in
			// parallel with activating the SSE turn observer!
			const workingCuePromise = this.deps
				.postVoiceCue(bindingId, "working", {
					requestId,
					...(trimmedUserText ? { userText: trimmedUserText } : {}),
					task,
				})
				.then(
					(result) => {
						trace?.(`working_${result}`);
						// A rejected request cannot own a subsequent SSE write or speech hint.
						if (result === "stale") task.controller.abort();
						// If `working` did not apply (stale/failed/aborted), recover Swift out
						// of `.verifying` so the Pill can never strand indefinitely.
						if (result !== "applied") {
							resetStaleLiveCueOnce();
						}
						return result;
					},
					() => {
						resetStaleLiveCueOnce();
						return "unsupported" as const;
					},
				);

			let outcome: ObserveTurnOutcome = {
				answered: false,
				terminalRun: false,
				timedOut: false,
				terminalDisplayAttempted: false,
			};
			let workingResult: "applied" | "stale" | "unsupported" = "applied";
			try {
				const syncReply = extractSynchronousAssistantReply(
					event.admission,
					event.text,
				);
				outcome = await this.observeAndDisplayTurn({
					bindingId,
					requestId,
					sessionId: bound.sessionId,
					bound,
					task,
					userPrompt: event.text,
					syncReply,
					isSteer,
					owner,
					// A follow-up admitted while this turn is still running is queued onto
					// the run, so the reply timeout must not abandon its answer; instead
					// show the retry note once and keep observing (the `refused` cue leaves
					// the working request current, so the late card still lands).
					...(queuedBehindRunningTurn
						? {
								retainOnReplyTimeout: true,
								onReplyTimeout: () => {
									this.deps.noteVoiceOutcome?.(
										bindingId,
										VOICE_REPLY_TIMEOUT_NOTE_CODE,
									);
								},
							}
						: {}),
					// CODE-W2-2: Chain ALL `/hud/display` writes behind `workingCuePromise` so fast
					// Stage B `computer_hud_display` / delta frames NEVER overtake `POST /voice/cue(working)`.
					beforeFirstDisplay: workingCuePromise,
					// Guarantee `"working"` cue lands before final `"answer"` even for 0ms sync replies!
					beforeFinalDisplay: async () => {
						workingResult = await workingCuePromise;
						return workingResult !== "stale";
					},
				});
				workingResult = await workingCuePromise;
			} finally {
				workingResult = await workingCuePromise.catch(() => "unsupported");
				if (workingResult !== "applied") {
					resetStaleLiveCueOnce();
				}
				trace?.(
					task.controller.signal.aborted
						? "cancelled"
						: outcome.answered
							? "terminal"
							: "undelivered",
				);
				const current = this.activeDirectTasks.get(bindingId);
				const aborted = task.controller.signal.aborted;
				// Two endings owe Swift one `settled`: a turn that ended with nothing to
				// show (`!answered && terminalRun`), and a turn aborted after its answer
				// was already sent to the HUD. A mid-run settle (superseded / interrupted
				// observer) is not proof the turn has nothing to show: `settled` hides the
				// card in Swift, so without an abort only the run's own end may send it.
				// On an abort the terminal write can be dropped after the answer was
				// dispatched (it chains behind the working cue), leaving Swift in its
				// working state; the answer card settles the Pill when it landed, and
				// Swift's `settled` guard makes that post-answer cue a no-op, so the
				// reset still lands exactly once.
				const settleDue = aborted
					? outcome.terminalDisplayAttempted
					: !outcome.answered && outcome.terminalRun;
				if (
					settleDue &&
					workingResult !== "stale" &&
					this.deps.leaseManager.getBindingSessionId(bindingId) ===
						bound.sessionId &&
					(current === undefined || current === task)
				) {
					await this.deps.postVoiceCue(bindingId, "settled", {
						requestId,
						task,
					});
					if (!aborted && outcome.timedOut) {
						// The reply timeout ended a turn that had nothing to show: the
						// working card would just vanish. After the settle, surface the
						// same self-dismissing retry note the daemon's `turn_timeout`
						// uses, in the order the daemon path relays it (settle, note).
						this.deps.noteVoiceOutcome?.(
							bindingId,
							VOICE_REPLY_TIMEOUT_NOTE_CODE,
						);
					}
				}
			}
		});
	}
}

const ADMITTED_UTTERANCE_STATUSES = new Set(["admitted", "queued"]);

/**
 * Validate `/v1/desktop/voice/utterance` admission objects before treating an
 * HTTP 2xx as an admitted turn. Rejects missing/empty/malformed objects and any
 * contradictory or unknown status so raw native transcripts cannot steer a worker.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isUtteranceAdmitted(admission: unknown): boolean {
	if (!isPlainRecord(admission)) return false;
	if ("admitted" in admission && typeof admission.admitted !== "boolean") {
		return false;
	}
	if (admission.admitted === false) return false;
	if ("status" in admission && admission.status !== undefined) {
		return (
			typeof admission.status === "string" &&
			ADMITTED_UTTERANCE_STATUSES.has(admission.status)
		);
	}
	if (admission.admitted === true) return true;
	return (
		(typeof admission.assistant_reply === "string" &&
			admission.assistant_reply.trim().length > 0) ||
		(typeof admission.response === "string" &&
			admission.response.trim().length > 0)
	);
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
