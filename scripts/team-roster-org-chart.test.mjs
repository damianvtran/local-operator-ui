/**
 * Team roster org chart: pure tree-building rules, layout classification,
 * cycle/DAG/depth-cap handling, mounted jsdom DOM structure, live locale
 * updates, and client-only sub-team expansion inside `OrgTeamsList`.
 *
 *     node --test scripts/team-roster-org-chart.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const FEATURE = "src/renderer/src/features/agent-hub";

const RE_NO_MEMBERS = /No members/g;
const RE_TIMES_ONE = /×1/;
const RE_TIMES_TWO = /×2/;
const RE_QA_SQUAD = /QA Squad/;
const RE_CYCLE_NOTE = /Already shown above/;
const RE_MISSING_EXTERNAL = /Missing External/;
const RE_MANAGER_FR = /Responsable-FR/;
const RE_TEAM_FR = /Equipe-FR/;
const RE_AGENT_FR = /Agent-FR/;
const RE_CYCLE_FR = /Deja-affiche-FR/;
const RE_QA_LEAD = /qa-lead/;
const RE_QA_AUTO = /qa-auto/;
const RE_STROKE_WIDTH = /\bstrokeWidth\b/;
const RE_THREE_MEMBERS = /3 members/;

const bundle = await build({
	stdin: {
		contents: `
			export * from "./${FEATURE}/components/team-roster-tree";
			export { TeamRosterOrgChart } from "./${FEATURE}/components/team-roster-org-chart";
			export { TeamGalleryItem } from "./${FEATURE}/components/team-gallery-item";
			export { OrgTeamsList } from "./${FEATURE}/components/org-teams-list";
			export { kindLabel } from "./${FEATURE}/components/org-team-summary";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			export * as localeStore from "./src/i18n/locale";
			export { registerCatalogue } from "./src/i18n";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	loader: {
		".css": "empty",
		".svg": "empty",
		".png": "empty",
		".webp": "empty",
	},
	jsx: "automatic",
	define: { "import.meta.env": "__viteEnv" },
	banner: { js: "const __viteEnv = {};" },
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	write: false,
});

const mountPath = new URL(
	`./_team-roster-org-chart-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(mountPath, bundle.outputFiles[0].text);
after(async () => {
	await unlink(mountPath).catch(() => {});
});

// Radix picks its layout-effect hook at import time; give it a browser DOM first.
const initialWindow = globalThis.window;
const initialDocument = globalThis.document;
const bootstrap = new JSDOM("<!doctype html>", { url: "http://localhost/" });
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
const lib = await import(mountPath.href);
bootstrap.window.close();
globalThis.window = initialWindow;
globalThis.document = initialDocument;

const makeTeam = (overrides = {}) => ({
	id: "team-1",
	tenant_id: "tenant-1",
	account_id: "acct-1",
	name: "software-development",
	description: "Ships reviewed changes.",
	manager: "manager",
	members: [
		{ role: "coder", kind: "agent", count: 1 },
		{ role: "reviewer", kind: "agent", count: 1 },
	],
	project: "Core",
	version: "1.0.0",
	created_date: "2026-08-14T12:00:00.000Z",
	updated_at: "2026-09-25T12:00:00.000Z",
	account_metadata: { name: "Ana Perez", email: "ana@example.com" },
	...overrides,
});

const mountElement = async (element) => {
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
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(dom.window.document.getElementById("root"));
	await act(async () => {
		root.render(element);
	});
	return {
		dom,
		document: dom.window.document,
		teardown: async () => {
			await act(async () => root.unmount());
			await new Promise((resolve) => setTimeout(resolve, 0));
			dom.window.close();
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

/* ----------------------------------------------------- 1. Pure tree model */

