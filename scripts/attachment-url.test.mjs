import assert from "node:assert/strict";
import { resolve } from "node:path";
import { mock, test } from "node:test";
import { build } from "esbuild";

/*
 * Coverage for the DURABLE image path — `use-attachment-url.ts`.
 *
 * This file exists because of what its absence cost. Round 1 of review found
 * three defects in this PR (two blockers), and all three were on the durable
 * half; a `grep` across `scripts/` for `use-attachment-url` returned nothing.
 * The live path, which the frames and the reducer tests cover, was sound
 * throughout. The lesson is not the two fixes, it is that a refcounted cache of
 * `URL.createObjectURL` handles — where every bug is invisible until memory
 * runs out — had no executable statement of its invariants.
 *
 * ## What is real here and what is substituted
 *
 * REAL: the shipped `use-attachment-url.ts` module, bundled from source. Its
 * module-level `cache` and `inflight` maps, `retain`/`release`/`peek`,
 * `fetchAttachment`/`abandonFetch`, and the effect body are the code under
 * test. Nothing is transcribed — a test that re-implements the semantics it is
 * checking proves only that the author held one idea twice.
 *
 * SUBSTITUTED: React itself, and `desktopMedia`. React is replaced by the
 * ~90-line hook runtime below because this repo has no DOM test environment
 * (no jsdom, no react-test-renderer) and adding one would change the lockfile.
 * The runtime implements exactly the three behaviours these invariants turn on:
 * `useState` with a lazy initializer, `useEffect` with dependency comparison
 * and cleanup ordering, and StrictMode's deliberate DOUBLE-INVOCATION of both.
 * That last one is not a detail — it is the mechanism of the R1 leak, and the
 * app really does mount under `StrictMode` (`main.tsx`).
 *
 * The substitution is stated rather than hidden because it bounds the claim:
 * these tests prove the hook's REFERENCE ACCOUNTING is correct under the mount
 * sequences React performs. They do not prove React performs those sequences.
 * QA's Q-16 covers that end — 10 session-switch cycles in the real app, blob
 * `created:1 revoked:0 live:1`, flat.
 */

// ---------------------------------------------------------------- fixtures

/**
 * Blob handles the module creates, so a leak is a countable fact.
 *
 * `revokes` counts per URL, because the parked cache (see `evictEverything`)
 * is module-wide and an eviction in one test may revoke an entry an EARLIER
 * test parked: a bare revoke total is not this test's number, while "this
 * URL was revoked exactly once" always is.
 */
const blobs = { created: 0, revoked: 0, live: new Set(), revokes: new Map() };
let nextBlobId = 0;
globalThis.URL = {
	createObjectURL: () => {
		const url = `blob:test/${nextBlobId++}`;
		blobs.created += 1;
		blobs.live.add(url);
		return url;
	},
	revokeObjectURL: (url) => {
		blobs.revoked += 1;
		blobs.revokes.set(url, (blobs.revokes.get(url) ?? 0) + 1);
		blobs.live.delete(url);
	},
};
globalThis.Blob = class Blob {
	constructor(parts, options) {
		this.parts = parts;
		// `type` is what `fetchAttachmentBlob` hands the clipboard / save dialog.
		this.type = options?.type ?? "";
	}
	get size() {
		return this.parts.reduce((sum, part) => sum + (part.byteLength ?? 0), 0);
	}
};

/** Pending `desktopMedia` calls, resolved by hand so mid-flight races are exact. */
const requests = [];
globalThis.__desktopMedia = (request) =>
	new Promise((resolve) => {
		requests.push({ request, resolve });
	});

function settleLast(mimeType = "image/png") {
	const pending = requests.pop();
	pending.resolve({ kind: "bytes", data: new Uint8Array([1]), mimeType });
	return pending;
}

// ------------------------------------------------------------ hook runtime

/**
 * The minimal React the hook needs. `strict` double-invokes the render body
 * (and therefore every `useState` initializer) and double-invokes effects as
 * mount/cleanup/mount, which is what `React.StrictMode` does in development.
 */
let current = null;

function useState(initial) {
	const instance = current;
	const slot = instance.hookIndex++;
	if (!(slot in instance.states)) {
		instance.states[slot] = typeof initial === "function" ? initial() : initial;
	} else if (instance.probing && typeof initial === "function") {
		// StrictMode's second pass re-runs the initializer and DISCARDS the
		// result. An initializer with a side effect therefore lands twice, which
		// is exactly the leak this file exists to pin.
		initial();
	}
	const setState = (value) => {
		const next =
			typeof value === "function" ? value(instance.states[slot]) : value;
		if (Object.is(next, instance.states[slot])) return;
		instance.states[slot] = next;
		if (!instance.unmounted) instance.render();
	};
	return [instance.states[slot], setState];
}

function useEffect(fn, deps) {
	const instance = current;
	const slot = instance.hookIndex++;
	if (instance.probing) return;
	const previous = instance.effects[slot];
	const changed =
		!previous ||
		!deps ||
		!previous.deps ||
		deps.length !== previous.deps.length ||
		deps.some((dep, i) => !Object.is(dep, previous.deps[i]));
	instance.effects[slot] = { fn, deps, cleanup: previous?.cleanup };
	if (changed) instance.pending.push(slot);
}

