import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * The paint cache's two new passengers: the reader's place and the turn's
 * liveness.
 *
 * WHY THIS FILE EXISTS (operator report, 2026-11-12). A return to a
 * conversation this window had already shown painted the rows in the first
 * frame and then lost the reader's scroll position (QA: 0 of 12 scrolled
 * returns kept their place) and painted a RUNNING session as idle for the whole
 * revalidate (no working line, no stop affordance), because the panel unmounts
 * on the route change and the cache carried only rows.
 *
 * WHAT IS ASSERTED is the store's own contract, in the store's own terms - no
 * DOM, no React:
 *
 * - the anchor round-trips, as an id + offset rather than a `scrollTop`;
 * - the anchor survives `writePaint` when the scroller wrote it FIRST, which is
 *   the real order (`writePaintScroll` runs in a layout cleanup, `writePaint`
 *   in the passive one that follows it);
 * - the in-flight drop still holds, because "carry the liveness flag" must not
 *   become "carry the live rows" - a cached streaming row can never advance;
 * - `busy` is not carried forward by omission: absent means settled, so a stale
 *   claim cannot outlive the paint that made it.
 *
 * The module reaches `transcript-reducer` and therefore this app's i18n core;
 * that is why the bundle below aliases the renderer's path aliases rather than
 * importing the source directly.
 */

const bundle = await build({
	stdin: {
		contents: 'export * from "./src/renderer/src/shared/store/paint-cache";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	loader: { ".css": "empty" },
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
});
const paintCache = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const TS = 1_760_000_000_000;
const session = "s1";

const user = (id) => ({
	kind: "user",
	id,
	ts: TS,
	text: "Which invoices were late last month?",
	images: [],
});
const answer = (id) => ({
	kind: "assistant",
	id,
	ts: TS,
	text: "Four invoices were late.",
	streaming: false,
	stopReason: null,
	error: false,
});
const streaming = (id) => ({ ...answer(id), streaming: true });
const runningTool = (id) => ({
	kind: "tool",
	id,
	ts: TS,
	toolCallId: id,
	toolName: "bash",
	intent: null,
	args: { command: "pnpm test:desktop" },
	phase: "running",
	argumentBytes: 0,
	output: null,
	isError: false,
	durationS: null,
	startedAt: null,
	images: [],
	added: 0,
	removed: 0,
	diff: null,
	stopped: false,
});
const transcriptOf = (records) => ({
	records,
	index: new Map(records.map((record, position) => [record.id, position])),
	generation: 1,
	oldestId: null,
	oldestTs: 0,
	hasMore: false,
	argsByCall: new Map(),
	compacting: false,
	compactingSince: 0,
	viewEpoch: 0,
});

const reset = () => paintCache.__resetPaintCache();

test("the reader's place round-trips as the row they were looking at", () => {
	reset();
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")]),
		busy: false,
	});
	paintCache.writePaintScroll(session, {
		pinned: false,
		id: "a1",
		offsetPx: 42,
	});
	const paint = paintCache.readPaint(session);
	assert.deepEqual(paint?.scroll, { pinned: false, id: "a1", offsetPx: 42 });
});

test("an anchor written first survives the paint write that follows it", () => {
	// THE REAL ORDER: the transcript's layout cleanup measures and records the
	// place, then the session hook's passive cleanup writes the rows and replaces
	// the entry. The rows are the newer write; the anchor is the later event, and
	// `writePaint` must carry it rather than reset the entry to the tail.
	reset();
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1")]),
		busy: false,
	});
	paintCache.writePaintScroll(session, {
		pinned: false,
		id: "u1",
		offsetPx: 12,
	});
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")]),
		busy: true,
	});
	const paint = paintCache.readPaint(session);
	assert.deepEqual(paint?.scroll, { pinned: false, id: "u1", offsetPx: 12 });
	assert.equal(paint?.busy, true);
});

