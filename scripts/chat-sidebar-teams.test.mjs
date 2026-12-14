/**
 * The Teams roster's rules: usage aggregation, scope-expansion stability,
 * frecency scoring and alphabetical tie-breaking by visible display name.
 *
 *     node --test scripts/chat-sidebar-teams.test.mjs
 *
 * WHY THIS FILE EXISTS: `ChatSidebar` cannot be rendered directly by this
 * repository's `node:test` suite, so the ordering and usage rules live in the
 * pure module `chat-sidebar-teams.ts` and are bundled and driven directly here.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const ROOT = process.cwd();

const bundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/features/chat/chat-sidebar-teams";',
		resolveDir: ROOT,
		loader: "ts",
	},
	alias: {
		"@features": `${ROOT}/src/renderer/src/features`,
		"@shared": `${ROOT}/src/renderer/src/shared`,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});

const {
	TEAM_RECENCY_HALF_LIFE_DAYS,
	orderTeamRows,
	scopeOnlySessionIds,
	teamFrecencyScore,
	teamUsageMap,
} = await import(
	`data:text/javascript;base64,${Buffer.from(
		bundle.outputFiles[0].text,
	).toString("base64")}`
);

/* ------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------ */

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const daysAgoMs = (days) => NOW - days * DAY_MS;
const daysAgoSec = (days) => Math.floor(daysAgoMs(days) / 1000);

const team = (name, label = null) => ({ name, label });

const session = (id, teamName, updatedAtSec, over = {}) => ({
	session_id: id,
	updated_at: updatedAtSec,
	binding: { agent: null, team: teamName },
	...over,
});

const scopeState = (ids) => ({
	ids,
	nextCursor: null,
	loading: false,
	error: null,
	at: 1,
});

const lookup = (table) => (row) => table[row.name];

/* ------------------------------------------------------------------ *
 * Frecency scoring
 * ------------------------------------------------------------------ */

test("teamFrecencyScore matches log2(1 + count) + 0.5 ** (ageDays / 7)", () => {
	assert.equal(TEAM_RECENCY_HALF_LIFE_DAYS, 7);
	assert.equal(teamFrecencyScore({ count: 0, recencyMs: null }, NOW), 0);
	assert.equal(
		teamFrecencyScore({ count: 1, recencyMs: NOW }, NOW),
		Math.log2(2) + 1,
	);
	assert.equal(
		teamFrecencyScore({ count: 3, recencyMs: daysAgoMs(7) }, NOW),
		Math.log2(4) + 0.5,
	);
	assert.equal(
		teamFrecencyScore({ count: 15, recencyMs: null }, NOW),
		Math.log2(16),
	);
});

test("frecency trade-off: active recent team overtakes stale low-count team while heavy users stay on top", () => {
	const heavy = team("lopdev", "Local Operator Development");
	const activeRecent = team("botddev", "Block of the Dead Development");
	const staleTwo = team("pergamondev", "Pergamon Development");

	const ordered = orderTeamRows([staleTwo, activeRecent, heavy], {
		now: NOW,
		usage: lookup({
			lopdev: { count: 20, recencyMs: daysAgoMs(14) },
			botddev: { count: 1, recencyMs: NOW },
			pergamondev: { count: 2, recencyMs: daysAgoMs(14) },
		}),
	});

	assert.deepEqual(
		ordered.map((entry) => entry.name),
		["lopdev", "botddev", "pergamondev"],
		"1 chat today (score 2.0) overtakes 2 chats 14d ago (score ~1.835), while 20 chats 14d ago (~4.64) stays first",
	);
});

/* ------------------------------------------------------------------ *
 * Realistic roster and alphabetical tie-breaking
 * ------------------------------------------------------------------ */