test("manager normalization handles blank, generic, and named managers", () => {
	assert.equal(
		lib.buildTeamRosterTree(makeTeam({ manager: "" })).manager,
		null,
	);
	assert.equal(
		lib.buildTeamRosterTree(makeTeam({ manager: "   " })).manager,
		null,
	);
	assert.equal(
		lib.buildTeamRosterTree(makeTeam({ manager: undefined })).manager,
		null,
	);
	assert.deepEqual(
		lib.buildTeamRosterTree(makeTeam({ manager: "manager" })).manager,
		{ raw: "manager", isGeneric: true },
	);
	assert.deepEqual(
		lib.buildTeamRosterTree(makeTeam({ manager: " Manager " })).manager,
		{ raw: "Manager", isGeneric: true },
	);
	assert.deepEqual(
		lib.buildTeamRosterTree(makeTeam({ manager: "  lead-screener  " })).manager,
		{ raw: "lead-screener", isGeneric: false },
	);
});

test("member sanitization drops blank roles, normalizes counts, and preserves duplicates & manager-named slots", () => {
	const tree = lib.buildTeamRosterTree(
		makeTeam({
			manager: "archivist",
			members: [
				{ role: "   ", kind: "agent", count: 2 },
				{ role: "", kind: "role", count: 1 },
				{ role: "archivist", kind: "specialist", count: 1 },
				{ role: "coder", kind: " Agent ", count: 0 },
				{ role: "coder", kind: "agent", count: -5 },
				{ role: "reviewer", kind: "role", count: Number.NaN },
				{ role: "tester", kind: "", count: 2.9 },
			],
		}),
	);

	assert.equal(tree.members.length, 5);
	assert.deepEqual(
		tree.members.map((m) => [m.role, m.kind, m.count]),
		[
			["archivist", "specialist", 1],
			["coder", "Agent", 1],
			["coder", "agent", 1],
			["reviewer", "role", 1],
			["tester", "", 2],
		],
	);
	assert.equal(tree.totalMemberCount, 6);
	// Duplicate slots get distinct deterministic ids so React keys never collide.
	const uniqueIds = new Set(tree.members.map((m) => m.id));
	assert.equal(uniqueIds.size, tree.members.length);
});

test("kindLabel localizes known kinds case-insensitively and preserves unknown/blank kinds", () => {
	const started = lib.localeStore.currentLocale();
	try {
		lib.localeStore.setLocale("en");
		assert.equal(lib.kindLabel("role"), "Role");
		assert.equal(lib.kindLabel(" ROLE "), "Role");
		assert.equal(lib.kindLabel("specialist"), "Specialist");
		assert.equal(lib.kindLabel("agent"), "Agent");
		assert.equal(lib.kindLabel("Agent"), "Agent");
		assert.equal(lib.kindLabel("team"), "Team");
		assert.equal(lib.kindLabel("TEAM"), "Team");
		assert.equal(lib.kindLabel("  custom_tier  "), "custom_tier");
		assert.equal(lib.kindLabel(""), "");
		assert.equal(lib.kindLabel("   "), "");
	} finally {
		lib.localeStore.setLocale(started);
	}
});

test("sub-team resolution matches exact names first, then normalized keys, and handles unresolved & empty sub-teams", () => {
	const swDev = makeTeam({
		id: "t-sw",
		name: "Software Development",
		manager: "dev-lead",
		members: [{ role: "coder", kind: "agent", count: 2 }],
	});
	const emptySub = makeTeam({
		id: "t-empty",
		name: "empty_sub",
		manager: "",
		members: [],
	});
	const root = makeTeam({
		id: "t-root",
		name: "org-root",
		manager: "vp",
		members: [
			{ role: "software-development", kind: "team", count: 1 },
			{ role: "empty-sub", kind: "team", count: 1 },
			{ role: "external-unknown-team", kind: "team", count: 1 },
			{ role: "---", kind: "team", count: 1 },
		],
	});

	const tree = lib.buildTeamRosterTree(root, [swDev, emptySub]);
	assert.equal(tree.members[0].displayName, "Software Development");
	assert.equal(tree.members[0].teamRef.resolved, true);
	assert.ok(tree.members[0].teamRef.subtree);
	assert.equal(tree.members[0].teamRef.subtree.manager.raw, "dev-lead");
	assert.equal(tree.members[0].teamRef.memberCount, 2);

	assert.equal(tree.members[1].displayName, "Empty Sub");
	assert.equal(tree.members[1].teamRef.resolved, true);
	assert.equal(tree.members[1].teamRef.subtree, null);
	assert.equal(tree.members[1].teamRef.depthCapped, false);

	assert.equal(tree.members[2].displayName, "External Unknown Team");
	assert.equal(tree.members[2].teamRef.resolved, false);
	assert.equal(tree.members[2].teamRef.subtree, null);

	// Separator-only team name falls back to raw trimmed name instead of empty string.
	assert.equal(tree.members[3].displayName, "---");
});

