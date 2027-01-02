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
 * receipt. The queued-ask and batch doors call the same `beginAnswerPress` /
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
	/** Answer presses only: the gate correlator(s) the frame's target carries. */
	gateKeys?: readonly string[];
};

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
 * Build a tracker around its dependencies (the module's singleton passes the
 * real ones). The internal map is bounded and pruned lazily on every begin.
 */
export function createIntentReceiptTracker(
	deps: IntentReceiptDeps = DEFAULT_DEPS,
): IntentReceiptTracker {
	const pending = new Map<string, PendingReceipt>();
	let nextToken = 0;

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
			const gateKeys: string[] = [];
			if (Array.isArray(gate.request_ids)) {
				for (const id of gate.request_ids) {
					if (typeof id !== "string" || !id) continue;
					if (!gateKeys.includes(id)) gateKeys.push(id);
					if (gateKeys.length >= MAX_BATCH_KEYS) break;
				}
			}
			if (gateKeys.length === 0) {
				const single =
					typeof gate.request_id === "string" && gate.request_id
						? gate.request_id
						: typeof gate.ask_id === "string" && gate.ask_id
							? gate.ask_id
							: null;
				if (single !== null) gateKeys.push(single);
			}
			if (gateKeys.length === 0) return null;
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
				gateKeys,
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
		observeAnswerIntentFrame(sessionId, intent) {
			if (!intent || typeof intent.id !== "string") return;
			const target = intent.target;
			const targetRequestIds = Array.isArray(target?.request_ids)
				? target.request_ids
				: null;
			for (const [token, entry] of pending) {
				if (entry.kind !== "answer" || entry.sessionId !== sessionId) continue;
				const byId = entry.intentId === intent.id;
				const keys = entry.gateKeys;
				const byTarget =
					keys !== undefined &&
					((typeof target?.request_id === "string" &&
						keys.includes(target.request_id)) ||
						(typeof target?.ask_id === "string" &&
							keys.includes(target.ask_id)) ||
						targetRequestIds?.some(
							(id) => typeof id === "string" && keys.includes(id),
						) === true);
				if (!byId && !byTarget) continue;
				if (intent.state === "applied") {
					if (validJoinId("answer", intent.id)) {
						confirm(token, entry, intent.id, deps.now());
					}
				} else if (intent.state === "failed") {
					pending.delete(token);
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
