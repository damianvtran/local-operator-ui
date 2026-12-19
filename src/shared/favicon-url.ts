/**
 * Shared `lo-favicon://` URL contract between main and renderer.
 *
 * WHY A CUSTOM SCHEME INSTEAD OF INLINE `data:` STRINGS IN `chromeState()`:
 * - Publishing raw base64 PNG payloads inside every `chromeState()` IPC push
 *   bloats every state diff across all tabs, whereas `lo-favicon://<32-hex>/`
 *   is a fixed 46-byte opaque token pointing at main's sanitized icon store.
 * - Main serves ONLY bytes it has already sniffed, decoded/sanitized, and
 *   cached (PNG or sanitized static SVG) with `X-Content-Type-Options: nosniff`,
 *   `Content-Security-Policy: default-src 'none'; sandbox`, and
 *   `Cache-Control: no-store`.
 * - Renderer `<img>` tags still accept bounded `data:image/png;base64,...` URLs
 *   via `isSafeFaviconSrc` so Storybook fixtures and pure component unit tests
 *   remain self-contained without booting the protocol handler.
 *
 * PURE: zero Electron or DOM dependencies so main, renderer, and Node esbuild
 * tests all share the exact same URL builder and validator.
 */

export const FAVICON_SCHEME = "lo-favicon";

/** 128-bit random opaque key (32 lowercase hex characters). */
export const FAVICON_KEY_RE = /^[0-9a-f]{32}$/;

/** Maximum accepted length for inline PNG data URLs in renderer components. */
export const MAX_INLINE_FAVICON_DATA_URL_CHARS = 12_000;

const INLINE_PNG_DATA_URL_PREFIX = "data:image/png;base64,";

/** Mint the canonical `lo-favicon://<32-hex>/` URL for a store key. */
export function buildFaviconUrl(key: string): string {
	return `${FAVICON_SCHEME}://${key}/`;
}

/**
 * Strictly parse a `lo-favicon://<32 lowercase hex>/` URL.
 *
 * Rejects any query, hash, non-root path, port, userinfo, uppercase/encoded
 * characters, or other scheme via a byte-for-byte round-trip check against
 * `buildFaviconUrl`.
 */
export function parseFaviconUrl(url: string): string | null {
	if (typeof url !== "string") return null;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (parsed.protocol !== `${FAVICON_SCHEME}:`) return null;
	if (parsed.username !== "" || parsed.password !== "") return null;
	if (parsed.port !== "") return null;
	if (parsed.search !== "" || parsed.hash !== "") return null;
	if (parsed.pathname !== "/") return null;
	const key = parsed.hostname;
	if (!FAVICON_KEY_RE.test(key)) return null;
	if (url !== buildFaviconUrl(key)) return null;
	return key;
}

/**
 * Renderer-side allowlist guard for `<img src>` favicon URLs.
 *
 * Admits ONLY main-minted `lo-favicon://<32-hex>/` URLs and bounded inline
 * `data:image/png;base64,...` strings (used by Storybook stories and unit
 * tests). Remote HTTP(S) URLs, `data:image/svg+xml`, `javascript:`, and
 * malformed `lo-favicon://` strings are always rejected.
 */
export function isSafeFaviconSrc(src: unknown): src is string {
	if (typeof src !== "string") return false;
	if (parseFaviconUrl(src) !== null) return true;
	return (
		src.startsWith(INLINE_PNG_DATA_URL_PREFIX) &&
		src.length > INLINE_PNG_DATA_URL_PREFIX.length &&
		src.length <= MAX_INLINE_FAVICON_DATA_URL_CHARS
	);
}
