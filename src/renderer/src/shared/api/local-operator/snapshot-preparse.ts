/**
 * THE PREWARMED SNAPSHOT, PARSED OFF THE WINDOW THREAD BEFORE THE CLICK.
 *
 * WHY. A prewarmed switch usually holds its snapshot in the renderer before the
 * user clicks (`renderer_entry_ms` precedes `click_ms` on the open receipt), so
 * the payload's transport hop is already off the click's path. What was not off
 * it: the mount's seed read (`use-canonical-session.ts` → `probePrewarmedSnapshot`
 * → `parsePrewarmedSnapshotFrame`) used to `JSON.parse` the ~250-800 KB snapshot
 * inline, twice, inside the click's own commit - work that depends on how big
 * the conversation is and belongs ahead of the click like the fetch itself.
 *
 * WHAT THIS DOES. When a prewarm buffers a snapshot frame (`desktop-api.ts`,
 * `prewarmSessionStream`), the raw frame string is posted to one module Web
 * Worker (the renderer's existing Vite worker pattern, as
 * `bridge-pdf-cover-renderer.ts` uses) which runs the SAME `JSON.parse` and
 * posts the parsed value back. The window thread deserializes the reply when
 * the message arrives - still before the click on the prewarm path, and never
 * inside the switch commit. The result is cached by the exact raw string, so the
 * seed read and the replay take the already-parsed frame instead of parsing.
 *
 * WHAT IT NEVER DOES. It is a best-effort cache, not a dependency: with no
 * Worker host (node/jsdom tests, the mini view), a worker error, a malformed
 * frame, or a reply that lands after the click, nothing is cached and the
 * caller's existing inline `JSON.parse` path runs unchanged - same refusal
 * labels, same readiness timing. Nothing here waits on the worker; the prewarm
 * record and the peek stay synchronous.
 */

/**
 * Below this many characters a snapshot parses in well under a millisecond and
 * a worker round trip would be noise, so those frames stay on the inline path.
 * The same threshold main uses for its fast snapshot scans
 * (`FAST_SNAPSHOT_PARSE_BYTES`).
 */
export const SNAPSHOT_PREPARSE_MIN_CHARS = 32 * 1024;

/** How many parsed frames stay addressable: one click slot plus two hover slots. */
const PARSED_FRAME_LIMIT = 4;
/** How many parses may be in flight before the oldest request is forgotten. */
const PENDING_LIMIT = 8;

type PreparseReply =
	| { id: number; ok: true; frame: unknown }
	| { id: number; ok: false };

const parsedFrames = new Map<string, unknown>();
const pendingRequests = new Map<number, string>();
let parseWorker: Worker | null = null;
let workerUnavailable = false;
let nextRequestId = 1;

function rememberParsedFrame(raw: string, frame: unknown): void {
	parsedFrames.delete(raw);
	parsedFrames.set(raw, frame);
	while (parsedFrames.size > PARSED_FRAME_LIMIT) {
		const oldest = parsedFrames.keys().next().value;
		if (oldest === undefined) break;
		parsedFrames.delete(oldest);
	}
}

function retireWorker(): void {
	const current = parseWorker;
	parseWorker = null;
	workerUnavailable = true;
	pendingRequests.clear();
	try {
		current?.terminate();
	} catch {
		// A worker that is already gone has nothing left to release.
	}
}

function ensureWorker(): Worker | null {
	if (parseWorker !== null) return parseWorker;
	if (workerUnavailable) return null;
	if (typeof Worker !== "function") {
		workerUnavailable = true;
		return null;
	}
	try {
		// Vite emits the worker asset from this literal form (the same pattern
		// `bridge-pdf-cover-renderer.ts` uses); the import graph is renderer-only.
		const created = new Worker(
			new URL("./snapshot-preparse.worker.ts", import.meta.url),
			{ type: "module" },
		);
		created.onmessage = (event: MessageEvent<PreparseReply>) => {
			const reply = event.data as PreparseReply | null | undefined;
			if (!reply || typeof reply !== "object" || typeof reply.id !== "number")
				return;
			const raw = pendingRequests.get(reply.id);
			if (raw === undefined) return;
			pendingRequests.delete(reply.id);
			// `ok: false` is the worker reporting a malformed frame: cache nothing
			// and let the inline path refuse it with the label it always gave.
			if (reply.ok === true) rememberParsedFrame(raw, reply.frame);
		};
		created.onerror = () => retireWorker();
		created.onmessageerror = () => retireWorker();
		parseWorker = created;
		return created;
	} catch {
		workerUnavailable = true;
		return null;
	}
}

/**
 * Start parsing `raw` (a buffered prewarm snapshot frame) off the main thread.
 *
 * Fire-and-forget: never blocks, never throws, and is a no-op for a frame
 * already cached, a frame below the threshold, or a host with no Worker.
 */
export function preparsePrewarmedSnapshot(raw: string): void {
	if (typeof raw !== "string" || raw.length < SNAPSHOT_PREPARSE_MIN_CHARS)
		return;
	if (parsedFrames.has(raw)) return;
	for (const queued of pendingRequests.values()) {
		if (queued === raw) return;
	}
	const worker = ensureWorker();
	if (worker === null) return;
	if (pendingRequests.size >= PENDING_LIMIT) {
		const oldest = pendingRequests.keys().next().value;
		if (oldest !== undefined) pendingRequests.delete(oldest);
	}
	const id = nextRequestId++;
	pendingRequests.set(id, raw);
	try {
		worker.postMessage({ id, raw });
	} catch {
		pendingRequests.delete(id);
		retireWorker();
	}
}

/**
 * The value the worker already parsed for this exact raw string, or `null` when
 * there is none. `frame` is the worker's `JSON.parse` result - the same value
 * the inline path would produce.
 */
export function takePreparsedSnapshotFrame(
	raw: string,
): { frame: unknown } | null {
	if (typeof raw !== "string" || parsedFrames.size === 0) return null;
	if (!parsedFrames.has(raw)) return null;
	return { frame: parsedFrames.get(raw) };
}

/** Put a parsed frame in the cache directly (tests, benches, fallbacks). */
export function rememberPreparsedSnapshotFrame(
	raw: string,
	frame: unknown,
): void {
	rememberParsedFrame(raw, frame);
}

/**
 * Test seam: drop the cache and the worker so a suite starts from the state a
 * fresh renderer has. Never called by product code.
 */
export function __resetSnapshotPreparseForTests(): void {
	const current = parseWorker;
	parseWorker = null;
	workerUnavailable = false;
	pendingRequests.clear();
	parsedFrames.clear();
	nextRequestId = 1;
	try {
		current?.terminate();
	} catch {
		// Already gone.
	}
}
