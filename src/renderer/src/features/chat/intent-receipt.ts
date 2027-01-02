/**
 * THE RENDERER'S PICK / ANSWER RECEIPT, posted fire-and-forget once the
 * APPLIED state is actually observed.
 *
 * WHY. `open-receipt.ts` measures a conversation open. Model/effort picks and
 * answer presses had no renderer-side stamping at all: the server's
 * `op:"model"|"effort"|"answer"` rows stop at `http.response.start` (the ACK),
 * and the answer row's `at` is the 202 intent-accepted, not the gate resolving
 * -- so click -> confirmed was not measurable. This module is the sibling of
 * `open-receipt.ts` that closes that gap: ONE bounded, metadata-only
 * `interactions.receipt` with the closed `kind` (`model` | `effort` | `answer`),
 * the bounded `joinId` (the settings-intent `request_id` UUID / the answer
 * intent id), the gesture's `clickMs`, the optional `ackMs` and the honestly
 * observed `confirmedMs`. The server derives `e2e_ms` = click -> confirmed.
 *
 * HONESTY. `confirmedMs` is stamped only when the applied state was actually
 * observed: the renderer's mirror applied the settings-intent slot
 * (`state: "applied"`, from the POST reply or the `settings_intent` frame) or
 * the `answer_intent` feed frame reported `state: "applied"` (whose `intent.id`
 * is the answer's join id). The ACK (`ackMs`) is a separate stamp and never an
 * end; a failed or superseded intent posts nothing.
 *
 * THE CORRELATORS. An answer press is joined to the intent that applies it: a
 * pending gate by `request_id`, a queued ask (`ask_id`) by `ask_id`, and a
 * batch approval press (`sessions.answerBatch`) by EVERY `request_id` its one
 * batch intent carries as `target.request_ids` — one gesture, one intent, one
 * receipt. Request matching is EXACT CORRESPONDENCE, never set intersection: a
 * single-gate / ask press matches only a frame naming that one id, and a batch
 * press matches only a frame whose `request_ids` equal its snapshot as a set
 * (or the intent id its reply taught), so overlapping single and batch
 * gestures never confirm each other's frames and a failed frame kills only its
 * own token. On the SEQUENTIAL FALLBACK (no batch route, so each snapshot item
 * posts its own `sessions.answer` and applies as a single-intent frame) the
 * batch token accumulates those single-id applied frames and confirms ONCE,
 * when every snapshot id has applied — joining the first applied member's
 * intent that no other token already joined, at the completing frame's stamp.
 * Accumulation is STRICTLY fallback-scoped: only member ids this gesture
 * actually POSTed one by one (`noteAnswerMemberSent`) count, so a batch-route
 * token (whose one batch intent was accepted, with or without a learned 202
 * intent id) is never completed by foreign single-id frames naming its gates,
 * and confirms only from its own intent id or an exact batch frame naming its
 * set. Failed single-id frames never kill a batch token (only its own exact
 * batch frame does, which abandons it). The queued-ask and batch doors call the
 * same `beginAnswerPress` /
 * `noteAnswerReply` / `abandon` sequence from `ask-answer.ts` (the one choke
 * point every surface's queued-ask submit and batch submit funnels through),
 * so no surface can answer without stamping its click.
 *
 * WHAT IT MUST NEVER DO. Block rendering (the transport runs on a later timer
 * task), retry, loop or surface an error (the transport swallows everything,
 * a 404 from an older server is ignored). Each tracked gesture reports at most
 * once, and nothing is tracked -- or sent -- unless the connected server
 * advertises `features.receipt_kind`: the route model keeps `extra="forbid"`,
 * so an older server would 422 the whole receipt.
 */
import type {
	SettingsIntent,
	SettingsIntentKind,
} from "../../../../shared/desktop-contract";
import type {
	InteractionReceiptRequest,
	ReceiptSurface,
} from "../../../../shared/desktop-contract";
import { RECEIPT_JOIN_ID_PATTERN } from "../../../../shared/desktop-contract";
import type { AnswerIntentFramePayload } from "../../../../shared/desktop-session-contract";
import { sendDesktopDiagnostics } from "../../shared/api/local-operator/desktop-api";
import { recordedStreamCapabilityFlags } from "../../shared/api/local-operator/desktop-stream-capabilities";
import { detectReceiptSurface } from "./open-receipt";

