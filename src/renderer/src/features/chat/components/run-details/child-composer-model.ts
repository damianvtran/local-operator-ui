/**
 * The child composer's pure decisions (`docs/SUBAGENT_COMPOSER.md` § 3.1,
 * § 3.3, § 5), kept apart from the hook that acts on them so each rule is a
 * function a test can call without a mount:
 *
 * - WHICH STATE the composer is in for a child (`childComposerMode`): the one
 *   table § 3.1 draws, read off the roster row's folded status plus the
 *   additive live-input fields a messaging-capable runtime publishes;
 * - WHAT A PRESS SENDS (`resolveChildSend`): `resume` only from the settled
 *   state, `delivery` only to a live one, through the parent composer's own
 *   `resolveBusyDelivery` so the chords mean what they mean on the parent;
 * - WHAT A REFUSAL SAYS (`childSendFailure`): the § 3.3 error codes mapped to
 *   the composer's notice, with `resumable` lifted off the body so a race
 *   between paint and press is reported as "send again to resume" rather than
 *   as a failure;
 * - WHAT THE STRIP READS (`childStatusFrontend`, `childJobDuration`): the
 *   child's model/effort answer and roster readings, shaped for the shared strip.
 *
 * Nothing here touches the wire, React, or the draft store.
 */
import type {
	CanonicalFrontendState,
	CanonicalModel,
	DesktopChildStatus,
} from "../../../../../../shared/desktop-session-contract";
import {
	type DeliveryMode,
	resolveBusyDelivery,
} from "../../composer-send-key";
import type { DurationReading } from "../../session-status/session-duration";
import type { ChildStatus, SubagentRow } from "./run-detail-model";

/**
 * The composer's state for one child — § 3.1's rows, named.
 *
 * - `live`: the child is running and a message joins its turn (`injected`).
 * - `pending`: the record exists but the child has not started (the capacity
 *   gate); a message is buffered and lands when it does (`queued`).
 * - `resume`: the child is paused or settled; sending relaunches it with the
 *   text as the follow-up instruction, and ONLY with an explicit `resume: true`.
 * - `unsupported`: the backend predates subagent messaging; the reader keeps
 *   its read-only foot.
 */
export type ChildComposerMode = "live" | "pending" | "resume" | "unsupported";

/** The row facts the mode is decided from — a projection of `SubagentRow`. */
export type ChildComposerRow = {
	status: ChildStatus;
	paused?: boolean;
	inputReady?: boolean;
	streaming?: boolean;
	queuedSteers?: number;
};

export function childComposerMode(
	row: ChildComposerRow,
	messagingEnabled: boolean,
	/**
	 * The runtime answered a send with `child_not_live (resumable)` since the
	 * snapshot last moved: the row still says `running` but the child has
	 * settled under it, so the next press must carry `resume` (§ 3.1's race).
	 */
	settledHint = false,
): ChildComposerMode {
	if (!messagingEnabled) return "unsupported";
	if (settledHint) return "resume";
	/*
	 * `paused` is published beside a `running`/`paused` status by a messaging
	 * runtime (`JobState.paused`); an older runtime folds a live pause into
	 * `cancelled`, which lands on the resume arm below either way.
	 */
	if (row.paused === true) return "resume";
	switch (row.status) {
		case "running":
			return "live";
		case "queued":
			return "pending";
		case "paused":
		case "done":
		case "failed":
		case "cancelled":
		case "interrupted":
		case "gone":
		case "unknown":
			return "resume";
	}
}

/** The body fields one press adds to the parent's message body (§ 3.3). */
export type ChildSendResolution = {
	resume: boolean;
	delivery: DeliveryMode | undefined;
};

/**
 * `resume` only from the settled state and never inferred from anything else;
 * `delivery` only to a child that has a turn to join. A pending child takes the
 * same delivery vocabulary — the runtime buffers it with the message — and a
 * resume takes none, because there is nothing to steer (§ 3.1's third row).
 */
export function resolveChildSend(input: {
	mode: ChildComposerMode;
	chordDelivery: DeliveryMode | null;
	busyDefault: DeliveryMode;
}): ChildSendResolution {
	if (input.mode === "resume") return { resume: true, delivery: undefined };
	return {
		resume: false,
		delivery: resolveBusyDelivery({
			chordDelivery: input.chordDelivery,
			defaultMode: input.busyDefault,
			busy: true,
			/*
			 * `child_input` carries `delivery` from its first version — the
			 * `subagent_messaging` capability IS the busy-delivery capability for a
			 * child — so there is no second gate to consult here.
			 */
			busyDeliverySupported: true,
		}),
	};
}

/** The § 3.3 codes this composer branches on. */
export const CHILD_SEND_CODES = {
	notLive: "child_not_live",
	unknownJob: "unknown_job",
	foreignJob: "foreign_job",
	attachmentMissing: "attachment_missing",
	modelRefused: "model_refused",
	oversized: "oversized",
} as const;