test("cycles (direct, mutual, aliased) terminate with cycle=true while diamond DAGs expand both branches", () => {
	// Direct self-cycle even without passing root inside catalogueTeams.
	const selfRef = makeTeam({
		id: "self-1",
		name: "alpha-team",
		members: [{ role: "Alpha Team", kind: "team", count: 1 }],
	});
	const selfTree = lib.buildTeamRosterTree(selfRef);
	assert.equal(selfTree.members[0].teamRef.cycle, true);
	assert.equal(selfTree.members[0].teamRef.subtree, null);

	// Mutual cycle A -> B -> A.
	const teamA = makeTeam({
		id: "a",
		name: "team-alpha",
		members: [{ role: "team-beta", kind: "team", count: 1 }],
	});
	const teamB = makeTeam({
		id: "b",
		name: "team-beta",
		members: [
			{ role: "team-alpha", kind: "team", count: 1 },
			{ role: "coder", kind: "agent", count: 1 },
		],
	});
	const mutualTree = lib.buildTeamRosterTree(teamA, [teamA, teamB]);
	const betaBranch = mutualTree.members[0].teamRef.subtree;
	assert.ok(betaBranch, "first hop expands");
	assert.equal(betaBranch.members[0].teamRef.cycle, true);
	assert.equal(betaBranch.members[0].teamRef.subtree, null);
	assert.equal(betaBranch.members[1].role, "coder");

	// Diamond DAG: both Frontend and Backend include qa-team; neither is a cycle.
	const qa = makeTeam({
		id: "qa",
		name: "qa-team",
		manager: "qa-lead",
		members: [{ role: "tester", kind: "agent", count: 2 }],
	});
	const fe = makeTeam({
		id: "fe",
		name: "frontend",
		manager: "fe-lead",
		members: [{ role: "qa-team", kind: "team", count: 1 }],
	});
	const be = makeTeam({
		id: "be",
		name: "backend",
		manager: "be-lead",
		members: [{ role: "qa-team", kind: "team", count: 1 }],
	});
	const diamondRoot = makeTeam({
		id: "root",
		name: "platform",
		manager: "director",
		members: [
			{ role: "frontend", kind: "team", count: 1 },
			{ role: "backend", kind: "team", count: 1 },
		],
	});
	const diamondTree = lib.buildTeamRosterTree(diamondRoot, [fe, be, qa]);
	const qaUnderFe = diamondTree.members[0].teamRef.subtree.members[0];
	const qaUnderBe = diamondTree.members[1].teamRef.subtree.members[0];
	assert.equal(qaUnderFe.teamRef.cycle, false);
	assert.equal(qaUnderBe.teamRef.cycle, false);
	assert.ok(qaUnderFe.teamRef.subtree);
	assert.ok(qaUnderBe.teamRef.subtree);
	assert.notEqual(qaUnderFe.id, qaUnderBe.id);

	// Empty ids on synthetic teams must not trigger false cycle matches.
	const blankIdChild = makeTeam({
		id: "",
		name: "child-team",
		members: [{ role: "helper", kind: "agent", count: 1 }],
	});
	const blankIdParent = makeTeam({
		id: "",
		name: "parent-team",
		members: [{ role: "child-team", kind: "team", count: 1 }],
	});
	const blankIdTree = lib.buildTeamRosterTree(blankIdParent, [blankIdChild]);
	assert.equal(blankIdTree.members[0].teamRef.cycle, false);
	assert.ok(blankIdTree.members[0].teamRef.subtree);
});

