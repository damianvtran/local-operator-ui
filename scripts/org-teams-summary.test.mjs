/**
 * The Teams roster's summary rows (operator report, 2026-09-30: "just a list
 * view, it doesn't show a lot of information").
 *
 *     node --test scripts/org-teams-summary.test.mjs
 *
 * Four claims, each with the instrument that can falsify it.
 *
 * 1. THE HONESTY RULES ARE EXECUTED, NOT READ OFF JSX. `org-team-summary.ts`
 *    decides what the row may claim about an author's unvalidated data: a bare
 *    `v` for a missing version, `Invalid Date`, "updated" over a creation date and
 *    "3 days ago" over a timestamp from the future are all one careless
 *    expression away, so the module is bundled and called with each of them.
 *
 * 2. THE REAL ROSTER IS MOUNTED (jsdom, the shipped component, a stubbed
 *    transport) and asked the structural questions a frame cannot answer: one
 *    dialog trigger per tile, Add outside it, a bounded accessible description,
 *    and Escape returning focus. The list supplies the whole roster; previewing
 *    an organization team must never fetch its private brief.
 *
 * 3. LOADING AND SEARCH. A quiet skeleton precedes ordinary organization
 *    tiles, even when an id matches a public recommendation.
 *
 * 4. THE EVIDENCE TABLE HAS THE STATES. Every story the PR describes is
 *    registered in the capture table and exists as a story.
 *
 * WHAT IT DOES NOT PROVE: pixels. Truncation, the un-clamp, the twelve-line
 * ceiling and Pull's alignment are layout, measured off the rendered frames.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { after, afterEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const read = (path) => readFileSync(path, "utf8");
const FEATURE = "src/renderer/src/features/agent-hub";

const bundle = await build({
	stdin: {
		contents: `
			export * from "./${FEATURE}/components/org-team-summary";
			export { OrgTeamsList } from "./${FEATURE}/components/org-teams-list";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			export * as localeStore from "./src/i18n/locale";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	loader: { ".css": "empty" },
	jsx: "automatic",
	// The app's config loader reads `import.meta.env` at import time.
	define: { "import.meta.env": "__viteEnv" },
	banner: { js: "const __viteEnv = {};" },
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	write: false,
});
const mountPath = new URL(
	`./_org-teams-summary-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(mountPath, bundle.outputFiles[0].text);
after(async () => {
	await unlink(mountPath).catch(() => {});
});
// Radix selects its layout-effect implementation at import time. Importing
// the roster on the server path would leave the portal permanently unmounted.
const initialWindow = globalThis.window;
const initialDocument = globalThis.document;
const bootstrap = new JSDOM("<!doctype html>", { url: "http://localhost/" });
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
const lib = await import(mountPath.href);
bootstrap.window.close();
globalThis.window = initialWindow;
globalThis.document = initialDocument;

/*
 * A date as the i18n formatter layer prints it, in the locale the app is
 * currently in and with the options `formatTeamDate` passes. The mounted
 * assertions below build their expectations from THIS rather than spelling an
 * English shape, which is how the old locale-less `d MMM yyyy` stayed pinned in
 * place; the per-locale proof is `scripts/org-team-date-locale.test.mjs`.
 */
const layerDate = (iso) =>
	new Intl.DateTimeFormat(lib.localeStore.currentLocale(), {
		day: "numeric",
		month: "short",
		year: "numeric",
	}).format(new Date(iso));

const DAY = 86_400_000;

/*
 * A fixture instant whose calendar day is the same in EVERY host timezone.
 *
 * `formatTeamDate` prints the viewer's LOCAL calendar day, which is the right
 * product behaviour: a team updated at 10:00 UTC on Mar 14 was updated on
 * Mar 15 for a reader in Kiritimati (UTC+14) and on Mar 13 in Pago Pago
 * (UTC-11). No single UTC instant keeps one calendar day across UTC-12..UTC+14,
 * so a fixed `...Z` string asserted as a literal date passes only where the
 * suite happens to run. Building the instant from local components at local
 * noon (12 hours from either midnight, wider than any DST shift) keeps the
 * literal English assertions true on any machine. `month` is 1-based here.
 */
const localNoon = (year, month, day) =>
	new Date(year, month - 1, day, 12).toISOString();