test("a fresh paint is pinned and settled", () => {
	// The defaults matter: every existing write path (a notification click, a
	// cold mount) leaves the reader at the tail, and a conversation must not be
	// announced as running unless the hook said so.
	reset();
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1")]),
	});
	const paint = paintCache.readPaint(session);
	assert.deepEqual(paint?.scroll, { pinned: true });
	assert.equal(paint?.busy, false);
});

test("the liveness flag is not carried forward by omission", () => {
	// Absent means SETTLED. A carried-forward flag would resurrect "a turn is
	// running" for a paint whose own instant had no evidence of one.
	reset();
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1")]),
		busy: true,
	});
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")]),
	});
	assert.equal(paintCache.readPaint(session)?.busy, false);
});

test("in-flight rows are still dropped, and the flag does not smuggle them in", () => {
	// THE INVARIANT THIS CACHE HAS ALWAYS HAD, restated because the new flag is
	// about a running turn and it would be easy to "fix" the idle paint by
	// caching the running row: a cached streaming row is a line that can never
	// advance, so the flag is the only thing that may travel.
	reset();
	paintCache.writePaint(session, {
		transcript: transcriptOf([
			user("u1"),
			streaming("a1"),
			runningTool("tool1"),
		]),
		busy: true,
	});
	const paint = paintCache.readPaint(session);
	assert.deepEqual(
		paint?.transcript.records.map((record) => record.id),
		["u1"],
		"the streaming answer and the running tool are not cached rows",
	);
	assert.deepEqual(paint?.transcript.index.get("u1"), 0);
	assert.equal(paint?.busy, true, "but the turn's liveness is");
});

test("recording a place without a paint keeps it for the write that follows", () => {
	// THE FIRST-LEAVE CASE (agent review C1 / QA Q1). The transcript measures its
	// scroller in a LAYOUT cleanup and the hook writes the paint in the PASSIVE one
	// that follows, so a session this window has never painted has no entry when
	// the place is measured. Dropping it there lost the reader's place on 4 of 4
	// first leaves. It is kept BESIDE the cache rather than as an entry: minting a
	// row-less entry would make `readPaint` answer for a conversation no paint was
	// ever written for.
	reset();
	paintCache.writePaintScroll(session, {
		pinned: false,
		id: "a1",
		offsetPx: 4,
	});
	assert.equal(
		paintCache.readPaint(session),
		null,
		"measuring a place does not mint an entry",
	);
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")]),
		busy: false,
	});
	assert.deepEqual(
		paintCache.readPaint(session)?.scroll,
		{ pinned: false, id: "a1", offsetPx: 4 },
		"the write consumes the measurement instead of falling back to the tail",
	);
	// Consumed, not copied: the NEXT paint has no measurement of its own and
	// carries the entry's own place forward, which is `writePaint`'s existing
	// contract for a caller that supplies none.
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")]),
		busy: false,
	});
	assert.deepEqual(paintCache.readPaint(session)?.scroll, {
		pinned: false,
		id: "a1",
		offsetPx: 4,
	});
});

test("a place on a row the paint dropped is stored as the tail", () => {
	// C5: the in-flight row the anchor names is not cached, so the seeded mount
	// could not restore it. Storing the tail makes that the module's decision
	// instead of a silent fallback at mount.
	reset();
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")]),
		busy: false,
	});
	paintCache.writePaintScroll(session, {
		pinned: false,
		id: "a1",
		offsetPx: 30,
	});
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), streaming("a1")]),
		busy: true,
	});
	assert.deepEqual(paintCache.readPaint(session)?.scroll, { pinned: true });
});