test("depth cap stops expansion at depth >= MAX_ROSTER_TREE_DEPTH while keeping memberCount and manager", () => {
	assert.equal(lib.MAX_ROSTER_TREE_DEPTH, 4);
	const d5 = makeTeam({
		id: "d5",
		name: "level-5",
		manager: "l5-lead",
		members: [{ role: "worker", kind: "agent", count: 1 }],
	});
	const d4 = makeTeam({
		id: "d4",
		name: "level-4",
		manager: "l4-lead",
		members: [
			{ role: "level-5", kind: "team", count: 1 },
			{ role: "analyst", kind: "specialist", count: 2 },
		],
	});
	const d3 = makeTeam({
		id: "d3",
		name: "level-3",
		manager: "l3-lead",
		members: [{ role: "level-4", kind: "team", count: 1 }],
	});
	const d2 = makeTeam({
		id: "d2",
		name: "level-2",
		manager: "l2-lead",
		members: [{ role: "level-3", kind: "team", count: 1 }],
	});
	const d1 = makeTeam({
		id: "d1",
		name: "level-1",
		manager: "l1-lead",
		members: [{ role: "level-2", kind: "team", count: 1 }],
	});
	const d0 = makeTeam({
		id: "d0",
		name: "level-0",
		manager: "l0-lead",
		members: [{ role: "level-1", kind: "team", count: 1 }],
	});

	const tree = lib.buildTeamRosterTree(d0, [d0, d1, d2, d3, d4, d5]);
	const n1 = tree.members[0];
	assert.equal(n1.depth, 1);
	assert.ok(n1.teamRef.subtree);
	const n2 = n1.teamRef.subtree.members[0];
	assert.equal(n2.depth, 2);
	assert.ok(n2.teamRef.subtree);
	const n3 = n2.teamRef.subtree.members[0];
	assert.equal(n3.depth, 3);
	assert.ok(n3.teamRef.subtree);
	const n4 = n3.teamRef.subtree.members[0];
	assert.equal(n4.depth, 4);
	assert.equal(n4.teamRef.depthCapped, true);
	assert.equal(n4.teamRef.subtree, null);
	assert.equal(n4.teamRef.memberCount, 3);
	assert.deepEqual(n4.teamRef.manager, { raw: "l4-lead", isGeneric: false });
});

test("sub-team with count > 1 retains count and expands its subtree only once", () => {
	const squad = makeTeam({
		id: "sq",
		name: "qa-squad",
		manager: "qa-lead",
		members: [
			{ role: "qa-auto", kind: "agent", count: 1 },
			{ role: "qa-manual", kind: "specialist", count: 1 },
		],
	});
	const parent = makeTeam({
		id: "p",
		name: "release-org",
		manager: "vp",
		members: [{ role: "qa-squad", kind: "team", count: 3 }],
	});
	const tree = lib.buildTeamRosterTree(parent, [squad]);
	assert.equal(tree.members.length, 1);
	assert.equal(tree.members[0].count, 3);
	assert.equal(tree.members[0].teamRef.subtree.members.length, 2);
	assert.equal(tree.totalMemberCount, 3);
});

