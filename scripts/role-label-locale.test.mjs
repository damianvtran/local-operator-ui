/**
 * Built-in starter role display labels localize; machine slugs never move.
 *
 *     node scripts/run-desktop-tests.mjs scripts/role-label-locale.test.mjs
 *
 * WHAT THIS PINS.
 *  - PROVENANCE, NOT SPELLING: a user-created (`source: "custom"`) or
 *    provenance-less profile named `coder` is never rewritten even while `t()`
 *    resolves `ui.roles.coder` to a sentinel translation. Only `builtin` rows
 *    (and `installed` rows whose `seed_origin` names their own slug) whose
 *    `label` is still the shipped English title localize.
 *  - RETITLES WIN: an operator's `label` (`"Jordan Alvarez"`) and a custom Aida
 *    `aidaName` override always beat the catalogue label.
 *  - TEAMS AND DANGLING SLUGS STAY LITERAL: `kind: "team"` slots and slugs with
 *    no matching registry row render `member.role` unchanged.
 *  - RENDERED SURFACE + WIRE: a mounted `TeamDetail` under sentinel `fr`
 *    translations paints those sentinels in the Members and Model/effort
 *    tables while keeping `slug · label` tooltips (`slug` alone when identical),
 *    raw slugs for `onOpenAgent`, and canonical `role` strings in the
 *    `teams.update` payload — and typing a
 *    raw slug (`"coder"`, `"architect"`) into the member `SearchableSelect`
 *    still commits its canonical `id`.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const ROOT = process.cwd();
const scratchRoot = process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir();
const scratchDir = await mkdtemp(join(scratchRoot, "role-label-locale-"));
// The bundle is written OUTSIDE the worktree; this symlink lets Node resolve
// external React packages from the bundle's directory to one React instance.
await symlink(
	join(ROOT, "node_modules"),
	join(scratchDir, "node_modules"),
	"dir",
);

const result = await build({
	stdin: {
		contents: [
			'export { TeamDetail, managerOptions, memberOptions } from "../src/renderer/src/features/agents/components/team-detail";',
			'export { SEED_ROLE_LABEL_KEYS, profileRoleLabel, teamMemberLabel, teamMemberRoleTitle, bareStarterRoleLabel } from "../src/renderer/src/features/agents/utils/role-label";',
			'export { NumberRun, SubagentRowBody } from "../src/renderer/src/features/chat/components/run-details/run-detail-row-parts";',
			'export { viaTag } from "../src/renderer/src/features/code-review/code-review-model";',
			'export { slotList } from "../src/renderer/src/features/agent-hub/components/org-team-summary";',
			'export { filterSearchableOptions, buildComboboxRows, resolveActiveIndex, resolveEnter } from "../src/renderer/src/shared/components/ui/searchable-select";',
			'export { createElement } from "react";',
			'export { renderToStaticMarkup } from "react-dom/server";',
			'export * as i18n from "../src/i18n";',
		].join("\n"),
		resolveDir: `${ROOT}/scripts`,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	external: [
		"react",
		"react-dom",
		"react-dom/server",
		"react/jsx-runtime",
		"react-router-dom",
		"@tanstack/react-query",
	],
	alias: {
		"@shared": `${ROOT}/src/renderer/src/shared`,
		"@features": `${ROOT}/src/renderer/src/features`,
		"@assets": `${ROOT}/src/renderer/src/assets`,
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
		".ttf": "empty",
		".woff": "empty",
		".woff2": "empty",
	},
	define: { "import.meta.env": "{}" },
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
});

const bundlePath = join(scratchDir, "bundle.mjs");
await writeFile(bundlePath, result.outputFiles[0].text);

/* JSDOM globals BEFORE importing the bundle and react-dom/client. */
const DOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/agents",
	pretendToBeVisual: true,
});
const { window } = DOM;
window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
window.matchMedia = (query) => ({
	matches: false,
	media: query,
	onchange: null,
	addEventListener() {},
	removeEventListener() {},
	addListener() {},
	removeListener() {},
	dispatchEvent: () => false,
});
window.electron = {
	ipcRenderer: {
		on: () => () => {},
		removeListener: () => window.electron.ipcRenderer,
	},
};