const NOW = Date.parse("2026-09-30T12:00:00.000Z");
/** The real clock, so a mount's frozen clock is handed back even if the mount throws. */
const REAL_NOW = Date.now;
const team = (overrides = {}) => ({
	id: "t1",
	tenant_id: "tenant-1",
	account_id: "acct-1",
	name: "Adverse media desk",
	description: "Screens onboarding subjects.",
	manager: "lead-screener",
	members: [
		{ role: "screener", kind: "role", count: 3 },
		{ role: "analyst", kind: "specialist", count: 1 },
	],
	project: "Onboarding",
	version: "1.2.0",
	created_date: new Date(NOW - 41 * DAY).toISOString(),
	updated_at: new Date(NOW - (3 * DAY + 3 * 3_600_000)).toISOString(),
	account_metadata: { name: "Ana Perez", email: "ana@example.com" },
	...overrides,
});

/* ------------------------------------------------------------- the rules */

test("member count is the sum of counts and the manager is not in it", () => {
	assert.equal(lib.memberCount(team()), 4);
	assert.equal(lib.memberCount(team({ members: [] })), 0);
	assert.equal(lib.slotList(team()), "screener ×3, analyst");
});

test("a version never prints a bare or doubled v", () => {
	assert.equal(lib.teamVersion(team({ version: "1.2.0" })), "1.2.0");
	assert.equal(lib.teamVersion(team({ version: "v1.2.0" })), "1.2.0");
	assert.equal(lib.teamVersion(team({ version: "V2" })), "2");
	assert.equal(lib.teamVersion(team({ version: "" })), null);
	assert.equal(lib.teamVersion(team({ version: "  " })), null);
	assert.equal(lib.teamVersion(team({ version: "v" })), null);
});

test("the author is a name, never an email, and absent means absent", () => {
	assert.equal(lib.teamAuthor(team()), "Ana Perez");
	assert.equal(lib.teamAuthor(team({ account_metadata: undefined })), null);
	assert.equal(
		lib.teamAuthor(
			team({ account_metadata: { name: "  ", email: "a@example.com" } }),
		),
		null,
		"an empty name is not replaced by the address",
	);
});

test("a whitespace-only description is a missing one", () => {
	assert.equal(lib.teamDescription(team({ description: " \n " })), null);
	assert.equal(lib.teamDescription(team({ description: " hi " })), "hi");
});

test("recency: updated_at only, honest fallbacks, no lies", () => {
	const three = lib.teamRecency(team(), NOW);
	assert.equal(three.label, "updated");
	assert.equal(three.when, "3 days ago");

	assert.equal(
		lib.teamRecency(
			team({ updated_at: new Date(NOW - 20_000).toISOString() }),
			NOW,
		).when,
		"just now",
		"under a minute is not a seconds counter",
	);

	const future = lib.teamRecency(
		/* Still after NOW in every zone: Oct 2 local noon is >= Oct 1 22:00Z. */
		team({ updated_at: localNoon(2026, 10, 2) }),
		NOW,
	);
	assert.equal(future.label, "updated");
	assert.equal(
		future.when,
		"Oct 2, 2026",
		"a future stamp is a date, not '-2 days ago'",
	);
	assert.doesNotMatch(future.when, /ago/);

	const fallback = lib.teamRecency(team({ updated_at: "not a date" }), NOW);
	assert.equal(
		fallback.label,
		"created",
		"never 'updated' over a creation date",
	);
	assert.equal(fallback.when, "1 month ago");

	assert.equal(
		lib.teamRecency(team({ updated_at: "", created_date: "" }), NOW),
		null,
	);
	for (const bad of ["", "garbage", "0000-00-00"]) {
		const r = lib.teamRecency(
			team({ updated_at: bad, created_date: bad }),
			NOW,
		);
		assert.equal(r, null, `${JSON.stringify(bad)} yields no segment`);
	}
});

test("recency is measured against the given clock, never the wall clock", () => {
	/*
	 * M1 (agent review round 1). The distance used to come from
	 * `formatDistanceToNowStrict`, which reads the REAL clock, so the fixture's
	 * synthetic `now` governed only the label and the branch: the assertion above
	 * held until wall time crossed the half-day rounding boundary - measured, 13/13
	 * at 20:47Z and 12/13 at 20:53Z on 2026-09-30 - and the suite then failed for
	 * every run after that, by the calendar rather than by a change.
	 *
	 * The pair below is a decade from any plausible wall clock, so this cannot
	 * regress into a passing test on some future date: under the old code the
	 * distance was ~3,650 days.
	 */
	const dated = team({ updated_at: "2030-01-01T09:00:00.000Z" });
	assert.equal(
		lib.teamRecency(dated, Date.parse("2030-01-04T12:00:00.000Z")).when,
		"3 days ago",
		"the given clock decides the distance",
	);
	/* Both sides of the half-day boundary the rounding turns on. */
	const boundary = team({ updated_at: "2026-09-27T09:00:00.000Z" });
	assert.equal(
		lib.teamRecency(boundary, Date.parse("2026-09-30T20:00:00.000Z")).when,
		"3 days ago",
		"3 days 11 hours rounds down",
	);
	assert.equal(
		lib.teamRecency(boundary, Date.parse("2026-09-30T22:00:00.000Z")).when,
		"4 days ago",
		"3 days 13 hours rounds up",
	);
});