/** What the composer's notice says for one failed child send. */
export type ChildSendFailure = {
	code?: string;
	/** A catalogue key for the app's own sentence, or `undefined` for the backend's. */
	messageKey?:
		| "ui.chat.run_details.composer.error_not_live_resumable"
		| "ui.chat.run_details.composer.error_not_live"
		| "ui.chat.run_details.composer.error_unknown_job"
		| "ui.chat.run_details.composer.error_foreign_job"
		| "ui.chat.run_details.composer.error_attachment_missing"
		| "ui.chat.run_details.composer.unsupported";
	/** The backend's own sentence, when its code has no app sentence. */
	message?: string;
	retry: boolean;
	/**
	 * The child settled under the composer: the next press must resume. Lifted
	 * off `child_not_live`'s `resumable: true` body field.
	 */
	resumable: boolean;
};

/** The shape `DesktopControlError` carries that this classifier reads. */
export type ChildSendErrorLike = {
	status?: number | null;
	code?: string;
	message?: string;
	detail?: unknown;
};

export function childSendFailure(error: unknown): ChildSendFailure {
	const shaped: ChildSendErrorLike =
		typeof error === "object" && error !== null
			? (error as ChildSendErrorLike)
			: {};
	const code = typeof shaped.code === "string" ? shaped.code : undefined;
	const detail =
		typeof shaped.detail === "object" && shaped.detail !== null
			? (shaped.detail as { resumable?: unknown })
			: null;
	const message =
		typeof shaped.message === "string" && shaped.message.trim()
			? shaped.message
			: undefined;
	switch (code) {
		case CHILD_SEND_CODES.notLive: {
			const resumable = detail?.resumable === true;
			return {
				code,
				messageKey: resumable
					? "ui.chat.run_details.composer.error_not_live_resumable"
					: "ui.chat.run_details.composer.error_not_live",
				// A resumable refusal is retried BY THE SAME PRESS with `resume`
				// set, which is what the sentence invites; a non-resumable one has
				// no press that can succeed.
				retry: resumable,
				resumable,
			};
		}
		case CHILD_SEND_CODES.unknownJob:
			return {
				code,
				messageKey: "ui.chat.run_details.composer.error_unknown_job",
				retry: false,
				resumable: false,
			};
		case CHILD_SEND_CODES.foreignJob:
			return {
				code,
				messageKey: "ui.chat.run_details.composer.error_foreign_job",
				retry: false,
				resumable: false,
			};
		case CHILD_SEND_CODES.attachmentMissing:
			return {
				code,
				messageKey: "ui.chat.run_details.composer.error_attachment_missing",
				retry: false,
				resumable: false,
			};
		case CHILD_SEND_CODES.modelRefused:
		case CHILD_SEND_CODES.oversized:
			// The backend's own admission words, verbatim (§ 3.3 reuses the
			// parent's); neither is a press that can succeed unchanged.
			return { code, message, retry: false, resumable: false };
		default:
			break;
	}
	/*
	 * A bare 404 with no code is the route itself missing: a runtime (or route
	 * table) that predates subagent messaging, which the capability gate should
	 * have caught. The sentence is the `unsupported` family's, so every surface
	 * words the same fact the same way (§ 3.3).
	 */
	if (shaped.status === 404 && !code) {
		return {
			messageKey: "ui.chat.run_details.composer.unsupported",
			retry: false,
			resumable: false,
		};
	}
	return { code, message, retry: true, resumable: false };
}

/**
 * One wire model spec as the strip's `CanonicalModel`.
 *
 * Effort is passed in by the caller: the wire's `selected_model` carries no
 * effort fields, and only the effective spec owns the level in force. The
 * roster can fill a missing ID, not name a known status model; and older
 * replies may have a human label, but the full selector is not a name.
 */
const canonicalChildModel = (
	wire: DesktopChildStatus["model"] | DesktopChildStatus["selected_model"],
	options: {
		effort?: string | null;
		rungs?: string[] | null;
		rosterLabel?: string | null;
	} = {},
): CanonicalModel | null => {
	const provider = typeof wire?.provider === "string" ? wire.provider : "";
	const modelId = typeof wire?.model_id === "string" ? wire.model_id : "";
	const wireLabel = typeof wire?.label === "string" ? wire.label.trim() : "";
	const id = modelId || wireLabel || options.rosterLabel || "";
	const displayName =
		typeof wire?.display_name === "string" ? wire.display_name.trim() : "";
	const name = displayName || wireLabel;
	const selector = provider ? `${provider}/${modelId}` : modelId;
	return id
		? {
				provider,
				model_id: id,
				display_name: modelId && name && name !== selector ? name : null,
				reasoning_effort: options.effort ?? null,
				reasoning_efforts: options.rungs ?? null,
			}
		: null;
};

