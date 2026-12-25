/**
 * Batch website favicon resolver for `web_search` / `web_fetch` activity headers.
 *
 * Pure orchestration over `TabFaviconStore` instances — zero Electron imports
 * so esbuild unit tests exercise cache tiers, parallel fan-out, negative cache,
 * and failure omission without booting Electron.
 */

import {
	SITE_FAVICONS_MAX_ORIGINS,
	SITE_FAVICONS_MAX_URLS,
	type SiteFaviconsResolveResult,
	parseSiteFaviconsResolveRequest,
} from "../shared/site-favicon";
import type { TabFaviconStore } from "./browser/tab-favicon";
import { type FaviconOriginFetchDeps, originOf } from "./browser/tab-favicon";

/**
 * Outer backstop for a batch of network misses. `makeFaviconFetch` already
 * enforces its own ~3s per-request timeout, so 6s covers DNS + redirect hops
 * without leaving renderer header holds hanging on a slow origin.
 */
export const SITE_FAVICONS_BATCH_DEADLINE_MS = 6_000;

export interface SiteFaviconResolverDeps extends FaviconOriginFetchDeps {
	/** App-level store backed by `site-favicons.json` (separate from tabs). */
	store: TabFaviconStore;
	/** Live browser host store (richer `<link rel=icon>` icons), when running. */
	browserStore?: () => TabFaviconStore | null;
	deadlineMs?: number;
}

export interface SiteFaviconService {
	resolve(input: unknown): Promise<SiteFaviconsResolveResult>;
}

export function createSiteFaviconResolver(
	deps: SiteFaviconResolverDeps,
): SiteFaviconService {
	const deadlineMs = deps.deadlineMs ?? SITE_FAVICONS_BATCH_DEADLINE_MS;
	const fetchDeps: FaviconOriginFetchDeps = {
		fetchBytes: deps.fetchBytes,
		decodeBuffer: deps.decodeBuffer,
		decodeBitmap: deps.decodeBitmap,
	};

	return {
		async resolve(input: unknown): Promise<SiteFaviconsResolveResult> {
			const parsed = parseSiteFaviconsResolveRequest(input);
			if (!parsed) return { icons: {} };

			// Canonicalize + dedupe origins in first-seen priority order, capped.
			const origins: string[] = [];
			const seen = new Set<string>();
			for (const url of parsed.urls.slice(0, SITE_FAVICONS_MAX_URLS)) {
				const origin = originOf(url);
				if (origin === null || seen.has(origin)) continue;
				seen.add(origin);
				origins.push(origin);
				if (origins.length >= SITE_FAVICONS_MAX_ORIGINS) break;
			}
			if (origins.length === 0) return { icons: {} };

			const icons: Record<string, string> = {};
			const misses: string[] = [];
			const browserStore = deps.browserStore;

			// Pass 1 (sync, zero network): prefer the browser host's declared
			// `<link rel=icon>` cache when already loaded, then the app store.
			for (const origin of origins) {
				const hit =
					browserStore?.()?.peekOriginUrl(origin) ??
					deps.store.peekOriginUrl(origin);
				if (hit !== null) icons[origin] = hit;
				else misses.push(origin);
			}

			if (misses.length === 0) return { icons };

			// Pass 2: fan out ALL misses concurrently, bounded by one shared
			// deadline so one hung origin cannot serialize behind another.
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), deadlineMs);
			try {
				await Promise.all(
					misses.map(async (origin) => {
						try {
							const url = await deps.store.resolveOriginUrl(
								origin,
								fetchDeps,
								controller.signal,
							);
							if (url !== null) icons[origin] = url;
						} catch {
							// Per-origin failure omits that key; other origins still return.
						}
					}),
				);
			} finally {
				clearTimeout(timer);
			}

			return { icons };
		},
	};
}
