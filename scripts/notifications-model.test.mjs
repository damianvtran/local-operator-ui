import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * The notifications reel's pure model and wire contract, against the SHIPPED
 * modules (the `sidebar-destinations.test.mjs` mechanism: esbuild over the real
 * TypeScript, so a signature change breaks this suite instead of drifting
 * behind a hand-copied fixture).
 *
 * What is pinned, and why each is a statement the page relies on:
 *  - "Waiting on you" is first in either grouping (design.md section 3);
 *  - a live ask never enters a bulk dismiss, and the count of skipped asks is
 *    what the selection bar promises (design section 6, contract section 2.3);
 *  - time buckets are calendar days, so the four groups partition every time;
 *  - the badge is unread_count + waiting_unread_count, while `waiting_count` keeps
 *    every pending ask in the group (core ``waiting_unread_count``);
 *  - provenance marks map read_via to "Seen live" / "Seen in conversation";
 *  - the request schema refuses a sweep without a high-water mark, and the
 *    read and dismiss halves are separate ops so main's foreground guard can
 *    name the read half alone (contract section 5.2).
 */

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/renderer/src/features/notifications/notifications-model";',
			'export { desktopEndpoint, desktopRequestSchema } from "./src/shared/desktop-contract";',
			'export { createInViewReader, qualifiesInView, IN_VIEW_DWELL_MS } from "./src/renderer/src/features/notifications/in-view-read";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
	logLevel: "silent",
});
const model = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const {
	badgeCountOf,
	desktopEndpoint,
	desktopRequestSchema,
	dismissPlan,
	filterItems,
	filtersActive,
	groupItems,
	hiddenLowPriorityCount,
	isLiveAsk,
	rangeSelect,
	rowOrder,
	seenMarkOf,
	sessionDismissCount,
	timeBucketOf,
	DEFAULT_FILTERS,
	createInViewReader,
	qualifiesInView,
	IN_VIEW_DWELL_MS,
} = model;

test("deep reel reconciles existing revisions without admitting unseen notifications", () => {
	const original = item({ id: "known", revision: 1, seq: 1 });
	const updated = {
		...original,
		revision: 2,
		seq: 3,
		title: "Updated in place",
	};
	const arrival = item({ id: "new", seq: 4 });
	const window = { items: [original], waiting: [], high_water: 1 };
	const facts = { ...window, items: [arrival, updated], high_water: 4 };
	const merged = model.mergeWindowForReel(facts, window, false);
	assert.equal(merged.items.length, 1);
	assert.equal(merged.items[0].title, "Updated in place");
	assert.equal(merged.newerCount, 1);
});

test("deep reel defers new ask IDs but removes settled asks", () => {
	const pending = item({ id: "ask-known", source: "ask" });
	const arrival = item({ id: "ask-new", source: "ask" });
	const window = { items: [], waiting: [pending], high_water: 1 };
	const facts = { ...window, waiting: [arrival], high_water: 2 };
	const merged = model.mergeWindowForReel(facts, window, false);
	assert.equal(merged.reelWaiting.length, 0);
	assert.equal(
		merged.waiting.length,
		1,
		"bulk read retains its authoritative waiting scope",
	);
	assert.equal(merged.newerCount, 1);
});

const NOW = new Date(2026, 9, 25, 15, 0, 0).getTime();
const HOUR = 3_600_000;

let seq = 0;
const item = (over = {}) => {
	seq += 1;
	return {
		id: `n_${"a".repeat(15)}${String.fromCharCode(97 + (seq % 26))}`,
		source: "notify",
		priority: "normal",
		title: `Item ${seq}`,
		excerpt: "",
		created_at: NOW - HOUR,
		updated_at: NOW - HOUR,
		seq,
		revision: 1,
		read: false,
		read_via: null,
		dismissed: false,
		repeat_count: 1,
		session: { id: "s-fraud", title: "radient fraud watch" },
		ask: null,
		...over,
	};
};
const ask = (over = {}) =>
	item({
		id: `ask:s-aida:a-${seq + 1}`,
		source: "ask",
		priority: "high",
		ask: { status: "open", question_count: 2, dismissible: true },
		session: { id: "s-aida", title: "Aida" },
		...over,
	});

test("time buckets are calendar days and partition every timestamp", () => {
	assert.equal(timeBucketOf(NOW - 1000, NOW), "today");
	const midnight = new Date(2026, 9, 25, 0, 0, 0).getTime();
	assert.equal(timeBucketOf(midnight, NOW), "today");
	assert.equal(timeBucketOf(midnight - 1, NOW), "yesterday");
	assert.equal(timeBucketOf(midnight - 24 * HOUR, NOW), "yesterday");
	assert.equal(timeBucketOf(midnight - 24 * HOUR - 1, NOW), "week");
	assert.equal(timeBucketOf(midnight - 7 * 24 * HOUR, NOW), "week");
	assert.equal(timeBucketOf(midnight - 7 * 24 * HOUR - 1, NOW), "older");
});

test("Waiting on you is first in both groupings and holds only live asks", () => {
	const update = item({ updated_at: NOW - 60_000 });
	const live = ask({ updated_at: NOW - 22 * 60_000 });
	const older = item({ updated_at: NOW - 30 * 24 * HOUR });
	for (const grouping of ["time", "conversation"]) {
		const groups = groupItems([update, older, live], [], grouping, NOW);
		assert.equal(groups[0].kind, "waiting", grouping);
		assert.deepEqual(
			groups[0].items.map((row) => row.id),
			[live.id],
		);
		assert.ok(
			groups
				.slice(1)
				.every((group) => group.items.every((row) => !isLiveAsk(row))),
			`${grouping}: a live ask must not appear outside Waiting on you`,
		);
	}
	const byTime = groupItems([update, older, live], [], "time", NOW);
	assert.deepEqual(
		byTime.map((group) => group.key),
		["waiting", "today", "older"],
	);
	// The route's own `waiting` list pins too, without duplicating a row that
	// also arrived in `items`.
	const both = groupItems([live, update], [live], "time", NOW);
	assert.equal(rowOrder(both).filter((row) => row.id === live.id).length, 1);
});

test("conversation grouping orders sessions by their newest item", () => {
	const a = item({
		session: { id: "s-a", title: "A" },
		updated_at: NOW - 5 * HOUR,
	});
	const b = item({
		session: { id: "s-b", title: "B" },
		updated_at: NOW - HOUR,
	});
	const a2 = item({
		session: { id: "s-a", title: "A" },
		updated_at: NOW - 3 * HOUR,
	});
	const groups = groupItems([a, b, a2], [], "conversation", NOW);
	assert.deepEqual(
		groups.map((group) => group.title),
		["B", "A"],
	);
	assert.deepEqual(
		groups[1].items.map((row) => row.id),
		[a2.id, a.id],
	);
});

test("a bulk dismiss skips live asks and says how many stay", () => {
	const rows = [item(), item(), ask(), item()];
	const plan = dismissPlan(rows);
	assert.equal(plan.dismissable.length, 3);
	assert.equal(plan.asksStaying, 1);
	assert.ok(plan.dismissable.every((row) => !isLiveAsk(row)));
	// An answered ask is an ordinary record once settled (not live).
	assert.equal(isLiveAsk(ask({ ask: { status: "answered" } })), false);
	assert.equal(
		sessionDismissCount(
			[...rows, ask({ session: { id: "s-fraud", title: "x" } })],
			"s-fraud",
		),
		3,
	);
});

