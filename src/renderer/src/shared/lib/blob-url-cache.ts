/**
 * Refcounted object URLs, shared by every surface that shows a file it fetched
 * itself.
 *
 * This is the discipline `use-attachment-url.ts` already had, lifted out
 * because a second consumer arrived: the canvas viewers read a local file's
 * bytes over IPC and show them from a blob URL, and a second copy of a
 * refcounted `URL.createObjectURL` cache is exactly the kind of duplication
 * where both copies look right and only one holds the invariants. A blob URL
 * that is revoked too early blanks a picture that is still on screen; one
 * revoked too late is memory that outlives the thing that asked for it, and
 * neither shows up until it does.
 *
 * The three rules, in the order they matter:
 *
 * 1. **`peek` is a read and MUST be safe in a render.** A `useState`
 *    initializer is deliberately double-invoked under `StrictMode` (`main.tsx`),
 *    so an initializer that retained would add a reference no unmount could pay
 *    back. Peeking lets a warm mount paint on its first frame while the effect
 *    owns every reference.
 * 2. **`retain` and `release` come in pairs, and only an effect may call them**,
 *    because only an effect can also run the cleanup that pays the reference
 *    back.
 * 3. **The last `release` revokes - at the end of the task, and not at all if
 *    a `retain` lands first.** The deferral is one microtask, and it exists so
 *    a fold can hand a blob from one holder to another INSIDE one commit
 *    instead of re-reading bytes that were on screen a moment ago (see
 *    `release`). This is the default policy, and it is the right one for a
 *    FILE: `path:mtime` keys are many, large (up to the viewers' read cap) and
 *    rarely re-shown, so holding them past their last viewer is memory for
 *    nothing.
 * 4. **A key published with `retention: "park"` is KEPT past its last
 *    release, inside a byte budget, and the oldest parked entry goes first.**
 *    This is the policy for a transcript attachment digest, and the reason it
 *    exists is measured: the transcript's DOM window is 60 rows and rows
 *    unmount as the reader scrolls, and switching conversations unmounts every
 *    row, so under rule 3 alone EVERY re-mount re-fetched the same bytes over
 *    IPC -> main -> HTTP -> the daemon (the route serves `Cache-Control:
 *    no-store` by design and delegates dedup to this client). A digest is
 *    content-addressed and immutable, so a parked URL can never be stale; the
 *    only cost is memory, and that is what the budget bounds (see
 *    `PARKED_BYTE_BUDGET`). `peek`/`retain` on a parked entry are a hit with
 *    no fetch, which is what makes scrolling back and re-opening a
 *    conversation paint on the first frame.
 *
 * The KEY is the caller's: a content digest for a transcript attachment (which
 * recurs across rows and sessions), `path:mtime` for a file (so an edited file
 * is a different entry rather than a stale picture).
 */

/** Which of rules 3 and 4 an entry follows once its last holder leaves. */
export type BlobRetention = "revoke" | "park";

type Entry = {
	url: string;
	refs: number;
	/** The deferred-release flag: true while a revoke for this entry is queued
	 *  and still cancellable (rule 3). Never set on a `park` entry. */
	revoking: boolean;
	retention: BlobRetention;
	/** The Blob's byte size, for the parked budget. 0 when unknown (an entry
	 *  whose URL this module did not build). */
	size: number;
};

/**
 * key -> entry. Module-level because surviving an unmount is the point.
 */
const cache = new Map<string, Entry>();

/**
 * The parked entries (rule 4), oldest first: a `Map` keeps insertion order, and
 * re-inserting on every park is what makes the order least-recently-RELEASED.
 * An entry is in here exactly while `refs === 0` and `retention === "park"`.
 */
const parked = new Map<string, Entry>();
let parkedBytes = 0;

/**
 * How many bytes of zero-holder attachments stay alive, in Blob bytes.
 *
 * 64 MiB, from the store this feeds: the operator's own attachment store
 * measured 86,941 files, median 87 KB, p90 225 KB, p99 579 KB, mean 117 KB
 * (`ls -l` sizes only; no file was opened). At the mean that is ~550
 * screenshots parked at once - nine DOM windows' worth, or several
 * screenshot-heavy conversations - against a renderer process that already
 * holds a 1380x900 transcript; at the p90 it is ~290. An entry LARGER than the
 * whole budget (the store's single largest file is 15.9 MB, so none today) is
 * never parked: it follows rule 3, because parking it would evict every
 * screenshot to keep one video.
 *
 * The invariant this guards: `parkedBytes <= PARKED_BYTE_BUDGET` at every
 * microtask boundary after a park (the sweep is deferred by one, see `park`),
 * and a parked URL is revoked exactly once, at eviction - never while a holder
 * has it.
 */
export const PARKED_BYTE_BUDGET = 64 * 1024 * 1024;
let parkedByteBudget = PARKED_BYTE_BUDGET;

