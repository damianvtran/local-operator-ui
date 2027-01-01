/**
 * Persistent per-lease SSE session stream (`GET /v1/desktop/sessions/{id}/events`),
 * non-blocking `POST /v1/desktop/sessions/{id}/warm`, real-time streaming delta
 * coalescer, active `ComputerUseWorker` tracker, and fail-fast `/history` fallback.
 *
 * Key latency & correctness properties:
 * - ONE persistent SSE connection stays open across turns, holding Core's bridge
 *   alive so `/warm` is never cancelled and warm turns pay `0ms` SSE connect cost.
 * - First public `text_delta` pushes to `/hud/display` at `0ms` debounce;
 *   subsequent deltas coalesce every `35ms`; reasoning / thinking / tool-arg
 *   blocks are strictly filtered out.
 * - Live `baselineAssistantIds` maintenance from SSE frames eliminates post-turn
 *   `GET /history?limit=10` round-trips.
 * - `404`/`410` (confirmed session gone) or `session_deleted` SSE frame revokes
 *   ONLY the matching lease revision.
 * - Fail-fast history fallback immediately stops on `401`/`403`/`404`/`405`
 *   (zero 200ms x 30s poll storm).
 */

import type { BackendRelay, ComputerSessionLease } from "./session-lease";

const TRAILING_SLASH_RE = /\/$/;
/** Wire text cap for `/hud/display` — raised from 240 -> 2,000 chars (no silent 240-char truncation). */
export const HUD_TEXT_MAX_CHARS = 2_000;
/** Wire step label cap for `computer_hud_display.step`. */
export const HUD_STEP_MAX_CHARS = 120;
const ASSISTANT_REPLY_TIMEOUT_MS = 120_000;
const ASSISTANT_POLL_INTERVAL_MS = 200;
const DELTA_COALESCE_MS = 35;
const RECONNECT_BACKOFF_MS: readonly number[] = [150, 400, 1_000, 2_500, 5_000];

export type ComputerHudState =
	| "ack"
	| "acting"
	| "thinking"
	| "answering"
	| "delegated"
	| "done"
	| "error";

export type ComputerHudMode = "replace" | "append" | "clear";

export type ComputerHudSource = "system1" | "system2";

export interface ComputerHudDisplayPayload {
	text: string;
	state: ComputerHudState;
	step?: string | null;
	speak?: boolean;
	mode?: ComputerHudMode;
	turn_id?: string;
	await_settlement?: boolean;
	message_id?: string;
	generation: number;
	hud_seq: number;
	source: ComputerHudSource;
}

export interface ComputerHudDisplayEvent {
	text: string;
	state: ComputerHudState;
	step: string | null;
	speak: boolean;
	mode: ComputerHudMode;
	turnId: string;
	messageId: string;
	generation: number;
	hudSeq: number;
	source: ComputerHudSource;
	isTerminal: boolean;
}

type SettlementOutcome = "complete" | "stopped";

function matchesSettlement(
	payload: Record<string, unknown>,
	id: string,
	generation: number,
): payload is Record<string, unknown> & { outcome: SettlementOutcome } {
	return (
		payload.type === "computer_turn_settled" &&
		payload.turn_id === id &&
		payload.generation === generation &&
		(payload.outcome === "complete" || payload.outcome === "stopped")
	);
}

export interface ObserveTurnSettlement {
	answer: string;
	/** Absent on legacy Core. Losing an ephemeral marker must also fail quiet. */
	outcome?: SettlementOutcome;
	/**
	 * True when the settle reflects the run's own end: a terminal lifecycle event
	 * (`agent_end`, `turn_cancelled`, `error`, a `turn_end` that closed the run), a
	 * completed answer, or observation ending (stop, timeout, stream loss, deletion).
	 * False when the observer was released while the run keeps going — supersession
	 * by a newer turn, or an interrupted pre-observe replay. Callers must never treat
	 * a non-terminal settle as "nothing to show": the run may still paint a card.
	 */
	terminalRun: boolean;
	/**
	 * True when the settle came from the assistant reply timeout rather than from
	 * the run itself: the provider (or a queued follow-up) produced nothing within
	 * the observation window, so a caller that displayed nothing must surface an
	 * outcome instead of vanishing silently.
	 */
	timedOut: boolean;
	explicitHudSeen: boolean;
	lastHudText: string;
	lastHudTerminal: boolean;
	system2HudOwned: boolean;
	latestAssistantMessageId: string;
}

/**
 * `turn_end` closes ONE MODEL CALL, not the run: the harness emits one per tool step
 * (`local_operator/harness/types.py`: "one turn_end: one model call finished"),
 * carrying that step's `tool_results`, and a step that asked for a tool also reports
 * `message.tool_calls`. Those frames must never settle the HUD turn observer: a
 * tool-step `turn_end` settled it with an empty answer mid-run (live voice
 * 2026-12-25 22:42:23.654, the same millisecond as the first tool call) and the real
 * answer was neither displayed nor spoken. A bare legacy `{type:"turn_end"}` (no
 * `tool_results` and no `tool_calls`) still ends the run.
 */
function turnEndContinuesRun(payload: Record<string, unknown>): boolean {
	const nonEmpty = (value: unknown): boolean =>
		Array.isArray(value) && value.length > 0;
	const message =
		payload.message && typeof payload.message === "object"
			? (payload.message as Record<string, unknown>)
			: null;
	return nonEmpty(payload.tool_results) || nonEmpty(message?.tool_calls);
}

const VALID_HUD_STATES = new Set<ComputerHudState>([
	"ack",
	"acting",
	"thinking",
	"answering",
	"delegated",
	"done",
	"error",
]);

const VALID_HUD_MODES = new Set<ComputerHudMode>([
	"replace",
	"append",
	"clear",
]);

const VALID_HUD_SOURCES = new Set<ComputerHudSource>(["system1", "system2"]);

const CONTROL_CHARS_EXCEPT_NEWLINE_TAB_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional D4 HUD control-char strip
	/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const ALL_CONTROL_CHARS_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional D4 HUD step control-char strip
	/[\x00-\x1f\x7f]/g;

const NON_PUBLIC_EVENT_TYPES = new Set([
	"thinking_delta",
	"reasoning_delta",
	"thought_delta",
	"tool_call_delta",
	"tool_input_delta",
	"tool_args_delta",
	"input_json_delta",
]);

const NON_PUBLIC_BLOCK_TYPES = new Set([
	"thinking",
	"reasoning",
	"redacted_thinking",
	"thought",
	"tool_use",
	"tool_call",
	"tool_result",
	"tool_input",
	"tool_args",
	"input_json_delta",
	"server_tool_use",
]);

const LEGACY_NO_SSE_DETAILS = new Set(["no_sse", "no_sse_in_legacy_mock"]);
const SESSION_DELETED_CODES = new Set([
	"session_not_found",
	"session_deleted",
	"unknown_session",
	"session_gone",
]);

export function compactHudText(raw: string): string {
	const clean = raw
		.replace(ALL_CONTROL_CHARS_RE, " ")
		.replace(/\s+/g, " ")
		.trim();
	return clean.length > HUD_TEXT_MAX_CHARS
		? `${clean.slice(0, HUD_TEXT_MAX_CHARS - 3)}...`
		: clean;
}

/**
 * D4 sanitizer for structured `computer_hud_display` text: strips control chars,
 * preserves intentional line breaks (for multi-line / `append` cards), and clamps
 * strictly to `HUD_TEXT_MAX_CHARS` (2,000).
 */