const SHIMMED_GLOBALS = [
	"Element",
	"Node",
	"NodeList",
	"DocumentFragment",
	"ShadowRoot",
	"HTMLElement",
	"HTMLAnchorElement",
	"HTMLButtonElement",
	"HTMLDivElement",
	"HTMLFormElement",
	"HTMLImageElement",
	"HTMLInputElement",
	"HTMLParagraphElement",
	"HTMLSelectElement",
	"HTMLSpanElement",
	"HTMLTextAreaElement",
	"SVGElement",
	"MouseEvent",
	"KeyboardEvent",
	"FocusEvent",
	"PointerEvent",
	"Event",
	"CustomEvent",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"Document",
	"Window",
];
const shimMap = {
	document: window.document,
	window,
	navigator: window.navigator,
	location: window.location,
	history: window.history,
	localStorage: window.localStorage,
	sessionStorage: window.sessionStorage,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	IntersectionObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	matchMedia: window.matchMedia,
};
for (const key of SHIMMED_GLOBALS) shimMap[key] = window[key];
for (const [key, value] of Object.entries(shimMap)) {
	if (value === undefined) continue;
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
	configurable: true,
	writable: true,
	value: true,
});
globalThis.fetch = async () => ({
	ok: true,
	status: 200,
	json: async () => ({}),
});

const lib = await import(pathToFileURL(bundlePath).href);
const { i18n, createElement: h } = lib;
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import(
	"@tanstack/react-query"
);

const cleanI18n = () => {
	i18n.clearRegisteredCatalogues();
	i18n.setLocale("en");
};

const liveRoots = new Set();
const liveClients = new Set();

const disposeMount = async (mounted) => {
	if (!mounted) return;
	liveRoots.delete(mounted.root);
	liveClients.delete(mounted.client);
	try {
		await act(async () => mounted.root.unmount());
	} catch {
		// Already unmounted.
	}
	for (const mutation of mounted.client.getMutationCache().getAll()) {
		mutation.destroy?.();
	}
	mounted.client.clear();
	window.document.body.innerHTML = "";
};

after(async () => {
	for (const root of [...liveRoots]) {
		try {
			await act(async () => root.unmount());
		} catch {
			// Ignore teardown errors after a failed test.
		}
	}
	for (const client of liveClients) {
		for (const mutation of client.getMutationCache().getAll()) {
			mutation.destroy?.();
		}
		client.clear();
	}
	liveRoots.clear();
	liveClients.clear();
	cleanI18n();
	window.close();
	await rm(scratchDir, { recursive: true, force: true });
});

const SENTINELS = {
	"ui.roles.coder": "SENTINEL_CODEUR",
	"ui.roles.reviewer": "SENTINEL_REVIEWER",
	"ui.roles.manager": "SENTINEL_MANAGER",
	"ui.roles.architect": "SENTINEL_ARCHITECTE",
	"ui.roles.qa_tester": "SENTINEL_QA",
	"ui.roles.copy_reviewer": "SENTINEL_COPY",
	"ui.roles.aida": "SENTINEL_AIDA",
};

const useFrSentinels = (extra = {}) => {
	cleanI18n();
	i18n.registerCatalogue("fr", { ...SENTINELS, ...extra });
	i18n.setLocale("fr");
};

test("profileRoleLabel never translates custom, missing-source or prototype keys", () => {
	try {
		useFrSentinels();
		const { profileRoleLabel } = lib;
		assert.equal(
			profileRoleLabel({ name: "coder", source: "custom", label: "Coder" }),
			"Coder",
			"custom profile with seed slug never borrows catalogue label",
		);
		assert.equal(
			profileRoleLabel({ name: "coder", source: "custom" }),
			"coder",
		);
		assert.equal(profileRoleLabel({ name: "coder" }), "coder");
		assert.equal(profileRoleLabel({ name: "coder", source: null }), "coder");
		assert.equal(
			profileRoleLabel({ name: "coder", source: "installed" }),
			"coder",
			"installed without seed_origin stays literal",
		);
		assert.equal(
			profileRoleLabel({
				name: "coder",
				source: "installed",
				seed_origin: "reviewer",
			}),
			"coder",
		);
		for (const protoKey of [
			"constructor",
			"__proto__",
			"toString",
			"hasOwnProperty",
		]) {
			assert.equal(
				profileRoleLabel({ name: protoKey, source: "builtin" }),
				protoKey,
				`prototype key ${protoKey} must not match seed map`,
			);
			assert.equal(lib.bareStarterRoleLabel(protoKey), null);
		}
		assert.equal(
			profileRoleLabel({ name: "Coder", source: "builtin" }),
			"Coder",
			"slug lookup is exact case-sensitive",
		);
	} finally {
		cleanI18n();
	}
});