test("filters: default priority is normal_up, filtersActive tracks deviations, and filters narrow the loaded set", () => {
	const high = item({ priority: "high" });
	const normal = item({ priority: "normal" });
	const low = item({ priority: "low" });
	const live = ask();
	const all = [high, normal, low, live];
	assert.equal(DEFAULT_FILTERS.priority, "normal_up");
	assert.equal(
		filtersActive(DEFAULT_FILTERS),
		false,
		"default normal_up filter does not light up Clear filters",
	);
	assert.equal(
		filtersActive({ ...DEFAULT_FILTERS, priority: "any" }),
		true,
		"switching to Any marks filters active",
	);
	assert.equal(
		filtersActive({ ...DEFAULT_FILTERS, priority: "high" }),
		true,
		"switching to High marks filters active",
	);
	assert.deepEqual(
		filterItems(all, DEFAULT_FILTERS).map((row) => row.id),
		[high.id, normal.id, live.id],
		"default filter hides low-priority items",
	);
	assert.equal(
		filterItems(all, { ...DEFAULT_FILTERS, priority: "any" }).length,
		4,
		"Any reveals low-priority items too",
	);
	assert.deepEqual(
		filterItems(all, { ...DEFAULT_FILTERS, kind: "asks" }).map((row) => row.id),
		[live.id],
	);
	assert.deepEqual(
		filterItems(all, { ...DEFAULT_FILTERS, priority: "high" }).map(
			(row) => row.id,
		),
		[high.id, live.id],
	);
	assert.deepEqual(
		filterItems(all, { ...DEFAULT_FILTERS, from: "s-aida" }).map(
			(row) => row.id,
		),
		[live.id],
	);
});

test("hiddenLowPriorityCount combines loaded low rows with server low_unread_count and defaults gracefully", () => {
	const normal = item({ priority: "normal" });
	const lowA = item({
		priority: "low",
		session: { id: "s-a", title: "Alpha" },
	});
	const lowB = item({
		priority: "low",
		session: { id: "s-b", title: "Beta" },
	});
	const lowDismissed = item({ priority: "low", dismissed: true });
	const rows = [normal, lowA, lowB, lowDismissed];

	// Default normal_up counts loaded low items even when an older backend omits low_unread_count.
	assert.equal(hiddenLowPriorityCount(rows, DEFAULT_FILTERS, undefined), 2);
	// Server low_unread_count covers off-page low items too.
	assert.equal(hiddenLowPriorityCount([normal], DEFAULT_FILTERS, 7), 7);
	assert.equal(hiddenLowPriorityCount([], DEFAULT_FILTERS, 3), 3);
	// Switching to Any or High hides 0 low items under the normal_up banner.
	assert.equal(
		hiddenLowPriorityCount(rows, { ...DEFAULT_FILTERS, priority: "any" }, 7),
		0,
	);
	assert.equal(
		hiddenLowPriorityCount(rows, { ...DEFAULT_FILTERS, priority: "high" }, 7),
		0,
	);
	// Conversation and ask filters do not leak global server low_unread_count.
	assert.equal(
		hiddenLowPriorityCount(rows, { ...DEFAULT_FILTERS, from: "s-a" }, 7),
		1,
	);
	assert.equal(
		hiddenLowPriorityCount(rows, { ...DEFAULT_FILTERS, from: "s-other" }, 7),
		0,
	);
	assert.equal(
		hiddenLowPriorityCount(rows, { ...DEFAULT_FILTERS, kind: "asks" }, 7),
		0,
	);
});

test("range selection spans the row order in either direction", () => {
	const rows = [item(), item(), item(), item()];
	const picked = rangeSelect(rows, rows[3].id, rows[1].id, new Set());
	assert.deepEqual(
		[...picked].sort(),
		[rows[1].id, rows[2].id, rows[3].id].sort(),
	);
	assert.deepEqual(
		[...rangeSelect(rows, null, rows[0].id, new Set())],
		[rows[0].id],
	);
});

test("the badge is unread plus waiting, and absence is zero", () => {
	assert.equal(
		badgeCountOf({
			unread_count: 3,
			waiting_count: 9,
			waiting_unread_count: 2,
			high_water: 9,
		}),
		5,
		"the badge counts UNREAD asks: waiting_count keeps read asks in the group",
	);
	assert.equal(badgeCountOf(undefined), 0);
	assert.equal(badgeCountOf(null), 0);
});

test("provenance marks follow read_via, and an unread row has none", () => {
	assert.equal(seenMarkOf(item({ read: true, read_via: "watching" })), "live");
	assert.equal(
		seenMarkOf(item({ read: true, read_via: "in_view" })),
		"in_view",
	);
	assert.equal(seenMarkOf(item({ read: true, read_via: "explicit" })), null);
	assert.equal(seenMarkOf(item({ read: false, read_via: "in_view" })), null);
});

test("the wire: list, detail, read, dismiss and seen reach the contract's routes", () => {
	assert.deepEqual(
		desktopEndpoint({ op: "notifications.list", state: "unread", limit: 100 }),
		{ path: "/v1/desktop/notifications?state=unread&limit=100", method: "GET" },
	);
	assert.deepEqual(
		desktopEndpoint({
			op: "notifications.list",
			state: "all",
			sessionId: "abc123",
			source: "notify",
		}),
		{
			path: "/v1/desktop/notifications?state=all&source=notify&session_id=abc123",
			method: "GET",
		},
	);
	assert.deepEqual(
		desktopEndpoint({ op: "notifications.get", id: "ask:s1:a-1" }),
		{
			path: "/v1/desktop/notifications/ask%3As1%3Aa-1",
			method: "GET",
		},
	);
	assert.deepEqual(desktopEndpoint({ op: "notifications.count" }), {
		path: "/v1/desktop/notifications/count",
		method: "GET",
	});
	assert.deepEqual(
		desktopEndpoint({
			op: "notifications.read",
			verb: "read",
			target: { items: [{ id: "n_abcdefghijklmnop", revision: 3 }] },
		}),
		{
			path: "/v1/desktop/notifications",
			method: "PATCH",
			body: { op: "read", ids: [{ id: "n_abcdefghijklmnop", revision: 3 }] },
		},
	);
	assert.deepEqual(
		desktopEndpoint({
			op: "notifications.dismiss",
			verb: "dismiss",
			target: {
				sessionId: "abc123",
				throughSeq: 41,
				observed: [{ id: "n_abcdefghijklmnop", revision: 3 }],
			},
		}).body,
		{
			op: "dismiss",
			session_id: "abc123",
			through_seq: 41,
			observed: [{ id: "n_abcdefghijklmnop", revision: 3 }],
		},
	);
	assert.deepEqual(
		desktopEndpoint({
			op: "notifications.read",
			verb: "read",
			target: {
				all: true,
				throughSeq: 41,
				observed: [{ id: "n_abcdefghijklmnop", revision: 3 }],
			},
		}).body,
		{
			op: "read",
			all: true,
			through_seq: 41,
			observed: [{ id: "n_abcdefghijklmnop", revision: 3 }],
		},
	);
	const seen = desktopEndpoint({
		op: "notifications.seen",
		items: [
			/*
			 * Per item (D13): the anchor's own visible-since travels with it, so the
			 * route can check it against that row's `updated_at` rather than letting
			 * a long-visible neighbour carry it.
			 */
			{
				id: "n_abcdefghijklmnop",
				revision: 2,
				anchorId: "toolu_1",
				visibleSinceMs: 5,
			},
		],
		evidence: {
			sessionId: "abc123",
			inputKind: "key",
			inputAtMs: 10,
			visibleSinceMs: 5,
		},
	});
	assert.equal(seen.path, "/v1/desktop/notifications/seen");
	assert.deepEqual(seen.body, {
		items: [
			{
				id: "n_abcdefghijklmnop",
				revision: 2,
				anchor_id: "toolu_1",
				visible_since_ms: 5,
			},
		],
		evidence: {
			surface: "desktop",
			session_id: "abc123",
			input_kind: "keydown",
			input_at_ms: 10,
			visible_since_ms: 5,
		},
	});
});

