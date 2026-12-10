/**
 * Bounded LRU media cache + concurrency-capped thumbnail loader for Library.
 *
 * WHY THIS EXISTS:
 * - Before this cache, every mounted card invoked `desktopMedia` directly with
 *   no concurrency limit and revoked its Blob URL on unmount. Navigating
 *   `/library` -> `/chat` -> `/library` or scrolling back up re-read every
 *   thumbnail over IPC and flashed blank icons.
 * - `ImageViewer` and `LibraryComposer` each fetched `library.content`
 *   independently, downloading every opened image twice.
 *
 * INVARIANTS:
 * - Thumbnails are bounded by BOTH entry count (160) AND byte budget (32 MiB).
 *   Object URLs are created lazily once per entry and ref-counted so an active
 *   `<img>` never loses its URL if evicted while still mounted; eviction marks
 *   `pendingRevoke = true` and revokes on the last release.
 * - Queued thumbnail reads honor `AbortSignal`: if a card scrolls away or
 *   unmounts while waiting in the concurrency queue (`MAX_CONCURRENT_THUMBS = 4`),
 *   it is dequeued before touching IPC.
 * - Content bytes are bounded (24 entries / 48 MiB) and deduplicated in flight
 *   by `assetId:revision`, so viewer and composer share one IPC read.
 * - Waveforms keep a bounded LRU (256 entries) including `null` misses so a
 *   missing sidecar is never re-requested in a loop.
 */

import { peaksFrom } from "@features/chat/canonical/use-waveform";
import { desktopMedia } from "@shared/api/local-operator/desktop-api";

export const THUMBNAIL_MAX_ENTRIES = 160;
export const THUMBNAIL_MAX_BYTES = 32 * 1024 * 1024;
export const CONTENT_MAX_ENTRIES = 24;
export const CONTENT_MAX_BYTES = 48 * 1024 * 1024;
export const WAVEFORM_MAX_ENTRIES = 256;
export const MAX_CONCURRENT_THUMBS = 4;
export const DEFAULT_THUMBNAIL_WIDTH = 480;

export type MediaBytesResult =
	| { kind: "ok"; bytes: Uint8Array; mimeType: string }
	| { kind: "aborted" }
	| { kind: "error"; detail: string | null };

export type ThumbnailUrlResult =
	| { kind: "ok"; url: string; bytes: Uint8Array; mimeType: string }
	| { kind: "aborted" }
	| { kind: "error"; detail: string | null };

type ThumbnailEntry = {
	key: string;
	bytes: Uint8Array;
	mimeType: string;
	sizeBytes: number;
	objectUrl: string | null;
	refCount: number;
	pendingRevoke: boolean;
};

type ContentEntry = {
	key: string;
	bytes: Uint8Array;
	mimeType: string;
	sizeBytes: number;
};

type ThumbWaiter = {
	resolve: (result: MediaBytesResult) => void;
	signal?: AbortSignal;
	onAbort?: () => void;
};

type ThumbJob = {
	key: string;
	assetId: string;
	width: number;
	started: boolean;
	waiters: Set<ThumbWaiter>;
};

const thumbnailCache = new Map<string, ThumbnailEntry>();
let thumbnailBytes = 0;

/**
 * Entries evicted from `thumbnailCache` while at least one consumer still held
 * a ref to their Object URL. Kept until `refCount` drops to zero so
 * `releaseThumbnailUrl` can revoke cleanly without leaking.
 */
const detachedThumbnailEntries = new Set<ThumbnailEntry>();

const contentCache = new Map<string, ContentEntry>();
let contentBytes = 0;

const waveformCache = new Map<string, number[] | null>();
const inflightWaveforms = new Map<string, Promise<number[] | null>>();

const inflightThumbs = new Map<string, ThumbJob>();
const thumbQueue: ThumbJob[] = [];
let activeThumbJobs = 0;

const inflightContent = new Map<string, Promise<MediaBytesResult>>();

export function thumbnailCacheKey(
	assetId: string,
	width = DEFAULT_THUMBNAIL_WIDTH,
): string {
	return `${assetId}@${width}`;
}

export function contentCacheKey(assetId: string, revision = 0): string {
	return `${assetId}:${revision}`;
}

function revokeUrlSafe(url: string | null): void {
	if (!url) return;
	if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
		URL.revokeObjectURL(url);
	}
}

