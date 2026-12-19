#!/usr/bin/env node
/**
 * Every sidebar and Team Bridge attention count goes through ONE shared badge,
 * and the More row's aggregate is a sum (operator, 2026-10-28).
 *
 * WHAT THIS FILE IS FOR. The operator asked for the Notifications row's filled
 * accent pill on EVERY sidebar attention count, reversing notifications decision
 * D5 (2026-10-25), which kept it on Notifications alone. The failure this guards
 * is the one that produced the request: a row drawing its own badge (its own
 * variant, its own classes, its own cap), so the registers drift row by row
 * until one is easy to miss. Three halves:
 *
 *   - the SHARED COMPONENT is bundled and RENDERED with the server renderer, so
 *     the shipped markup is asserted (accent fill, on-accent digit, `99+` cap,
 *     nothing at zero) rather than a restatement of it;
 *   - the WIRING is pinned as source text, the idiom `aida-sidebar.test.mjs`
 *     uses, because the sidebar and Team Bridge rail are React-importing modules
 *     with live reads this suite does not stand up: no host file may name a
 *     Badge `variant` for a count or spell its own cap, and every count site
 *     must be an `<AttentionBadge`. Comments are stripped before matching, so
 *     prose about the rule cannot satisfy or trip a pin;
 *   - the MORE AGGREGATE (`moreAttentionCount`) is executed.
 *
 * WHAT THIS FILE DOES NOT PROVE: how the badge looks on a theme or under the
 * window glass - that is `scripts/contrast-contract.mjs` ("rail attention badge
 * (emphasis)") and the PR's rendered frames.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const bundle = await build({
	stdin: {
		contents: `
			export { AttentionBadge, ATTENTION_BADGE_CAP, ATTENTION_BADGE_CORNER_CAP } from "./src/renderer/src/shared/components/ui/attention-badge";
			export { moreAttentionCount } from "./src/renderer/src/shared/components/navigation/sidebar-destinations";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	mainFields: ["module", "main"],
	conditions: ["import"],
	/* React stays external so the component and the server renderer share one
	   copy (a second copy is a different hook dispatcher). */
	external: ["react", "react/jsx-runtime", "react-dom"],
	jsx: "automatic",
});
/* A real file rather than a data: URL, so the external bare `react` import has
   a base path to resolve from. */
const bundlePath = `${process.cwd()}/scripts/.sidebar-attention-badge.bundle.mjs`;
await writeFile(bundlePath, bundle.outputFiles[0].text);
let mod;
try {
	mod = await import(bundlePath);
} finally {
	await unlink(bundlePath);
}
const {
	AttentionBadge,
	ATTENTION_BADGE_CAP,
	ATTENTION_BADGE_CORNER_CAP,
	moreAttentionCount,
} = mod;

const render = (props) =>
	renderToStaticMarkup(React.createElement(AttentionBadge, props));
const classesOf = (html) =>
	(html.match(/class="([^"]*)"/)?.[1] ?? "").split(/\s+/);

/* ------------------------------------------------------- the shared badge */

test("the badge is the filled accent pill: accent fill, on-accent digit, no border", () => {
	const classes = classesOf(render({ count: 6 }));
	for (const cls of [
		"bg-accent",
		"text-on-accent",
		"border-0",
		"rounded-full",
		"font-medium",
		"tabular-nums",
	]) {
		assert.ok(classes.includes(cls), `missing ${cls}: ${classes.join(" ")}`);
	}
	// The quiet register's tokens must not leak in.
	assert.ok(!classes.includes("bg-elevated"));
	assert.ok(!classes.includes("text-ink-dim"));
});

/*
 * THE QUIET REGISTER (design review round 1, D1). A muted conversation's count
 * is a TOTAL - shown so the reader can see it, excluded from the sidebar badge -
 * so it wears the borderless, quiet numeral instead of the accent pill. The
 * register is the component's, keyed on a semantic flag, so no host picks a
 * variant; the cap and the zero rule stay the same mark.
 */
test("the quiet register draws the total numeral: elevated ground, ink-dim digit", () => {
	const classes = classesOf(render({ count: 6, register: "quiet" }));
	for (const cls of [
		"bg-elevated",
		"text-ink-dim",
		"border-0",
		"rounded-full",
	]) {
		assert.ok(classes.includes(cls), `missing ${cls}: ${classes.join(" ")}`);
	}
	assert.ok(!classes.includes("bg-accent"), "the accent fill must not leak in");
	assert.ok(!classes.includes("text-on-accent"));
	/* Same cap, same zero rule: the register changes the paint, not the count. */
	assert.match(render({ count: 125, register: "quiet" }), />99\+</);
	assert.equal(render({ count: 0, register: "quiet" }), "");
});