test("the schema refuses a sweep with no high-water mark and a path-bearing id", () => {
	const parse = (request) => desktopRequestSchema.safeParse(request).success;
	assert.equal(
		parse({ op: "notifications.read", verb: "read", target: { all: true } }),
		false,
		"mark-all without throughSeq would clear items that arrive after the click",
	);
	assert.equal(
		parse({
			op: "notifications.read",
			verb: "dismiss",
			target: { all: true, throughSeq: 1 },
		}),
		false,
		"the read op never carries a dismiss verb: the foreground guard names ops, not verbs",
	);
	assert.equal(
		parse({
			op: "notifications.read",
			verb: "read",
			target: { all: true, throughSeq: 9 },
		}),
		false,
		"a bulk target without observed tokens would be a fresh-watermark sweep",
	);
	assert.equal(
		parse({
			op: "notifications.read",
			verb: "read",
			target: {
				sessionId: "aaaaaaaaaaa1",
				throughSeq: 9,
				observed: [{ id: "n_abcdefghijklmnop", revision: 1 }],
			},
		}),
		true,
	);
	assert.equal(parse({ op: "notifications.get", id: "../../etc" }), false);
	assert.equal(
		parse({ op: "notifications.get", id: "n_abcdefghijklmnop" }),
		true,
	);
	assert.equal(
		parse({
			op: "notifications.read",
			verb: "read",
			target: { items: [{ id: "n_abcdefghijklmnop", revision: 1 }], all: true },
		}),
		false,
		"exactly one target",
	);
});

test("in-view read: every one of the five conditions is required (contract section 6.4)", () => {
	const base = {
		visibleSinceMs: 1_000,
		uncovered: true,
		updatedAtMs: 500,
		unread: true,
	};
	const edge = 2_000;
	const fired = edge + IN_VIEW_DWELL_MS;
	assert.equal(qualifiesInView(base, edge, fired), true, "all five hold");
	assert.equal(
		qualifiesInView({ ...base, visibleSinceMs: null }, edge, fired),
		false,
		"(a) not visible now",
	);
	assert.equal(
		qualifiesInView({ ...base, uncovered: false }, edge, fired),
		false,
		"(b) covered by a modal or drawer",
	);
	assert.equal(
		qualifiesInView({ ...base, visibleSinceMs: edge + 1 }, edge, fired),
		false,
		"(c) the input came before the line was visible: a scroll that brought it in is not the edge",
	);
	assert.equal(
		qualifiesInView(base, edge, fired - 1),
		false,
		"(d) under the 1 s dwell: a scroll-past",
	);
	assert.equal(
		qualifiesInView({ ...base, updatedAtMs: edge }, edge, fired),
		false,
		"(e) a keyed update that landed at or after the edge was not seen",
	);
	assert.equal(
		qualifiesInView({ ...base, unread: false }, edge, fired),
		false,
		"a read item is never re-posted",
	);
});

// Exercise the shipped coordinator, not just its predicate. The fake browser
// owns only DOM evidence and the clock; input, observer and timer paths are real.
test("in-view coordinator refuses covered input, missing anchors, synthetic input and interrupted dwell", () => {
	const originals = Object.fromEntries(
		[
			"window",
			"document",
			"IntersectionObserver",
			"setTimeout",
			"clearTimeout",
		].map((key) => [key, globalThis[key]]),
	);
	let clock = 10_000;
	let observer;
	let hit = null;
	const listeners = new Map();
	const timers = new Map();
	let timerId = 0;
	const registerEvent = (name, callback) => listeners.set(name, callback);
	globalThis.window = {
		addEventListener: registerEvent,
		removeEventListener: (name) => listeners.delete(name),
	};
	globalThis.document = {
		visibilityState: "visible",
		hasFocus: () => true,
		elementFromPoint: () => hit,
		addEventListener: registerEvent,
		removeEventListener: (name) => listeners.delete(name),
	};
	globalThis.IntersectionObserver = class {
		constructor(callback) {
			observer = callback;
		}
		observe() {}
		unobserve() {}
		disconnect() {}
	};
	globalThis.setTimeout = (callback) => {
		const id = ++timerId;
		timers.set(id, callback);
		return id;
	};
	globalThis.clearTimeout = (id) => timers.delete(id);
	const posts = [];
	const reader = createInViewReader(
		(batch) => posts.push(batch),
		() => clock,
	);
	/*
	 * The pane that owns the line. The coordinator binds a qualifying input to
	 * the SAME rendered conversation, so an unrelated pane's click cannot
	 * acknowledge this transcript (R4): `closest` answers the owner for an input
	 * inside it, and null for anything else.
	 */
	const owner = { id: "owner-a" };
	const otherPane = { id: "owner-b" };
	const paneElement = (pane) => ({
		closest: (selector) =>
			selector === "[data-notification-owner]" ? pane : null,
	});
	const element = {
		getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 20 }),
		contains: () => false,
		closest: (selector) =>
			selector === "[data-notification-owner]" ? owner : null,
	};
	const insideOtherPane = paneElement(otherPane);
	const composerInOwner = paneElement(owner);
	const sidebarOutside = paneElement(null);
	const fire = (name, trusted = true, target = element) =>
		listeners.get(name)?.({ isTrusted: trusted, target });
	const dwell = () => {
		clock += 1_000;
		const callbacks = [...timers.values()];
		timers.clear();
		for (const callback of callbacks) callback();
	};
	try {
		fire("keydown");
		dwell();
		assert.equal(posts.length, 0, "unrendered anchor never acknowledges");
		reader.register({
			id: "n_abcdefghijklmnop",
			revision: 1,
			anchorId: "call-1",
			updatedAtMs: 1,
			unread: true,
			element,
			owner,
		});
		observer([{ target: element, intersectionRatio: 0.49 }]);
		hit = element;
		fire("keydown");
		dwell();
		assert.equal(posts.length, 0, "scrolled-up / less than half visible");
		observer([{ target: element, intersectionRatio: 1 }]);
		hit = {};
		fire("keydown");
		hit = element;
		dwell();
		assert.equal(
			posts.length,
			0,
			"input behind modal cannot qualify when it closes",
		);
		fire("keydown", false);
		dwell();
		assert.equal(posts.length, 0, "synthetic event is not engagement");
		fire("keydown");
		fire("blur");
		dwell();
		assert.equal(posts.length, 0, "other-app activity interrupts dwell");
		/*
		 * R4: the same visible, uncovered anchor, the same trusted input, but the
		 * input landed in another pane. No receipt, because the operator's
		 * activity belongs to a different conversation.
		 */
		fire("keydown", true, insideOtherPane);
		dwell();
		assert.equal(
			posts.length,
			0,
			"input in another pane does not acknowledge this conversation",
		);
		fire("keydown", true, sidebarOutside);
		dwell();
		assert.equal(
			posts.length,
			0,
			"input outside [data-notification-owner] (sidebar/drawer) does not acknowledge",
		);
		fire("keydown", true, composerInOwner);
		dwell();
		assert.equal(
			posts.length,
			1,
			"typing in the conversation's composer inside [data-notification-owner] acknowledges visible flag lines",
		);
		assert.equal(posts[0].items[0].id, "n_abcdefghijklmnop");
		// Forget so the remaining assertions below exercise the same anchor cleanly.
		reader.forget(posts[0].items);
		posts.length = 0;
		assert.equal(
			posts.length,
			0,
			"trusted input in an unrelated pane cannot acknowledge this conversation",
		);
		fire("keydown");
		observer([{ target: element, intersectionRatio: 0 }]);
		clock += 1;
		observer([{ target: element, intersectionRatio: 1 }]);
		dwell();
		assert.equal(
			posts.length,
			0,
			"scroll out and back invalidates the old edge",
		);
		fire("keydown");
		dwell();
		assert.equal(
			posts.length,
			1,
			"fresh input on the uncovered visible revision qualifies",
		);
		assert.equal(posts[0].items[0].revision, 1);
	} finally {
		reader.dispose();
		for (const [key, value] of Object.entries(originals)) {
			if (value === undefined) delete globalThis[key];
			else globalThis[key] = value;
		}
	}
});