function createUrlSafe(bytes: Uint8Array, mimeType: string): string | null {
	if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
		return null;
	}
	const blob = new Blob([bytes as BlobPart], {
		type: mimeType || "application/octet-stream",
	});
	return URL.createObjectURL(blob);
}

function touchThumbnail(entry: ThumbnailEntry): ThumbnailEntry {
	thumbnailCache.delete(entry.key);
	thumbnailCache.set(entry.key, entry);
	return entry;
}

function evictThumbnailEntry(entry: ThumbnailEntry): void {
	thumbnailCache.delete(entry.key);
	thumbnailBytes = Math.max(0, thumbnailBytes - entry.sizeBytes);
	if (entry.refCount <= 0) {
		revokeUrlSafe(entry.objectUrl);
		entry.objectUrl = null;
	} else {
		entry.pendingRevoke = true;
		detachedThumbnailEntries.add(entry);
	}
}

function putThumbnail(
	key: string,
	bytes: Uint8Array,
	mimeType: string,
): ThumbnailEntry {
	const existing = thumbnailCache.get(key);
	if (existing) {
		evictThumbnailEntry(existing);
	}
	const sizeBytes = bytes.byteLength;
	const entry: ThumbnailEntry = {
		key,
		bytes,
		mimeType,
		sizeBytes,
		objectUrl: null,
		refCount: 0,
		pendingRevoke: false,
	};
	// Do not evict the whole cache for a single abnormally huge asset.
	if (sizeBytes <= THUMBNAIL_MAX_BYTES) {
		thumbnailCache.set(key, entry);
		thumbnailBytes += sizeBytes;
		while (
			thumbnailCache.size > THUMBNAIL_MAX_ENTRIES ||
			thumbnailBytes > THUMBNAIL_MAX_BYTES
		) {
			const oldest = thumbnailCache.values().next().value;
			if (!oldest || oldest === entry) break;
			evictThumbnailEntry(oldest);
		}
	}
	return entry;
}

function touchContent(entry: ContentEntry): ContentEntry {
	contentCache.delete(entry.key);
	contentCache.set(entry.key, entry);
	return entry;
}

function putContent(key: string, bytes: Uint8Array, mimeType: string): void {
	const existing = contentCache.get(key);
	if (existing) {
		contentCache.delete(key);
		contentBytes = Math.max(0, contentBytes - existing.sizeBytes);
	}
	const sizeBytes = bytes.byteLength;
	if (sizeBytes > CONTENT_MAX_BYTES) return;
	const entry: ContentEntry = { key, bytes, mimeType, sizeBytes };
	contentCache.set(key, entry);
	contentBytes += sizeBytes;
	while (
		contentCache.size > CONTENT_MAX_ENTRIES ||
		contentBytes > CONTENT_MAX_BYTES
	) {
		const oldest = contentCache.values().next().value;
		if (!oldest || oldest === entry) break;
		contentCache.delete(oldest.key);
		contentBytes = Math.max(0, contentBytes - oldest.sizeBytes);
	}
}

/** Synchronous cache lookup for frame-1 paints on remount/route return. */
export function peekLibraryThumbnail(
	assetId: string,
	width = DEFAULT_THUMBNAIL_WIDTH,
): { bytes: Uint8Array; mimeType: string } | null {
	const entry = thumbnailCache.get(thumbnailCacheKey(assetId, width));
	if (!entry) return null;
	touchThumbnail(entry);
	return { bytes: entry.bytes, mimeType: entry.mimeType };
}

/**
 * Acquire a ref-counted Object URL for an already-cached thumbnail.
 * Caller MUST pair every non-null return with `releaseLibraryThumbnailUrl`.
 */
export function acquireLibraryThumbnailUrl(
	assetId: string,
	width = DEFAULT_THUMBNAIL_WIDTH,
): { url: string; release: () => void } | null {
	const entry = thumbnailCache.get(thumbnailCacheKey(assetId, width));
	if (!entry) return null;
	touchThumbnail(entry);
	if (!entry.objectUrl) {
		entry.objectUrl = createUrlSafe(entry.bytes, entry.mimeType);
	}
	if (!entry.objectUrl) return null;
	entry.refCount += 1;
	let released = false;
	return {
		url: entry.objectUrl,
		release: () => {
			if (released) return;
			released = true;
			entry.refCount = Math.max(0, entry.refCount - 1);
			if (entry.refCount === 0 && entry.pendingRevoke) {
				revokeUrlSafe(entry.objectUrl);
				entry.objectUrl = null;
				detachedThumbnailEntries.delete(entry);
			}
		},
	};
}

