/**
 * Dedicated Computer session lease authority (`POST /v1/desktop/computer/session`).
 *
 * Enforces the locked cross-repo session failover & security invariants:
 * - Single authority for the backend `"default"` binding keyed by `(rootKey, binding, revision)`.
 * - Enforces Core's 12-hex `session_id` contract (`^[a-f0-9]{12}$`).
 * - SEC-1: Operation-scoped `relay: { url, token }` pinned from `ensure` -> `verify` ->
 *   `/messages` / `/utterance` / live WS -> persistent `/events` SSE; single whole-bind
 *   retry on `401`/`403` auth rotation during `verify` preserving exact `create` + frozen hints.
 * - SEC-2: Strict completion fencing on `epoch === sessionCacheEpoch`, global
 *   `requestSeq === sessionRequestSeq`, and per-binding `bindingRequestSeq.get(bindingId) === requestSeq`;
 *   aborts superseded in-flight bind controllers when a newer mutation starts.
 * - CODE-1 / D1: Bounded idempotent same-body retry on timeout/5xx (`150ms`, `450ms` abortable
 *   backoff) with truthful `onRetryStateChange` callbacks so `"reconnecting"` is only shown
 *   while an actual retry is in flight.
 * - CODE-2 / D2: Single shared generation-scoped `firstUseHintsSnapshot` + single-flight promise
 *   across all native bindings (`typed`, `voice`, etc.); skipped entirely when a verified lease
 *   already exists.
 * - Warm-lease fast path (`0ms` local overhead): reuses a verified lease immediately when the
 *   persistent SSE stream for `(rootKey, revision, sessionId)` is actively connected and relay
 *   credentials have not rotated.
 */

import { t } from "../../i18n/index";
import { collectBaselineAssistantIds, sleepAbortable } from "./session-stream";

const TRAILING_SLASH_RE = /\/$/;
export const COMPUTER_ROOT_KEY_RE = /^[a-f0-9]{64}$/;
export const COMPUTER_REVISION_RE = /^[a-f0-9]{32}$/;
export const COMPUTER_SESSION_ID_RE = /^[a-f0-9]{12}$/;

const PLACEHOLDER_BINDING_IDS = new Set([
	"desktop-ui",
	"direct-local",
	"default",
	"hud",
]);

/** Default abortable retry backoffs for transient timeout/5xx ensure failures (CODE-1/D1). */
export const DEFAULT_SESSION_RETRY_DELAYS_MS: readonly number[] = [150, 450];
/** Default server-side resident lease TTL in seconds (renewed every 30 s — 3x safety margin). */
export const DEFAULT_RESIDENT_LEASE_TTL_S = 90;
/** Bounded shutdown release timeout for `DELETE /v1/desktop/computer/session/resident`. */
export const DEFAULT_RESIDENT_RELEASE_TIMEOUT_MS = 1_000;

/**
 * Safe machine error codes that have a dedicated localized user-facing sentence for
 * Swift's `/direct/ack` `error` text field (`AppDelegate.swift:2442/2464/2473` renders
 * `params.error ?? L10n.t("card.error.send_failed")` verbatim as visible card copy).
 *
 * Every other code (`no_active_session`, `empty_prompt`, `session_unavailable`,
 * `invalid_response`, `backend_timeout`, etc.) returns `null` so Swift displays its
 * own 8-locale localized `card.error.send_failed` copy — NEVER a raw snake_case code.
 */
const APPROVAL_PENDING_ERROR_CODE = "approval_pending";

export interface BackendRelay {
	url: string;
	token: string;
}

export interface ComputerSessionModelHint {
	provider: string;
	model_id: string;
	reasoning_effort: string | null;
	fast_mode: boolean | null;
}

export interface ComputerSessionHints {
	cwd: string;
	model?: ComputerSessionModelHint;
}

export interface ComputerSessionLease {
	sessionId: string;
	rootKey: string;
	binding: string;
	revision: string;
	key: string;
	baselineAssistantIds: Set<string>;
	verified: boolean;
	requestSeq: number;
	relay: BackendRelay;
	/** True when backed by a server-side TTL-bounded resident pin (`POST /resident`). */
	resident?: boolean;
	/** Server-advertised resident lease expiration timestamp in epoch milliseconds. */
	leaseExpiresAtMs?: number | null;
	/** Effective resident lease TTL in seconds. */
	leaseTtlS?: number | null;
	/** Server-reported warm state for the resident runtime. */
	warmState?: "warm" | "warming" | null;
}

export interface ResidentSessionOptions {
	bindingId?: string;
	binding?: string;
	signal?: AbortSignal;
	leaseTtlS?: number;
	/** Override retry backoff schedule (primarily for deterministic timing tests). */
	retryDelaysMs?: readonly number[];
}

export interface ComputerResidentReleaseResult {
	released: boolean;
	sessionId: string | null;
}

export interface BoundSessionInfo {
	sessionId: string;
	baselineAssistantIds: Set<string>;
	rootKey: string;
	revision: string;
	lease: ComputerSessionLease;
	/** Operation-scoped pinned relay that succeeded for both `ensure` and `verify` (SEC-1). */
	relay: BackendRelay;
	/** Fenced sequence number verified by this bind (SEC-2). */
	requestSeq: number;
}

export interface ComputerSessionEnsureResult {
	sessionId: string | null;
	binding: string;
	rootKey: string;
	revision: string;
	created: boolean;
	replayed: boolean;
	key: string;
	relay: BackendRelay;
	resident?: boolean;
	leaseExpiresAtMs?: number | null;
	leaseTtlS?: number | null;
	warmState?: "warm" | "warming" | null;
}

export interface SessionVerification {
	ok: boolean;
	missing: boolean;
	aborted: boolean;
	baselineAssistantIds: Set<string>;
	hints: ComputerSessionHints;
	error: ComputerSessionRelayError | null;
}

export interface BindSessionOptions {
	/** Force a fresh backend `ensure` even when the warm-lease fast path would otherwise apply. */
	forceEnsure?: boolean;
	/** Notified `true` only while an actual retry attempt is in flight; `false` on settle/exhaustion. */
	onRetryStateChange?: (retrying: boolean, attempt: number) => void;
	/** Override retry backoff schedule (primarily for deterministic timing tests). */
	retryDelaysMs?: readonly number[];
}

interface InFlightBind {
	requestSeq: number;
	bindingId: string;
	controller: AbortController;
	superseded: boolean;
}

interface ColdCreateFlight {
	promise: Promise<BoundSessionInfo | null>;
	controller: AbortController;
	waiterCount: number;
}

/** A relay failure is distinct from an honest empty ensure result. */
export class ComputerSessionRelayError extends Error {
	readonly code: string;
	readonly status: number | null;

	constructor(code: string, message: string, status: number | null = null) {
		super(message);
		this.name = "ComputerSessionRelayError";
		this.code = code;
		this.status = status;
	}
}

export function isPlainRecord(
	value: unknown,
): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPlaceholderBindingId(bindingId: string): boolean {
	return PLACEHOLDER_BINDING_IDS.has(bindingId.trim().toLowerCase());
}

export function sessionLeaseKey(
	rootKey: string,
	binding: string,
	revision: string,
): string {
	return JSON.stringify([rootKey, binding, revision]);
}

export function invalidSessionResponse(): ComputerSessionRelayError {
	return new ComputerSessionRelayError("invalid_response", "invalid_response");
}

export function isAuthSessionError(error: unknown): boolean {
	return (
		error instanceof ComputerSessionRelayError &&
		(error.status === 401 || error.status === 403)
	);
}

export function isRetryableSessionError(error: unknown): boolean {
	return (
		error instanceof ComputerSessionRelayError &&
		(error.code === "backend_timeout" ||
			error.code === "backend_unreachable" ||
			(error.status !== null && error.status >= 500))
	);
}