test("layout classifier picks empty, single, horizontal, paired-spine, and branch-spine deterministically", () => {
	assert.equal(
		lib.buildTeamRosterTree(makeTeam({ members: [] })).layout,
		"empty",
	);
	assert.equal(
		lib.buildTeamRosterTree(
			makeTeam({ members: [{ role: "only", kind: "agent", count: 1 }] }),
		).layout,
		"single",
	);
	assert.equal(
		lib.buildTeamRosterTree(
			makeTeam({
				members: [
					{ role: "a", kind: "agent", count: 1 },
					{ role: "b", kind: "agent", count: 1 },
					{ role: "c", kind: "agent", count: 1 },
					{ role: "d", kind: "agent", count: 1 },
					{ role: "e", kind: "agent", count: 1 },
				],
			}),
		).layout,
		"horizontal",
	);
	assert.equal(
		lib.buildTeamRosterTree(
			makeTeam({
				members: Array.from({ length: 6 }, (_, i) => ({
					role: `member-${i}`,
					kind: "role",
					count: 1,
				})),
			}),
		).layout,
		"paired-spine",
	);
	// 4 leaf members with an ultra-long unbroken handle also promote to paired-spine.
	assert.equal(
		lib.buildTeamRosterTree(
			makeTeam({
				members: [
					{
						role: "superlongunbrokencomplianceverificationagenthandle",
						kind: "agent",
						count: 1,
					},
					{ role: "b", kind: "agent", count: 1 },
					{ role: "c", kind: "agent", count: 1 },
					{ role: "d", kind: "agent", count: 1 },
				],
			}),
		).layout,
		"paired-spine",
	);

	// Compact team-of-teams (leafSpan <= 4) uses horizontal.
	const smallSquad = makeTeam({
		id: "sq-small",
		name: "qa-squad",
		manager: "qa-lead",
		members: [
			{ role: "qa-auto", kind: "agent", count: 1 },
			{ role: "qa-manual", kind: "agent", count: 1 },
		],
	});
	const compactOrg = makeTeam({
		id: "org-compact",
		name: "release-pod",
		manager: "vp-eng",
		members: [
			{ role: "architect", kind: "agent", count: 1 },
			{ role: "qa-squad", kind: "team", count: 1 },
		],
	});
	assert.equal(
		lib.buildTeamRosterTree(compactOrg, [smallSquad]).layout,
		"horizontal",
	);

	// Wide teams-of-teams (leafSpan > 4) uses branch-spine.
	const bigTeamA = makeTeam({
		id: "big-a",
		name: "software-development",
		members: [
			{ role: "m1", kind: "agent", count: 1 },
			{ role: "m2", kind: "agent", count: 1 },
			{ role: "m3", kind: "agent", count: 1 },
			{ role: "m4", kind: "agent", count: 1 },
			{ role: "m5", kind: "agent", count: 1 },
		],
	});
	const bigTeamB = makeTeam({
		id: "big-b",
		name: "engineering-platform",
		members: [
			{ role: "p1", kind: "agent", count: 1 },
			{ role: "p2", kind: "agent", count: 1 },
			{ role: "p3", kind: "agent", count: 1 },
			{ role: "p4", kind: "agent", count: 1 },
		],
	});
	const wideOrg = makeTeam({
		id: "wide-org",
		name: "engineering-org",
		manager: "vp-engineering",
		members: [
			{ role: "software-development", kind: "team", count: 1 },
			{ role: "engineering-platform", kind: "team", count: 1 },
		],
	});
	assert.equal(
		lib.buildTeamRosterTree(wideOrg, [bigTeamA, bigTeamB]).layout,
		"branch-spine",
	);
});

/* ----------------------------------------------------- 2. Mounted DOM */

