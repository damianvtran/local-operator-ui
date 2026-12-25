/**
 * Electron wiring for non-tab (web query/fetch) favicon resolution.
 *
 * Kept separate from `./site-favicons.ts` so unit tests import the pure resolver
 * without touching `app` or `session`. The app-level `TabFaviconStore` persists
 * to `<userData>/site-favicons.json` — deliberately distinct from the browser
 * host's `browser-favicons.json` so two writers never race the same file.
 */

import { join } from "node:path";
import { app, session } from "electron";
import { getActiveBrowserFaviconStore } from "./browser";
import {
	type FaviconOriginFetchDeps,
	TabFaviconStore,
} from "./browser/tab-favicon";
import {
	makeFaviconFetch,
	makeNativeImageDecoder,
} from "./browser/tab-favicon-electron";
import type { FaviconProtocolStore } from "./favicon-protocol";
import {
	type SiteFaviconService,
	createSiteFaviconResolver,
} from "./site-favicons";

let cached: SiteFaviconService | null = null;
let appStore: TabFaviconStore | null = null;

function ensureAppStore(): TabFaviconStore {
	if (!appStore) {
		appStore = new TabFaviconStore({
			filePath: join(app.getPath("userData"), "site-favicons.json"),
		});
	}
	return appStore;
}

/**
 * Composite `lo-favicon://` store: keys minted by either the active browser
 * host's `TabFaviconStore` or the app-level web-query store resolve to bytes.
 * Always non-null so app-store icons still render before/without browser host.
 */
export function getSiteFaviconProtocolStore(): FaviconProtocolStore {
	const ownStore = ensureAppStore();
	return {
		resolveFavicon(key: string) {
			return (
				getActiveBrowserFaviconStore()?.resolveFavicon(key) ??
				ownStore.resolveFavicon(key)
			);
		},
	};
}

/**
 * Build (once, after `app` ready) the app-level batch favicon resolver. Uses
 * `session.defaultSession` via `makeFaviconFetch` (cookieless, SSRF/DNS-guarded,
 * redirect-revalidated, ~3s timeout) and flushes its disk cache on quit.
 */
export function getSiteFaviconResolver(): SiteFaviconService {
	if (cached) return cached;
	const store = ensureAppStore();
	const fetchBytes = makeFaviconFetch(session.defaultSession);
	const { decodeBuffer, decodeBitmap } = makeNativeImageDecoder();
	const fetchDeps: FaviconOriginFetchDeps = {
		fetchBytes,
		decodeBuffer,
		decodeBitmap,
	};
	app.on("before-quit", () => {
		store.flush();
	});
	cached = createSiteFaviconResolver({
		store,
		browserStore: getActiveBrowserFaviconStore,
		...fetchDeps,
	});
	return cached;
}
