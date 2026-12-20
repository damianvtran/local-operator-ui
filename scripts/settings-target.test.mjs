import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * WHERE A SETTINGS REQUEST LANDS (`settings-target.ts`).
 *
 * Settings is a dialog now, but the `/settings?section=…` vocabulary survives:
 * the palette, the slash pickers and the provider-error guidance still build
 * those strings, and a stale hash is caught by the URL shim. Every one of them
 * is resolved by `parseSettingsHref` + `resolveSettingsPanel`, so this file
 * pins the alias table and the precedence rules, and - like the old
 * `settings-section-routes` scan - joins every literal `/settings…` in `src/`
 * to the panel it resolves to, so a route that names a section nobody renders
 * fails here instead of silently landing on General.
 */

/** The lookup `settings-dialog.tsx` provides to the store in the app. */
const lookup = (key) => sectionForSettingKey(key, "backend");

const bundle = await build({
	stdin: {
		contents: `export * from "./src/renderer/src/features/settings/settings-target"; export { sectionForSettingKey } from "./src/renderer/src/features/settings/promoted-setting-sections";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	define: { "import.meta.env": "{}" },
	jsx: "automatic",
	write: false,
});
const {
	SETTINGS_PANEL_IDS,
	LEGACY_SECTION_PANEL,
	panelForSection,
	resolveSettingsPanel,
	parseSettingsHref,
	settingsHref,
	isSettingsHref,
	sectionForSettingKey,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const PANELS_SOURCE = readFileSync(
	"src/renderer/src/features/settings/settings-panels.ts",
	"utf8",
);
const PAGE_SOURCE = readFileSync(
	"src/renderer/src/features/settings/components/settings-page.tsx",
	"utf8",
);

test("every old page section id resolves to the panel that now holds it", () => {
	const expected = {
		general: "general",
		appearance: "appearance",
		notifications: "notifications",
		speech: "voice",
		keyboard: "shortcuts",
		providers: "models",
		"search-providers": "models",
		"model-settings": "models",
		integrations: "integrations",
		plugins: "integrations",
		radient: "account",
		"agent-messages": "agent-messages",
		backend: "advanced",
		imports: "imports",
		privacy: "privacy",
		updates: "about",
		"system-prompt": "instructions",
		configuration: "about",
	};
	for (const [section, panel] of Object.entries(expected)) {
		assert.equal(panelForSection(section), panel, section);
	}
	// Every panel id is its own alias, so either spelling works.
	for (const id of SETTINGS_PANEL_IDS) assert.equal(panelForSection(id), id);
	// Nothing else sneaks in: the table is exactly panels + the legacy ids above.
	assert.deepEqual(
		Object.keys(LEGACY_SECTION_PANEL).sort(),
		[...new Set([...SETTINGS_PANEL_IDS, ...Object.keys(expected)])].sort(),
	);
	assert.equal(panelForSection("nope"), null);
	assert.equal(panelForSection("toString"), null, "no prototype keys");
});

test("the rail table names every panel exactly once, in id order", () => {
	const table = PANELS_SOURCE.slice(
		PANELS_SOURCE.indexOf("export const SETTINGS_PANELS"),
	);
	const ids = [...table.matchAll(/^\t\tid: "([a-z-]+)",$/gm)].map((m) => m[1]);
	assert.deepEqual(ids, [...SETTINGS_PANEL_IDS]);
});

test("every data-search-section the dialog renders maps to a panel", () => {
	const sources = [
		PAGE_SOURCE,
		...[
			"computer-settings-section.tsx",
			"notifications-section.tsx",
			"speech-section.tsx",
			"keyboard-shortcuts-section.tsx",
			"mcp-management-section.tsx",
			"privacy-section.tsx",
			"system-prompt.tsx",
		].map((file) =>
			readFileSync(
				`src/renderer/src/features/settings/components/${file}`,
				"utf8",
			),
		),
	].join("\n");
	const ids = new Set([
		...[...sources.matchAll(/data-search-section="([a-z-]+)"/g)].map(
			(m) => m[1],
		),
		...[...sources.matchAll(/searchSection="([a-z-]+)"/g)].map((m) => m[1]),
	]);
	assert.ok(ids.size >= 12, `parsed too few sections: ${[...ids]}`);
	for (const id of ids) {
		assert.notEqual(panelForSection(id), null, `section ${id} has no panel`);
	}
});

test("precedence: setting > panel > provider > mcp > filter > previous", () => {
	const r = (target, previous = "appearance") =>
		resolveSettingsPanel(target, previous, undefined, lookup);
	assert.equal(r(undefined), "appearance", "no target keeps the last panel");
	assert.equal(r({}), "appearance");
	assert.equal(r({ setting: "model_effort" }), "models");
	assert.equal(r({ setting: "team_bridge.enabled" }), "agent-messages");
	assert.equal(r({ setting: "language" }), "general");
	assert.equal(r({ setting: "memory.enabled" }), "advanced");
	assert.equal(r({ setting: "keymap.push_to_talk" }), "shortcuts");
	assert.equal(r({ panel: "speech" }), "voice");
	assert.equal(r({ panel: "computer" }), "computer");
	assert.equal(r({ panel: "unknown-section" }), "general");
	assert.equal(r({ provider: "openai" }), "models");
	assert.equal(r({ panel: "providers", provider: "openai" }), "models");
	assert.equal(r({ mcp: "reauth hubspot" }), "integrations");
	assert.equal(r({ filter: "web" }), "advanced");
	assert.equal(r({ panel: "backend", filter: "web-search" }), "advanced");
	assert.equal(
		r({ setting: "memory.enabled", panel: "appearance" }),
		"advanced",
		"a setting key names one row and outranks the section",
	);
});

test("without a lookup, every key is an Advanced row (the store's fallback)", () => {
	assert.equal(
		resolveSettingsPanel({ setting: "model_effort" }, "general"),
		"advanced",
	);
	assert.equal(
		resolveSettingsPanel({ setting: "memory.enabled" }, "general"),
		"advanced",
	);
});

test("a target on a panel this build hides lands on General", () => {
	const visible = (id) => id !== "agent-messages" && id !== "privacy";
	assert.equal(
		resolveSettingsPanel({ panel: "agent-messages" }, "about", visible),
		"general",
	);
	assert.equal(
		resolveSettingsPanel(
			{ setting: "team_bridge.enabled" },
			"about",
			visible,
			lookup,
		),
		"general",
	);
	assert.equal(
		resolveSettingsPanel({ panel: "privacy" }, "about", visible),
		"general",
	);
	assert.equal(
		resolveSettingsPanel({ panel: "updates" }, "general", visible),
		"about",
	);
});

test("hrefs parse and round-trip", () => {
	assert.equal(isSettingsHref("/settings"), true);
	assert.equal(isSettingsHref("/settings?section=updates"), true);
	assert.equal(isSettingsHref("/settings?section=computer"), true);
	assert.deepEqual(parseSettingsHref("/settings?section=computer"), {
		panel: "computer",
	});
	assert.equal(isSettingsHref("#/settings?section=updates"), true);
	assert.equal(isSettingsHref("/settings-old"), false);
	assert.equal(isSettingsHref("/chat"), false);
	assert.equal(isSettingsHref(undefined), false);
	assert.deepEqual(parseSettingsHref("/settings"), {});
	assert.deepEqual(
		parseSettingsHref("/settings?section=providers&provider=a%20b"),
		{
			panel: "providers",
			provider: "a b",
		},
	);
	assert.deepEqual(parseSettingsHref("?filter=web&setting="), {
		filter: "web",
	});
	assert.equal(isSettingsHref("#/plugins?mcp=linear"), true);
	assert.equal(isSettingsHref("/plugins/other"), false);
	for (const path of [
		"/plugins?mcp=linear",
		"/settings?section=plugins&mcp=linear",
		"/settings?section=integrations&mcp=linear",
	]) {
		const parsed = parseSettingsHref(path);
		assert.equal(parsed.mcp, "linear");
		assert.equal(resolveSettingsPanel(parsed, "general"), "integrations");
	}
	assert.deepEqual(parseSettingsHref("/settings?mcp=reauth%20hubspot"), {
		mcp: "reauth hubspot",
	});
	const target = { panel: "backend", filter: "web search", setting: "a.b" };
	assert.deepEqual(parseSettingsHref(settingsHref(target)), target);
	assert.equal(settingsHref(), "/settings");
});

/** The tracked TS/TSX files under `src/` (stories and tests included). */
function sourceFiles() {
	return execFileSync("git", ["ls-files", "-z", "src"], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	})
		.split("\0")
		.filter((file) => /\.(ts|tsx)$/.test(file));
}

test("every literal /settings?section=<id> in src/ names a known section", () => {
	const seen = [];
	for (const file of sourceFiles()) {
		const source = readFileSync(file, "utf8");
		for (const match of source.matchAll(/\/settings\?section=([a-z-]+)/g)) {
			seen.push(match[1]);
			assert.notEqual(
				panelForSection(match[1]),
				null,
				`${file}: /settings?section=${match[1]} names no panel`,
			);
		}
	}
	assert.ok(seen.length > 5, "the scan found too few routes to be credible");
});

test("no ?section= is built from a variable except the palette's panel ids", () => {
	const offenders = [];
	for (const file of sourceFiles()) {
		const source = readFileSync(file, "utf8");
		for (const match of source.matchAll(/\?section=\$\{([^}]+)\}/g)) {
			if (
				file.endsWith("command-palette/palette-search.ts") &&
				match[1] === "section.id"
			) {
				continue;
			}
			offenders.push(`${file}: ${match[0]}`);
		}
	}
	assert.deepEqual(offenders, []);
});