test("the announcement is bounded at rest and whole once the row is open", () => {
	const long = "x".repeat(3_000);
	assert.equal(
		lib.announcedDescription(long, false).length,
		lib.DESCRIPTION_ANNOUNCE_CHARS + 1,
		"a resting row announces the clamped lines, not the whole string",
	);
	assert.ok(lib.announcedDescription(long, false).endsWith("…"), "and says so");
	/*
	 * N3 (agent review round 2): the cut lands on a WORD boundary, not a character.
	 * The property is that the next character in the source is the space the cut
	 * backed off to - a character cut fails it, because the character at the bound
	 * is then a letter ("...adverse med", "...grouped by regim").
	 */
	/*
	 * A fixture whose words do NOT align with the bound, so the two cuts differ:
	 * a character cut stops inside "Antidisestablishmentarianism", a word cut
	 * backs off to the space before it.
	 */
	const prose = "Antidisestablishmentarianism ".repeat(20);
	const cut = lib.announcedDescription(prose, false);
	const head = cut.slice(0, -1);
	assert.equal(cut.at(-1), "…");
	assert.equal(
		prose[head.length],
		" ",
		"the cut stopped at the space it backed off to, dropping no half word",
	);
	assert.ok(head.length < lib.DESCRIPTION_ANNOUNCE_CHARS);
	assert.equal(
		prose.slice(0, head.length),
		head,
		"everything announced is a whole-word prefix of the description",
	);
	/*
	 * And the unbroken-token case above is the fallback, not an accident: a window
	 * with no space in it has no word boundary to back off to, so it cuts at the
	 * bound rather than dropping the whole announcement.
	 */
	assert.equal(
		lib.announcedDescription("x".repeat(3_000), false).length,
		lib.DESCRIPTION_ANNOUNCE_CHARS + 1,
	);
	/*
	 * The near miss (scoped-confirm round 2): a description that OPENS with a short
	 * token and then runs on has its only space near the edge, and backing off to it
	 * announced "ID…" (3 characters) and "Sanctions…" (10) - almost the whole text
	 * hidden behind an ellipsis, which reads as an empty description. The bound is
	 * still respected; the cut just stops being clever when the boundary is too
	 * early to be a word boundary worth having.
	 */
	for (const nearMiss of ["ID ", "Sanctions "]) {
		const announced = lib.announcedDescription(
			`${nearMiss}${"x".repeat(400)}`,
			false,
		);
		assert.equal(
			announced.length,
			lib.DESCRIPTION_ANNOUNCE_CHARS + 1,
			`${JSON.stringify(nearMiss)} keeps the character cut`,
		);
		assert.ok(
			announced.startsWith(nearMiss.trimEnd()),
			"and still announces the words it has",
		);
		assert.ok(
			announced.length > 100,
			"a near-edge boundary must not collapse the announcement",
		);
	}
	assert.equal(
		lib.announcedDescription(long, true),
		long,
		"opening a row is the reader asking for the whole text",
	);
	assert.equal(
		lib.announcedDescription("short", false),
		"short",
		"a short description is announced as written",
	);
});

test("exact dates for the expanded body come from the stored fields", () => {
	const dates = lib.teamDates(
		team({
			created_date: localNoon(2026, 3, 14),
			updated_at: localNoon(2026, 9, 25),
		}),
	);
	/*
	 * The English shapes below are the i18n formatter layer's (`Intl` with the
	 * active locale), not date-fns' locale-less `d MMM yyyy`: a date the roster
	 * prints is the same shapes every other surface prints, month-first in `en`,
	 * and localized per locale (see `scripts/org-team-date-locale.test.mjs`).
	 */
	assert.equal(dates.created, "Mar 14, 2026");
	assert.equal(dates.updated, "Sep 25, 2026");
	assert.deepEqual(lib.teamDates(team({ created_date: "", updated_at: "x" })), {
		created: null,
		updated: null,
	});
});