test("realistic operator roster ranks frequent/recent teams first and sorts unused teams by display label", () => {
	const roster = [
		team("bioinformatics", "Bioinformatics"),
		team("botddev", "Block of the Dead Development"),
		team("content", "Content"),
		team("data-quality", "Data Quality"),
		team("fashiondash", "LooksByHala: Lash Dash"),
		team("helpdesk", "Helpdesk"),
		team("lopdev", "Local Operator Development"),
		team("marketing", "Marketing"),
		team("minervadev", "Minerva Development"),
		team("pergamondev", "Pergamon Development"),
		team("radientdev", "Radient Development"),
		team("venture-diligence", "Venture Diligence"),
	];

	const ordered = orderTeamRows(roster, {
		now: NOW,
		usage: lookup({
			lopdev: { count: 581, recencyMs: NOW },
			minervadev: { count: 178, recencyMs: daysAgoMs(1) },
			radientdev: { count: 12, recencyMs: daysAgoMs(2) },
			pergamondev: { count: 2, recencyMs: daysAgoMs(14) },
			botddev: { count: 1, recencyMs: NOW },
			content: { count: 1, recencyMs: daysAgoMs(5) },
		}),
	});

	assert.deepEqual(
		ordered.map((entry) => entry.name),
		[
			"lopdev",
			"minervadev",
			"radientdev",
			"botddev",
			"pergamondev",
			"content",
			"bioinformatics",
			"data-quality",
			"helpdesk",
			"fashiondash",
			"marketing",
			"venture-diligence",
		],
		"frequent/recent teams lead; unused fashiondash (LooksByHala: Lash Dash) sorts under L between Helpdesk and Marketing",
	);
});

test("equal counts break by recency descending, known recency before null, then alphabetically", () => {
	const roster = [
		team("zeta", "Zeta"),
		team("alpha", "Alpha"),
		team("recent", "Recent"),
		team("older", "Older"),
		team("unknown-b", "Beta Unknown"),
		team("unknown-a", "Alpha Unknown"),
	];

	const ordered = orderTeamRows(roster, {
		now: NOW,
		usage: lookup({
			zeta: { count: 4, recencyMs: daysAgoMs(2) },
			alpha: { count: 4, recencyMs: daysAgoMs(2) },
			recent: { count: 4, recencyMs: daysAgoMs(1) },
			older: { count: 4, recencyMs: daysAgoMs(6) },
			"unknown-b": { count: 4, recencyMs: null },
			"unknown-a": { count: 4, recencyMs: null },
		}),
	});

	assert.deepEqual(
		ordered.map((entry) => entry.name),
		["recent", "alpha", "zeta", "older", "unknown-a", "unknown-b"],
	);
});

test("unused and tied teams sort alphabetically by display label, case-insensitively, naturally, with slug tiebreak", () => {
	const roster = [
		team("team-10"),
		team("team-2"),
		team("team-1"),
		team("z-slug", "Shared Label"),
		team("a-slug", "Shared Label"),
		team("fashiondash", "LooksByHala: Lash Dash"),
		team("blank-label", "   "),
		team("upper-alpha", "Alpha"),
		team("lower-alpha", "alpha"),
		team("gamma", "gamma"),
	];

	const ordered = orderTeamRows(roster, {
		now: NOW,
		usage: () => undefined,
	});

	// Exact-locale case tie-breaking follows the host runtime's `localeCompare`
	// (lowercase-first in `en_US`, uppercase-first in `da_DK`), while identical
	// display labels (`Shared Label`) always break strictly by wire slug.
	const expectedAlphaPair = ["alpha", "Alpha"]
		.sort((a, b) => a.localeCompare(b))
		.map((label) => (label === "alpha" ? "lower-alpha" : "upper-alpha"));

	assert.deepEqual(
		ordered.map((entry) => entry.name),
		[
			...expectedAlphaPair,
			"blank-label",
			"gamma",
			"fashiondash",
			"a-slug",
			"z-slug",
			"team-1",
			"team-2",
			"team-10",
		],
	);
});

test("used band strictly precedes unused band even when an ancient recency timestamp decays to 0", () => {
	const ancientUsage = { count: 0, recencyMs: 1_000 };
	assert.equal(
		teamFrecencyScore(ancientUsage, NOW),
		0,
		"sanity check: IEEE-754 underflows ancient exponential decay to 0",
	);

	const ordered = orderTeamRows(
		[team("aaa-unused", "AAA Unused"), team("zzz-ancient", "ZZZ Ancient")],
		{
			now: NOW,
			usage: lookup({
				"zzz-ancient": ancientUsage,
			}),
		},
	);

	assert.deepEqual(
		ordered.map((entry) => entry.name),
		["zzz-ancient", "aaa-unused"],
		"a used team whose score decayed to 0 still outranks every never-used team",
	);
});

