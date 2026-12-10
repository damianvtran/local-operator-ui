import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";

// Exercise the shipped page, queries and stores across a fixture preload. This
// is React in a DOM, not a pixel, Electron IPC, or real provider sign-in claim.
const dom = new JSDOM("<!doctype html><body></body>", {
	url: "https://plugins.test.invalid/",
	pretendToBeVisual: true,
});
for (const key of Object.getOwnPropertyNames(dom.window)) {
	if (key in globalThis) continue;
	try {
		globalThis[key] = dom.window[key];
	} catch {
		// Own getters on the JSDOM document require its realm.
	}
}
globalThis.Event = dom.window.Event;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
dom.window.Element.prototype.scrollIntoView = () => {};
after(() => dom.window.close());
const { createRoot } = await import("react-dom/client");
const { outputFiles } = await build({
	stdin: {
		contents: `
			export { bundledCatalogues } from './src/i18n/keys.gen';
			export { applyCapabilities } from './src/i18n/locale';
			export { McpManagementSection } from './src/renderer/src/features/settings/components/mcp-management-section';
			export { useSettingsUrlBridge } from './src/renderer/src/shared/hooks/use-settings-route';
			export { filterPluginDirectory, pluginDirectory, pluginCategories, pluginDocsUrl } from './src/renderer/src/features/plugins/plugins-model';
			export { pluginsQueryKey } from './src/renderer/src/features/plugins/plugins-page';
			export { mcpCatalogKeys } from './src/renderer/src/shared/api/local-operator/mcp-catalog';
			export { useUiPreferencesStore } from './src/renderer/src/shared/store/ui-preferences-store';
			export { useCanonicalSessionsStore } from './src/renderer/src/shared/store/canonical-sessions-store';
			export { useConversationInputStore } from './src/renderer/src/shared/store/conversation-input-store';
			export { openSettings, useSettingsDialogStore } from './src/renderer/src/features/settings/settings-dialog-store';
			export { PROJECT, SESSION, catalogue, makeBridge, managedRow, mcpRow } from './scripts/plugins-fixture/bridge';
		`,
		resolveDir: process.cwd(),
	},
	tsconfig: "tsconfig.app.json",
	bundle: true,
	platform: "node",
	format: "cjs",
	packages: "external",
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	loader: { ".css": "empty", ".svg": "text", ".png": "dataurl" },
	write: false,
});
const module = { exports: {} };
const require = createRequire(import.meta.url);
// Use the same entry points as the bundle; the import and require builds of
// React Query otherwise provide different contexts.
const { QueryClient, QueryClientProvider } = require("@tanstack/react-query");
const { MemoryRouter, useRoutes } = require("react-router-dom");
// Keep the trusted test bundle in memory, not as a temporary worktree file.
new Function("require", "module", "exports", outputFiles[0].text)(
	require,
	module,
	module.exports,
);
const {
	applyCapabilities,
	bundledCatalogues,
	McpManagementSection,
	PROJECT,
	SESSION,
	catalogue,
	makeBridge,
	managedRow,
	mcpRow,
	mcpCatalogKeys,
	openSettings,
	pluginCategories,
	pluginDirectory,
	filterPluginDirectory,
	pluginDocsUrl,
	pluginsQueryKey,
	useSettingsDialogStore,
	useSettingsUrlBridge,
	useUiPreferencesStore,
	useCanonicalSessionsStore,
	useConversationInputStore,
} = module.exports;

const byText = (text, root = document) =>
	[...root.querySelectorAll("button")].find((b) => b.textContent === text);
const row = (id) => document.querySelector(`[data-plugin-id="${id}"]`);
const configured = (name) =>
	document.querySelector(`[data-integration="${name}"]`);
const mark = (tile) => tile.querySelector(":scope > [data-plugin-mark]");
const assertNeutral = (tile, icon = "plug") => {
	assert.equal(mark(tile).dataset.pluginMark, "neutral");
	assert.equal(tile.querySelector("img"), null);
	assert.ok(mark(tile).querySelector(`.lucide-${icon}`));
};
const assertDiscoveryOnly = (tile) => {
	assert.equal(mark(tile).dataset.pluginMark, "image");
	assert.equal(
		tile.querySelector(
			"[data-integration-action], [data-integration-menu], input",
		),
		null,
	);
};
const categoryButton = () =>
	document.querySelector(
		'button[aria-haspopup="menu"]:not([data-integration-menu])',
	);
const ids = () =>
	[...document.querySelectorAll("[data-plugin-id]")].map(
		(el) => el.dataset.pluginId,
	);
