/**
 * Pure-web browser geolocation listener for Layer-1-approved `location_prompt`.
 *
 * SECURITY BOUNDARIES (non-negotiable):
 * 1. NEVER runs inside Electron. Electron preload (`src/preload/index.ts`)
 *    exposes `window.api` and `window.electron`; `window-guards.ts` refuses
 *    `geolocation` permissions inside Electron. When either bridge global is
 *    present this listener returns before touching `navigator.permissions` or
 *    `navigator.geolocation`. Pure-web Chromium/Firefox/Safari only.
 * 2. Acts ONLY on a non-expired `location_prompt` whose `target_surface === "web"`
 *    (`"mobile"` / `"desktop"` belong to the phone / host Mac capture paths) and
 *    only AFTER Layer-1 user consent (broker publishes the prompt after the
 *    `person_only` gate is allowed). Never auto-prompts on its own initiative.
 * 3. At most ONE capture attempt per `(session_id, request_id, nonce)` pair:
 *    claimed synchronously before the first `await` so React StrictMode or
 *    re-renders cannot start duplicate captures. OS-level `"denied"` reports
 *    `cancel_reason: "os_denied"` ONCE — never a `getCurrentPosition` retry loop.
 * 4. Posts fixes/cancels ONLY to `serve`'s authenticated local route (bearer held
 *    by main/dev proxy). Never logs coordinates, nonces or request bodies.
 */

import { useEffect, useRef } from "react";
import {
	type BrowserLocationCancelBody,
	type BrowserLocationFixBody,
	postSessionLocation,
} from "../../shared/api/local-operator/location-api";

export type GeolocationCoordsLike = {
	latitude: number;
	longitude: number;
	accuracy: number;
};

export type GeolocationPositionLike = {
	coords: GeolocationCoordsLike;
	timestamp?: number;
};

export type GeolocationErrorLike = {
	code?: number;
};

export type BrowserLocationTransport = (
	sessionId: string,
	body: BrowserLocationFixBody | BrowserLocationCancelBody,
) => Promise<{ status?: number } | unknown>;

export type BrowserLocationCaptureDeps = {
	isElectron?: boolean;
	queryPermissionState?: (
		name: "geolocation",
	) => Promise<string | null | undefined>;
	getCurrentPosition?: (
		success: (pos: GeolocationPositionLike) => void,
		error: (err: GeolocationErrorLike) => void,
		options: {
			enableHighAccuracy: boolean;
			maximumAge: number;
			timeout: number;
		},
	) => void;
	transport?: BrowserLocationTransport;
	shouldContinue?: () => boolean;
	now?: () => number;
};

export type LocationPromptLike = {
	request_id?: unknown;
	nonce?: unknown;
	target_surface?: unknown;
	target_device_id?: unknown;
	expires_at?: unknown;
	expires_at_ms?: unknown;
	expires_in_s?: unknown;
	precision?: unknown;
	created_at_ms?: unknown;
};

export function isPlainObject(
	value: unknown,
): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Exact Electron preload bridge globals (`src/preload/index.ts` exposes both
 * `electron` and `api` via `contextBridge.exposeInMainWorld`). Guarded explicitly
 * rather than sniffing user agents.
 */
export function hasElectronPreloadBridge(win: unknown): boolean {
	if (!win || typeof win !== "object") return false;
	const record = win as { api?: unknown; electron?: unknown };
	return Boolean(record.api || record.electron);
}

