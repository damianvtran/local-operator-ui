/**
 * Renderer favicon cache + microtask-batched IPC bridge for non-tab origins.
 *
 * - Positive cache is session-lived (bounded LRU, 256 entries) so re-querying
 *   the same origin shows its icon synchronously on frame 1 with zero flicker.
 * - Negative cache holds `null` for 5 minutes (matching main's negative TTL)
 *   so a missing `/favicon.ico` is never re-queried on every render.
 * - Concurrent `requestSiteFavicon` calls coalesce unique uncached origins
 *   requested within one microtask tick into IPC calls capped to
 *   `SITE_FAVICONS_MAX_URLS` per batch (matching main's request cap), with
 *   leftover origins flushed in follow-up batches.
 * - Only `isSafeFaviconSrc` values (`lo-favicon://` or bounded inline PNG data
 *   URLs) are ever cached or returned; remote `https://` URLs are rejected.
 */

import { isSafeFaviconSrc } from "../../../../../../shared/favicon-url";
import {
	SITE_FAVICONS_MAX_URLS,
	type SiteFaviconsResolveResult,
	originOfHttpUrl,
} from "../../../../../../shared/site-favicon";

export type SiteFaviconResolveFn = (request: {
	urls: string[];
}) => Promise<SiteFaviconsResolveResult>;

export const SITE_FAVICON_POSITIVE_CACHE_MAX = 256;
export const SITE_FAVICON_NEGATIVE_TTL_MS = 5 * 60_000;

const positiveCache = new Map<string, string>();
const negativeCache = new Map<string, number>();
const inflight = new Map<
	string,
	{ promise: Promise<string | null>; resolve: (src: string | null) => void }
>();

let testBridgeOverride: SiteFaviconResolveFn | null = null;
let scheduledFlush = false;
let pendingOrigins: string[] = [];

/** Override bridge for Storybook / unit tests; pass null to restore default. */
export function setSiteFaviconBridgeForTests(
	fn: SiteFaviconResolveFn | null,
): void {
	testBridgeOverride = fn;
}

/** Clear in-memory caches (tests only — timers/deferreds are all settled). */
export function resetSiteFaviconCacheForTests(): void {
	positiveCache.clear();
	negativeCache.clear();
	pendingOrigins = [];
	scheduledFlush = false;
	testBridgeOverride = null;
}

function defaultBridge(): SiteFaviconResolveFn | null {
	if (typeof window === "undefined") return null;
	const bridge = window.api?.desktop?.siteFavicons;
	if (!bridge || typeof bridge.resolve !== "function") return null;
	return (request) => bridge.resolve(request);
}

function cachePositive(origin: string, src: string): void {
	negativeCache.delete(origin);
	if (positiveCache.has(origin)) positiveCache.delete(origin);
	positiveCache.set(origin, src);
	while (positiveCache.size > SITE_FAVICON_POSITIVE_CACHE_MAX) {
		const oldest = positiveCache.keys().next().value;
		if (oldest === undefined) break;
		positiveCache.delete(oldest);
	}
}

function cacheNegative(origin: string): void {
	negativeCache.set(origin, Date.now());
}

/** Synchronous positive-cache lookup for frame-1 rendering. */
export function peekSiteFaviconSrc(origin: string): string | null {
	return positiveCache.get(origin) ?? null;
}

function scheduleFlush(): void {
	if (scheduledFlush || pendingOrigins.length === 0) return;
	scheduledFlush = true;
	queueMicrotask(() => {
		void flushBatch();
	});
}

async function flushBatch(): Promise<void> {
	scheduledFlush = false;
	// Main truncates requests to SITE_FAVICONS_MAX_URLS, so send at most that
	// many per IPC call and leave the rest queued rather than dropping (and
	// wrongly negative-caching) origins main never saw.
	const batch = pendingOrigins.splice(0, SITE_FAVICONS_MAX_URLS);
	if (batch.length === 0) return;

	const bridge = testBridgeOverride ?? defaultBridge();
	let icons: Record<string, string> = {};
	let bridgeOk = false;
	if (bridge) {
		try {
			const result = await bridge({ urls: batch });
			if (result && typeof result === "object" && result.icons) {
				icons = result.icons;
				bridgeOk = true;
			}
		} catch {
			// Transport hiccup: resolve null without caching negative so the next
			// query can retry rather than suppressing the icon for 5 minutes.
		}
	}

	for (const origin of batch) {
		const raw = icons[origin];
		const src = typeof raw === "string" && isSafeFaviconSrc(raw) ? raw : null;
		if (src !== null) cachePositive(origin, src);
		else if (bridgeOk) cacheNegative(origin);
		const entry = inflight.get(origin);
		if (entry) {
			inflight.delete(origin);
			entry.resolve(src);
		}
	}

	// Drain any origins beyond this batch's cap. Each pass removes at least
	// `batch.length` entries and awaits the bridge, so it cannot spin on failure.
	scheduleFlush();
}

/** Resolve one origin's icon, coalescing concurrent requests into batches. */
export function requestSiteFavicon(rawOrigin: string): Promise<string | null> {
	const origin = originOfHttpUrl(rawOrigin);
	if (origin === null) return Promise.resolve(null);

	const cached = positiveCache.get(origin);
	if (cached !== undefined) {
		// Refresh LRU position.
		cachePositive(origin, cached);
		return Promise.resolve(cached);
	}
	const negAt = negativeCache.get(origin);
	if (
		negAt !== undefined &&
		Date.now() - negAt < SITE_FAVICON_NEGATIVE_TTL_MS
	) {
		return Promise.resolve(null);
	}

	const existing = inflight.get(origin);
	if (existing) return existing.promise;

	let resolveFn!: (src: string | null) => void;
	const promise = new Promise<string | null>((resolve) => {
		resolveFn = resolve;
	});
	inflight.set(origin, { promise, resolve: resolveFn });
	pendingOrigins.push(origin);
	scheduleFlush();
	return promise;
}