const search = () => document.querySelector('input[type="search"]');
const click = async (button) => {
	assert.ok(button, "action must exist before clicking");
	await act(async () => {
		button.focus();
		button.click();
	});
};
const enterQuery = async (value) => {
	await act(async () => {
		const field = search();
		field.focus();
		Object.getOwnPropertyDescriptor(
			window.HTMLInputElement.prototype,
			"value",
		).set.call(field, value);
		field.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
};
const keyDown = (el, key) =>
	act(async () => {
		el.dispatchEvent(
			new window.KeyboardEvent("keydown", { key, bubbles: true }),
		);
	});
const settle = async (condition) => {
	for (let i = 0; !condition() && i < 24; i++) {
		await act(async () => new Promise((resolve) => setTimeout(resolve, 1)));
	}
	assert.ok(condition(), "expected UI did not settle");
};
function PluginsSettingsRoute({ sessionId }) {
	const background = useSettingsUrlBridge();
	const draft = useRoutes(
		[{ path: "/chat", element: h("div", { "data-chat-arrival": "" }) }],
		background,
	);
	const { open, panel, request } = useSettingsDialogStore();
	return open && panel === "integrations"
		? h(McpManagementSection, {
				sessionId,
				home: request?.mcpHome,
				highlightServer: request?.mcp,
				requestNonce: request?.nonce,
			})
		: draft;
}

async function mount(t, opts) {
	const fixture = makeBridge(opts);
	window.api = fixture.bridge;
	useSettingsDialogStore.getState().closeSettings();
	const client = new QueryClient({
		defaultOptions: {
			queries: { gcTime: 0, retryDelay: 0 },
			mutations: { gcTime: 0 },
		},
	});
	const rootElement = document.body.appendChild(document.createElement("div"));
	const root = createRoot(rootElement);
	t.after(async () => {
		await act(async () => root.unmount());
		client.clear();
		rootElement.remove();
		window.api = undefined;
	});
	await act(async () =>
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(
					MemoryRouter,
					{ initialEntries: [opts?.path ?? "/plugins"] },
					h(PluginsSettingsRoute, { sessionId: opts?.sessionId }),
				),
			),
		),
	);
	return { ...fixture, client };
}

const filterPlugins = (plugins, filters) =>
	filterPluginDirectory(pluginDirectory(plugins, []), filters).map(
		({ plugin }) => plugin,
	);

test("category metadata never invents rows, falls back for the old shelf, and accepts future additions", () => {
	const old = catalogue.slice(0, 9);
	assert.deepEqual(pluginCategories(old), [
		"productivity",
		"communication",
		"developer",
		"crm_commerce",
		"data_analytics",
		"research_legal",
	]);
	const future = {
		...old[0],
		id: "future",
		name: "नमस्ते",
		category: "future-category",
	};
	assert.deepEqual(pluginCategories([future]), []);
	assert.deepEqual(
		filterPlugins([future], {
			query: "नमस्ते",
			installedOnly: false,
			category: "all",
		}),
		[future],
	);
	assert.deepEqual(
		filterPlugins(old, {
			query: "Figma",
			installedOnly: false,
			category: "all",
		}),
		[],
	);
	for (const input of [
		"http://example.invalid",
		"https://user:pass@example.invalid",
		"file:///tmp/helper",
		"app:oauth",
		"not a url",
		null,
	]) {
		assert.equal(pluginDocsUrl(input), null);
	}
});

test("the catalogue combines keyboard filters and resets without a visible title or intro", async (t) => {
	await mount(t);
	await settle(() => ids().length === 17);
	const heading = document.querySelector("section[aria-labelledby] > h2");
	assert.ok(heading.classList.contains("sr-only"));
	assert.equal(
		heading.closest("section").getAttribute("aria-labelledby"),
		heading.id,
	);
	assert.ok(heading.nextElementSibling.contains(search()));
	await enterQuery("JIRA / confluence");
	assert.deepEqual(ids(), ["atlassian"]);
	await click(document.querySelector('[aria-label="Clear search"]'));
	assert.equal(document.activeElement, search());
	assert.equal(ids().length, 17);
	const category = categoryButton();
	assert.match(category.textContent, /Category.*All/);
	assert.match(category.className, /font-normal text-ink-dim/);
	await keyDown(category, "ArrowDown");
	await settle(() => document.querySelector('[role="menu"]'));
	const option = [...document.querySelectorAll('[role="menuitemradio"]')].find(
		(el) => el.textContent === "Design and media",
	);
	assert.ok(option);
	await keyDown(option, "Enter");
	assert.deepEqual(ids(), ["figma"]);
	assert.match(category.className, /bg-row-selected/);
	assert.equal(row("figma").querySelector("button"), null);
	assert.ok(row("figma").textContent.includes("Documentation only"));
	assert.ok(!row("figma").textContent.includes("requirements"));
	assert.equal(
		row("figma").querySelector("a").href,
		"https://example.invalid/docs/figma",
	);
	await enterQuery("gcloud");
	assert.equal(
		document.querySelector("output")?.textContent,
		"No plugins match your filters.",
	);
	await click(byText("Reset filters"));
	assert.equal(document.activeElement, search());
	await click(byText("Installed"));
	assert.equal(
		document.querySelector("output")?.textContent,
		"No plugins installed yet.",
	);
	await click(byText("Reset filters"));
	assert.equal(ids().length, 17);
});