test("mounted org chart handles empty, manager-only, no-manager, single, horizontal, and paired-spine DOM contracts", async () => {
	// Empty team: no sunken chart well, single "No members".
	const emptyMount = await mountElement(
		React.createElement(lib.TeamRosterOrgChart, {
			team: makeTeam({ manager: "", members: [] }),
		}),
	);
	try {
		assert.equal(
			emptyMount.document.querySelector(
				'[data-testid="team-roster-org-chart"]',
			),
			null,
		);
		assert.equal(emptyMount.document.body.textContent, "No members");
	} finally {
		await emptyMount.teardown();
	}

	// Manager with no members: manager node + single "No members", zero lists/connectors.
	const managerOnly = await mountElement(
		React.createElement(lib.TeamRosterOrgChart, {
			team: makeTeam({ manager: "watch-lead", members: [] }),
		}),
	);
	try {
		const chart = managerOnly.document.querySelector(
			'[data-testid="team-roster-org-chart"]',
		);
		assert.ok(chart);
		assert.equal(
			chart.querySelector('[data-roster-node="manager"] bdi')?.textContent,
			"watch-lead",
		);
		assert.equal(chart.querySelectorAll("ul").length, 0);
		assert.equal(chart.querySelectorAll(".border-control").length, 0);
		assert.equal(chart.textContent.match(RE_NO_MEMBERS)?.length, 1);
	} finally {
		await managerOnly.teardown();
	}

	// No manager with 3 reports: zero manager nodes and zero orphaned connector lines.
	const peerOnly = await mountElement(
		React.createElement(lib.TeamRosterOrgChart, {
			team: makeTeam({
				manager: "",
				members: [
					{ role: "reviewer", kind: "role", count: 2 },
					{ role: "writer", kind: "agent", count: 1 },
					{ role: "auditor", kind: "specialist", count: 1 },
				],
			}),
		}),
	);
	try {
		const chart = peerOnly.document.querySelector(
			'[data-testid="team-roster-org-chart"]',
		);
		assert.equal(chart.querySelector('[data-roster-node="manager"]'), null);
		assert.equal(chart.querySelectorAll("li").length, 3);
		assert.equal(chart.querySelectorAll(".border-control").length, 0);
		assert.doesNotMatch(chart.textContent, RE_TIMES_ONE);
		assert.match(chart.textContent, RE_TIMES_TWO);
	} finally {
		await peerOnly.teardown();
	}

	// 9-member paired-spine: single semantic list (9 items, no duplicated DOM) and odd last item stops cleanly.
	const nineMembers = await mountElement(
		React.createElement(lib.TeamRosterOrgChart, {
			team: makeTeam({
				manager: "desk-lead",
				members: Array.from({ length: 9 }, (_, i) => ({
					role: `role-${i + 1}`,
					kind: "role",
					count: 1,
				})),
			}),
		}),
	);
	try {
		const chart = nineMembers.document.querySelector(
			'[data-testid="team-roster-org-chart"]',
		);
		assert.equal(chart.getAttribute("data-roster-layout"), "paired-spine");
		const items = chart.querySelectorAll("li");
		assert.equal(items.length, 9);
		// Final 9th item's vertical spine stops at the horizontal tick instead of extending to bottom-0.
		const lastItem = items[8];
		const lastCenterSpine = [...lastItem.querySelectorAll("span")].find((el) =>
			el.className.includes("-end-px"),
		);
		assert.ok(lastCenterSpine, "odd last item draws the center spine");
		assert.equal(lastCenterSpine.className.includes("bottom-0"), false);
		assert.ok(
			lastCenterSpine.className.includes("h-[calc(0.625rem+1.25rem+1px)]"),
		);
	} finally {
		await nineMembers.teardown();
	}
});