function cleanupWaiter(job: ThumbJob, waiter: ThumbWaiter): void {
	if (waiter.signal && waiter.onAbort) {
		waiter.signal.removeEventListener("abort", waiter.onAbort);
	}
	job.waiters.delete(waiter);
}

function drainThumbnailQueue(): void {
	while (activeThumbJobs < MAX_CONCURRENT_THUMBS && thumbQueue.length > 0) {
		const job = thumbQueue.shift();
		if (!job) break;
		if (job.waiters.size === 0) {
			inflightThumbs.delete(job.key);
			continue;
		}
		job.started = true;
		activeThumbJobs += 1;
		void runThumbnailJob(job);
	}
}

async function runThumbnailJob(job: ThumbJob): Promise<void> {
	let result: MediaBytesResult = { kind: "error", detail: null };
	try {
		const response = await desktopMedia(
			{
				op: "library.thumbnail",
				assetId: job.assetId,
				width: job.width,
			},
			null,
		);
		if (response.kind === "bytes") {
			putThumbnail(job.key, response.data, response.mimeType);
			result = {
				kind: "ok",
				bytes: response.data,
				mimeType: response.mimeType,
			};
		} else {
			result = {
				kind: "error",
				detail: response.kind === "error" ? response.detail : null,
			};
		}
	} catch (error) {
		result = {
			kind: "error",
			detail: error instanceof Error ? error.message : null,
		};
	} finally {
		inflightThumbs.delete(job.key);
		activeThumbJobs = Math.max(0, activeThumbJobs - 1);
		const waiters = [...job.waiters];
		for (const waiter of waiters) {
			cleanupWaiter(job, waiter);
			waiter.resolve(waiter.signal?.aborted ? { kind: "aborted" } : result);
		}
		drainThumbnailQueue();
	}
}

/**
 * Request a Library thumbnail through the bounded LRU cache and concurrency
 * queue. Aborting `signal` while queued removes the waiter and cancels the
 * IPC dispatch when no other waiters remain.
 */
export function requestLibraryThumbnail(
	assetId: string,
	options?: { width?: number; signal?: AbortSignal },
): Promise<MediaBytesResult> {
	const width = options?.width ?? DEFAULT_THUMBNAIL_WIDTH;
	const signal = options?.signal;
	const key = thumbnailCacheKey(assetId, width);

	const cached = thumbnailCache.get(key);
	if (cached) {
		touchThumbnail(cached);
		return Promise.resolve({
			kind: "ok",
			bytes: cached.bytes,
			mimeType: cached.mimeType,
		});
	}
	if (signal?.aborted) {
		return Promise.resolve({ kind: "aborted" });
	}

	return new Promise<MediaBytesResult>((resolve) => {
		let job = inflightThumbs.get(key);
		if (!job) {
			job = {
				key,
				assetId,
				width,
				started: false,
				waiters: new Set(),
			};
			inflightThumbs.set(key, job);
			thumbQueue.push(job);
		}

		const currentJob = job;
		const waiter: ThumbWaiter = { resolve, signal };
		if (signal) {
			const onAbort = () => {
				cleanupWaiter(currentJob, waiter);
				resolve({ kind: "aborted" });
				if (!currentJob.started && currentJob.waiters.size === 0) {
					const idx = thumbQueue.indexOf(currentJob);
					if (idx !== -1) thumbQueue.splice(idx, 1);
					inflightThumbs.delete(currentJob.key);
				}
			};
			waiter.onAbort = onAbort;
			signal.addEventListener("abort", onAbort, { once: true });
		}
		currentJob.waiters.add(waiter);
		drainThumbnailQueue();
	});
}

/** Synchronous cache lookup for full asset content bytes. */
export function peekLibraryContent(
	assetId: string,
	revision = 0,
): { bytes: Uint8Array; mimeType: string } | null {
	const entry = contentCache.get(contentCacheKey(assetId, revision));
	if (!entry) return null;
	touchContent(entry);
	return { bytes: entry.bytes, mimeType: entry.mimeType };
}

/**
 * Request an asset's full content bytes with in-flight deduplication and
 * bounded LRU caching (non-download reads).
 */