export function sanitizeHudDisplayText(raw: string): string {
	const normalized = raw
		.replace(/\r\n?/g, "\n")
		.replace(CONTROL_CHARS_EXCEPT_NEWLINE_TAB_RE, "")
		.replace(/\t/g, " ")
		.split("\n")
		.map((line) => line.replace(/ {2,}/g, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return normalized.length > HUD_TEXT_MAX_CHARS
		? `${normalized.slice(0, HUD_TEXT_MAX_CHARS - 3)}...`
		: normalized;
}

export function sanitizeHudStep(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const clean = raw
		.replace(ALL_CONTROL_CHARS_RE, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!clean) return null;
	return clean.length > HUD_STEP_MAX_CHARS
		? `${clean.slice(0, HUD_STEP_MAX_CHARS - 3)}...`
		: clean;
}

function isSettlementAck(
	hud: ComputerHudDisplayPayload,
): hud is ComputerHudDisplayPayload & { turn_id: string } {
	return (
		hud.source === "system1" &&
		hud.state === "ack" &&
		Boolean(hud.turn_id) &&
		hud.await_settlement === true
	);
}

function parseComputerHudDisplayPayload(
	payload: Record<string, unknown>,
): ComputerHudDisplayPayload | null {
	const state = payload.state;
	if (
		typeof state !== "string" ||
		!VALID_HUD_STATES.has(state as ComputerHudState)
	) {
		return null;
	}
	const source = payload.source;
	if (
		typeof source !== "string" ||
		!VALID_HUD_SOURCES.has(source as ComputerHudSource)
	) {
		return null;
	}
	const rawMode = payload.mode === undefined ? "replace" : payload.mode;
	if (
		typeof rawMode !== "string" ||
		!VALID_HUD_MODES.has(rawMode as ComputerHudMode)
	) {
		return null;
	}
	const generation = payload.generation;
	const hudSeq = payload.hud_seq;
	if (
		typeof generation !== "number" ||
		!Number.isInteger(generation) ||
		generation < 0 ||
		typeof hudSeq !== "number" ||
		!Number.isInteger(hudSeq) ||
		hudSeq < 0
	) {
		return null;
	}
	const text = typeof payload.text === "string" ? payload.text : "";
	const step = sanitizeHudStep(payload.step);
	const speak = payload.speak === true;
	const turnId =
		typeof payload.turn_id === "string" ? payload.turn_id.trim() : "";
	const messageId =
		typeof payload.message_id === "string" ? payload.message_id.trim() : "";
	return {
		text,
		state: state as ComputerHudState,
		step,
		speak,
		mode: rawMode as ComputerHudMode,
		turn_id: turnId,
		await_settlement: payload.await_settlement === true,
		message_id: messageId,
		generation,
		hud_seq: hudSeq,
		source: source as ComputerHudSource,
	};
}

export function extractRawTextFromContent(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const item of content) {
			if (typeof item === "string") {
				parts.push(item);
			} else if (item && typeof item === "object") {
				const block = item as Record<string, unknown>;
				// Durable rows are dumped with Pydantic `exclude_defaults=True`,
				// omitting the default `type: "text"` discriminant (desktop-session-contract.ts).
				// Strictly exclude reasoning, thinking, and tool-arg blocks!
				if (
					(block.type === undefined || block.type === "text") &&
					typeof block.text === "string"
				) {
					parts.push(block.text);
				}
			}
		}
		return parts.join(" ");
	}
	return "";
}

export function extractTextFromContent(content: unknown): string {
	return compactHudText(extractRawTextFromContent(content));
}

export function readSnapshotStreamingFlag(
	payload: Record<string, unknown>,
): boolean | undefined {
	const frontend =
		payload.frontend && typeof payload.frontend === "object"
			? (payload.frontend as Record<string, unknown>)
			: null;
	const nestedSnapshot =
		frontend?.snapshot && typeof frontend.snapshot === "object"
			? (frontend.snapshot as Record<string, unknown>)
			: null;
	if (typeof nestedSnapshot?.streaming === "boolean") {
		return nestedSnapshot.streaming;
	}
	if (typeof frontend?.streaming === "boolean") {
		return frontend.streaming;
	}
	if (typeof payload.streaming === "boolean") {
		return payload.streaming;
	}
	return undefined;
}

export function readFrontendUpdateStreamingFlag(
	payload: Record<string, unknown>,
): boolean | undefined {
	const changes =
		payload.changes && typeof payload.changes === "object"
			? (payload.changes as Record<string, unknown>)
			: null;
	if (typeof changes?.streaming === "boolean") {
		return changes.streaming;
	}
	const frontend =
		payload.frontend && typeof payload.frontend === "object"
			? (payload.frontend as Record<string, unknown>)
			: null;
	if (typeof frontend?.streaming === "boolean") {
		return frontend.streaming;
	}
	if (typeof payload.streaming === "boolean") {
		return payload.streaming;
	}
	return undefined;
}

/**
 * Extract ONLY an explicit synchronous assistant answer (never `MessageAdmission.detail`,
 * never a user's own dictated transcript or prompt).
 */
export function extractSynchronousAssistantReply(
	raw: unknown,
	userPrompt?: string,
): string {
	if (!raw || typeof raw !== "object") return "";
	const obj = raw as Record<string, unknown>;
	const candidate =
		(typeof obj.response === "string" && obj.response) ||
		(typeof obj.reply === "string" && obj.reply) ||
		(typeof obj.assistant_reply === "string" && obj.assistant_reply) ||
		(typeof obj.answer === "string" && obj.answer) ||
		"";
	const clean = compactHudText(candidate);
	if (!clean) return "";
	if (userPrompt && clean === compactHudText(userPrompt)) {
		return "";
	}
	return clean;
}

export function extractHistoryEntries(
	body: unknown,
): Array<Record<string, unknown>> {
	if (!body || typeof body !== "object") return [];
	const root = body as Record<string, unknown>;
	const result =
		root.result && typeof root.result === "object"
			? (root.result as Record<string, unknown>)
			: root;
	const payload =
		result.payload && typeof result.payload === "object"
			? (result.payload as Record<string, unknown>)
			: result;
	const history =
		payload.history && typeof payload.history === "object"
			? (payload.history as Record<string, unknown>)
			: payload;
	const list = Array.isArray(history.entries)
		? history.entries
		: Array.isArray(result.entries)
			? result.entries
			: Array.isArray(result.messages)
				? result.messages
				: [];
	return list.filter(
		(row): row is Record<string, unknown> =>
			Boolean(row) && typeof row === "object",
	);
}

export function entryIdOf(entry: Record<string, unknown>): string {
	if (typeof entry.id === "string" && entry.id) return entry.id;
	const payload =
		entry.payload && typeof entry.payload === "object"
			? (entry.payload as Record<string, unknown>)
			: null;
	if (payload && typeof payload.id === "string" && payload.id) {
		return payload.id;
	}
	return "";
}

export function assistantTextOfEntry(entry: Record<string, unknown>): string {
	const payload =
		entry.payload && typeof entry.payload === "object"
			? (entry.payload as Record<string, unknown>)
			: entry;
	if (payload.role !== "assistant") return "";
	const fromContent = extractTextFromContent(payload.content);
	if (fromContent) return fromContent;
	if (typeof payload.text === "string") return compactHudText(payload.text);
	if (typeof payload.response === "string") {
		return compactHudText(payload.response);
	}
	return "";
}

export function collectBaselineAssistantIds(body: unknown): Set<string> {
	const ids = new Set<string>();
	for (const entry of extractHistoryEntries(body)) {
		const payload =
			entry.payload && typeof entry.payload === "object"
				? (entry.payload as Record<string, unknown>)
				: entry;
		if (payload.role !== "assistant") continue;
		const id = entryIdOf(entry);
		if (id) ids.add(id);
	}
	return ids;
}

export function findNewAssistantReply(
	body: unknown,
	baselineIds: Set<string>,
): { text: string; id: string } {
	const entries = extractHistoryEntries(body);
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		const id = entryIdOf(entry);
		if (id && baselineIds.has(id)) continue;
		const text = assistantTextOfEntry(entry);
		if (text) return { text, id };
	}
	return { text: "", id: "" };
}

export function sleepAbortable(
	ms: number,
	signal?: AbortSignal,
): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise<void>((resolvePromise) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolvePromise();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolvePromise();
		}, ms);
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function isNonPublicBlock(payload: Record<string, unknown>): boolean {
	for (const key of [
		"block_type",
		"content_type",
		"part_type",
		"channel",
	] as const) {
		const v = payload[key];
		if (typeof v === "string" && NON_PUBLIC_BLOCK_TYPES.has(v.toLowerCase())) {
			return true;
		}
	}
	const deltaObj =
		payload.delta && typeof payload.delta === "object"
			? (payload.delta as Record<string, unknown>)
			: null;
	if (
		deltaObj &&
		typeof deltaObj.type === "string" &&
		NON_PUBLIC_BLOCK_TYPES.has(deltaObj.type.toLowerCase())
	) {
		return true;
	}
	return false;
}

function extractWorkerIdFromRecord(
	rec: Record<string, unknown>,
): string | null {
	for (const key of ["worker_id", "active_worker_id"] as const) {
		const value = rec[key];
		if (typeof value === "string" && value.trim().length > 0) {
			return value.trim();
		}
	}
	return null;
}

export interface ObserveTurnOptions {
	lease: ComputerSessionLease;
	relay: BackendRelay;
	requestId: string;
	baselineAssistantIds: Set<string>;
	signal: AbortSignal;
	userPrompt?: string;
	/** Minimum accepted `computer_hud_display` generation for steered turns (ARCH-3/CODE-W2-3). */
	minHudGeneration?: number;
	/** When true, rejects pre-steer `computer_hud_display` frames with `generation <= lastObservedHudGeneration`. */
	isSteer?: boolean;
	/**
	 * A voice follow-up admitted while an earlier turn is still running is queued
	 * onto that run, so its answer can only arrive after the run ends. With this
	 * set, the reply timeout reports through `onReplyTimeout` and re-arms instead
	 * of settling the observer: the queued answer still reaches the HUD.
	 */
	retainOnReplyTimeout?: boolean;
	/** Invoked once when a retained observation reaches its reply timeout. */
	onReplyTimeout?: () => void;
	onStreamingDelta?: (text: string) => void;
	onHudDisplay?: (event: ComputerHudDisplayEvent) => void;
	onTurnSettled?: (settlement: ObserveTurnSettlement) => void;
}