test("the newest sent prompt and the reader's anchor survive independently", () => {
	reset();
	const rows = [user("first"), answer("a"), user("mine")];
	const place = { pinned: false, id: "a", offsetPx: -12 };
	paintCache.writePaintScroll(session, { ...place, sentPrompt: "mine" });
	paintCache.writePaint(session, { transcript: transcriptOf(rows) });
	paintCache.writePaint("other", { transcript: transcriptOf(rows) });
	assert.deepEqual(paintCache.readPaint("other").scroll, { pinned: true });
	paintCache.writePaint(session, {
		transcript: transcriptOf(rows.slice(0, 2)),
	});
	assert.deepEqual(paintCache.readPaint(session).scroll, place, "rollback");

	paintCache.writePaintScroll(session, { ...place, sentPrompt: "mine" });
	paintCache.writePaint(session, { transcript: transcriptOf(rows.slice(2)) });
	assert.deepEqual(paintCache.readPaint(session).scroll, {
		pinned: true,
		sentPrompt: "mine",
	});
	paintCache.writePaint(session, {
		transcript: transcriptOf([...rows, user("newer")]),
	});
	assert.deepEqual(paintCache.readPaint(session).scroll, { pinned: true });
});

test("a place beyond the retained rows is stored as the tail", () => {
	// C5, the trim's half: the row ceiling keeps the NEWEST rows, so an anchor on
	// one of the oldest is gone by the time the paint is read back.
	reset();
	const many = Array.from({ length: 205 }, (_, index) => user(`u${index}`));
	paintCache.writePaint(session, {
		transcript: transcriptOf(many.slice(-200)),
		busy: false,
	});
	paintCache.writePaintScroll(session, {
		pinned: false,
		id: "u0",
		offsetPx: 30,
	});
	paintCache.writePaint(session, {
		transcript: transcriptOf(many),
		busy: false,
	});
	const paint = paintCache.readPaint(session);
	assert.equal(paint?.transcript.records.length, 200, "the row ceiling held");
	assert.deepEqual(paint?.scroll, { pinned: true });
});

test("dropPaint forgets a place that had no paint", () => {
	reset();
	paintCache.writePaintScroll(session, {
		pinned: false,
		id: "a1",
		offsetPx: 4,
	});
	paintCache.dropPaint(session);
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")]),
		busy: false,
	});
	assert.deepEqual(paintCache.readPaint(session)?.scroll, { pinned: true });
});

test("unwritten places are bounded, oldest first", () => {
	// The only way one outlives its mount is a conversation with no rows (the hook
	// skips `writePaint` for those), so a run of them must not grow without limit.
	reset();
	const bound = paintCache.PENDING_SCROLL_MAX;
	for (let index = 0; index < bound + 1; index += 1) {
		paintCache.writePaintScroll(`s${index}`, {
			pinned: false,
			id: "row",
			offsetPx: index,
		});
	}
	const write = (id) =>
		paintCache.writePaint(id, {
			transcript: transcriptOf([user("row")]),
			busy: false,
		});
	write("s0");
	assert.deepEqual(
		paintCache.readPaint("s0")?.scroll,
		{ pinned: true },
		"the oldest measurement was evicted",
	);
	write(`s${bound}`);
	assert.deepEqual(paintCache.readPaint(`s${bound}`)?.scroll, {
		pinned: false,
		id: "row",
		offsetPx: bound,
	});
});

test("CONVERSATION_SCROLL_TTL_MS is five minutes", () => {
	assert.equal(paintCache.CONVERSATION_SCROLL_TTL_MS, 5 * 60 * 1000);
});