test("all 17 curated IDs render distinct, packaged provider images in both schemes", async (t) => {
	const expected = {
		"google-workspace": ["google-workspace-on-light.png"],
		"microsoft-365": ["microsoft-365-on-light.png"],
		slack: ["slack-on-light.png"],
		linear: ["linear-on-light.png", "linear-on-dark.png"],
		github: ["github-on-light.png", "github-on-dark.png"],
		gitlab: ["gitlab-on-light.png"],
		posthog: ["posthog-on-light.png", "posthog-on-dark.png"],
		hubspot: ["hubspot-on-light.png"],
		minerva: ["minerva-on-light.png", "minerva-on-dark.png"],
		notion: ["notion-on-light.png"],
		atlassian: ["atlassian-on-light.png", "atlassian-on-dark.png"],
		sentry: ["sentry-on-light.png", "sentry-on-dark.png"],
		stripe: ["stripe-on-light.png"],
		supabase: ["supabase.png"],
		vercel: ["vercel-on-light.png", "vercel-on-dark.png"],
		figma: ["figma-on-light.png", "figma-on-dark.png"],
		"google-developer-knowledge": ["google-developer-knowledge-on-light.png"],
	};
	// Keep the previously shipped dark-purple and white Minerva wings byte for
	// byte, not just whichever PNG happens to have the expected name.
	const minervaWings = [
		"e943cc2914d96deff697ddc2f04f60d8c781c97f9798a6a2e96c0b67687d5151",
		"77435ede481d59b8fa7a69d268c52e5d6492eb51b24df6dee0271fbb9ff23610",
	];
	const rows = catalogue.map((item) =>
		item.id === "minerva"
			? { ...item, installed: true, enabled: true, server_name: "minerva" }
			: item,
	);
	await mount(t, {
		rows,
		servers: [
			managedRow("minerva"),
			mcpRow("figma", {
				source: {
					kind: "codex",
					path: null,
					editable: false,
					owned_scope: null,
				},
				endpoint: {
					command: null,
					url: "https://figma.test.invalid/mcp",
					endpoint_redacted: false,
				},
				actions: ["test"],
			}),
		],
	});
	const initialTheme = useUiPreferencesStore.getState().themeName;
	t.after(() => useUiPreferencesStore.getState().setTheme(initialTheme));
	await settle(
		() => ids().length === 17 && configured("figma") && configured("minerva"),
	);

	const lightDigests = new Map();
	for (const [index, theme] of [
		"localOperatorLight",
		"localOperatorDark",
	].entries()) {
		await act(async () => useUiPreferencesStore.getState().setTheme(theme));
		assert.deepEqual(ids(), Object.keys(expected));
		const digests = new Set();
		for (const [id, files] of Object.entries(expected)) {
			const tile = row(id);
			assertDiscoveryOnly(tile);
			const slot = mark(tile);
			assert.equal(slot.getAttribute("aria-hidden"), "true", id);
			assert.equal(slot.textContent, "", id);
			assert.equal(slot.children.length, 1, id);
			const file = files[index] ?? files[0];
			const png = readFileSync(
				new URL(
					`../src/renderer/src/assets/plugin-logos/${file}`,
					import.meta.url,
				),
			);
			assert.equal(
				png.subarray(0, 8).toString("hex"),
				"89504e470d0a1a0a",
				file,
			);
			const img = slot.querySelector("img");
			assert.ok(img, `${id}/${theme}: missing image`);
			assert.ok(
				img.getAttribute("src") ===
					`data:image/png;base64,${png.toString("base64")}`,
				`${id}/${theme}: expected ${file}`,
			);
			assert.equal(img.getAttribute("alt"), "", id);
			assert.equal(img.width, 24, id);
			assert.equal(img.height, 24, id);
			const digest = createHash("sha256").update(png).digest("hex");
			assert.ok(!digests.has(digest), `${id}/${theme}: duplicate image`);
			digests.add(digest);
			if (index === 0) lightDigests.set(id, digest);
			else
				assert.equal(digest === lightDigests.get(id), files.length === 1, id);
			if (id === "minerva") assert.equal(digest, minervaWings[index], theme);
		}
		assert.equal(
			document.querySelectorAll('[data-plugin-mark="image"] img').length,
			17,
		);
		for (const name of ["minerva", "figma"]) {
			const tile = configured(name);
			assertNeutral(tile);
			assert.equal(tile.querySelector("a[href]"), null, name);
		}
		assert.ok(
			configured("minerva").querySelector(
				'[data-integration-action="sign_in"]',
			),
		);
		assert.equal(row("minerva").querySelector("button"), null);
		assert.ok(row("minerva").querySelector("a[href]"));
	}
	await enterQuery("minerva");
	assert.deepEqual(ids(), ["minerva"]);
	assert.ok(configured("minerva"));
	await click(byText("Installed"));
	assert.deepEqual(ids(), []);
	assertNeutral(configured("minerva"));
});