type ConnectOutcome =
	| "connected"
	| "unsupported"
	| "auth_error"
	| "deleted"
	| "error"
	| "aborted";

interface ActiveTurnObserver {
	turnSeq: number;
	requestId: string;
	cleanPrompt: string;
	baselineIds: Set<string>;
	streamingText: string;
	latestAssistantText: string;
	latestAssistantMessageId: string;
	sawStreamingTrue: boolean;
	firstDeltaEmitted: boolean;
	lastEmittedDelta: string;
	minHudGeneration: number;
	lastHudGeneration: number;
	lastHudSeq: number;
	/** Host ACK opts in for exactly (turn ID, lastHudGeneration). */
	managed?: { id: string; outcome?: SettlementOutcome };
	system2HudOwned: boolean;
	explicitHudSeen: boolean;
	lastHudText: string;
	lastHudTerminal: boolean;
	heldHudDisplay: ComputerHudDisplayEvent | null;
	heldStreamingDirty: boolean;
	coalesceTimer: ReturnType<typeof setTimeout> | null;
	timeoutTimer: ReturnType<typeof setTimeout> | null;
	/** Settled by the reply timeout rather than by the run's own progress. */
	timedOut: boolean;
	retainOnReplyTimeout: boolean;
	replyTimeoutNotified: boolean;
	onReplyTimeout?: () => void;
	onStreamingDelta?: (text: string) => void;
	onHudDisplay?: (event: ComputerHudDisplayEvent) => void;
	onTurnSettled?: (settlement: ObserveTurnSettlement) => void;
	finished: boolean;
	resolve: (result: { answer: string; fallbackToHistory: boolean }) => void;
	cleanupAbort: () => void;
}

interface EarlyTurnBuffer {
	turnSeq: number;
	minHudGeneration: number;
	hudOnly: boolean;
	frames: Array<{ frame: Record<string, unknown>; hud: boolean }>;
	managed?: {
		id: string;
		generation: number;
		settled: boolean;
		disconnected?: boolean;
	};
	requireAck?: boolean;
}

export interface ComputerSessionStreamManagerDeps {
	getFetch: () => typeof fetch;
	onSessionDeleted: (lease: ComputerSessionLease) => Promise<void> | void;
	log: {
		info: (msg: string) => void;
		warn: (msg: string) => void;
		error: (msg: string, err?: unknown) => void;
	};
	/** Override for the 120 s assistant reply timeout (used in tests). */
	assistantReplyTimeoutMs?: number;
}

export class ComputerSessionStreamManager {
	private readonly deps: ComputerSessionStreamManagerDeps;

	private attachedLease: ComputerSessionLease | null = null;
	private attachedRelay: BackendRelay | null = null;
	private attachedGeneration = 0;

	private connected = false;
	private connecting = false;
	private everConnectedForLease = false;
	private sseUnsupported = false;
	private authFailed = false;
	private warmSentForLeaseKey: string | null = null;

	private streaming = false;
	private activeWorker: { id: string; stopOnly: boolean } | null = null;
	// Speech onset can precede WS admission even on an idle lease. Never
	// share this candidate with the current POST's unobserved response.
	private bargeInBuffer: EarlyTurnBuffer | null = null;

	private connectController: AbortController | null = null;
	private activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private reconnectAttempt = 0;
	private connectWaiters: Array<(outcome: ConnectOutcome) => void> = [];

	private turnSeqCounter = 0;
	private activeTurn: ActiveTurnObserver | null = null;
	/** Bounded early frames belonging to the current POST until its observer attaches. */
	private preObserveBuffer: EarlyTurnBuffer | null = null;
	private lastObservedHudGeneration = -1;
	private readonly assistantReplyTimeoutMs: number;

	constructor(deps: ComputerSessionStreamManagerDeps) {
		this.deps = deps;
		this.assistantReplyTimeoutMs =
			deps.assistantReplyTimeoutMs ?? ASSISTANT_REPLY_TIMEOUT_MS;
	}

	get isStreaming(): boolean {
		return this.streaming;
	}

	get activeWorkerId(): string | null {
		return this.activeWorker?.stopOnly ? null : this.workerIdForStop;
	}

	get workerIdForStop(): string | null {
		return this.activeWorker?.id ?? null;
	}

	/** A later submission must never inherit the previous answer's Stop target. */
	clearStopOnlyWorker(): void {
		if (this.activeWorker?.stopOnly) this.activeWorker = null;
	}

	get isConnected(): boolean {
		return this.connected;
	}

	isConnectedForLease(lease: ComputerSessionLease): boolean {
		return (
			this.connected &&
			this.attachedLease !== null &&
			this.attachedLease.key === lease.key &&
			this.attachedLease.sessionId === lease.sessionId &&
			this.attachedRelay !== null &&
			this.attachedRelay.url === lease.relay.url &&
			this.attachedRelay.token === lease.relay.token
		);
	}

	/**
	 * Immediately fence late streaming deltas from a superseded response when the
	 * user starts speaking a barge-in steer (without closing SSE or interrupting Core).
	 */
	fenceForBargeIn(): void {
		if (this.bargeInBuffer) return;
		this.bargeInBuffer = {
			turnSeq: this.turnSeqCounter,
			minHudGeneration: this.lastObservedHudGeneration + 1,
			hudOnly: true,
			requireAck: true,
			frames: [],
		};
		if (this.activeTurn?.coalesceTimer) {
			clearTimeout(this.activeTurn.coalesceTimer);
			this.activeTurn.coalesceTimer = null;
		}
	}

	/**
	 * D7: Release a temporary barge-in HUD hold when interrupting speech was NOT admitted
	 * (`filtered_bystander`, `insufficient_audio`, `transcript.refused`), replaying the
	 * latest held HUD update or streaming delta so the still-running turn resumes cleanly.
	 */
	releaseBargeInFence(): void {
		if (!this.bargeInBuffer) return;
		this.bargeInBuffer = null;
		const turn = this.activeTurn;
		if (!turn) return;
		const heldHud = turn.heldHudDisplay;
		turn.heldHudDisplay = null;
		if (heldHud && turn.managed?.outcome !== "stopped") {
			turn.onHudDisplay?.(heldHud);
		}
		if (turn.managed?.outcome) {
			this.settleActiveTurn(turn, "", false);
			return;
		}
		if (turn.heldStreamingDirty && !turn.system2HudOwned) {
			turn.heldStreamingDirty = false;
			this.emitStreamingDelta(turn);
		}
	}

	/** Synchronously advance turn sequence so late deltas from an older turn are dropped. */
	advanceTurnSequence(options: { admitBargeIn?: boolean } = {}): number {
		this.turnSeqCounter += 1;
		const candidate = options.admitBargeIn ? this.bargeInBuffer : null;
		if (candidate && this.preObserveBuffer?.managed) {
			// Even a completed held POST can still be waiting on /direct/ack.
			// Fence its generation, but never reassign its frames to the next task.
			this.lastObservedHudGeneration = Math.max(
				this.lastObservedHudGeneration,
				this.preObserveBuffer.managed.generation,
			);
		}
		this.preObserveBuffer = candidate?.managed
			? { ...candidate, turnSeq: this.turnSeqCounter }
			: null;
		this.bargeInBuffer = null;
		if (this.activeTurn && !this.activeTurn.finished) {
			// Superseded: the previous turn's run is still going under the newer
			// observer, so this release is not the run's end.
			this.settleActiveTurn(this.activeTurn, "", false, false);
		}
		return this.turnSeqCounter;
	}

	/**
	 * Arm bounded pre-observe buffering right before `POST /messages` so 0 ms Lane-1
	 * `computer_hud_display` frames arriving while HTTP 200 decodes are never missed.
	 */
	armPreObserveBuffer(
		options: { isSteer?: boolean; requireAck?: boolean } = {},
	): number {
		const turnSeq = this.turnSeqCounter;
		const isSteer = options.isSteer === true;
		this.preObserveBuffer = {
			turnSeq,
			minHudGeneration: isSteer ? this.lastObservedHudGeneration + 1 : 0,
			hudOnly: isSteer,
			requireAck: options.requireAck,
			frames: [],
		};
		return turnSeq;
	}

	get hasBufferedSettlementAck(): boolean {
		return Boolean(this.preObserveBuffer?.managed);
	}