test("kinds are labelled, unknown kinds are shown as stored", () => {
	assert.equal(lib.kindLabel("role"), "Role");
	assert.equal(lib.kindLabel("specialist"), "Specialist");
	assert.equal(lib.kindLabel("agent"), "Agent");
	assert.equal(lib.kindLabel("team"), "Team");
	assert.equal(lib.kindLabel("mystery"), "mystery");
	assert.equal(lib.kindLabel("   "), "");
});

/* -------------------------------------------------------- the mounted roster */

const stubTransport = (window, teams) => {
	const requests = [];
	window.api = {
		desktop: {
			request: async (request) => {
				requests.push(request.control?.operation ?? request.op);
				if (request.control?.operation === "org_teams.list") {
					const loaded = await teams;
					return {
						status: 200,
						body: {
							result: {
								data: {
									msg: "Teams listed successfully",
									result: { teams: loaded },
								},
							},
						},
					};
				}
				return { status: 404, body: { detail: "not stubbed" } };
			},
		},
	};
	return requests;
};

const mountRoster = async (teams) => {
	/*
	 * THE MOUNTED CLOCK IS THE FIXTURE'S CLOCK, not the wall clock. The roster is
	 * the shipped component, and its provenance line goes through
	 * `teamRecency(team)`, whose `now` parameter defaults to `Date.now()`; the
	 * fixture's `updated_at` is a fixed `NOW - 3d3h`, so a mount left on the real
	 * clock turns the expected "3 days ago" into "1 month ago" as soon as the
	 * fixture is older than the formatter's month boundary (observed 2026-10-27:
	 * `scripts/org-teams-summary.test.mjs:568` expected `/updated \d+ days ago/`,
	 * the rendered name said `updated 1 month ago`). Freezing `Date.now` for the
	 * mount and restoring it in `teardown` is this suite's settled idiom for a
	 * component that reads the clock (`completion-view-ack.test.mjs`). Only
	 * `Date.now()` is pinned: `new Date()` with no arguments stays on the wall
	 * clock, while `new Date(iso)` parsing still works.
	 *
	 * The restore hands back the value THIS mount replaced, not the module's
	 * real clock, because mounts NEST - the open-row test mounts a second roster
	 * while the first is live. Restoring the constant would release the OUTER
	 * mount's pin, and after the inner teardown the outer row would reformat its
	 * provenance against the wall clock (`updated 1 month ago`, agent review
	 * round 1 M1). Capturing per mount is how `completion-view-ack.test.mjs`
	 * does it.
	 */
	const previousNow = Date.now;
	Date.now = () => NOW;
	const dom = new JSDOM("<!doctype html><div id='root'></div>", {
		pretendToBeVisual: true,
		url: "http://localhost/",
	});
	const previous = {
		window: globalThis.window,
		document: globalThis.document,
		actEnvironment: globalThis.IS_REACT_ACT_ENVIRONMENT,
	};
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	const globals = new Map();
	for (const key of [
		"Node",
		"NodeFilter",
		"HTMLElement",
		"Element",
		"DocumentFragment",
		"CustomEvent",
		"HTMLInputElement",
		"MutationObserver",
		"getComputedStyle",
	]) {
		globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		globalThis[key] = dom.window[key];
	}
	globalThis.IS_REACT_ACT_ENVIRONMENT = true;
	const requests = stubTransport(dom.window, teams);
	const { createRoot } = await import("react-dom/client");
	const queryClient = new lib.QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRoot(dom.window.document.getElementById("root"));
	await act(async () => {
		root.render(
			React.createElement(
				lib.QueryClientProvider,
				{ client: queryClient },
				React.createElement(lib.OrgTeamsList, {
					tenantId: "tenant-1",
					orgName: "Minerva",
				}),
			),
		);
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 50));
	});
	return {
		dom,
		document: dom.window.document,
		requests,
		teardown: async () => {
			await act(async () => root.unmount());
			// Radix defers focus restoration; keep its CustomEvent in this DOM realm.
			await new Promise((resolve) => setTimeout(resolve, 0));
			queryClient.clear();
			dom.window.close();
			Date.now = previousNow;
			globalThis.window = previous.window;
			globalThis.document = previous.document;
			for (const [key, descriptor] of globals) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else delete globalThis[key];
			}
			globalThis.IS_REACT_ACT_ENVIRONMENT = previous.actEnvironment;
		},
	};
};