test("it caps at 99+ so three digits never clip, and spells smaller counts exactly", () => {
	assert.equal(ATTENTION_BADGE_CAP, 99);
	assert.match(render({ count: 7 }), />7</);
	assert.match(render({ count: 42 }), />42</);
	assert.match(render({ count: 99 }), />99</);
	assert.match(render({ count: 100 }), />99\+</);
	assert.match(render({ count: 4821 }), />99\+</);
});

/*
 * THE CORNER CAPS AT 9+ (design follow-up to #1465, D1): on the collapsed
 * strip's 16px icon a `99+` mark lay across 37.5 % of the glyph. The cap is the
 * component's, keyed on placement, so no strip host spells it.
 */
test("the corner mark caps at 9+, while the inline mark keeps 99+", () => {
	assert.equal(ATTENTION_BADGE_CORNER_CAP, 9);
	const corner = (count) => render({ count, placement: "corner" });
	assert.match(corner(5), />5</);
	assert.match(corner(9), />9</);
	assert.match(corner(10), />9\+</);
	assert.match(corner(12), />9\+</);
	assert.match(corner(125), />9\+</);
	assert.match(render({ count: 12 }), />12</);
	assert.match(render({ count: 125 }), />99\+</);
});

test("zero, negative and NaN draw nothing", () => {
	assert.equal(render({ count: 0 }), "");
	assert.equal(render({ count: -3 }), "");
	assert.equal(render({ count: Number.NaN }), "");
});

test("the corner placement is the collapsed strip's 14px mark, same register", () => {
	const classes = classesOf(render({ count: 3, placement: "corner" }));
	assert.ok(classes.includes("h-3.5"));
	assert.ok(classes.includes("bg-accent"));
	assert.ok(classes.includes("text-on-accent"));
});

/* ------------------------------------------------- no row draws its own */

/** Source with block and line comments removed, so prose cannot satisfy a pin. */
const code = (path) =>
	readFileSync(path, "utf8")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, "");

/*
 * Every file that draws a sidebar or Team Bridge attention count, and how many
 * count sites each holds. A new count site must be added here - and the counts
 * make a site silently reverting to a hand-rolled `<Badge>` fail twice.
 */
const HOSTS = {
	// collapsed strip corner and strip-button corner (More); the expanded row and
	// the More row draw through `SidebarAttentionMark` (the next host)
	"src/renderer/src/shared/components/navigation/sidebar-navigation.tsx": 2,
	// the expanded destinations' count, which a Badge style may draw as a dot
	"src/renderer/src/shared/components/navigation/sidebar-attention-mark.tsx": 1,
	// the shared `Unread` pill (channels, groups, people, chiefs of staff)
	"src/renderer/src/features/team-bridge/team-bridge-rail.tsx": 1,
	// all-organizations total unread, per-organization unread, per-community unread
	"src/renderer/src/features/team-bridge/team-bridge-org-switcher.tsx": 3,
	// Approvals requests waiting on the reader, pending invitations
	"src/renderer/src/features/team-bridge/team-bridge-page.tsx": 2,
};