test("curated summaries render and search in French and Urdu without changing native notices", async (t) => {
	await mount(t);
	t.after(() => applyCapabilities(null));
	await settle(() => ids().length === catalogue.length);

	for (const language of ["fr", "ur"]) {
		await act(async () =>
			applyCapabilities({ language, features: { i18n: 1 } }),
		);
		const messages = bundledCatalogues[language];
		for (const plugin of catalogue) {
			const summary = row(plugin.id).querySelector("p")?.textContent;
			assert.notEqual(
				summary,
				plugin.description,
				`${language}/${plugin.id}: wire copy`,
			);
			const key =
				plugin.id === "google-workspace"
					? "ui.plugins.google_verification"
					: plugin.id === "microsoft-365"
						? "ui.plugins.microsoft_note"
						: `ui.plugins.descriptions.${plugin.id.replaceAll("-", "_")}`;
			assert.ok(messages[key], `${language}/${key}: missing translation`);
			assert.equal(summary, messages[key], `${language}/${plugin.id}`);
			assert.notEqual(
				summary,
				bundledCatalogues.en[key],
				`${language}/${key}: English fallback`,
			);
		}

		await enterQuery(messages["ui.plugins.descriptions.figma"]);
		assert.deepEqual(ids(), ["figma"]);
		assert.equal(row("figma").querySelector("button"), null);
		await enterQuery("");
	}
});

test("an unknown connector keeps its wire actions and search metadata, not wire prose", async (t) => {
	const future = {
		...catalogue.find(({ id }) => id === "linear"),
		id: "constructor",
		name: "Minerva",
		category: "future-category",
		description: "Searchable wire-only details.",
	};
	const caseVariant = {
		...future,
		id: "Linear",
		name: "Linear",
		category: "developer",
		description: "",
	};
	const { requests } = await mount(t, { rows: [future, caseVariant] });
	const initialTheme = useUiPreferencesStore.getState().themeName;
	t.after(() => useUiPreferencesStore.getState().setTheme(initialTheme));
	t.after(() => applyCapabilities(null));
	await settle(() => ids().length === 2);
	for (const theme of ["localOperatorLight", "localOperatorDark"]) {
		await act(async () => useUiPreferencesStore.getState().setTheme(theme));
		// No brand match by display name, case-insensitive ID or inherited key.
		assertNeutral(row(future.id), "puzzle");
		assertNeutral(row(caseVariant.id), "wrench");
	}

	for (const language of ["fr", "ur"]) {
		await act(async () =>
			applyCapabilities({ language, features: { i18n: 1 } }),
		);
		assert.deepEqual(ids(), [future.id, caseVariant.id]);
		const entry = row(future.id);
		assert.equal(entry.querySelector("h2")?.textContent, future.name);
		assert.equal(entry.querySelector("p")?.textContent, undefined);
		assert.ok(byText(bundledCatalogues[language]["ui.plugins.install"], entry));

		await enterQuery("no matching connector");
		assert.deepEqual(ids(), []);
		await enterQuery("wire-only details");
		assert.deepEqual(ids(), [future.id]);
		await enterQuery("");
	}
	assert.deepEqual(
		requests.filter(({ op }) => op.startsWith("plugins.")).map(({ op }) => op),
		["plugins.list"],
	);
});