/**
 * Test seam: a smaller budget makes eviction reachable without allocating tens
 * of megabytes per case. Returns the previous value so a test can restore it.
 */
export function setParkedByteBudgetForTests(bytes: number): number {
	const previous = parkedByteBudget;
	parkedByteBudget = bytes;
	return previous;
}

/** Bytes currently parked. Read by tests; a UI never needs it. */
export function parkedByteCount(): number {
	return parkedBytes;
}

/**
 * Put a zero-holder `park` entry into the parked set and queue the sweep that
 * brings the set back under budget. The entry itself is the newest, so it is
 * evicted last - and only if it is alone and still over budget, which the size
 * check in `publish` already rules out.
 *
 * WHY THE SWEEP IS A MICROTASK, NOT INLINE (agent review round 1, R1-3). The
 * parks that push the set over budget happen in a React commit's passive
 * cleanups: switching conversations unmounts every row of the departing one,
 * and React runs ALL cleanups before any of the incoming rows' effects. An
 * incoming row that `peek`ed a parked URL in its render would then find the
 * entry evicted by the departing rows' releases before its own `retain` ran -
 * one avoidable refetch of bytes that were on screen a frame earlier. The
 * same window bit the resolver on the other side: a fetch's `publish` and the
 * `retain` in its `.then` are two microtasks apart, and a sweep between them
 * could take the entry it had just published. Deferring the sweep by one
 * microtask is the deferral rule 3 already uses for its revoke, and for the
 * same reason: a `retain` inside the same task unparks first, so the handover
 * wins and the eviction falls on an entry nobody is about to take.
 *
 * The budget invariant moves by that one microtask and no further:
 * `parkedBytes <= parkedByteBudget` holds at every microtask boundary, and
 * the excess in between is at most what one task's releases parked - bytes
 * that were already live in the renderer as held URLs a moment before.
 */
let sweepQueued = false;
function park(key: string, entry: Entry): void {
	// Re-insert so the order is by most recent park, not first park.
	if (parked.delete(key)) parkedBytes -= entry.size;
	parked.set(key, entry);
	parkedBytes += entry.size;
	if (parkedBytes <= parkedByteBudget || sweepQueued) return;
	sweepQueued = true;
	queueMicrotask(sweepParked);
}

/** Evict oldest-parked first until the set fits the budget. */
function sweepParked(): void {
	sweepQueued = false;
	for (const [oldKey, old] of parked) {
		if (parkedBytes <= parkedByteBudget) break;
		parked.delete(oldKey);
		parkedBytes -= old.size;
		// Eviction is the one revoke a parked URL ever gets. The map check is
		// rule 3's: only this ENTRY's key is cleared, and only while it holds it.
		revokeBlobUrl(old.url);
		if (cache.get(oldKey) === old) cache.delete(oldKey);
	}
}

/** Take an entry out of the parked set because a holder arrived. */
function unpark(key: string, entry: Entry): void {
	if (parked.delete(key)) parkedBytes -= entry.size;
}

/**
 * url -> the Blob it was built from, so `Copy image` can resolve a picture's
 * bytes WITHOUT a fetch.
 *
 * WHY THE BYTES ARE KEPT HERE. The renderer's CSP (`src/renderer/index.html`)
 * admits `blob:` for `img-src` - that is how a durable picture is painted at
 * all - and NOT for `connect-src`, so `fetch(blobUrl)` is refused by the page's
 * own policy before a request leaves: measured in the built app (QA round 1,
 * Q-1): `TypeError: Failed to fetch` plus a `connect-src` violation. The copy
 * path never needed the fetch - the bytes are already in this document - so
 * this map is where they are kept for it.
 *
 * IT IS NOT A SECOND RETENTION. A blob URL already keeps its Blob alive until
 * it is revoked, so holding the handle here adds no memory a live URL does not
 * already hold; the entries are dropped by the same revokes that end the URLs
 * (`revokeBlobUrl`, called by `release` and by the abandoned-read paths).
 */
const bytesByUrl = new Map<string, Blob>();

/** Build a blob URL for bytes. The caller decides the key it is filed under. */
export function createBlobUrl(bytes: BlobPart, mimeType: string): string {
	const blob = new Blob([bytes], { type: mimeType });
	const url = URL.createObjectURL(blob);
	bytesByUrl.set(url, blob);
	return url;
}

/**
 * The bytes behind a blob URL this module built, or `null` for any other URL.
 *
 * `null` is an honest failure for the copy path (a URL this document did not
 * build has no bytes to hand over without the fetch the CSP refuses), never a
 * reason to widen the policy.
 */
export function blobAt(url: string): Blob | null {
	return bytesByUrl.get(url) ?? null;
}

/**
 * Revoke a URL this module built, forgetting its bytes in the same step - the
 * one spelling for both direct revokes and `release`'s deferred one, so a
 * revoked URL can never leave a reachable Blob behind it.
 */