/*
 * The mount restores the clock in its own `teardown`, but a mount that throws
 * before returning the harness never reaches it; a leaked frozen clock would
 * then make every later test in this file look deterministic for the wrong
 * reason. Restoring after each test is the fallback.
 */
afterEach(() => {
	Date.now = REAL_NOW;
});

const fire = async (dom, element, type, init = {}) => {
	const Ctor = type.startsWith("key")
		? dom.window.KeyboardEvent
		: dom.window.MouseEvent;
	await act(async () => {
		element.dispatchEvent(
			new Ctor(type, { bubbles: true, cancelable: true, ...init }),
		);
	});
};
const click = async (dom, element) => {
	// A keyboard-shaped click (detail 0): the disclosure's own selection guard
	// treats it as a deliberate press.
	await act(async () => {
		element.dispatchEvent(
			new dom.window.MouseEvent("click", {
				bubbles: true,
				cancelable: true,
				detail: 0,
			}),
		);
	});
};

// Measure what a role query reads, including aria-describedby and hidden text.
const require = createRequire(import.meta.url);
const { computeAccessibleDescription, computeAccessibleName } = createRequire(
	require.resolve("@storybook/test"),
)("dom-accessibility-api");

/** A team whose description is far past the expanded ceiling (row (f) of the fixture). */
const longTeam = () =>
	team({
		id: "long",
		name: "Regulatory watch",
		// The marker sits past the announcement bound, so its presence in the name
		// would be the description arriving twice (M4).
		description: `${"This team keeps a running brief of every regulatory change. ".repeat(
			60,
		)}END-OF-DESCRIPTION`,
	});
/*
 * The roster's Pull control names the team the way every other sentence about a
 * name does (agent review round 1, m4; round 2, m1 asked for this pin). The
 * fixture is a KEBAB key, because the default name's first letter is already
 * upper case and would pass under either spelling.
 */
test("the roster's pull control paints the derived name", async () => {
	const mounted = await mountRoster([team({ id: "k", name: "data-quality" })]);
	try {
		const pull = mounted.document.querySelector(
			'button[aria-label^="Add team"]',
		);
		assert.ok(pull, "the roster's pull control is rendered");
		assert.equal(
			pull.getAttribute("aria-label"),
			"Add team Data Quality",
			"the derived form, not the hub's key",
		);
	} finally {
		await mounted.teardown();
	}
});

test("private catalogue labels name the tile, preview and Add; both label and key find it", async () => {
	const label = "Field Research & Development";
	const { dom, document, requests, teardown } = await mountRoster([
		team({
			name: "field-rd",
			label: `  ${label}  `,
			members: [
				{ role: "lab-ops", kind: "team", count: 2 },
				{ role: "lab-ops", kind: "role", count: 1 },
			],
		}),
		team({ id: "labs", name: "lab-ops", label: " Lab Operations " }),
		team({ id: "t2", name: "qa-dev", label: " \t " }),
		team({ id: "t3", name: "api-design", label: { invalid: true } }),
	]);
	try {
		const tiles = () =>
			Array.from(document.querySelectorAll('button[aria-haspopup="dialog"]'));
		const names = () => tiles().map((tile) => computeAccessibleName(tile));
		assert.deepEqual(names(), [
			label,
			"Lab Operations",
			"QA Dev",
			"API Design",
		]);
		const search = document.querySelector('input[type="search"]');
		for (const [query, expected] of [
			["unlisted", []],
			["RESEARCH & dev", [label]],
			["field-rd", [label]],
			["field rd", [label]],
		]) {
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					dom.window.HTMLInputElement.prototype,
					"value",
				).set.call(search, query);
				search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
			});
			assert.deepEqual(names(), expected, query);
		}
		const [tile] = tiles();
		assert.ok(tile.textContent.includes(label));
		assert.doesNotMatch(tile.textContent, /field-rd|Field Rd/);
		assert.match(
			computeAccessibleDescription(tile),
			/Lab Operations ×2, lab-ops/,
		);
		const add = 'button[aria-label^="Add team"]';
		assert.equal(
			computeAccessibleName(document.querySelector(add)),
			`Add team ${label}`,
		);
		await click(dom, tile);
		const dialog = document.querySelector('[role="dialog"]');
		assert.equal(dialog.querySelector("h2").textContent, label);
		assert.equal(computeAccessibleName(dialog), label);
		assert.match(
			dialog.querySelector('[data-roster-node="team-branch"]').textContent,
			/Lab Operations/,
		);
		assert.equal(
			computeAccessibleName(dialog.querySelector(add)),
			`Add team ${label}`,
		);
		assert.deepEqual(requests, ["org_teams.list"]);
	} finally {
		await teardown();
	}
});