/* ------------------------------------------------------------------ *
 * Usage aggregation & scope-expansion stability
 * ------------------------------------------------------------------ */

test("teamUsageMap merges catalogue counts (team-only) via Math.max and handles legacy counts === null", () => {
	const rows = [
		session("s1", "lopdev", daysAgoSec(0)),
		session("s2", "lopdev", daysAgoSec(2)),
		session("s3", "fresh-team", daysAgoSec(0)),
		session("s4", "fresh-team", daysAgoSec(1)),
		session("s5", "archived-team", daysAgoSec(0), { archived: true }),
		session("s6", null, daysAgoSec(0), {
			binding: { agent: "coder", team: null },
		}),
		{ session_id: "s7", updated_at: daysAgoSec(0), binding: null },
		session("s8", "no-clock-team", null),
		session("s9", "excluded-team", daysAgoSec(0)),
	];

	const counts = {
		total: 610,
		active: 14,
		unbound: 5,
		scopes: [
			{ kind: "team", name: "lopdev", total: 581, active: 12 },
			{ kind: "team", name: "fresh-team", total: 1, active: 1 },
			{ kind: "team", name: "off-head-team", total: 9, active: 0 },
			{ kind: "agent", name: "coder", total: 42, active: 2 },
			{ kind: "team", name: "zero-team", total: 0, active: 0 },
		],
	};

	const withCounts = teamUsageMap(rows, counts, {
		excludeSessionIds: new Set(["s9"]),
	});

	assert.deepEqual(withCounts.get("lopdev"), {
		count: 581,
		recencyMs: daysAgoSec(0) * 1000,
	});
	assert.deepEqual(withCounts.get("fresh-team"), {
		count: 2,
		recencyMs: daysAgoSec(0) * 1000,
	});
	assert.deepEqual(withCounts.get("off-head-team"), {
		count: 9,
		recencyMs: null,
	});
	assert.deepEqual(withCounts.get("no-clock-team"), {
		count: 1,
		recencyMs: null,
	});
	assert.equal(
		withCounts.get("coder"),
		undefined,
		"agent scopes are never merged into team usage",
	);
	assert.equal(
		withCounts.get("archived-team"),
		undefined,
		"archived rows do not contribute to team usage",
	);
	assert.equal(
		withCounts.get("excluded-team"),
		undefined,
		"excluded session IDs do not contribute to team usage",
	);
	assert.equal(withCounts.get("zero-team"), undefined);

	// Legacy daemon: counts === null falls back to heldCount.
	const legacy = teamUsageMap(rows, null, {
		excludeSessionIds: new Set(["s9"]),
	});
	assert.deepEqual(legacy.get("lopdev"), {
		count: 2,
		recencyMs: daysAgoSec(0) * 1000,
	});
	assert.equal(legacy.get("off-head-team"), undefined);
});

test("teamUsageMap reads the active clock (updated_at), never created_at", () => {
	const rows = [
		session("s1", "alpha", daysAgoSec(10), { created_at: daysAgoSec(0) }),
		session("s2", "beta", daysAgoSec(1), { created_at: daysAgoSec(30) }),
	];
	const usage = teamUsageMap(rows, null);
	assert.equal(usage.get("alpha")?.recencyMs, daysAgoSec(10) * 1000);
	assert.equal(usage.get("beta")?.recencyMs, daysAgoSec(1) * 1000);
});

