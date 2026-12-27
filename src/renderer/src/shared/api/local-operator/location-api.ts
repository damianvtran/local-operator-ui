/**
 * Authenticated `serve` client helpers for location consent, Maps stub refresh,
 * Static Maps refresh and live location-request cancel.
 *
 * SECURITY BOUNDARY: every call crosses the typed `desktopRequest` / `desktopMedia`
 * transport over Electron's preload bridge. In Electron main holds the desktop
 * bearer and resolves Radient tokens server-side — none of those credentials ever
 * reach this module. Phase 1 location capture surfaces are `local_mac` and
 * `mobile` only: pure web has no `require_desktop` bearer and never auto-captures
 * or uplinks browser geolocation from this module. Never log request/response
 * bodies here (consent refusals can carry server details).
 */

import {
	type DesktopResponse,
	MAPS_STATICMAP_MAX_BODY_BYTES,
	MAPS_STATICMAP_MAX_RESPONSE_BYTES,
	type MapsStaticMapRequest,
	mapsStaticMapRequestSchema,
} from "../../../../../shared/desktop-contract";
import { desktopMedia, desktopRequest, desktopResult } from "./desktop-api";

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * `serve` routes in `/v1/desktop/*` return either a bare JSON object or a
 * `{ result: ... }` envelope (`desktopResult` assumes the latter). Accept both.
 */
function unwrapServeBody<T = unknown>(response: DesktopResponse): T {
	const body = response.body;
	if (isRecord(body) && "result" in body && body.result !== undefined) {
		return body.result as T;
	}
	return body as T;
}

function serveErrorDetail(response: DesktopResponse): string | null {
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

/**
 * True only when Electron's preload bridge exposes `desktop.request` — the same
 * condition `desktop-api.ts` checks before choosing IPC over the Vite-dev-only
 * `/__desktop` HTTP proxy. Used to gate Electron-only location privacy controls
 * so pure-web production never mounts a dead consent panel.
 */
export function hasElectronLocationTransport(): boolean {
	return (
		typeof window !== "undefined" &&
		Boolean((window as { api?: { desktop?: unknown } }).api?.desktop)
	);
}

/** True only when Electron's preload bridge exposes `desktop.media`. */
export function hasElectronMediaTransport(): boolean {
	return (
		typeof window !== "undefined" &&
		Boolean(
			(window as { api?: { desktop?: { media?: unknown } } }).api?.desktop
				?.media,
		)
	);
}

export async function getLocationConsent(): Promise<unknown> {
	const response = await desktopRequest({ op: "location.consent.get" });
	if (response.status < 200 || response.status >= 300) {
		throw new Error(serveErrorDetail(response) ?? String(response.status));
	}
	return unwrapServeBody(response);
}

/** Network-area fallback scope only — `device_gps` grants require Layer-1 `person_only`. */
export async function postLocationConsentUpdate(params: {
	scope: "network_approx";
	enabled: boolean;
}): Promise<unknown> {
	const response = await desktopRequest({
		op: "location.consent.update",
		scope: "network_approx",
		enabled: params.enabled,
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
		...(params.device_id !== undefined ? { device_id: params.device_id } : {}),
		block_all: params.block_all,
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

/**
 * Cancel an active prompt (`POST /v1/desktop/location-cancel`, Phase A pinned
 * body `{session_id, request_id}`). Cancellation is idempotent and never writes
 * a sticky denial.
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

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/**
 * Explicit-click Static Maps fetch (`POST /v1/desktop/maps/staticmap`) returning
 * a local `blob:` object URL. Caller owns revocation on replace/unmount.
 * Validates the closed staticmap body before IPC and forces `image/png` Blob
 * MIME — never trusts a relay-reported MIME string or non-PNG bytes.
 */
export async function fetchStaticMapObjectUrl(
	body: MapsStaticMapRequest,
): Promise<string> {
	const parsed = mapsStaticMapRequestSchema.parse(body);
	const serialized = JSON.stringify(parsed);
	if (
		new TextEncoder().encode(serialized).byteLength >
		MAPS_STATICMAP_MAX_BODY_BYTES
	) {
		throw new Error("Static map request is too large");
	}
	const result = await desktopMedia(
		{ op: "maps.staticmap", request: parsed },
		null,
	);
	if (
		result.status >= 200 &&
		result.status < 300 &&
		result.kind === "bytes" &&
		result.data.byteLength >= PNG_SIGNATURE.length &&
		result.data.byteLength <= MAPS_STATICMAP_MAX_RESPONSE_BYTES
	) {
		const bytes = result.data;
		for (let i = 0; i < PNG_SIGNATURE.length; i++) {
			if (bytes[i] !== PNG_SIGNATURE[i]) {
				throw new Error("Static map response is not a PNG");
			}
		}
		const blob = new Blob([bytes as BlobPart], { type: "image/png" });
		return URL.createObjectURL(blob);
	}
	throw new Error("Static map request failed");
}