const SESSION_ID = /^[a-f0-9]{12}$/;
const UUID_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX32_ID = /^[0-9a-f]{32}$/;
// The server route model, the server logger and this builder share one cap per
// class (`MAX_RECEIPT_EPOCH_MS` = 1e14): a value the route accepts is recorded.
const MAX_EPOCH_MS = 1e14;
/** How many in-flight gestures are tracked; the oldest is dropped past this. */
const MAX_PENDING = 64;
/** A gesture older than this never confirms (bounded map; no timer). */
const PENDING_TTL_MS = 10 * 60 * 1000;

/** The server's own bound on `request_ids` in one batch answer (`AnswerBatch`). */
const MAX_BATCH_KEYS = 100;
/** The receipt kinds this module reports (an open receipt is `open-receipt.ts`). */
export type IntentReceiptKind = "model" | "effort" | "answer";

type PendingReceipt = {
	kind: IntentReceiptKind;
	sessionId: string;
	clickMs: number;
	ackMs?: number;
	/** Answer presses only: the intent id learned from the 202 reply. */
	intentId?: string;
	/** Answer presses only: the exact correlator(s) the intent frame names. */
	answerTarget?: AnswerPressTarget;
	/**
	 * Batch presses only: snapshot ids this gesture actually POSTed one by one
	 * (the sequential fallback). Empty for a batch-route token, which is how
	 * member accumulation is kept fallback-only.
	 */
	batchSent?: string[];
	/**
	 * Batch presses only: snapshot ids whose single-intent applied frame was
	 * observed (the sequential fallback, one per item), in arrival order with
	 * the intent id that applied them. The token confirms once every id of its
	 * snapshot set is present here.
	 */
	batchApplied?: Array<{ requestId: string; intentId: string }>;
};

/**
 * The exact correlator(s) one answer press resolves, as the `answer_intent`
 * frame's `target` names them: one `request_id` (a pending gate), one `ask_id`
 * (a queued ask), or the whole `request_ids` set of the one batch intent
 * (`sessions.answerBatch`).
 */
type AnswerPressTarget =
	| { kind: "request"; id: string }
	| { kind: "ask"; id: string }
	| { kind: "batch"; ids: readonly string[] };

/**
 * The correlator(s) one answer press resolves: a pending gate's `request_id`,
 * a queued ask's `ask_id`, or — for one batch approval press — every request
 * id its batch intent carries (`target.request_ids`).
 */
export type AnswerPressGate = {
	request_id?: string | null;
	ask_id?: string | null;
	request_ids?: readonly string[] | null;
};

/** A finite, non-negative, bounded stamp rounded to 0.1 ms, or undefined. */
function bounded(value: number | undefined, cap: number): number | undefined {
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		value < 0 ||
		value > cap
	)
		return undefined;
	return Math.round(value * 10) / 10;
}

/** Whether `value` is the join id shape this kind accepts, per the server's own rule. */
export function validJoinId(
	kind: IntentReceiptKind,
	value: unknown,
): value is string {
	if (typeof value !== "string") return false;
	if (!RECEIPT_JOIN_ID_PATTERN.test(value)) return false;
	if (kind === "answer") return HEX32_ID.test(value);
	if (kind === "model" || kind === "effort") return UUID_ID.test(value);
	return false;
}

/** The inputs `buildIntentReceiptRequest` needs, all already bounded/honest. */
export interface IntentReceiptFields {
	kind: IntentReceiptKind;
	sessionId: string;
	joinId: string;
	clickMs: number;
	confirmedMs: number;
	ackMs?: number;
	surface?: ReceiptSurface;
}

/**
 * The bounded receipt request for ONE confirmed pick/answer, or null when any
 * id/stamp is out of shape or the confirmation predates the click. Pure: no
 * clock, no window, no transport.
 */
export function buildIntentReceiptRequest(
	fields: IntentReceiptFields,
): InteractionReceiptRequest | null {
	if (!SESSION_ID.test(fields.sessionId)) return null;
	if (!validJoinId(fields.kind, fields.joinId)) return null;
	const clickMs = bounded(fields.clickMs, MAX_EPOCH_MS);
	const confirmedMs = bounded(fields.confirmedMs, MAX_EPOCH_MS);
	if (
		clickMs === undefined ||
		confirmedMs === undefined ||
		confirmedMs < clickMs
	)
		return null;
	const ackMs = bounded(fields.ackMs, MAX_EPOCH_MS);
	return {
		op: "interactions.receipt",
		kind: fields.kind,
		joinId: fields.joinId,
		sessionId: fields.sessionId,
		clickMs,
		confirmedMs,
		...(ackMs === undefined ? {} : { ackMs }),
		...(fields.surface === undefined ? {} : { surface: fields.surface }),
	};
}