	private bufferBeforeObservation(
		buf: EarlyTurnBuffer,
		frame: Record<string, unknown>,
		payload: Record<string, unknown>,
	): void {
		const type = frame.type === "event" ? payload.type : null;
		const hud =
			type === "computer_hud_display"
				? parseComputerHudDisplayPayload(payload)
				: null;
		if (hud && hud.generation < buf.minHudGeneration) return;
		// STT can span the previous legacy turn's trailing agent_end. Only
		// a HUD ACK can establish a new boundary before voice admission.
		if (buf.requireAck && !buf.frames.length && hud?.state !== "ack") return;
		if (
			hud &&
			isSettlementAck(hud) &&
			(!buf.managed || hud.generation > buf.managed.generation)
		) {
			// The ACK is a new boundary: an earlier generic end or a full
			// pre-ACK burst must never settle or crowd out this generation.
			buf.frames.length = 0;
			buf.managed = {
				id: hud.turn_id,
				generation: hud.generation,
				settled: false,
			};
		}
		// A superseded POST can finish inside the next POST's window. Freeze
		// only that generation, not the newer host ACK handled above.
		if (buf.managed?.settled) return;
		if (type === "computer_turn_settled") {
			if (
				!buf.managed ||
				!matchesSettlement(payload, buf.managed.id, buf.managed.generation)
			)
				return;
			buf.managed.settled = true;
		} else if (hud) {
			if (
				buf.managed &&
				(hud.turn_id !== buf.managed.id ||
					hud.generation !== buf.managed.generation)
			)
				return;
		} else if (buf.hudOnly || type === "computer_hud_display") {
			return;
		}
		// Keep the existing bound, but pin the negotiated ACK and make
		// room for later HUD updates and the matching marker (even on steer).
		if (buf.frames.length === 32) {
			if (!buf.managed || (!hud && !buf.managed.settled)) return;
			// Prefer shedding generic traffic, even if a terminal arrived
			// very early and the rest of the burst was all chat events.
			const generic = buf.frames.findIndex((entry) => !entry.hud);
			buf.frames.splice(generic < 0 ? 1 : generic, 1);
		}
		buf.frames.push({ frame, hud: Boolean(hud) });
	}

	/** Discard any buffered pre-observe frames (e.g. when `POST /messages` fails or aborts). */
	clearPreObserveBuffer(expectedTurnSeq?: number): void {
		if (
			expectedTurnSeq === undefined ||
			this.preObserveBuffer?.turnSeq === expectedTurnSeq
		) {
			this.preObserveBuffer = null;
		}
	}

	/**
	 * Open (or keep open) ONE persistent SSE stream for `lease`.
	 * Idempotent when already connected/connecting for the exact same
	 * `(key, sessionId, relay.url, relay.token)`.
	 */
	attachLease(
		lease: ComputerSessionLease,
		relay: BackendRelay = lease.relay,
	): void {
		const sameTarget =
			this.attachedLease !== null &&
			this.attachedLease.key === lease.key &&
			this.attachedLease.sessionId === lease.sessionId &&
			this.attachedRelay !== null &&
			this.attachedRelay.url === relay.url &&
			this.attachedRelay.token === relay.token;

		if (sameTarget) {
			this.attachedLease = lease;
			if (this.connected || this.connecting) {
				return;
			}
			// Re-open if a prior transient disconnect or fallback cleared the socket.
			this.clearReconnectTimer();
			this.sseUnsupported = false;
			this.authFailed = false;
			void this.startConnectLoop(this.attachedGeneration, lease, relay);
			return;
		}

		this.detach();
		this.attachedGeneration += 1;
		this.attachedLease = lease;
		this.attachedRelay = { url: relay.url, token: relay.token };
		this.everConnectedForLease = false;
		this.sseUnsupported = false;
		this.authFailed = false;
		this.warmSentForLeaseKey = null;
		this.reconnectAttempt = 0;
		this.streaming = false;
		this.activeWorker = null;
		this.bargeInBuffer = null;
		void this.startConnectLoop(
			this.attachedGeneration,
			lease,
			this.attachedRelay,
		);
	}

	/** Detach persistent SSE only when it is attached to the matching lease key. */
	detachIfMatching(leaseKey: string): void {
		if (this.attachedLease?.key === leaseKey) {
			this.detach();
		}
	}

	/** Cleanly tear down the persistent SSE connection and any active turn observer. */
	detach(): void {
		this.attachedGeneration += 1;
		this.clearReconnectTimer();
		const reader = this.activeReader;
		this.activeReader = null;
		if (this.connectController) {
			this.connectController.abort();
			this.connectController = null;
		}
		void reader?.cancel().catch(() => {});
		this.connected = false;
		this.connecting = false;
		this.everConnectedForLease = false;
		this.sseUnsupported = false;
		this.authFailed = false;
		this.warmSentForLeaseKey = null;
		this.streaming = false;
		this.activeWorker = null;
		this.bargeInBuffer = null;
		this.preObserveBuffer = null;
		this.lastObservedHudGeneration = -1;
		this.attachedLease = null;
		this.attachedRelay = null;
		this.resolveConnectWaiters("aborted");
		if (this.activeTurn && !this.activeTurn.finished) {
			this.settleActiveTurn(this.activeTurn, "", false);
		}
	}

	/**
	 * Observe a turn's real-time deltas and final answer on the persistent SSE stream,
	 * falling back to fail-fast `/history` polling ONLY when SSE is unsupported on a
	 * legacy backend (NEVER polling on 401/403/404/405).
	 */
	async observeTurn(options: ObserveTurnOptions): Promise<string> {
		const {
			lease,
			relay,
			requestId,
			baselineAssistantIds,
			signal,
			userPrompt,
		} = options;
		if (signal.aborted) return "";

		const matchingPreObserve =
			this.preObserveBuffer &&
			this.preObserveBuffer.turnSeq === this.turnSeqCounter
				? this.preObserveBuffer
				: null;
		const pendingPreObserve = matchingPreObserve?.frames ?? [];
		const early = matchingPreObserve?.managed;
		// The interrupted POST still participates in generation/ID bookkeeping,
		// but its buffered cards must never be queued for Swift on admission.
		const interrupted = early?.disconnected && !early.settled;
		const minHudGeneration = Math.max(
			0,
			options.minHudGeneration ??
				matchingPreObserve?.minHudGeneration ??
				(options.isSteer ? this.lastObservedHudGeneration + 1 : 0),
		);
		const turnSeq = this.advanceTurnSequence();
		const cleanPrompt = userPrompt ? compactHudText(userPrompt) : "";

		// Ensure the persistent SSE stream is attached to this exact verified lease + relay.
		this.attachLease(lease, relay);

		// Register the turn observer BEFORE awaiting initial SSE connect so no frame
		// arriving in the initial snapshot/burst can ever be missed.
		const mergedBaseline = new Set<string>(baselineAssistantIds);
		for (const id of lease.baselineAssistantIds) {
			mergedBaseline.add(id);
		}

		const turnPromise = new Promise<{
			answer: string;
			fallbackToHistory: boolean;
		}>((resolve) => {
			const onAbort = () => {
				if (this.activeTurn?.turnSeq === turnSeq) {
					this.settleActiveTurn(this.activeTurn, "", false);
				}
			};
			signal.addEventListener("abort", onAbort, { once: true });
			const armReplyTimeout = (
				turn: ActiveTurnObserver,
			): ReturnType<typeof setTimeout> => {
				const timer = setTimeout(() => {
					if (turn.finished || this.activeTurn?.turnSeq !== turn.turnSeq) {
						return;
					}
					if (turn.retainOnReplyTimeout) {
						// A queued follow-up's answer can only arrive after the run it was
						// steered onto ends: report the wait once and keep observing.
						if (!turn.replyTimeoutNotified) {
							turn.replyTimeoutNotified = true;
							turn.onReplyTimeout?.();
						}
						if (!turn.finished) {
							turn.timeoutTimer = armReplyTimeout(turn);
						}
						return;
					}
					const fallback =
						this.acceptCandidate(turn.streamingText, cleanPrompt) ||
						turn.latestAssistantText;
					turn.timedOut = true;
					this.settleActiveTurn(turn, fallback, false);
				}, this.assistantReplyTimeoutMs);
				timer.unref?.();
				return timer;
			};

			const observer: ActiveTurnObserver = {
				turnSeq,
				requestId,
				cleanPrompt,
				baselineIds: mergedBaseline,
				streamingText: "",
				latestAssistantText: "",
				latestAssistantMessageId: "",
				sawStreamingTrue: false,
				firstDeltaEmitted: false,
				lastEmittedDelta: "",
				minHudGeneration,
				lastHudGeneration: minHudGeneration - 1,
				lastHudSeq: 0,
				system2HudOwned: false,
				explicitHudSeen: false,
				lastHudText: "",
				lastHudTerminal: false,
				heldHudDisplay: null,
				heldStreamingDirty: false,
				coalesceTimer: null,
				timeoutTimer: null,
				timedOut: false,
				retainOnReplyTimeout: options.retainOnReplyTimeout === true,
				replyTimeoutNotified: false,
				onReplyTimeout: options.onReplyTimeout,
				onStreamingDelta: options.onStreamingDelta,
				onHudDisplay: interrupted ? undefined : options.onHudDisplay,
				onTurnSettled: options.onTurnSettled,
				finished: false,
				resolve,
				cleanupAbort: () => {
					signal.removeEventListener("abort", onAbort);
				},
			};
			this.activeTurn = observer;
			observer.timeoutTimer = armReplyTimeout(observer);
		});

		// Replay any ultra-fast (<1 ms) Lane-1 frames buffered while POST /messages decoded.
		if (pendingPreObserve.length > 0 && this.activeTurn?.turnSeq === turnSeq) {
			const replayRaw = pendingPreObserve
				.map(({ frame }) => `data: ${JSON.stringify(frame)}\n\n`)
				.join("");
			await this.drainSseBuffer(replayRaw, lease, () => {});
			if (interrupted && this.activeTurn?.turnSeq === turnSeq) {
				this.streaming = false;
				// The replay was cut short mid-run; the real turn is still on the wire.
				this.settleActiveTurn(this.activeTurn, "", false, false);
			}
		}

		if (
			!this.connected &&
			!signal.aborted &&
			this.activeTurn?.turnSeq === turnSeq
		) {
			const outcome = await this.waitForInitialConnect(signal);
			// Only bail if aborted or superseded by a newer turn — do NOT drop a turn
			// that already settled cleanly during initial connect (e.g. instant snapshot
			// or 404/405 legacy SSE unsupported triggering fail-fast history fallback).
			if (signal.aborted || this.turnSeqCounter !== turnSeq) {
				if (this.activeTurn?.turnSeq === turnSeq) {
					this.settleActiveTurn(this.activeTurn, "", false);
				}
				return "";
			}
			if (outcome === "auth_error" || outcome === "deleted") {
				if (this.activeTurn?.turnSeq === turnSeq) {
					this.settleActiveTurn(this.activeTurn, "", false);
				}
				return "";
			}
			if (outcome === "unsupported" || outcome === "error") {
				if (this.activeTurn?.turnSeq === turnSeq) {
					this.settleActiveTurn(this.activeTurn, "", true);
				}
			}
		}

		const result = await turnPromise;
		if (result.answer || signal.aborted || !result.fallbackToHistory) {
			return result.answer;
		}
		if (this.authFailed) {
			return "";
		}
		return await this.observeViaHistoryPoll(
			relay,
			lease,
			mergedBaseline,
			signal,
			cleanPrompt,
		);
	}