test("a scrolled anchor younger than 5 minutes round-trips on readPaint and readCompatiblePaint", (t) => {
	reset();
	t.after(reset);
	let clock = Date.now();
	t.mock.method(Date, "now", () => clock);
	const TTL = paintCache.CONVERSATION_SCROLL_TTL_MS;
	const anchor = { pinned: false, id: "a1", offsetPx: 42 };

	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")]),
		busy: false,
	});
	const paintSavedAt = paintCache.readPaint(session).savedAt;
	// The scroll is measured AFTER the rows were written: its clock is its own.
	clock += 30_000;
	paintCache.writePaintScroll(session, anchor);
	const measuredAt = clock;

	clock = measuredAt + TTL - 1000;
	const byId = paintCache.readPaint(session);
	const compatible = paintCache.readCompatiblePaint(session, "raw");
	assert.deepEqual(byId?.scroll, anchor);
	assert.deepEqual(compatible?.scroll, anchor);
	assert.equal(byId?.scrollSavedAt, measuredAt);
	assert.equal(
		byId?.savedAt,
		paintSavedAt,
		"scroll clock never rewrote savedAt",
	);
	assert.equal(paintCache.readCompatiblePaint(session, "open-frame"), null);
	// A fresh read returns the stored entry itself (reference identity kept).
	assert.equal(paintCache.readPaint(session), byId);
});

test("an expired or invalid scrolled anchor reads as pinned while keeping rows and stored entry", (t) => {
	reset();
	t.after(reset);
	let clock = Date.now();
	t.mock.method(Date, "now", () => clock);
	const TTL = paintCache.CONVERSATION_SCROLL_TTL_MS;
	const anchor = { pinned: false, id: "a1", offsetPx: 42 };

	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")]),
		busy: false,
	});
	paintCache.writePaintScroll(session, anchor);
	const measuredAt = clock;
	const originalSavedAt = paintCache.readPaint(session).savedAt;

	// Exactly TTL old is no longer younger than TTL.
	clock = measuredAt + TTL;
	assert.deepEqual(paintCache.readPaint(session)?.scroll, { pinned: true });

	clock = measuredAt + TTL + 1000;
	const paint = paintCache.readPaint(session);
	assert.deepEqual(paint?.scroll, { pinned: true });
	assert.equal(paint?.scroll, paintCache.PINNED_SCROLL);
	assert.equal(
		paint?.savedAt,
		originalSavedAt,
		"expired read leaves savedAt alone",
	);
	assert.deepEqual(
		paint?.transcript.records.map((record) => record.id),
		["u1", "a1"],
		"expiring the place still returns the cached transcript rows",
	);
	assert.deepEqual(paintCache.readCompatiblePaint(session, "raw")?.scroll, {
		pinned: true,
	});
	assert.equal(paintCache.readCompatiblePaint(session, "open-frame"), null);

	// The stored entry itself was not mutated by an expired read: moving the
	// clock back inside the original window still finds the stored anchor.
	clock = measuredAt + 1000;
	assert.deepEqual(paintCache.readPaint(session)?.scroll, anchor);

	// Defensive policy for legacy or corrupt timestamps on a scrolled place.
	for (const bad of [
		undefined,
		null,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		"123",
	]) {
		assert.deepEqual(
			paintCache.freshPaintScroll(
				{ scroll: anchor, scrollSavedAt: bad },
				clock,
			),
			{ pinned: true },
		);
	}
	// Already-pinned values pass through untouched (sentPrompt preserved).
	assert.deepEqual(
		paintCache.freshPaintScroll(
			{ scroll: { pinned: true, sentPrompt: "u1" }, scrollSavedAt: 0 },
			clock,
		),
		{ pinned: true, sentPrompt: "u1" },
	);
});

