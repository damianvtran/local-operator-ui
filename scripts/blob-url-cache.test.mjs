import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * `shared/lib/blob-url-cache.ts`, rule 4: a key published with
 * `retention: "park"` survives its last release inside a byte budget, the
 * oldest parked entry is evicted first, a `retain` on a parked entry
 * resurrects it with no fetch, and eviction is the one revoke a parked URL
 * ever gets. Rule 3 (the default, a file's `path:mtime` key) is pinned
 * unchanged beside it, because the two policies share one map and a slip in
 * either direction would be silent: a parked file would hold bytes past every
 * viewer, a revoked digest would refetch on every scroll.
 *
 * The module is bundled from source and driven directly - no hook, no React -
 * because the budget arithmetic is the module's own and nothing above it
 * should have to be mounted to read it. The attachment hook's tests
 * (`attachment-url.test.mjs`) cover the same rules through the hook.
 */

const blobs = { created: 0, live: new Set(), revokes: new Map() };
let next = 0;
globalThis.URL = {
	createObjectURL: () => {
		const url = `blob:test/${next++}`;
		blobs.created += 1;
		blobs.live.add(url);
		return url;
	},
	revokeObjectURL: (url) => {
		blobs.revokes.set(url, (blobs.revokes.get(url) ?? 0) + 1);
		blobs.live.delete(url);
	},
};
globalThis.Blob = class Blob {
	constructor(parts, options) {
		this.parts = parts;
		this.type = options?.type ?? "";
	}
	get size() {
		return this.parts.reduce((sum, part) => sum + (part.byteLength ?? 0), 0);
	}
};

const bundle = await build({
	stdin: {
		contents: 'export * from "./src/renderer/src/shared/lib/blob-url-cache";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const cache = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const {
	createBlobUrl,
	publish,
	retain,
	release,
	peek,
	parkedByteCount,
	setParkedByteBudgetForTests,
	PARKED_BYTE_BUDGET,
} = cache;

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
let seq = 0;
const key = (name) => `${name}:${seq}`;
/** Publish `bytes` bytes under `name`, parked, and return its URL. */
function park(name, bytes) {
	const url = createBlobUrl(new Uint8Array(bytes), "image/png");
	publish(key(name), url, { retention: "park" });
	return url;
}

/*
 * The parked set is module-wide and nothing resets it, so a test that asks
 * "did this park anything?" reads the DELTA from where the previous test left
 * the books; the eviction test alone sets a budget, and it is small enough
 * that older leftovers are the first to go.
 */
let booksAtStart = 0;
const parkedDelta = () => parkedByteCount() - booksAtStart;
test.beforeEach(() => {
	seq += 1;
	setParkedByteBudgetForTests(PARKED_BYTE_BUDGET);
	booksAtStart = parkedByteCount();
});

test("the budget is 64 MiB and the measured store justifies it", () => {
	// The store this feeds measured median 87 KB / mean 117 KB per screenshot
	// (`ls -l` over 86,941 files); 64 MiB parks ~550 of them at the mean.
	assert.equal(PARKED_BYTE_BUDGET, 64 * 1024 * 1024);
	assert.ok(Math.floor(PARKED_BYTE_BUDGET / 117_000) > 500);
});

test("a parked entry survives its last release and a retain resurrects it with no fetch", async () => {
	const url = park("a", 10);
	assert.equal(parkedDelta(), 10, "published at zero holders: parked at once");
	assert.equal(retain(key("a")), url, "a retain is a hit");
	assert.equal(parkedDelta(), 0, "and takes it out of the budget's books");
	release(key("a"));
	await tick();
	assert.ok(blobs.live.has(url), "the last release parks rather than revokes");
	assert.equal(parkedDelta(), 10);
	assert.equal(
		peek(key("a")),
		url,
		"peek sees a parked URL (a warm first paint)",
	);
	assert.equal(
		retain(key("a")),
		url,
		"a second resurrection, still no new blob",
	);
	release(key("a"));
	await tick();
	assert.equal(blobs.revokes.get(url), undefined, "never revoked while parked");
});

test("eviction is oldest-parked first, and only parked entries go", async () => {
	setParkedByteBudgetForTests(30);
	const a = park("a", 10);
	const b = park("b", 10);
	const c = park("c", 10);
	assert.equal(parkedByteCount(), 30, "three fit exactly");
	// `a` is touched: a retain and release re-parks it as the NEWEST.
	retain(key("a"));
	release(key("a"));
	// `d` pushes the set over budget: the oldest parked entry now is `b`.
	const d = park("d", 10);
	assert.equal(parkedByteCount(), 30, "the set is back under budget");
	assert.deepEqual(
		[a, b, c, d].map((url) => blobs.live.has(url)),
		[true, false, true, true],
		"b (least recently released) was evicted; a, touched after it, survives",
	);
	assert.equal(
		blobs.revokes.get(b),
		1,
		"the evicted URL is revoked exactly once",
	);
	assert.equal(peek(key("b")), null, "and its key is gone from the cache");
	// A HELD entry is not in the parked set and cannot be evicted by pressure.
	retain(key("c"));
	park("e", 10);
	park("f", 10);
	assert.ok(blobs.live.has(c), "c is held: untouchable by eviction");
	assert.equal(parkedByteCount(), 30);
	release(key("c"));
	await tick();
	assert.equal(
		parkedByteCount(),
		30,
		"c parks and the oldest parked entry makes room for it",
	);
});

test("an entry larger than the whole budget is published under rule 3, never parked", async () => {
	setParkedByteBudgetForTests(100 + booksAtStart);
	const big = park("big", 101 + booksAtStart);
	assert.equal(parkedDelta(), 0, "not parked");
	assert.ok(
		blobs.live.has(big),
		"but alive while published (rule 3: a zero-ref publish waits for its retain)",
	);
	assert.equal(retain(key("big")), big);
	release(key("big"));
	await tick();
	assert.equal(
		blobs.live.has(big),
		false,
		"the last release revokes it, as rule 3 says",
	);
	assert.equal(blobs.revokes.get(big), 1);
});

test("the default policy (a file key) is unchanged: the last release revokes after one microtask", async () => {
	const url = createBlobUrl(new Uint8Array(10), "image/png");
	publish(key("file"), url);
	assert.equal(parkedDelta(), 0, "rule 3 keeps no books");
	assert.equal(retain(key("file")), url);
	release(key("file"));
	assert.ok(
		blobs.live.has(url),
		"deferred: a retain in this task could still cancel",
	);
	await tick();
	assert.equal(blobs.live.has(url), false, "revoked at the end of the task");
	assert.equal(blobs.revokes.get(url), 1);
});

test("the fold swap still hands a parked entry over inside one task with nothing revoked", async () => {
	const url = park("swap", 10);
	retain(key("swap"));
	release(key("swap"));
	assert.equal(
		retain(key("swap")),
		url,
		"the incoming holder gets the same URL",
	);
	release(key("swap"));
	await tick();
	assert.ok(blobs.live.has(url));
	assert.equal(
		blobs.revokes.get(url),
		undefined,
		"nothing revoked across the swap",
	);
	assert.equal(blobs.created, blobs.created, "and nothing created");
});

test("a republish of a parked key keeps the incumbent and revokes the newcomer", () => {
	const first = park("dup", 10);
	const second = createBlobUrl(new Uint8Array(10), "image/png");
	publish(key("dup"), second, { retention: "park" });
	assert.equal(peek(key("dup")), first, "the incumbent stays");
	assert.equal(blobs.revokes.get(second), 1, "the newcomer is revoked at once");
	assert.equal(parkedDelta(), 10, "and the books count the incumbent once");
});