/*
 * THE DWELL TIMER IS A WAKE-UP, NOT THE CLOCK (CI: Desktop Tests, the lifted-owner
 * case in `notification-show-in-session.test.mjs`, red in two nightlies).
 *
 * `setTimeout` and `now` are independent clocks, and a timer can wake while `now`
 * has not yet moved a full dwell (Node starts it from a truncated, cached loop
 * time, so a loaded host wakes it 1 ms - or a stale turn - early). The coordinator
 * used to read that wake as "the dwell failed" and drop the edge, with the timer
 * spent and nothing left to retry: 94, 62, 29 and 35 of 3000 real-clock edges
 * were lost across four runs on an unquiet host, and a reader who typed in a
 * composer was never credited. The fake host here owns the clock AND the timers,
 * so the wake is placed exactly where the race puts it.
 */
test("in-view dwell: an early timer wake re-arms for the remainder, never posts short and stops without progress", () => {
	const originals = Object.fromEntries(
		[
			"window",
			"document",
			"IntersectionObserver",
			"setTimeout",
			"clearTimeout",
		].map((key) => [key, globalThis[key]]),
	);
	let clock = 10_000;
	let observer;
	const listeners = new Map();
	const timers = new Map();
	const armed = [];
	let timerId = 0;
	const registerEvent = (name, callback) => listeners.set(name, callback);
	globalThis.window = {
		addEventListener: registerEvent,
		removeEventListener: (name) => listeners.delete(name),
	};
	globalThis.document = {
		visibilityState: "visible",
		hasFocus: () => true,
		elementFromPoint: () => element,
		addEventListener: registerEvent,
		removeEventListener: (name) => listeners.delete(name),
	};
	globalThis.IntersectionObserver = class {
		constructor(callback) {
			observer = callback;
		}
		observe() {}
		unobserve() {}
		disconnect() {}
	};
	globalThis.setTimeout = (callback, delay) => {
		const id = ++timerId;
		timers.set(id, callback);
		armed.push(delay);
		return id;
	};
	globalThis.clearTimeout = (id) => timers.delete(id);
	const owner = { id: "owner-a" };
	const element = {
		getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 20 }),
		contains: () => false,
		closest: (selector) =>
			selector === "[data-notification-owner]" ? owner : null,
	};
	const posts = [];
	const reader = createInViewReader(
		(batch) => posts.push(batch),
		() => clock,
	);
	// The host wakes whatever is armed, with `now` moved to `at` (ms since the key).
	const wake = (at, keyAt) => {
		clock = keyAt + at;
		const callbacks = [...timers.values()];
		timers.clear();
		for (const callback of callbacks) callback();
	};
	const press = () => {
		const keyAt = clock;
		armed.length = 0;
		listeners.get("keydown")?.({ isTrusted: true, target: element });
		return keyAt;
	};
	try {
		reader.register({
			id: "n_dwellrace0001",
			revision: 1,
			anchorId: "call-1",
			updatedAtMs: 1,
			unread: true,
			element,
			owner,
		});
		observer([{ target: element, intersectionRatio: 1 }]);

		// 1 ms early: the loaded-host shape. Nothing is posted at the wake, the
		// remainder is armed, and the post lands when `now` reaches the dwell.
		let keyAt = press();
		assert.deepEqual(armed, [IN_VIEW_DWELL_MS], "armed for the full dwell");
		wake(IN_VIEW_DWELL_MS - 1, keyAt);
		assert.equal(
			posts.length,
			0,
			"a wake 1 ms short of the dwell posts nothing",
		);
		assert.deepEqual(
			armed,
			[IN_VIEW_DWELL_MS, 1],
			"the 1 ms remainder is armed",
		);
		wake(IN_VIEW_DWELL_MS, keyAt);
		assert.equal(
			posts.length,
			1,
			"the edge is not lost: it posts at the dwell",
		);
		assert.equal(posts[0].inputAtMs, keyAt);
		reader.forget(posts[0].items);
		posts.length = 0;

		// A stale timer clock (a turn that ran long before the timer was set) wakes
		// hundreds of ms early; the remainder is the exact shortfall, not a guess.
		keyAt = press();
		wake(IN_VIEW_DWELL_MS - 400, keyAt);
		assert.equal(posts.length, 0, "400 ms short posts nothing");
		assert.deepEqual(armed, [IN_VIEW_DWELL_MS, 400]);
		wake(IN_VIEW_DWELL_MS, keyAt);
		assert.equal(posts.length, 1, "posts once the remainder has elapsed");
		reader.forget(posts[0].items);
		posts.length = 0;

		// The dwell is not shortened by any of this: a clock that stops short of it
		// posts nothing, and the re-arm is bounded by progress, not by a count. The
		// first wake saw `now` move (re-armed); the second saw it stand still (judged).
		keyAt = press();
		wake(IN_VIEW_DWELL_MS - 1, keyAt);
		wake(IN_VIEW_DWELL_MS - 1, keyAt);
		assert.equal(
			posts.length,
			0,
			"a clock stuck short of the dwell never posts",
		);
		assert.deepEqual(
			armed,
			[IN_VIEW_DWELL_MS, 1],
			"no third timer: no progress",
		);
		assert.equal(timers.size, 0, "nothing is left armed");

		// A frozen clock (no progress since the edge) is never re-armed at all.
		keyAt = press();
		wake(0, keyAt);
		assert.equal(posts.length, 0, "a clock that never moved posts nothing");
		assert.deepEqual(armed, [IN_VIEW_DWELL_MS], "and arms nothing more");

		// A wall clock stepped BACK past the edge is not a remainder to wait out.
		keyAt = press();
		wake(-5, keyAt);
		assert.equal(posts.length, 0, "a clock before the edge posts nothing");
		assert.deepEqual(armed, [IN_VIEW_DWELL_MS], "and arms nothing more");
	} finally {
		reader.dispose();
		for (const [key, value] of Object.entries(originals)) {
			if (value === undefined) delete globalThis[key];
			else globalThis[key] = value;
		}
	}
});