test("writePaint carrying an old scroll forward never refreshes its TTL clock", (t) => {
	reset();
	t.after(reset);
	let clock = Date.now();
	t.mock.method(Date, "now", () => clock);
	const TTL = paintCache.CONVERSATION_SCROLL_TTL_MS;
	const anchor = { pinned: false, id: "a1", offsetPx: 42 };
	const rows = transcriptOf([user("u1"), answer("a1")]);

	// 1. Pending measurement taken before the first paint write: a writePaint
	//    that lands after the TTL must not launder it into a fresh place.
	paintCache.writePaintScroll(session, anchor);
	const pendingMeasuredAt = clock;
	clock = pendingMeasuredAt + TTL + 1000;
	paintCache.writePaint(session, { transcript: rows, busy: false });
	const fromLatePending = paintCache.readPaint(session);
	assert.deepEqual(fromLatePending?.scroll, { pinned: true });
	assert.equal(fromLatePending?.scrollSavedAt, pendingMeasuredAt);
	assert.equal(fromLatePending?.savedAt, clock, "paint write time advances");

	// A pending measurement written within the TTL keeps its measurement time,
	// even though writePaint runs 60s later.
	reset();
	const pending2 = clock;
	paintCache.writePaintScroll(session, anchor);
	clock = pending2 + 60_000;
	paintCache.writePaint(session, { transcript: rows, busy: false });
	assert.equal(paintCache.readPaint(session)?.scrollSavedAt, pending2);
	assert.deepEqual(paintCache.readPaint(session)?.scroll, anchor);

	// 2. Carry-forward from an existing entry across repeated writePaint calls.
	reset();
	paintCache.writePaint(session, { transcript: rows, busy: false });
	clock += 10_000;
	paintCache.writePaintScroll(session, anchor);
	const measuredAt = clock;
	clock = measuredAt + TTL - 1000;
	paintCache.writePaint(session, { transcript: rows, busy: false });
	assert.equal(paintCache.readPaint(session)?.scrollSavedAt, measuredAt);
	assert.deepEqual(paintCache.readPaint(session)?.scroll, anchor);

	clock = measuredAt + TTL + 1000;
	paintCache.writePaint(session, { transcript: rows, busy: false });
	assert.deepEqual(paintCache.readPaint(session)?.scroll, { pinned: true });
	assert.equal(paintCache.readPaint(session)?.scrollSavedAt, measuredAt);
	assert.equal(paintCache.readPaint(session)?.savedAt, clock);

	// 3. Explicit input.scroll on writePaint IS a new measurement at write time.
	clock = measuredAt + TTL + 2000;
	paintCache.writePaint(session, {
		transcript: rows,
		busy: false,
		scroll: anchor,
	});
	assert.equal(paintCache.readPaint(session)?.scrollSavedAt, clock);
	assert.deepEqual(paintCache.readPaint(session)?.scroll, anchor);
});

test("writePaint with scroll: null on an empty cache falls back to PINNED_SCROLL", (t) => {
	reset();
	t.after(reset);
	const clock = Date.now();
	t.mock.method(Date, "now", () => clock);

	// Callers holding nullable scroll state pass `null` rather than omitting the
	// key; it must take the omitted path, never reach `retainedScroll` as null.
	assert.doesNotThrow(() => {
		paintCache.writePaint(session, {
			transcript: transcriptOf([user("u1"), answer("a1")]),
			busy: false,
			scroll: null,
		});
	});
	const paint = paintCache.readPaint(session);
	assert.deepEqual(paint?.scroll, { pinned: true });
	assert.equal(paint?.scroll, paintCache.PINNED_SCROLL);
	assert.equal(paint?.scrollSavedAt, clock);
	assert.equal(paint?.savedAt, clock);
});

test("writePaint with scroll: null consumes a pending anchor with its measurement time", (t) => {
	reset();
	t.after(reset);
	let clock = Date.now();
	t.mock.method(Date, "now", () => clock);
	const TTL = paintCache.CONVERSATION_SCROLL_TTL_MS;
	const rows = transcriptOf([user("u1"), answer("a1")]);
	const anchor = { pinned: false, id: "a1", offsetPx: 42 };

	// No cache entry yet: the layout cleanup's measurement sits in pendingScroll.
	paintCache.writePaintScroll(session, anchor);
	const measuredAt = clock;

	clock = measuredAt + 60_000;
	assert.doesNotThrow(() => {
		paintCache.writePaint(session, { transcript: rows, scroll: null });
	});
	const paint = paintCache.readPaint(session);
	assert.deepEqual(paint?.scroll, anchor);
	assert.equal(paint?.scrollSavedAt, measuredAt);
	assert.equal(
		paint?.savedAt,
		clock,
		"paint write time advances independently",
	);

	// Expiry is still judged from measuredAt, never from the writePaint time.
	clock = measuredAt + TTL - 1000;
	assert.deepEqual(paintCache.readPaint(session)?.scroll, anchor);
	clock = measuredAt + TTL;
	assert.deepEqual(paintCache.readPaint(session)?.scroll, { pinned: true });
	assert.equal(paintCache.readPaint(session)?.scrollSavedAt, measuredAt);
});

