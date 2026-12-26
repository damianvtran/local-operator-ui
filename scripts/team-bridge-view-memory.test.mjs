import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/**
 * The persisted "where the reader was" record (`team-bridge-view-memory.ts`),
 * executed through esbuild so the test runs the SAME TypeScript the renderer
 * bundles - the house pattern of `team-bridge-scope-preference.test.mjs`. The
 * container behaviour it feeds is proven through the real page in
 * `team-bridge-view-restore.test.mjs`; this suite pins the storage contract:
 * per account, per scope, tolerant of anything a hand edit or a downgrade can
 * leave behind, and never throwing into the page.
 */
const bundle = await build({
	stdin: {
		contents: `export * from "./src/renderer/src/features/team-bridge/team-bridge-view-memory";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "neutral",
	write: false,
});
const memory = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const KEY = memory.VIEW_MEMORY_KEY;

function fakeStorage(initial) {
	const map = new Map(
		initial === undefined ? [] : [[KEY, JSON.stringify(initial)]],
	);
	return {
		map,
		getItem: (key) => (map.has(key) ? map.get(key) : null),
		setItem: (key, value) => void map.set(key, String(value)),
	};
}

const channel = { target: { type: "conversation", id: "bcv_launch" } };

test("each scope keeps its own view, and the last write names the current scope", () => {
	const storage = fakeStorage();
	memory.writeViewMemory(storage, "acct-1", "org_a", channel);
	memory.writeViewMemory(storage, "acct-1", "org_b", {
		target: { type: "person", accountId: "acct-peer" },
	});
	memory.writeViewMemory(storage, "acct-1", "all", {
		target: { type: "conversation", id: "bcv_union" },
	});
	assert.deepEqual(
		memory.readViewMemory(storage, "acct-1", "org_a").target,
		channel.target,
	);
	assert.deepEqual(memory.readViewMemory(storage, "acct-1", "org_b").target, {
		type: "person",
		accountId: "acct-peer",
	});
	assert.equal(
		memory.readViewMemory(storage, "acct-1", "all").target.id,
		"bcv_union",
	);
	assert.equal(memory.readLastScope(storage, "acct-1"), "all");
});

test("a view flushed for one scope can name another as current (unmount across a switch)", () => {
	const storage = fakeStorage();
	memory.writeViewMemory(storage, "acct-1", "org_a", channel, "org_b");
	assert.equal(memory.readLastScope(storage, "acct-1"), "org_b");
	assert.ok(memory.readViewMemory(storage, "acct-1", "org_a"));
});

test("writeLastScope moves the current scope and keeps every view", () => {
	const storage = fakeStorage();
	memory.writeViewMemory(storage, "acct-1", "org_a", channel);
	memory.writeLastScope(storage, "acct-1", "org_b");
	assert.equal(memory.readLastScope(storage, "acct-1"), "org_b");
	assert.deepEqual(
		memory.readViewMemory(storage, "acct-1", "org_a").target,
		channel.target,
	);
});

test("accounts never read each other's record, and a write keeps the other account", () => {
	const storage = fakeStorage();
	memory.writeViewMemory(storage, "acct-1", "org_a", channel);
	memory.writeViewMemory(storage, "acct-2", "org_a", {
		target: { type: "conversation", id: "bcv_other" },
	});
	assert.equal(
		memory.readViewMemory(storage, "acct-1", "org_a").target.id,
		"bcv_launch",
	);
	assert.equal(memory.readViewMemory(storage, "acct-3", "org_a"), null);
	assert.equal(memory.readLastScope(storage, "acct-3"), undefined);
});

test("every target kind round-trips: channel/group, person DM, agent DM, compose", () => {
	const storage = fakeStorage();
	const targets = [
		{ type: "conversation", id: "bcv_group" },
		{ type: "person", accountId: "acct-peer" },
		{ type: "chief", accountId: "acct-peer" },
		{
			type: "compose",
			recipients: [
				{ kind: "human", accountId: "acct-peer", label: "Peer" },
				{
					kind: "agent",
					accountId: "acct-peer",
					endpointId: "ep_1",
					label: "Peer's agent",
				},
			],
		},
	];
	for (const target of targets) {
		memory.writeViewMemory(storage, "acct-1", "org_a", { target });
		assert.deepEqual(
			memory.readViewMemory(storage, "acct-1", "org_a").target,
			target,
		);
	}
});

test("quick view, thread and scroll round-trip; thread and scroll only apply to their own target", () => {
	const storage = fakeStorage();
	const now = Date.now();
	memory.writeViewMemory(storage, "acct-1", "org_a", {
		target: { type: "conversation", id: "bcv_launch" },
		quickView: "drafts",
		thread: {
			tenantId: "org_a",
			conversationId: "bcv_launch",
			rootId: "msg_root",
		},
		scroll: {
			messageId: "msg_7",
			offset: -12,
			targetKey: "conversation:bcv_launch",
		},
		scrollSavedAt: now,
	});
	const view = memory.readViewMemory(storage, "acct-1", "org_a");
	assert.equal(view.quickView, "drafts");
	assert.equal(view.scrollSavedAt, now);
	assert.deepEqual(view.scroll, {
		messageId: "msg_7",
		offset: -12,
		targetKey: "conversation:bcv_launch",
	});
	assert.equal(memory.rememberedThread(view).rootId, "msg_root");
	assert.deepEqual(memory.rememberedScroll(view, view.target), {
		messageId: "msg_7",
		offset: -12,
	});
	// The same record, read for another target, restores no position.
	assert.equal(
		memory.rememberedScroll(view, { type: "conversation", id: "bcv_other" }),
		null,
	);
	// A thread naming another conversation is never reopened.
	assert.equal(
		memory.rememberedThread({
			...view,
			thread: { ...view.thread, conversationId: "bcv_other" },
		}),
		null,
	);
});

test("a corrupt or foreign record reads as nothing and never throws", () => {
	const cases = [
		"not json",
		"null",
		"[]",
		JSON.stringify({ "acct-1": "org_a" }),
		JSON.stringify({ "acct-1": { scope: 42, scopes: [] } }),
		JSON.stringify({
			"acct-1": {
				scope: "org_a",
				scopes: { org_a: { target: { type: "conversation", id: "" } } },
			},
		}),
		JSON.stringify({
			"acct-1": {
				scope: "org_a",
				scopes: { org_a: { target: { type: "bogus", id: "x" } } },
			},
		}),
	];
	for (const raw of cases) {
		const storage = { getItem: () => raw, setItem: () => {} };
		assert.doesNotThrow(() =>
			memory.readViewMemory(storage, "acct-1", "org_a"),
		);
		assert.equal(memory.readViewMemory(storage, "acct-1", "org_a"), null, raw);
	}
	// Bad optional fields are dropped; the target still restores.
	const storage = fakeStorage({
		"acct-1": {
			scope: "org_a",
			scopes: {
				org_a: {
					target: { type: "conversation", id: "bcv_launch" },
					quickView: "nonsense",
					thread: { rootId: 7 },
					scroll: { messageId: "m", offset: "far" },
				},
			},
		},
	});
	assert.deepEqual(memory.readViewMemory(storage, "acct-1", "org_a"), {
		target: { type: "conversation", id: "bcv_launch" },
	});
});

test("a store that refuses writes costs only the memory", () => {
	const storage = {
		getItem: () => null,
		setItem: () => {
			throw new Error("quota exceeded");
		},
	};
	assert.doesNotThrow(() =>
		memory.writeViewMemory(storage, "acct-1", "org_a", channel),
	);
	assert.doesNotThrow(() => memory.writeLastScope(storage, "acct-1", "org_a"));
});

test("a conversation target's tenant round-trips; older and malformed records read without it", () => {
	/* The tenant lets a cold open start the conversation's history alongside the
	   list (`prefetchTeamBridgeLanding`). It is only kept for a conversation
	   target, only when it is a plausible id, and its absence is the old shape. */
	const storage = fakeStorage();
	const target = { type: "conversation", id: "c1" };
	memory.writeViewMemory(storage, "acct-1", "all", {
		target,
		tenantId: "org_a",
	});
	assert.equal(
		memory.readViewMemory(storage, "acct-1", "all").tenantId,
		"org_a",
	);
	memory.writeViewMemory(storage, "acct-1", "all", { target });
	assert.equal(
		"tenantId" in memory.readViewMemory(storage, "acct-1", "all"),
		false,
		"a record without a tenant (an older build's) reads without one",
	);
	memory.writeViewMemory(storage, "acct-1", "all", { target, tenantId: 42 });
	assert.equal(
		memory.readViewMemory(storage, "acct-1", "all").tenantId,
		undefined,
	);
	memory.writeViewMemory(storage, "acct-1", "all", {
		target: { type: "person", accountId: "p1" },
		tenantId: "org_a",
	});
	assert.equal(
		memory.readViewMemory(storage, "acct-1", "all").tenantId,
		undefined,
		"a person target carries no conversation tenant",
	);
});

const SCROLL_TTL_MS = 5 * 60 * 1000;

test("rememberedScroll restores within the 5-minute TTL only, for the matching target", (t) => {
	let clock = Date.now();
	t.mock.method(Date, "now", () => clock);
	const target = { type: "conversation", id: "bcv_launch" };
	const scroll = {
		messageId: "msg_7",
		offset: -12,
		targetKey: "conversation:bcv_launch",
	};
	const measuredAt = clock;
	const view = { target, scroll, scrollSavedAt: measuredAt };

	clock = measuredAt + SCROLL_TTL_MS - 1000;
	assert.deepEqual(memory.rememberedScroll(view, target), {
		messageId: "msg_7",
		offset: -12,
	});
	clock = measuredAt + SCROLL_TTL_MS;
	assert.equal(memory.rememberedScroll(view, target), null);
	clock = measuredAt + SCROLL_TTL_MS + 1000;
	assert.equal(memory.rememberedScroll(view, target), null);

	// Wrong target / wrong targetKey never restores even when fresh.
	clock = measuredAt + 1000;
	assert.equal(
		memory.rememberedScroll(view, { type: "conversation", id: "bcv_other" }),
		null,
	);
	assert.equal(
		memory.rememberedScroll(
			{ ...view, scroll: { ...scroll, targetKey: "conversation:bcv_other" } },
			target,
		),
		null,
	);
	assert.equal(
		memory.rememberedScroll(
			{ target, scroll: null, scrollSavedAt: clock },
			target,
		),
		null,
	);
	assert.equal(memory.rememberedScroll(view, null), null);
});

test("missing or invalid scrollSavedAt restores newest while readViewMemory keeps target and scroll", () => {
	const target = { type: "conversation", id: "bcv_launch" };
	const scroll = {
		messageId: "msg_7",
		offset: -12,
		targetKey: "conversation:bcv_launch",
	};
	const expectedView = { target, scroll };

	for (const extra of [
		{}, // legacy record written before scrollSavedAt existed
		{ scrollSavedAt: null },
		{ scrollSavedAt: "1780000000000" },
		{ scrollSavedAt: Number.NaN }, // JSON-serialises to null
		{ scrollSavedAt: Number.POSITIVE_INFINITY },
	]) {
		const storage = fakeStorage({
			"acct-1": {
				scope: "org_a",
				scopes: { org_a: { target, scroll, ...extra } },
			},
		});
		const view = memory.readViewMemory(storage, "acct-1", "org_a");
		assert.deepEqual(view, expectedView);
		assert.equal(
			memory.rememberedScroll(view, target),
			null,
			JSON.stringify(extra),
		);
	}

	// In-memory non-finite numbers (never parsed from JSON) also refuse.
	for (const bad of [
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		"123",
		null,
		undefined,
	]) {
		assert.equal(
			memory.rememberedScroll({ target, scroll, scrollSavedAt: bad }, target),
			null,
		);
	}

	// Corrupt scroll drops BOTH scroll and scrollSavedAt so deepEqual({ target }) holds.
	const corrupt = fakeStorage({
		"acct-1": {
			scope: "org_a",
			scopes: {
				org_a: {
					target,
					scroll: { messageId: "m", offset: "far" },
					scrollSavedAt: Date.now(),
				},
			},
		},
	});
	const corruptView = memory.readViewMemory(corrupt, "acct-1", "org_a");
	assert.deepEqual(corruptView, { target });
	assert.equal(memory.rememberedScroll(corruptView, target), null);
});

test("re-saving a view for unrelated reasons never refreshes an old scrollSavedAt", (t) => {
	let clock = Date.now();
	t.mock.method(Date, "now", () => clock);
	const target = { type: "conversation", id: "bcv_launch" };
	const storage = fakeStorage();
	memory.writeViewMemory(storage, "acct-1", "org_a", {
		target,
		scroll: {
			messageId: "msg_7",
			offset: -12,
			targetKey: "conversation:bcv_launch",
		},
		scrollSavedAt: clock,
	});
	const measuredAt = clock;

	// Later, before expiry: an unrelated quickView write carries the original
	// timestamp forward; writeViewMemory persists it as given, and reading it
	// back after expiry still opens at newest.
	clock = measuredAt + 60_000;
	const midView = memory.readViewMemory(storage, "acct-1", "org_a");
	memory.writeViewMemory(storage, "acct-1", "org_a", {
		...midView,
		quickView: "drafts",
	});
	assert.equal(
		memory.readViewMemory(storage, "acct-1", "org_a").scrollSavedAt,
		measuredAt,
	);

	clock = measuredAt + SCROLL_TTL_MS + 1000;
	const expired = memory.readViewMemory(storage, "acct-1", "org_a");
	memory.writeViewMemory(storage, "acct-1", "org_a", { ...expired });
	const reread = memory.readViewMemory(storage, "acct-1", "org_a");
	assert.equal(reread.scrollSavedAt, measuredAt);
	assert.equal(memory.rememberedScroll(reread, target), null);

	// scroll: null never stores a restorable scrollSavedAt.
	memory.writeViewMemory(storage, "acct-1", "org_a", {
		target,
		scroll: null,
		scrollSavedAt: clock,
	});
	const nulled = memory.readViewMemory(storage, "acct-1", "org_a");
	// parseView omits scroll entirely when stored scroll is null.
	assert.equal(nulled.scroll ?? null, null);
	assert.equal(nulled.scrollSavedAt, undefined);
	assert.equal(memory.rememberedScroll(nulled, target), null);
});