/** The first row's team: the one the expanded-body assertions read. */
const ALPHA = team({
	id: "a",
	name: "Alpha",
	description: "Alpha does the first thing.",
});

const ROSTER = [
	ALPHA,
	team({
		id: "b",
		name: "Bravo",
		description: "",
		manager: "",
		project: "",
		version: "",
		members: [],
		account_metadata: undefined,
		updated_at: "",
		created_date: "",
	}),
	/*
	 * A manager and no members, with dates: the row where the expanded body must
	 * NOT repeat L3's `No members` (agent review round 1, U8).
	 */
	team({
		id: "c",
		name: "Charlie",
		manager: "desk-lead",
		members: [],
	}),
];

test("each tile has a named preview, a separate Add and a computed description", async () => {
	const { document, requests, teardown } = await mountRoster(ROSTER);
	try {
		const rows = [
			...document.querySelectorAll('[data-testid="org-teams"] > ul > li'),
		];
		assert.equal(rows.length, 3);
		for (const row of rows) {
			const triggers = row.querySelectorAll("button[aria-expanded]");
			assert.equal(
				triggers.length,
				1,
				"exactly one disclosure trigger per row",
			);
			assert.equal(triggers[0].getAttribute("aria-expanded"), "false");
			assert.equal(
				triggers[0].querySelectorAll("button").length,
				0,
				"no button nested in the trigger",
			);
			const pull = row.querySelector('button[aria-label^="Add team"]');
			assert.ok(pull, "Pull is present");
			assert.equal(triggers[0].contains(pull), false, "Pull is a sibling");
		}
		const trigger = rows[0].querySelector('button[aria-haspopup="dialog"]');
		assert.equal(computeAccessibleName(trigger), "Alpha");
		const description = computeAccessibleDescription(trigger);
		assert.match(
			description,
			/Ana Perez · v1\.2\.0 · Onboarding · updated 3 days ago/,
		);
		assert.equal(description.match(/Alpha does the first thing\./g)?.length, 1);
		assert.match(
			description,
			/Manager: lead-screener · 4 members: screener ×3, analyst/,
		);
		assert.doesNotMatch(description, /ana@example\.com/);
		const sparse = computeAccessibleDescription(
			rows[1].querySelector('button[aria-haspopup="dialog"]'),
		);
		assert.match(sparse, /No description/);
		assert.match(sparse, /No members/);
		assert.doesNotMatch(
			sparse,
			/Manager:|Invalid|NaN|No project|Unknown|updated|created|·/,
		);

		const list = requests.filter((op) => op === "org_teams.list").length;
		assert.equal(list, 1, "exactly one org_teams.list");
		assert.equal(requests.filter((op) => op === "org_team.get").length, 0);
	} finally {
		await teardown();
	}
});