/**
 * The child's `child_status` payload as the strip's `CanonicalFrontendState`.
 *
 * The strip reads `effective_model` (identity, `reasoning_effort`, the
 * `reasoning_efforts` ladder) and `streaming`; the model picker reads
 * `selected_model`'s identity. The wire's `model` is the effective
 * (fallback-aware) spec and its `selected_model` the selected one (what
 * `/model` changes), absent on older backends where both readings mirror.
 * Everything else is nulled or emptied to the shape the type requires unless
 * the roster can supply it. The roster supplies readings that `child_status`
 * does not publish and a provisional model identifier until status resolves
 * the child's model. Neither source is the parent session's frontend.
 */
export function childStatusFrontend(input: {
	sessionId: string;
	status: DesktopChildStatus | null;
	row: Pick<
		SubagentRow,
		| "modelLabel"
		| "streaming"
		| "contextTokens"
		| "contextWindow"
		| "subtreeCost"
		| "subtreeCostKnowledge"
	>;
}): CanonicalFrontendState {
	const status = input.status;
	const effort = typeof status?.effort === "string" ? status.effort : null;
	const rungs = Array.isArray(status?.effort_choices)
		? status.effort_choices.filter(
				(rung): rung is string => typeof rung === "string" && rung !== "",
			)
		: null;
	const effective = canonicalChildModel(status?.model ?? null, {
		effort,
		rungs,
		rosterLabel: input.row.modelLabel,
	});
	// An older backend sends no `selected_model`: the selected reading then
	// mirrors effective (the wire sends the same spec for both a settled
	// child), rather than inventing an identity from the roster label.
	const selected = status?.selected_model
		? canonicalChildModel(status.selected_model)
		: effective;
	return {
		state_version: 0,
		session_id: input.sessionId,
		epoch: "",
		sequence: 0,
		cwd: "",
		conversation_title: "",
		conversation_title_user_set: false,
		conversation_title_forked: false,
		goal: "",
		active_agent: "",
		active_team: "",
		selected_model: selected,
		effective_model: effective,
		/*
		 * The ROW's flag first: it rides the session's `frontend_update` channel
		 * and moves with the child, while `child_status.streaming` is a one-shot
		 * read at open (and after a pick) that goes stale the moment the child's
		 * step ends. The status read is the fallback for a roster row an older
		 * runtime publishes without the field (agent review round 1, m1).
		 */
		streaming:
			typeof input.row.streaming === "boolean"
				? input.row.streaming
				: status?.streaming === true,
		generation: 0,
		pending_gate: null,
		history_cursor: null,
		live_events: [],
		queued_steering: [],
		jobs: [],
		todos: [],
		wakes: [],
		monitors: [],
		mcp_servers: [],
		model_catalogue: [],
		context_tokens: input.row.contextTokens,
		context_is_estimate: input.row.contextTokens === null ? null : false,
		context_window: input.row.contextWindow,
		context_breakdown: null,
		// The roster amount already includes this child's descendants. Feed it
		// to the strip once, without an additional descendant sum or repricing.
		cumulative_parent_cost: input.row.subtreeCost,
		subagent_cost: null,
		cost_knowledge: input.row.subtreeCostKnowledge,
	};
}

/** Elapsed job time, not the parent's banked processing time. */
export function childJobDuration(
	row: Pick<
		SubagentRow,
		"status" | "paused" | "startSeconds" | "settledSeconds"
	>,
	measuredAtMs: number,
	measuredAtRealMs: number,
): DurationReading | null {
	const { status, startSeconds, settledSeconds } = row;
	if (startSeconds === null) return null;
	if (settledSeconds !== null) {
		return settledSeconds >= startSeconds
			? { banked: settledSeconds - startSeconds, startedAt: null }
			: null;
	}
	// A queued job or a settled row missing its end does not have a live clock.
	if (status !== "running" || row.paused) return null;
	// Same clock mapping as the reader header, expressed as the shared ticker's
	// start instant. Preview frames can use a pinned clock without epoch drift.
	return {
		banked: 0,
		startedAt: startSeconds * 1000 + (measuredAtRealMs - measuredAtMs),
	};
}

/**
 * The Send control's tooltip while the child is live and text is typed, in the
 * CHILD'S terms (design round 1, D1): the parent's `steer_hint_*` keys end in
 * "Esc stops the turn", and Esc never stops a child from this box (it recalls a
 * queued steer, or leaves the reader). Follow the configured busy default.
 */
export const childSteerHintKey = (
	busyDefault: DeliveryMode,
):
	| "ui.chat.run_details.composer.steer_hint_steer"
	| "ui.chat.run_details.composer.steer_hint_queue"
	| "ui.chat.run_details.composer.steer_hint_both" => {
	if (busyDefault === "queue")
		return "ui.chat.run_details.composer.steer_hint_queue";
	if (busyDefault === "both")
		return "ui.chat.run_details.composer.steer_hint_both";
	return "ui.chat.run_details.composer.steer_hint_steer";
};

/** The draft-store key one child's composer holds its text under (§ 5). */
export const childDraftKey = (sessionId: string, jobId: string): string =>
	`subagent:${sessionId}:${jobId}`;

/** The push-to-talk registration one child's composer owns (§ 5). */
export const childSpeechRegistrationId = (jobId: string): string =>
	`subagent:${jobId}`;