/** Everything the tracker touches outside itself, injectable for tests. */
export interface IntentReceiptDeps {
	now: () => number;
	/** True only when the connected server advertises `features.receipt_kind`. */
	enabled: () => boolean;
	transport: (request: InteractionReceiptRequest) => void;
	schedule: (run: () => void) => void;
	surface: () => ReceiptSurface | undefined;
	/** True only when the connected server advertises `features.receipt_surface`. */
	surfaceEnabled: () => boolean;
}

const DEFAULT_DEPS: IntentReceiptDeps = {
	now: () => Date.now(),
	enabled: () => recordedStreamCapabilityFlags()?.receiptKind === true,
	transport: sendDesktopDiagnostics,
	schedule: (run) => {
		setTimeout(run, 0);
	},
	surface: detectReceiptSurface,
	surfaceEnabled: () =>
		recordedStreamCapabilityFlags()?.receiptSurface === true,
};

export interface IntentReceiptTracker {
	/** Stamp the click of a model/effort settings pick (no-op for other kinds or an older server). */
	beginSettingsPick(
		sessionId: string,
		kind: SettingsIntentKind,
		requestId: string,
	): void;
	/**
	 * The settings-intent POST reply arrived and its slots were applied to the
	 * store. Records the ack and confirms when the slot already reads `applied`.
	 */
	noteSettingsReply(
		sessionId: string,
		kind: SettingsIntentKind,
		requestId: string,
		slot: SettingsIntent | null | undefined,
	): void;
	/**
	 * A `settings_intent` feed frame arrived (after the store applied it).
	 * Confirms on `applied`; drops the gesture on a terminal failure.
	 */
	noteSettingsFrame(
		sessionId: string,
		kind: SettingsIntentKind,
		intent: SettingsIntent | null | undefined,
	): void;
	/**
	 * Stamp the click of an answer press; returns the token to pass to
	 * `noteAnswerReply`/`abandon`, or null when nothing is tracked (older server,
	 * or a gate with no correlator).
	 */
	beginAnswerPress(sessionId: string, gate: AnswerPressGate): string | null;
	/** The sessions.answer reply arrived: records the ack / intent id, confirms if applied. */
	noteAnswerReply(token: string | null, reply: unknown): void;
	/**
	 * The sequential fallback (batch route absent or 404) is about to POST this
	 * member's own `sessions.answer`. Only ids recorded here may complete a
	 * batch token from single-intent applied frames — a batch-route token never
	 * records any, so foreign single-id frames can never complete it.
	 */
	noteAnswerMemberSent(token: string | null, requestId: string): void;
	/** A live `answer_intent` feed frame arrived: confirms on `applied`. */
	observeAnswerIntentFrame(
		sessionId: string,
		intent: AnswerIntentFramePayload | null | undefined,
	): void;
	/** The press failed/refused before any applied state was observed: post nothing. */
	abandon(token: string | null): void;
	/** The settings pick's POST failed: drop the tracked click, post nothing. */
	abandonSettingsPick(requestId: string): void;
}

/**
 * Whether one `answer_intent` frame's `target` answers a press's own
 * correlator(s) — EXACT CORRESPONDENCE, never set intersection.
 *
 * A single-gate / queued-ask frame names exactly one `request_id` or `ask_id`
 * and never a batch list; a batch frame names exactly the `request_ids` of its
 * one intent (equal as a set to the press's snapshot). Matching by intersection
 * let a frame for one target confirm another gesture's token (two receipts on
 * one intent id, the other intent unjoined) and let a failed frame for a batch
 * kill a pending single token for a gate merely named inside it — so each
 * shape matches only its own shape here.
 */
function frameAnswersTarget(
	target: AnswerPressTarget,
	frame: AnswerIntentFramePayload["target"],
): boolean {
	if (!frame) return false;
	if (target.kind === "batch") {
		if (!Array.isArray(frame.request_ids)) return false;
		const ids = frame.request_ids;
		if (ids.length !== target.ids.length) return false;
		const seen = new Set<string>();
		for (const id of ids) {
			if (typeof id !== "string" || !target.ids.includes(id) || seen.has(id))
				return false;
			seen.add(id);
		}
		return true;
	}
	if (Array.isArray(frame.request_ids)) return false;
	if (target.kind === "request") {
		return frame.request_id === target.id && frame.ask_id === undefined;
	}
	return frame.ask_id === target.id && frame.request_id === undefined;
}

/**
 * Build a tracker around its dependencies (the module's singleton passes the
 * real ones). The internal map is bounded and pruned lazily on every begin.
 */