test("organization previews are client-only and Escape returns from the title or Add", async () => {
	const { dom, document, requests, teardown } = await mountRoster(ROSTER);
	try {
		const [first, second, third] = document.querySelectorAll(
			'[data-hub-item] button[aria-haspopup="dialog"]',
		);
		const open = async (trigger) => {
			await click(dom, trigger);
			assert.equal(trigger.getAttribute("aria-expanded"), "true");
			const dialog = document.getElementById(
				trigger.getAttribute("aria-controls"),
			);
			assert.equal(dialog.getAttribute("role"), "dialog");
			assert.ok(document.activeElement === dialog.querySelector("h2"));
			assert.equal(dialog.querySelector("h3").textContent, "Roster");
			assert.ok(
				trigger.compareDocumentPosition(dialog) &
					dom.window.Node.DOCUMENT_POSITION_FOLLOWING,
			);
			return dialog;
		};
		const close = async (trigger) => {
			await fire(dom, document.activeElement, "keydown", { key: "Escape" });
			// Radix returns focus on its unmount task, not in the key handler.
			await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
			assert.equal(trigger.getAttribute("aria-expanded"), "false");
			assert.ok(!document.querySelector('[role="dialog"]'));
			assert.ok(document.activeElement === trigger);
		};
		const before = requests.length;
		await fire(dom, first, "mouseover");
		first.focus();
		assert.equal(requests.length, before);
		const panel = await open(first);
		const chart = panel.querySelector('[data-testid="team-roster-org-chart"]');
		assert.ok(chart, "roster renders the org chart");
		const managerNode = chart.querySelector('[data-roster-node="manager"]');
		assert.ok(managerNode, "manager node renders at the top of the org chart");
		assert.equal(
			managerNode.querySelector("bdi")?.textContent,
			"lead-screener",
		);
		assert.match(managerNode.textContent, /Manager/);
		assert.match(panel.textContent, /screener\s*Role\s*×3/);
		assert.match(panel.textContent, /analyst\s*Specialist/);
		assert.doesNotMatch(panel.textContent, /×1/);
		assert.ok(
			panel.textContent.includes(
				`Created ${layerDate(ALPHA.created_date)} · Updated ${layerDate(ALPHA.updated_at)}`,
			),
		);
		const roles = chart.querySelectorAll("li bdi");
		assert.equal(roles.length, 2);
		for (const role of roles)
			assert.ok(role.parentElement?.classList.contains("text-ink"));
		const description = document.getElementById(
			panel.getAttribute("aria-describedby"),
		);
		assert.equal(description.textContent, ALPHA.description);
		assert.ok(description.hasAttribute("data-text-surface"));
		assert.match(description.className, /select-text/);
		assert.match(description.className, /whitespace-pre-line/);
		assert.doesNotMatch(description.className, /line-clamp-/);
		await close(first);
		const empty = await open(second);
		assert.equal(
			empty.querySelector('[data-testid="team-roster-org-chart"]'),
			null,
			"an empty team with no manager omits the sunken chart well",
		);
		assert.match(empty.textContent, /No members/);
		empty.querySelector('button[aria-label^="Add team"]').focus();
		await close(second);
		const managed = await open(third);
		const managedLeader = managed.querySelector(
			'[data-testid="team-roster-org-chart"] [data-roster-node="manager"]',
		);
		assert.equal(managedLeader?.querySelector("bdi")?.textContent, "desk-lead");
		assert.match(managedLeader?.textContent ?? "", /Manager/);
		assert.equal(managed.textContent.match(/No members/g)?.length, 1);
		assert.ok(
			managed.textContent.includes(
				`Created ${layerDate(ROSTER[2].created_date)}`,
			),
		);
		await close(third);
		assert.equal(requests.filter((op) => op === "org_team.get").length, 0);
		assert.equal(requests.filter((op) => op === "org_teams.list").length, 1);
	} finally {
		await teardown();
	}
});

test("a long team summary is announced once, bounded on the tile and complete in its dialog", async () => {
	const long = longTeam();
	const { dom, document, teardown } = await mountRoster([long]);
	try {
		const trigger = document.querySelector(
			'[data-hub-item] button[aria-haspopup="dialog"]',
		);
		assert.equal(computeAccessibleName(trigger), long.name);
		const summary = computeAccessibleDescription(trigger);
		const snippet = lib.announcedDescription(long.description, false);
		assert.ok(snippet.length <= lib.DESCRIPTION_ANNOUNCE_CHARS + 1);
		assert.ok(summary.includes(snippet));
		assert.ok(summary.length <= lib.DESCRIPTION_ANNOUNCE_CHARS + 200);
		assert.doesNotMatch(summary, /END-OF-DESCRIPTION/);
		assert.ok(
			long.description.length > 3000 &&
				trigger.textContent.includes(long.description),
		);
		await click(dom, trigger);
		assert.equal(
			computeAccessibleDescription(document.querySelector('[role="dialog"]')),
			long.description,
		);
	} finally {
		await teardown();
	}
});

/*
 * When mounts nest, the inner teardown must hand back the clock it
 * replaced, not the module's real clock. Restoring the constant releases the
 * OUTER mount's pin, and the outer row then reformats its provenance against the
 * wall clock: the same `updated 1 month ago` rot this PR fixes, one nesting level
 * away. The click matters: a resting row is not repainted, and only the re-render
 * reads the clock again.
 */
test("an inner roster's teardown leaves the outer mount's clock pinned", async () => {
	const outer = await mountRoster([ALPHA]);
	try {
		/*
		 * The inner mount freezes the clock again at the same instant, so the
		 * assertion below is about WHICH pin the teardown restores: releasing to
		 * the real clock turns the click's re-render into a wall-clock read.
		 */
		const inner = await mountRoster([ALPHA]);
		await inner.teardown();

		const trigger = outer.document.querySelector(
			'[data-testid="org-teams"] button[aria-expanded]',
		);
		await click(outer.dom, trigger);
		assert.match(
			computeAccessibleDescription(trigger),
			/Ana Perez .*updated 3 days ago/,
			"the outer mount still reads the fixture's clock after the inner teardown",
		);
	} finally {
		await outer.teardown();
	}
});