for (const [path, sites] of Object.entries(HOSTS)) {
	test(`${path.split("/").pop()}: every count goes through <AttentionBadge>`, () => {
		const src = code(path);
		const uses = src.match(/<AttentionBadge\b/g) ?? [];
		assert.equal(uses.length, sites, "count sites through the shared badge");
		/* No host names the count register or a cap itself: the register and the
		   99+ cap belong to the shared component alone. (`attentionQuiet` is still
		   allowed on a non-count label - the rail's "Preview" chip - so the pin is
		   on the loud register and on count geometry, not on the quiet word.) */
		assert.doesNotMatch(src, /variant=\{?["'`]?emphasis/);
		assert.doesNotMatch(src, /\bcountLabel\(/);
		assert.doesNotMatch(src, /attentionEmphasis/);
		/* A Badge left in a host must not be a count: no count geometry, and no
		   number expression as its only child. */
		assert.doesNotMatch(src, /<Badge\b[^>]*size="count"/);
		assert.doesNotMatch(
			src,
			/<Badge\b[^>]*>\s*\{[^}]*(?:count|unread|attention|length)[^}]*\}\s*<\/Badge>/i,
		);
	});
}

/*
 * WHICH register a Team Bridge row wears is the MODEL's answer (design review
 * round 1, D1): `unreadRegister` is the same predicate the nav badge excludes
 * muted rows with, so a row cannot be quiet while the badge counts it, or loud
 * while the badge ignores it. The rendered invariant test calls that function;
 * this pin keeps the host calling it too - otherwise a row could hand-write a
 * register and the rendered test would keep passing on a stale agreement.
 */
test("every Team Bridge unread mark asks unreadRegister for its register", () => {
	const src = code(
		"src/renderer/src/features/team-bridge/team-bridge-rail.tsx",
	);
	assert.equal(
		(src.match(/<Unread\b/g) ?? []).length,
		3,
		"channel, person and chief rows",
	);
	assert.equal(
		(src.match(/unreadRegister\(/g) ?? []).length,
		3,
		"each row's register comes from the model",
	);
	/* No host spells a register itself. */
	assert.doesNotMatch(src, /register=\{?["'`](quiet|attention)/);
	/*
	 * AND EVERY ROW THAT CAN BE MUTED EXPLAINS ITS QUIET NUMERAL (design review
	 * round 2, D7). The glyph used to live on conversation rows alone, so a muted
	 * DM drew the quiet count with no reason beside it. One shared `MuteGlyph`,
	 * three guarded call sites.
	 */
	assert.equal(
		(src.match(/<MuteGlyph\b/g) ?? []).length,
		3,
		"channel, person and chief rows each draw the mute glyph",
	);
	assert.equal(
		(src.match(/showsMutedGlyph\(/g) ?? []).length,
		4,
		// three row guards plus the accessible name that states the same fact
		"one guard per row kind and one for the composed label",
	);
	/*
	 * AND EVERY ONE OF THEM YIELDS ITS SLOT TO THE ROW'S MENU (quality review
	 * round 3, Q3): on a muted row with no unread the bell is the row's last item,
	 * so the hover "…" drew on top of it. At rest it is always visible; the yield
	 * is the rule the count already follows, and only rows with a menu pass it.
	 */
	assert.equal(
		(src.match(/<MuteGlyph yieldsToMenu=/g) ?? []).length,
		3,
		"channel, person and chief rows pass the yield",
	);
});

test("the sidebar draws no <Badge> of its own at all", () => {
	const src = code(
		"src/renderer/src/shared/components/navigation/sidebar-navigation.tsx",
	);
	assert.doesNotMatch(src, /<Badge\b/);
	assert.doesNotMatch(src, /\bbadgeVariants\(/);
});

test("the expanded row and the More row draw their count through SidebarAttentionMark", () => {
	const src = code(
		"src/renderer/src/shared/components/navigation/sidebar-navigation.tsx",
	);
	assert.equal((src.match(/<SidebarAttentionMark\b/g) ?? []).length, 2);
});

test("the More aggregate is computed by moreAttentionCount, not inline", () => {
	const src = code(
		"src/renderer/src/shared/components/navigation/sidebar-navigation.tsx",
	);
	assert.match(src, /moreAttentionCount\(hiddenItems\)/);
});

/* ------------------------------------------------------- More's aggregate */

test("More sums every hidden row's attention", () => {
	assert.equal(
		moreAttentionCount([
			{ attention: 2 }, // Aida, 2 missed
			{ attention: 1 }, // Mesh, 1 approval
			{}, // Agent Hub, no count
			{ attention: 0 }, // Team Bridge, read
		]),
		3,
	);
});

test("More with nothing waiting is zero, so the badge draws nothing", () => {
	assert.equal(moreAttentionCount([]), 0);
	assert.equal(moreAttentionCount([{}, { attention: 0 }]), 0);
	assert.equal(render({ count: moreAttentionCount([{}]) }), "");
});

test("a malformed entry neither hides nor subtracts from the rest", () => {
	assert.equal(
		moreAttentionCount([
			{ attention: Number.NaN },
			{ attention: -4 },
			{ attention: Number.POSITIVE_INFINITY },
			{ attention: 5 },
		]),
		5,
	);
});

test("a large hidden sum renders capped while the sum itself stays exact", () => {
	const sum = moreAttentionCount([{ attention: 60 }, { attention: 70 }]);
	assert.equal(sum, 130); // the accessible name states this
	assert.match(render({ count: sum }), />99\+</);
});