test("installation reveals and focuses one neutral MCP tile without losing discovery", async (t) => {
	const disabled = {
		...catalogue.find((x) => x.id === "github"),
		installed: true,
	};
	const rows = catalogue.map((x) => (x.id === disabled.id ? disabled : x));
	const { requests } = await mount(t, { rows });
	await settle(() => ids().length === 17);
	const all = ids();
	await enterQuery("roadmaps");
	assert.deepEqual(ids(), ["linear"]);
	await click(byText("Install", row("linear")));
	const signIn = () =>
		configured("linear")?.querySelector('[data-integration-action="sign_in"]');
	await settle(() => signIn() && document.activeElement === signIn());
	assert.equal(
		search().value,
		"",
		"reveal the neutral result, not shelf aliases",
	);
	assert.deepEqual(ids(), all);
	assertDiscoveryOnly(row("linear"));
	assert.ok(row("linear").querySelector("a[href]"));
	assert.equal(row("linear").querySelector("button"), null);
	assertNeutral(configured("linear"));
	assert.equal(configured("linear").querySelector("a[href]"), null);
	assert.equal(document.querySelectorAll('input[type="search"]').length, 1);
	assert.equal(document.querySelectorAll("[data-plugins-grid]").length, 1);
	assert.equal(
		document.querySelector("[data-plugins-grid]").children.length,
		18,
	);
	assert.deepEqual(
		requests.filter((x) => x.op === "plugins.install"),
		[{ op: "plugins.install", id: "linear" }],
	);
	assert.equal(
		requests.some((x) => x.op === "mcp.catalog.control"),
		false,
	);
	await click(byText("Installed"));
	assert.deepEqual(ids(), ["github"]);
	assert.ok(configured("linear"));
	assert.ok(row("github").textContent.includes("Disabled"));
	assert.equal(row("github").querySelector("button"), null);
	await enterQuery("roadmaps");
	assert.deepEqual(ids(), ["linear"]);
	assert.equal(configured("linear"), null);
	assert.ok(row("linear").querySelector("img"));
	assert.ok(row("linear").querySelector("a[href]"));
	assert.equal(row("linear").querySelector("button"), null);
	await enterQuery("linear");
	assert.equal(row("linear"), null);
	await click(signIn());
	const dialog = document.querySelector('[role="dialog"]');
	assert.ok(dialog);
	assert.equal(dialog.querySelector("img"), null);
	assert.equal(
		requests.some((x) => x.op === "mcp.catalog.control"),
		false,
		"opening a credential dialog is not authorization",
	);
});

test("legacy catalogue retains typed refusals and restores focus to an installed row without Manage", async (t) => {
	await mount(t, {
		rows: catalogue.slice(0, 9),
		refused: "github",
		features: { mcp_catalog: 0, gcloud_chat_setup: 0 },
	});
	await settle(() => ids().length === 9);
	await click(byText("Install", row("github")));
	await settle(() => row("github").querySelector('[role="alert"]'));
	assert.ok(row("github").textContent.includes("already exists"));
	assert.ok(document.activeElement === byText("Install", row("github")));
	await click(byText("Install", row("linear")));
	await settle(() => row("linear").textContent.includes("Installed"));
	assert.equal(row("linear").querySelector("button"), null);
	assert.equal(
		configured("linear"),
		null,
		"no sessionless MCP management row is available",
	);
	assert.ok(document.activeElement === row("linear"));
});

const installedLinear = {
	...catalogue.find(({ id }) => id === "linear"),
	installed: true,
	enabled: true,
	server_name: "linear",
};

const selectedSearch = () => document.activeElement === search();