/* ------------------------------------------------------- skeleton parity */

/*
 * The dates follow a LIVE language switch, not just the language the app
 * started in: the row formats at render time from the locale store, and both
 * date call sites subscribe through `useI18nLocale()`, so the open body must
 * repaint when the store changes - no reload, no remount. The per-locale
 * strings themselves are `scripts/org-team-date-locale.test.mjs`'s subject;
 * this test is only about the repaint.
 */
test("a language switch repaints the open body's dates", async () => {
	const { dom, document, teardown } = await mountRoster(ROSTER);
	const started = lib.localeStore.currentLocale();
	try {
		const trigger = document.querySelector(
			'[data-testid="org-teams"] > ul > li button[aria-expanded]',
		);
		await click(dom, trigger);
		const panel = document.getElementById(
			trigger.getAttribute("aria-controls"),
		);
		const english = layerDate(ALPHA.created_date);
		/* The label is catalogue copy and localizes with it; only the DATE half
		   is this test's subject, so no `Created ` prefix is asserted. */
		assert.ok(
			panel.textContent.includes(english),
			`the body starts in the active locale: ${JSON.stringify(panel.textContent)}`,
		);

		await act(async () => {
			lib.localeStore.setLocale("fr");
		});
		const french = new Intl.DateTimeFormat("fr", {
			day: "numeric",
			month: "short",
			year: "numeric",
		}).format(new Date(ALPHA.created_date));
		assert.ok(
			panel.textContent.includes(french),
			`the open body repaints in French: ${JSON.stringify(panel.textContent)}`,
		);
		assert.equal(
			panel.textContent.includes(english),
			false,
			"and drops the English date it was showing",
		);
	} finally {
		await act(async () => {
			lib.localeStore.setLocale(started);
		});
		await teardown();
	}
});

test("the loading roster is quiet and an organization with a pinned id has ordinary searchable rows", async () => {
	const pending = Promise.withResolvers();
	const cold = await mountRoster(pending.promise);
	try {
		const loading = cold.document.querySelector(
			'[data-testid="org-teams-loading"]',
		);
		assert.equal(loading?.getAttribute("aria-hidden"), "true");
		assert.equal(
			loading.querySelectorAll('[data-testid="org-team-skeleton-row"]').length,
			3,
		);
	} finally {
		await act(async () => pending.resolve([]));
		await cold.teardown();
	}
	const mounted = await mountRoster([
		ROSTER[0],
		team({
			id: "01d2117f-7b78-4687-bcca-249ff10c18ea",
			name: "software-development",
			manager: "night-shift",
		}),
	]);
	try {
		const { document } = mounted;
		const section = document.querySelector('[data-testid="org-teams"]');
		assert.doesNotMatch(section.textContent, /Recommended teams/);
		assert.doesNotMatch(section.className, /overflow-hidden|bg-surface/);
		assert.equal(section.querySelectorAll("[data-hub-item]").length, 2);
		assert.match(section.textContent, /Software Development/);
		assert.equal(section.querySelectorAll('input[type="search"]').length, 1);
	} finally {
		await mounted.teardown();
	}
});

/* ------------------------------------------------------ the evidence table */

test("every state this change describes is a registered capture and a story", () => {
	const table = read("scripts/capture-evidence.mjs");
	const stories = read(`${FEATURE}/agent-hub.stories.tsx`);
	const expected = [
		["org-teams", 1280, "OrgTeams"],
		["org-teams-narrow", 920, "OrgTeamsNarrow"],
		["org-teams-varied", 1280, "OrgTeamsVaried"],
		["org-teams-varied-narrow", 920, "OrgTeamsVariedNarrow"],
		["org-teams-expanded", 1280, "OrgTeamsExpanded"],
		["org-teams-expanded-narrow", 920, "OrgTeamsExpandedNarrow"],
		["org-teams-loading", 1280, "OrgTeamsLoading"],
	];
	for (const [id, width, exportName] of expected) {
		assert.match(
			table,
			new RegExp(`\\["agent-hub-page--${id}", ${width}, 900\\]`),
			`${id} is registered at ${width}`,
		);
		assert.match(stories, new RegExp(`export const ${exportName}\\b`));
	}
});

test("the fixture models the manager as its own field, not as a member", () => {
	const stories = read(`${FEATURE}/agent-hub.stories.tsx`);
	assert.doesNotMatch(
		stories,
		/role: "manager"/,
		"the manager is never a members[] slot",
	);
});