function mount(hook, props, { strict = false } = {}) {
	const instance = {
		states: [],
		effects: [],
		pending: [],
		hookIndex: 0,
		unmounted: false,
		probing: false,
		props,
		value: undefined,
	};
	instance.render = () => {
		const previous = current;
		current = instance;
		instance.hookIndex = 0;
		instance.pending = [];
		instance.value = hook(instance.props);
		if (strict) {
			// The double render. State slots are already committed, so only the
			// initializers re-run — React's own behaviour.
			instance.probing = true;
			instance.hookIndex = 0;
			hook(instance.props);
			instance.probing = false;
		}
		current = previous;
		for (const slot of instance.pending) {
			const effect = instance.effects[slot];
			effect.cleanup?.();
			effect.cleanup = effect.fn() ?? undefined;
			if (strict) {
				// StrictMode mounts, tears down, and mounts again. A cleanup that
				// does not undo its own setup shows up here.
				effect.cleanup?.();
				effect.cleanup = effect.fn() ?? undefined;
			}
		}
	};
	instance.unmount = () => {
		instance.unmounted = true;
		for (const effect of instance.effects) effect?.cleanup?.();
	};
	instance.render();
	return instance;
}

// ------------------------------------------------------------------ bundle

const bundle = await build({
	stdin: {
		contents: [
			'export { useAttachmentUrl, fetchAttachmentBlob, AttachmentGoneError, AttachmentOwnerUnreachableError, ATTACHMENT_RETRY_DELAYS_MS } from "./src/renderer/src/features/chat/canonical/use-attachment-url";',
			'export { setParkedByteBudgetForTests, parkedByteCount, PARKED_BYTE_BUDGET } from "./src/renderer/src/shared/lib/blob-url-cache";',
			'export { useWaveform } from "./src/renderer/src/features/chat/canonical/use-waveform";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	plugins: [
		{
			name: "hook-runtime",
			setup(builder) {
				builder.onResolve({ filter: /^react$/ }, () => ({
					path: "react",
					namespace: "fixture",
				}));
				builder.onResolve(
					{ filter: /@shared\/api\/local-operator\/desktop-api/ },
					() => ({ path: "media", namespace: "fixture" }),
				);
				/*
				 * REAL, not stubbed: the shared refcounted blob cache the hook now imports
				 * (the discipline used to live in this module, and the canvas viewers need
				 * the same one). Bundling the shipped module is what keeps these tests
				 * honest about the reference accounting they exist to pin.
				 */
				builder.onResolve({ filter: /^@shared\/lib\/blob-url-cache$/ }, () => ({
					path: resolve(
						process.cwd(),
						"src/renderer/src/shared/lib/blob-url-cache.ts",
					),
				}));
				builder.onLoad({ filter: /^react$/, namespace: "fixture" }, () => ({
					contents:
						"export const useState = (...a) => globalThis.__useState(...a);" +
						"export const useEffect = (...a) => globalThis.__useEffect(...a);",
					loader: "js",
				}));
				builder.onLoad({ filter: /^media$/, namespace: "fixture" }, () => ({
					contents:
						"export const desktopMedia = request => globalThis.__desktopMedia(request);",
					loader: "js",
				}));
			},
		},
	],
});
globalThis.__useState = useState;
globalThis.__useEffect = useEffect;
const {
	useAttachmentUrl,
	fetchAttachmentBlob,
	AttachmentGoneError,
	AttachmentOwnerUnreachableError,
	ATTACHMENT_RETRY_DELAYS_MS,
	useWaveform,
	setParkedByteBudgetForTests,
	parkedByteCount,
	PARKED_BYTE_BUDGET,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/*
 * Every assertion below reads the BLOB LEDGER rather than the module's private
 * maps. That is deliberate and it is the stronger test: a refcount is an
 * implementation detail, while "a blob whose last holder is gone was revoked"
 * is the property the file promises and the one whose violation costs the user
 * memory. It also survives a rewrite of the accounting, which is exactly when
 * these invariants matter most.
 *
 * The module holds its cache module-wide and offers no reset, so each test
 * works in a fresh digest namespace instead of clearing it.
 */
let namespace = 0;
function reset() {
	namespace += 1;
	requests.length = 0;
	blobs.created = 0;
	blobs.revoked = 0;
	blobs.live.clear();
}

/** A fresh digest, so a module-wide cache cannot leak state between tests. */
const digestFor = (seed) =>
	`${namespace}`.padStart(4, "0") + `${seed}`.padStart(28, "0");

/**
 * THE PARKED CACHE CHANGES WHAT "THE LAST HOLDER LEAVING" PROVES.
 *
 * A transcript digest's bytes are published PARKED (blob-url-cache rule 4):
 * the last release keeps the URL inside a byte budget instead of revoking it,
 * because the row that scrolled away is the row that comes back, and every
 * re-mount used to pay the whole IPC -> main -> HTTP -> daemon trip again.
 * So "no blob outlives its last holder" is no longer the invariant; "a blob
 * whose last holder has gone is EVICTABLE, and a budget pressure revokes it
 * exactly once" is. The refcount bugs these tests pin (a ratcheted reference,
 * a phantom StrictMode retain, a stranger's record decremented) all show up
 * the same way under the new rule: the entry never reaches zero holders, so it
 * never parks and can never be evicted. `evictEverything` is the probe: it
 * drops the budget to nothing and publishes one more parked entry, which
 * forces every parked entry out - and only parked entries.
 */
function evictEverything() {
	// Every fixture blob is ONE byte (`settleLast`), so a one-byte budget holds
	// exactly the newest parked entry: publishing the probe evicts everything
	// parked before it. (A zero budget would admit nothing and run no pass: an
	// entry over the whole budget is published under rule 3.) Publishing goes
	// through the hook - a fresh digest, mounted, settled, unmounted - so the
	// test never reaches into the module.
	setParkedByteBudgetForTests(1);
	const probe = mountImage(durable(digestFor(999)));
	settleLast();
	return tick().then(() => {
		probe.unmount();
		setParkedByteBudgetForTests(PARKED_BYTE_BUDGET);
		// The probe's own blob is the one entry the budget keeps, so after this
		// `blobs.live` is exactly `{probeUrl}` when everything else was
		// evictable.
		return probe.value.url;
	});
}

/** The live set minus the probe's own blob: what a test expects to be empty. */
const liveBesides = (probeUrl) => [...blobs.live].filter((u) => u !== probeUrl);

const durable = (digest) => ({
	id: "r:0",
	data: null,
	attachment: digest,
	mimeType: "image/png",
});

/**
 * Mount the hook for one image, exactly as `CanonicalImage` does.
 *
 * The scope is a parameter because it is what selects the OP: a child's
 * conversation resolves its digests through the child-scoped route, and a test
 * that could only express the parent scope could not tell the two apart.
 */
const mountImage = (
	image,
	options,
	scope = { sessionId: "8ca681d7aa73", childId: null },
) =>
	mount(
		({ image: img, scope: imageScope }) => useAttachmentUrl(img, imageScope),
		{ image, scope },
		options,
	);

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** A turn of the event loop that survives mocked timers (`setImmediate`). */
const flush = () => new Promise((resolve) => setImmediate(resolve));

// ------------------------------------------------------------------- tests

test("a warm mount does not ratchet the refcount (R1)", async () => {
	reset();
	const digest = digestFor(1);
	// One holder keeps the entry warm for everyone after it.
	const holder = mountImage(durable(digest));
	settleLast();
	await tick();
	assert.equal(
		holder.value.state,
		"ready",
		"the holder resolved through the cache",
	);
	const url = holder.value.url;
	assert.equal(blobs.live.size, 1, "the holder is showing one blob");

	// Five scroll-throughs of an already-cached screenshot. Each mount finds the
	// entry warm; each unmount must give back exactly what it took.
	for (let i = 0; i < 5; i++) {
		const row = mountImage(durable(digest));
		assert.equal(
			row.value.url,
			url,
			"a warm mount paints on its first frame rather than flashing empty",
		);
		row.unmount();
	}
	assert.equal(requests.length, 0, "a cached digest is never refetched");
	assert.equal(blobs.revoked, 0, "and a warm cycle revokes nothing early");

	// The whole point: the holder is now the ONLY holder again, so its unmount
	// must drop the count to zero. Before the fix the initializer had added one
	// ref per warm mount (refs=6) and this blob lived forever. At zero the entry
	// is PARKED (rule 4), not revoked - the URL survives for the next mount -
	// and the proof that the count really reached zero is that budget pressure
	// can evict it: a ratcheted entry would survive this.
	holder.unmount();
	await tick();
	assert.equal(blobs.live.size, 1, "the blob is parked, not revoked");
	assert.equal(blobs.revoked, 0, "nothing revoked at the last release");
	const back = mountImage(durable(digest));
	assert.equal(back.value.url, url, "a parked digest paints with no fetch");
	assert.equal(requests.length, 0, "and issues no request");
	back.unmount();
	await evictEverything();
	assert.equal(
		blobs.live.has(url),
		false,
		"five warm cycles net zero — evictable, where the pre-fix code stranded this blob at refs=5",
	);
	assert.equal(blobs.revokes.get(url), 1, "the blob is revoked exactly once");
});

test("a handover inside one task re-reads nothing and creates nothing (M1/Q1)", async () => {
	reset();
	const digest = digestFor(6);
	/*
	 * The fold swap, in miniature: the outgoing holder unmounts and the next one
	 * mounts before the task yields, which is one React commit's effect flush
	 * (`trace-fold.tsx` / `turn-summary.tsx` hand the strip to the rows in
	 * exactly this order). The deferred release must cancel and hand the blob
	 * over - one read, one blob - where the synchronous revoke it replaces
	 * meant a second IPC read of bytes that were on screen a moment ago
	 * (agent review round 1, M1; QA's Q1: one digest, three reads across
	 * condense -> open -> close).
	 */
	const first = mountImage(durable(digest));
	settleLast();
	await tick();
	assert.equal(requests.length, 0, "the first holder's read is done");
	const url = first.value.url;

	first.unmount();
	const second = mountImage(durable(digest));
	assert.equal(
		second.value.url,
		url,
		"the next holder paints the SAME blob on its first frame",
	);
	await tick();
	assert.equal(requests.length, 0, "the handover re-read nothing");
	assert.equal(blobs.created, 1, "and created no second blob");
	assert.equal(blobs.revoked, 0, "nothing was revoked in the handover");

	second.unmount();
	await tick();
	assert.equal(blobs.revoked, 0, "the last holder leaving parks (rule 4)");
	assert.equal(blobs.live.size, 1, "so the blob is kept for the next holder");
	await evictEverything();
	assert.equal(blobs.live.has(url), false, "and it is evictable");
});

test("StrictMode's double-invoked initializer takes no reference (R1)", async () => {
	reset();
	const digest = digestFor(2);
	const holder = mountImage(durable(digest));
	settleLast();
	await tick();

	// The app mounts under StrictMode (`main.tsx`), so the initializer runs twice
	// and the effect mounts/cleans/mounts. A `retain()` in the initializer added
	// a phantom reference here that no unmount could ever pay back.
	const strict = mountImage(durable(digest), { strict: true });
	assert.equal(
		strict.value.url,
		holder.value.url,
		"it paints the cached picture",
	);
	strict.unmount();
	assert.equal(
		blobs.live.size,
		1,
		"the StrictMode mount gave back everything it took",
	);

	holder.unmount();
	await tick();
	const url = holder.value.url;
	assert.equal(blobs.live.has(url), true, "parked, not revoked, at zero");
	await evictEverything();
	assert.equal(
		blobs.live.has(url),
		false,
		"and evictable: a phantom StrictMode reference would have pinned it",
	);
});

test("a fetch landing after its requester left is parked, never stranded (R2)", async () => {
	reset();
	// Fast scrolling: twenty distinct screenshots pass through the viewport and
	// every row unmounts before its bytes arrive.
	const rows = [];
	for (let i = 0; i < 20; i++) rows.push(mountImage(durable(digestFor(i))));
	assert.equal(requests.length, 20, "twenty requests are in flight");
	for (const row of rows) row.unmount();
	// The bytes land with nobody waiting.
	while (requests.length) settleLast();
	await tick();

	// Fast scrolling is the motion that brings the row back, so the bytes are
	// KEPT - parked under the budget - rather than revoked. The pre-fix code
	// stranded 20 at refs:0 with no holder able to release them; the difference
	// between stranded and parked is that parked is bounded and evictable.
	assert.equal(blobs.live.size, 20, "the twenty blobs are parked");
	const urls = [...blobs.live];
	assert.ok(parkedByteCount() > 0, "and the budget's books carry them");
	const back = mountImage(durable(digestFor(3)));
	assert.ok(
		back.value.url?.startsWith("blob:"),
		"a row coming back paints at once",
	);
	assert.equal(requests.length, 0, "with no request");
	back.unmount();
	const probeUrl = await evictEverything();
	assert.deepEqual(
		liveBesides(probeUrl),
		[],
		"every parked blob is evictable - nothing is stranded",
	);
	assert.ok(
		urls.every((url) => blobs.revokes.get(url) === 1),
		"and each is revoked exactly once",
	);
});

test("a requester that stays gets its bytes even when others leave (R2)", async () => {
	reset();
	const digest = digestFor(3);
	// The dedup case: three rows want the same digest, two give up, one waits.
	const a = mountImage(durable(digest));
	const b = mountImage(durable(digest));
	const c = mountImage(durable(digest));
	assert.equal(requests.length, 1, "N mounts collapse to one request");
	a.unmount();
	b.unmount();
	settleLast();
	await tick();

	assert.ok(c.value.url?.startsWith("blob:"), "the survivor is handed its URL");
	assert.equal(blobs.live.size, 1, "the blob it is showing is alive");
	c.unmount();
	await tick();
	assert.equal(blobs.live.size, 1, "and is parked when it leaves");
	const probeUrl = await evictEverything();
	assert.deepEqual(
		liveBesides(probeUrl),
		[],
		"evictable: the two leavers took no reference",
	);
});

test("a departed row does not starve one still waiting on the same digest (R1/r2)", async () => {
	reset();
	const digest = digestFor(5);
	// `inflight` is keyed by DIGEST, not by fetch attempt, so a mount whose own
	// fetch already finished and deleted its record must not decrement the NEXT
	// record for that digest — one it never joined. The trigger is ordinary: a
	// definitive refusal resolves `null` without throwing (`desktop-media.ts`
	// returns `{kind:"error", status}`), leaving the row mounted on
	// `BrokenAttachment` while a later row retries the same digest. It is a 409
	// rather than a 404 because a 404 is now REMEMBERED (D1-3: the second row
	// would paint the receipt and ask nothing, which "a 404 is remembered" pins
	// below); a 409 is the definitive refusal that is not kept, so the second
	// row asks again - the shape this test needs.
	const stale = mountImage(durable(digest));
	requests.pop().resolve({ kind: "error", status: 409, message: "gone" });
	await tick();
	assert.equal(
		stale.value.state,
		"missing",
		"the first row is left on the unavailable receipt",
	);

	// A second row asks for the same digest and gets a FRESH inflight record.
	const waiting = mountImage(durable(digest));
	assert.equal(requests.length, 1, "the retry is a new request, not a join");

	// The first row scrolls out of the 60-row window. Its cleanup must not
	// touch the record it never incremented.
	stale.unmount();
	settleLast();
	await tick();

	assert.ok(
		waiting.value.url?.startsWith("blob:"),
		"the row still on screen is handed the bytes that arrived for it",
	);
	assert.equal(
		blobs.live.size,
		1,
		"and they are not revoked out from under it",
	);
	waiting.unmount();
	await tick();
	assert.equal(blobs.live.size, 1, "the last holder leaving parks");
	const probeUrl = await evictEverything();
	assert.deepEqual(
		liveBesides(probeUrl),
		[],
		"and the parked blob is evictable",
	);
});

test("an inline image never touches the cache or the network", () => {
	reset();
	const row = mountImage({
		id: "r:0",
		data: "aGVsbG8=",
		attachment: null,
		mimeType: "image/png",
	});
	assert.equal(row.value.url, "data:image/png;base64,aGVsbG8=");
	assert.equal(requests.length, 0, "a live image is already in memory");
	assert.equal(blobs.created, 0, "and needs no blob");
	row.unmount();
});

test("a 404 reports `missing` rather than throwing", async () => {
	reset();
	const row = mountImage(durable(digestFor(4)));
	requests.pop().resolve({ kind: "error", status: 404, message: "gone" });
	await tick();
	assert.equal(
		row.value.state,
		"missing",
		"the view renders the unavailable receipt from this",
	);
	assert.equal(blobs.created, 0, "a failure creates no blob");
	row.unmount();
});

test("a status-less or 5xx refusal is transient: the box stays reserved and the attempt is repeated", async (t) => {
	/*
	 * The operator's report: "first a message that images failed, then an empty
	 * square, then the image". Main answers 503 `noCredential` before the claim
	 * lands on app start and on every daemon attach, and 503 `transportFailed`
	 * while the daemon restarts; the relay throwing is a `null` status. None of
	 * those is a fact about the bytes, and painting the receipt for them branded
	 * a picture that the next attempt would show. The row keeps the reserved box
	 * through the backoff and ends on Retry - never on the receipt.
	 */
	reset();
	mock.timers.enable({ apis: ["setTimeout"] });
	t.after(() => mock.timers.reset());
	for (const refusal of [
		{ kind: "error", message: "relay threw" },
		{ kind: "error", status: 503, code: "no_credential" },
		{ kind: "error", status: 502 },
	]) {
		const row = mountImage(durable(digestFor(40 + (refusal.status ?? 0))));
		requests.pop().resolve(refusal);
		await flush();
		assert.equal(
			row.value.state,
			"resolving",
			`${JSON.stringify(refusal)}: the box stays reserved`,
		);
		assert.equal(
			row.value.pending,
			false,
			"and the wait is the quiet one: no device is named for a local transient",
		);
		mock.timers.tick(ATTACHMENT_RETRY_DELAYS_MS[0]);
		assert.equal(requests.length, 1, "the attempt is repeated on the schedule");
		settleLast();
		await flush();
		assert.equal(row.value.state, "ready", "and the picture lands");
		row.unmount();
	}
	// Exhausting the schedule on a transient ends on Retry, never on the receipt.
	const stuck = mountImage(durable(digestFor(49)));
	for (const delay of [...ATTACHMENT_RETRY_DELAYS_MS, null]) {
		requests.pop().resolve({ kind: "error", status: 503 });
		await flush();
		if (delay === null) break;
		assert.equal(stuck.value.state, "resolving");
		mock.timers.tick(delay);
	}
	assert.equal(stuck.value.state, "retryable", "Retry, not the receipt");
	stuck.unmount();
});

test("a child's row fetches through the child-scoped op, with both ids", async () => {
	// The reader's rows belong to a CHILD conversation: its digests live in the
	// same store but the parent's route refuses them (a child session is not a
	// user session), so the op and both identifiers are the whole claim. Pinning
	// the op name matters more than it looks: main maps it to a path, and a
	// renderer that asked for the parent's op would be refused at runtime with
	// no test failing.
	reset();
	const digest = digestFor(5);
	const row = mountImage(durable(digest), undefined, {
		sessionId: "8ca681d7aa73",
		childId: "e571dc19fa5a",
	});
	assert.equal(requests.length, 1, "one fetch for the mount");
	assert.deepEqual(requests[0].request, {
		op: "subagents.attachment",
		sessionId: "8ca681d7aa73",
		childId: "e571dc19fa5a",
		digest,
	});
	settleLast();
	await tick();
	assert.equal(row.value.state, "ready", "and the picture paints");
	row.unmount();
});

test("a cold digest is `resolving` before it is `missing`, so a caller can reserve the box", async () => {
	/*
	 * Agent review round 1, P3. The hook used to answer `null` for "still
	 * resolving" and "failed" alike, so the condensed group's tile painted the
	 * unavailable receipt and swapped to a picture a frame later - in the one
	 * surface whose whole point is that the artifact is on screen. The cold path
	 * is the NORMAL path there (a collapsed fold unmounts the rows that would have
	 * warmed the cache), which is why the first paint is the state that matters.
	 */
	reset();
	const row = mountImage(durable(digestFor(8)));
	assert.equal(
		row.value.state,
		"resolving",
		"the first paint says the bytes are coming rather than that they are gone",
	);
	assert.equal(requests.length, 1, "and a fetch is what it is waiting on");
	settleLast();
	await tick();
	assert.equal(row.value.state, "ready", "and it settles to the URL");
	row.unmount();
});

test("a digest whose attempt came back 404 is `missing`, and that is the only path to it", async () => {
	reset();
	const row = mountImage(durable(digestFor(9)));
	assert.equal(row.value.state, "resolving", "not missing before the attempt");
	requests.pop().resolve({ kind: "error", status: 404, message: "gone" });
	await tick();
	assert.equal(
		row.value.state,
		"missing",
		"the receipt is for an attempt that came back empty",
	);
	row.unmount();
});

test("the parent's rows keep the parent-scoped op", async () => {
	reset();
	const digest = digestFor(6);
	const row = mountImage(durable(digest));
	assert.deepEqual(requests[0].request, {
		op: "sessions.attachment",
		sessionId: "8ca681d7aa73",
		digest,
	});
	requests.pop().resolve({ kind: "error", message: "gone" });
	await tick();
	row.unmount();
});

test("a null scope issues no request and keeps the box reserved - it is 'not yet', never 'absent'", async () => {
	/*
	 * The transcript derives its scope from the live `frontend`, which is null
	 * until the stream's first snapshot and through every reconnect gap, while
	 * the rows are already on screen. Answering `missing` here painted the
	 * unavailable receipt on every durable picture for that render and swapped
	 * it for the reserved box a snapshot later - the operator's "first a message
	 * that images failed". Nothing is known about the bytes without a scope, and
	 * the only honest paint for "unknown" is the reserved box. (The run panel's
	 * null-scope case - no capability - lands on the same box, not on a claim.)
	 */
	reset();
	const row = mountImage(durable(digestFor(7)), undefined, null);
	await tick();
	assert.equal(requests.length, 0, "no request without a scope");
	assert.equal(
		row.value.state,
		"resolving",
		"the box is reserved, not the receipt",
	);
	// The scope arriving resolves the row through the ordinary fetch.
	row.props = {
		...row.props,
		scope: { sessionId: "8ca681d7aa73", childId: null },
	};
	row.render();
	assert.equal(requests.length, 1, "the scope landing issues the request");
	settleLast();
	await tick();
	assert.equal(
		row.value.state,
		"ready",
		"and the picture lands without a receipt in between",
	);
	row.unmount();
});

/*
 * `fetchAttachmentBlob`: the bytes a row's `Copy image` / `Save as...` act on,
 * fetched on demand because a Files row does not paint every picture. Agent review
 * R1-5 named this seam as testable and untested. The two failure classes matter
 * because the toast says different things for them (UX U3): a 404 is "no longer in
 * the session", anything else is the relay failing and a retry may clear it.
 */
test("fetchAttachmentBlob returns the bytes as a typed Blob and holds no cache entry", async () => {
	reset();
	const digest = digestFor(20);
	const pending = fetchAttachmentBlob(
		{ sessionId: "8ca681d7aa73", childId: null },
		digest,
	);
	assert.deepEqual(requests[0].request, {
		op: "sessions.attachment",
		sessionId: "8ca681d7aa73",
		digest,
	});
	settleLast("video/mp4");
	const blob = await pending;
	assert.equal(blob.type, "video/mp4");
	assert.equal(blob.size, 1);
	assert.equal(
		blobs.created,
		0,
		"a one-shot action publishes no URL into the refcounted cache",
	);
});

test("fetchAttachmentBlob: a 404 is AttachmentGoneError, any other failure is a plain retryable error", async () => {
	reset();
	const gone = fetchAttachmentBlob(
		{ sessionId: "s", childId: null },
		digestFor(21),
	);
	requests.pop().resolve({ kind: "error", status: 404, detail: "gone" });
	await assert.rejects(gone, (error) => error instanceof AttachmentGoneError);
	const blip = fetchAttachmentBlob(
		{ sessionId: "s", childId: null },
		digestFor(22),
	);
	requests.pop().resolve({ kind: "error", status: 502, detail: "relay" });
	await assert.rejects(
		blip,
		(error) =>
			!(error instanceof AttachmentGoneError) &&
			/right now/.test(error.message),
	);
});

test("fetchAttachmentBlob uses the child-scoped op when a child id is given", async () => {
	reset();
	const digest = digestFor(23);
	const pending = fetchAttachmentBlob(
		{ sessionId: "s", childId: "c1" },
		digest,
	);
	assert.deepEqual(requests[0].request, {
		op: "subagents.attachment",
		sessionId: "s",
		childId: "c1",
		digest,
	});
	settleLast();
	await pending;
});

// ------------------------------------------------- peer-held digests (504)
/*
 * docs/design/remote-files-parity.md §1 (core) and its UI acceptance: a
 * peer-held digest whose owner is unreachable or still transferring answers
 * 504, which is RETRYABLE (2, 4, 8, 16 s; five attempts) and then a
 * click-to-retry state; 404/409 stay `missing`; and no failure is ever cached,
 * so the next mount asks again. Timers are node's mock clock: the backoff is
 * real `setTimeout` in the hook, advanced here by exact milliseconds.
 */
const refuse = (status) =>
	requests.pop().resolve({ kind: "error", status, detail: "refused" });

test("a 504 is retried on 2/4/8/16 s for five attempts, then `retryable`", async (t) => {
	reset();
	mock.timers.enable({ apis: ["setTimeout"] });
	t.after(() => mock.timers.reset());
	assert.deepEqual([...ATTACHMENT_RETRY_DELAYS_MS], [2000, 4000, 8000, 16000]);
	const row = mountImage(durable(digestFor(40)));
	let attempts = 0;
	for (const delay of [...ATTACHMENT_RETRY_DELAYS_MS, null]) {
		assert.equal(requests.length, 1, `attempt ${attempts + 1} is on the wire`);
		attempts += 1;
		refuse(504);
		await flush();
		if (delay === null) break;
		assert.equal(
			row.value.state,
			"resolving",
			"between attempts the box stays reserved",
		);
		mock.timers.tick(delay - 1);
		await flush();
		assert.equal(requests.length, 0, `no attempt before ${delay} ms`);
		mock.timers.tick(1);
		await flush();
	}
	assert.equal(attempts, 5, "five attempts in all");
	assert.equal(row.value.state, "retryable", "then the click-to-retry state");
	mock.timers.tick(60_000);
	await flush();
	assert.equal(requests.length, 0, "and nothing polls after the last attempt");
	assert.equal(blobs.created, 0, "no failure creates (or caches) a blob");
	// The click starts a fresh cycle.
	row.value.retry();
	await flush();
	assert.equal(requests.length, 1, "retry() asks the relay again at once");
	assert.equal(row.value.state, "resolving");
	settleLast();
	await flush();
	assert.equal(row.value.state, "ready", "and a later answer paints");
	row.unmount();
});

/*
 * UX round 1, U1-1: the 30 s backoff painted a bare, unlabelled box, and a
 * Retry click turned back into that box. `pending` is the caller's cue to
 * paint "Fetching from <device>…" instead: false on a cold first attempt
 * (a frame, not seconds), true from the first 504, and true from the first
 * frame of a Retry cycle.
 */
test("a slow owner is `pending` from the first 504, and a Retry starts pending (U1-1)", async (t) => {
	reset();
	mock.timers.enable({ apis: ["setTimeout"] });
	t.after(() => mock.timers.reset());
	const row = mountImage(durable(digestFor(45)));
	assert.equal(row.value.state, "resolving");
	assert.ok(!row.value.pending, "a cold first attempt is the plain reserve");
	refuse(504);
	await flush();
	assert.equal(row.value.state, "resolving");
	assert.equal(row.value.pending, true, "after a 504 the wait is labelled");
	for (const delay of ATTACHMENT_RETRY_DELAYS_MS) {
		mock.timers.tick(delay);
		await flush();
		refuse(504);
		await flush();
	}
	assert.equal(row.value.state, "retryable");
	row.value.retry();
	await flush();
	assert.equal(row.value.state, "resolving");
	assert.equal(
		row.value.pending,
		true,
		"the Retry click never shows an empty box",
	);
	settleLast();
	await flush();
	assert.equal(row.value.state, "ready");
	row.unmount();
});

test("a 409 (the owner refused) is `missing` at once and never retried", async (t) => {
	reset();
	mock.timers.enable({ apis: ["setTimeout"] });
	t.after(() => mock.timers.reset());
	const row = mountImage(durable(digestFor(41)));
	refuse(409);
	await flush();
	assert.equal(row.value.state, "missing");
	mock.timers.tick(60_000);
	await flush();
	assert.equal(
		requests.length,
		0,
		"no retry is scheduled for a permanent answer",
	);
	row.unmount();
	// Nothing was cached: the next mount of the same digest asks again.
	const again = mountImage(durable(digestFor(41)));
	assert.equal(requests.length, 1, "a failure is never cached module-wide");
	again.unmount();
});

test("a 404 stays `missing` too", async () => {
	reset();
	const row = mountImage(durable(digestFor(42)));
	refuse(404);
	await flush();
	assert.equal(row.value.state, "missing");
	row.unmount();
});

/*
 * D1-3 (design review round 1 of the image-load change): a digest the store has
 * answered 404 for reserved a 240px box on every re-open and collapsed it to the
 * receipt ~860 ms later, moving everything below it. The miss is remembered per
 * scope and digest, so the receipt is the FIRST paint of every later mount.
 */
test("a 404 is remembered: a remount paints `missing` on its first render and asks nothing (D1-3)", async () => {
	reset();
	const digest = digestFor(43);
	const first = mountImage(durable(digest));
	assert.equal(first.value.state, "resolving", "nothing is known yet");
	refuse(404);
	await flush();
	assert.equal(first.value.state, "missing");
	first.unmount();
	const again = mountImage(durable(digest), { strict: true });
	assert.equal(
		again.value.state,
		"missing",
		"the receipt on the first render - no reserved box to collapse",
	);
	await flush();
	assert.equal(requests.length, 0, "and the store is not asked again");
	again.unmount();
});

test("a remembered 404 is scoped: another conversation still asks (D1-3)", async () => {
	reset();
	const digest = digestFor(44);
	const first = mountImage(durable(digest));
	refuse(404);
	await flush();
	first.unmount();
	const elsewhere = mountImage(durable(digest), undefined, {
		sessionId: "0f1e2d3c4b5a",
		childId: null,
	});
	assert.equal(
		elsewhere.value.state,
		"resolving",
		"one conversation's 404 is not a fact about another's store",
	);
	assert.equal(requests.length, 1, "so it is asked");
	refuse(404);
	await flush();
	elsewhere.unmount();
});

test("a remembered 404 reaches a mount whose scope arrives after its first render (D1-3)", async () => {
	reset();
	const digest = digestFor(45);
	const first = mountImage(durable(digest));
	refuse(404);
	await flush();
	first.unmount();
	// The transcript's first render has no scope (null until the stream's first
	// snapshot); the seed cannot know the miss, so the effect that sees the
	// scope must answer it instead - still with no request.
	const row = mountImage(durable(digest), undefined, null);
	assert.equal(row.value.state, "resolving", "unknown without a scope");
	row.props = {
		...row.props,
		scope: { sessionId: "8ca681d7aa73", childId: null },
	};
	row.render();
	await flush();
	assert.equal(
		row.value.state,
		"missing",
		"the scope landing paints the receipt",
	);
	assert.equal(requests.length, 0, "with no request");
	row.unmount();
});

test("a remembered 404 is forgotten when the digest's bytes land (D1-3)", async () => {
	reset();
	const digest = digestFor(46);
	const first = mountImage(durable(digest));
	refuse(404);
	await flush();
	first.unmount();
	// The bytes arrive through another conversation (the same content-addressed
	// digest, referenced from a second transcript).
	const other = mountImage(durable(digest), undefined, {
		sessionId: "0f1e2d3c4b5a",
		childId: null,
	});
	settleLast();
	await flush();
	assert.ok(other.value.url?.startsWith("blob:"));
	// Back in the first conversation the digest is a parked hit, not a receipt:
	// the miss was cleared, and the cache already has the bytes.
	const again = mountImage(durable(digest));
	assert.equal(
		again.value.state,
		"ready",
		"a success anywhere clears the miss",
	);
	assert.equal(requests.length, 0);
	other.unmount();
	again.unmount();
});

test("a 409 is `missing` for the mount that received it but is NOT remembered (Q1-4's ruling)", async () => {
	/*
	 * `isDefinitiveRefusal` admits 409 so the receipt is painted, but a 409 is a
	 * peer owner refusing THIS time (`attachment_on_peer`, an offline replica),
	 * not the store saying the digest does not exist. Keeping it would leave a
	 * picture that came back on its receipt for the app's lifetime, which is the
	 * defect `use-waveform.ts` fixed for the same status (QA round 1, Q1-4).
	 */
	reset();
	const digest = digestFor(47);
	const first = mountImage(durable(digest));
	refuse(409);
	await flush();
	assert.equal(first.value.state, "missing", "the receipt for this mount");
	first.unmount();
	const again = mountImage(durable(digest));
	assert.equal(again.value.state, "resolving", "not remembered");
	assert.equal(requests.length, 1, "the remount asks again");
	settleLast();
	await flush();
	assert.equal(
		again.value.state,
		"ready",
		"and the bytes that came back paint",
	);
	again.unmount();
});

test("bytes evicted between publish and the row's retain are fetched again, never a stranded box (R1-3b)", async () => {
	/*
	 * `fetchAttachment` publishes the URL parked, then the row's `.then` retains
	 * it two microtasks later. A budget sweep in that window - more than the
	 * whole budget of other zero-holder publishes landing in the same burst -
	 * evicts it, `retain` answers `null`, and the row used to paint that `null`:
	 * a reserved box forever, with no further attempt and no Retry. The honest
	 * answer is another attempt, on the same backoff index.
	 */
	reset();
	// Every fixture blob is ONE byte; a two-byte budget parks two, so a burst of
	// three zero-holder publishes landing together evicts the oldest of them.
	setParkedByteBudgetForTests(2);
	try {
		const digest = digestFor(48);
		const row = mountImage(durable(digest));
		assert.equal(requests.length, 1);
		// Two OTHER digests whose rows already left: their bytes land in the same
		// burst and are published parked with nobody to retain them.
		const goneA = mountImage(durable(digestFor(49)));
		const goneB = mountImage(durable(digestFor(50)));
		goneA.unmount();
		goneB.unmount();
		// Settle the row's fetch FIRST (oldest parked), then the two strangers,
		// all before any microtask runs: the sweep then takes the row's entry
		// before its `.then` can retain it.
		const [ours, a, b] = requests.splice(0, 3);
		ours.resolve({
			kind: "bytes",
			data: new Uint8Array([1]),
			mimeType: "image/png",
		});
		a.resolve({
			kind: "bytes",
			data: new Uint8Array([1]),
			mimeType: "image/png",
		});
		b.resolve({
			kind: "bytes",
			data: new Uint8Array([1]),
			mimeType: "image/png",
		});
		await flush();
		assert.equal(blobs.created, 3, "three publishes landed");
		assert.equal(
			requests.length,
			1,
			"the row's entry was swept before its retain: it asks again rather than painting null",
		);
		assert.equal(
			row.value.state,
			"resolving",
			"still the reserved box, never a receipt",
		);
		settleLast();
		await flush();
		assert.equal(
			row.value.state,
			"ready",
			"the second landing is retained and painted",
		);
		assert.ok(blobs.live.has(row.value.url), "and its URL is live");
		row.unmount();
	} finally {
		setParkedByteBudgetForTests(PARKED_BYTE_BUDGET);
	}
});

test("success after one 504 paints the picture", async (t) => {
	reset();
	mock.timers.enable({ apis: ["setTimeout"] });
	t.after(() => mock.timers.reset());
	const row = mountImage(durable(digestFor(43)));
	refuse(504);
	await flush();
	assert.equal(row.value.state, "resolving");
	mock.timers.tick(2000);
	await flush();
	assert.equal(requests.length, 1, "the second attempt went out after 2 s");
	settleLast();
	await flush();
	assert.equal(row.value.state, "ready");
	assert.equal(blobs.created, 1);
	row.unmount();
});

test("unmounting mid-backoff cancels the pending attempt", async (t) => {
	reset();
	mock.timers.enable({ apis: ["setTimeout"] });
	t.after(() => mock.timers.reset());
	const row = mountImage(durable(digestFor(44)));
	refuse(504);
	await flush();
	row.unmount();
	mock.timers.tick(60_000);
	await flush();
	assert.equal(requests.length, 0, "a gone row makes no further request");
});

test("fetchAttachmentBlob: a 504 is AttachmentOwnerUnreachableError", async () => {
	reset();
	const pending = fetchAttachmentBlob(
		{ sessionId: "s", childId: null },
		digestFor(45),
	);
	refuse(504);
	await assert.rejects(
		pending,
		(error) => error instanceof AttachmentOwnerUnreachableError,
	);
});

// ------------------------------------------------------ waveform (Q1-4)
/*
 * QA round 1, Q1-4: a 409 on a peer-held sound's waveform was kept for the
 * app's lifetime, so once the owner served it again the bytes came back on
 * remount but the scrubber stayed flat. A 409 is painted flat and NOT kept; a
 * 404 (no sidecar exists) is still kept, so a local sound is never re-asked.
 */
const mountWave = (digest) =>
	mount(
		({ d }) => useWaveform(d, { sessionId: "8ca681d7aa73", childId: null }),
		{
			d: digest,
		},
	);
const answerWave = (status) =>
	requests.pop().resolve({ kind: "error", status, detail: "refused" });

test("a 409 waveform is flat but not kept: a remount asks again (Q1-4)", async () => {
	reset();
	const digest = digestFor(60);
	const first = mountWave(digest);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].request.op, "sessions.attachment.waveform");
	answerWave(409);
	await flush();
	assert.equal(first.value, null, "painted flat");
	first.unmount();
	const again = mountWave(digest);
	assert.equal(requests.length, 1, "the remount reaches the relay again");
	requests
		.pop()
		.resolve({ kind: "json", status: 200, body: { peaks: [0.5, 1] } });
	await flush();
	assert.deepEqual(again.value, [0.5, 1], "and paints the owner's peaks");
	again.unmount();
});

test("a 404 waveform (no sidecar) is still kept: a remount asks nothing", async () => {
	reset();
	const digest = digestFor(61);
	const first = mountWave(digest);
	answerWave(404);
	await flush();
	first.unmount();
	const again = mountWave(digest);
	assert.equal(requests.length, 0, "a settled miss is not re-asked");
	again.unmount();
});