test("profileRoleLabel localizes pristine seeds and respects user retitles", () => {
	try {
		useFrSentinels();
		const { profileRoleLabel } = lib;
		assert.equal(
			profileRoleLabel({ name: "coder", source: "builtin", label: "Coder" }),
			"SENTINEL_CODEUR",
			"shipped English label still localizes",
		);
		assert.equal(
			profileRoleLabel({ name: "coder", source: "builtin" }),
			"SENTINEL_CODEUR",
		);
		assert.equal(
			profileRoleLabel({
				name: "coder",
				source: "installed",
				seed_origin: "coder",
				label: "Coder",
			}),
			"SENTINEL_CODEUR",
		);
		assert.equal(
			profileRoleLabel({
				name: "coder",
				source: "installed",
				seed_origin: "Coder",
			}),
			"SENTINEL_CODEUR",
			"seed_origin comparison is case-insensitive per contract",
		);
		for (const profile of [
			{ name: "coder", source: "builtin", label: "Jordan Alvarez" },
			{
				name: "coder",
				source: "installed",
				seed_origin: "coder",
				label: "  Jordan Alvarez  ",
			},
		]) {
			assert.equal(
				profileRoleLabel(profile),
				"Jordan Alvarez",
				"operator retitle via label survives translation",
			);
		}
		assert.equal(
			profileRoleLabel({ name: "qa-tester", source: "builtin" }),
			"SENTINEL_QA",
			"hyphenated slug maps to underscore key",
		);
		assert.equal(
			profileRoleLabel({ name: "copy-reviewer", source: "builtin" }),
			"SENTINEL_COPY",
		);
		assert.equal(Object.keys(lib.SEED_ROLE_LABEL_KEYS).length, 12);
	} finally {
		cleanI18n();
	}
});

test("aida display keeps custom persona name override and custom labels", () => {
	try {
		useFrSentinels();
		const { profileRoleLabel } = lib;
		assert.equal(
			profileRoleLabel(
				{ name: "aida", source: "builtin", label: "Aida" },
				"Nova",
			),
			"Nova",
			"custom Aida persona name always wins",
		);
		assert.equal(
			profileRoleLabel(
				{ name: "aida", source: "installed", label: "Aida" },
				"Nova",
			),
			"Nova",
		);
		assert.equal(
			profileRoleLabel({ name: "aida", source: "builtin", label: "Aida" }),
			"SENTINEL_AIDA",
			"default Aida label reads catalogue when no custom persona name is given",
		);
		assert.equal(
			profileRoleLabel({ name: "aida", source: "custom", label: "My Bot" }),
			"My Bot",
		);
	} finally {
		cleanI18n();
	}
});

test("teamMemberLabel and bareStarterRoleLabel keep teams and custom slugs literal", () => {
	try {
		useFrSentinels();
		const agents = [
			{ name: "coder", kind: "role", source: "builtin" },
			{ name: "changelog-writer", kind: "role", source: "custom" },
			{ name: "my-custom-bot", kind: "role", source: "custom" },
		];
		assert.equal(
			lib.teamMemberLabel({ role: "coder", kind: "team" }, agents),
			"coder",
			"team slug is never translated",
		);
		assert.equal(
			lib.teamMemberLabel({ role: "coder", kind: "agent" }, agents),
			"SENTINEL_CODEUR",
		);
		assert.equal(
			lib.teamMemberLabel({ role: "CODER", kind: "agent" }, agents),
			"SENTINEL_CODEUR",
			"registry row match is case-insensitive on name",
		);
		assert.equal(
			lib.teamMemberLabel({ role: "changelog-writer", kind: "agent" }, agents),
			"changelog-writer",
		);
		assert.equal(
			lib.teamMemberLabel({ role: "my-custom-bot", kind: "agent" }, agents),
			"my-custom-bot",
			"custom manager slug is never translated",
		);
		assert.equal(
			lib.teamMemberLabel({ role: "dangling-role", kind: "agent" }, agents),
			"dangling-role",
		);
		assert.equal(
			lib.teamMemberLabel({ role: "coder", kind: "agent" }, undefined),
			"coder",
		);
		assert.equal(lib.bareStarterRoleLabel("coder"), "SENTINEL_CODEUR");
		assert.equal(lib.bareStarterRoleLabel("Coder"), null);
		assert.equal(lib.bareStarterRoleLabel("changelog-writer"), null);
		assert.equal(lib.bareStarterRoleLabel(""), null);

		// Tooltip helper: slug · label when they differ, bare slug when equal.
		assert.equal(
			lib.teamMemberRoleTitle({ role: "coder", kind: "agent" }, agents),
			"coder · SENTINEL_CODEUR",
			"localized tooltip keeps slug discoverable beside localized label",
		);
		assert.equal(
			lib.teamMemberRoleTitle(
				{ role: "changelog-writer", kind: "agent" },
				agents,
			),
			"changelog-writer",
			"custom slug equal to label stays a bare slug in tooltip",
		);
		assert.equal(
			lib.teamMemberRoleTitle({ role: "release-crew", kind: "team" }, agents),
			"release-crew",
			"team kind tooltip stays literal slug",
		);
		assert.equal(
			lib.teamMemberRoleTitle({ role: "dangling-role", kind: "agent" }, agents),
			"dangling-role",
			"dangling role tooltip stays literal",
		);
	} finally {
		cleanI18n();
	}
});

