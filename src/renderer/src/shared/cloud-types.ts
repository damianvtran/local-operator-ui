/**
 * Shared, dependency-free cloud session contract values for the renderer.
 *
 * WHY THIS MODULE LIVES IN `src/shared` AND IMPORTS NOTHING FROM `features/`:
 * `canonical-sessions-store.ts` (a store) must recognise and project cloud rows
 * without importing a feature module (which would close an import cycle through
 * hooks back into the store). Keeping the wire normalisers, exact decimal price
 * math and refusal envelope parsing pure and free of React/i18n imports also lets
 * Node-side tests exercise every rule with plain values.
 *
 * SAFETY INVARIANTS (RFC §5, §7.1, §7.4):
 * - Cloud `session_id` on the canonical row is namespaced `cloud:<upstream id>`
 *   so it can never collide with a local session id; `cloud_session_id` carries
 *   the upstream id for `/v1/desktop/cloud-sessions/<id>/...` BFF calls.
 * - Hourly prices are parsed from decimal strings with integer (BigInt) cents
 *   arithmetic - never `Math.round(Number(p) * 100)` (which turns $0.03981717 into
 *   $0.00 when mis-scaled) and never `toFixed` on a binary float price.
 * - `cost.held` / in-flight holds are deliberately DROPPED by the cost normaliser
 *   so no surface can render an unsettled hold as money spent.
 * - Server refusal prose is NEVER copied into `CloudRefusal.message` (the Error's
 *   `.message` is the machine code only), so no caller can accidentally render raw
 *   provider/internal text by interpolating `error.message`.
 */

export type CloudComputeMode = "cheap" | "fast";

/** New desktop choices only. Never reinterpret an existing session's wire mode. */
export const DESKTOP_CLOUD_DEFAULT_MODE: CloudComputeMode = "fast";

export type CloudComputeTarget = {
	kind: "cloud";
	mode: CloudComputeMode;
};

export const CLOUD_SESSION_PREFIX = "cloud:";
export const CLOUD_HOST_KIND = "radient_cloud";
export const PREFERRED_CLOUD_MODE_STORAGE_KEY = "lop.preferredCloudMode";

export type CloudModeCapacity = {
	id: CloudComputeMode;
	pool: string | null;
	ready: boolean | null;
	priceUsdPerHour: string | null;
	displayPrice: string | null;
	expectedStartSeconds: number | null;
	idleTimeoutSeconds: number | null;
};

export type CloudCapacity = {
	enabled: boolean;
	offered: boolean;
	eligible: boolean;
	funded: boolean;
	reasonCode: string | null;
	expectedStartSeconds: number | null;
	modes: Record<CloudComputeMode, CloudModeCapacity | null>;
	freeHours: {
		enabled: boolean;
		includedSeconds: number | null;
		remainingSeconds: number | null;
		monthUtc: string | null;
	} | null;
};

export type CloudSessionCost = {
	/** "quote" / "billed" - labelled verbatim on the cost surface. */
	basis: string | null;
	amountUsd: string | null;
	allowanceDiscountUsd: string | null;
	uncollectedUsd: string | null;
	pool: string | null;
};

export type CloudSessionSummary = {
	/** Upstream cloud session id (no prefix). */
	sessionId: string;
	/** Namespaced canonical row id `cloud:<sessionId>`. */
	canonicalId: string;
	title: string;
	status: string;
	computeMode: CloudComputeMode;
	observedPool: string | null;
	restoreState: string | null;
	reasonCode: string | null;
	repoLabel: string | null;
	pinned: boolean;
	/** Epoch seconds; zero means unknown on either canonical row clock. */
	createdAt: number;
	updatedAt: number;
	/** A partial read's birth/metadata fallback cannot replace known activity. */
	activityFallback?: boolean;
	busy: boolean | null;
	/** Counts only: a sidebar entry must never cache the card or its binding. */
	requestAttention?: { pending: number; open: number; question: boolean };
	model: string | null;
	expectedStartSeconds: number | null;
	/** Verified snapshot timestamp (ISO or epoch seconds), only when server sends it. */
	verifiedSnapshotAt: string | null;
	cost: CloudSessionCost | null;
};

export type CloudFileEntry = {
	path: string;
	size: number | null;
	sha256: string | null;
	modifiedAt: string | null;
};