export function sessionHttpError(
	body: unknown,
	status: number,
): ComputerSessionRelayError {
	const root = isPlainRecord(body) ? body : {};
	const detail = isPlainRecord(root.detail) ? root.detail : null;
	const code =
		typeof detail?.code === "string" && detail.code.trim()
			? detail.code.trim()
			: `http_${status}`;
	const message =
		typeof detail?.message === "string" && detail.message.trim()
			? detail.message
			: typeof root.detail === "string" && root.detail.trim()
				? root.detail
				: `http_${status}`;
	return new ComputerSessionRelayError(code, message, status);
}

export function sessionThrowableError(
	error: unknown,
): ComputerSessionRelayError {
	if (error instanceof ComputerSessionRelayError) return error;
	const code =
		error instanceof Error && error.name === "TimeoutError"
			? "backend_timeout"
			: "backend_unreachable";
	// Do not propagate fetch errors verbatim: they can contain URLs or headers.
	return new ComputerSessionRelayError(code, code);
}

/**
 * D4 + i18n boundary sanitizer for Swift `/direct/ack` (`error` field):
 * - NEVER forwards raw HTTP `detail.message`, internal error codes (`invalid_response`,
 *   `backend_timeout`, `stale_session_generation`), or raw English snake_case codes
 *   (`no_active_session`, `empty_prompt`, `approval_pending`, `session_unavailable`)
 *   to Swift `AppDelegate.swift:2442/2464/2473` (which renders `params.error` verbatim
 *   as visible Response Card copy).
 * - Maps `"approval_pending"` to the localized `ui.chat.voice.card_pending` string
 *   (falling back to `null` if the translator is unavailable).
 * - Returns `null` for all other codes so Swift renders its own 8-locale localized
 *   `L10n.t("card.error.send_failed")` copy while full diagnostics stay in main logs.
 */
export function safeDirectAckError(error: unknown): string | null {
	let code = "";
	if (typeof error === "string") {
		code = error.trim();
	} else if (error instanceof ComputerSessionRelayError) {
		code = error.code.trim();
	}
	if (code === APPROVAL_PENDING_ERROR_CODE) {
		try {
			const localized = t("ui.chat.voice.card_pending");
			if (localized && localized !== "ui.chat.voice.card_pending") {
				return localized;
			}
		} catch {
			// Fall through to null so Swift uses its own localized fallback copy.
		}
		return null;
	}
	return null;
}

/** Read only the DraftModel-shaped first-use hints from a session GET snapshot. */
export function sessionHintsFromBody(body: unknown): ComputerSessionHints {
	const root = isPlainRecord(body) ? body : {};
	const result = isPlainRecord(root.result) ? root.result : root;
	const payload = isPlainRecord(result.payload) ? result.payload : result;
	const frontend = isPlainRecord(payload.frontend) ? payload.frontend : null;
	// The nested snapshot is canonical; the flat fallback keeps older loopback
	// fixtures and older backends readable without inventing a second GET.
	const snapshot = isPlainRecord(frontend?.snapshot)
		? frontend.snapshot
		: frontend;
	const cwd =
		typeof snapshot?.cwd === "string" && snapshot.cwd.trim()
			? snapshot.cwd
			: "~";
	const selected = isPlainRecord(snapshot?.selected_model)
		? snapshot.selected_model
		: null;
	if (!selected) return { cwd };
	const provider = selected.provider;
	const modelId = selected.model_id;
	if (
		typeof provider !== "string" ||
		!provider.trim() ||
		typeof modelId !== "string" ||
		!modelId.trim()
	) {
		return { cwd };
	}
	const effort = selected.reasoning_effort;
	return {
		cwd,
		model: {
			provider,
			model_id: modelId,
			reasoning_effort:
				typeof effort === "string" && effort.trim() ? effort : null,
			fast_mode:
				typeof selected.fast_mode === "boolean" ? selected.fast_mode : null,
		},
	};
}

function cloneHints(hints: ComputerSessionHints): ComputerSessionHints {
	return {
		cwd: hints.cwd,
		...(hints.model ? { model: { ...hints.model } } : {}),
	};
}

function parseLeaseExpiresAtMs(raw: unknown): number | null {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
		return null;
	}
	// Normalize Unix seconds (< 1e12) to epoch milliseconds; accept ms verbatim.
	return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
}

function sessionVerificationFailure(
	error: ComputerSessionRelayError | null = null,
	missing = false,
	aborted = false,
): SessionVerification {
	return {
		ok: false,
		missing,
		aborted,
		baselineAssistantIds: new Set<string>(),
		hints: { cwd: "~" },
		error,
	};
}

export interface ComputerSessionLeaseManagerDeps {
	getBackendRelay: () => { url: string; token: string | null } | null;
	getActiveSessionId?: () => string | null;
	getFetch: () => typeof fetch;
	isStreamConnectedForLease: (lease: ComputerSessionLease) => boolean;
	onLeaseVerified: (lease: ComputerSessionLease) => void;
	onLeaseRevoked: (lease: ComputerSessionLease) => Promise<void> | void;
	retryDelaysMs?: readonly number[];
}

export class ComputerSessionLeaseManager {
	private readonly deps: ComputerSessionLeaseManagerDeps;
	private readonly retryDelaysMs: readonly number[];

	/** Native binding -> verified dedicated session ID. */
	readonly bindingSessions = new Map<string, string>();

	private lease: ComputerSessionLease | null = null;
	private leaseKey: string | null = null;
	private leaseMutationSeq = 0;
	private leaseRevoked = false;
	private requestSeqCounter = 0;
	private cacheEpoch = 0;
	private readonly bindingRequestSeq = new Map<string, number>();

	/** CODE-2 / D2: single shared generation-scoped hints snapshot across ALL native bindings. */
	private firstUseHintsSnapshot: ComputerSessionHints | null = null;
	private firstUseHintsInFlight: Promise<ComputerSessionHints | null> | null =
		null;

	/**
	 * Cached backward-compatibility marker when an older Core daemon answers HTTP 404/405
	 * on `POST /v1/desktop/computer/session/resident`. Reset on relay URL/token/generation change.
	 */
	private residentEndpointUnsupportedForUrl: string | null = null;
	private residentEndpointUnsupportedToken: string | null = null;

	private mutationChain: Promise<void> = Promise.resolve();
	private readonly inFlightBinds = new Set<InFlightBind>();
	private readonly coldCreateFlights = new Map<string, ColdCreateFlight>();

	constructor(deps: ComputerSessionLeaseManagerDeps) {
		this.deps = deps;
		this.retryDelaysMs = deps.retryDelaysMs ?? DEFAULT_SESSION_RETRY_DELAYS_MS;
	}

	get sessionLease(): ComputerSessionLease | null {
		return this.lease;
	}

	get sessionCacheEpoch(): number {
		return this.cacheEpoch;
	}

	get sessionRequestSeq(): number {
		return this.requestSeqCounter;
	}

	getBindingSessionId(bindingId: string): string | null {
		return this.bindingSessions.get(bindingId) ?? null;
	}

	clearBinding(bindingId: string): void {
		this.bindingSessions.delete(bindingId);
	}

	/**
	 * SEC-2 pre-dispatch check: verify immediately before `/messages`, `/utterance`,
	 * or live WS construction that the lease is still the live, verified, fenced generation.
	 */
	isLeaseStillCurrent(
		lease: ComputerSessionLease,
		bindingId: string,
		expectedRequestSeq: number,
	): boolean {
		return (
			this.lease === lease &&
			lease.verified &&
			lease.requestSeq === expectedRequestSeq &&
			this.bindingSessions.get(bindingId) === lease.sessionId
		);
	}