test("mounted SubagentRowBody lets narrow rows truncate the role figure instead of crushing task label", async () => {
	try {
		useFrSentinels({ "ui.roles.copy_reviewer": "Relecteur de textes" });
		const row = {
			id: "job-copy",
			label: "Copier les fichiers de configuration",
			role: "copy-reviewer",
			status: "done",
			elapsedLabel: "1m5s",
			contextLabel: "42%",
			costLabel: "$0.31",
		};
		const container = window.document.createElement("div");
		window.document.body.append(container);
		const root = createRoot(container);
		liveRoots.add(root);
		try {
			await act(async () => {
				root.render(h(lib.SubagentRowBody, { row, kind: "subagent" }));
			});

			const labelSpan = container.querySelector(
				'span[title="Copier les fichiers de configuration"]',
			);
			assert.ok(labelSpan, "task label span is mounted with full title");
			assert.ok(
				labelSpan.classList.contains("min-w-0") &&
					labelSpan.classList.contains("flex-1") &&
					labelSpan.classList.contains("truncate"),
				"task label keeps its min-w-0 flex-1 truncate contract",
			);

			const roleText = container.querySelector(
				'span[title="Relecteur de textes"]',
			);
			assert.ok(
				roleText,
				"role figure span carries full localized label in title tooltip",
			);
			assert.equal(roleText.textContent, "Relecteur de textes");
			assert.ok(
				roleText.classList.contains("min-w-0") &&
					roleText.classList.contains("truncate"),
				"role text can truncate with ellipsis rather than push the task label to 0",
			);
			const roleFigure = roleText.parentElement;
			assert.ok(
				roleFigure.classList.contains("min-w-0") &&
					!roleFigure.classList.contains("shrink-0"),
				"role figure wrapper yields (min-w-0, no shrink-0)",
			);

			const numRun = roleFigure.parentElement;
			assert.ok(
				!numRun.classList.contains("shrink-0") &&
					numRun.classList.contains("shrink") &&
					numRun.classList.contains("min-w-auto") &&
					numRun.classList.contains("max-w-[60%]"),
				"NumberRun is capped at max-w-[60%] and yields flex space with min-w-auto numeric floor",
			);

			for (const numeric of ["1m5s", "42%", "$0.31"]) {
				const numSpan = [...numRun.querySelectorAll("span")].find(
					(el) => el.textContent === numeric,
				);
				assert.ok(numSpan, `${numeric} figure rendered`);
				assert.equal(
					numSpan.parentElement.classList.contains("shrink-0"),
					true,
					`${numeric} wrapper stays shrink-0 (never squeezed or clipped)`,
				);
				assert.equal(
					numSpan.classList.contains("truncate"),
					false,
					`${numeric} text never truncates`,
				);
			}

			// Wrapped overview cards keep wrapping the role rather than truncating it.
			const wrapHtml = lib.renderToStaticMarkup(
				h(lib.NumberRun, { row, includeModel: true, wrap: true }),
			);
			const wrapDoc = new JSDOM(wrapHtml).window.document;
			const wrapRoleText = [...wrapDoc.querySelectorAll("span")].find(
				(el) =>
					el.childElementCount === 0 &&
					el.textContent === "Relecteur de textes",
			);
			assert.ok(wrapRoleText, "wrapped role text span rendered");
			assert.equal(wrapRoleText.getAttribute("title"), null);
			assert.equal(wrapRoleText.classList.contains("truncate"), false);
			assert.equal(
				wrapRoleText.parentElement.classList.contains("shrink-0"),
				true,
				"wrapped role figure keeps shrink-0 so cards wrap cleanly",
			);
		} finally {
			liveRoots.delete(root);
			await act(async () => root.unmount());
			container.remove();
		}
	} finally {
		cleanI18n();
	}
});

