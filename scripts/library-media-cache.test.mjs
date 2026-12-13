/**
 * Unit tests for `library-media-cache.ts`:
 * - bounded LRU eviction by entry count and byte budget;
 * - ref-counted Object URL lifecycle (evicted while mounted stays valid until
 *   final release, then revokes);
 * - thumbnail concurrency cap (`MAX_CONCURRENT_THUMBS = 4`);
 * - `AbortSignal` cancellation of queued requests before touching IPC;
 * - in-flight content deduplication & caching (`ImageViewer` + `LibraryComposer`);
 * - waveform caching for both hits and 404 `null` misses.
 */

import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, beforeEach, test } from "node:test";
import { build } from "esbuild";

/* ----------------------------------------------------------- test shims */

let urlSeq = 0;
const createdUrls = [];
const revokedUrls = [];

globalThis.URL.createObjectURL = () => {
	urlSeq += 1;
	const url = `blob:cache-test-${urlSeq}`;
	createdUrls.push(url);
	return url;
};
globalThis.URL.revokeObjectURL = (url) => {
	revokedUrls.push(url);
};

let mediaHandler = async () => ({
	status: 404,
	kind: "error",
	detail: "unhandled",
});

globalThis.window = {
	api: {
		desktop: {
			media: (request) => mediaHandler(request),
		},
	},
};

/* ----------------------------------------------------------- esbuild load */

const ENTRY = `
export * from "./src/renderer/src/features/library/hooks/library-media-cache";
`;