	/** Reset all generation state and abort every in-flight bind. */
	reset(): void {
		this.cacheEpoch += 1;
		for (const flight of this.inFlightBinds) {
			flight.superseded = true;
			flight.controller.abort();
		}
		this.inFlightBinds.clear();
		for (const cold of this.coldCreateFlights.values()) {
			cold.controller.abort();
		}
		this.coldCreateFlights.clear();
		this.lease = null;
		this.leaseKey = null;
		this.leaseMutationSeq = 0;
		this.leaseRevoked = false;
		this.bindingRequestSeq.clear();
		this.bindingSessions.clear();
		this.firstUseHintsSnapshot = null;
		this.firstUseHintsInFlight = null;
		this.residentEndpointUnsupportedForUrl = null;
		this.residentEndpointUnsupportedToken = null;
	}

	/** Clear cached `/resident` 404/405 marker (e.g. after daemon restart/upgrade). */
	clearResidentUnsupportedCache(): void {
		this.residentEndpointUnsupportedForUrl = null;
		this.residentEndpointUnsupportedToken = null;
	}

	isResidentEndpointUnsupported(relay: BackendRelay): boolean {
		return (
			this.residentEndpointUnsupportedForUrl !== null &&
			this.residentEndpointUnsupportedForUrl === relay.url &&
			this.residentEndpointUnsupportedToken === relay.token
		);
	}

	private markResidentEndpointUnsupported(
		relay: BackendRelay,
		epoch: number,
	): void {
		if (epoch !== this.cacheEpoch) return;
		this.residentEndpointUnsupportedForUrl = relay.url;
		this.residentEndpointUnsupportedToken = relay.token;
	}

	private hasForegroundBindInFlight(): boolean {
		return this.inFlightBinds.size > 0 || this.coldCreateFlights.size > 0;
	}

	/**
	 * Eagerly ensure and attach the TTL-bounded server-side resident Computer session
	 * (`POST /v1/desktop/computer/session/resident`).
	 *
	 * - Uses operation-scoped pinned `relay` auth (SEC-1) and generation fencing (SEC-2).
	 * - Backward compatible: HTTP 404/405 caches `residentEndpointUnsupportedForUrl`
	 *   (reset on relay URL/token/generation change) and falls back seamlessly to
	 *   `bindSessionOnce("desktop-ui", signal, false)` with zero error spam.
	 * - Honors HTTP 409 (`computer_session_receipt_unsafe` / `computer_session_owner_unknown`)
	 *   as non-retryable fail-closed errors.
	 * - Immediately notifies `onLeaseVerified` on HTTP 200 so persistent SSE opens eagerly
	 *   before the first hotkey press (0 ms bind + 0 ms SSE connect on hotkey).
	 */
	async ensureResidentSession(
		options: ResidentSessionOptions = {},
	): Promise<BoundSessionInfo | null> {
		const bindingId = options.bindingId ?? "desktop-ui";
		const binding = options.binding ?? "default";
		const signal = options.signal;
		const leaseTtlS = options.leaseTtlS ?? DEFAULT_RESIDENT_LEASE_TTL_S;
		if (signal?.aborted) return null;

		const liveRelay = this.readRelay();
		if (!liveRelay) return null;

		// Never clobber an active foreground user bind by allocating a competing requestSeq.
		if (this.hasForegroundBindInFlight()) {
			return null;
		}

		// Older Core daemon cached as lacking `/resident`: fall back seamlessly to read-only probe.
		if (this.isResidentEndpointUnsupported(liveRelay)) {
			if (
				this.lease?.verified &&
				this.lease.relay.url === liveRelay.url &&
				this.lease.relay.token === liveRelay.token
			) {
				return {
					sessionId: this.lease.sessionId,
					baselineAssistantIds: new Set(this.lease.baselineAssistantIds),
					rootKey: this.lease.rootKey,
					revision: this.lease.revision,
					lease: this.lease,
					relay: this.lease.relay,
					requestSeq: this.lease.requestSeq,
				};
			}
			return await this.bindSessionOnce(bindingId, signal, false);
		}

		return await this.runResidentBindAttempt({
			bindingId,
			binding,
			signal,
			leaseTtlS,
			retryDelaysMs: options.retryDelaysMs ?? this.retryDelaysMs,
			isRenewal: false,
		});
	}

	/**
	 * Renew an active resident lease (called every 30 s — 3x safety margin inside 90 s TTL).
	 *
	 * - When `(key, sessionId)` matches an already-verified lease, refreshes TTL metadata and
	 *   relay credentials in place WITHOUT bumping `requestSeqCounter` (zero disruption to any
	 *   in-flight user turn) and re-attaches SSE if dropped or token-rotated.
	 * - When the daemon restarted with a new session/revision or no lease exists yet, runs the
	 *   full fenced verification + eager SSE attach path.
	 */
	async renewResidentSession(
		options: ResidentSessionOptions = {},
	): Promise<BoundSessionInfo | null> {
		const bindingId = options.bindingId ?? "desktop-ui";
		const binding = options.binding ?? "default";
		const signal = options.signal;
		const leaseTtlS = options.leaseTtlS ?? DEFAULT_RESIDENT_LEASE_TTL_S;
		if (signal?.aborted) return null;

		const liveRelay = this.readRelay();
		if (!liveRelay) return null;

		if (this.hasForegroundBindInFlight()) {
			return null;
		}

		if (this.isResidentEndpointUnsupported(liveRelay)) {
			// Re-attach SSE if a verified lease exists on the same legacy daemon; otherwise no-op.
			if (
				this.lease?.verified &&
				this.lease.relay.url === liveRelay.url &&
				this.lease.relay.token === liveRelay.token
			) {
				if (!this.deps.isStreamConnectedForLease(this.lease)) {
					this.deps.onLeaseVerified(this.lease);
				}
				return {
					sessionId: this.lease.sessionId,
					baselineAssistantIds: new Set(this.lease.baselineAssistantIds),
					rootKey: this.lease.rootKey,
					revision: this.lease.revision,
					lease: this.lease,
					relay: this.lease.relay,
					requestSeq: this.lease.requestSeq,
				};
			}
			return null;
		}

		return await this.runResidentBindAttempt({
			bindingId,
			binding,
			signal,
			leaseTtlS,
			retryDelaysMs: options.retryDelaysMs ?? [],
			isRenewal: true,
		});
	}

