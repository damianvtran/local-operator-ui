/**
 * Shared contract for batch website favicon resolution for `web_search` and
 * `web_fetch` activity headers.
 *
 * Pure and Electron-free so main, preload, renderer, and Node tests share the
 * exact same channel name, input validation, and bridge types.
 */

export const SITE_FAVICONS_RESOLVE_CHANNEL = "site-favicons:resolve";

/** Max raw URLs accepted per batch request (bounds untrusted IPC payload work). */
export const SITE_FAVICONS_MAX_URLS = 12;
/** Max unique canonical origins resolved over the network per batch call. */
export const SITE_FAVICONS_MAX_ORIGINS = 12;

export interface SiteFaviconsResolveRequest {
	urls: string[];
}

export interface SiteFaviconsResolveResult {
	/** Map of canonical http(s) origin (`https://example.com`) -> safe icon URL. */
	icons: Record<string, string>;
}

export interface SiteFaviconsBridge {
	resolve(request: {
		urls: string[];
	}): Promise<SiteFaviconsResolveResult>;
}

/** Canonical `http(s)` origin or null (rejects `file:`, `data:`, `spill:`, bad input). */
export function originOfHttpUrl(raw: unknown): string | null {
	if (typeof raw !== "string" || raw.length === 0) return null;
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return null;
		}
		return parsed.origin === "null" ? null : parsed.origin;
	} catch {
		return null;
	}
}

/**
 * Validate and bound an untrusted IPC request. Returns null when the envelope
 * itself is malformed (non-object or non-array `urls`); otherwise trims URLs,
 * drops empties/non-strings, and caps the list to `SITE_FAVICONS_MAX_URLS`.
 */
export function parseSiteFaviconsResolveRequest(
	input: unknown,
): SiteFaviconsResolveRequest | null {
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		return null;
	}
	const urls = (input as { urls?: unknown }).urls;
	if (!Array.isArray(urls)) return null;
	const cleaned: string[] = [];
	for (const entry of urls) {
		if (typeof entry !== "string") continue;
		const trimmed = entry.trim();
		if (trimmed.length === 0) continue;
		cleaned.push(trimmed);
		if (cleaned.length >= SITE_FAVICONS_MAX_URLS) break;
	}
	return { urls: cleaned };
}