const bundle = await build({
	stdin: {
		contents: ENTRY,
		resolveDir: process.cwd(),
		sourcefile: "library-media-cache-entry.mjs",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	define: { "import.meta.env": "{}" },
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	write: false,
});

const bundlePath = new URL(
	`./_library-media-cache-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const cache = await import(bundlePath.href);

after(async () => {
	cache.clearLibraryMediaCache();
	await unlink(bundlePath).catch(() => {});
});

beforeEach(() => {
	cache.clearLibraryMediaCache();
	createdUrls.length = 0;
	revokedUrls.length = 0;
	urlSeq = 0;
});

/* ---------------------------------------------------------------- tests */

test("thumbnail concurrency is capped at MAX_CONCURRENT_THUMBS and queued aborts skip IPC", async () => {
	let active = 0;
	let peakActive = 0;
	const dispatched = [];
	const gates = new Map();

	mediaHandler = async (request) => {
		dispatched.push(request.assetId);
		active += 1;
		peakActive = Math.max(peakActive, active);
		await new Promise((resolve) => {
			gates.set(request.assetId, resolve);
		});
		active -= 1;
		return {
			status: 200,
			kind: "bytes",
			mimeType: "image/webp",
			data: new Uint8Array([1, 2, 3, 4]),
		};
	};

	const controllers = Array.from({ length: 10 }, () => new AbortController());
	const promises = controllers.map((controller, index) =>
		cache.requestLibraryThumbnail(`img_${index}`, {
			signal: controller.signal,
		}),
	);

	// Wait a microtask tick so the first 4 start and the remaining 6 sit in queue.
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(peakActive, cache.MAX_CONCURRENT_THUMBS);
	assert.equal(dispatched.length, cache.MAX_CONCURRENT_THUMBS);
	assert.equal(cache.getLibraryMediaCacheStats().queuedThumbs, 6);

	// Abort queued items #4..#8 before any in-flight job completes.
	for (let i = 4; i <= 8; i += 1) {
		controllers[i].abort();
	}
	const abortedResults = await Promise.all(promises.slice(4, 9));
	for (const res of abortedResults) {
		assert.equal(res.kind, "aborted");
	}
	assert.equal(
		cache.getLibraryMediaCacheStats().queuedThumbs,
		1,
		"only img_9 remains queued after aborting #4..#8",
	);

	// Release active jobs 0..3 -> img_9 should start and finish.
	for (let i = 0; i < 4; i += 1) {
		gates.get(`img_${i}`)?.();
	}
	await new Promise((resolve) => setTimeout(resolve, 15));
	gates.get("img_9")?.();

	const settled = await Promise.all([...promises.slice(0, 4), promises[9]]);
	for (const res of settled) {
		assert.equal(res.kind, "ok");
	}
	assert.deepEqual(
		dispatched.sort(),
		["img_0", "img_1", "img_2", "img_3", "img_9"],
		"aborted queued thumbnails never touched IPC",
	);
	assert.equal(peakActive, cache.MAX_CONCURRENT_THUMBS);
});

test("thumbnail LRU bounds entry count and defers URL revocation until refCount reaches zero", async () => {
	mediaHandler = async (request) => ({
		status: 200,
		kind: "bytes",
		mimeType: "image/webp",
		data: new Uint8Array([request.assetId.length, 2, 3, 4]),
	});

	await cache.requestLibraryThumbnail("pinned_0");
	const pinnedHandle = cache.acquireLibraryThumbnailUrl("pinned_0");
	assert.ok(pinnedHandle, "cached thumbnail yields a ref-counted Object URL");
	assert.equal(createdUrls.length, 1);

	// Fill past THUMBNAIL_MAX_ENTRIES so pinned_0 is evicted from the LRU.
	for (let i = 1; i <= cache.THUMBNAIL_MAX_ENTRIES + 5; i += 1) {
		await cache.requestLibraryThumbnail(`evict_${i}`);
	}

	assert.equal(
		cache.getLibraryMediaCacheStats().thumbnailCount,
		cache.THUMBNAIL_MAX_ENTRIES,
	);
	assert.equal(
		cache.peekLibraryThumbnail("pinned_0"),
		null,
		"pinned_0 left the LRU cache",
	);
	assert.equal(
		revokedUrls.includes(pinnedHandle.url),
		false,
		"mounted consumer's Object URL stays alive until released",
	);

	pinnedHandle.release();
	assert.equal(
		revokedUrls.includes(pinnedHandle.url),
		true,
		"deferred revocation fires immediately on final release",
	);
	assert.equal(cache.getLibraryMediaCacheStats().detachedThumbnailCount, 0);
});

test("content requests deduplicate in flight and hit the bounded LRU cache", async () => {
	let calls = 0;
	let release = () => {};
	mediaHandler = async () => {
		calls += 1;
		await new Promise((resolve) => {
			release = resolve;
		});
		return {
			status: 200,
			kind: "bytes",
			mimeType: "image/png",
			data: new Uint8Array([137, 80, 78, 71]),
		};
	};

	const first = cache.requestLibraryContent("asset_img_1");
	const second = cache.requestLibraryContent("asset_img_1");
	await new Promise((resolve) => setTimeout(resolve, 10));
	release();

	const [r1, r2] = await Promise.all([first, second]);
	assert.equal(r1.kind, "ok");
	assert.equal(r2.kind, "ok");
	assert.equal(calls, 1, "viewer and composer share one in-flight IPC read");

	// Subsequent read hits the LRU cache with zero IPC.
	const r3 = await cache.requestLibraryContent("asset_img_1");
	assert.equal(r3.kind, "ok");
	assert.equal(calls, 1);
	assert.ok(cache.peekLibraryContent("asset_img_1"));
});

test("waveform cache stores both hits and null 404 misses", async () => {
	let calls = 0;
	const fetcher = async (id) => {
		calls += 1;
		return id === "has_peaks" ? [0.2, 0.8, 0.5] : null;
	};

	const hit1 = await cache.requestLibraryWaveform("has_peaks", fetcher);
	const hit2 = await cache.requestLibraryWaveform("has_peaks", fetcher);
	assert.deepEqual(hit1, [0.2, 0.8, 0.5]);
	assert.deepEqual(hit2, [0.2, 0.8, 0.5]);
	assert.equal(calls, 1);

	const miss1 = await cache.requestLibraryWaveform("no_peaks", fetcher);
	const miss2 = await cache.requestLibraryWaveform("no_peaks", fetcher);
	assert.equal(miss1, null);
	assert.equal(miss2, null);
	assert.equal(calls, 2, "404 null sidecars are cached without re-asking");
});