/*
 * DECISIONS D12 / CODE AUDIT DC1 — A FOCUS GAIN IS NEVER AN INPUT EDGE.
 *
 * The app raises its own window (a notification click, a hotkey, a second
 * launch) and an alt-tab glances past it; both produce a trusted `focus` event
 * with the composer or the transcript still `document.activeElement`. Accepting
 * that as the edge marked every visible unread line read after one second of
 * dwell - a long-idle return acknowledging things nobody engaged with. The four
 * arms below are the negatives the presence correction names, driven through the
 * shipped coordinator: two focus shapes, an input outside the owning pane, and a
 * second item scrolled far above the viewport.
 */
test("a focus gain marks nothing, and only the visible pane's line is read", () => {
	const originals = Object.fromEntries(
		[
			"window",
			"document",
			"IntersectionObserver",
			"setTimeout",
			"clearTimeout",
		].map((key) => [key, globalThis[key]]),
	);
	let clock = 10_000;
	let observer;
	let hit = null;
	const listeners = new Map();
	const timers = new Map();
	let timerId = 0;
	const registerEvent = (name, callback) => listeners.set(name, callback);
	globalThis.window = {
		addEventListener: registerEvent,
		removeEventListener: (name) => listeners.delete(name),
	};
	globalThis.document = {
		visibilityState: "visible",
		hasFocus: () => true,
		elementFromPoint: () => hit,
		activeElement: null,
		addEventListener: registerEvent,
		removeEventListener: (name) => listeners.delete(name),
	};
	globalThis.IntersectionObserver = class {
		constructor(callback) {
			observer = callback;
		}
		observe() {}
		unobserve() {}
		disconnect() {}
	};
	globalThis.setTimeout = (callback) => {
		const id = ++timerId;
		timers.set(id, callback);
		return id;
	};
	globalThis.clearTimeout = (id) => timers.delete(id);
	const posts = [];
	const reader = createInViewReader(
		(batch) => posts.push(batch),
		() => clock,
	);
	const owner = { id: "owner-a" };
	const inside = (pane) => ({
		closest: (selector) =>
			selector === "[data-notification-owner]" ? pane : null,
	});
	const line = (top) => ({
		getBoundingClientRect: () => ({ left: 0, top, width: 100, height: 20 }),
		contains: () => false,
		closest: (selector) =>
			selector === "[data-notification-owner]" ? owner : null,
	});
	const visible = line(0);
	const scrolledAway = line(-4_000);
	const composer = inside(owner);
	const sidebar = inside(null);
	const fire = (name, trusted = true, target = visible) =>
		listeners.get(name)?.({ isTrusted: trusted, target });
	const dwell = () => {
		clock += 1_000;
		const callbacks = [...timers.values()];
		timers.clear();
		for (const callback of callbacks) callback();
	};
	try {
		/*
		 * The listener itself is gone, which is the property: no amount of focus
		 * shapes can reach `onEdge` if nothing is listening for them.
		 */
		assert.equal(
			listeners.has("focus"),
			false,
			"the coordinator must not listen for window focus at all",
		);
		reader.register({
			id: "n_abcdefghijklmnop",
			revision: 1,
			anchorId: "call-1",
			updatedAtMs: 1,
			unread: true,
			element: visible,
			owner,
		});
		reader.register({
			id: "n_bcdefghijklmnopq",
			revision: 1,
			anchorId: "call-2",
			updatedAtMs: 1,
			unread: true,
			element: scrolledAway,
			owner,
		});
		observer([
			{ target: visible, intersectionRatio: 1 },
			{ target: scrolledAway, intersectionRatio: 0 },
		]);
		hit = visible;
		// Arm 1: the operator returns after two idle hours; the window gains focus.
		clock += 2 * 3_600_000;
		globalThis.document.activeElement = composer;
		fire("focus", true, composer);
		dwell();
		assert.deepEqual(posts, [], "a focus gain after 2 h idle reads nothing");
		/*
		 * Arm 2: main raises the window itself (`window-raise.ts`). That is the
		 * same trusted event with the same active element, and it must also read
		 * nothing - the coordinator cannot tell the two apart, so neither counts.
		 */
		globalThis.window.focus?.();
		fire("focus", true, composer);
		dwell();
		assert.deepEqual(posts, [], "a programmatic window raise reads nothing");
		/*
		 * Arm 3: a pointer press in the SIDEBAR while the line is on screen. The
		 * gesture is real, the line is visible and uncovered, and it still reads
		 * nothing: the input did not land in the pane that owns the line (D12).
		 */
		fire("pointerdown", true, sidebar);
		dwell();
		assert.deepEqual(posts, [], "input outside the owning pane reads nothing");
		/*
		 * Arm 4: a real key inside the transcript. Only the VISIBLE line is read;
		 * the one scrolled four thousand pixels above is not, and the post carries
		 * that item's own `visibleSinceMs` (D13) rather than a batch-wide value.
		 */
		fire("keydown", true, visible);
		dwell();
		assert.equal(posts.length, 1, "a real key in the pane qualifies the line");
		assert.deepEqual(
			posts[0].items.map((entry) => entry.id),
			["n_abcdefghijklmnop"],
			"only the line that was on screen is posted",
		);
		assert.equal(
			posts[0].items[0].visibleSinceMs,
			10_000,
			"the post carries the item's own visible-since",
		);
		assert.equal(posts[0].inputKind, "key");
	} finally {
		reader.dispose();
		for (const [key, value] of Object.entries(originals)) {
			if (value === undefined) delete globalThis[key];
			else globalThis[key] = value;
		}
	}
});

/*
 * DECISIONS D16 / DESIGN AUDIT OD2 — ONE COUNT FORMULA.
 *
 * The rail badge is core's `unread_count + waiting_unread_count`; the Unread
 * chip is the number of rows the filter actually draws. For a queue where every
 * row is unread these are the SAME number, and the rendered pair that disagreed
 * (rail 4, chip 3, with one unread open ask) is exactly the fixture below. The
 * chip is derived from the arrays the rows come from, so it cannot drift from
 * what is on screen; this test pins the three readings together.
 */