	private waitForInitialConnect(signal: AbortSignal): Promise<ConnectOutcome> {
		if (this.connected) return Promise.resolve("connected");
		if (this.sseUnsupported) return Promise.resolve("unsupported");
		if (this.authFailed) return Promise.resolve("auth_error");
		if (signal.aborted) return Promise.resolve("aborted");

		return new Promise<ConnectOutcome>((resolve) => {
			let settled = false;
			const finish = (outcome: ConnectOutcome) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				const idx = this.connectWaiters.indexOf(finish);
				if (idx >= 0) this.connectWaiters.splice(idx, 1);
				resolve(outcome);
			};
			const onAbort = () => finish("aborted");
			signal.addEventListener("abort", onAbort, { once: true });
			this.connectWaiters.push(finish);
		});
	}

	private resolveConnectWaiters(outcome: ConnectOutcome): void {
		const waiters = this.connectWaiters;
		this.connectWaiters = [];
		for (const waiter of waiters) {
			waiter(outcome);
		}
	}

	private clearReconnectTimer(): void {
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
	}

	private async startConnectLoop(
		generation: number,
		lease: ComputerSessionLease,
		relay: BackendRelay,
	): Promise<void> {
		if (generation !== this.attachedGeneration) return;
		this.connecting = true;
		const controller = new AbortController();
		this.connectController = controller;
		const baseUrl = relay.url.replace(TRAILING_SLASH_RE, "");
		const fetchImpl = this.deps.getFetch();

		let shouldReconnect = false;
		try {
			const res = await fetchImpl(
				`${baseUrl}/v1/desktop/sessions/${encodeURIComponent(lease.sessionId)}/events`,
				{
					method: "GET",
					headers: {
						Accept: "text/event-stream",
						Authorization: `Bearer ${relay.token}`,
					},
					signal: controller.signal,
				},
			);
			if (generation !== this.attachedGeneration) {
				await res.body?.cancel().catch(() => {});
				return;
			}

			const contentType = res.headers.get("content-type") ?? "";
			if (!res.ok) {
				const errBody = await res.json().catch(() => null);
				if (generation !== this.attachedGeneration) return;
				const { code, detailStr } = extractErrorDetail(errBody);

				// Auth error: stop immediately, NEVER fall back to 200ms history spin!
				if (res.status === 401 || res.status === 403) {
					this.connected = false;
					this.connecting = false;
					this.authFailed = true;
					this.resolveConnectWaiters("auth_error");
					if (this.activeTurn && !this.activeTurn.finished) {
						this.settleActiveTurn(this.activeTurn, "", false);
					}
					return;
				}

				// Confirmed session deletion on 410 or 404 (not legacy no_sse mock).
				const isLegacyNoSse =
					LEGACY_NO_SSE_DETAILS.has(detailStr) ||
					LEGACY_NO_SSE_DETAILS.has(code);
				const isDeleted =
					res.status === 410 ||
					(res.status === 404 &&
						!isLegacyNoSse &&
						(SESSION_DELETED_CODES.has(code) ||
							SESSION_DELETED_CODES.has(detailStr) ||
							this.everConnectedForLease));

				if (isDeleted) {
					this.connected = false;
					this.connecting = false;
					this.resolveConnectWaiters("deleted");
					if (this.activeTurn && !this.activeTurn.finished) {
						this.settleActiveTurn(this.activeTurn, "", false);
					}
					await this.deps.onSessionDeleted(lease);
					return;
				}

				if (res.status === 404 || res.status === 405) {
					this.connected = false;
					this.connecting = false;
					this.sseUnsupported = true;
					this.resolveConnectWaiters("unsupported");
					if (this.activeTurn && !this.activeTurn.finished) {
						this.settleActiveTurn(this.activeTurn, "", true);
					}
					return;
				}

				// Transient 5xx -> reconnect with bounded backoff.
				this.connected = false;
				this.connecting = false;
				this.resolveConnectWaiters("error");
				shouldReconnect = true;
				return;
			}

			if (!res.body || !contentType.includes("text/event-stream")) {
				await res.body?.cancel().catch(() => {});
				this.connected = false;
				this.connecting = false;
				this.sseUnsupported = true;
				this.resolveConnectWaiters("unsupported");
				if (this.activeTurn && !this.activeTurn.finished) {
					this.settleActiveTurn(this.activeTurn, "", true);
				}
				return;
			}

			this.connected = true;
			this.connecting = false;
			this.everConnectedForLease = true;
			this.sseUnsupported = false;
			this.reconnectAttempt = 0;
			this.resolveConnectWaiters("connected");

			// Fire non-blocking POST /warm immediately once SSE holds the bridge alive!
			this.fireNonBlockingWarm(lease, relay);

			if (generation !== this.attachedGeneration) {
				await res.body.cancel().catch(() => {});
				return;
			}

			const reader = res.body.getReader();
			this.activeReader = reader;
			const decoder = new TextDecoder();
			let buffer = "";

			try {
				while (
					generation === this.attachedGeneration &&
					!controller.signal.aborted
				) {
					const { done, value } = await reader.read();
					if (done) break;
					if (generation !== this.attachedGeneration) break;
					buffer += decoder.decode(value, { stream: true });
					const deleted = await this.drainSseBuffer(
						buffer,
						lease,
						(remaining) => {
							buffer = remaining;
						},
					);
					if (deleted) {
						await reader.cancel().catch(() => {});
						return;
					}
				}
			} finally {
				if (this.activeReader === reader) {
					this.activeReader = null;
				}
				await reader.cancel().catch(() => {});
			}

			if (generation !== this.attachedGeneration) return;
			this.connected = false;
			// If a turn was active when the SSE stream closed EOF, settle any accumulated
			// streaming text immediately (or fall back to history once if nothing arrived).
			if (this.activeTurn && !this.activeTurn.finished) {
				const turn = this.activeTurn;
				const candidate = this.acceptCandidate(
					turn.streamingText,
					turn.cleanPrompt,
				);
				const resolved =
					(turn.sawStreamingTrue && (candidate || turn.latestAssistantText)) ||
					turn.latestAssistantText ||
					candidate;
				if (resolved) {
					this.settleActiveTurn(turn, resolved, false);
				} else {
					this.settleActiveTurn(turn, "", true);
				}
			}
			shouldReconnect = true;
		} catch {
			if (generation !== this.attachedGeneration || controller.signal.aborted) {
				return;
			}
			this.connected = false;
			this.connecting = false;
			this.resolveConnectWaiters("error");
			// Like EOF, a broken reader can lose an ephemeral finalizer. A new
			// connection cannot replay it and chat history is not HUD-safe.
			if (this.activeTurn?.managed) {
				this.settleActiveTurn(this.activeTurn, "", false);
			}
			shouldReconnect = true;
		} finally {
			if (this.connectController === controller) {
				this.connectController = null;
			}
			if (generation === this.attachedGeneration) {
				this.connecting = false;
				if (shouldReconnect && !this.sseUnsupported && !this.authFailed) {
					if (this.preObserveBuffer?.managed) {
						this.preObserveBuffer.managed.disconnected = true;
					}
					if (this.bargeInBuffer?.managed) {
						this.bargeInBuffer.managed.disconnected = true;
					}
					this.scheduleReconnect(generation, lease, relay);
				}
			}
		}
	}

	private scheduleReconnect(
		generation: number,
		lease: ComputerSessionLease,
		relay: BackendRelay,
	): void {
		if (generation !== this.attachedGeneration) return;
		this.clearReconnectTimer();
		const delay =
			RECONNECT_BACKOFF_MS[
				Math.min(this.reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)
			];
		this.reconnectAttempt += 1;
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			if (generation !== this.attachedGeneration) return;
			void this.startConnectLoop(generation, lease, relay);
		}, delay);
		this.reconnectTimer.unref?.();
	}

	private fireNonBlockingWarm(
		lease: ComputerSessionLease,
		relay: BackendRelay,
	): void {
		const warmKey = `${lease.key}:${relay.url}:${relay.token}`;
		if (this.warmSentForLeaseKey === warmKey) return;
		this.warmSentForLeaseKey = warmKey;
		const baseUrl = relay.url.replace(TRAILING_SLASH_RE, "");
		const fetchImpl = this.deps.getFetch();
		void fetchImpl(
			`${baseUrl}/v1/desktop/sessions/${encodeURIComponent(lease.sessionId)}/warm`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${relay.token}`,
				},
				body: "{}",
				signal: AbortSignal.timeout(5_000),
			},
		)
			.then(async (res) => {
				await res.arrayBuffer().catch(() => {});
			})
			.catch(() => {
				// Best-effort runtime warm while persistent SSE holds bridge alive.
			});
	}

	/**
	 * Drain all complete `\n\n`-delimited SSE frames currently buffered from one
	 * `reader.read()` chunk. Emits `0ms` first streaming delta when the turn is
	 * still streaming at the end of the chunk, or resolves immediately with the
	 * final answer when a terminal frame arrived in the same chunk.
	 */
	private async drainSseBuffer(
		initialBuffer: string,
		lease: ComputerSessionLease,
		setRemaining: (next: string) => void,
	): Promise<boolean> {
		let buffer = initialBuffer;
		let chunkTextUpdated = false;
		let chunkFinishedAnswer: string | null = null;
		// Whether `chunkFinishedAnswer` came from the run ending (or its answer
		// completing) rather than from a mid-run event.
		let chunkTerminalRun = false;
		let sessionDeleted = false;

		let boundary = buffer.indexOf("\n\n");
		while (boundary !== -1) {
			const rawBlock = buffer.slice(0, boundary);
			buffer = buffer.slice(boundary + 2);
			boundary = buffer.indexOf("\n\n");

			const dataLines = rawBlock
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trim());
			if (dataLines.length === 0) continue;

			let frame: Record<string, unknown>;
			try {
				const parsed = JSON.parse(dataLines.join("\n"));
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					continue;
				}
				frame = parsed as Record<string, unknown>;
			} catch {
				continue;
			}

			const frameType = String(frame.type ?? "");
			const payload =
				frame.payload && typeof frame.payload === "object"
					? (frame.payload as Record<string, unknown>)
					: {};

			// Terminal session deletion frame (Shared Cross-Repo Contract #1).
			if (
				frameType === "session_deleted" ||
				(frameType === "event" &&
					String(payload.type ?? "") === "session_deleted")
			) {
				const targetId =
					typeof frame.session_id === "string"
						? frame.session_id
						: typeof payload.session_id === "string"
							? payload.session_id
							: lease.sessionId;
				if (targetId === lease.sessionId) {
					sessionDeleted = true;
					break;
				}
				continue;
			}

			// Worker lifecycle tracking on both top-level frames and nested `event` frames.
			this.updateWorkerTracking(frameType, frame, payload);

			// An existing request owns its first ACK even if speech interrupted
			// before it arrived. Only a later generation (or an idle onset)
			// can belong to the pending admission, which may still be refused.
			const candidate = this.bargeInBuffer;
			const pending = this.preObserveBuffer;
			if (
				candidate &&
				(!this.activeTurn || this.activeTurn.explicitHudSeen) &&
				(!pending || pending.managed)
			) {
				candidate.minHudGeneration = Math.max(
					candidate.minHudGeneration,
					this.lastObservedHudGeneration + 1,
					(pending?.managed?.generation ?? -1) + 1,
				);
				this.bufferBeforeObservation(candidate, frame, payload);
			}
			if (pending && !candidate?.managed) {
				this.bufferBeforeObservation(pending, frame, payload);
			}
			const turn = candidate?.managed ? null : this.activeTurn;

			if (frameType === "snapshot") {
				const snapStreaming = readSnapshotStreamingFlag(payload);
				if (typeof snapStreaming === "boolean") {
					this.streaming = snapStreaming;
				}
				if (turn) {
					if (snapStreaming === true) {
						turn.sawStreamingTrue = true;
					}
					const found = findNewAssistantReply(payload, turn.baselineIds);
					const accepted = this.acceptCandidate(found.text, turn.cleanPrompt);
					if (accepted) {
						turn.latestAssistantText = accepted;
						if (found.id) {
							lease.baselineAssistantIds.add(found.id);
							turn.baselineIds.add(found.id);
						}
						if (snapStreaming !== true) {
							chunkFinishedAnswer = accepted;
							chunkTerminalRun = true;
						}
					}
				}
				continue;
			}

			if (frameType === "frontend.update" || frameType === "frontend.replace") {
				const streamingFlag =
					frameType === "frontend.update"
						? readFrontendUpdateStreamingFlag(payload)
						: readSnapshotStreamingFlag(payload);
				if (typeof streamingFlag === "boolean") {
					this.streaming = streamingFlag;
				}
				if (turn) {
					if (streamingFlag === true) {
						turn.sawStreamingTrue = true;
					} else if (streamingFlag === false) {
						const finalAnswer =
							this.acceptCandidate(turn.streamingText, turn.cleanPrompt) ||
							turn.latestAssistantText;
						if (finalAnswer) {
							chunkFinishedAnswer = finalAnswer;
							chunkTerminalRun = true;
						} else if (turn.explicitHudSeen && turn.lastHudTerminal) {
							chunkFinishedAnswer = turn.lastHudText;
							chunkTerminalRun = true;
						}
					}
				}
				continue;
			}

			if (frameType === "event") {
				const evType = String(payload.type ?? "");
				if (NON_PUBLIC_EVENT_TYPES.has(evType)) {
					continue;
				}
				if (evType === "computer_turn_settled") {
					if (
						turn?.managed &&
						!turn.managed.outcome &&
						matchesSettlement(payload, turn.managed.id, turn.lastHudGeneration)
					) {
						this.streaming = false;
						turn.managed.outcome = payload.outcome;
						// Hold the matching card with its marker while voice admission
						// is pending. Refusal replays it; supersession discards it.
						if (!this.bargeInBuffer) this.settleActiveTurn(turn, "", false);
					}
					continue;
				}
				if (evType === "computer_hud_display") {
					if (!turn) {
						continue;
					}
					const hud = parseComputerHudDisplayPayload(payload);
					if (!hud) {
						continue;
					}
					// ARCH-3 / CODE-W2-3: Drop pre-steer frames below this turn's `minHudGeneration`,
					// and enforce monotonic (generation, hud_seq) fencing.
					if (
						hud.generation < turn.minHudGeneration ||
						hud.generation < turn.lastHudGeneration ||
						(hud.generation === turn.lastHudGeneration &&
							hud.hud_seq <= turn.lastHudSeq)
					) {
						continue;
					}
					// System-2 supremacy within the same generation: drop late System-1 updates
					// once System 2 has claimed HUD ownership for this generation.
					if (
						hud.generation === turn.lastHudGeneration &&
						turn.system2HudOwned &&
						hud.source === "system1"
					) {
						continue;
					}
					const negotiated = isSettlementAck(hud);
					if (
						turn.managed &&
						(turn.managed.outcome ||
							(hud.generation === turn.lastHudGeneration
								? hud.turn_id !== turn.managed.id
								: !negotiated))
					) {
						continue;
					}
					// Mid-turn user steer generation bump: reset per-generation locks & text so
					// fresh Lane 1 ack at `gen_new` is accepted cleanly!
					if (hud.generation > turn.lastHudGeneration) {
						turn.system2HudOwned = false;
						turn.lastHudTerminal = false;
						turn.lastHudText = "";
					}
					if (negotiated) {
						turn.managed = { id: hud.turn_id };
						turn.latestAssistantMessageId = "";
						turn.heldStreamingDirty = false;
					}
					turn.lastHudGeneration = hud.generation;
					turn.lastHudSeq = hud.hud_seq;
					if (hud.generation > this.lastObservedHudGeneration) {
						this.lastObservedHudGeneration = hud.generation;
					}
					turn.explicitHudSeen = true;
					if (hud.source === "system2") {
						turn.system2HudOwned = true;
					}
					if ((turn.managed || turn.system2HudOwned) && turn.coalesceTimer) {
						clearTimeout(turn.coalesceTimer);
						turn.coalesceTimer = null;
					}
					const mode: ComputerHudMode = hud.mode ?? "replace";
					if (mode === "clear") {
						turn.lastHudText = "";
					} else if (mode === "append") {
						turn.lastHudText = this.appendHudDisplayText(
							turn.lastHudText,
							hud.text,
							turn.cleanPrompt,
						);
					} else {
						turn.lastHudText = this.acceptHudDisplayText(
							hud.text,
							turn.cleanPrompt,
						);
					}
					const isTerminal =
						hud.state === "done" || hud.state === "error" || mode === "clear";
					turn.lastHudTerminal = isTerminal;
					if (!isTerminal) {
						this.streaming = true;
						turn.sawStreamingTrue = true;
					}
					const eventMsgId =
						hud.message_id || turn.latestAssistantMessageId || "";
					const hudEvent: ComputerHudDisplayEvent = {
						text: turn.lastHudText,
						state: hud.state,
						step: mode === "clear" ? null : (hud.step ?? null),
						speak: mode === "clear" ? false : Boolean(hud.speak),
						mode,
						turnId: hud.turn_id ?? "",
						messageId: eventMsgId,
						generation: hud.generation,
						hudSeq: hud.hud_seq,
						source: hud.source,
						isTerminal,
					};
					if (this.bargeInBuffer) {
						// When a ComputerUseWorker is actively running, keep live non-terminal
						// worker progress visible instead of hiding it behind the barge-in fence
						// while the user speaks a non-stopping steering instruction.
						if (this.activeWorkerId !== null && !isTerminal) {
							// Clear any older pre-worker held frame so `releaseBargeInFence()`
							// can never replay stale progress over this newer live frame.
							turn.heldHudDisplay = null;
							turn.onHudDisplay?.(hudEvent);
						} else {
							// D7: Hold HUD emission while interrupting speech is evaluated; if speech
							// is rejected/bystander, `releaseBargeInFence()` replays the latest frame.
							turn.heldHudDisplay = hudEvent;
						}
					} else {
						turn.onHudDisplay?.(hudEvent);
					}
					continue;
				}
				if (evType === "message_start") {
					const msg =
						payload.message && typeof payload.message === "object"
							? (payload.message as Record<string, unknown>)
							: null;
					if (msg?.role === "assistant") {
						this.streaming = true;
						if (turn) {
							if (typeof msg.id === "string" && msg.id.trim()) {
								turn.latestAssistantMessageId = msg.id.trim();
							}
							turn.sawStreamingTrue = true;
							turn.streamingText = extractRawTextFromContent(msg.content);
							if (turn.streamingText && !turn.system2HudOwned) {
								chunkTextUpdated = true;
							}
						}
					}
				} else if (evType === "message_update" || evType === "text_delta") {
					if (isNonPublicBlock(payload)) continue;
					const msg =
						payload.message && typeof payload.message === "object"
							? (payload.message as Record<string, unknown>)
							: null;
					const delta =
						typeof payload.delta === "string"
							? payload.delta
							: typeof payload.text === "string" && evType === "text_delta"
								? payload.text
								: "";
					if (!msg || msg.role === "assistant") {
						this.streaming = true;
						if (turn) {
							const msgId =
								typeof msg?.id === "string" && msg.id.trim()
									? msg.id.trim()
									: typeof payload.message_id === "string" &&
											payload.message_id.trim()
										? payload.message_id.trim()
										: "";
							if (msgId) turn.latestAssistantMessageId = msgId;
							turn.sawStreamingTrue = true;
							// Keep raw concatenation untrimmed so inter-word spaces across
							// chunks ("Hello " + "world ") survive; compact only for display.
							const base = msg ? extractRawTextFromContent(msg.content) : "";
							turn.streamingText = base
								? `${base}${delta}`
								: `${turn.streamingText}${delta}`;
							// Chatter suppression: while System 2 owns HUD via `computer_hud`,
							// never overwrite intentional card copy with raw narration deltas.
							if ((delta || base) && !turn.system2HudOwned) {
								chunkTextUpdated = true;
							}
						}
					}
				} else if (evType === "message_end") {
					const msg =
						payload.message && typeof payload.message === "object"
							? (payload.message as Record<string, unknown>)
							: null;
					if (msg?.role === "assistant") {
						const msgId = typeof msg.id === "string" ? msg.id : "";
						if (msgId) {
							lease.baselineAssistantIds.add(msgId);
						}
						const hasToolCalls =
							Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
						if (!hasToolCalls) {
							this.streaming = false;
						}
						if (turn) {
							if (msgId) {
								turn.baselineIds.add(msgId);
								turn.latestAssistantMessageId = msgId;
							}
							const rawMsg =
								extractRawTextFromContent(msg.content) || turn.streamingText;
							const msgText = this.acceptCandidate(rawMsg, turn.cleanPrompt);
							turn.streamingText = "";
							if (msgText) {
								turn.latestAssistantText = msgText;
							}
							if (turn.latestAssistantText && !hasToolCalls) {
								chunkFinishedAnswer = turn.latestAssistantText;
								chunkTerminalRun = true;
							}
						}
					}
				} else if (evType === "history_delta") {
					const msgs = Array.isArray(payload.messages) ? payload.messages : [];
					for (let i = msgs.length - 1; i >= 0; i -= 1) {
						const row = msgs[i];
						if (!row || typeof row !== "object") continue;
						const rec = row as Record<string, unknown>;
						const id = entryIdOf(rec);
						if (id) lease.baselineAssistantIds.add(id);
						if (turn) {
							if (id && turn.baselineIds.has(id)) continue;
							const candidate = this.acceptCandidate(
								assistantTextOfEntry(rec),
								turn.cleanPrompt,
							);
							if (candidate) {
								if (id) {
									turn.baselineIds.add(id);
									turn.latestAssistantMessageId = id;
								}
								turn.latestAssistantText = candidate;
								break;
							}
						}
					}
				} else if (
					evType === "turn_end" ||
					evType === "agent_end" ||
					evType === "turn_cancelled" ||
					evType === "error"
				) {
					this.streaming = false;
					// An answer can finish before its computer worker. End steering
					// immediately, but keep Stop scoped to that worker until its own
					// terminal event, lease loss, or a subsequent submission.
					if (
						this.activeWorker &&
						(evType === "turn_end" || evType === "agent_end")
					) {
						this.activeWorker.stopOnly = true;
					} else {
						this.activeWorker = null;
					}
					// A tool-step `turn_end` closes one model call while the run keeps
					// going: it must not produce an answer to settle on. Only the run's
					// own end (`agent_end`, `turn_cancelled`, `error`, or a `turn_end`
					// with no tool work left) is terminal.
					const terminalRun =
						evType !== "turn_end" || !turnEndContinuesRun(payload);
					if (turn && terminalRun) {
						const direct =
							typeof payload.response === "string"
								? this.acceptCandidate(payload.response, turn.cleanPrompt)
								: typeof payload.text === "string"
									? this.acceptCandidate(payload.text, turn.cleanPrompt)
									: "";
						const finalAnswer =
							direct ||
							this.acceptCandidate(turn.streamingText, turn.cleanPrompt) ||
							turn.latestAssistantText;
						chunkFinishedAnswer = finalAnswer;
						chunkTerminalRun = true;
					}
				}
			}
		}

		setRemaining(buffer);

		if (sessionDeleted) {
			this.connected = false;
			this.connecting = false;
			this.resolveConnectWaiters("deleted");
			if (this.activeTurn && !this.activeTurn.finished) {
				this.settleActiveTurn(this.activeTurn, "", false);
			}
			await this.deps.onSessionDeleted(lease);
			return true;
		}

		const turn =
			this.activeTurn && !this.activeTurn.finished ? this.activeTurn : null;
		// Ordinary messages, worker and lifecycle events above still maintain
		// session state. They cannot publish text or end a negotiated HUD turn:
		// even agent_end may arrive a whole read before the safe final card.
		if (turn && !turn.managed) {
			// Belt-and-braces: an empty answer may only settle the turn once the run
			// itself ended. A mid-run empty settle left the HUD idle and the real
			// answer undisplayed (live voice 2026-12-25 22:42:23).
			if (
				chunkFinishedAnswer !== null &&
				(chunkFinishedAnswer !== "" || chunkTerminalRun)
			) {
				this.settleActiveTurn(
					turn,
					chunkFinishedAnswer,
					false,
					chunkTerminalRun,
				);
			} else if (chunkTextUpdated && !turn.system2HudOwned) {
				if (this.bargeInBuffer) {
					turn.heldStreamingDirty = true;
				} else {
					this.emitStreamingDelta(turn);
				}
			}
		}

		return false;
	}

	private updateWorkerTracking(
		frameType: string,
		frame: Record<string, unknown>,
		payload: Record<string, unknown>,
	): void {
		const evType =
			frameType === "event" ? String(payload.type ?? "") : frameType;
		const source = frameType === "event" ? payload : { ...frame, ...payload };

		if (
			evType === "computer_worker_started" ||
			evType === "worker_started" ||
			evType === "computer_worker_steered" ||
			evType === "tool_start" ||
			evType === "tool_execution_start"
		) {
			const wid = extractWorkerIdFromRecord(source);
			if (wid) {
				this.activeWorker = { id: wid, stopOnly: false };
			} else if (evType === "computer_worker_steered" && this.activeWorker) {
				// Preserve active worker ownership across in-place steering even when the
				// steer acknowledgement omits an explicit worker_id field.
				this.activeWorker = { id: this.activeWorker.id, stopOnly: false };
			}
			return;
		}

		if (
			evType === "computer_worker_done" ||
			evType === "computer_worker_stopped" ||
			evType === "computer_worker_failed" ||
			evType === "worker_done" ||
			evType === "worker_stopped"
		) {
			const wid = extractWorkerIdFromRecord(source);
			if (!wid || wid === this.activeWorker?.id) {
				this.activeWorker = null;
			}
			return;
		}

		if (
			frameType === "snapshot" ||
			frameType === "frontend.update" ||
			frameType === "frontend.replace"
		) {
			const frontend =
				payload.frontend && typeof payload.frontend === "object"
					? (payload.frontend as Record<string, unknown>)
					: null;
			const snap =
				frontend?.snapshot && typeof frontend.snapshot === "object"
					? (frontend.snapshot as Record<string, unknown>)
					: frontend;
			const changes =
				payload.changes && typeof payload.changes === "object"
					? (payload.changes as Record<string, unknown>)
					: null;
			for (const container of [changes, snap, payload]) {
				if (!container) continue;
				if ("active_worker_id" in container) {
					const val = container.active_worker_id;
					this.activeWorker =
						typeof val === "string" && val.trim().length > 0
							? { id: val.trim(), stopOnly: false }
							: null;
					break;
				}
			}
		}
	}

	private emitStreamingDelta(turn: ActiveTurnObserver): void {
		if (turn.managed || turn.system2HudOwned) return;
		const candidate = this.acceptCandidate(
			turn.streamingText,
			turn.cleanPrompt,
		);
		if (!candidate || candidate === turn.lastEmittedDelta) return;

		// Push FIRST public text_delta immediately (0ms debounce!).
		if (!turn.firstDeltaEmitted) {
			turn.firstDeltaEmitted = true;
			turn.lastEmittedDelta = candidate;
			turn.onStreamingDelta?.(candidate);
			return;
		}

		// Coalesce subsequent deltas at 35ms.
		if (turn.coalesceTimer) return;
		const capturedSeq = turn.turnSeq;
		turn.coalesceTimer = setTimeout(() => {
			turn.coalesceTimer = null;
			if (
				turn.finished ||
				turn.system2HudOwned ||
				this.bargeInBuffer ||
				this.activeTurn?.turnSeq !== capturedSeq
			) {
				return;
			}
			const latest = this.acceptCandidate(turn.streamingText, turn.cleanPrompt);
			if (latest && latest !== turn.lastEmittedDelta) {
				turn.lastEmittedDelta = latest;
				turn.onStreamingDelta?.(latest);
			}
		}, DELTA_COALESCE_MS);
		turn.coalesceTimer.unref?.();
	}

	private settleActiveTurn(
		turn: ActiveTurnObserver,
		legacyAnswer: string,
		legacyFallback: boolean,
		// Only a supersession (a newer turn took over) or an interrupted replay
		// releases the observer while the run continues; every other caller ends
		// the observation (terminal event, completed answer, stop, timeout, loss).
		terminalRun = true,
	): void {
		if (turn.finished) return;
		turn.finished = true;
		if (turn.coalesceTimer) {
			clearTimeout(turn.coalesceTimer);
			turn.coalesceTimer = null;
		}
		if (turn.timeoutTimer) {
			clearTimeout(turn.timeoutTimer);
			turn.timeoutTimer = null;
		}
		turn.cleanupAbort();
		if (this.activeTurn === turn) {
			this.activeTurn = null;
		}
		// No raw reply or legacy history fallback on disconnect, timeout,
		// cancel or deletion. Only host-filtered card text may leave here.
		const outcome = turn.managed && (turn.managed.outcome ?? "stopped");
		if (outcome === "stopped" && !this.connected) this.streaming = false;
		const answer = outcome
			? outcome === "complete"
				? turn.lastHudText
				: ""
			: legacyAnswer;
		const fallbackToHistory = !outcome && legacyFallback;
		if (!fallbackToHistory) {
			turn.onTurnSettled?.({
				answer,
				outcome,
				terminalRun,
				timedOut: turn.timedOut,
				explicitHudSeen: turn.explicitHudSeen,
				lastHudText: turn.lastHudText,
				lastHudTerminal: turn.lastHudTerminal,
				system2HudOwned: turn.system2HudOwned,
				latestAssistantMessageId: turn.latestAssistantMessageId,
			});
		}
		turn.resolve({ answer, fallbackToHistory });
	}

	private acceptCandidate(text: string, cleanPrompt: string): string {
		const clean = compactHudText(text);
		if (!clean) return "";
		if (cleanPrompt && clean === cleanPrompt) return "";
		return clean;
	}

	private acceptHudDisplayText(raw: string, cleanPrompt: string): string {
		const clean = sanitizeHudDisplayText(raw);
		if (!clean) return "";
		if (cleanPrompt && compactHudText(clean) === cleanPrompt) return "";
		return clean;
	}

	private appendHudDisplayText(
		prev: string,
		rawAddition: string,
		cleanPrompt: string,
	): string {
		const addition = this.acceptHudDisplayText(rawAddition, cleanPrompt);
		if (!addition) return prev;
		if (!prev) return addition;
		const sep =
			rawAddition.startsWith("\n") || rawAddition.startsWith("\r") ? "\n" : " ";
		const combined = `${prev}${sep}${addition}`;
		const clamped =
			combined.length > HUD_TEXT_MAX_CHARS
				? `${combined.slice(0, HUD_TEXT_MAX_CHARS - 3)}...`
				: combined;
		if (cleanPrompt && compactHudText(clamped) === cleanPrompt) return "";
		return clamped;
	}

	/**
	 * Fail-fast history fallback for legacy non-SSE servers ONLY.
	 * Terminates immediately on 401/403/404/405 (ZERO 200ms x 30s poll storm!).
	 */
	private async observeViaHistoryPoll(
		relay: BackendRelay,
		lease: ComputerSessionLease,
		baselineAssistantIds: Set<string>,
		signal: AbortSignal,
		cleanPrompt: string,
	): Promise<string> {
		const baseUrl = relay.url.replace(TRAILING_SLASH_RE, "");
		const fetchImpl = this.deps.getFetch();
		const deadline = Date.now() + Math.min(ASSISTANT_REPLY_TIMEOUT_MS, 30_000);

		while (!signal.aborted && Date.now() < deadline) {
			try {
				const res = await fetchImpl(
					`${baseUrl}/v1/desktop/sessions/${encodeURIComponent(lease.sessionId)}/history?limit=10`,
					{
						method: "GET",
						headers: { Authorization: `Bearer ${relay.token}` },
						signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
					},
				);
				// SEC-1 fail-fast: immediately stop on 401/403/404/405 — zero poll storm!
				if (
					res.status === 401 ||
					res.status === 403 ||
					res.status === 404 ||
					res.status === 405
				) {
					return "";
				}
				if (res.ok) {
					const body = await res.json().catch(() => ({}));
					const found = findNewAssistantReply(body, baselineAssistantIds);
					if (found.text && (!cleanPrompt || found.text !== cleanPrompt)) {
						if (found.id) lease.baselineAssistantIds.add(found.id);
						return found.text;
					}
				}
			} catch {
				if (signal.aborted) return "";
			}
			await sleepAbortable(ASSISTANT_POLL_INTERVAL_MS, signal);
		}
		return "";
	}
}

function extractErrorDetail(body: unknown): {
	code: string;
	detailStr: string;
} {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return { code: "", detailStr: "" };
	}
	const root = body as Record<string, unknown>;
	if (typeof root.detail === "string") {
		return { code: root.detail.trim(), detailStr: root.detail.trim() };
	}
	if (root.detail && typeof root.detail === "object") {
		const det = root.detail as Record<string, unknown>;
		const code = typeof det.code === "string" ? det.code.trim() : "";
		const msg = typeof det.message === "string" ? det.message.trim() : "";
		return { code, detailStr: code || msg };
	}
	return { code: "", detailStr: "" };
}