test("NumberRun, viaTag and hub slotList localize built-in slugs only", () => {
	try {
		useFrSentinels();
		const html = lib.renderToStaticMarkup(
			lib.createElement(lib.NumberRun, { row: { role: "coder" } }),
		);
		assert.ok(html.includes("SENTINEL_CODEUR"), html);
		const customHtml = lib.renderToStaticMarkup(
			lib.createElement(lib.NumberRun, { row: { role: "changelog-writer" } }),
		);
		assert.ok(customHtml.includes("changelog-writer"), customHtml);
		assert.ok(!customHtml.includes("SENTINEL_"), customHtml);

		const expectedVia = i18n.t("ui.code_review.relation.subagent_path", {
			path: ["SENTINEL_CODEUR", "SENTINEL_REVIEWER", "custom-bot"].join(" › "),
		});
		assert.equal(
			lib.viaTag({
				agent_role: "coder",
				path: ["coder", "reviewer", "custom-bot"],
			}),
			expectedVia,
		);

		const summary = lib.slotList({
			members: [
				{ role: "coder", kind: "agent", count: 2 },
				{ role: "release-crew", kind: "team", count: 1 },
				{ role: "changelog-writer", kind: "agent", count: 1 },
			],
		});
		assert.equal(summary, "SENTINEL_CODEUR ×2, release-crew, changelog-writer");
	} finally {
		cleanI18n();
	}
});

/* ------------------------------------------------- mounted TeamDetail proof -- */

const builtinProfile = (name, label) => ({
	name,
	label,
	kind: "role",
	source: "builtin",
	agent_id: null,
	description: "",
	tools: null,
	effort: null,
	delegate: false,
	instructions: "",
});

const AGENTS = [
	builtinProfile("coder", "Coder"),
	builtinProfile("reviewer", "Reviewer"),
	builtinProfile("manager", "Manager"),
	builtinProfile("architect", "Architect"),
];

const makeTeam = () => ({
	id: "team-crew",
	name: "crew",
	label: "crew",
	description: "Ships things.",
	manager: "manager",
	instructions: "Work together.",
	project: "",
	members: [
		{ role: "coder", kind: "agent", count: 1 },
		{ role: "reviewer", kind: "agent", count: 2 },
		{ role: "release-crew", kind: "team", count: 1 },
	],
});

const makeSubTeam = () => ({
	id: "team-release",
	name: "release-crew",
	label: "release-crew",
	description: "Releases.",
	manager: "manager",
	instructions: "",
	project: "",
	members: [{ role: "coder", kind: "agent", count: 1 }],
});

const readingMember = (role, kind) => ({
	role,
	kind,
	tier: { value: "hi", source: "team" },
	model: { value: "anthropic/claude-opus-5-5", source: "tier" },
	effort: { value: "high", requested: "high", source: "team" },
	available: true,
	reason: "",
});

const buttonNamed = (scope, name) =>
	[...(scope?.querySelectorAll("button") ?? [])].find(
		(button) => button.textContent?.trim() === name,
	) ?? null;

const settle = async (done, budgetMs = 4_000) => {
	const started = Date.now();
	while (Date.now() - started < budgetMs) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
		if (done()) return true;
	}
	return false;
};