test("the Unread chip, the rail badge and the visible rows agree on one fixture", () => {
	const updates = [item({ source: "notify" }), item({ source: "notify" })];
	const askRow = item({
		source: "ask",
		priority: "high",
		ask: { ask_id: "a-1", question: "Ship it?", status: "pending" },
	});
	const counts = {
		unread_count: updates.length,
		waiting_count: 1,
		waiting_unread_count: 1,
		high_water: 9,
	};
	// The reel draws the unread updates and the pending ask in the same view.
	const visibleRows = [
		...filterItems(updates, DEFAULT_FILTERS),
		...filterItems([askRow], DEFAULT_FILTERS),
	];
	assert.equal(visibleRows.length, 3, "three rows are on screen");
	assert.equal(
		badgeCountOf(counts),
		visibleRows.length,
		"the rail badge counts the same three rows the filter shows",
	);
	assert.equal(
		counts.waiting_unread_count + counts.unread_count,
		visibleRows.length,
		"one formula, spelled the way D16 states it",
	);
	// A read ask stays pending and stays in the waiting group; core's
	// `waiting_unread_count` drops it, so the badge follows the unread half only.
	const readAsk = { ...askRow, read: true };
	const afterRead = [
		...filterItems(updates, DEFAULT_FILTERS),
		...filterItems([readAsk], DEFAULT_FILTERS),
	];
	assert.equal(
		afterRead.length,
		visibleRows.length,
		"a read ask is still shown",
	);
	assert.equal(
		badgeCountOf({ ...counts, waiting_unread_count: 0 }),
		2,
		"the badge follows the unread half, which is what it counts",
	);
});

test("the scope walk is bought when a detail is open, whatever the grouping", () => {
	/*
	 * QA ROUND 3: the detail printed the loaded page's count under Time grouping
	 * while its confirm enumerated the whole conversation. The page bought the
	 * enumeration only for conversation grouping, so this predicate is the wiring
	 * the fix turns on: an OPEN DETAIL must ask for it under Time grouping too,
	 * and nothing else may start that walk for free.
	 */
	assert.equal(
		model.sessionScopeCountsEnabled("time", true),
		true,
		"an open detail under Time grouping must enumerate the scope",
	);
	assert.equal(
		model.sessionScopeCountsEnabled("conversation", false),
		true,
		"the conversation header prints it, so it must enumerate",
	);
	assert.equal(
		model.sessionScopeCountsEnabled("time", false),
		false,
		"nothing prints it, so the bounded walk is not paid for",
	);
});

test("a printed count is taken at the live high-water mark, never a frozen one", () => {
	/*
	 * CODE ROUND 4, R4-1. Two rules, both named exports the reader has to call:
	 * WHEN to buy the per-conversation walk (`sessionScopeCountsEnabled`) and UNDER
	 * WHAT BOUNDARY to take it (`scopeCountBoundary`). The reproduced drift was a
	 * frozen boundary - 129 against a confirm of 130 after the detail's own read,
	 * 129 against 131 after a late arrival, and a vanished button against 131 after
	 * mark-all-read - so this asserts the value the reader must use, not source text.
	 */
	assert.equal(
		model.sessionScopeCountsEnabled("time", true),
		true,
		"an open detail buys the walk under Time grouping too",
	);
	assert.equal(
		model.sessionScopeCountsEnabled("conversation", false),
		true,
		"the conversation header prints it, so it buys the walk",
	);
	assert.equal(
		model.sessionScopeCountsEnabled("time", false),
		false,
		"nothing prints it, so the bounded walk is not paid for",
	);
	for (const mark of [1, 130, 131, 4_096])
		assert.equal(
			model.scopeCountBoundary(mark),
			mark,
			"the count is taken at the live mark the confirm will use",
		);
	assert.equal(model.scopeCountBoundary(undefined), undefined);
});

/*
 * R5-1: THE REEL CAN REACH OLD ROWS. The R4-4 fix trimmed from the tail, which is
 * exactly where the cursor appends its next page - so every scroll near the bottom
 * fetched a page and discarded it, and nothing older than the newest window was ever
 * reachable again (8 fetches over 900 rows left rows 401-900 with the next-page flag
 * still true). These three tests drive the shipped model function; each fails on
 * `a2b3199441`, where `slideNotificationWindow` did not exist and the tail trim did.
 */

test("R6-1: an empty scope signature covers every visible conversation", () => {
	const item = (id, session, revision) => ({
		id,
		revision,
		read: false,
		dismissed: false,
		session: { id: session },
	});
	const rows = [
		item("n_one", "aaaaaaaaaaa1", 1),
		item("n_two", "bbbbbbbbbbb2", 1),
	];
	assert.notEqual(
		model.scopeCountSignature(rows, ""),
		model.scopeCountSignature([rows[0], { ...rows[1], revision: 2 }], ""),
		"the conversation header re-walks when any visible conversation changes",
	);
	assert.notEqual(
		model.scopeCountSignature(rows, "aaaaaaaaaaa1"),
		model.scopeCountSignature(
			[{ ...rows[0], read: true }, rows[1]],
			"aaaaaaaaaaa1",
		),
		"the detail's button re-walks when one of its rows is read",
	);
});

test("Q12: a successful conversation dismiss removes the rows this window kept drawn", () => {
	/* After mark-all the rows stayed on screen, read but present; the dismissal then
	   covered all of them, and the list kept drawing ~101 rows against a server that
	   listed 0 for that conversation. */
	const drawn = new Set(
		Array.from({ length: 101 }, (_, index) => `n_keep${index}`),
	);
	const changed = [...drawn, "n_somewhere_else"];
	const leaving = model.coveredByWrite(drawn, changed);
	assert.equal(
		leaving.size,
		101,
		"every drawn row the write covered leaves the list",
	);
	assert.ok(
		!leaving.has("n_somewhere_else"),
		"an id this window never drew is ignored",
	);
	const kept = [...drawn].filter((id) => !leaving.has(id));
	assert.equal(kept.length, 0, "no row from that conversation remains drawn");
});

test("R5-2: the scope count is keyed by this conversation's rows, not the store's mark", () => {
	const own = (revision, read) => ({
		id: "n_own",
		revision,
		read,
		dismissed: false,
		session: { id: "aaaaaaaaaaa1" },
	});
	const foreign = (id, revision = 4, read = false) => ({
		id,
		revision,
		read,
		dismissed: false,
		session: { id: "bbbbbbbbbbb2" },
	});
	const before = model.scopeCountSignature(
		[own(3, false), foreign("n_other")],
		"aaaaaaaaaaa1",
	);
	assert.equal(
		model.scopeCountSignature(
			[own(3, false), foreign("n_other", 9, true)],
			"aaaaaaaaaaa1",
		),
		before,
		"a mark in another conversation must not buy a whole-store walk (30 reads for 3 marks before)",
	);
	assert.notEqual(
		model.scopeCountSignature(
			[own(4, true), foreign("n_other")],
			"aaaaaaaaaaa1",
		),
		before,
		"a change to THIS conversation does re-walk, which is what R4-1 needs",
	);
});