test("legacy aliases reveal the actual workspace row, clearing filters and focusing repeat requests", async (t) => {
	const global = managedRow("linear");
	const shadow = mcpRow("linear", {
		...global,
		scope: "project",
		project_cwd: PROJECT,
		source: {
			...global.source,
			path: `${PROJECT}/.local-operator/mcp.json`,
			owned_scope: "project",
		},
		endpoint: { ...global.endpoint, url: "https://shadow.test.invalid/mcp" },
		actions: ["test", "remove"],
	});
	const { requests } = await mount(t, {
		rows: [installedLinear],
		servers: [global],
		projectServers: [shadow, mcpRow("local-helper")],
		sessionId: SESSION,
		path: "/settings?section=integrations&mcp=reauth%20linear",
	});
	await settle(
		() =>
			configured("linear")?.contains(document.activeElement) && row("linear"),
	);
	assert.ok(configured("linear") !== row("linear"));
	assert.equal(row("linear").querySelector("[data-integration-menu]"), null);
	assert.equal(configured("linear").querySelector("img"), null);
	assert.match(configured("linear").textContent, /This project/);
	assert.ok(requests.some((r) => r.op === "plugins.list" && r.cwd === PROJECT));
	await keyDown(
		configured("linear").querySelector("[data-integration-menu]"),
		"ArrowDown",
	);
	const testItem = () =>
		[...document.querySelectorAll('[role="menuitem"]')].find(
			(item) => item.textContent === "Test connection",
		);
	await settle(testItem);
	await keyDown(testItem(), "Enter");
	await settle(() =>
		requests.some(
			(r) =>
				r.op === "mcp.catalog.control" &&
				r.cwd === PROJECT &&
				r.control.name === "linear",
		),
	);
	await click(byText("Installed"));
	await enterQuery("local-helper");
	assert.ok(configured("local-helper"));
	assert.ok(!configured("linear"));
	assert.ok(selectedSearch());
	await act(async () => openSettings({ mcp: "reauth linear" }));
	await settle(() => configured("linear")?.contains(document.activeElement));
	assert.equal(search().value, "");

	const globalToggle = () => byText("Global");
	await click(globalToggle());
	await settle(
		() => configured("linear") && row("linear") && !configured("local-helper"),
	);
	assertDiscoveryOnly(row("linear"));
	assertNeutral(configured("linear"));
	assert.equal(configured("linear").querySelector("a[href]"), null);
	assert.ok(
		document.activeElement === globalToggle(),
		"focus returns to the scope toggle",
	);
	assert.equal(globalToggle().getAttribute("aria-pressed"), "true");
	assert.ok(!configured("local-helper"));
	await click(globalToggle());
	await settle(
		() =>
			configured("local-helper") && document.activeElement === globalToggle(),
	);
	assert.equal(globalToggle().getAttribute("aria-pressed"), "false");
});

test("a held shelf reply cannot open a branded key dialog for an indistinguishable replacement", async (t) => {
	const installedGithub = {
		...catalogue.find(({ id }) => id === "github"),
		installed: true,
		enabled: true,
		server_name: "github",
	};
	const projection = managedRow("github", true);
	let hold = false;
	let release;
	const { client, replaceManaged, requests } = await mount(t, {
		rows: [installedGithub],
		servers: [projection],
		settleShelf: async (items) => {
			if (hold) {
				hold = false;
				await new Promise((resolve) => {
					release = resolve;
				});
			}
			return items;
		},
	});
	t.after(() => release?.());
	const shelfRead = { queryKey: pluginsQueryKey };
	const catalogRead = { queryKey: mcpCatalogKeys.all };
	const publicRows = () =>
		client.getQueryData(mcpCatalogKeys.catalog(null, null))?.servers;
	const controllerReads = () =>
		requests.filter(({ op }) => op === "mcp.catalog").length;
	const keyAction = '[data-integration-action="set_key"]';
	const dialog = () => document.querySelector('[role="dialog"]');
	await settle(
		() =>
			configured("github")?.querySelector(keyAction) &&
			client.getQueriesData(shelfRead).some(([, data]) => data) &&
			client.isFetching(shelfRead) === 0,
	);
	const before = publicRows();
	assert.deepEqual(before, [projection]);

	hold = true;
	let staleRead;
	await act(async () => {
		staleRead = client.invalidateQueries(shelfRead);
	});
	await settle(() => Boolean(release));
	// A header binding can change shelf ownership without changing any public
	// MCP row field. Model that backend observation without storing a credential.
	replaceManaged("github", structuredClone(projection));
	await act(async () => client.invalidateQueries(catalogRead));
	assert.deepEqual(
		publicRows(),
		before,
		"the replacement projects identically",
	);
	const beforeRelease = controllerReads();
	await act(async () => {
		release();
		await staleRead;
	});
	await settle(() => client.isFetching(shelfRead) === 0);

	const brandedKeyAction = row("github")?.querySelector(keyAction);
	if (brandedKeyAction) await click(brandedKeyAction);
	assert.equal(
		Boolean(dialog()),
		false,
		"stale provider discovery must not be able to open a credential dialog",
	);
	assertDiscoveryOnly(row("github"));
	assert.ok(row("github").querySelector("a[href]"));
	assert.equal(
		row("github").querySelector("button"),
		null,
		"the held shelf still reports installed",
	);
	const neutral = configured("github");
	assertNeutral(neutral);
	assert.equal(neutral.querySelector("a[href]"), null);
	assert.equal(controllerReads(), beforeRelease, "the shelf does not read MCP");
	await click(byText("Installed"));
	assert.equal(
		row("github"),
		null,
		"Installed suppresses duplicate shelf status",
	);
	assert.equal(configured("github"), neutral);
	await click(byText("All"));

	await act(async () => client.invalidateQueries(shelfRead));
	await settle(() => row("github") && byText("Install", row("github")));
	assert.equal(
		configured("github"),
		neutral,
		"shelf changes do not remount MCP",
	);
	assert.equal(row("github").querySelector(keyAction), null);
	assert.equal(
		row("github").querySelector("a[href]").href,
		"https://example.invalid/docs/github",
	);
	await click(neutral.querySelector(keyAction));
	assert.ok(dialog(), "the neutral MCP key dialog is still available");
	assert.equal(
		dialog().querySelector("img, a[href], [data-plugin-mark]"),
		null,
	);
	assert.deepEqual(
		requests.filter(({ op }) =>
			[
				"mcp.catalog.credentials",
				"mcp.catalog.control",
				"plugins.install",
			].includes(op),
		),
		[],
		"opening the neutral dialog must not send a credential or start an operation",
	);
});