/** Resolves prompt expiry to epoch ms; returns null when no expiry is stated. */
export function promptExpiryMs(prompt: LocationPromptLike): number | null {
	if (
		typeof prompt.expires_at_ms === "number" &&
		Number.isFinite(prompt.expires_at_ms)
	) {
		return prompt.expires_at_ms;
	}
	const raw = prompt.expires_at;
	if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
		// Epoch seconds (~1.79e9) vs epoch ms (~1.79e12): split at 1e11.
		return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
	}
	if (typeof raw === "string" && raw.trim()) {
		const numeric = Number(raw);
		if (Number.isFinite(numeric) && numeric > 0) {
			return numeric < 1e11 ? Math.round(numeric * 1000) : Math.round(numeric);
		}
		const parsed = Date.parse(raw);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

export function evaluateBrowserLocationPrompt(
	prompt: unknown,
	sessionId: string | null | undefined,
	nowMs: number,
	targetBrowserId?: string,
):
	| { ok: true; requestId: string; nonce: string; precision: string }
	| { ok: false; reason: string } {
	if (!sessionId) return { ok: false, reason: "no_session" };
	if (!isPlainObject(prompt)) return { ok: false, reason: "no_prompt" };
	if (prompt.target_surface !== "web") {
		return { ok: false, reason: "wrong_target_surface" };
	}
	if (
		targetBrowserId &&
		typeof prompt.target_device_id === "string" &&
		prompt.target_device_id.length > 0 &&
		prompt.target_device_id !== "browser" &&
		prompt.target_device_id !== targetBrowserId
	) {
		return { ok: false, reason: "target_mismatch" };
	}
	const requestId =
		typeof prompt.request_id === "string" ? prompt.request_id : "";
	const nonce = typeof prompt.nonce === "string" ? prompt.nonce : "";
	if (!requestId || !nonce)
		return { ok: false, reason: "missing_request_or_nonce" };
	const expiresMs = promptExpiryMs(prompt);
	if (expiresMs === null || expiresMs <= nowMs) {
		return { ok: false, reason: "expired_or_unbounded_prompt" };
	}
	const precision =
		typeof prompt.precision === "string" ? prompt.precision : "balanced";
	return { ok: true, requestId, nonce, precision };
}

export type BrowserCaptureOutcome =
	| { outcome: "skipped_electron" }
	| { outcome: "skipped_ineligible"; reason: string }
	| { outcome: "skipped_duplicate" }
	| { outcome: "os_denied"; reported: boolean }
	| { outcome: "fix_sent"; status: number }
	| { outcome: "fix_failed"; status?: number }
	| { outcome: "capture_error"; reason: string }
	| { outcome: "cancelled_stale" };

function defaultQueryPermission(
	name: "geolocation",
): Promise<string | null | undefined> {
	try {
		if (
			typeof navigator === "undefined" ||
			!navigator.permissions ||
			typeof navigator.permissions.query !== "function"
		) {
			return Promise.resolve(null);
		}
		return navigator.permissions
			.query({ name: name as PermissionName })
			.then((status) => status.state)
			.catch(() => null);
	} catch {
		return Promise.resolve(null);
	}
}

function defaultGetCurrentPosition(
	success: (pos: GeolocationPositionLike) => void,
	error: (err: GeolocationErrorLike) => void,
	options: { enableHighAccuracy: boolean; maximumAge: number; timeout: number },
): void {
	navigator.geolocation.getCurrentPosition(
		(pos) =>
			success({
				coords: {
					latitude: pos.coords.latitude,
					longitude: pos.coords.longitude,
					accuracy: pos.coords.accuracy,
				},
				timestamp: pos.timestamp,
			}),
		(err) => error({ code: err?.code }),
		options,
	);
}

/**
 * Executes the pure-web capture state machine for one `location_prompt`.
 * Pure dependency-injected core so tests drive mocked `navigator.permissions`,
 * `navigator.geolocation` and mocked `serve` transport without a browser.
 */
export async function runBrowserLocationCapture(
	input: {
		sessionId: string | null | undefined;
		prompt: unknown;
		handled: Set<string>;
		browserId?: string;
	},
	deps: BrowserLocationCaptureDeps,
): Promise<BrowserCaptureOutcome> {
	const now = deps.now ?? (() => Date.now());
	if (deps.isElectron) return { outcome: "skipped_electron" };
	const evaluated = evaluateBrowserLocationPrompt(
		input.prompt,
		input.sessionId,
		now(),
		input.browserId,
	);
	if (!evaluated.ok) {
		return { outcome: "skipped_ineligible", reason: evaluated.reason };
	}
	const sessionId = input.sessionId as string;
	const { requestId, nonce } = evaluated;
	const claimKey = `${sessionId}:${requestId}:${nonce}`;
	if (input.handled.has(claimKey)) return { outcome: "skipped_duplicate" };
	// Claim synchronously BEFORE any await (StrictMode double-effect safe).
	input.handled.add(claimKey);

	const transport = deps.transport ?? postSessionLocation;
	const shouldContinue = deps.shouldContinue ?? (() => true);
	let cancelledSent = false;

	const postCancel = async (
		reason: "os_denied" | "cancelled" | "declined",
	): Promise<boolean> => {
		if (cancelledSent) return true; // at most one cancel report per prompt
		cancelledSent = true;
		if (!shouldContinue()) return false;
		try {
			const res = (await transport(sessionId, {
				request_id: requestId,
				cancel_reason: reason,
			})) as { status?: number } | null;
			const status = typeof res?.status === "number" ? res.status : 200;
			return status >= 200 && status < 300;
		} catch {
			return false;
		}
	};

	// 1. Fresh OS/browser permission read; unsupported query falls through to
	//    getCurrentPosition (browser shows native prompt for Layer-1 grant).
	let permState: string | null | undefined = null;
	try {
		permState = await (deps.queryPermissionState ?? defaultQueryPermission)(
			"geolocation",
		);
	} catch {
		permState = null;
	}
	if (!shouldContinue()) return { outcome: "cancelled_stale" };
	if (permState === "denied") {
		const reported = await postCancel("os_denied");
		return { outcome: "os_denied", reported };
	}

	// 2. One-shot getCurrentPosition (granted/prompt/unknown). Never loops.
	const positionPromise = new Promise<
		| { ok: true; pos: GeolocationPositionLike }
		| { ok: false; err: GeolocationErrorLike }
	>((resolve) => {
		const getPos = deps.getCurrentPosition ?? defaultGetCurrentPosition;
		try {
			getPos(
				(pos) => resolve({ ok: true, pos }),
				(err) => resolve({ ok: false, err }),
				{
					enableHighAccuracy: evaluated.precision === "precise",
					maximumAge: 45_000,
					timeout: 12_000,
				},
			);
		} catch {
			resolve({ ok: false, err: { code: 2 } });
		}
	});
	const settled = await positionPromise;
	if (!shouldContinue()) return { outcome: "cancelled_stale" };

	if (!settled.ok) {
		// GeolocationPositionError.PERMISSION_DENIED === 1
		if (settled.err.code === 1) {
			const reported = await postCancel("os_denied");
			return { outcome: "os_denied", reported };
		}
		await postCancel("cancelled");
		return {
			outcome: "capture_error",
			reason: settled.err.code === 3 ? "timeout" : "position_unavailable",
		};
	}

	const { latitude, longitude, accuracy } = settled.pos.coords;
	if (
		!Number.isFinite(latitude) ||
		!Number.isFinite(longitude) ||
		latitude < -90 ||
		latitude > 90 ||
		longitude < -180 ||
		longitude > 180
	) {
		await postCancel("cancelled");
		return { outcome: "capture_error", reason: "invalid_coords" };
	}
	const cleanAccuracy = Number.isFinite(accuracy)
		? Math.min(100_000, Math.max(0, accuracy))
		: 100;
	const createdAtMs =
		isPlainObject(input.prompt) &&
		typeof input.prompt.created_at_ms === "number" &&
		Number.isFinite(input.prompt.created_at_ms)
			? Math.round(input.prompt.created_at_ms)
			: 0;

	const isStaleFixResponse = (res: unknown): boolean => {
		if (!isPlainObject(res) || res.status !== 409) return false;
		const body = isPlainObject(res.body) ? res.body : null;
		const detail = body && isPlainObject(body.detail) ? body.detail : null;
		const code =
			(body && typeof body.error === "string" ? body.error : null) ??
			(body && typeof body.code === "string" ? body.code : null) ??
			(detail && typeof detail.code === "string" ? detail.code : null) ??
			(body && typeof body.detail === "string" ? body.detail : null);
		return code === "stale_fix";
	};

	const postFix = async (coords: {
		lat: number;
		lng: number;
		accuracy_m: number;
	}): Promise<{ ok: boolean; status: number; stale: boolean }> => {
		const fixBody: BrowserLocationFixBody = {
			request_id: requestId,
			nonce,
			lat: coords.lat,
			lng: coords.lng,
			accuracy_m: coords.accuracy_m,
			recorded_at_ms: Math.max(Math.round(now()), createdAtMs),
			source: "browser_geolocation",
		};
		try {
			const res = (await transport(sessionId, fixBody)) as {
				status?: number;
			} | null;
			const status = typeof res?.status === "number" ? res.status : 200;
			return {
				ok: status >= 200 && status < 300,
				status,
				stale: isStaleFixResponse(res),
			};
		} catch {
			return { ok: false, status: 0, stale: false };
		}
	};

	let first = await postFix({
		lat: latitude,
		lng: longitude,
		accuracy_m: cleanAccuracy,
	});
	if (first.stale && shouldContinue()) {
		// Phase A rejects a cached fix older than prompt creation with 409
		// `stale_fix`: take ONE fresh GPS fix with maximumAge: 0 and retry ONCE.
		const retryPosition = await new Promise<
			{ ok: true; pos: GeolocationPositionLike } | { ok: false }
		>((resolve) => {
			const getPos = deps.getCurrentPosition ?? defaultGetCurrentPosition;
			try {
				getPos(
					(pos) => resolve({ ok: true, pos }),
					() => resolve({ ok: false }),
					{
						enableHighAccuracy: evaluated.precision === "precise",
						maximumAge: 0,
						timeout: 12_000,
					},
				);
			} catch {
				resolve({ ok: false });
			}
		});
		if (retryPosition.ok && shouldContinue()) {
			const c = retryPosition.pos.coords;
			first = await postFix({
				lat: c.latitude,
				lng: c.longitude,
				accuracy_m: Math.min(
					100_000,
					Math.max(0, Number.isFinite(c.accuracy) ? c.accuracy : 100),
				),
			});
		}
	}
	if (first.ok) return { outcome: "fix_sent", status: first.status };
	return { outcome: "fix_failed", status: first.status };
}

/**
 * Mount on the chat/session page. Subscribes to `canonical.frontend` which
 * receives session_state / frontend deltas (the same store `pending_gates`
 * rides on). Never mounts capture logic when Electron's preload bridge exists.
 */
export function useBrowserLocationListener(
	sessionId: string | null | undefined,
	prompt: unknown,
): void {
	const handledRef = useRef<Set<string>>(new Set());
	const sessionRef = useRef<string | null | undefined>(sessionId);
	const isElectron =
		typeof window !== "undefined" ? hasElectronPreloadBridge(window) : true;

	const promptRecord = isPlainObject(prompt) ? prompt : null;
	const requestId =
		promptRecord && typeof promptRecord.request_id === "string"
			? promptRecord.request_id
			: "";
	const nonce =
		promptRecord && typeof promptRecord.nonce === "string"
			? promptRecord.nonce
			: "";
	const targetSurface =
		promptRecord && typeof promptRecord.target_surface === "string"
			? promptRecord.target_surface
			: "";
	const expiresKey = promptRecord
		? JSON.stringify(
				promptRecord.expires_at ?? promptRecord.expires_at_ms ?? null,
			)
		: "";
	const precisionKey =
		promptRecord && typeof promptRecord.precision === "string"
			? promptRecord.precision
			: "";

	// Primitive identity fields bound in ONE key: unrelated frontend delta frames
	// never re-run capture, while any new prompt identity/expiry/precision does.
	const depKey = promptRecord
		? `${requestId}\u0000${nonce}\u0000${targetSurface}\u0000${expiresKey}\u0000${precisionKey}`
		: null;
	const latestRef = useRef({ prompt, promptRecord });
	latestRef.current = { prompt, promptRecord };

	useEffect(() => {
		if (
			isElectron ||
			typeof window === "undefined" ||
			depKey === null ||
			!sessionId
		)
			return;
		if (sessionRef.current !== sessionId) {
			handledRef.current.clear();
			sessionRef.current = sessionId;
		}
		const current = latestRef.current;
		let active = true;
		void runBrowserLocationCapture(
			{
				sessionId,
				prompt: current.promptRecord ?? current.prompt,
				handled: handledRef.current,
			},
			{
				isElectron,
				shouldContinue: () => active,
			},
		).catch(() => {
			// Listener must never throw into a render effect.
		});
		return () => {
			active = false;
		};
	}, [isElectron, sessionId, depKey]);
}