test("mounted org chart renders nested teams, cycle note, diamond DAG, depth cap, count badge, and live locale updates", async () => {
	const started = lib.localeStore.currentLocale();
	lib.registerCatalogue("fr", {
		"ui.hub.teams.manager": "Responsable-FR",
		"ui.hub.teams.roster.cycle_note": "Deja-affiche-FR",
		"ui.agents.teams.kind.team": "Equipe-FR",
		"ui.agents.teams.kind.agent": "Agent-FR",
	});

	const qa = makeTeam({
		id: "qa",
		name: "qa-squad",
		manager: "qa-lead",
		members: [
			{ role: "qa-auto", kind: "agent", count: 1 },
			{ role: "cycle-root", kind: "team", count: 1 },
		],
	});
	const root = makeTeam({
		id: "root",
		name: "cycle-root",
		manager: "manager",
		members: [
			{ role: "qa-squad", kind: "team", count: 2 },
			{ role: "missing-external", kind: "team", count: 1 },
		],
	});

	const mounted = await mountElement(
		React.createElement(lib.TeamRosterOrgChart, {
			team: root,
			catalogueTeams: [root, qa],
		}),
	);
	try {
		const chart = mounted.document.querySelector(
			'[data-testid="team-roster-org-chart"]',
		);
		const branch = chart.querySelector('[data-roster-node="team-branch"]');
		assert.ok(branch, "resolved sub-team expands into a branch frame");
		assert.equal(branch.getAttribute("data-roster-depth"), "1");
		assert.ok(branch.classList.contains("bg-canvas"));
		// Sub-team with count: 2 shows ×2 and expands its subtree once (2 nested li nodes, not 4).
		assert.match(branch.textContent, RE_QA_SQUAD);
		assert.match(branch.textContent, RE_TIMES_TWO);
		assert.equal(branch.querySelectorAll("ul > li").length, 2);

		const cycleNode = branch.querySelector('[data-roster-team-state="cycle"]');
		assert.ok(cycleNode, "cyclic ancestor renders as cycle leaf node");
		assert.match(cycleNode.textContent, RE_CYCLE_NOTE);

		const unresolvedNode = chart.querySelector(
			'[data-roster-team-state="unresolved"]',
		);
		assert.ok(
			unresolvedNode,
			"unresolved sub-team renders as unresolved team node",
		);
		assert.match(unresolvedNode.textContent, RE_MISSING_EXTERNAL);

		// Every decorative SVG icon inside the chart carries aria-hidden="true".
		const svgs = chart.querySelectorAll("svg");
		assert.ok(svgs.length > 0);
		for (const svg of svgs) {
			assert.equal(svg.getAttribute("aria-hidden"), "true");
		}

		// Live locale switch repaints Manager, Team, Agent, and cycle note without remount.
		await act(async () => {
			lib.localeStore.setLocale("fr");
		});
		assert.match(chart.textContent, RE_MANAGER_FR);
		assert.match(chart.textContent, RE_TEAM_FR);
		assert.match(chart.textContent, RE_AGENT_FR);
		assert.match(chart.textContent, RE_CYCLE_FR);
	} finally {
		await act(async () => {
			lib.localeStore.setLocale(started);
		});
		await mounted.teardown();
	}

	// Mounted diamond DAG + alternating depth grounds + depth-4 cap metadata.
	const d5 = makeTeam({
		id: "m-d5",
		name: "leaf-cell",
		manager: "cell-lead",
		members: [{ role: "worker", kind: "agent", count: 1 }],
	});
	const d4 = makeTeam({
		id: "m-d4",
		name: "deep-pod",
		manager: "pod-lead",
		members: [
			{ role: "leaf-cell", kind: "team", count: 1 },
			{ role: "analyst", kind: "specialist", count: 2 },
		],
	});
	const d3 = makeTeam({
		id: "m-d3",
		name: "core-squad",
		manager: "squad-lead",
		members: [{ role: "deep-pod", kind: "team", count: 1 }],
	});
	const d2 = makeTeam({
		id: "m-d2",
		name: "product-dept",
		manager: "dept-lead",
		members: [{ role: "core-squad", kind: "team", count: 1 }],
	});
	const d1 = makeTeam({
		id: "m-d1",
		name: "division-alpha",
		manager: "vp",
		members: [{ role: "product-dept", kind: "team", count: 1 }],
	});
	const d0 = makeTeam({
		id: "m-d0",
		name: "global-org",
		manager: "chief",
		members: [{ role: "division-alpha", kind: "team", count: 1 }],
	});
	const deepMount = await mountElement(
		React.createElement(lib.TeamRosterOrgChart, {
			team: d0,
			catalogueTeams: [d0, d1, d2, d3, d4, d5],
		}),
	);
	try {
		const chart = deepMount.document.querySelector(
			'[data-testid="team-roster-org-chart"]',
		);
		const depth1 = chart.querySelector('[data-roster-depth="1"]');
		const depth2 = chart.querySelector('[data-roster-depth="2"]');
		const depth3 = chart.querySelector('[data-roster-depth="3"]');
		assert.ok(depth1?.classList.contains("bg-canvas"));
		assert.ok(depth2?.classList.contains("bg-sunken"));
		assert.ok(depth3?.classList.contains("bg-canvas"));
		const capped = chart.querySelector(
			'[data-roster-team-state="depth-capped"]',
		);
		assert.ok(
			capped,
			"depth-4 sub-team renders as depth-capped leaf Team node",
		);
		assert.match(capped.textContent, RE_THREE_MEMBERS);
		assert.equal(chart.textContent.includes("cell-lead"), false);
	} finally {
		await deepMount.teardown();
	}
});