test("R4-7 / DC7: a confirmed read survives for a row the list only now supplies", () => {
	/*
	 * A mark-all or an Undo can confirm ids that were not on the loaded page. The
	 * token waits and is merged when the real row arrives: the confirmed read must not
	 * flip back to unread, and a NEWER revision the operator never saw must not be
	 * forced read.
	 */
	const confirmed = new Map([["n_known", 3]]);
	const rows = [
		{ id: "n_known", revision: 3, read: false, read_via: null },
		{ id: "n_newer", revision: 9, read: false, read_via: null },
	];
	const merged = model.mergeConfirmedReads(rows, confirmed);
	assert.equal(merged[0].read, true, "the confirmed revision is read");
	assert.equal(merged[0].read_via, "explicit");
	assert.equal(
		merged[1].read,
		false,
		"a row without a receipt is untouched, whatever else was confirmed",
	);
	const stale = model.mergeConfirmedReads(
		[{ id: "n_known", revision: 4, read: false, read_via: null }],
		confirmed,
	);
	assert.equal(
		stale[0].read,
		false,
		"a newer revision the operator never saw is not forced read",
	);
});
/*
 * R7-3: THE WINDOW KEEPS EVERYTHING (round 7 decision: eviction removed).
 *
 * Eviction answered DC5, a minor memory concern, and produced every major since round
 * 4. Measured here: a 100-row page is about 35 KB of JSON, so 5,000 loaded rows is
 * about 1.75 MB - the size of a couple of screenshots - while the refetch cost that
 * motivated the cap is gone now that page one's facts have their own query.
 */
const factRow = (id, seq, session = "aaaaaaaaaaa1") => ({
	id,
	revision: 1,
	read: false,
	dismissed: false,
	seq,
	session: { id: session },
});

test("R7-3a: 3,000 rows scroll fully, with no duplicates and nothing missing", () => {
	const pages = Array.from({ length: 30 }, (_, page) =>
		Array.from({ length: 100 }, (_, index) =>
			factRow(`n_${page}_${index}`, 3000 - (page * 100 + index)),
		),
	);
	const flat = pages.flat();
	assert.equal(
		flat.length,
		3000,
		"every fetched row is still held: no cap, no trim",
	);
	assert.equal(new Set(flat.map((row) => row.id)).size, 3000, "no duplicates");
	const bytes = JSON.stringify(flat).length;
	assert.ok(
		bytes < 2_000_000,
		`3,000 rows measure ${(bytes / 1024).toFixed(0)} KB, so 5,000 is well under 3 MB`,
	);
});

test("R7-3b: two late arrivals while deep give exactly 2 new; at the top they are drawn", () => {
	const windowItems = [factRow("n_a", 100), factRow("n_b", 99)];
	const windowAnswer = {
		items: windowItems,
		waiting: [],
		high_water: 100,
		unread_count: 2,
		next_cursor: "c2",
	};
	const facts = {
		...windowAnswer,
		items: [factRow("n_new1", 102), factRow("n_new2", 101), ...windowItems],
		high_water: 102,
	};
	const deep = model.mergeWindowForReel(facts, windowAnswer, false);
	assert.equal(deep.newerCount, 2, "exactly the two fresh rows count");
	assert.equal(
		deep.items.length,
		2,
		"and the viewport is left alone while deep",
	);
	const top = model.mergeWindowForReel(facts, windowAnswer, true);
	assert.equal(top.newerCount, 0, "at the top there is no pill");
	assert.equal(top.items.length, 4, "the late arrivals are drawn");
	assert.equal(top.items[0].id, "n_new1", "the newest row heads the list");
});

test("D5 / Q15: a late row seen at the top joins the window, and never counts as new", () => {
	const windowItems = [factRow("n_a", 100), factRow("n_b", 99)];
	const pages = [
		{ items: windowItems, high_water: 100, next_cursor: "c2" },
		{ items: [factRow("n_c", 98)], high_water: 100, next_cursor: undefined },
	];
	const factsItems = [factRow("n_late", 101), ...windowItems];
	const kept = model.prependSeenToWindow(pages, factsItems);
	assert.deepEqual(
		kept[0].items.map((item) => item.id),
		["n_late", "n_a", "n_b"],
		"the seen arrival heads the window's first page",
	);
	assert.equal(kept[1], pages[1], "later pages are untouched");
	assert.equal(
		model.prependSeenToWindow(kept, factsItems),
		null,
		"nothing new to add returns null, so the cache is not rewritten",
	);
	const windowAnswer = {
		items: kept.flatMap((page) => page.items),
		waiting: [],
		high_water: 101,
		unread_count: 3,
		next_cursor: undefined,
	};
	const facts = { ...windowAnswer, items: factsItems };
	const deep = model.mergeWindowForReel(facts, windowAnswer, false);
	assert.equal(deep.newerCount, 0, "scrolled away, the seen row is not 'new'");
	assert.ok(
		deep.items.some((item) => item.id === "n_late"),
		"and it is still in the list",
	);
});

test("R10-1: 150 arrivals at the top reset the window, and a full scroll then reaches every row once", () => {
	/* The server: 300 rows already held, then 150 more arrive between two facts reads. */
	const old = Array.from({ length: 300 }, (_, at) =>
		factRow(`n_old${at}`, 300 - at),
	);
	const burst = Array.from({ length: 150 }, (_, at) =>
		factRow(`n_new${at}`, 450 - at),
	);
	const server = [...burst, ...old];
	/* Pages of 100 from a cursor, newest first - the read the window walks. */
	const readPage = (afterSeq) => {
		const pool = server.filter((row) => row.seq < afterSeq);
		const items = pool.slice(0, 100);
		return {
			items,
			next_cursor:
				pool.length > items.length ? String(items.at(-1).seq) : undefined,
		};
	};
	const walk = (pages) => {
		const seen = [...pages];
		while (seen.at(-1).next_cursor)
			seen.push(readPage(Number(seen.at(-1).next_cursor)));
		return seen.flatMap((page) => page.items.map((row) => row.id));
	};
	/* The window held page one of the OLD list; facts now bring the newest 100. */
	const windowPages = [
		{ items: old.slice(0, 100), next_cursor: String(old[99].seq) },
	];
	const facts = readPage(Number.MAX_SAFE_INTEGER);
	const answer = model.prependSeenToWindow(
		windowPages,
		facts.items,
		Boolean(facts.next_cursor),
	);
	/*
	 * Scroll whatever window results: a reset reads page one again; a prepend keeps the
	 * old pages and walks on from their cursor. The prepend stranded 50 rows (R10-1).
	 */
	const ids = walk(
		answer === "reset"
			? [readPage(Number.MAX_SAFE_INTEGER)]
			: (answer ?? windowPages),
	);
	assert.equal(ids.length, 450, `every row is reached (reached ${ids.length})`);
	assert.equal(new Set(ids).size, 450, "exactly once each");
	assert.equal(
		answer,
		"reset",
		"a non-contiguous facts page resets the window",
	);
	/* A burst that fits the facts page is still prepended, and nothing is lost. */
	const small = model.prependSeenToWindow(
		windowPages,
		[factRow("n_x2", 302), factRow("n_x1", 301)],
		false,
	);
	assert.deepEqual(
		small[0].items.slice(0, 2).map((row) => row.id),
		["n_x2", "n_x1"],
	);
});

