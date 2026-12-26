/**
 * Authenticated `serve` client helpers for location consent, Maps stub refresh,
 * Static Maps refresh and pure-web browser geolocation uplink.
 *
 * SECURITY BOUNDARY: every call crosses the typed `desktopRequest` / `desktopMedia`
 * transport. In Electron main (and the `/__desktop` dev proxy) holds the bearer
 * and resolves the Radient token server-side — none of those credentials ever
 * reach this module. Never log request/response bodies here (location bodies
 * contain coordinates; consent refusals can carry server details).
 */

import type { DesktopResponse } from "../../../../../shared/desktop-contract";
import { desktopMedia, desktopRequest, desktopResult } from "./desktop-api";

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * `serve` routes in `/v1/desktop/*` return either a bare JSON object or a
 * `{ result: ... }` envelope (`desktopResult` assumes the latter). Accept both.
 */
export function unwrapServeBody<T = unknown>(response: DesktopResponse): T {
	const body = response.body;
	if (isRecord(body) && "result" in body && body.result !== undefined) {
		return body.result as T;
	}
	return body as T;
}

export function serveErrorDetail(response: DesktopResponse): string | null {
	const body = response.body;
	if (isRecord(body)) {
		const detail = body.detail ?? body.message ?? body.error;
		if (typeof detail === "string" && detail.trim()) return detail;
		if (isRecord(detail)) {
			if (typeof detail.text === "string" && detail.text.trim())
				return detail.text;
			if (typeof detail.message === "string" && detail.message.trim())
				return detail.message;
		}
	}
	return null;
}

/** True only for FastAPI's bare route-miss body (never a domain refusal body). */
export function isRouteNotFound(response: DesktopResponse): boolean {
	return (
		response.status === 404 &&
		isRecord(response.body) &&
		response.body.detail === "Not Found"
	);
}

export async function getLocationConsent(): Promise<unknown> {
	const response = await desktopRequest({ op: "location.consent.get" });
	if (response.status < 200 || response.status >= 300) {
		throw new Error(serveErrorDetail(response) ?? String(response.status));
	}
	return unwrapServeBody(response);
}

export async function postLocationConsentUpdate(params: {
	scope: "device_gps" | "network_approx";
	enabled: boolean;
	device_id?: string;
}): Promise<unknown> {
	const response = await desktopRequest({
		op: "location.consent.update",
		...params,
	});
	if (response.status < 200 || response.status >= 300) {
		throw new Error(serveErrorDetail(response) ?? String(response.status));
	}
	return unwrapServeBody(response);
}

export async function postLocationConsentRevoke(params: {
	device_id?: string;
	block_all: boolean;
}): Promise<unknown> {
	const response = await desktopRequest({
		op: "location.consent.revoke",
		...params,
	});
	if (response.status < 200 || response.status >= 300) {
		throw new Error(serveErrorDetail(response) ?? String(response.status));
	}
	return unwrapServeBody(response);
}

/** User-origin `PATCH /v1/settings/privacy.location_access` (`ask`/`allow`/`deny`). */
export async function setLocationAccessSetting(
	value: "ask" | "allow" | "deny",
): Promise<unknown> {
	return desktopResult({
		op: "settings.edit",
		key: "privacy.location_access",
		value,
	});
}

/** User-origin `PATCH /v1/settings/privacy.location_precision`. */
export async function setLocationPrecisionSetting(
	value: "coarse" | "balanced" | "precise",
): Promise<unknown> {
	return desktopResult({
		op: "settings.edit",
		key: "privacy.location_precision",
		value,
	});
}

export type BrowserLocationFixBody = {
	request_id: string;
	nonce: string;
	lat: number;
	lng: number;
	accuracy_m: number;
	recorded_at_ms: number;
	source: "browser_geolocation";
};

export type BrowserLocationCancelBody = {
	request_id: string;
	cancel_reason: "declined" | "os_denied" | "cancelled";
};

/**
 * Posts a browser geolocation fix (or cancellation) to `serve` for this session.
 * Never rejects on non-2xx: returns the HTTP status so the listener can treat
 * stale/closed prompts (404/409/410) as already settled and suppress retries.
 */
/**
 * Cancel an active prompt (`POST /v1/desktop/location-cancel`, Phase A pinned
 * body `{session_id, request_id}`). Cancellation never writes a sticky denial.
 */
export async function postLocationCancel(
	sessionId: string,
	requestId: string,
): Promise<DesktopResponse> {
	return desktopRequest({
		op: "location.cancel",
		session_id: sessionId,
		request_id: requestId,
	});
}

export async function postSessionLocation(
	sessionId: string,
	body: BrowserLocationFixBody | BrowserLocationCancelBody,
): Promise<DesktopResponse> {
	if ("cancel_reason" in body) {
		// Declines / OS denials resolve through `location_cancel` on `serve`.
		// `os_denied` intent is preserved by the caller's once-only claim; the
		// wire cancel body is the closed `{session_id, request_id}` model.
		return postLocationCancel(sessionId, body.request_id);
	}
	const response = await desktopRequest({
		op: "location.sessionFix",
		sessionId,
		...body,
	});
	// Compatibility fallback for a backend that exposed P6's flat route instead
	// of the nested `/sessions/{id}/location` route. NEVER retry a domain 404
	// (unknown/closed request); only retry FastAPI's exact bare `"Not Found"`.
	if (isRouteNotFound(response) && "nonce" in body && "lat" in body) {
		return desktopRequest({
			op: "location.provide",
			session_id: sessionId,
			request_id: body.request_id,
			nonce: body.nonce,
			lat: body.lat,
			lng: body.lng,
			accuracy_m: body.accuracy_m,
			recorded_at_ms: body.recorded_at_ms,
			source: "browser_geolocation",
		});
	}
	return response;
}

/** Stub-card Refresh one place's live details (`POST /v1/desktop/maps/details`). */
export async function postMapsDetails(
	placeId: string,
	detail: "pro" | "rich" | "address" = "pro",
): Promise<unknown> {
	const response = await desktopRequest({
		op: "maps.details",
		place_id: placeId,
		detail,
	});
	if (response.status < 200 || response.status >= 300) {
		throw new Error(serveErrorDetail(response) ?? String(response.status));
	}
	return unwrapServeBody(response);
}

/**
 * Explicit-click Static Maps fetch (`POST /v1/desktop/maps/staticmap`) returning
 * a local `blob:` object URL. Caller owns revocation on replace/unmount.
 */
export async function fetchStaticMapObjectUrl(
	body: Record<string, unknown>,
): Promise<string> {
	const result = await desktopMedia(
		{ op: "maps.staticmap", request: body },
		null,
	);
	if (
		result.status >= 200 &&
		result.status < 300 &&
		result.kind === "bytes" &&
		result.data.byteLength > 0
	) {
		const blob = new Blob([result.data as BlobPart], {
			type: result.mimeType || "image/png",
		});
		return URL.createObjectURL(blob);
	}
	throw new Error("Static map request failed");
}