const REFUSAL_KEY_TO_CODE: Readonly<Record<string, string>> = {
	"ui.chat.cloud_session.images.unsupported": "cloud_images_unsupported",
	"ui.chat.cloud_session.refusal.insufficient_credits": "insufficient_credits",
	"ui.chat.cloud_session.refusal.billing_inactive": "billing_inactive",
	"ui.chat.cloud_session.refusal.billing_exhausted_running":
		"billing_exhausted_running",
	"ui.chat.cloud_session.refusal.preview_not_enabled": "preview_not_enabled",
	"ui.chat.cloud_session.refusal.attestation_unavailable":
		"attestation_unavailable",
	"ui.chat.cloud_session.refusal.not_configured": "not_configured",
	"ui.chat.cloud_session.refusal.capacity_unavailable": "capacity_unavailable",
	"ui.chat.cloud_session.refusal.try_again_later": "try_again_later",
	"ui.chat.cloud_session.refusal.run_limit": "run_limit",
	"ui.chat.cloud_session.refusal.budget_scope": "budget_scope",
	"ui.chat.cloud_session.compute.next_wake": "session_running",
};

/** A typed refusal from the cloud BFF plane: status + machine code ONLY. */
export class CloudRefusal extends Error {
	readonly status: number;
	readonly code: string | null;
	readonly retryAfterMs: number | null;
	readonly limit: number | null;
	readonly httpStatus: number | null;
	readonly silent: boolean;

	constructor(input: {
		status: number;
		code?: string | null;
		retryAfterMs?: number | null;
		limit?: number | null;
		httpStatus?: number | null;
		silent?: boolean;
	}) {
		const code =
			typeof input.code === "string" && input.code.trim()
				? input.code.trim()
				: null;
		// `message` is the machine code, NEVER server-authored prose.
		super(code ?? `cloud_http_${input.status}`);
		this.name = "CloudRefusal";
		this.status = input.status;
		this.code = code;
		this.retryAfterMs =
			typeof input.retryAfterMs === "number" &&
			Number.isFinite(input.retryAfterMs) &&
			input.retryAfterMs > 0
				? input.retryAfterMs
				: null;
		this.limit =
			typeof input.limit === "number" &&
			Number.isFinite(input.limit) &&
			input.limit > 0
				? Math.floor(input.limit)
				: null;
		this.httpStatus = input.httpStatus ?? null;
		this.silent = input.silent === true;
	}

	/**
	 * Build a typed refusal from a failed HTTP response (`{status, body}`).
	 * Reads machine fields ONLY (`error.code`/`detail.code`/`code`, `retry_after`,
	 * `limit`, safe `refusal_key`) — NEVER server-authored `message` prose.
	 */
	static fromResponse(httpStatus: number, body: unknown): CloudRefusal {
		const facts = cloudRefusalFacts({ body, status: httpStatus }, httpStatus);
		return new CloudRefusal({
			status: facts.status || httpStatus,
			httpStatus,
			code: facts.code ?? undefined,
			retryAfterMs: facts.retryAfterMs,
			limit: facts.limit,
			silent: facts.silent,
		});
	}
}

/**
 * Extracts `{ status, code, retryAfterMs, limit }` from an unknown thrown value or
 * non-2xx response body WITHOUT reading human prose. Reads machine fields from
 * P4's `{error:{code,retry_after,refusal_key}}`, FastAPI `{detail:{...}}`, or bare
 * `{code}` envelopes. Never returns server `message`/`msg` text.
 */