test("an observable endpoint change still dismisses the neutral OAuth dialog", async (t) => {
	const original = managedRow("linear");
	const replacement = {
		...original,
		endpoint: { ...original.endpoint, url: "https://custom.test.invalid/mcp" },
	};
	let hold = false;
	let release;
	const { client, replaceManaged } = await mount(t, {
		rows: [installedLinear],
		servers: [original],
		settleShelf: (items) =>
			hold
				? new Promise((resolve) => {
						release = () => resolve(items);
						hold = false;
					})
				: Promise.resolve(items),
	});
	await settle(
		() =>
			configured("linear") && client.getQueryData([...pluginsQueryKey, null]),
	);
	await keyDown(categoryButton(), "ArrowDown");
	const productivity = () =>
		[...document.querySelectorAll('[role="menuitemradio"]')].find(
			(item) => item.textContent === "Productivity",
		);
	await settle(productivity);
	await keyDown(productivity(), "Enter");
	assert.equal(configured("linear"), null, "MCP does not inherit a category");
	assert.ok(row("linear").querySelector("a[href]"));
	await act(async () =>
		useUiPreferencesStore.getState().setTheme("localOperatorDark"),
	);
	const priorSrc = row("linear").querySelector("img").getAttribute("src");
	await act(async () =>
		useUiPreferencesStore.getState().setTheme("localOperatorLight"),
	);
	assert.notEqual(
		row("linear").querySelector("img").getAttribute("src"),
		priorSrc,
	);
	await keyDown(categoryButton(), "ArrowDown");
	const allCategory = () =>
		[...document.querySelectorAll('[role="menuitemradio"]')].find(
			(item) =>
				item.textContent === bundledCatalogues.en["ui.plugins.category_all"],
		);
	await settle(allCategory);
	await keyDown(allCategory(), "Enter");
	await click(
		configured("linear").querySelector('[data-integration-action="sign_in"]'),
	);
	assert.ok(document.querySelector('[role="dialog"]'));
	hold = true;
	let staleRead;
	await act(async () => {
		staleRead = client.invalidateQueries({ queryKey: pluginsQueryKey });
	});
	await settle(() => Boolean(release));
	replaceManaged("linear", replacement);
	hold = false;
	await act(async () => {
		await client.invalidateQueries({ queryKey: mcpCatalogKeys.all });
	});
	assert.equal(
		client.getQueryData(mcpCatalogKeys.catalog(null, null))?.servers[0]
			?.endpoint.url,
		replacement.endpoint.url,
	);
	await settle(
		() => configured("linear") && !document.querySelector('[role="dialog"]'),
	);
	assert.equal(configured("linear").querySelector("img"), null);
	assert.equal(
		document.querySelector('[role="dialog"]'),
		null,
		"the earlier OAuth prompt must not survive replacement",
	);
	await act(async () => {
		release();
		await staleRead;
	});
	assertDiscoveryOnly(row("linear"));
	assert.equal(
		row("linear").querySelector("button"),
		null,
		"held status has no setup control",
	);
	assertNeutral(configured("linear"));
	await click(byText("Installed"));
	assert.equal(
		row("linear"),
		null,
		"Installed suppresses duplicate shelf status",
	);
	await click(byText("All"));
	await act(async () =>
		client.invalidateQueries({ queryKey: pluginsQueryKey }),
	);
	await settle(() => row("linear") && byText("Install", row("linear")));
	assert.ok(configured("linear").querySelector(".lucide-plug"));
	assert.ok(configured("linear").querySelector("[data-integration-menu]"));
	await click(byText("Installed"));
	assert.deepEqual(ids(), []);
	await enterQuery("unrelated fixture");
	assert.ok(!configured("linear"));
	await enterQuery("linear");
	assert.ok(configured("linear"));
});