export function requestLibraryContent(
	assetId: string,
	options?: { download?: boolean; revision?: number; signal?: AbortSignal },
): Promise<MediaBytesResult> {
	const download = options?.download ?? false;
	const revision = options?.revision ?? 0;
	const signal = options?.signal;
	if (signal?.aborted) {
		return Promise.resolve({ kind: "aborted" });
	}

	const key = contentCacheKey(assetId, revision);
	if (!download) {
		const cached = contentCache.get(key);
		if (cached) {
			touchContent(cached);
			return Promise.resolve({
				kind: "ok",
				bytes: cached.bytes,
				mimeType: cached.mimeType,
			});
		}
		const pending = inflightContent.get(key);
		if (pending) {
			return pending.then((res) =>
				signal?.aborted ? { kind: "aborted" } : res,
			);
		}
	}

	const run = desktopMedia({ op: "library.content", assetId, download }, null)
		.then<MediaBytesResult>((response) => {
			if (response.kind === "bytes") {
				if (!download) {
					putContent(key, response.data, response.mimeType);
				}
				return {
					kind: "ok",
					bytes: response.data,
					mimeType: response.mimeType,
				};
			}
			return {
				kind: "error",
				detail: response.kind === "error" ? response.detail : null,
			};
		})
		.catch<MediaBytesResult>((error) => ({
			kind: "error",
			detail: error instanceof Error ? error.message : null,
		}))
		.finally(() => {
			if (!download) {
				inflightContent.delete(key);
			}
		});

	if (!download) {
		inflightContent.set(key, run);
	}
	return run.then((res) => (signal?.aborted ? { kind: "aborted" } : res));
}

function putWaveform(assetId: string, peaks: number[] | null): void {
	if (waveformCache.has(assetId)) {
		waveformCache.delete(assetId);
	}
	waveformCache.set(assetId, peaks);
	while (waveformCache.size > WAVEFORM_MAX_ENTRIES) {
		const oldestKey = waveformCache.keys().next().value;
		if (oldestKey === undefined) break;
		waveformCache.delete(oldestKey);
	}
}

export function peekLibraryWaveform(assetId: string): number[] | null {
	if (!waveformCache.has(assetId)) return null;
	const value = waveformCache.get(assetId) ?? null;
	waveformCache.delete(assetId);
	waveformCache.set(assetId, value);
	return value;
}

export function requestLibraryWaveform(
	assetId: string,
	fetcher: (id: string) => Promise<number[] | null>,
): Promise<number[] | null> {
	if (waveformCache.has(assetId)) {
		return Promise.resolve(peekLibraryWaveform(assetId));
	}
	const existing = inflightWaveforms.get(assetId);
	if (existing) return existing;
	const pending = fetcher(assetId)
		.then((value) => {
			putWaveform(assetId, value);
			return value;
		})
		.catch(() => {
			putWaveform(assetId, null);
			return null;
		})
		.finally(() => {
			inflightWaveforms.delete(assetId);
		});
	inflightWaveforms.set(assetId, pending);
	return pending;
}

/** One sidecar read over `library.waveform`. */
export async function fetchLibraryWaveformPeaks(
	assetId: string,
): Promise<number[] | null> {
	try {
		const result = await desktopMedia(
			{ op: "library.waveform", assetId },
			null,
		);
		return result.kind === "json" ? peaksFrom(result.body) : null;
	} catch {
		return null;
	}
}

/** Diagnostics for unit tests and perf verification. */
export function getLibraryMediaCacheStats() {
	return {
		thumbnailCount: thumbnailCache.size,
		thumbnailBytes,
		detachedThumbnailCount: detachedThumbnailEntries.size,
		contentCount: contentCache.size,
		contentBytes,
		waveformCount: waveformCache.size,
		queuedThumbs: thumbQueue.length,
		activeThumbs: activeThumbJobs,
	};
}

/** Reset all caches and queued work (for unit tests). */
export function clearLibraryMediaCache(): void {
	for (const entry of thumbnailCache.values()) {
		revokeUrlSafe(entry.objectUrl);
		entry.objectUrl = null;
	}
	for (const entry of detachedThumbnailEntries) {
		revokeUrlSafe(entry.objectUrl);
		entry.objectUrl = null;
	}
	thumbnailCache.clear();
	detachedThumbnailEntries.clear();
	thumbnailBytes = 0;

	contentCache.clear();
	contentBytes = 0;

	waveformCache.clear();
	inflightWaveforms.clear();

	for (const job of thumbQueue) {
		for (const waiter of [...job.waiters]) {
			cleanupWaiter(job, waiter);
			waiter.resolve({ kind: "aborted" });
		}
	}
	thumbQueue.length = 0;
	inflightThumbs.clear();
	inflightContent.clear();
	activeThumbJobs = 0;
}