test("writePaint with scroll: null carries an expired prior anchor without freshening it", (t) => {
	reset();
	t.after(reset);
	let clock = Date.now();
	t.mock.method(Date, "now", () => clock);
	const TTL = paintCache.CONVERSATION_SCROLL_TTL_MS;
	const rows = transcriptOf([user("u1"), answer("a1")]);
	const anchor = { pinned: false, id: "a1", offsetPx: 42 };

	paintCache.writePaint(session, { transcript: rows, busy: false });
	clock += 10_000;
	paintCache.writePaintScroll(session, anchor);
	const measuredAt = clock;

	// now is past the prior anchor's TTL; writePaint must not stamp `now` on it.
	clock = measuredAt + TTL + 1000;
	assert.doesNotThrow(() => {
		paintCache.writePaint(session, { transcript: rows, scroll: null });
	});
	const expired = paintCache.readPaint(session);
	assert.deepEqual(expired?.scroll, { pinned: true });
	assert.equal(expired?.scroll, paintCache.PINNED_SCROLL);
	assert.equal(expired?.scrollSavedAt, measuredAt);
	assert.equal(
		paintCache.freshPaintScroll(
			{ scroll: anchor, scrollSavedAt: expired?.scrollSavedAt },
			clock,
		),
		paintCache.PINNED_SCROLL,
	);

	// Between measuredAt + TTL and the writePaint `now`: only a genuinely
	// unfreshened scrollSavedAt still reads as expired here.
	clock = measuredAt + TTL + 500;
	assert.deepEqual(paintCache.readPaint(session)?.scroll, { pinned: true });
	assert.equal(paintCache.readPaint(session)?.scrollSavedAt, measuredAt);

	// Rewinding inside the original window still finds the stored prior anchor.
	clock = measuredAt + 1000;
	assert.deepEqual(paintCache.readPaint(session)?.scroll, anchor);
	assert.equal(paintCache.readPaint(session)?.scrollSavedAt, measuredAt);
});

test("a new writePaintScroll after expiry starts a fresh 5-minute window", (t) => {
	reset();
	t.after(reset);
	let clock = Date.now();
	t.mock.method(Date, "now", () => clock);
	const TTL = paintCache.CONVERSATION_SCROLL_TTL_MS;

	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")]),
		busy: false,
	});
	paintCache.writePaintScroll(session, {
		pinned: false,
		id: "a1",
		offsetPx: 42,
	});
	clock += TTL + 5000;
	assert.deepEqual(paintCache.readPaint(session)?.scroll, { pinned: true });

	const freshPlace = { pinned: false, id: "u1", offsetPx: -16 };
	paintCache.writePaintScroll(session, freshPlace);
	const remeasuredAt = clock;
	assert.deepEqual(paintCache.readPaint(session)?.scroll, freshPlace);
	assert.deepEqual(
		paintCache.readCompatiblePaint(session, "raw")?.scroll,
		freshPlace,
	);

	clock = remeasuredAt + TTL - 1000;
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")]),
		busy: false,
	});
	assert.deepEqual(paintCache.readPaint(session)?.scroll, freshPlace);
	assert.equal(paintCache.readPaint(session)?.scrollSavedAt, remeasuredAt);
	clock = remeasuredAt + TTL + 1;
	assert.deepEqual(paintCache.readPaint(session)?.scroll, { pinned: true });
});