test("OrgTeamsList passes full catalogueTeams so search-filtered parent teams still expand sub-teams client-only", async () => {
	const qaSquad = makeTeam({
		id: "qa-id",
		name: "qa-squad",
		manager: "qa-lead",
		members: [{ role: "qa-auto", kind: "agent", count: 1 }],
	});
	const parentOrg = makeTeam({
		id: "org-id",
		name: "delivery-org",
		manager: "vp-delivery",
		members: [{ role: "qa-squad", kind: "team", count: 1 }],
	});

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

	const requests = [];
	dom.window.api = {
		desktop: {
			request: async (req) => {
				requests.push(req.control?.operation ?? req.op);
				if (req.control?.operation === "org_teams.list") {
					return {
						status: 200,
						body: {
							result: {
								data: {
									msg: "Teams listed successfully",
									result: { teams: [parentOrg, qaSquad] },
								},
							},
						},
					};
				}
				return { status: 404, body: { detail: "not stubbed" } };
			},
		},
	};

	const { createRoot } = await import("react-dom/client");
	const queryClient = new lib.QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRoot(dom.window.document.getElementById("root"));
	try {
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

		// Filter down to only Delivery Org so QA Squad is filtered out of visibleTeams.
		const search = dom.window.document.querySelector(
			'[data-testid="agent-hub-org-teams-search"]',
		);
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				dom.window.HTMLInputElement.prototype,
				"value",
			).set.call(search, "delivery");
			search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		});
		assert.equal(
			dom.window.document.querySelectorAll("[data-hub-item]").length,
			1,
			"search narrows visible tiles to Delivery Org",
		);

		// Open Delivery Org preview and verify QA Squad still expanded from full catalogueTeams!
		const trigger = dom.window.document.querySelector(
			'[data-hub-item] button[aria-haspopup="dialog"]',
		);
		await act(async () => {
			trigger.dispatchEvent(
				new dom.window.MouseEvent("click", {
					bubbles: true,
					cancelable: true,
					detail: 0,
				}),
			);
		});
		const dialog = dom.window.document.querySelector('[role="dialog"]');
		assert.ok(dialog);
		assert.ok(
			dialog.querySelector('[data-roster-node="team-branch"]'),
			"QA Squad expands even while filtered out of visibleTeams",
		);
		assert.match(dialog.textContent, RE_QA_LEAD);
		assert.match(dialog.textContent, RE_QA_AUTO);
		assert.deepEqual(
			requests,
			["org_teams.list"],
			"strictly client-only: zero org_team.get requests",
		);
	} finally {
		await act(async () => root.unmount());
		await new Promise((resolve) => setTimeout(resolve, 0));
		queryClient.clear();
		dom.window.close();
		globalThis.window = previous.window;
		globalThis.document = previous.document;
		for (const [key, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globalThis[key];
		}
		globalThis.IS_REACT_ACT_ENVIRONMENT = previous.actEnvironment;
	}
});

test("org chart source obeys branding icon rules (no strokeWidth overrides)", () => {
	const source = readFileSync(
		`${FEATURE}/components/team-roster-org-chart.tsx`,
		"utf8",
	);
	assert.doesNotMatch(source, RE_STROKE_WIDTH);
});