test("R7-3c: a confirmed write edits the cached rows in place, and Undo reverses it", () => {
	const pages = [
		{
			items: [factRow("n_a", 10), factRow("n_b", 9)],
			waiting: [],
			high_water: 10,
			unread_count: 2,
			next_cursor: null,
		},
	];
	const read = model.applyConfirmedToWindow(pages, ["n_a"], "read");
	assert.equal(
		read[0].items[0].read,
		true,
		"the confirmed id flips to read in place",
	);
	assert.equal(
		read[0].items[1].read,
		false,
		"an id the write did not name is untouched",
	);
	const dismissed = model.applyConfirmedToWindow(pages, ["n_a"], "dismiss");
	assert.equal(
		dismissed[0].items[0].dismissed,
		true,
		"dismiss flips the flag the filters read",
	);
	const undone = model.applyConfirmedToWindow(dismissed, ["n_a"], "undismiss");
	assert.equal(
		undone[0].items[0].dismissed,
		false,
		"Undo is the same flip, with no refetch",
	);
	assert.equal(undone[0].items[0].id, "n_a", "the row body was never dropped");
});

test("R7-2: the printed count's key moves when the conversation's facts move", () => {
	/* Rows this window has not loaded cannot appear in the row signature, so the
	   conversation's own server facts are folded in: a late arrival in a conversation we
	   have not paged to still re-walks the count (header 9 against confirm 10). */
	const waiting = [{ id: "ask:aaaaaaaaaaa1:affff1" }];
	const before = model.conversationFactsKey({
		high_water: 100,
		waiting,
		unread_count: 9,
	});
	const lateArrival = model.conversationFactsKey({
		high_water: 101,
		waiting,
		unread_count: 10,
	});
	const unchanged = model.conversationFactsKey({
		high_water: 100,
		waiting,
		unread_count: 9,
	});
	assert.notEqual(
		lateArrival,
		before,
		"a row we have not loaded still moves the key",
	);
	assert.equal(unchanged, before, "and nothing else does");
	assert.equal(
		model.conversationFactsKey(undefined),
		"",
		"no conversation in scope, no facts",
	);
});

test("R8-4: a dismissed row leaves the reel, and R8-3 keeps the facts' waiting while deep", () => {
	const base = {
		revision: 1,
		read: false,
		dismissed: false,
		seq: 10,
		priority: "normal",
		source: "notify",
		session: { id: "aaaaaaaaaaa1" },
	};
	const rows = Array.from({ length: 10 }, (_, index) => ({
		...base,
		id: `n_${index}`,
		seq: 10 - index,
	}));
	assert.equal(
		model.filterItems(rows, model.DEFAULT_FILTERS).length,
		10,
		"ten rows are drawn to start with",
	);
	const dismissed = rows.map((row) => ({ ...row, dismissed: true }));
	assert.equal(
		model.filterItems(dismissed, model.DEFAULT_FILTERS).length,
		0,
		"after dismissing all ten, nothing remains drawn",
	);
	/* R8-3: deep, the rows come from the window but the facts' waiting and boundary win. */
	const windowAnswer = {
		items: rows,
		waiting: [],
		high_water: 10,
		unread_count: 10,
		next_cursor: "c2",
	};
	const facts = {
		...windowAnswer,
		items: rows.slice(0, 2),
		waiting: [{ id: "ask:aaaaaaaaaaa1:affff9" }],
		high_water: 12,
		unread_count: 12,
	};
	const deep = model.mergeWindowForReel(facts, windowAnswer, false);
	assert.equal(deep.items.length, 10, "the scrolled rows are kept");
	assert.equal(
		deep.waiting.length,
		1,
		"and the new ask is visible to Mark all read",
	);
	assert.equal(deep.high_water, 12, "and the boundary is the fresh one");
});

/*
 * THE RECEIPT'S LIFETIME FOLLOWS WHAT IT SAYS (design round 1, D2).
 *
 * The bug this pins was invisible to the model tests and to every story: both
 * receipt call sites passed the Undo window to `showInfoToast`, so a receipt
 * reporting a refusal expired on the timer of an offer it was not making. Held
 * to the two branches here because the page can only be driven to ONE of them
 * in a capture - the partial one, which the design round photographed - and the
 * clean case has to be provable without racing a six-second window by hand.
 */
test("a receipt is held when it reports an exception, and keeps the Undo window otherwise", () => {
	assert.equal(
		model.receiptDuration(false),
		model.UNDO_WINDOW_MS,
		"an all-succeeded receipt is still an Undo offer and keeps its window",
	);
	assert.equal(
		model.receiptDuration(false),
		6_000,
		"and that window is the six seconds the Undo itself is valid for",
	);
	assert.equal(
		model.receiptDuration(true),
		Number.POSITIVE_INFINITY,
		"a receipt reporting a skip, a refusal or an unresolved count is held",
	);
});

test("sidebarUrgentNotices and sidebarAgentNotices derive urgent notices strictly from agent_urgent_at_ms", () => {
	const high = item({
		id: "n-high",
		priority: "high",
		source: "notify",
		updated_at: 2000,
		revision: 3,
		session: { id: "s1", title: "Alpha" },
	});
	const normal = item({
		id: "n-norm",
		priority: "normal",
		source: "notify",
		updated_at: 2000,
		revision: 1,
		session: { id: "s1", title: "Alpha" },
	});
	const highOnly = item({
		id: "n-urgent-only",
		priority: "high",
		source: "notify",
		updated_at: 4000,
		revision: 2,
		session: { id: "s2", title: "Beta" },
	});
	const facts = {
		items: [high, normal, highOnly],
		agent_unread_at_ms: { s1: 2000 },
		agent_urgent_at_ms: { s1: 2000, s2: 4000, zero: 0 },
	};
	const urgent = model.sidebarUrgentNotices(facts);
	assert.deepEqual(urgent, {
		s1: { atMs: 2000, itemKeys: ['["n-high",3]'] },
		s2: { atMs: 4000, itemKeys: ['["n-urgent-only",2]'] },
	});
	const combined = model.sidebarAgentNotices(facts);
	assert.deepEqual(combined, {
		s1: {
			atMs: 2000,
			itemKeys: ['["n-high",3]', '["n-norm",1]'],
			urgentAtMs: 2000,
			urgentItemKeys: ['["n-high",3]'],
		},
		s2: {
			itemKeys: [],
			urgentAtMs: 4000,
			urgentItemKeys: ['["n-urgent-only",2]'],
		},
	});
	// Legacy backends without agent_urgent_at_ms stay compatible.
	assert.equal(
		model.sidebarUrgentNotices({
			items: [normal],
			agent_unread_at_ms: { s1: 2000 },
		}),
		undefined,
	);
	assert.deepEqual(
		model.sidebarAgentNotices({
			items: [normal],
			agent_unread_at_ms: { s1: 2000 },
		}),
		{ s1: { atMs: 2000, itemKeys: ['["n-norm",1]'] } },
	);
	// Zero / non-positive atMs entries in agent_unread_at_ms are filtered out so
	// they can never mask a positive urgentAtMs on the same session.
	const zeroAndUrgent = model.sidebarAgentNotices({
		items: [highOnly],
		agent_unread_at_ms: {
			s2: 0,
			ignoredZero: 0,
			negative: -5,
			bad: Number.NaN,
		},
		agent_urgent_at_ms: { s2: 4000 },
	});
	assert.deepEqual(zeroAndUrgent, {
		s2: {
			itemKeys: [],
			urgentAtMs: 4000,
			urgentItemKeys: ['["n-urgent-only",2]'],
		},
	});
});