test("scopeOnlySessionIds excludes only scope-exclusive IDs and keeps team order stable on expand", () => {
	const head = {
		pageIds: ["head-1", "shared-head"],
		tailIds: ["tail-1", "shared-tail"],
	};
	const scopes = {
		"team:old-team": scopeState(["shared-head", "scope-only-1", "shared-tail"]),
		"team:other": scopeState(["scope-only-2", "scope-only-1"]),
	};

	const only = scopeOnlySessionIds(scopes, head);
	assert.deepEqual([...only].sort(), ["scope-only-1", "scope-only-2"]);

	const counts = {
		total: 5,
		active: 0,
		unbound: 0,
		scopes: [
			{ kind: "team", name: "peer-a", total: 3, active: 0 },
			{ kind: "team", name: "peer-b", total: 3, active: 0 },
		],
	};
	const roster = [team("peer-a"), team("peer-b")];

	// Before expanding `peer-b`: neither is on the head page, so alphabetical order holds.
	const beforeRows = [session("head-1", "other-team", daysAgoSec(0))];
	const beforeOrder = orderTeamRows(roster, {
		now: NOW,
		usage: (entry) =>
			teamUsageMap(beforeRows, counts, {
				excludeSessionIds: scopeOnlySessionIds({}, head),
			}).get(entry.name),
	});

	// After expanding `peer-b`: its lazily loaded session enters `rows` and `scopes`,
	// but NOT `head`. Excluding scope-only IDs keeps `peer-b` from jumping above `peer-a`.
	const afterRows = [
		...beforeRows,
		session("scope-only-peer-b", "peer-b", daysAgoSec(1)),
	];
	const afterScopes = {
		"team:peer-b": scopeState(["scope-only-peer-b"]),
	};
	const afterOrder = orderTeamRows(roster, {
		now: NOW,
		usage: (entry) =>
			teamUsageMap(afterRows, counts, {
				excludeSessionIds: scopeOnlySessionIds(afterScopes, head),
			}).get(entry.name),
	});

	assert.deepEqual(
		beforeOrder.map((entry) => entry.name),
		["peer-a", "peer-b"],
	);
	assert.deepEqual(
		afterOrder.map((entry) => entry.name),
		["peer-a", "peer-b"],
		"expanding an older team must not jump it above equal-count peers",
	);
});

/* ------------------------------------------------------------------ *
 * Defensive edge cases
 * ------------------------------------------------------------------ */

test("clock skew, non-finite/negative values, empty roster, and input immutability", () => {
	// Future timestamp clamps ageDays to 0 (recency term = 1, never > 1).
	assert.equal(
		teamFrecencyScore({ count: 1, recencyMs: NOW + 10 * DAY_MS }, NOW),
		teamFrecencyScore({ count: 1, recencyMs: NOW }, NOW),
	);

	// Negative / non-finite values degrade cleanly without NaN.
	assert.equal(teamFrecencyScore({ count: -5, recencyMs: null }, NOW), 0);
	assert.equal(
		teamFrecencyScore({ count: Number.NaN, recencyMs: Number.NaN }, NOW),
		0,
	);
	assert.equal(
		teamFrecencyScore(
			{ count: Number.POSITIVE_INFINITY, recencyMs: Number.NEGATIVE_INFINITY },
			NOW,
		),
		0,
	);
	assert.equal(
		teamFrecencyScore({ count: 3, recencyMs: NOW }, Number.NaN),
		Math.log2(4),
	);

	// Empty roster.
	assert.deepEqual(
		orderTeamRows([], {
			now: NOW,
			usage: () => ({ count: 5, recencyMs: NOW }),
		}),
		[],
	);

	// Input immutability and single usage read per row.
	const input = [team("zeta"), team("alpha"), team("mid")];
	const snapshot = input.map((entry) => entry.name);
	let calls = 0;
	const ordered = orderTeamRows(input, {
		now: NOW,
		usage: (entry) => {
			calls += 1;
			return entry.name === "mid"
				? { count: 2, recencyMs: NOW }
				: { count: -1, recencyMs: Number.NaN };
		},
	});
	assert.deepEqual(
		input.map((entry) => entry.name),
		snapshot,
		"input array is never mutated",
	);
	assert.equal(calls, input.length, "usage lookup runs once per row");
	assert.deepEqual(
		ordered.map((entry) => entry.name),
		["mid", "alpha", "zeta"],
	);
});