export function revokeBlobUrl(url: string): void {
	URL.revokeObjectURL(url);
	bytesByUrl.delete(url);
}

/** The cached URL without taking a reference. Safe in a render. */
export function peek(key: string): string | null {
	return cache.get(key)?.url ?? null;
}

/**
 * Take a reference on a cached URL, or `null` when the key is not cached.
 *
 * `null` is the caller's instruction to fetch; a caller that fetches must
 * retain again once the bytes land, because the reference has to reflect
 * holders rather than requesters.
 */
export function retain(key: string): string | null {
	const entry = cache.get(key);
	if (!entry) return null;
	entry.refs += 1;
	// The cancelling half of rule 3: this may be a queued-revoke entry whose
	// last holder left within the same task (the fold swap), and handing it to
	// the new holder is exactly what the deferral is for.
	entry.revoking = false;
	// Rule 4's hit: a parked entry has a holder again, so it leaves the budget's
	// books. No fetch happened, which is the whole point of parking.
	if (entry.retention === "park") unpark(key, entry);
	return entry.url;
}

/**
 * Publish a freshly created URL under `key`, at zero references.
 *
 * An entry that already exists is KEPT and the new URL is revoked. Two readers
 * on one key can both miss `retain` and both fetch; overwriting would leave the
 * first URL unreachable and never revoked, and the next `release` would then
 * delete the entry the surviving holder is still rendering — a blank surface,
 * from a cache whose whole point is that it cannot blank one. Keeping the
 * incumbent makes `retain` immediately after `publish` the caller's way to
 * join it, which is what `use-file-blob-url` does.
 *
 * `retention: "park"` publishes under rule 4. Because the entry starts at zero
 * holders it is parked AT ONCE, so a parked-policy URL is never stranded: it is
 * either held, or in the budgeted set, or revoked. (Under rule 3 a zero-holder
 * publish that nobody retains is the caller's leak to avoid; under rule 4 it is
 * the normal shape of "the bytes landed after the row scrolled away", and they
 * wait for the row to come back.) An entry over the whole budget is published
 * under rule 3 regardless - see `PARKED_BYTE_BUDGET`.
 */
export function publish(
	key: string,
	url: string,
	options: { retention?: BlobRetention } = {},
): void {
	const entry = cache.get(key);
	if (entry) {
		revokeBlobUrl(url);
		return;
	}
	const size = bytesByUrl.get(url)?.size ?? 0;
	const retention: BlobRetention =
		options.retention === "park" && size <= parkedByteBudget
			? "park"
			: "revoke";
	const fresh: Entry = { url, refs: 0, revoking: false, retention, size };
	cache.set(key, fresh);
	if (retention === "park") park(key, fresh);
}

/**
 * Give a reference back, revoking the URL when the last holder leaves.
 *
 * WHY THE REVOKE IS DEFERRED RATHER THAN IMMEDIATE. A fold swap hands one
 * picture from one holder to another inside ONE React commit: opening a
 * condensed group or a bar unmounts the strip that showed a digest and mounts
 * the rows that show it again, and the departing holder's `release` runs
 * before the incoming holder's `retain` in the same effect flush. Revoking
 * synchronously at zero therefore revoked bytes that were about to be
 * re-shown, and every fold flip re-read them over IPC - measured as one
 * digest, three reads across condense -> open -> close, with the reserved box
 * painted for the fetch's duration (agent review round 1, M1; QA's Q1). A
 * microtask is the whole window this needs: the handoff happens within one
 * task's flush, and a microtask runs after it. A `retain` in that window
 * cancels the revoke, so the entry is handed over rather than dropped.
 *
 * The cost stays bounded: only URLs released within the last microtask
 * linger, so "the last release revokes" still holds on every human timescale
 * - this is a handover, not a parking lot.
 */
export function release(key: string): void {
	const entry = cache.get(key);
	if (!entry) return;
	entry.refs -= 1;
	if (entry.refs > 0) return;
	if (entry.retention === "park") {
		// Rule 4: the last holder leaving parks rather than revokes. A `retain`
		// in the same task simply unparks, and the budget sweep `park` queues
		// (one microtask out, see there) is where an OLDER entry may be revoked.
		park(key, entry);
		return;
	}
	if (entry.revoking) return;
	entry.revoking = true;
	queueMicrotask(() => {
		// A retain between the release and this callback means the entry has
		// changed hands - the swap this exists for. Leave it to its new holder.
		if (!entry.revoking || entry.refs > 0) return;
		revokeBlobUrl(entry.url);
		// The key may have been re-published since this revoke was queued
		// (a fresh fetch landing for a digest that had gone cold): only this
		// ENTRY's URL is revoked, and the map is only cleared while it still
		// holds that entry.
		if (cache.get(key) === entry) cache.delete(key);
	});
}