	/**
	 * Release the server-side resident pin (`DELETE /v1/desktop/computer/session/resident?binding=default`)
	 * with a bounded `1_000 ms` timeout BEFORE detaching SSE and resetting the lease manager.
	 * Swallows network, timeout, and 404/405 errors cleanly so shutdown never blocks.
	 */
	async releaseResidentSession(
		options: { binding?: string; timeoutMs?: number } = {},
	): Promise<ComputerResidentReleaseResult> {
		const binding = options.binding ?? "default";
		const timeoutMs = options.timeoutMs ?? DEFAULT_RESIDENT_RELEASE_TIMEOUT_MS;
		const currentLease = this.lease;
		const sessionId = currentLease?.sessionId ?? null;
		const relay = currentLease?.relay ?? this.readRelay();
		if (currentLease) {
			currentLease.resident = false;
		}
		if (!relay || this.isResidentEndpointUnsupported(relay)) {
			return { released: false, sessionId };
		}

		const fetchImpl = this.deps.getFetch();
		const baseUrl = relay.url.replace(TRAILING_SLASH_RE, "");
		const url = `${baseUrl}/v1/desktop/computer/session/resident?binding=${encodeURIComponent(binding)}`;
		try {
			const res = await fetchImpl(url, {
				method: "DELETE",
				headers: {
					Authorization: `Bearer ${relay.token}`,
				},
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (res.status === 404 || res.status === 405) {
				this.markResidentEndpointUnsupported(relay, this.cacheEpoch);
				return { released: false, sessionId };
			}
			const body = await res.json().catch(() => null);
			if (!res.ok) {
				return { released: false, sessionId };
			}
			const root = isPlainRecord(body) ? body : null;
			const data = root && isPlainRecord(root.result) ? root.result : root;
			const released =
				typeof data?.released === "boolean" ? data.released : true;
			const reportedSessionId =
				typeof data?.session_id === "string" && data.session_id.trim()
					? data.session_id.trim()
					: sessionId;
			return { released, sessionId: reportedSessionId };
		} catch {
			// Shutdown must never block or throw on unreachable/restarting daemons.
			return { released: false, sessionId };
		}
	}

	/** Revoke ONLY the matching lease revision (e.g. on SSE `session_deleted` or 404/410). */
	async revokeMatchingLease(
		rootKey: string,
		revision: string,
		sessionId: string,
	): Promise<boolean> {
		return await this.mutate(async () => {
			const current = this.lease;
			if (
				!current ||
				current.rootKey !== rootKey ||
				current.revision !== revision ||
				current.sessionId !== sessionId
			) {
				return false;
			}
			const seq = ++this.requestSeqCounter;
			await this.revokeLeaseInternal(current, seq);
			return true;
		});
	}

	/**
	 * Ensure and verify the backend-owned `"default"` dedicated session.
	 *
	 * - Warm-lease fast path (`0ms`): when `create === true`, `!forceEnsure`, the
	 *   current lease is verified, persistent SSE is actively connected for that
	 *   exact `(rootKey, revision, sessionId)`, and relay auth has not rotated,
	 *   reuse immediately with zero HTTP calls.
	 * - Otherwise executes `firstUseSessionHints` (skipped when a verified lease
	 *   already exists) -> `POST /v1/desktop/computer/session` -> `GET /v1/desktop/sessions/{id}`,
	 *   pinning the exact `relay` across every step (SEC-1), fencing completion on
	 *   `epoch` + global `requestSeq` + per-binding `requestSeq` (SEC-2), and retrying
	 *   transient timeout/5xx failures with bounded abortable backoff (CODE-1/D1).
	 */
	async bindSessionOnce(
		bindingId: string,
		signal?: AbortSignal,
		create = false,
		options?: BindSessionOptions,
	): Promise<BoundSessionInfo | null> {
		if (signal?.aborted) return null;

		// Warm-lease fast path: 0ms local overhead when verified lease + connected persistent SSE!
		if (create && !options?.forceEnsure) {
			const currentLease = this.lease;
			if (
				currentLease?.verified &&
				this.deps.isStreamConnectedForLease(currentLease)
			) {
				const liveRelay = this.readRelay();
				if (
					liveRelay &&
					liveRelay.url === currentLease.relay.url &&
					liveRelay.token === currentLease.relay.token
				) {
					this.bindingSessions.set(bindingId, currentLease.sessionId);
					return {
						sessionId: currentLease.sessionId,
						baselineAssistantIds: new Set(currentLease.baselineAssistantIds),
						rootKey: currentLease.rootKey,
						revision: currentLease.revision,
						lease: currentLease,
						relay: currentLease.relay,
						requestSeq: currentLease.requestSeq,
					};
				}
			}
		}

		// Cold-create single-flight dedupe for concurrent first-use callers on the same
		// binding when no lease exists yet. Once a lease exists, newer binds allocate a
		// fresh `requestSeq` and strictly fence older binds (SEC-2).
		if (create && this.lease === null && !options?.forceEnsure) {
			const existingCold = this.coldCreateFlights.get(bindingId);
			if (existingCold && !existingCold.controller.signal.aborted) {
				return await this.joinColdCreateFlight(existingCold, signal);
			}
			const coldController = new AbortController();
			const coldPromise = this.runBindAttempt(
				bindingId,
				coldController.signal,
				create,
				options,
			);
			const cold: ColdCreateFlight = {
				promise: coldPromise,
				controller: coldController,
				waiterCount: 0,
			};
			this.coldCreateFlights.set(bindingId, cold);
			void coldPromise
				.finally(() => {
					if (this.coldCreateFlights.get(bindingId) === cold) {
						this.coldCreateFlights.delete(bindingId);
					}
				})
				.catch(() => {});
			return await this.joinColdCreateFlight(cold, signal);
		}

		return await this.runBindAttempt(bindingId, signal, create, options);
	}

	private async joinColdCreateFlight(
		cold: ColdCreateFlight,
		signal?: AbortSignal,
	): Promise<BoundSessionInfo | null> {
		if (signal?.aborted) return null;
		cold.waiterCount += 1;
		let cleaned = false;
		const detach = () => {
			if (cleaned) return;
			cleaned = true;
			cold.waiterCount -= 1;
			if (cold.waiterCount <= 0) {
				cold.controller.abort();
			}
		};
		if (!signal) {
			try {
				return await cold.promise;
			} finally {
				detach();
			}
		}
		return await new Promise<BoundSessionInfo | null>((resolve, reject) => {
			const onAbort = () => {
				detach();
				resolve(null);
			};
			signal.addEventListener("abort", onAbort, { once: true });
			cold.promise.then(
				(value) => {
					signal.removeEventListener("abort", onAbort);
					detach();
					resolve(signal.aborted ? null : value);
				},
				(err) => {
					signal.removeEventListener("abort", onAbort);
					detach();
					if (signal.aborted) {
						resolve(null);
					} else {
						reject(err);
					}
				},
			);
		});
	}

	private async runBindAttempt(
		bindingId: string,
		signal: AbortSignal | undefined,
		create: boolean,
		options?: BindSessionOptions,
	): Promise<BoundSessionInfo | null> {
		if (signal?.aborted) return null;
		const epoch = this.cacheEpoch;
		const requestSeq = ++this.requestSeqCounter;
		this.bindingRequestSeq.set(bindingId, requestSeq);

		const bindController = new AbortController();
		const flight: InFlightBind = {
			requestSeq,
			bindingId,
			controller: bindController,
			superseded: false,
		};
		this.inFlightBinds.add(flight);

		const effectiveSignal = signal
			? AbortSignal.any([signal, bindController.signal])
			: bindController.signal;

		const retryDelaysMs = options?.retryDelaysMs ?? this.retryDelaysMs;
		let frozenHints: ComputerSessionHints | null = null;
		let pinnedRelay: BackendRelay | null = null;
		let verifyAuthRetryUsed = false;
		let retryAttempt = 0;
		let emittedRetrying = false;

		const throwIfSuperseded = (): boolean => {
			if (signal?.aborted) return true;
			if (
				flight.superseded ||
				epoch !== this.cacheEpoch ||
				requestSeq !== this.requestSeqCounter ||
				this.bindingRequestSeq.get(bindingId) !== requestSeq
			) {
				throw new ComputerSessionRelayError(
					"stale_session_generation",
					"stale_session_generation",
				);
			}
			return false;
		};

		try {
			while (true) {
				try {
					if (signal?.aborted) return null;
					if (flight.superseded || epoch !== this.cacheEpoch) {
						throw new ComputerSessionRelayError(
							"stale_session_generation",
							"stale_session_generation",
						);
					}

					if (!pinnedRelay) {
						const live = this.readRelay();
						if (!live) {
							if (create) {
								throw new ComputerSessionRelayError(
									"backend_unavailable",
									"backend_unavailable",
								);
							}
							return null;
						}
						pinnedRelay = live;
					}

					// CODE-2 / D2: freeze hints once per generation across all bindings;
					// skip active-session lookup completely when a verified lease exists.
					if (!frozenHints) {
						frozenHints = create
							? await this.firstUseSessionHints(pinnedRelay, effectiveSignal)
							: { cwd: "~" };
					}
					if (!frozenHints) {
						if (signal?.aborted) return null;
						if (flight.superseded || epoch !== this.cacheEpoch) {
							throw new ComputerSessionRelayError(
								"stale_session_generation",
								"stale_session_generation",
							);
						}
						return null;
					}

					const ensured = await this.ensureDedicatedSession(
						create,
						frozenHints,
						pinnedRelay,
						effectiveSignal,
						() => signal?.aborted === true,
					);
					if (!ensured) {
						if (signal?.aborted) return null;
						if (flight.superseded || epoch !== this.cacheEpoch) {
							throw new ComputerSessionRelayError(
								"stale_session_generation",
								"stale_session_generation",
							);
						}
						return null;
					}
					// SEC-1: pin the exact relay (including any 401/403 rotation) for verify & callers!
					pinnedRelay = ensured.relay;

					const applied = await this.mutate(() =>
						this.applyEnsureResult(ensured, bindingId, requestSeq, epoch),
					);
					if (applied.stale) {
						throw new ComputerSessionRelayError(
							"stale_session_generation",
							"stale_session_generation",
						);
					}
					const lease = applied.lease;
					if (!lease || signal?.aborted) return null;

					// Fresh baseline & servability check using the EXACT pinned relay (SEC-1).
					const dedicated = await this.verifySessionAndReadBaseline(
						lease.sessionId,
						pinnedRelay,
						effectiveSignal,
					);
					if (dedicated.aborted || signal?.aborted) {
						if (signal?.aborted) return null;
						if (flight.superseded || epoch !== this.cacheEpoch) {
							throw new ComputerSessionRelayError(
								"stale_session_generation",
								"stale_session_generation",
							);
						}
						return null;
					}
					if (dedicated.error) {
						// SEC-1: On 401/403 during verify, refresh auth ONCE and restart the
						// whole bind once with rotated relay and identical create + frozen hints.
						if (isAuthSessionError(dedicated.error) && !verifyAuthRetryUsed) {
							const refreshed = this.readRelay();
							if (
								refreshed &&
								(refreshed.url !== pinnedRelay.url ||
									refreshed.token !== pinnedRelay.token)
							) {
								pinnedRelay = refreshed;
								verifyAuthRetryUsed = true;
								continue;
							}
						}
						throw dedicated.error;
					}
					if (dedicated.missing) {
						await this.mutate(() =>
							this.revokeLeaseIfCurrent(lease, bindingId, requestSeq, epoch),
						);
						return null;
					}
					if (!dedicated.ok) {
						throw invalidSessionResponse();
					}

					// SEC-2: Strict completion fence — require matching epoch, global requestSeq,
					// per-binding requestSeq, active lease identity, and non-superseded flight.
					const verifiedLease = await this.mutate(async () => {
						if (
							epoch !== this.cacheEpoch ||
							this.lease !== lease ||
							requestSeq !== this.requestSeqCounter ||
							this.bindingRequestSeq.get(bindingId) !== requestSeq ||
							flight.superseded
						) {
							return null;
						}
						lease.baselineAssistantIds = new Set(
							dedicated.baselineAssistantIds,
						);
						lease.relay = pinnedRelay as BackendRelay;
						lease.requestSeq = requestSeq;
						lease.verified = true;
						this.bindingSessions.set(bindingId, lease.sessionId);
						return lease;
					});

					if (!verifiedLease) {
						if (signal?.aborted) return null;
						throw new ComputerSessionRelayError(
							"stale_session_generation",
							"stale_session_generation",
						);
					}

					// Open persistent SSE + fire /warm on explicit create=true binds!
					if (create) {
						this.deps.onLeaseVerified(verifiedLease);
					}

					return {
						sessionId: verifiedLease.sessionId,
						baselineAssistantIds: new Set(dedicated.baselineAssistantIds),
						rootKey: verifiedLease.rootKey,
						revision: verifiedLease.revision,
						lease: verifiedLease,
						relay: pinnedRelay,
						requestSeq,
					};
				} catch (error) {
					if (signal?.aborted) return null;
					if (
						error instanceof ComputerSessionRelayError &&
						error.code === "stale_session_generation"
					) {
						throw error;
					}
					if (
						flight.superseded ||
						epoch !== this.cacheEpoch ||
						requestSeq !== this.requestSeqCounter ||
						this.bindingRequestSeq.get(bindingId) !== requestSeq
					) {
						throw new ComputerSessionRelayError(
							"stale_session_generation",
							"stale_session_generation",
						);
					}
					// CODE-1 / D1: Bounded idempotent retry on timeout/5xx with abortable backoff.
					if (
						isRetryableSessionError(error) &&
						retryAttempt < retryDelaysMs.length
					) {
						const delayMs = retryDelaysMs[retryAttempt];
						retryAttempt += 1;
						emittedRetrying = true;
						options?.onRetryStateChange?.(true, retryAttempt);
						await sleepAbortable(delayMs, effectiveSignal);
						if (throwIfSuperseded()) return null;
						// Re-read relay in case daemon restarted with rotated token during backoff.
						const latestRelay = this.readRelay();
						if (latestRelay) pinnedRelay = latestRelay;
						continue;
					}
					throw error;
				}
			}
		} finally {
			if (emittedRetrying) {
				options?.onRetryStateChange?.(false, retryAttempt);
			}
			this.inFlightBinds.delete(flight);
		}
	}

	private readRelay(): BackendRelay | null {
		const raw = this.deps.getBackendRelay();
		if (!raw?.url || !raw.token) return null;
		return { url: raw.url, token: raw.token };
	}

	private async mutate<T>(work: () => Promise<T>): Promise<T> {
		const run = this.mutationChain.then(work, work);
		this.mutationChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private abortSupersededBinds(newerSeq: number): void {
		for (const flight of this.inFlightBinds) {
			if (flight.requestSeq < newerSeq && !flight.superseded) {
				flight.superseded = true;
				flight.controller.abort();
			}
		}
	}

	/**
	 * CODE-2 / D2: Single shared generation-scoped `firstUseHintsSnapshot` +
	 * single-flight promise across ALL native bindings (`typed`, `voice`, etc.).
	 * When a verified lease already exists, skips `getActiveSessionId` completely.
	 */
	private async firstUseSessionHints(
		relay: BackendRelay,
		signal?: AbortSignal,
	): Promise<ComputerSessionHints | null> {
		if (signal?.aborted) return null;
		if (this.lease?.verified) {
			return cloneHints(this.firstUseHintsSnapshot ?? { cwd: "~" });
		}
		if (this.firstUseHintsSnapshot) {
			return cloneHints(this.firstUseHintsSnapshot);
		}
		if (this.firstUseHintsInFlight) {
			const shared = await this.firstUseHintsInFlight;
			if (!shared || signal?.aborted) return null;
			return cloneHints(shared);
		}

		const epoch = this.cacheEpoch;
		const flight = (async (): Promise<ComputerSessionHints | null> => {
			const hints: ComputerSessionHints = { cwd: "~" };
			let activeId = "";
			try {
				activeId = this.deps.getActiveSessionId?.()?.trim() || "";
			} catch (error) {
				throw sessionThrowableError(error);
			}
			if (activeId && !isPlaceholderBindingId(activeId)) {
				const active = await this.verifySessionAndReadBaseline(
					activeId,
					relay,
					signal,
				);
				if (active.aborted || signal?.aborted) return null;
				if (active.error) throw active.error;
				if (active.ok) {
					hints.cwd = active.hints.cwd;
					if (active.hints.model) hints.model = { ...active.hints.model };
				} else if (!active.missing) {
					throw invalidSessionResponse();
				}
			}
			const stored = cloneHints(hints);
			if (epoch === this.cacheEpoch) {
				this.firstUseHintsSnapshot = stored;
			}
			return cloneHints(stored);
		})();

		this.firstUseHintsInFlight = flight;
		try {
			return await flight;
		} finally {
			if (this.firstUseHintsInFlight === flight) {
				this.firstUseHintsInFlight = null;
			}
		}
	}

	private async revokeLeaseInternal(
		lease: ComputerSessionLease,
		requestSeq: number,
	): Promise<void> {
		if (this.lease === lease) this.lease = null;
		this.leaseKey = lease.key;
		this.leaseMutationSeq = requestSeq;
		this.leaseRevoked = true;
		lease.verified = false;
		this.abortSupersededBinds(requestSeq);
		for (const [bindingId, sessionId] of this.bindingSessions) {
			if (sessionId === lease.sessionId) {
				this.bindingSessions.delete(bindingId);
			}
		}
		this.firstUseHintsSnapshot = null;
		this.firstUseHintsInFlight = null;
		await this.deps.onLeaseRevoked(lease);
	}

	private async revokeLeaseIfCurrent(
		lease: ComputerSessionLease,
		bindingId: string,
		requestSeq: number,
		epoch: number,
	): Promise<void> {
		if (
			epoch !== this.cacheEpoch ||
			this.lease !== lease ||
			this.bindingRequestSeq.get(bindingId) !== requestSeq ||
			requestSeq < this.leaseMutationSeq
		) {
			return;
		}
		await this.revokeLeaseInternal(lease, requestSeq);
	}

	private async applyEnsureResult(
		ensured: ComputerSessionEnsureResult,
		bindingId: string,
		requestSeq: number,
		epoch: number,
	): Promise<{ lease: ComputerSessionLease | null; stale: boolean }> {
		if (epoch !== this.cacheEpoch) {
			return { lease: null, stale: true };
		}
		const key = ensured.key;
		if (ensured.sessionId === null) {
			if (this.bindingRequestSeq.get(bindingId) !== requestSeq) {
				return { lease: null, stale: true };
			}
			if (this.lease?.key === key) {
				if (requestSeq < this.leaseMutationSeq) {
					return { lease: null, stale: true };
				}
				await this.revokeLeaseInternal(this.lease, requestSeq);
				return { lease: null, stale: false };
			}
			if (requestSeq < this.leaseMutationSeq) {
				return { lease: null, stale: true };
			}
			if (!this.lease) {
				this.leaseKey = key;
				this.leaseMutationSeq = requestSeq;
				this.leaseRevoked = true;
			}
			return { lease: null, stale: false };
		}

		if (this.lease?.key === key) {
			if (this.lease.sessionId !== ensured.sessionId) {
				await this.revokeLeaseInternal(this.lease, requestSeq);
				throw invalidSessionResponse();
			}
			this.lease.relay = ensured.relay;
			if (ensured.resident !== undefined) {
				this.lease.resident = ensured.resident;
			}
			if (ensured.leaseExpiresAtMs !== undefined) {
				this.lease.leaseExpiresAtMs = ensured.leaseExpiresAtMs;
			}
			if (ensured.leaseTtlS !== undefined) {
				this.lease.leaseTtlS = ensured.leaseTtlS;
			}
			if (ensured.warmState !== undefined) {
				this.lease.warmState = ensured.warmState;
			}
			return { lease: this.lease, stale: false };
		}

		if (
			(this.lease !== null || this.leaseMutationSeq > 0) &&
			this.bindingRequestSeq.get(bindingId) !== requestSeq
		) {
			return { lease: null, stale: true };
		}
		if (this.leaseKey === key && this.leaseRevoked) {
			return { lease: null, stale: true };
		}
		if (requestSeq < this.leaseMutationSeq) {
			return { lease: null, stale: true };
		}
		if (this.lease) {
			await this.revokeLeaseInternal(this.lease, requestSeq);
		} else {
			this.abortSupersededBinds(requestSeq);
		}
		const nextLease: ComputerSessionLease = {
			sessionId: ensured.sessionId,
			rootKey: ensured.rootKey,
			binding: ensured.binding,
			revision: ensured.revision,
			key,
			baselineAssistantIds: new Set<string>(),
			verified: false,
			requestSeq,
			relay: ensured.relay,
			...(ensured.resident !== undefined ? { resident: ensured.resident } : {}),
			...(ensured.leaseExpiresAtMs !== undefined
				? { leaseExpiresAtMs: ensured.leaseExpiresAtMs }
				: {}),
			...(ensured.leaseTtlS !== undefined
				? { leaseTtlS: ensured.leaseTtlS }
				: {}),
			...(ensured.warmState !== undefined
				? { warmState: ensured.warmState }
				: {}),
		};
		this.lease = nextLease;
		this.leaseKey = key;
		this.leaseMutationSeq = requestSeq;
		this.leaseRevoked = false;
		return { lease: nextLease, stale: false };
	}

	private async runResidentBindAttempt(params: {
		bindingId: string;
		binding: string;
		signal?: AbortSignal;
		leaseTtlS: number;
		retryDelaysMs: readonly number[];
		isRenewal: boolean;
	}): Promise<BoundSessionInfo | null> {
		const { bindingId, binding, signal, leaseTtlS, retryDelaysMs, isRenewal } =
			params;
		if (signal?.aborted) return null;
		const epoch = this.cacheEpoch;
		const hints = cloneHints(this.firstUseHintsSnapshot ?? { cwd: "~" });
		let pinnedRelay: BackendRelay | null = null;
		let verifyAuthRetryUsed = false;
		let retryAttempt = 0;

		// Only allocate a fenced requestSeq/InFlightBind when creating or replacing a lease;
		// in-place renewal of an already-verified lease with unchanged (key, sessionId) updates
		// TTL & relay metadata under `mutate()` without disturbing active foreground turns.
		// Boxed in a mutable holder so TypeScript does not narrow assignments inside `allocateFlight`.
		const flightRef: { current: InFlightBind | null } = { current: null };
		let requestSeq = 0;

		const allocateFlight = (): AbortSignal => {
			const existing = flightRef.current;
			if (existing) {
				return signal
					? AbortSignal.any([signal, existing.controller.signal])
					: existing.controller.signal;
			}
			requestSeq = ++this.requestSeqCounter;
			this.bindingRequestSeq.set(bindingId, requestSeq);
			const controller = new AbortController();
			const created: InFlightBind = {
				requestSeq,
				bindingId,
				controller,
				superseded: false,
			};
			flightRef.current = created;
			this.inFlightBinds.add(created);
			return signal
				? AbortSignal.any([signal, controller.signal])
				: controller.signal;
		};

		try {
			while (true) {
				try {
					if (signal?.aborted || epoch !== this.cacheEpoch) return null;
					if (flightRef.current?.superseded) {
						throw new ComputerSessionRelayError(
							"stale_session_generation",
							"stale_session_generation",
						);
					}
					if (!pinnedRelay) {
						const live = this.readRelay();
						if (!live) return null;
						pinnedRelay = live;
					}

					// ARCH-1: Snapshot sequence counters BEFORE the background `/resident` POST so
					// a delayed response resolving after a newer foreground bind/mutation can NEVER
					// allocate a higher requestSeq, revoke the newer foreground lease, or detach SSE!
					const startReqSeq = this.requestSeqCounter;
					const startMutationSeq = this.leaseMutationSeq;
					const residentRes = await this.postResidentSession(
						binding,
						hints,
						leaseTtlS,
						pinnedRelay,
						signal,
					);
					if (signal?.aborted || epoch !== this.cacheEpoch) return null;

					if (residentRes.unsupported) {
						this.markResidentEndpointUnsupported(residentRes.relay, epoch);
						if (
							isRenewal ||
							(!flightRef.current &&
								(this.requestSeqCounter !== startReqSeq ||
									this.leaseMutationSeq !== startMutationSeq))
						) {
							return null;
						}
						// Yield cleanly if a foreground user bind started while /resident was in flight.
						if (this.hasForegroundBindInFlight()) {
							return null;
						}
						// If a lease is already verified on the exact same relay, return it directly;
						// otherwise fall back seamlessly to read-only bindSessionOnce to refresh relay.
						const current = this.lease;
						if (
							current?.verified &&
							current.relay.url === residentRes.relay.url &&
							current.relay.token === residentRes.relay.token
						) {
							return {
								sessionId: current.sessionId,
								baselineAssistantIds: new Set(current.baselineAssistantIds),
								rootKey: current.rootKey,
								revision: current.revision,
								lease: current,
								relay: current.relay,
								requestSeq: current.requestSeq,
							};
						}
						return await this.bindSessionOnce(bindingId, signal, false);
					}

					if (
						!flightRef.current &&
						(this.requestSeqCounter !== startReqSeq ||
							this.leaseMutationSeq !== startMutationSeq)
					) {
						return null;
					}

					const ensured = residentRes.ensured;
					pinnedRelay = ensured.relay;

					// Fast in-place renewal path when the verified lease identity did NOT change:
					// updates TTL/relay metadata and ensures SSE is attached (handling token rotation
					// or dropped streams) without bumping requestSeqCounter or issuing redundant GET.
					const renewedInPlace = await this.mutate(async () => {
						if (
							epoch !== this.cacheEpoch ||
							(!flightRef.current &&
								(this.requestSeqCounter !== startReqSeq ||
									this.leaseMutationSeq !== startMutationSeq))
						) {
							return null;
						}
						const current = this.lease;
						if (
							current?.verified &&
							current.key === ensured.key &&
							current.sessionId === ensured.sessionId
						) {
							current.relay = ensured.relay;
							current.resident = ensured.resident ?? true;
							current.leaseExpiresAtMs = ensured.leaseExpiresAtMs ?? null;
							current.leaseTtlS = ensured.leaseTtlS ?? leaseTtlS;
							current.warmState = ensured.warmState ?? null;
							this.bindingSessions.set(bindingId, current.sessionId);
							return current;
						}
						return null;
					});

					if (renewedInPlace) {
						this.deps.onLeaseVerified(renewedInPlace);
						return {
							sessionId: renewedInPlace.sessionId,
							baselineAssistantIds: new Set(
								renewedInPlace.baselineAssistantIds,
							),
							rootKey: renewedInPlace.rootKey,
							revision: renewedInPlace.revision,
							lease: renewedInPlace,
							relay: renewedInPlace.relay,
							requestSeq: renewedInPlace.requestSeq,
						};
					}

					// Cold attach or daemon restarted with a new session/revision.
					// Yield if a foreground bind started or completed while `/resident` was in flight.
					if (
						!flightRef.current &&
						(this.hasForegroundBindInFlight() ||
							this.requestSeqCounter !== startReqSeq ||
							this.leaseMutationSeq !== startMutationSeq)
					) {
						return null;
					}

					// Allocate flight AND apply lease atomically under `mutate()` so a foreground
					// bind racing into `mutate()` cannot slip between the seq check and `applyEnsureResult`.
					const effectiveSignalRef: { current: AbortSignal | null } = {
						current: null,
					};
					const applied = await this.mutate(
						async (): Promise<{
							lease: ComputerSessionLease | null;
							stale: boolean;
							yielded: boolean;
						}> => {
							if (
								epoch !== this.cacheEpoch ||
								(!flightRef.current &&
									(this.hasForegroundBindInFlight() ||
										this.requestSeqCounter !== startReqSeq ||
										this.leaseMutationSeq !== startMutationSeq))
							) {
								return { lease: null, stale: false, yielded: true };
							}
							effectiveSignalRef.current = allocateFlight();
							const appliedRes = await this.applyEnsureResult(
								ensured,
								bindingId,
								requestSeq,
								epoch,
							);
							return {
								...appliedRes,
								yielded: false,
							};
						},
					);
					if (applied.yielded) {
						return null;
					}
					if (applied.stale) {
						throw new ComputerSessionRelayError(
							"stale_session_generation",
							"stale_session_generation",
						);
					}
					const lease = applied.lease;
					const effectiveSignal = effectiveSignalRef.current;
					if (!lease || !effectiveSignal || signal?.aborted) return null;

					// Verify session servability & populate baselineAssistantIds using pinned relay (SEC-1).
					const dedicated = await this.verifySessionAndReadBaseline(
						lease.sessionId,
						pinnedRelay,
						effectiveSignal,
					);
					if (dedicated.aborted || signal?.aborted) {
						if (signal?.aborted) return null;
						if (flightRef.current?.superseded || epoch !== this.cacheEpoch) {
							throw new ComputerSessionRelayError(
								"stale_session_generation",
								"stale_session_generation",
							);
						}
						return null;
					}
					if (dedicated.error) {
						if (isAuthSessionError(dedicated.error) && !verifyAuthRetryUsed) {
							const refreshed = this.readRelay();
							if (
								refreshed &&
								(refreshed.url !== pinnedRelay.url ||
									refreshed.token !== pinnedRelay.token)
							) {
								pinnedRelay = refreshed;
								verifyAuthRetryUsed = true;
								continue;
							}
						}
						throw dedicated.error;
					}
					if (dedicated.missing) {
						await this.mutate(() =>
							this.revokeLeaseIfCurrent(lease, bindingId, requestSeq, epoch),
						);
						return null;
					}
					if (!dedicated.ok) {
						throw invalidSessionResponse();
					}

					// SEC-2: Strict completion fence before publishing verified resident lease.
					const verifiedLease = await this.mutate(async () => {
						if (
							epoch !== this.cacheEpoch ||
							this.lease !== lease ||
							requestSeq !== this.requestSeqCounter ||
							this.bindingRequestSeq.get(bindingId) !== requestSeq ||
							flightRef.current?.superseded
						) {
							return null;
						}
						lease.baselineAssistantIds = new Set(
							dedicated.baselineAssistantIds,
						);
						lease.relay = pinnedRelay as BackendRelay;
						lease.requestSeq = requestSeq;
						lease.verified = true;
						lease.resident = ensured.resident ?? true;
						lease.leaseExpiresAtMs = ensured.leaseExpiresAtMs ?? null;
						lease.leaseTtlS = ensured.leaseTtlS ?? leaseTtlS;
						lease.warmState = ensured.warmState ?? null;
						this.bindingSessions.set(bindingId, lease.sessionId);
						return lease;
					});

					if (!verifiedLease) {
						if (signal?.aborted) return null;
						throw new ComputerSessionRelayError(
							"stale_session_generation",
							"stale_session_generation",
						);
					}

					// Immediately attach persistent SSE so first hotkey press pays 0 ms bind & 0 ms SSE connect!
					this.deps.onLeaseVerified(verifiedLease);

					return {
						sessionId: verifiedLease.sessionId,
						baselineAssistantIds: new Set(dedicated.baselineAssistantIds),
						rootKey: verifiedLease.rootKey,
						revision: verifiedLease.revision,
						lease: verifiedLease,
						relay: pinnedRelay,
						requestSeq,
					};
				} catch (error) {
					if (signal?.aborted) return null;
					if (
						error instanceof ComputerSessionRelayError &&
						error.code === "stale_session_generation"
					) {
						throw error;
					}
					const activeFlight = flightRef.current;
					if (
						activeFlight?.superseded ||
						epoch !== this.cacheEpoch ||
						(activeFlight !== null &&
							(requestSeq !== this.requestSeqCounter ||
								this.bindingRequestSeq.get(bindingId) !== requestSeq))
					) {
						throw new ComputerSessionRelayError(
							"stale_session_generation",
							"stale_session_generation",
						);
					}
					// Fail-closed on 409 (e.g. computer_session_receipt_unsafe / computer_session_owner_unknown)
					// and any non-retryable 4xx; retry only transient timeout/unreachable/5xx.
					if (
						isRetryableSessionError(error) &&
						retryAttempt < retryDelaysMs.length
					) {
						const delayMs = retryDelaysMs[retryAttempt];
						retryAttempt += 1;
						const waitSignal =
							activeFlight && signal
								? AbortSignal.any([signal, activeFlight.controller.signal])
								: (activeFlight?.controller.signal ?? signal);
						await sleepAbortable(delayMs, waitSignal);
						if (signal?.aborted || epoch !== this.cacheEpoch) return null;
						const latestRelay = this.readRelay();
						if (latestRelay) pinnedRelay = latestRelay;
						continue;
					}
					throw error;
				}
			}
		} finally {
			if (flightRef.current) {
				this.inFlightBinds.delete(flightRef.current);
			}
		}
	}

	private async postResidentSession(
		binding: string,
		hints: ComputerSessionHints,
		leaseTtlS: number,
		initialRelay: BackendRelay,
		signal?: AbortSignal,
	): Promise<
		| { unsupported: true; relay: BackendRelay }
		| { unsupported: false; ensured: ComputerSessionEnsureResult }
	> {
		let relay: BackendRelay = initialRelay;
		let authRetryUsed = false;
		const fetchImpl = this.deps.getFetch();

		while (true) {
			let res: Response;
			try {
				const fetchSignal = signal
					? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
					: AbortSignal.timeout(5_000);
				res = await fetchImpl(
					`${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/computer/session/resident`,
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: `Bearer ${relay.token}`,
						},
						body: JSON.stringify({
							binding,
							cwd: hints.cwd,
							...(hints.model ? { model: hints.model } : {}),
							lease_ttl_s: leaseTtlS,
						}),
						signal: fetchSignal,
					},
				);
			} catch (error) {
				if (signal?.aborted) {
					throw new ComputerSessionRelayError(
						"stale_session_generation",
						"stale_session_generation",
					);
				}
				throw sessionThrowableError(error);
			}

			if (res.status === 404 || res.status === 405) {
				await res.arrayBuffer().catch(() => {});
				return { unsupported: true, relay };
			}

			const body = await res.json().catch(() => null);
			if (!res.ok) {
				const error = sessionHttpError(body, res.status);
				if (isAuthSessionError(error) && !authRetryUsed) {
					const refreshed = this.readRelay();
					if (
						refreshed &&
						(refreshed.url !== relay.url || refreshed.token !== relay.token)
					) {
						// SEC-1: Single bounded retry with rotated relay auth & identical request body.
						relay = refreshed;
						authRetryUsed = true;
						continue;
					}
				}
				throw error;
			}

			const root = isPlainRecord(body) ? body : null;
			const data = root && isPlainRecord(root.result) ? root.result : root;
			if (!data) throw invalidSessionResponse();
			const rawSessionId = data.session_id;
			const normalizedId =
				typeof rawSessionId === "string" ? rawSessionId.trim() : "";
			const returnedBinding = data.binding;
			const rootKey = data.root_key;
			const revision = data.revision;
			const created = data.created === undefined ? false : data.created;
			const replayed = data.replayed === undefined ? false : data.replayed;
			const resident = data.resident === undefined ? true : data.resident;
			if (
				!COMPUTER_SESSION_ID_RE.test(normalizedId) ||
				returnedBinding !== binding ||
				typeof rootKey !== "string" ||
				!COMPUTER_ROOT_KEY_RE.test(rootKey) ||
				typeof revision !== "string" ||
				!COMPUTER_REVISION_RE.test(revision) ||
				typeof created !== "boolean" ||
				typeof replayed !== "boolean" ||
				typeof resident !== "boolean"
			) {
				throw invalidSessionResponse();
			}

			const leaseExpiresAtMs = parseLeaseExpiresAtMs(
				data.lease_expires_at_ms ?? data.lease_expires_at,
			);
			const reportedTtl =
				typeof data.lease_ttl_s === "number" &&
				Number.isFinite(data.lease_ttl_s) &&
				data.lease_ttl_s > 0
					? data.lease_ttl_s
					: leaseTtlS;
			const warmState =
				data.warm_state === "warm" || data.warm_state === "warming"
					? data.warm_state
					: null;

			return {
				unsupported: false,
				ensured: {
					sessionId: normalizedId,
					binding: returnedBinding,
					rootKey,
					revision,
					created,
					replayed,
					key: sessionLeaseKey(rootKey, returnedBinding, revision),
					relay,
					resident,
					leaseExpiresAtMs,
					leaseTtlS: reportedTtl,
					warmState,
				},
			};
		}
	}

	private async ensureDedicatedSession(
		create: boolean,
		hints: ComputerSessionHints,
		initialRelay: BackendRelay,
		signal: AbortSignal,
		isCallerAborted: () => boolean,
	): Promise<ComputerSessionEnsureResult | null> {
		let relay: BackendRelay = initialRelay;
		let authRetryUsed = false;
		const fetchImpl = this.deps.getFetch();

		while (true) {
			let res: Response;
			try {
				res = await fetchImpl(
					`${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/computer/session`,
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: `Bearer ${relay.token}`,
						},
						body: JSON.stringify({
							binding: "default",
							create,
							cwd: hints.cwd,
							...(hints.model ? { model: hints.model } : {}),
						}),
						signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
					},
				);
			} catch (error) {
				if (isCallerAborted()) return null;
				if (signal.aborted) {
					throw new ComputerSessionRelayError(
						"stale_session_generation",
						"stale_session_generation",
					);
				}
				throw sessionThrowableError(error);
			}

			const body = await res.json().catch(() => null);
			if (!res.ok) {
				const error = sessionHttpError(body, res.status);
				if (isAuthSessionError(error) && !authRetryUsed) {
					const refreshed = this.readRelay();
					if (
						refreshed &&
						(refreshed.url !== relay.url || refreshed.token !== relay.token)
					) {
						// SEC-1: Single bounded retry of the SAME ensure body with rotated auth,
						// returning the rotated relay so verify & downstream callers inherit it.
						relay = refreshed;
						authRetryUsed = true;
						continue;
					}
				}
				throw error;
			}

			const root = isPlainRecord(body) ? body : null;
			const data = root && isPlainRecord(root.result) ? root.result : root;
			if (!data) throw invalidSessionResponse();
			const rawSessionId = data.session_id;
			const binding = data.binding;
			const rootKey = data.root_key;
			const revision = data.revision;
			const created = data.created;
			const replayed = data.replayed;
			const normalizedId =
				typeof rawSessionId === "string" ? rawSessionId.trim() : null;
			if (
				(rawSessionId !== null &&
					(normalizedId === null ||
						!COMPUTER_SESSION_ID_RE.test(normalizedId))) ||
				binding !== "default" ||
				typeof rootKey !== "string" ||
				!COMPUTER_ROOT_KEY_RE.test(rootKey) ||
				typeof revision !== "string" ||
				(revision !== "" && !COMPUTER_REVISION_RE.test(revision)) ||
				(rawSessionId !== null && revision === "") ||
				typeof created !== "boolean" ||
				typeof replayed !== "boolean"
			) {
				throw invalidSessionResponse();
			}
			return {
				sessionId: normalizedId,
				binding,
				rootKey,
				revision,
				created,
				replayed,
				key: sessionLeaseKey(rootKey, binding, revision),
				relay,
			};
		}
	}

	private async verifySessionAndReadBaseline(
		sessionId: string,
		relay: BackendRelay,
		signal?: AbortSignal,
	): Promise<SessionVerification> {
		if (signal?.aborted) return sessionVerificationFailure(null, false, true);
		const fetchImpl = this.deps.getFetch();
		let res: Response;
		try {
			const url = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/sessions/${encodeURIComponent(sessionId)}`;
			res = await fetchImpl(url, {
				method: "GET",
				headers: { Authorization: `Bearer ${relay.token}` },
				signal: signal
					? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
					: AbortSignal.timeout(5_000),
			});
		} catch (error) {
			if (signal?.aborted) return sessionVerificationFailure(null, false, true);
			return sessionVerificationFailure(sessionThrowableError(error));
		}

		const body = await res.json().catch(() => null);
		if (signal?.aborted) return sessionVerificationFailure(null, false, true);
		if (res.status === 404 || res.status === 410) {
			return sessionVerificationFailure(null, true);
		}
		if (!res.ok) {
			return sessionVerificationFailure(sessionHttpError(body, res.status));
		}
		if (!isPlainRecord(body)) {
			return sessionVerificationFailure(invalidSessionResponse());
		}
		return {
			ok: true,
			missing: false,
			aborted: false,
			baselineAssistantIds: collectBaselineAssistantIds(body),
			hints: sessionHintsFromBody(body),
			error: null,
		};
	}
}
