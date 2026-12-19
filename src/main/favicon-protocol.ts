/**
 * The `lo-favicon:` protocol: serves main-sanitized website favicons to the
 * desktop renderer's `<img>` elements without relaxing CSP or sending raw base64
 * image bytes over every `chromeState()` IPC snapshot.
 *
 * SECURITY PROPERTIES:
 * - Registered on `defaultSession` ONLY (module-level `protocol.handle`), never
 *   on the embedded browser's `persist:local-operator-browser` partition.
 * - Accepts strictly `GET lo-favicon://<32 lowercase hex>/` (`parseFaviconUrl`).
 * - Serves ONLY bytes already validated and sanitized in `TabFaviconStore`
 *   (`image/png` re-encoded <=32x32, bounded validated static `image/webp` or
 *   `image/gif`, or sanitized static `image/svg+xml`).
 * - Every 200 response carries `X-Content-Type-Options: nosniff`,
 *   `Content-Security-Policy: default-src 'none'; sandbox`, and
 *   `Cache-Control: no-store`.
 * - `privileges: { standard: true, secure: false, corsEnabled: false, bypassCSP: false }`
 *   keeps `index.html`'s `img-src` CSP live and avoids granting secure-context
 *   or CORS capabilities.
 */

import { protocol } from "electron";
import { FAVICON_SCHEME, parseFaviconUrl } from "../shared/favicon-url";

/**
 * Scheme entry passed to the single pre-ready `protocol.registerSchemesAsPrivileged`
 * call in `src/main/index.ts` alongside `SUPPLEMENT_SCHEME_ENTRY`.
 */
export const FAVICON_SCHEME_ENTRY = {
	scheme: FAVICON_SCHEME,
	privileges: {
		standard: true,
		secure: false,
		corsEnabled: false,
		bypassCSP: false,
	},
} as const;

/** Strict sandbox CSP attached to every served favicon response (especially SVGs). */
export const FAVICON_SVG_CSP = "default-src 'none'; sandbox";

export interface FaviconProtocolEntry {
	contentType: "image/png" | "image/svg+xml" | "image/webp" | "image/gif";
	bytes: Uint8Array;
}

export interface FaviconProtocolStore {
	resolveFavicon(key: string): FaviconProtocolEntry | null;
}

/**
 * Pure request handler for `lo-favicon://` requests. Exported separately from
 * `installFaviconProtocol` so unit tests can assert every status code and
 * security header without booting Electron.
 */
export function handleFaviconProtocolRequest(
	request: { method?: string; url: string },
	getStore: () => FaviconProtocolStore | null,
): Response {
	if ((request.method ?? "GET") !== "GET") {
		return new Response("", { status: 405 });
	}
	const key = parseFaviconUrl(request.url);
	if (key === null) {
		return new Response("", { status: 400 });
	}
	const entry = getStore()?.resolveFavicon(key) ?? null;
	if (entry === null) {
		return new Response("", { status: 404 });
	}
	return new Response(new Uint8Array(entry.bytes), {
		status: 200,
		headers: {
			"content-type": entry.contentType,
			"x-content-type-options": "nosniff",
			"content-security-policy": FAVICON_SVG_CSP,
			"cache-control": "no-store",
		},
	});
}

/**
 * Install the `lo-favicon:` handler on Electron's `defaultSession`.
 *
 * MUST be called after `app.whenReady()` and before creating the first window
 * so restored tabs can resolve cached icons on Frame 1.
 */
export function installFaviconProtocol(
	getStore: () => FaviconProtocolStore | null,
): void {
	protocol.handle(FAVICON_SCHEME, (request) =>
		handleFaviconProtocolRequest(request, getStore),
	);
}