export function createIntentReceiptTracker(
	deps: IntentReceiptDeps = DEFAULT_DEPS,
): IntentReceiptTracker {
	const pending = new Map<string, PendingReceipt>();
	let nextToken = 0;
	/*
	 * Join ids a posted receipt already claims, bounded oldest-first. A batch
	 * fallback completes from its members' applied frames and prefers a member
	 * intent no other receipt already joined, so overlapping gestures never post
	 * two receipts on one server row.
	 */
	const usedJoinIds = new Set<string>();
	function rememberJoinId(joinId: string): void {
		if (usedJoinIds.has(joinId)) return;
		usedJoinIds.add(joinId);
		if (usedJoinIds.size > MAX_PENDING) {
			const oldest = usedJoinIds.values().next().value;
			if (oldest !== undefined) usedJoinIds.delete(oldest);
		}
	}

	function pickBatchJoinId(
		applied: readonly { intentId: string }[],
	): string | null {
		for (const member of applied) {
			if (!usedJoinIds.has(member.intentId)) return member.intentId;
		}
		return applied.length > 0 ? applied[0].intentId : null;
	}

	function dropStale(nowMs: number): void {
		for (const [token, entry] of pending) {
			if (nowMs - entry.clickMs > PENDING_TTL_MS) pending.delete(token);
		}
		while (pending.size > MAX_PENDING) {
			const oldest = pending.keys().next().value;
			if (oldest === undefined) break;
			pending.delete(oldest);
		}
	}

	function surfaceForRequest(): ReceiptSurface | undefined {
		let enabled = false;
		let surface: ReceiptSurface | undefined;
		try {
			enabled = deps.surfaceEnabled();
			surface = deps.surface();
		} catch {
			// An unreadable host omits the label; the receipt itself still rides.
		}
		return enabled && surface !== undefined ? surface : undefined;
	}

	function confirm(
		token: string,
		entry: PendingReceipt,
		joinId: string,
		confirmedMs: number,
	): void {
		// Single-shot: taken out of the map BEFORE the request is built so a
		// second frame / reply for the same gesture is a no-op.
		pending.delete(token);
		const request = buildIntentReceiptRequest({
			kind: entry.kind,
			sessionId: entry.sessionId,
			joinId,
			clickMs: entry.clickMs,
			confirmedMs,
			...(entry.ackMs === undefined ? {} : { ackMs: entry.ackMs }),
			surface: surfaceForRequest(),
		});
		if (request === null) return;
		rememberJoinId(joinId);
		deps.schedule(() => {
			try {
				deps.transport(request);
			} catch {
				// Diagnostics never surface: a refused transport is a no-op.
			}
		});
	}

	return {
		beginSettingsPick(sessionId, kind, requestId) {
			if (kind !== "model" && kind !== "effort") return;
			if (!SESSION_ID.test(sessionId) || !UUID_ID.test(requestId)) return;
			let enabled = false;
			try {
				enabled = deps.enabled();
			} catch {
				enabled = false;
			}
			if (!enabled) return;
			const nowMs = deps.now();
			dropStale(nowMs);
			const token = `settings:${requestId}`; // i18n: ignore internal pending-map key, never rendered
			pending.delete(token);
			pending.set(token, { kind, sessionId, clickMs: nowMs });
		},
		noteSettingsReply(sessionId, kind, requestId, slot) {
			const token = `settings:${requestId}`; // i18n: ignore internal pending-map key, never rendered
			const entry = pending.get(token);
			if (!entry || entry.sessionId !== sessionId || entry.kind !== kind)
				return;
			const nowMs = deps.now();
			entry.ackMs = nowMs;
			if (
				slot &&
				slot.kind === kind &&
				slot.request_id === requestId &&
				slot.state === "applied"
			) {
				confirm(token, entry, requestId, nowMs);
			}
		},
		noteSettingsFrame(sessionId, kind, intent) {
			if (!intent || (kind !== "model" && kind !== "effort")) return;
			const requestId = intent.request_id;
			if (typeof requestId !== "string") return;
			const token = `settings:${requestId}`; // i18n: ignore internal pending-map key, never rendered
			const entry = pending.get(token);
			if (!entry || entry.sessionId !== sessionId || entry.kind !== kind)
				return;
			if (intent.kind !== kind) return;
			if (intent.state === "applied") {
				confirm(token, entry, requestId, deps.now());
			} else if (intent.state === "failed" || intent.state === "superseded") {
				// Never confirmed: post nothing, stop tracking.
				pending.delete(token);
			}
		},
		beginAnswerPress(sessionId, gate) {
			if (!SESSION_ID.test(sessionId)) return null;
			let answerTarget: AnswerPressTarget | null = null;
			if (Array.isArray(gate.request_ids)) {
				const ids: string[] = [];
				for (const id of gate.request_ids) {
					if (typeof id !== "string" || !id) continue;
					if (!ids.includes(id)) ids.push(id);
					if (ids.length >= MAX_BATCH_KEYS) break;
				}
				if (ids.length > 0) answerTarget = { kind: "batch", ids };
			}
			if (answerTarget === null) {
				if (typeof gate.request_id === "string" && gate.request_id) {
					answerTarget = { kind: "request", id: gate.request_id };
				} else if (typeof gate.ask_id === "string" && gate.ask_id) {
					answerTarget = { kind: "ask", id: gate.ask_id };
				}
			}
			if (answerTarget === null) return null;
			let enabled = false;
			try {
				enabled = deps.enabled();
			} catch {
				enabled = false;
			}
			if (!enabled) return null;
			const nowMs = deps.now();
			dropStale(nowMs);
			const token = `answer:${nextToken++}`; // i18n: ignore internal pending-map key, never rendered
			pending.set(token, {
				kind: "answer",
				sessionId,
				clickMs: nowMs,
				answerTarget,
			});
			return token;
		},
		noteAnswerReply(token, reply) {
			if (token === null) return;
			const entry = pending.get(token);
			if (!entry) return;
			const nowMs = deps.now();
			// The first reply is the gesture's acknowledgement; a sequential batch
			// fallback posts several, and the first intent id is the one it joins.
			if (entry.ackMs === undefined) entry.ackMs = nowMs;
			if (reply === null || typeof reply !== "object") return;
			const fields = reply as { intent_id?: unknown; state?: unknown };
			if (
				entry.intentId === undefined &&
				validJoinId("answer", fields.intent_id)
			) {
				entry.intentId = fields.intent_id;
			}
			if (fields.state === "applied" && entry.intentId !== undefined) {
				confirm(token, entry, entry.intentId, nowMs);
			}
		},
		noteAnswerMemberSent(token, requestId) {
			if (token === null || !requestId) return;
			const entry = pending.get(token);
			if (!entry || entry.answerTarget?.kind !== "batch") return;
			if (!entry.answerTarget.ids.includes(requestId)) return;
			const sent = entry.batchSent ?? [];
			if (!sent.includes(requestId)) sent.push(requestId);
			entry.batchSent = sent;
		},
		observeAnswerIntentFrame(sessionId, intent) {
			if (!intent || typeof intent.id !== "string") return;
			const target = intent.target;
			const batchFramed = Array.isArray(target?.request_ids);
			for (const [token, entry] of pending) {
				if (entry.kind !== "answer" || entry.sessionId !== sessionId) continue;
				const answerTarget = entry.answerTarget;
				if (answerTarget === undefined) continue;
				const byId = entry.intentId === intent.id;
				const byTarget = frameAnswersTarget(answerTarget, target);
				if (byId || byTarget) {
					if (intent.state === "applied") {
						if (validJoinId("answer", intent.id)) {
							confirm(token, entry, intent.id, deps.now());
						}
					} else if (intent.state === "failed") {
						pending.delete(token);
					}
					continue;
				}
				// A batch press's SEQUENTIAL FALLBACK: the batch route was absent, so
				// each snapshot item applied as its own single-intent frame. Record
				// the member id and confirm the gesture ONCE, when every snapshot id
				// has applied; a failed single-id frame never kills this token.
				if (
					answerTarget.kind !== "batch" ||
					intent.state !== "applied" ||
					batchFramed ||
					typeof target?.request_id !== "string" ||
					!answerTarget.ids.includes(target.request_id) ||
					!entry.batchSent?.includes(target.request_id) ||
					!validJoinId("answer", intent.id)
				)
					continue;
				if (entry.batchApplied === undefined) entry.batchApplied = [];
				const applied = entry.batchApplied;
				if (applied.some((member) => member.requestId === target.request_id))
					continue;
				applied.push({ requestId: target.request_id, intentId: intent.id });
				if (applied.length < answerTarget.ids.length) continue;
				const joinId = pickBatchJoinId(applied);
				if (joinId !== null) {
					confirm(token, entry, joinId, deps.now());
				}
			}
		},
		abandon(token) {
			if (token !== null) pending.delete(token);
		},
		abandonSettingsPick(requestId) {
			pending.delete(`settings:${requestId}`);
		},
	};
}

/** The renderer's one tracker: real clock, capability gate and fire-and-forget transport. */
export const intentReceipts: IntentReceiptTracker =
	createIntentReceiptTracker();