const typeIntoCombobox = async (input, text) => {
	const setter = Object.getOwnPropertyDescriptor(
		window.HTMLInputElement.prototype,
		"value",
	).set;
	await act(async () => {
		input.focus();
		input.click();
	});
	await act(async () => {
		setter.call(input, text);
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	await act(async () => {
		input.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "Enter",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
};

test("mounted TeamDetail renders localized labels while wire and state keep canonical slugs", async () => {
	const { t } = i18n;
	const writes = [];
	const calls = [];
	const openedAgents = [];
	const teamFixture = makeTeam();
	const subTeam = makeSubTeam();
	let savedTeam = { ...teamFixture };

	const handler = async (request) => {
		calls.push(request.op);
		switch (request.op) {
			case "teams.get":
				return { status: 200, body: { result: { ...savedTeam } } };
			case "teams.effective":
				return {
					status: 200,
					body: {
						result: {
							team: savedTeam.name,
							members: (savedTeam.members ?? []).map((m) =>
								readingMember(m.role, m.kind),
							),
						},
					},
				};
			case "teams.update": {
				writes.push(request.fields);
				savedTeam = { ...savedTeam, ...request.fields };
				return { status: 200, body: { result: { ...savedTeam } } };
			}
			default:
				throw new Error(
					`unexpected desktop op in role-label test: ${request.op}`,
				);
		}
	};
	window.api = { desktop: { request: handler } };

	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { retry: false, gcTime: 0 },
		},
	});
	const container = window.document.createElement("div");
	window.document.body.append(container);
	const root = createRoot(container);
	const mounted = { root, client };
	liveRoots.add(root);
	liveClients.add(client);

	try {
		useFrSentinels();
		await act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(
						MemoryRouter,
						null,
						h(lib.TeamDetail, {
							team: teamFixture,
							agents: AGENTS,
							teams: [teamFixture, subTeam],
							askEnabled: false,
							onSaved: () => {},
							onOpenAgent: (name) => openedAgents.push(name),
							onAskAgent: () => {},
						}),
					),
				),
			);
		});

		const readingTableSel = `table[aria-label="${t("ui.agents.models.reading.title")}"]`;
		assert.ok(
			await settle(() =>
				Boolean(container.querySelector(`${readingTableSel} tbody tr`)),
			),
			"the model/effort reading table never rendered",
		);

		/* 1. Model table cells: localized label, slug · label tooltip (slug when equal), w-36 role col. */
		const readingTable = container.querySelector(readingTableSel);
		const readingCols = [...readingTable.querySelectorAll("colgroup col")];
		assert.equal(readingCols.length, 3);
		assert.ok(
			readingCols[0].classList.contains("w-36") &&
				!readingCols[0].classList.contains("w-24"),
			`Model role column must be w-36 (144px), got ${readingCols[0].className}`,
		);
		assert.ok(readingCols[2].classList.contains("w-32"));

		const coderTitleSpan = container.querySelector(
			`${readingTableSel} span[title="coder · SENTINEL_CODEUR"]`,
		);
		const reviewerTitleSpan = container.querySelector(
			`${readingTableSel} span[title="reviewer · SENTINEL_REVIEWER"]`,
		);
		const teamTitleSpan = container.querySelector(
			`${readingTableSel} span[title="release-crew"]`,
		);
		assert.ok(
			coderTitleSpan,
			"coder tooltip carries both slug and localized label",
		);
		assert.equal(coderTitleSpan.textContent, "SENTINEL_CODEUR");
		assert.equal(
			coderTitleSpan.getAttribute("title"),
			"coder · SENTINEL_CODEUR",
		);
		assert.equal(reviewerTitleSpan?.textContent, "SENTINEL_REVIEWER");
		assert.equal(
			reviewerTitleSpan?.getAttribute("title"),
			"reviewer · SENTINEL_REVIEWER",
		);
		assert.equal(teamTitleSpan?.textContent, "release-crew");
		assert.equal(teamTitleSpan?.getAttribute("title"), "release-crew");

		/* 2. Read-only Members table and separate ×N count cells. */
		const membersTable = container.querySelector(
			`table[aria-label="${t("ui.agents.teams.section.members_aria")}"]`,
		);
		assert.ok(membersTable, "Members table is mounted");
		// MemberCols' second <col> is the Type column (w-24), untouched by the Model role column fix.
		assert.ok(
			membersTable
				.querySelectorAll("colgroup col")[1]
				?.classList.contains("w-24"),
			"Members table Type column keeps w-24",
		);
		const memberRowTexts = [...membersTable.querySelectorAll("tbody tr")].map(
			(row) => row.textContent ?? "",
		);
		assert.ok(
			memberRowTexts.some(
				(text) => text.includes("SENTINEL_CODEUR") && text.includes("×1"),
			),
			`localized coder + count missing in ${JSON.stringify(memberRowTexts)}`,
		);
		assert.ok(
			memberRowTexts.some(
				(text) => text.includes("SENTINEL_REVIEWER") && text.includes("×2"),
			),
			`localized reviewer + count missing in ${JSON.stringify(memberRowTexts)}`,
		);
		assert.ok(
			memberRowTexts.some((text) => text.includes("release-crew")),
			"nested team slug stays literal in Members table",
		);

		/* 3. Manager row prints localized label but navigates by raw slug. */
		const managerTable = container.querySelector(
			`table[aria-label="${t("ui.agents.teams.field.manager_aria")}"]`,
		);
		const managerButton = managerTable?.querySelector("tbody button");
		assert.ok(managerButton, "manager link button is mounted");
		assert.equal(managerButton.textContent?.trim(), "SENTINEL_MANAGER");
		await act(async () => managerButton.click());
		assert.deepEqual(
			openedAgents,
			["manager"],
			"onOpenAgent receives raw slug",
		);

		/* 4. Edit view: steppers/overrides use localized label; combobox shows label. */
		await act(async () => {
			buttonNamed(container, t("ui.agents.detail.action.edit"))?.click();
		});
		const moreAria = t("ui.agents.teams.action.more_aria", {
			role: "SENTINEL_CODEUR",
		});
		assert.ok(
			await settle(() =>
				Boolean(container.querySelector(`[aria-label="${moreAria}"]`)),
			),
			`stepper aria-label did not use localized label (wanted ${moreAria})`,
		);
		assert.ok(
			container.querySelector(
				`[aria-label="${t("ui.agents.teams.action.fewer_aria", { role: "SENTINEL_CODEUR" })}"]`,
			),
			"fewer stepper aria-label uses localized label",
		);

		/* 5. Pure SearchableSelect resolution: raw slug typed still resolves id. */
		const agentOpts = lib
			.managerOptions(AGENTS, [teamFixture, subTeam])
			.filter((option) => option.kind === "agent");
		const coderOpt = agentOpts.find((option) => option.id === "coder");
		assert.equal(coderOpt?.name, "SENTINEL_CODEUR");
		assert.ok(coderOpt?.keywords?.includes("coder"));
		const rows = lib.buildComboboxRows(agentOpts, "coder", "", true);
		const resolved = lib.resolveActiveIndex(rows, "coder", "", -1);
		const outcome = lib.resolveEnter(rows, resolved);
		assert.equal(outcome.kind, "option");
		assert.equal(outcome.option.id, "coder");
		assert.equal(outcome.option.name, "SENTINEL_CODEUR");

		/* 6. Real mounted comboboxes: display label in field, raw slug typed commits id. */
		const comboboxes = [
			...container.querySelectorAll('input[role="combobox"]'),
		];
		const member0Input = comboboxes.find(
			(input) => input.value === "SENTINEL_CODEUR",
		);
		const member1Input = comboboxes.find(
			(input) => input.value === "SENTINEL_REVIEWER",
		);
		assert.ok(member0Input, "member 0 combobox displays localized label");
		assert.ok(member1Input, "member 1 combobox displays localized label");

		// First type raw slug "coder" into member 1: commits canonical "coder" and
		// field settles back on the localized display label, not the typed slug.
		await typeIntoCombobox(member1Input, "coder");
		assert.equal(
			member1Input.value,
			"SENTINEL_CODEUR",
			"after Enter on typed slug, selection display is localized label",
		);
		// Then type raw slug "architect" into member 1 to leave a distinct roster.
		await typeIntoCombobox(member1Input, "architect");
		assert.equal(member1Input.value, "SENTINEL_ARCHITECTE");

		/* 7. Save: canonical slugs go on the wire, zero sentinel text, props unmutated. */
		await act(async () => {
			buttonNamed(
				container.querySelector('[data-testid="edit-footer"]'),
				t("ui.agents.detail.action.save_changes"),
			)?.click();
		});
		assert.ok(
			await settle(() => writes.length >= 1),
			"teams.update was never sent to bridge",
		);
		const savedMembers = writes[0].members ?? [];
		assert.deepEqual(
			savedMembers.map((m) => m.role),
			["coder", "architect", "release-crew"],
			"saved members carry canonical role/team slugs only",
		);
		assert.equal(
			JSON.stringify(writes).includes("SENTINEL"),
			false,
			"no localized display label ever reaches wire payload",
		);
		assert.deepEqual(
			teamFixture.members.map((m) => m.role),
			["coder", "reviewer", "release-crew"],
			"input team prop members are never mutated in place",
		);
	} finally {
		await disposeMount(mounted);
		cleanI18n();
	}
});