test("a capability-less shelf retains session-route MCP management", async (t) => {
	const { requests } = await mount(t, {
		features: { plugins: 0, mcp_catalog: 0, mcp: 1 },
		sessionId: SESSION,
		path: "/plugins?mcp=fixture-older",
		legacySession: {
			servers: [
				{
					name: "fixture-older",
					source: null,
					owned_scope: null,
					status: "disconnected",
					transport: "stdio",
				},
			],
			operations: [],
		},
	});
	await settle(() =>
		configured("fixture-older")?.contains(document.activeElement),
	);
	await click(byText("Installed"));
	assert.ok(
		configured("fixture-older").querySelector("[data-integration-menu]"),
	);
	assert.equal(
		requests.some((r) => r.op === "mcp.list" && r.sessionId === SESSION),
		true,
	);
	assert.equal(
		requests.some((r) => r.op.startsWith("plugins.")),
		false,
	);
});

test("empty, refused, and retried catalogue reads are distinct", async (t) => {
	// One automatic read retry precedes the page's explicit Retry control.
	const { requests } = await mount(t, { rows: [], listFailures: 2 });
	await settle(() => byText("Retry"));
	assert.ok(search().disabled);
	assert.equal(categoryButton().matches(":disabled"), true);
	await click(byText("Retry"));
	await settle(
		() =>
			document.querySelector("output")?.textContent === "No plugins available.",
	);
	assert.ok(search().disabled);
	assert.equal(
		requests.filter((request) => request.op === "plugins.list").length,
		3,
	);
});

for (const [id, label, text, features] of [
	[
		"google-workspace",
		"Set up gcloud in chat",
		"Set up Google Cloud CLI for me",
		{ native_plugins: 0 },
	],
	[
		"microsoft-365",
		"Set up in chat",
		"Set up Outlook for me",
		{ gcloud_chat_setup: 0 },
	],
]) {
	test(`${id} stages a fresh untargeted draft without any send or install`, async (t) => {
		const previous = useCanonicalSessionsStore.getState().activeDraftKey;
		const { requests } = await mount(t, { features });
		await settle(() => row(id) && byText(label, row(id)));
		if (id === "google-workspace") {
			assert.ok(
				row(id).textContent.includes("Public Gmail sign-in is unavailable"),
			);
			assert.ok(row(id).textContent.includes("does not connect Gmail"));
		}
		await click(byText(label, row(id)));
		assert.ok(document.querySelector("[data-chat-arrival]"));
		const { activeDraftKey, drafts } = useCanonicalSessionsStore.getState();
		assert.ok(activeDraftKey.startsWith("draft:"));
		assert.notEqual(activeDraftKey, previous);
		assert.equal(drafts[activeDraftKey].target, undefined);
		const input =
			useConversationInputStore.getState().inputByConversation[activeDraftKey];
		assert.equal(input.currentInput, text);
		assert.deepEqual(input.submittedMessages, []);
		assert.deepEqual(requests.map((request) => request.op).sort(), [
			"capabilities",
			"mcp.catalog",
			"plugins.list",
		]);
	});
}

for (const [name, opts, outlook] of [
	["pre-gcloud engine", { features: { gcloud_chat_setup: 0 } }, true],
	["old session catalogue", { features: { session_catalogue: 1 } }, false],
	["remote attachment", { url: "https://elsewhere.test.invalid" }, false],
	["unpaired local snapshot", { paired: false }, false],
]) {
	test(`${name} cannot stage the Google Cloud CLI draft`, async (t) => {
		await mount(t, opts);
		await settle(() => row("google-workspace"));
		assert.equal(
			byText("Set up gcloud in chat", row("google-workspace")),
			undefined,
		);
		assert.ok(
			row("google-workspace").textContent.includes(
				"Public Gmail sign-in is unavailable",
			),
		);
		assert.equal(
			Boolean(byText("Set up in chat", row("microsoft-365"))),
			outlook,
		);
	});
}