export function cloudRefusalFacts(
	error: unknown,
	fallbackStatus?: number | null,
): {
	status: number;
	code: string | null;
	retryAfterMs: number | null;
	limit: number | null;
	silent: boolean;
} {
	if (error instanceof CloudRefusal) {
		return {
			status: error.status,
			code: error.code,
			retryAfterMs: error.retryAfterMs,
			limit: error.limit,
			silent: error.silent,
		};
	}
	let status: number =
		typeof fallbackStatus === "number" && Number.isFinite(fallbackStatus)
			? fallbackStatus
			: 0;
	let code: string | null = null;
	let retryAfterMs: number | null = null;
	let limit: number | null = null;
	let silent = false;
	let refusalKeyHint: string | null = null;

	const readObj = (obj: Record<string, unknown> | null) => {
		if (!obj) return;
		const st = obj.status ?? obj.httpStatus;
		if (
			typeof st === "number" &&
			Number.isFinite(st) &&
			st >= 100 &&
			st < 600
		) {
			status = st;
		}
		if (
			typeof obj.code === "string" &&
			/^[a-z][a-z0-9_]{0,63}$/.test(obj.code.trim())
		) {
			code = obj.code.trim();
		} else if (
			code === null &&
			typeof obj.error === "string" &&
			/^[a-z][a-z0-9_]{0,63}$/.test(obj.error.trim())
		) {
			code = obj.error.trim();
		}
		if (obj.silent === true) silent = true;
		if (typeof obj.refusal_key === "string") {
			refusalKeyHint = obj.refusal_key;
		}
		const raMs = obj.retry_after_ms ?? obj.retryAfterMs;
		if (typeof raMs === "number" && Number.isFinite(raMs) && raMs > 0) {
			retryAfterMs = raMs;
		} else {
			const raSec = obj.retry_after ?? obj.retry_after_seconds;
			if (typeof raSec === "number" && Number.isFinite(raSec) && raSec >= 0) {
				retryAfterMs = Math.round(raSec * 1000);
			}
		}
		const l = obj.limit ?? obj.max_active ?? obj.max_concurrent;
		if (typeof l === "number" && Number.isFinite(l) && l > 0) {
			limit = Math.floor(l);
		}
	};

	const root = asRecord(error);
	if (root) {
		const body = asRecord(root.body);
		// Inner refusal envelopes first, outer transport wrapper's status last so
		// `{status: 402, body: {error: {code, retry_after}}}` keeps 402 + inner code.
		readObj(body ? asRecord(body.error) : null);
		readObj(body ? asRecord(body.detail) : null);
		readObj(body);
		readObj(asRecord(root.detail));
		readObj(asRecord(root.error));
		readObj(root);
	}

	const genericCodes = new Set([
		"",
		"conflict",
		"cloud_request_failed",
		"unknown",
		"not_found",
	]);
	const hint: string | null = refusalKeyHint;
	const effectiveCode =
		(code === null || genericCodes.has(code)) && hint !== null
			? (REFUSAL_KEY_TO_CODE[hint] ?? code)
			: code;
	return {
		status: status || 0,
		code: effectiveCode,
		retryAfterMs,
		limit,
		silent,
	};
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function asStr(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function asNum(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function isCloudComputeMode(value: unknown): value is CloudComputeMode {
	return value === "cheap" || value === "fast";
}

export function cloudComputeModeOf(value: unknown): CloudComputeMode {
	return value === "fast" ? "fast" : "cheap";
}

/**
 * Whether `value` is a canonical Radient Cloud session id (`cloud:<upstream>`).
 *
 * The same shape every cloud boundary validates (main's stream relay, the vite
 * dev proxy): the prefix marks the id for P4's `cloud:` dispatch and the
 * upstream id alphabet keeps the path segment safe. Route identity in
 * `chat-page` accepts this shape beside the local 12-hex session id so a
 * deep link to a cloud conversation opens the session instead of painting the
 * legacy-link notice.
 */
export function isCloudCanonicalSessionId(value: string): boolean {
	return /^cloud:[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function cloudCanonicalSessionId(upstreamId: string): string {
	return upstreamId.startsWith(CLOUD_SESSION_PREFIX)
		? upstreamId
		: `${CLOUD_SESSION_PREFIX}${upstreamId}`;
}

/** Bare upstream server session id from a canonical `cloud:<id>`, row object, or bare id. */
export function cloudUpstreamSessionId(
	rowOrId:
		| { session_id?: unknown; cloud_session_id?: unknown; id?: unknown }
		| string
		| null
		| undefined,
): string | null {
	if (typeof rowOrId === "string") {
		const t = rowOrId.trim();
		if (!t) return null;
		if (t.startsWith(CLOUD_SESSION_PREFIX)) {
			const rest = t.slice(CLOUD_SESSION_PREFIX.length);
			return rest || null;
		}
		return t;
	}
	const r = asRecord(rowOrId);
	if (!r) return null;
	if (typeof r.cloud_session_id === "string" && r.cloud_session_id.trim()) {
		return cloudUpstreamSessionId(r.cloud_session_id.trim());
	}
	if (typeof r.session_id === "string" && r.session_id.trim()) {
		return cloudUpstreamSessionId(r.session_id);
	}
	if (typeof r.id === "string" && r.id.trim()) {
		return cloudUpstreamSessionId(r.id);
	}
	return null;
}

export function isCloudSessionRow(
	row: unknown,
	sessionId?: string | null,
): boolean {
	const r = asRecord(row);
	if (r && (r.locality === "cloud" || r.host_kind === CLOUD_HOST_KIND)) {
		return true;
	}
	const sid =
		sessionId ??
		(r && typeof r.session_id === "string"
			? r.session_id
			: r && typeof r.id === "string"
				? r.id
				: null);
	return typeof sid === "string" && sid.startsWith(CLOUD_SESSION_PREFIX);
}

/**
 * Unwraps daemon/BFF envelopes: house `{result: ...}` (`_crud_json` on canonical
 * facades), `{body: ...}` transport wrappers, or direct JSON payloads (`_ok`).
 */
export function unwrapCloudBody(body: unknown): unknown {
	let cur = body;
	for (let depth = 0; depth < 3; depth++) {
		const r = asRecord(cur);
		if (!r) return cur;
		if ("result" in r && r.result !== undefined && r.result !== null) {
			cur = r.result;
			continue;
		}
		if (
			"body" in r &&
			r.body !== undefined &&
			r.body !== null &&
			!("session_id" in r) &&
			!("enabled" in r) &&
			!("error" in r)
		) {
			cur = r.body;
			continue;
		}
		// P4 detail responses may nest `{session: {...}}`.
		return r;
	}
	return cur;
}

// Core treats unzoned ISO times as UTC; Date.parse otherwise uses this
// device's zone and can move the same conversation across local midnight.
const UNZONED_CLOUD_TIME =
	/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/i;

/** Parse ISO-8601 string, epoch seconds, or epoch ms into epoch seconds. */
export function cloudTimestampSeconds(value: unknown): number | null {
	if (typeof value !== "number" && typeof value !== "string") return null;
	// Date.parse("0") is January 2000, not the wire's unknown sentinel.
	let seconds = Number(value);
	if (typeof value === "string" && !Number.isFinite(seconds)) {
		const text = value.trim();
		seconds =
			Date.parse(UNZONED_CLOUD_TIME.test(text) ? `${text}Z` : text) / 1000;
	} else if (seconds >= 1e11) {
		seconds /= 1000;
	}
	// Match Core's datetime range: reject zero, Go's sentinel and year 10000+.
	return seconds >= 1 && seconds < 253_402_300_800 ? Math.floor(seconds) : null;
}

/** Polls, pins and settlement can change metadata without any chat activity.
 * Use the same two clocks for the dedicated Cloud list, detail and mixed rows. */
export function cloudSessionTimes(
	session: Record<string, unknown>,
	row?: Record<string, unknown> | null,
) {
	const created =
		cloudTimestampSeconds(session.created_at) ??
		cloudTimestampSeconds(row?.created_at);
	const updated =
		cloudTimestampSeconds(session.updated_at) ??
		cloudTimestampSeconds(row?.updated_at);
	const mtime =
		cloudTimestampSeconds(row?.mtime) ?? cloudTimestampSeconds(session.mtime);
	// Core projects mtime from these same clocks. An explicit missing activity
	// means birth or maintenance (even poll time on older daemons), never an
	// independent event. Only legacy rows can supply a standalone mtime.
	const projected =
		"last_activity_at" in session ||
		(row && "last_activity_at" in row) ||
		mtime === created ||
		mtime === updated;
	const activity =
		cloudTimestampSeconds(session.last_activity_at) ??
		cloudTimestampSeconds(row?.last_activity_at) ??
		(projected ? null : mtime);
	return {
		createdAt: created ?? 0,
		updatedAt: activity ?? created ?? updated ?? 0,
		activityFallback: activity === null,
	};
}

function normalizeCloudModeCapacity(
	raw: unknown,
	fallbackId: CloudComputeMode,
): CloudModeCapacity | null {
	const r = asRecord(raw);
	if (!r) return null;
	const id: CloudComputeMode = isCloudComputeMode(r.id) ? r.id : fallbackId;
	const poolRaw = asStr(r.pool);
	return {
		id,
		pool: poolRaw ?? (id === "cheap" ? "spot" : "on_demand"),
		ready: typeof r.ready === "boolean" ? r.ready : null,
		priceUsdPerHour: asStr(r.price_usd_per_hour ?? r.priceUsdPerHour),
		displayPrice: asStr(r.display_price ?? r.displayPrice),
		expectedStartSeconds: asNum(r.expected_start_seconds),
		idleTimeoutSeconds: asNum(r.idle_timeout_seconds),
	};
}

/** Normalise `GET /cloud/capacity` BFF body into typed capacity (exact rate strings kept). */
export function normalizeCloudCapacity(raw: unknown): CloudCapacity {
	const body = asRecord(unwrapCloudBody(raw)) ?? {};
	const modesRaw = Array.isArray(body.compute_modes) ? body.compute_modes : [];
	let cheap: CloudModeCapacity | null = null;
	let fast: CloudModeCapacity | null = null;
	for (const entry of modesRaw) {
		// Never attribute an unrecognized tier's rate to the cheaper pool.
		if (!isCloudComputeMode(asRecord(entry)?.id)) continue;
		const m = normalizeCloudModeCapacity(entry, "cheap");
		if (!m) continue;
		if (m.id === "fast") fast = m;
		else cheap = m;
	}
	const prices = asRecord(body.prices);
	const priceStr = (key: string): string | null => {
		if (!prices) return null;
		const v = prices[key];
		return typeof v === "string" ? v : null;
	};
	const dispStr = (key: string): string | null => {
		if (!prices) return null;
		const v = prices[`${key}_display`] ?? prices[`display_${key}`];
		return typeof v === "string" ? v : null;
	};
	if (!cheap)
		cheap = normalizeCloudModeCapacity(
			{
				id: "cheap",
				price_usd_per_hour: priceStr("cheap"),
				display_price: dispStr("cheap"),
			},
			"cheap",
		);
	if (!fast)
		fast = normalizeCloudModeCapacity(
			{
				id: "fast",
				price_usd_per_hour: priceStr("fast"),
				display_price: dispStr("fast"),
			},
			"fast",
		);
	const reasonCode = asStr(body.reason_code) ?? asStr(body.reasonCode);
	const enabled = body.enabled !== false;
	const offered = body.offered !== false && enabled;
	const eligible =
		body.eligible !== false &&
		reasonCode !== "preview_not_enabled" &&
		reasonCode !== "not_offered";
	const fh = asRecord(body.free_hours);
	const freeHours = fh
		? {
				enabled: fh.enabled === true,
				includedSeconds: asNum(fh.included_seconds),
				remainingSeconds: asNum(fh.remaining_seconds),
				monthUtc: asStr(fh.month_utc),
			}
		: null;
	return {
		enabled,
		offered,
		eligible,
		// `funded` gates ONLY runnable/admission presentation — NEVER composer typing.
		funded: body.funded === true,
		reasonCode,
		expectedStartSeconds:
			asNum(body.expected_start_seconds) ??
			cheap?.expectedStartSeconds ??
			fast?.expectedStartSeconds ??
			null,
		modes: { cheap, fast },
		freeHours,
	};
}

function normalizeCloudCost(raw: unknown): CloudSessionCost | null {
	const r = asRecord(raw);
	if (!r) return null;
	// Deliberately read ONLY settled/quoted fields; `held` never crosses this seam.
	const strOrNum = (v: unknown): string | null =>
		typeof v === "string" && v.trim()
			? v
			: typeof v === "number" && Number.isFinite(v)
				? String(v)
				: null;
	return {
		basis: asStr(r.basis),
		amountUsd: strOrNum(r.amount_usd ?? r.amountUsd),
		allowanceDiscountUsd: strOrNum(r.allowance_discount_usd),
		uncollectedUsd: strOrNum(r.uncollected_usd),
		pool: asStr(r.pool),
	};
}

export function normalizeCloudSession(
	raw: unknown,
): CloudSessionSummary | null {
	const outer = asRecord(unwrapCloudBody(raw));
	if (!outer) return null;
	// P4 list rows pair a canonical desktop row with its raw summary under `cloud`.
	const nested = asRecord(outer.cloud);
	const r: Record<string, unknown> = nested ? { ...outer, ...nested } : outer;
	const rawId =
		asStr(r.session_id) ??
		asStr(r.cloud_session_id) ??
		(asStr(r.id)?.startsWith(CLOUD_SESSION_PREFIX)
			? (asStr(r.id)?.slice(CLOUD_SESSION_PREFIX.length) ?? null)
			: asStr(r.id));
	if (!rawId || !/^[A-Za-z0-9_-]+$/.test(rawId)) return null;
	const row = asRecord(r.canonical_row);
	const times = cloudSessionTimes(
		r,
		cloudUpstreamSessionId(row) === rawId ? row : null,
	);
	const restoreRaw = asStr(r.restore_state);
	const repoObj = asRecord(r.repo);
	const repoUrl = asStr(r.repo_url) ?? (repoObj ? asStr(repoObj.url) : null);
	let repoLabel = asStr(r.repo_label) ?? asStr(r.repo);
	if (!repoLabel && repoUrl) {
		const cleaned = repoUrl.replace(/\.git$/i, "").replace(/\/+$/, "");
		const tail = cleaned.split("/").filter(Boolean).slice(-2).join("/");
		repoLabel = tail || null;
	}
	const cost = normalizeCloudCost(r.cost);
	return {
		sessionId: rawId,
		canonicalId: cloudCanonicalSessionId(rawId),
		title: asStr(r.title) ?? asStr(r.name) ?? "",
		status: asStr(r.status) ?? asStr(r.cloud_status) ?? "provisioning",
		computeMode: cloudComputeModeOf(r.compute_mode),
		observedPool: asStr(r.observed_pool) ?? asStr(r.pool),
		restoreState: restoreRaw,
		reasonCode: asStr(r.reason_code),
		repoLabel:
			typeof repoLabel === "string" && repoLabel.trim()
				? repoLabel.trim()
				: null,
		pinned: r.pinned === true,
		...times,
		// Cross-lane v1 §2 carries `turn_running` and mirrors it into `busy`; read both
		// so active-turn truth survives even when only one field is present.
		busy:
			r.busy === true || r.turn_running === true
				? true
				: typeof r.busy === "boolean"
					? r.busy
					: typeof r.turn_running === "boolean"
						? r.turn_running
						: typeof r.active_turn === "boolean"
							? r.active_turn
							: null,
		model: asStr(r.model),
		expectedStartSeconds:
			asNum(r.expected_start_seconds) ??
			(asRecord(r.eta) ? asNum(asRecord(r.eta)?.seconds) : null),
		verifiedSnapshotAt:
			asStr(r.verified_snapshot_at) ??
			asStr(r.last_snapshot_at) ??
			(asRecord(r.snapshot) ? asStr(asRecord(r.snapshot)?.created_at) : null),
		cost,
	};
}

export function normalizeCloudSessionList(raw: unknown): {
	sessions: CloudSessionSummary[];
	nextCursor: string | null;
	partial: boolean;
} {
	const body = asRecord(unwrapCloudBody(raw));
	const arr = Array.isArray(body?.summaries)
		? (body?.summaries as unknown[])
		: Array.isArray(body?.sessions)
			? (body?.sessions as unknown[])
			: Array.isArray(body?.items)
				? (body?.items as unknown[])
				: Array.isArray(raw)
					? (raw as unknown[])
					: null;
	// P4 returns two lists. A sparse raw summary can still have a real clock
	// in its desktop projection. Join by id, never by array position.
	const rows = new Map<string, Record<string, unknown>>();
	if (Array.isArray(body?.summaries) && Array.isArray(body.sessions)) {
		for (const item of body.sessions) {
			const row = asRecord(item);
			const id = cloudUpstreamSessionId(row);
			if (row && id && isCloudSessionRow(row)) rows.set(id, row);
		}
	}
	const sessions: CloudSessionSummary[] = [];
	for (const entry of arr ?? []) {
		const raw = asRecord(entry);
		const row = rows.get(cloudUpstreamSessionId(raw) ?? "");
		const s = normalizeCloudSession(
			row ? { ...raw, canonical_row: row } : entry,
		);
		if (s) sessions.push(s);
	}
	const cursor = body?.next_cursor ?? body?.nextCursor;
	const nextCursor = asStr(cursor);
	return {
		sessions,
		nextCursor: nextCursor && nextCursor.length <= 512 ? nextCursor : null,
		// Losing a malformed row or cursor is not proof of a deletion.
		partial:
			!arr ||
			sessions.length !== arr.length ||
			(cursor != null &&
				cursor !== "" &&
				(!nextCursor || nextCursor.length > 512)) ||
			body?.truncated === true ||
			body?.degraded === true ||
			body?.partial === true,
	};
}

export function normalizeCloudFiles(raw: unknown): CloudFileEntry[] {
	const body = asRecord(unwrapCloudBody(raw));
	const arr = Array.isArray(raw)
		? (raw as unknown[])
		: Array.isArray(body?.files)
			? (body?.files as unknown[])
			: Array.isArray(body?.entries)
				? (body?.entries as unknown[])
				: [];
	const out: CloudFileEntry[] = [];
	for (const entry of arr) {
		if (typeof entry === "string") {
			if (entry.trim())
				out.push({ path: entry, size: null, sha256: null, modifiedAt: null });
			continue;
		}
		const r = asRecord(entry);
		if (!r) continue;
		const p = asStr(r.path) ?? asStr(r.name) ?? asStr(r.key);
		if (!p) continue;
		out.push({
			path: p,
			size: asNum(r.size) ?? asNum(r.size_bytes),
			sha256: asStr(r.sha256),
			modifiedAt: asStr(r.modified_at) ?? asStr(r.mtime),
		});
	}
	return out;
}

export function normalizeCloudDownloadUrl(raw: unknown): string | null {
	if (typeof raw === "string") {
		const t = raw.trim();
		return t.startsWith("https://") || t.startsWith("http://") ? t : null;
	}
	const b = asRecord(unwrapCloudBody(raw));
	if (!b) return null;
	const candidate =
		asStr(b.download_url) ?? asStr(b.url) ?? asStr(b.presigned_url);
	if (!candidate) return null;
	try {
		const u = new URL(candidate);
		if (u.protocol !== "https:" && u.protocol !== "http:") return null;
		return u.toString();
	} catch {
		return null;
	}
}

/**
 * Exact decimal-string -> integer cents (round half-up on the third decimal).
 * Returns null for non-decimal strings; never uses binary floating point rounding.
 */
export function decimalStringToCents(value: string): bigint | null {
	const trimmed = value.trim();
	const m = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
	if (!m) return null;
	const sign = m[1] === "-" ? -1n : 1n;
	const whole = BigInt(m[2]);
	const frac = m[3] ?? "";
	const centsDigits = `${frac}00`.slice(0, 2);
	let cents = whole * 100n + BigInt(centsDigits);
	if (frac.length >= 3 && frac.charCodeAt(2) - 48 >= 5) cents += 1n;
	return sign * cents;
}

/** Formats a decimal USD/hour string at 2dp via integer cents (never `$0.00` for 0.0398). */
export function formatCloudHourlyRate(
	priceUsdPerHour: string | null | undefined,
	locale = "en",
): string | null {
	if (typeof priceUsdPerHour !== "string") return null;
	const cents = decimalStringToCents(priceUsdPerHour);
	if (cents === null) return null;
	const amount = Number(cents) / 100;
	try {
		return new Intl.NumberFormat(locale, {
			style: "currency",
			currency: "USD",
			minimumFractionDigits: 2,
			maximumFractionDigits: 2,
		}).format(amount);
	} catch {
		return new Intl.NumberFormat("en", {
			style: "currency",
			currency: "USD",
			minimumFractionDigits: 2,
			maximumFractionDigits: 2,
		}).format(amount);
	}
}

/** Exact unrounded rate string (`$0.03981717`, `$0.13029`) for cost detail lines. */
export function formatCloudExactRate(
	priceUsdPerHour: string | null | undefined,
): string | null {
	if (typeof priceUsdPerHour !== "string") return null;
	const t = priceUsdPerHour.trim();
	if (!/^\d+(?:\.\d+)?$/.test(t)) return null;
	return `$${t}`;
}

// Never synthesize a price from the desktop build: the vendor can reprice or
// withdraw either tier independently. A missing tier is not a quote for zero.
const cloudDisplayPrice = /^\$\d+(?:\.\d+)?$/;
const cloudDecimalPrice = /^\d+(?:\.\d+)?$/;
export function cloudModeDisplayRate(
	mode: CloudComputeMode,
	capacity: CloudCapacity | null | undefined,
	locale = "en",
): string | null {
	const quote = capacity?.modes[mode];
	if (!quote || quote.id !== mode) return null;
	if (quote.displayPrice && cloudDisplayPrice.test(quote.displayPrice))
		return quote.displayPrice;
	if (!quote.priceUsdPerHour || !cloudDecimalPrice.test(quote.priceUsdPerHour))
		return null;
	return formatCloudHourlyRate(quote.priceUsdPerHour, locale);
}