test("mounted TeamDetail keeps custom manager, custom member and retitled roles byte-identical", async () => {
	const { t } = i18n;
	const openedAgents = [];
	const customAgents = [
		builtinProfile("reviewer", "Reviewer"),
		{ ...builtinProfile("my-custom-bot", "my-custom-bot"), source: "custom" },
		{
			...builtinProfile("changelog-writer", "changelog-writer"),
			source: "custom",
		},
		{
			...builtinProfile("retitled-writer", "Retitled Writer"),
			source: "custom",
		},
		builtinProfile("scout", "Scout the Explorer"),
	];
	const teamFixture = {
		...makeTeam(),
		manager: "my-custom-bot",
		members: [
			{ role: "reviewer", kind: "agent", count: 1 },
			{ role: "changelog-writer", kind: "agent", count: 1 },
			{ role: "retitled-writer", kind: "agent", count: 1 },
			{ role: "scout", kind: "agent", count: 1 },
		],
	};
	const savedTeam = { ...teamFixture };
	window.api = {
		desktop: {
			request: async (request) => {
				if (request.op === "teams.get") {
					return { status: 200, body: { result: { ...savedTeam } } };
				}
				if (request.op === "teams.effective") {
					return {
						status: 200,
						body: {
							result: {
								team: savedTeam.name,
								members: savedTeam.members.map((m) =>
									readingMember(m.role, m.kind),
								),
							},
						},
					};
				}
				throw new Error(
					`unexpected desktop op in role-label test: ${request.op}`,
				);
			},
		},
	};

	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { retry: false, gcTime: 0 },
		},
	});
	const container = window.document.createElement("div");
	window.document.body.append(container);
	const root = createRoot(container);
	const mounted = { root, client };
	liveRoots.add(root);
	liveClients.add(client);

	try {
		useFrSentinels({ "ui.roles.scout": "SENTINEL_ECLAIREUR" });
		await act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(
						MemoryRouter,
						null,
						h(lib.TeamDetail, {
							team: teamFixture,
							agents: customAgents,
							teams: [teamFixture],
							askEnabled: false,
							onSaved: () => {},
							onOpenAgent: (name) => openedAgents.push(name),
							onAskAgent: () => {},
						}),
					),
				),
			);
		});

		const readingTableSel = `table[aria-label="${t("ui.agents.models.reading.title")}"]`;
		assert.ok(
			await settle(() =>
				Boolean(container.querySelector(`${readingTableSel} tbody tr`)),
			),
			"the model/effort reading table never rendered",
		);

		const managerTable = container.querySelector(
			`table[aria-label="${t("ui.agents.teams.field.manager_aria")}"]`,
		);
		const managerButton = managerTable?.querySelector("tbody button");
		assert.ok(managerButton, "custom manager link button is mounted");
		assert.equal(managerButton.textContent?.trim(), "my-custom-bot");
		assert.equal(managerButton.getAttribute("dir"), "auto");
		await act(async () => managerButton.click());
		assert.deepEqual(openedAgents, ["my-custom-bot"]);

		const membersTable = container.querySelector(
			`table[aria-label="${t("ui.agents.teams.section.members_aria")}"]`,
		);
		assert.ok(membersTable, "Members table is mounted");
		const memberLabels = [...membersTable.querySelectorAll("tbody tr")].map(
			(row) => ({
				label: row.querySelector('[dir="auto"]')?.textContent,
				dir: row.querySelector('[dir="auto"]')?.getAttribute("dir"),
			}),
		);
		assert.deepEqual(memberLabels, [
			{ label: "SENTINEL_REVIEWER", dir: "auto" },
			{ label: "changelog-writer", dir: "auto" },
			{ label: "Retitled Writer", dir: "auto" },
			{ label: "Scout the Explorer", dir: "auto" },
		]);

		const readingTable = container.querySelector(readingTableSel);
		assert.ok(
			readingTable.querySelector("colgroup col")?.classList.contains("w-36"),
			"Model role column uses w-36",
		);
		for (const [slug, expected, expectedTitle] of [
			["reviewer", "SENTINEL_REVIEWER", "reviewer · SENTINEL_REVIEWER"],
			["changelog-writer", "changelog-writer", "changelog-writer"],
			[
				"retitled-writer",
				"Retitled Writer",
				"retitled-writer · Retitled Writer",
			],
			["scout", "Scout the Explorer", "scout · Scout the Explorer"],
		]) {
			const span = [
				...readingTable.querySelectorAll(
					"tbody td:first-child span[dir='auto']",
				),
			].find((el) => el.textContent === expected);
			assert.ok(span, `reading row for ${slug} (${expected}) is mounted`);
			assert.equal(span.textContent, expected);
			assert.equal(span.getAttribute("dir"), "auto");
			assert.equal(span.getAttribute("title"), expectedTitle);
		}
	} finally {
		await disposeMount(mounted);
		cleanI18n();
	}
});
