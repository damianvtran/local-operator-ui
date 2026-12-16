import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { Fragment as ReactFragment, act, createElement as h } from "react";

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
			export { flushComposerDraftPersist, useConversationInputStore } from './src/renderer/src/shared/store/conversation-input-store';
			export { openSettings, useSettingsDialogStore } from './src/renderer/src/features/settings/settings-dialog-store';
			export { AIDA_SESSION, OUTAGE_SESSION, PROJECT, SESSION, catalogue, expandedCatalogue, makeBridge, managedRow, mcpRow, newCuratedCatalogue, useFixtureChatValidation } from './scripts/plugins-fixture/bridge';
			export { RunDetailMcp } from './src/renderer/src/features/chat/components/run-details/run-detail-mcp';
			export { useMcpRemedy } from './src/renderer/src/features/chat/components/run-details/use-mcp-remedy';
			export { useRunPanelMcpServers } from './src/renderer/src/features/chat/components/run-details/use-mcp-servers';
			export { mcpKeys } from './src/renderer/src/shared/api/local-operator/mcp-list';
			export { desktopKeys } from './src/renderer/src/shared/api/local-operator/desktop-hooks';
			export { reportMcpConnections } from './src/renderer/src/shared/utils/mcp-connection-warning';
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
const { HashRouter, Link, useParams, useRoutes } = require("react-router-dom");
// Keep the trusted test bundle in memory, not as a temporary worktree file.
new Function("require", "module", "exports", outputFiles[0].text)(
	require,
	module,
	module.exports,
);
const {
	AIDA_SESSION,
	applyCapabilities,
	bundledCatalogues,
	expandedCatalogue,
	McpManagementSection,
	OUTAGE_SESSION,
	PROJECT,
	RunDetailMcp,
	SESSION,
	catalogue,
	desktopKeys,
	makeBridge,
	managedRow,
	mcpKeys,
	mcpRow,
	newCuratedCatalogue,
	mcpCatalogKeys,
	openSettings,
	pluginCategories,
	pluginDirectory,
	filterPluginDirectory,
	flushComposerDraftPersist,
	pluginDocsUrl,
	pluginsQueryKey,
	reportMcpConnections,
	useMcpRemedy,
	useRunPanelMcpServers,
	useSettingsDialogStore,
	useSettingsUrlBridge,
	useUiPreferencesStore,
	useCanonicalSessionsStore,
	useConversationInputStore,
	useFixtureChatValidation,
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
// The probe shows the same session-keyed editor input the chat consumes. It
// deliberately cannot send, and a mismatched route/store cannot show a draft.
function ChatArrival({ validateChat }) {
	const { sessionId } = useParams();
	useFixtureChatValidation(sessionId, validateChat);
	const inputId = useCanonicalSessionsStore((state) =>
		sessionId
			? state.activeSessionId === sessionId && !state.activeDraftKey
				? sessionId
				: null
			: state.activeDraftKey,
	);
	const text = useConversationInputStore((state) =>
		inputId ? state.inputByConversation[inputId]?.currentInput : undefined,
	);
	return h(
		"div",
		{ "data-chat-arrival": inputId ?? "" },
		inputId &&
			h("textarea", {
				value: text ?? "",
				onChange: (event) =>
					useConversationInputStore
						.getState()
						.setCurrentInput(inputId, event.target.value),
			}),
	);
}

function PluginsSettingsRoute({ sessionId, validateChat, includeRouteLink }) {
	const background = useSettingsUrlBridge();
	const draft = useRoutes(
		[
			{ path: "/chat/:sessionId?", element: h(ChatArrival, { validateChat }) },
			{ path: "/library", element: null },
		],
		background,
	);
	const active = useCanonicalSessionsStore((state) => state.activeSessionId);
	const { open, panel, request } = useSettingsDialogStore();
	return h(
		ReactFragment,
		null,
		h("div", { hidden: open }, draft),
		includeRouteLink &&
			h(Link, { to: "/library", "data-route-supersede": "" }, "Library"),
		open &&
			panel === "integrations" &&
			h(McpManagementSection, {
				sessionId: sessionId ?? active ?? undefined,
				home: request?.mcpHome,
				highlightServer: request?.mcp,
				requestNonce: request?.nonce,
			}),
	);
}

async function mount(t, opts) {
	const fixture = makeBridge(opts);
	window.api = fixture.bridge;
	window.history.replaceState({ idx: 0 }, "", `#${opts?.path ?? "/plugins"}`);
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
		useCanonicalSessionsStore.getState().setActiveSession(null);
		useCanonicalSessionsStore.setState({ forgotten: {}, placementFacts: {} });
		useConversationInputStore.setState({ inputByConversation: {} });
		flushComposerDraftPersist();
	});
	await act(async () =>
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(
					HashRouter,
					null,
					opts?.withRun && h(LiveInventory),
					h(PluginsSettingsRoute, {
						sessionId: opts?.sessionId,
						validateChat: opts?.validateChat,
						includeRouteLink: opts?.includeRouteLink,
					}),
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

const endpoint = (url) => ({ command: null, url, endpoint_redacted: false });
const remote = (name, url, patch = {}) =>
	mcpRow(name, { endpoint: endpoint(url), ...patch });

const grid = () => document.querySelector("[data-plugins-grid]");
const card = (el) => el.closest("[data-plugins-grid] > li");
const assertAccount = (tile, provider, sharedName = false) => {
	const name = tile.dataset.integration;
	assert.equal(tile.parentElement, row(provider).parentElement);
	assert.equal(tile.closest("[data-plugin-id]"), null);
	assert.equal(
		tile.querySelector("img, a[href], [data-plugin-mark], .lucide-plug"),
		null,
	);
	const heading = tile.querySelector("h3");
	assert.equal(heading.textContent, name);
	assert.equal(heading.classList.contains("sr-only"), sharedName);
	const menu = tile.querySelector("button[data-integration-menu]");
	assert.ok(menu.getAttribute("aria-label").includes(name));
	assert.ok(!tile.textContent.includes("Remote URL"));
};

test("configured providers occupy their shelf position, including in Installed and combined search", () => {
	const servers = [
		remote("minerva-qa", "https://mcp.qa.gominerva.com/mcp"),
		remote("delivery-team", "https://mcp.linear.app/mcp"),
		remote("slack", "https://mcp.slack.com/mcp"),
		remote("notion", "https://mcp.notion.com/mcp"),
	];
	const entries = pluginDirectory(catalogue, servers);
	assert.equal(entries.length, catalogue.length);
	const installed = (query = "", category = "all") =>
		filterPluginDirectory(entries, { query, category, installedOnly: true });
	assert.deepEqual(
		installed().map(({ plugin }) => plugin.id),
		["slack", "linear", "minerva", "notion"],
	);
	assert.deepEqual(installed("delivery roadmaps", "productivity")[0].servers, [
		servers[1],
	]);
	assert.deepEqual(installed("qa compliance")[0].servers, [servers[0]]);
	assert.equal(installed("qa", "communication").length, 0);
	assert.equal(
		installed()[0].plugin.installed,
		false,
		"not a shelf installation",
	);
});

test("Slack is one card with live status and neutral, individually targeted server controls", async (t) => {
	const servers = [
		remote("slack", "https://mcp.slack.com/mcp", {
			status: "connected",
			status_basis: "live",
			tool_count: 8,
			tool_count_basis: "live",
		}),
		{
			...managedRow("team-two"),
			endpoint: endpoint("https://mcp.slack.com/mcp"),
		},
	];
	const { client, replaceManaged, requests } = await mount(t, {
		servers,
		features: guidedFeatures,
		signInOutcome: () => ({ browser_opened: false }),
	});
	await settle(
		() =>
			row("slack") &&
			configured("team-two") &&
			row("hubspot")?.querySelector("button"),
	);
	assert.equal(grid().children.length, catalogue.length);
	assertDiscoveryOnly(row("slack"));
	assert.equal(row("slack").querySelector("button"), null);
	assert.ok(!row("slack").textContent.includes("Documentation only"));
	for (const { name } of servers) {
		assertAccount(configured(name), "slack", name === "slack");
		assert.equal(card(configured(name)), card(row("slack")));
	}
	assert.equal(
		card(row("slack")).querySelectorAll("[data-plugin-mark]").length,
		1,
	);
	assert.ok(configured("slack").textContent.includes("Connected"));
	assert.ok(configured("slack").textContent.includes("8 tools"));
	await click(byText("Installed"));
	assert.deepEqual(ids(), ["slack"]);
	assert.equal(grid().children.length, 1);
	await enterQuery("team-two");
	assert.deepEqual(ids(), ["slack"]);
	await click(
		configured("team-two").querySelector('[data-integration-action="sign_in"]'),
	);
	await settle(() => document.querySelector('[role="dialog"]'));
	const dialog = document.querySelector('[role="dialog"]');
	assert.ok(dialog.textContent.includes("team-two"));
	assert.equal(dialog.querySelector("img, a[href], [data-plugin-mark]"), null);
	// A same-name replacement must leave the card and dismiss the fallback dialog.
	replaceManaged("team-two", managedRow("team-two"));
	await act(async () =>
		client.invalidateQueries({ queryKey: mcpCatalogKeys.all }),
	);
	await settle(() => !document.querySelector('[role="dialog"]'));
	assertNeutral(configured("team-two"));
	await enterQuery("");
	assert.notEqual(card(configured("team-two")), card(row("slack")));
	assert.equal(card(configured("slack")), card(row("slack")));
	const heading = configured("slack").querySelector("h3");
	assert.equal(heading.textContent, "slack");
	assert.ok(heading.classList.contains("sr-only"));
	assert.ok(configured("slack").textContent.includes("8 tools"));
	assert.deepEqual(
		requests
			.filter(({ op }) =>
				[
					"mcp.catalog.control",
					"plugins.install",
					"mcp.catalog.credentials",
				].includes(op),
			)
			.map(({ op, control }) => ({
				op,
				action: control?.action,
				name: control?.name,
			})),
		[{ op: "mcp.catalog.control", action: "login", name: "team-two" }],
	);
});

const menuTrigger = (name) =>
	configured(name)?.querySelector("button[data-integration-menu]");
const openRemoveMenu = async (name) => {
	const trigger = menuTrigger(name);
	trigger.focus();
	await keyDown(trigger, "ArrowDown");
	const remove = () =>
		document.querySelector('[role="menuitem"][data-integration-menu="remove"]');
	await settle(remove);
	return remove();
};

test("case-distinct connections use the brand's exact spelling first and keep separate removal targets", async (t) => {
	const slack = (name, tool_count) =>
		remote(name, "https://mcp.slack.com/mcp", {
			status: "connected",
			status_basis: "live",
			tool_count_basis: "live",
			tool_count,
		});
	const { requests } = await mount(t, {
		servers: [
			slack("team", 1),
			slack("slack", 3),
			slack("Slack", 9),
			slack("next", 7),
		],
	});
	await settle(() => row("slack") && configured("Slack"));
	const provider = card(row("slack"));
	assert.deepEqual(
		Array.from(
			provider.querySelectorAll("h2, h3:not(.sr-only)"),
			(el) => el.textContent,
		),
		["Slack", "team", "slack", "next"],
	);
	assertAccount(configured("Slack"), "slack", true);
	assertAccount(configured("slack"), "slack");
	assert.ok(configured("Slack").textContent.includes("9 tools"));
	assert.ok(configured("slack").textContent.includes("3 tools"));
	await keyDown(await openRemoveMenu("slack"), "Enter");
	await click(byText("Remove", configured("slack")));
	await settle(
		() =>
			!configured("slack") &&
			configured("next").contains(document.activeElement),
	);
	assert.deepEqual(
		requests
			.filter(({ op }) => op === "mcp.catalog.control")
			.map(({ control }) => control),
		[{ action: "remove", name: "slack", scope: "global", confirmed: true }],
	);
	assertAccount(configured("Slack"), "slack", true);
});

test("the default connection leads aliases and each confirmation retains its own consequences and target", async (t) => {
	const url = "https://mcp.slack.com/mcp";
	const connected = {
		status: "connected",
		status_basis: "live",
		tool_count_basis: "live",
	};
	const { requests } = await mount(t, {
		path: "/plugins?mcp=SLACK",
		servers: [
			remote("team-chat", url, { ...connected, tool_count: 7 }),
			remote("SLACK", url, {
				...connected,
				tool_count: 18,
				auth: { kind: "oauth", signed_in: true, secret_refs: [] },
				actions: ["test", "sign_out", "remove"],
			}),
			remote("next-chat", url, { ...connected, tool_count: 2 }),
		],
	});
	await settle(
		() => row("slack") && configured("team-chat") && configured("SLACK"),
	);
	const main = configured("SLACK");
	const alias = configured("team-chat");
	assert.equal(row("slack").nextElementSibling, main);
	assert.equal(main.nextElementSibling, alias);
	assertAccount(main, "slack", true);
	assertAccount(alias, "slack");
	assert.ok(main.textContent.includes("18 tools"));
	assert.ok(alias.textContent.includes("7 tools"));
	const controls = () =>
		requests.filter(({ op }) => op === "mcp.catalog.control");
	const confirm = async (target, kind) => {
		const trigger = target.querySelector("button[data-integration-menu]");
		assert.equal(trigger.getAttribute("aria-description"), "Remote URL");
		await keyDown(trigger, "ArrowDown");
		const item = () =>
			document.querySelector(
				`[role="menuitem"][data-integration-menu="${kind}"]`,
			);
		await settle(item);
		assert.ok(
			item().closest('[role="menu"]').textContent.includes("Remote URL"),
		);
		await keyDown(item(), "Enter");
		const submit = () =>
			target.querySelector(`[data-integration-confirm="${kind}"]`);
		await settle(submit);
		assert.equal(controls().length, 0);
		const [question, consequence] = submit()
			.getAttribute("aria-describedby")
			.split(" ")
			.map((id) => document.getElementById(id));
		assert.equal(submit().closest("[data-settings-escape-owner]"), target);
		assert.equal(trigger, menuTrigger(target.dataset.integration));
		assert.ok(target.contains(question) && target.contains(consequence));
		assert.ok(question.textContent.includes(target.dataset.integration));
		assert.ok(!target.contains(question.closest(".bg-surface")));
		if (target === main) {
			// The question extends past the narrower highlighted header account.
			assert.ok(main.contains(trigger.closest(".bg-row-selected")));
			assert.ok(!main.contains(question.closest(".bg-row-selected")));
		}
		return { trigger, submit: submit(), consequence: consequence.textContent };
	};
	const signOut = await confirm(main, "sign_out");
	assert.ok(signOut.consequence.includes("saved sign-in"));
	assertAccount(main, "slack", true);
	await click(byText("Keep", main));
	await settle(
		() =>
			!signOut.submit.isConnected && document.activeElement === signOut.trigger,
	);
	const headerRemoval = await confirm(main, "remove");
	await settle(() => document.activeElement === headerRemoval.trigger);
	headerRemoval.submit.focus();
	await keyDown(document.activeElement, "Escape");
	await settle(
		() =>
			!headerRemoval.submit.isConnected &&
			document.activeElement === headerRemoval.trigger,
	);
	const remove = await confirm(alias, "remove");
	assert.ok(remove.consequence.includes("every chat lose access to team-chat"));
	await keyDown(remove.trigger, "Escape");
	await settle(
		() =>
			!remove.submit.isConnected && document.activeElement === remove.trigger,
	);
	await click((await confirm(alias, "remove")).submit);
	await settle(() => !configured("team-chat"));
	// Focus follows the visual order, not the original server order.
	await settle(() => configured("next-chat").contains(document.activeElement));
	assert.deepEqual(
		controls().map(({ control }) => control),
		[{ action: "remove", name: "team-chat", scope: "global", confirmed: true }],
	);
	assertAccount(configured("SLACK"), "slack", true);
});

test("default MCP names stay compact through errors and pending states without hiding details", async (t) => {
	const id = "google-developer-knowledge";
	await mount(t, {
		servers: [
			remote(id, "https://developerknowledge.googleapis.com/mcp", {
				status: "error",
				status_reason: "fixture unavailable",
				tool_count: 3,
				tool_count_basis: "last_seen",
			}),
			remote("notion", "https://mcp.notion.com/mcp", { status: "connecting" }),
		],
	});
	await settle(() => row(id) && configured(id) && configured("notion"));
	assertAccount(configured(id), id, true);
	assert.ok(configured(id).textContent.includes("fixture unavailable"));
	assert.ok(configured(id).textContent.includes("3 tools when last checked"));
	assertAccount(configured("notion"), "notion", true);
	assert.ok(configured("notion").textContent.includes("Connecting"));
});

const local = (name) =>
	mcpRow(name, {
		transport: "local_command",
		endpoint: { command: "uvx", url: null, endpoint_redacted: false },
	});

test("only explicit provider names and official endpoints group; ambiguous or unavailable targets stay neutral", () => {
	const provider = (server) =>
		pluginDirectory(catalogue, [server]).find((item) => item.servers?.length)
			?.plugin.id;
	for (const [host, id] of [
		["mcp.slack.com/sse", "slack"],
		["MCP.LINEAR.APP:443/sse", "linear"],
		["mcp.notion.com", "notion"],
		["mcp.posthog.com/sse", "posthog"],
		["mcp.hubspot.com", "hubspot"],
		["mcp.qa.gominerva.com/v2", "minerva"],
		["mcp.gominerva.com/mcp", "minerva"],
		["api.githubcopilot.com/mcp/", "github"],
		["gitlab.com/api/v4/mcp", "gitlab"],
		["mcp.atlassian.com/v2/mcp", "atlassian"],
		["mcp.sentry.dev/mcp", "sentry"],
		["mcp.stripe.com", "stripe"],
		["mcp.supabase.com/mcp", "supabase"],
		["mcp.vercel.com", "vercel"],
		["mcp.figma.com/mcp", "figma"],
		["developerknowledge.googleapis.com/mcp", "google-developer-knowledge"],
		["drivemcp.googleapis.com/mcp", "google-workspace"],
		["graph.microsoft.com/mcp", "microsoft-365"],
	])
		assert.equal(provider(remote("renamed", `https://${host}`)), id, host);
	assert.equal(provider(local("Minerva_QA")), "minerva");
	assert.equal(provider(local("SLACK-mcp")), "slack");
	for (const server of [
		local("slack-backup"),
		local("notionish"),
		local("git"),
		local("minerva-private"),
		local("gmail"),
		remote("notion", "https://mcp.linear.app/mcp"),
		remote("gitlab", "https://gitlab.com/user/project"),
		remote("slack", "https://mcp.slack.com.invalid/"),
		remote("slack", "https://example.invalid/mcp.slack.com"),
		remote("slack", "https://user@mcp.slack.com"),
		remote("slack", "https://mcp.slack.com:8888"),
		remote("slack", "http://mcp.slack.com"),
		remote("slack", "invalid"),
		remote("slack", null),
		mcpRow("slack", {
			endpoint: { command: null, url: null, endpoint_redacted: true },
		}),
	])
		assert.equal(
			provider(server),
			undefined,
			server.endpoint.url ?? server.name,
		);
	const server = remote("slack", "https://mcp.slack.com");
	assert.deepEqual(pluginDirectory([], [server]), [
		{ kind: "configured", server },
	]);
	assert.equal(
		pluginDirectory(catalogue, [server], false).at(-1).server,
		server,
	);
});

test("local Workspace and Microsoft MCP never imply native sign-in or swallow native setup", async (t) => {
	const servers = [
		{ ...local("google-workspace"), status: "connected", status_basis: "live" },
		local("MS_365_MCP_SERVER"),
	];
	await mount(t, { servers });
	await settle(
		() => configured("google-workspace") && byText("Set up in chat"),
	);
	await click(byText("Installed"));
	assert.deepEqual(ids(), ["google-workspace", "microsoft-365"]);
	assert.equal(grid().children.length, 2);
	for (const [i, id] of ids().entries()) {
		const instance = configured(servers[i].name);
		assert.equal(card(row(id)), card(instance));
		assertAccount(instance, id, id === "google-workspace");
		assert.ok(!row(id).textContent.includes("Installed"));
		assert.ok(!row(id).textContent.includes("Connected"));
		assert.ok(instance.textContent.includes("Local command"));
	}
	const workspace = configured("google-workspace");
	assert.ok(workspace.textContent.includes("Connected"));
	assert.equal(workspace.textContent.split("Local command").length, 2);
	assert.equal(
		workspace.querySelector("h3").nextElementSibling.textContent,
		"Local command",
	);
	const remove = await openRemoveMenu("google-workspace");
	assert.ok(
		remove.closest('[role="menu"]').textContent.includes("google-workspace"),
	);
	await keyDown(remove, "Enter");
	assert.ok(workspace.textContent.includes("Remove google-workspace?"));
	await click(byText("Keep", workspace));
	assert.ok(
		row("google-workspace").textContent.includes(
			"Public Gmail sign-in is unavailable",
		),
	);
	assert.ok(byText("Set up gcloud in chat", row("google-workspace")));
	assert.ok(byText("Set up in chat", row("microsoft-365")));
	await enterQuery("outlook");
	assert.deepEqual(ids(), ["microsoft-365"]);
});

async function mountBeforeDiscovery(t, server) {
	let release;
	const fixture = await mount(t, {
		servers: [server],
		settleShelf: (items) =>
			new Promise((resolve) => {
				release = () => resolve(items);
			}),
	});
	t.after(() => release?.());
	await settle(() => release && menuTrigger(server.name));
	assertNeutral(configured(server.name));
	return {
		...fixture,
		discover: async () => {
			await act(async () => release());
			await settle(() => row("linear"));
		},
	};
}

const lateSlack = remote("slack-team", "https://mcp.slack.com/mcp", {
	status: "connected",
	status_basis: "live",
	tool_count_basis: "live",
	tool_count: 4,
});

for (const choice of ["menu", "Keep", "Remove"]) {
	test(`late discovery preserves ${choice} focus and Escape returns to the grouped trigger`, async (t) => {
		const { name } = lateSlack;
		const { discover, requests } = await mountBeforeDiscovery(t, lateSlack);
		const item = await openRemoveMenu(name);
		if (choice !== "menu") {
			await keyDown(item, "Enter");
			await settle(() => document.activeElement === menuTrigger(name));
		}
		const control = choice === "menu" ? item : byText(choice, configured(name));
		await act(async () => control.focus());
		await discover();
		assert.ok(
			document.activeElement === control,
			"discovery must not reset the active interaction",
		);
		await keyDown(document.activeElement, "Escape");
		await settle(
			() =>
				!document.querySelector('[role="menu"], [data-integration-confirm]') &&
				document.activeElement === menuTrigger(name) &&
				row("slack") &&
				card(configured(name)) === card(row("slack")),
		);
		assert.equal(
			requests.some(({ op }) => op === "mcp.catalog.control"),
			false,
		);
	});
}

test("cancelling Add key after late discovery restores the grouped primary", async (t) => {
	const name = "github-team";
	const { discover, requests } = await mountBeforeDiscovery(t, {
		...managedRow(name, true),
		endpoint: endpoint("https://api.githubcopilot.com/mcp/"),
	});
	const primary = () =>
		configured(name)?.querySelector('[data-integration-action="set_key"]');
	await click(primary());
	const dialog = document.querySelector('[role="dialog"]');
	await discover();
	await click(byText("Cancel", dialog));
	await settle(
		() =>
			!dialog.isConnected &&
			document.activeElement === primary() &&
			row("github") &&
			card(configured(name)) === card(row("github")),
	);
	assert.equal(
		requests.some(({ op }) => op === "mcp.catalog.credentials"),
		false,
	);
});

test("late discovery never freezes live status or carries an open confirmation to a replacement", async (t) => {
	const { name } = lateSlack;
	const { discover, replaceManaged, client, requests } =
		await mountBeforeDiscovery(t, lateSlack);
	await keyDown(await openRemoveMenu(name), "Enter");
	const submit = byText("Remove", configured(name));
	await discover();
	const refresh = async (changes) => {
		replaceManaged(name, { ...lateSlack, ...changes });
		await act(async () =>
			client.invalidateQueries({ queryKey: mcpCatalogKeys.all }),
		);
	};
	await refresh({ tool_count: 18 });
	await settle(() => configured(name).textContent.includes("18 tools"));
	assert.ok(submit.isConnected);
	await refresh({ endpoint: endpoint("https://mcp.slack.com/other") });
	await settle(
		() => !submit.isConnected && card(configured(name)) === card(row("slack")),
	);
	await refresh({ tool_count: 9 });
	await settle(() => configured(name).textContent.includes("9 tools"));
	assert.equal(
		configured(name).querySelector("[data-integration-confirm]"),
		null,
	);
	assert.equal(
		requests.some(({ op }) => op === "mcp.catalog.control"),
		false,
	);
});

test("late discovery preserves deep-link focus on the actual Minerva QA server; repeat links clear filters", async (t) => {
	let release;
	const name = "minerva-qa";
	const server = remote(name, "https://mcp.qa.gominerva.com/mcp", {
		status: "needs_sign_in",
		actions: ["sign_in", "test"],
	});
	await mount(t, {
		servers: [server],
		path: `/plugins?mcp=reauth%20${name}`,
		settleShelf: (items) =>
			new Promise((resolve) => {
				release = () => resolve(items);
			}),
	});
	t.after(() => release?.());
	const signIn = () =>
		configured(name)?.querySelector('[data-integration-action="sign_in"]');
	await settle(
		() => release && signIn() && document.activeElement === signIn(),
	);
	assertNeutral(configured(name));
	await act(async () => release());
	await settle(() => row("minerva"));
	assert.equal(card(configured(name)), card(row("minerva")));
	assertAccount(configured(name), "minerva");
	assert.equal(row("minerva").querySelector("button"), null);
	assert.ok(configured(name).textContent.includes("Needs sign-in"));
	assert.ok(
		document.activeElement === signIn(),
		"regrouping must not drop focus",
	);
	await enterQuery("unrelated");
	assert.ok(!configured(name));
	await act(async () => openSettings({ mcp: `reauth ${name}` }));
	await settle(() => signIn() && document.activeElement === signIn());
	assert.equal(search().value, "");
});

test("imported aliases retain source, category, and their own controls under the provider", async (t) => {
	const name = "support-board";
	const { requests } = await mount(t, {
		servers: [
			remote(name, "https://mcp.linear.app/sse", {
				source: {
					kind: "codex",
					path: "/fixture/.codex/config.toml",
					editable: false,
					owned_scope: null,
				},
				actions: ["test"],
			}),
		],
	});
	await settle(() => row("linear") && configured(name));
	await click(byText("Installed"));
	await keyDown(categoryButton(), "ArrowDown");
	const productivity = () =>
		[...document.querySelectorAll('[role="menuitemradio"]')].find(
			(item) => item.textContent === "Productivity",
		);
	await settle(productivity);
	await keyDown(productivity(), "Enter");
	await enterQuery("roadmaps support");
	assert.equal(grid().children.length, 1);
	const target = configured(name);
	assert.equal(card(row("linear")), card(target));
	assertDiscoveryOnly(row("linear"));
	assert.equal(row("linear").querySelector("button"), null);
	assertAccount(target, "linear");
	assert.ok(target.textContent.includes("Imported from Codex CLI"));
	await click(target.querySelector('[data-integration-action="test"]'));
	const controls = () =>
		requests.filter(({ op }) => op === "mcp.catalog.control");
	await settle(() => controls().length);
	assert.deepEqual(
		controls().map(({ control }) => control),
		[{ action: "test", name }],
	);
});

test("an official install focuses its grouped neutral sign-in control inside a filtered card", async (t) => {
	const { requests } = await mount(t, {
		installServer: (id) => ({
			...managedRow(id),
			endpoint: endpoint("https://mcp.linear.app/mcp"),
		}),
	});
	await settle(() => row("linear"));
	await enterQuery("roadmaps");
	await click(byText("Install", row("linear")));
	const signIn = () =>
		configured("linear")?.querySelector('[data-integration-action="sign_in"]');
	await settle(() => signIn() && document.activeElement === signIn());
	assert.equal(search().value, "roadmaps");
	assert.equal(grid().children.length, 1);
	assertDiscoveryOnly(row("linear"));
	assertAccount(configured("linear"), "linear", true);
	assert.equal(signIn().getAttribute("aria-label"), "Sign in linear");
	assert.equal(row("linear").querySelector("button"), null);
	assert.equal(requests.filter(({ op }) => op === "plugins.install").length, 1);
	assert.ok(!requests.some(({ op }) => op === "mcp.catalog.control"));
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
	await settle(() =>
		requests.some(
			({ op, control }) =>
				op === "mcp.catalog.control" &&
				control.action === "login" &&
				control.name === "linear",
		),
	);
	assert.equal(
		document.querySelector('[role="dialog"]'),
		null,
		"direct sign-in opens the browser without an intermediate confirmation dialog",
	);
	assert.ok(configured("linear").textContent.includes("Signing in"));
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
	const global = {
		...managedRow("linear"),
		endpoint: endpoint("https://mcp.linear.app/mcp"),
	};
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
	assert.notEqual(
		card(configured("linear")),
		card(row("linear")),
		"a project shadow cannot inherit the global provider",
	);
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
	// The toolbar never exposes a "Global" chip, and global rows stay quiet.
	assert.equal(byText("Global"), undefined);
	assert.ok(!configured("local-helper").textContent.includes("Global"));
	assert.match(configured("linear").textContent, /This project/);

	// Deep links with `mcpHome: true` still load the global catalogue lens.
	await act(async () => openSettings({ mcpHome: true }));
	await settle(
		() => configured("linear") && row("linear") && !configured("local-helper"),
	);
	assertDiscoveryOnly(row("linear"));
	assertAccount(configured("linear"), "linear", true);
	assert.equal(configured("linear").querySelector("a[href]"), null);
	assert.equal(card(configured("linear")), card(row("linear")));
	assert.ok(!configured("linear").textContent.includes("Global"));
	assert.ok(!configured("local-helper"));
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
		signInOutcome: () => ({ browser_opened: false }),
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
	await settle(() => document.querySelector('[role="dialog"]'));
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

// Observe actual Sonner publications, not just the visible count: a shared
// toast id would otherwise hide a warning republished on every poll.
function warningCalls(t) {
	const { toast } = require("sonner");
	const warning = t.mock.method(toast, "warning");
	t.after(() => toast.dismiss());
	return () =>
		warning.mock.calls.map(({ arguments: [title, options] }) => ({
			title,
			description: options.description.props.children,
		}));
}

const checkStatus = "Check the provider’s status and try again later.";
const badGateway = { kind: "provider", http_status: 502 };
const liveServer = (name, patch = {}) => ({
	name,
	source: null,
	owned_scope: "global",
	transport: "http",
	status: "disconnected",
	...patch,
});
const snapshot = (...servers) => ({ servers, operations: [] });
const actionFor = (name, action) =>
	configured(name)?.querySelector(`[data-integration-action="${action}"]`);

test("Plugins Reconnect uses its own failed overlay envelope, keeps focus and allows fresh attempts", async (t) => {
	const calls = warningCalls(t);
	const name = "new-provider";
	const { requests } = await mount(t, {
		sessionId: OUTAGE_SESSION,
		servers: [
			mcpRow(name, {
				status: "error",
				status_basis: "live",
				actions: ["connect", "test"],
			}),
		],
		connectOutcome: () =>
			snapshot(
				liveServer("unrelated", { connection_failure: { kind: "network" } }),
				liveServer(name, {
					status: "auth-required",
					connection_failure: badGateway,
					startup_failure:
						"refresh unconfirmed https://untrusted.invalid/private",
				}),
			),
	});
	const connect = () => actionFor(name, "connect");
	await settle(connect);
	assert.equal(calls().length, 0);
	await click(connect());
	await settle(() => document.activeElement === connect());
	assert.equal(calls().length, 1);
	assert.equal(calls()[0].title, "Couldn’t connect to new-provider.");
	assert.ok(calls()[0].description.startsWith("HTTP 502:"));
	assert.ok(calls()[0].description.endsWith(checkStatus));
	assert.ok(!JSON.stringify(calls()).includes("untrusted"));
	await click(connect());
	await settle(() => calls().length === 2);
	assert.deepEqual(
		requests.filter((r) => r.op === "mcp.control").map((r) => r.control),
		[
			{ action: "connect", name },
			{ action: "connect", name },
		],
	);
});

test("Plugins only falls back to an exact legacy reason on a fresh live remote overlay", async (t) => {
	const calls = warningCalls(t);
	const name = "legacy-provider";
	const server = mcpRow(name, {
		status: "error",
		status_basis: "live",
		actions: ["connect"],
		status_reason: "the server returned no token",
	});
	const { replaceManaged } = await mount(t, {
		sessionId: OUTAGE_SESSION,
		servers: [server],
		connectOutcome: () => snapshot(liveServer(name)),
	});
	const connect = () => actionFor(name, "connect");
	await settle(connect);
	assert.equal(
		calls().length,
		0,
		"opening Plugins must not replay old failures",
	);
	await click(connect());
	await settle(() => calls().length === 1);
	assert.equal(calls()[0].description, checkStatus);
	replaceManaged(name, {
		...server,
		status_reason: "the server returned no token, HTTP 502",
	});
	await click(connect());
	await settle(() => configured(name).textContent.includes("HTTP 502"));
	assert.equal(calls().length, 1);
});

test("session-route Connect supports legacy startup failures and never infers outages from auth, config or stdio", async (t) => {
	const calls = warningCalls(t);
	const name = "direct-provider";
	const legacy = "the server returned no token";
	let result;
	const { requests } = await mount(t, {
		features: { plugins: 0, mcp_catalog: 0, mcp: 1 },
		sessionId: OUTAGE_SESSION,
		legacySession: snapshot(liveServer(name)),
		connectOutcome: () => snapshot(liveServer(name, result)),
	});
	const connect = () => actionFor(name, "connect");
	for (result of [
		{ startup_failure: "refresh unconfirmed" },
		{ startup_failure: "cannot read config HTTP 503" },
		{
			transport: "stdio",
			startup_failure: legacy,
			connection_failure: badGateway,
		},
		{ startup_failure: legacy },
	]) {
		await settle(connect);
		await click(connect());
	}
	assert.equal(requests.filter((r) => r.op === "mcp.control").length, 4);
	assert.equal(calls().length, 1);
	assert.equal(calls()[0].description, checkStatus);
});

test("catalog Retry tracks only its own asynchronous Test, including cancellations and immediate failures", async (t) => {
	const calls = warningCalls(t);
	const name = "probe-provider";
	const old = {
		action: "test",
		name,
		id: "previous",
		status: "failed",
		created_at: 1,
		credential_removed: false,
		connection_failure: badGateway,
	};
	let outcome = { status: "running" };
	const { client, setOperations } = await mount(t, {
		servers: [
			mcpRow(name, {
				status: "error",
				status_basis: "probe",
				actions: ["test"],
			}),
		],
		operations: [old],
		testOutcome: () => outcome,
	});
	const retry = () => actionFor(name, "test");
	const refresh = () =>
		act(async () => client.invalidateQueries({ queryKey: mcpCatalogKeys.all }));
	const pending = () =>
		client
			.getQueryData(mcpCatalogKeys.catalog(null, null))
			.operations.find((op) => op.status === "running");
	await settle(retry);
	await click(retry());
	await settle(pending);
	assert.equal(calls().length, 0);
	setOperations([
		old,
		{
			...pending(),
			status: "failed",
			connection_failure: { kind: "network" },
			message: "HTTP 503 https://untrusted.invalid/private",
		},
	]);
	await refresh();
	await settle(() => calls().length === 1);
	assert.equal(calls()[0].description, checkStatus);
	await refresh();
	await settle(retry);
	await click(retry());
	await settle(pending);
	setOperations([
		{ ...pending(), status: "cancelled", connection_failure: badGateway },
	]);
	await refresh();
	await settle(retry);
	assert.equal(calls().length, 1);
	outcome = {
		status: "failed",
		connection_failure: { kind: "provider", http_status: 429 },
	};
	await click(retry());
	await settle(() => calls().length === 2);
	assert.ok(calls()[1].description.startsWith("HTTP 429:"));
});

function LiveInventory() {
	const sessionId =
		useCanonicalSessionsStore((state) => state.activeSessionId) ??
		OUTAGE_SESSION;
	const inventory = useRunPanelMcpServers({
		sessionId,
		accelerator: "startup",
	});
	const remedy = useMcpRemedy({ sessionId });
	return h(RunDetailMcp, { ...inventory, paneWidth: 360, remedy });
}

const reminderPeriod = 30 * 60 * 1000;

test("MCP warnings follow the server across chats and inventory eviction, not every session", async (t) => {
	const calls = warningCalls(t);
	const failed = liveServer("shared", { connection_failure: badGateway });
	const inventory = snapshot(failed);
	const { client, requests } = await mount(t, {
		features: { mcp: 1 },
		path: "/chat",
		withRun: true,
		legacySession: inventory,
	});
	await settle(() => calls().length === 1);
	inventory.servers = [failed, { ...failed, name: "another" }];
	await act(async () =>
		useCanonicalSessionsStore.getState().setActiveSession(AIDA_SESSION),
	);
	await settle(() => document.querySelector('li span[title="another"]'));
	assert.deepEqual(
		calls().map((call) => call.title),
		["Couldn’t connect to shared.", "Couldn’t connect to another."],
	);
	// Another runtime can be healthy or even have a local server by that name.
	for (const patch of [{ status: "connected" }, { transport: "stdio" }]) {
		inventory.servers = [{ ...failed, ...patch }];
		await act(async () =>
			client.invalidateQueries({ queryKey: mcpKeys.list(AIDA_SESSION) }),
		);
		await settle(
			() =>
				document.querySelector('li span[title="shared"] + span')
					?.textContent === (patch.status ?? "disconnected"),
		);
	}
	client.removeQueries({ queryKey: mcpKeys.list(OUTAGE_SESSION) });
	inventory.servers = [failed];
	await act(async () =>
		useCanonicalSessionsStore.getState().setActiveSession(OUTAGE_SESSION),
	);
	await settle(
		() =>
			client.getQueryState(mcpKeys.list(OUTAGE_SESSION))?.status === "success",
	);
	assert.deepEqual(
		requests.filter((r) => r.op === "mcp.list").map((r) => r.sessionId),
		[OUTAGE_SESSION, AIDA_SESSION, AIDA_SESSION, AIDA_SESSION, OUTAGE_SESSION],
	);
	assert.equal(calls().length, 2);
});

test("MCP warnings rearm in the recovered chat without replaying another chat's ongoing failure", (t) => {
	const calls = warningCalls(t);
	const client = new QueryClient();
	t.after(() => client.clear());
	const failed = liveServer("shared", { connection_failure: badGateway });
	const down = snapshot(failed);
	const up = snapshot({ ...failed, status: "connected" });
	reportMcpConnections(client, OUTAGE_SESSION, down);
	reportMcpConnections(client, AIDA_SESSION, down);
	reportMcpConnections(client, OUTAGE_SESSION, up);
	reportMcpConnections(client, AIDA_SESSION, down);
	assert.equal(calls().length, 1);
	reportMcpConnections(client, OUTAGE_SESSION, down);
	assert.equal(calls().length, 2);
});

async function mountPersistentOutage(t) {
	const calls = warningCalls(t);
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const failed = liveServer("persistent", { connection_failure: badGateway });
	const inventory = snapshot(failed);
	const { client } = await mount(t, {
		features: { mcp: 1 },
		path: "/chat",
		withRun: true,
		legacySession: inventory,
	});
	const key = mcpKeys.list(OUTAGE_SESSION);
	const poll = (elapsed = 0) => {
		now += elapsed;
		return act(async () => client.invalidateQueries({ queryKey: key }));
	};
	await settle(() => calls().length === 1);
	return { calls, client, key, inventory, failed, poll };
}

test("MCP warnings recur on an identical successful poll 30 minutes from publication, not the last poll", async (t) => {
	const { calls, client, key, poll } = await mountPersistentOutage(t);
	const original = client.getQueryData(key);
	await poll(reminderPeriod - 1);
	assert.equal(calls().length, 1);
	await poll(1);
	assert.equal(
		client.getQueryData(key),
		original,
		"structural sharing retained the inventory",
	);
	await settle(() => calls().length === 2);
});

test("MCP warnings ignore stale, manually cached and cold inventory after expiry", async (t) => {
	const { calls, client, key, inventory, failed, poll } =
		await mountPersistentOutage(t);
	const request = t.mock.method(window.api.desktop, "request");
	request.mock.mockImplementationOnce(async () => ({ status: 503, body: {} }));
	await poll(reminderPeriod);
	assert.equal(client.getQueryState(key).status, "error");
	assert.equal(client.getQueryData(key).servers[0].name, failed.name);
	await act(async () => {
		client.setQueryData(key, snapshot({ ...failed, name: "cached" }));
	});
	await settle(() => document.querySelector('li span[title="cached"]'));
	assert.equal(calls().length, 1);
	inventory.cold = true;
	await poll();
	assert.equal(client.getQueryData(key).cold, true);
	assert.equal(calls().length, 1);
	inventory.cold = false;
	await poll();
	await settle(() => calls().length === 2);
});

test("MCP warnings stay within the current backend and query client", (t) => {
	const calls = warningCalls(t);
	const failure = snapshot(
		liveServer("same", { connection_failure: badGateway }),
	);
	const a = new QueryClient();
	const b = new QueryClient();
	const previous = window.api;
	t.after(() => {
		window.api = previous;
		a.clear();
		b.clear();
	});
	function report(client) {
		client.setQueryData(desktopKeys.capabilities, { features: { mcp: 1 } });
		reportMcpConnections(client, OUTAGE_SESSION, failure);
	}
	report(a);
	report(b);
	report(a);
	assert.equal(calls().length, 2);
	a.clear();
	report(a);
	assert.equal(calls().length, 3);
	window.api = makeBridge().bridge;
	report(a);
	assert.equal(calls().length, 4);
});

test("active inventory warns on startup and re-outage, and Run Reconnect reuses the same inventory", async (t) => {
	const calls = warningCalls(t);
	const name = "session-provider";
	const failed = liveServer(name, { connection_failure: badGateway });
	const inventory = snapshot(
		failed,
		liveServer("auth", { status: "auth-required" }),
		liveServer("local", { transport: "stdio", connection_failure: badGateway }),
	);
	const { client, requests } = await mount(t, {
		features: { mcp: 1, mcp_auth: 1 },
		path: "/chat",
		withRun: true,
		legacySession: inventory,
		connectOutcome: () => snapshot({ ...failed, status: "connecting" }),
	});
	const poll = async (row) => {
		inventory.servers = [row];
		await act(async () =>
			client.invalidateQueries({ queryKey: mcpKeys.list(OUTAGE_SESSION) }),
		);
	};
	await settle(() => calls().length === 1);
	assert.ok(calls()[0].title.includes(name));
	await poll({ ...failed, tool_count: 2 });
	const reconnect = '[data-mcp-remedy="reconnect"]';
	await settle(() => document.querySelectorAll(reconnect).length === 1);
	assert.equal(calls().length, 1);
	await click(document.querySelector(reconnect));
	await settle(() => calls().length === 2);
	assert.equal(
		requests.find((r) => r.op === "mcp.control")?.control.name,
		name,
	);
	// The tally says “0 of 1 connected” even while reconnecting. Wait for
	// this server's status to render before each poll replaces the snapshot.
	const serverStatus = () =>
		document.querySelector(`li span[title="${name}"] + span`)?.textContent;
	await settle(() => serverStatus() === "connecting");
	await poll(failed);
	await settle(() => serverStatus() === "disconnected");
	await poll({ ...failed, status: "connected" });
	await settle(
		() => serverStatus() === "connected" && !document.querySelector(reconnect),
	);
	assert.equal(calls().length, 2);
	await poll({
		...failed,
		connection_failure: {
			kind: "provider",
			http_status: "502 https://untrusted.invalid",
		},
	});
	await settle(() => serverStatus() === "disconnected" && calls().length === 3);
	assert.equal(calls()[2].description, checkStatus);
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

const guided = (id, name = "Aida") => {
	const tile = row(id);
	return tile && byText(`Set up with ${name}`, tile);
};
const docs = (id) => row(id)?.querySelector("a");
const guidedFeatures = { aida: 1 };
const arrival = () => document.querySelector("[data-chat-arrival]");
const settingsOpen = () => useSettingsDialogStore.getState().open;
const arrived = (session) =>
	!settingsOpen() && arrival()?.dataset.chatArrival === session;
const composerRow = (id = AIDA_SESSION) =>
	useConversationInputStore.getState().inputByConversation[id];
const aidaOperations = (requests) =>
	requests.filter(({ op }) => op === "aida.control");
const setupGuidance = [
	/Local Operator's MCP guide \(guide:\/\/mcp\).*guide:\/\/browser.*guide:\/\/console/,
	/Check what's configured without changing it.*do the supported setup yourself/,
	/Ask me only when needed for sign-in, approval, or a decision/,
	/Never ask for credentials in chat.*Verify access without making changes/,
];
const oldKickoffFields = /browser_handoff|read_only|PKCE|CIMD/;
const guidedReady = (id) =>
	guided(id)?.getAttribute("aria-disabled") === "false";
const validationStatus = () =>
	useCanonicalSessionsStore.getState().sessionValidationReceipt?.status;
const slackError = () => row("slack")?.querySelector('[role="alert"]');
const slackFailed = () => guidedReady("slack") && slackError();
const assertNoDraft = (id = AIDA_SESSION) => {
	flushComposerDraftPersist();
	const saved = JSON.parse(
		window.localStorage.getItem("conversation-input-store") ?? "null",
	);
	assert.equal(composerRow(id), undefined);
	assert.equal(saved?.state?.inputByConversation?.[id], undefined);
};
const assertGuidedReadAndEnsureOnly = (requests, ...selectedSessions) => {
	assert.ok(
		requests.every(
			({ op, action, sessionId }) =>
				["capabilities", "plugins.list", "mcp.catalog", "aida.status"].includes(
					op,
				) ||
				(op === "aida.control" && action === "open") ||
				(op === "sessions.get" && selectedSessions.includes(sessionId)),
		),
		JSON.stringify(requests),
	);
};

const longChiefName =
	"AlexandriaChandrasekharWithoutAnyWordBreaks — Research and Operations";
for (const [configuredName, expected] of [
	[null, "Aida"],
	[longChiefName, longChiefName],
]) {
	test(`guided and native setup actions use the chief's ${configuredName ? "long configured name" : "default name"}`, async (t) => {
		await mount(t, {
			features: guidedFeatures,
			aida: { name: configuredName },
		});
		await settle(() => guided("slack", expected));
		const actionIds = new Set();
		for (const { id, setup_action } of catalogue) {
			if (setup_action !== "provider_setup") continue;
			const button = guided(id, expected);
			assert.ok(button, id);
			const [label, heading] = button
				.getAttribute("aria-labelledby")
				.split(" ");
			assert.equal(document.getElementById(label), button.firstElementChild);
			assert.equal(
				document.getElementById(heading),
				row(id).querySelector("h2"),
			);
			actionIds.add(label);
		}
		assert.equal(actionIds.size, 6);
		const msButton = byText(`Set up with ${expected}`, row("microsoft-365"));
		assert.ok(msButton, "Microsoft 365 must use chief of staff name");
		assert.equal(byText("Set up in chat", row("microsoft-365")), undefined);
		const [msLabel, msHeading] = msButton
			.getAttribute("aria-labelledby")
			.split(" ");
		assert.equal(document.getElementById(msLabel), msButton.firstElementChild);
		assert.equal(
			document.getElementById(msHeading),
			row("microsoft-365").querySelector("h2"),
		);
		assert.ok(
			byText(`Set up gcloud with ${expected}`, row("google-workspace")),
			"Google Workspace gcloud must use chief of staff name",
		);
		assert.equal(
			byText("Set up gcloud in chat", row("google-workspace")),
			undefined,
		);
	});
}

for (const [id, buttonLabel, expectedDraft] of [
	["microsoft-365", "Set up with Nova", "Set up Outlook for me"],
	[
		"google-workspace",
		"Set up gcloud with Nova",
		"Set up Google Cloud CLI for me",
	],
]) {
	test(`${id} opens the chief of staff's chat and stages its protocol draft when Aida is available`, async (t) => {
		const { requests } = await mount(t, {
			features: guidedFeatures,
			aida: { name: "Nova" },
		});
		await settle(() => row(id) && byText(buttonLabel, row(id)));
		await click(byText(buttonLabel, row(id)));
		await settle(() => arrived(AIDA_SESSION));
		assert.equal(window.location.hash, `#/chat/${AIDA_SESSION}`);
		assert.equal(composerRow(AIDA_SESSION).currentInput, expectedDraft);
		assert.deepEqual(composerRow(AIDA_SESSION).submittedMessages, []);
		assertGuidedReadAndEnsureOnly(requests, AIDA_SESSION);
	});
}

for (const [index, [id, name, urls, constraints]] of [
	[
		"slack",
		"Slack",
		[
			"https://slack.com/help/articles/48855576908307-Guide-to-MCP-in-Slack",
			"https://docs.slack.dev/ai/slack-mcp-server/",
		],
		/Slack-approved client or confidential app.*workspace admin only if needed.*doesn't support this setup, stop/,
	],
	[
		"hubspot",
		"HubSpot",
		[
			"https://developers.hubspot.com/docs/apps/developer-platform/build-apps/create-a-custom-mcp-connector",
		],
		/approved custom connector only if.*required sign-in.*store its credentials securely/,
	],
	[
		"supabase",
		"Supabase",
		["https://supabase.com/docs/guides/ai-tools/mcp"],
		/read-only access to my chosen development project only.*Don't use production or skip approvals/,
	],
	[
		"vercel",
		"Vercel",
		["https://vercel.com/docs/agent-resources/vercel-mcp"],
		/Vercel-approved client.*alternate sign-in.*my team and project; don't deploy or change project settings/,
	],
	[
		"figma",
		"Figma",
		[
			"https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/",
		],
		/only a Figma-supported client.*read access to only the design files I choose/,
	],
	[
		"google-developer-knowledge",
		"Google Developer Knowledge",
		["https://developers.google.com/knowledge/mcp"],
		/existing Cloud project.*ask before enabling the Developer Knowledge API.*key restricted to that API.*Don't set up Gmail or general Cloud credentials/,
	],
].entries()) {
	test(`${name} opens its actual Aida session and stages a distinct editable prompt`, async (t) => {
		const ensured = index % 2 === 1;
		const session = (index + 1).toString(16).padStart(12, "a");
		const { requests, streamTargets } = await mount(t, {
			features: guidedFeatures,
			aida: {
				sessionId: ensured ? null : session,
				ensure: async () => session,
			},
		});
		await settle(() => row(id) && guided(id));
		assert.equal(docs(id).href, `https://example.invalid/docs/${id}`);
		assert.ok(!row(id).textContent.includes("Documentation only"));
		assert.equal(
			aidaOperations(requests).length,
			0,
			"reading the shelf cannot ensure or greet",
		);
		assert.equal(composerRow(session), undefined);

		await click(guided(id));
		await settle(() => arrived(session));
		assert.equal(window.location.hash, `#/chat/${session}`);
		assert.equal(useCanonicalSessionsStore.getState().activeSessionId, session);
		assert.equal(useCanonicalSessionsStore.getState().activeDraftKey, null);
		const input = composerRow(session);
		const text = input.currentInput;
		assert.ok(text.startsWith(`Set up ${name} MCP`));
		assert.equal(
			text.split("\n\n").length,
			2,
			"one setup paragraph and one brief ask",
		);
		assert.doesNotMatch(text, oldKickoffFields);
		for (const url of urls) assert.ok(text.includes(url), url);
		assert.match(text, constraints);
		assert.ok(!text.includes("example.invalid"));
		for (const guidance of setupGuidance) assert.match(text, guidance);
		assert.deepEqual(streamTargets, [session]);
		assert.deepEqual(input.submittedMessages, []);
		assert.deepEqual(input.attachments, []);
		assert.deepEqual(input.replies, []);
		assert.deepEqual(
			aidaOperations(requests),
			ensured ? [{ op: "aida.control", action: "open" }] : [],
		);
		const editor = arrival().querySelector("textarea");
		assert.equal(editor.value, text);
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				window.HTMLTextAreaElement.prototype,
				"value",
			).set.call(editor, "An edited setup request");
			editor.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		assert.equal(composerRow(session).currentInput, "An edited setup request");
		assertGuidedReadAndEnsureOnly(requests, session);
	});
}

for (const [reason, options, statusExpected] of [
	["no Aida capability", {}, false],
	["old session catalogue", { features: { session_catalogue: 1 } }, false],
	["remote attachment", { url: "https://elsewhere.test.invalid" }, false],
	["unpaired loopback", { paired: false }, false],
	["no daemon identity", { instanceId: null }, false],
	["disabled Aida", { aida: { enabled: false } }, true],
	["refused Aida status", { aida: { statusRefused: true } }, true],
]) {
	test(`guided setup keeps Docs only for ${reason}`, async (t) => {
		const { requests } = await mount(t, {
			features: reason === "no Aida capability" ? {} : guidedFeatures,
			...options,
			...(options.features
				? { features: { ...guidedFeatures, ...options.features } }
				: {}),
		});
		await settle(
			() =>
				row("slack") &&
				(!statusExpected || requests.some(({ op }) => op === "aida.status")),
		);
		assert.equal(guided("slack"), undefined);
		assert.equal(docs("slack").href, "https://example.invalid/docs/slack");
		assert.ok(row("slack").textContent.includes("Documentation only"));
		assert.equal(
			requests.some(({ op }) => op === "aida.status"),
			statusExpected,
		);
		assert.deepEqual(aidaOperations(requests), []);
		assert.equal(composerRow(), undefined);
		assertGuidedReadAndEnsureOnly(requests);
	});
}

test("setup on the already-open Aida route stages without an ensure", async (t) => {
	const { requests } = await mount(t, {
		features: guidedFeatures,
		path: `/chat/${AIDA_SESSION}`,
	});
	await act(async () => {
		useCanonicalSessionsStore.getState().setActiveSession(AIDA_SESSION);
		openSettings({ section: "integrations" });
	});
	await settle(() => row("slack") && guided("slack"));
	await click(guided("slack"));
	await settle(() => arrived(AIDA_SESSION));
	assert.ok(composerRow().currentInput.startsWith("Set up Slack MCP"));
	assert.equal(useCanonicalSessionsStore.getState().validatingSessionId, null);
	assert.deepEqual(aidaOperations(requests), []);
	assertGuidedReadAndEnsureOnly(requests, AIDA_SESSION);
});

test("the accepted open survives Settings rekeying to the new session", async (t) => {
	const opening = Promise.withResolvers();
	const store = useCanonicalSessionsStore;
	const { openSession } = store.getState();
	store.setState({
		openSession: async (...args) => {
			const result = await openSession(...args);
			await opening.promise;
			return result;
		},
	});
	t.after(() => {
		opening.resolve();
		store.setState({ openSession });
	});
	const { requests } = await mount(t, { features: guidedFeatures });
	await settle(() => row("slack") && guided("slack"));
	await click(guided("slack"));
	// Settings uses the active conversation to scope its catalogue; its fresh
	// cwd read proves the old tile component unmounted before the receipt.
	await settle(() =>
		requests.some(
			({ op, sessionId }) =>
				op === "sessions.get" && sessionId === AIDA_SESSION,
		),
	);
	assert.equal(composerRow(), undefined);
	await settle(() => guided("slack")?.getAttribute("aria-disabled") === "true");
	assert.equal(guided("hubspot").getAttribute("aria-disabled"), "true");
	await act(async () => opening.resolve());
	await settle(() => arrived(AIDA_SESSION));
	assert.ok(composerRow().currentInput.startsWith("Set up Slack MCP"));
	assertGuidedReadAndEnsureOnly(requests, AIDA_SESSION);
});

for (const [outcome, alreadyActive] of [
	["missing", false],
	["missing", true],
	["unavailable", false],
]) {
	test(`a ${outcome} stream cannot stage a draft ${alreadyActive ? "on the already-active unvalidated session" : "after switching"}`, async (t) => {
		const answer = Promise.withResolvers();
		t.after(() => answer.resolve(outcome));
		const nextSession = "f54e4c55b128";
		const { requests, setAidaSession } = await mount(t, {
			features: guidedFeatures,
			path: alreadyActive ? `/chat/${AIDA_SESSION}` : undefined,
			validateChat: (id) => (id === AIDA_SESSION ? answer.promise : "live"),
		});
		if (alreadyActive) {
			await act(async () => {
				await useCanonicalSessionsStore.getState().openSession(AIDA_SESSION);
				openSettings({ section: "integrations" });
			});
		}
		await settle(() => guidedReady("slack"));
		await click(guided("slack"));
		await settle(() => validationStatus() === "pending");
		assert.equal(window.location.hash, `#/chat/${AIDA_SESSION}`);
		assert.equal(
			useCanonicalSessionsStore.getState().validatingSessionId,
			AIDA_SESSION,
		);
		assert.ok(settingsOpen());
		assertNoDraft();

		await act(async () => answer.resolve(outcome));
		await settle(slackFailed);
		assert.ok(settingsOpen());
		assert.ok(docs("slack"));
		assertNoDraft();
		assert.equal(validationStatus(), undefined);
		assert.deepEqual(aidaOperations(requests), []);

		setAidaSession(nextSession);
		await click(guided("slack"));
		await settle(() => arrived(nextSession));
		assert.ok(
			composerRow(nextSession).currentInput.startsWith("Set up Slack MCP"),
		);
		assertNoDraft();
		assertGuidedReadAndEnsureOnly(requests, AIDA_SESSION, nextSession);
	});
}

test("a newer draft typed during validation is never overwritten", async (t) => {
	const answer = Promise.withResolvers();
	t.after(() => answer.resolve("live"));
	await mount(t, {
		features: guidedFeatures,
		validateChat: () => answer.promise,
	});
	await settle(() => guidedReady("slack"));
	await click(guided("slack"));
	await settle(() => validationStatus() === "pending");
	await act(async () => {
		useConversationInputStore
			.getState()
			.setCurrentInput(AIDA_SESSION, "New draft while loading");
		answer.resolve("live");
	});
	await settle(() => guidedReady("slack"));
	assert.ok(settingsOpen());
	assert.ok(slackError().textContent.includes("already has a draft"));
	assert.equal(composerRow().currentInput, "New draft while loading");
});

test("replacing only the instance at the same URL cancels a held Aida status reply", async (t) => {
	const oldReply = Promise.withResolvers();
	t.after(() => oldReply.resolve());
	let reads = 0;
	const nextSession = "f54e4c55b129";
	const { bridge, requests, setAidaSession, streamTargets, switchBackend } =
		await mount(t, {
			features: guidedFeatures,
			aida: {
				settleStatus: async (status) => {
					if (++reads === 2) await oldReply.promise;
					return status;
				},
			},
		});
	await settle(() => guidedReady("slack"));
	const before = await bridge.backend.getStatus();
	await click(guided("slack"));
	await settle(() => reads === 2);
	await act(async () => {
		setAidaSession(nextSession);
		switchBackend(before.url, "fixture-daemon-2");
	});
	const after = await bridge.backend.getStatus();
	assert.equal(after.url, before.url);
	assert.notEqual(after.instanceId, before.instanceId);
	await settle(slackFailed);
	assert.equal(window.location.hash, "#/chat");
	assert.ok(settingsOpen());
	assert.ok(docs("slack"));
	assertNoDraft();
	assert.deepEqual(streamTargets, []);
	await act(async () => oldReply.resolve());
	assertNoDraft();
	assert.deepEqual(streamTargets, []);

	await click(guided("slack"));
	await settle(() => arrived(nextSession));
	assert.deepEqual(streamTargets, [nextSession]);
	assertNoDraft();
	assert.deepEqual(aidaOperations(requests), []);
	assertGuidedReadAndEnsureOnly(requests, nextSession);
});

for (const reason of [
	"same-address replacement",
	"changed Aida target",
	"another client-side route",
]) {
	test(`${reason} cancels a pending stream receipt`, async (t) => {
		const answer = Promise.withResolvers();
		const nextSession = "aaaacccceeee";
		t.after(() => answer.resolve("live"));
		const { client, requests, setAidaSession, switchBackend } = await mount(t, {
			features: guidedFeatures,
			validateChat: (id) => (id === AIDA_SESSION ? answer.promise : "live"),
			includeRouteLink: reason === "another client-side route",
		});
		await settle(() => guidedReady("slack"));
		await click(guided("slack"));
		await settle(() => validationStatus() === "pending");
		await act(async () => {
			if (reason === "same-address replacement") {
				setAidaSession(nextSession);
				switchBackend("http://127.0.0.1:1", "fixture-daemon-2");
			} else if (reason === "changed Aida target") {
				client.setQueryData(["desktop", "aida"], (status) => ({
					...status,
					session_id: null,
				}));
			} else {
				document.querySelector("[data-route-supersede]").click();
			}
		});
		await settle(() => validationStatus() === undefined);
		await act(async () => answer.resolve("live"));
		// The receipt is cleared in the store before the button can render
		// the controller's cleared busy state. Observe the recovered control.
		await settle(() => guidedReady("slack"));
		assertNoDraft();
		assert.ok(settingsOpen());
		assert.ok(docs("slack"));
		if (reason === "another client-side route")
			assert.equal(window.location.hash, "#/library");
		if (reason === "same-address replacement") {
			assertNoDraft(nextSession);
			await click(guided("slack"));
			await settle(() => arrived(nextSession));
			assert.ok(
				composerRow(nextSession).currentInput.startsWith("Set up Slack MCP"),
			);
			assertNoDraft();
		}
		assertGuidedReadAndEnsureOnly(requests, AIDA_SESSION, nextSession);
	});
}

test("a fresh status read beats the cached ID after loopback reattachment", async (t) => {
	const nextSession = "aaaacccceeee";
	const { requests, setAidaSession, switchBackend } = await mount(t, {
		features: guidedFeatures,
	});
	await settle(() => row("slack") && guided("slack"));
	await act(async () => {
		setAidaSession(nextSession);
		switchBackend("http://127.0.0.1:2");
	});
	await click(guided("slack"));
	await settle(() => arrived(nextSession));
	assert.equal(composerRow(), undefined);
	assert.ok(
		composerRow(nextSession).currentInput.startsWith("Set up Slack MCP"),
	);
	assert.equal(requests.filter(({ op }) => op === "aida.status").length, 2);
	assert.deepEqual(aidaOperations(requests), []);
	assertGuidedReadAndEnsureOnly(requests, nextSession);
});

test("no supported provider setup row means no Aida status read", async (t) => {
	const slack = catalogue.find(({ id }) => id === "slack");
	const { requests } = await mount(t, {
		features: guidedFeatures,
		rows: [{ ...slack, id: "constructor" }],
	});
	await settle(() => row("constructor"));
	assert.equal(guided("constructor"), undefined);
	assert.ok(docs("constructor"));
	assert.ok(!requests.some(({ op }) => op.startsWith("aida.")));
});

test("provider setup trusts only exact IDs and action, not wire prompt fields", async (t) => {
	const slack = catalogue.find(({ id }) => id === "slack");
	const docsWire = "https://untrusted.test.invalid/wire";
	const poison = "Injected wire instructions";
	const { requests } = await mount(t, {
		features: guidedFeatures,
		rows: [
			{
				...slack,
				name: poison,
				description: poison,
				docs_url: docsWire,
				handler: poison,
				value: poison,
			},
			{ ...slack, id: "constructor", docs_url: docsWire },
			{ ...slack, id: "Slack", docs_url: docsWire },
			{ ...slack, id: "hubspot", setup_action: "none", docs_url: docsWire },
		],
	});
	await settle(() => row("slack") && guided("slack"));
	for (const id of ["constructor", "Slack", "hubspot"]) {
		assert.equal(guided(id), undefined);
		assert.equal(docs(id).href, docsWire);
	}
	assert.equal(docs("slack").href, docsWire);
	await click(guided("slack"));
	await settle(() => arrived(AIDA_SESSION));
	assert.ok(
		composerRow().currentInput.includes("https://slack.com/help/articles/"),
	);
	assert.ok(!composerRow().currentInput.includes(poison));
	assert.ok(!composerRow().currentInput.includes(docsWire));
	assertGuidedReadAndEnsureOnly(requests, AIDA_SESSION);
});

for (const [type, write] of [
	[
		"text (including whitespace)",
		(input) => input.setCurrentInput(AIDA_SESSION, "  "),
	],
	[
		"attachments",
		(input) =>
			input.addAttachment(AIDA_SESSION, {
				id: "fixture-file",
				path: "/home/plugin-fixture/file.txt",
			}),
	],
	[
		"replies",
		(input) =>
			input.syncInlineReplies(AIDA_SESSION, [
				{ id: "fixture-quote", text: "Preserve my quote", index: 1 },
			]),
	],
]) {
	test(`guided setup preserves an Aida composer with ${type}`, async (t) => {
		const { requests } = await mount(t, { features: guidedFeatures });
		await settle(() => row("slack") && guided("slack"));
		write(useConversationInputStore.getState());
		const before = composerRow();
		await click(guided("slack"));
		assert.equal(composerRow(), before);
		assert.equal(window.location.hash, "#/chat");
		assert.ok(docs("slack"));
		assert.ok(
			row("slack")
				.querySelector('[role="alert"]')
				.textContent.includes("already has a draft"),
		);
		assert.deepEqual(aidaOperations(requests), []);
		assertGuidedReadAndEnsureOnly(requests);
	});
}

for (const [reason, aida, expected] of [
	[
		"ensure refused",
		{ sessionId: null, openRefused: true },
		/fixture chief of staff could not open/,
	],
	[
		"ensure gave no session",
		{ sessionId: null, ensure: async () => null },
		/could not reach the backend/,
	],
	[
		"invalid session ID",
		{ sessionId: "../chat/another" },
		/could not reach the backend/,
	],
]) {
	test(`guided setup reports ${reason} without leaving Settings or drafting`, async (t) => {
		const { requests } = await mount(t, { features: guidedFeatures, aida });
		await settle(() => row("slack") && guided("slack"));
		await click(guided("slack"));
		assert.match(
			row("slack").querySelector('[role="alert"]').textContent,
			expected,
		);
		assert.equal(window.location.hash, "#/chat");
		assert.ok(docs("slack"));
		assert.equal(composerRow(), undefined);
		assertGuidedReadAndEnsureOnly(requests);
	});
}

test("an Aida ID known to be on a peer is not a setup destination", async (t) => {
	const { requests } = await mount(t, { features: guidedFeatures });
	await settle(() => row("slack") && guided("slack"));
	await act(async () => {
		useCanonicalSessionsStore.getState().settlePlacement(AIDA_SESSION, {
			locality: "remote",
			owner_device: "fixture-peer",
		});
	});
	await click(guided("slack"));
	assert.ok(row("slack").querySelector('[role="alert"]'));
	assert.equal(window.location.hash, "#/chat");
	assert.equal(composerRow(), undefined);
	assertGuidedReadAndEnsureOnly(requests);
});

test("a remote reattachment during a local ensure never receives a setup draft or route read", async (t) => {
	const waiting = Promise.withResolvers();
	const { requests, switchBackend } = await mount(t, {
		features: guidedFeatures,
		aida: { sessionId: null, ensure: () => waiting.promise },
	});
	await settle(() => row("slack") && guided("slack"));
	await click(guided("slack"));
	await settle(() => aidaOperations(requests).length === 1);
	await act(async () => switchBackend("https://elsewhere.test.invalid"));
	await settle(() => !guided("slack"));
	const beforeRelease = requests.length;
	await act(async () => waiting.resolve(AIDA_SESSION));
	assert.equal(requests.length, beforeRelease);
	assert.equal(window.location.hash, "#/chat");
	assert.equal(composerRow(), undefined);
	assert.ok(docs("slack"));
	assertGuidedReadAndEnsureOnly(requests);
});

for (const [reason, supersede] of [
	[
		"another route",
		() => {
			window.location.hash = "/library";
		},
	],
	[
		"a competing new chat",
		() => {
			useCanonicalSessionsStore.getState().stageDraft();
		},
	],
	[
		"closing Settings",
		() => {
			useSettingsDialogStore.getState().closeSettings();
		},
	],
]) {
	test(`${reason} cancels setup during ensure and a later press can proceed`, async (t) => {
		const waiting = Promise.withResolvers();
		const { requests } = await mount(t, {
			features: guidedFeatures,
			aida: { sessionId: null, ensure: () => waiting.promise },
		});
		await settle(() => row("slack") && guided("slack"));
		await click(guided("slack"));
		await settle(
			() =>
				aidaOperations(requests).length === 1 &&
				guided("slack").getAttribute("aria-disabled") === "true",
		);
		assert.equal(guided("hubspot").getAttribute("aria-disabled"), "true");
		await act(async () => supersede());
		const afterUserMove = window.location.hash;
		await act(async () => waiting.resolve(AIDA_SESSION));
		assert.equal(window.location.hash, afterUserMove);
		assert.equal(composerRow(), undefined);
		assert.notEqual(
			useCanonicalSessionsStore.getState().activeSessionId,
			AIDA_SESSION,
		);
		if (reason === "closing Settings")
			await act(async () => openSettings({ section: "integrations" }));
		await settle(
			() =>
				row("hubspot") &&
				guided("hubspot")?.getAttribute("aria-disabled") === "false",
		);
		await click(guided("hubspot"));
		await settle(() => arrived(AIDA_SESSION));
		assert.ok(composerRow().currentInput.startsWith("Set up HubSpot MCP"));
		assertGuidedReadAndEnsureOnly(requests, AIDA_SESSION);
	});
}

test("direct sign-in starts browser OAuth immediately without a modal, and falls back only when browser launch fails or errors occur inline", async (t) => {
	const minerva = remote("minerva-qa", "https://mcp.qa.gominerva.com/mcp", {
		status: "needs_sign_in",
		auth: { kind: "oauth", signed_in: false, secret_refs: [] },
		actions: ["sign_in", "test", "remove"],
	});
	const keyOnly = remote("acme-api", "https://acme.test.invalid/mcp", {
		status: "needs_sign_in",
		auth: { kind: "unknown", signed_in: false, secret_refs: [] },
		actions: ["sign_in", "add_key", "test", "remove"],
	});
	const noBrowser = remote("linear", "https://mcp.linear.app/mcp", {
		status: "needs_sign_in",
		auth: { kind: "oauth", signed_in: false, secret_refs: [] },
		actions: ["sign_in", "test", "remove"],
	});
	const { requests } = await mount(t, {
		servers: [minerva, keyOnly, noBrowser],
		signInOutcome: (name) => {
			if (name === "acme-api")
				return { status: 409, code: "oauth_unsupported" };
			if (name === "linear")
				return {
					browser_opened: false,
					authorization_url: "https://linear.test.invalid/oauth",
				};
			return { browser_opened: true };
		},
	});
	await settle(
		() =>
			configured("minerva-qa") &&
			configured("acme-api") &&
			configured("linear"),
	);

	// 1. Happy path: immediate browser launch, zero confirmation modal.
	await click(
		configured("minerva-qa").querySelector(
			'[data-integration-action="sign_in"]',
		),
	);
	await settle(() =>
		configured("minerva-qa").textContent.includes("Signing in"),
	);
	assert.equal(document.querySelector('[role="dialog"]'), null);
	assert.deepEqual(
		requests
			.filter(({ op }) => op === "mcp.catalog.control")
			.map(({ control }) => ({ action: control.action, name: control.name })),
		[{ action: "login", name: "minerva-qa" }],
	);

	// 2. oauth_unsupported refusal transitions inline to Needs a key + Add key, zero modal.
	await click(
		configured("acme-api").querySelector('[data-integration-action="sign_in"]'),
	);
	await settle(() => configured("acme-api").querySelector('[role="alert"]'));
	assert.equal(document.querySelector('[role="dialog"]'), null);
	assert.ok(configured("acme-api").textContent.includes("Needs a key"));
	assert.ok(
		configured("acme-api").querySelector('[data-integration-action="set_key"]'),
	);

	// 3. browser_opened === false opens fallback dialog directly into running phase with link.
	await click(
		configured("linear").querySelector('[data-integration-action="sign_in"]'),
	);
	await settle(() => document.querySelector('[role="dialog"]'));
	const fallback = document.querySelector('[role="dialog"]');
	assert.ok(fallback.textContent.includes("didn't open"));
	assert.ok(fallback.textContent.includes("https://linear.test.invalid/oauth"));
	assert.equal(byText("Continue in browser", fallback), undefined);
});

test("all 31 newly added curated plugins resolve descriptions, aliases, hosts, installs, and Aida setup drafts", async (t) => {
	assert.equal(newCuratedCatalogue.length, 31);
	const hostChecks = [
		["mcp.cloudflare.com/mcp", "cloudflare"],
		["workers.mcp.cloudflare.com/mcp", "cloudflare"],
		["mcp.datadoghq.com/mcp", "datadog"],
		["mcp.datadoghq.eu/mcp", "datadog"],
		["mcp.us3.datadoghq.com/mcp", "datadog"],
		["mcp.us5.datadoghq.com/mcp", "datadog"],
		["mcp.ap1.datadoghq.com/mcp", "datadog"],
		["mcp.ddog-gov.com/mcp", "datadog"],
		["mcp.asana.com/sse", "asana"],
		["mcp.canva.com/mcp", "canva"],
		["mcp.dropbox.com/mcp", "dropbox"],
		["mcp.box.com/mcp", "box"],
		["mcp.intercom.com/mcp", "intercom"],
		["mcp.zapier.com/mcp", "zapier"],
		["api.salesforce.com/mcp", "salesforce"],
		["mcp.zoom.us/mcp", "zoom"],
		["mcp.airtable.com/mcp", "airtable"],
		["mcp.monday.com/mcp", "monday"],
		["mcp.clickup.com/mcp", "clickup"],
		["mcp.trello.com/mcp", "trello"],
		["mcp.granola.ai/mcp", "granola"],
		["api.fireflies.ai/mcp", "fireflies"],
		["mcp.miro.com/mcp", "miro"],
		["mcp.docusign.com/mcp", "docusign"],
		["mcp-d.docusign.com/mcp", "docusign"],
		["mcp.paypal.com/mcp", "paypal"],
		["mcp.squareup.com/mcp", "square"],
		["setup.shopify.com/mcp", "shopify"],
		["api.dashboard.plaid.com/mcp", "plaid"],
		["mcp.webflow.com/mcp", "webflow"],
		["mcp.netlify.com/mcp", "netlify"],
		["mcp.wix.com/mcp", "wix"],
		["mcp.grafana.com/mcp", "grafana-cloud"],
		["mcp.pagerduty.com/mcp", "pagerduty"],
		["mcp.eu.pagerduty.com/mcp", "pagerduty"],
		["mcp.amplitude.com/mcp", "amplitude"],
		["mcp.pergamonhq.com/mcp", "pergamon"],
		["mcp.pergamonhq.com/mcp/readonly", "pergamon"],
		["mcp.qa.pergamonhq.com/mcp", "pergamon"],
	];
	for (const [host, expectedId] of hostChecks) {
		const matched = pluginDirectory(expandedCatalogue, [
			remote("custom-name", `https://${host}`),
		]).find((entry) => entry.servers?.length)?.plugin.id;
		assert.equal(matched, expectedId, host);
	}

	const { requests } = await mount(t, {
		rows: expandedCatalogue,
		features: guidedFeatures,
	});
	await settle(() => ids().length === expandedCatalogue.length);

	// Every new plugin renders its localized English summary.
	for (const plugin of newCuratedCatalogue) {
		const tile = row(plugin.id);
		assert.ok(tile, `missing tile for ${plugin.id}`);
		const expectedSummary =
			bundledCatalogues.en[
				`ui.plugins.descriptions.${plugin.id.replaceAll("-", "_")}`
			];
		assert.ok(expectedSummary, `missing description key for ${plugin.id}`);
		assert.ok(
			tile.textContent.includes(expectedSummary),
			`${plugin.id}: expected summary`,
		);
	}

	// Alias search covers Teams, Datadog, Cloudflare, etc.
	await enterQuery("microsoft teams");
	assert.deepEqual(ids(), ["microsoft-365"]);
	await enterQuery("workers dns");
	assert.deepEqual(ids(), ["cloudflare"]);
	await click(byText("Install", row("cloudflare")));
	await settle(() =>
		requests.some(
			({ op, id }) => op === "plugins.install" && id === "cloudflare",
		),
	);
	await enterQuery("dd logs metrics");
	assert.deepEqual(ids(), ["datadog"]);
	await enterQuery("public records");
	assert.deepEqual(ids(), ["pergamon"]);
	await click(byText("Install", row("pergamon")));
	await settle(() =>
		requests.some(
			({ op, id }) => op === "plugins.install" && id === "pergamon",
		),
	);
	await enterQuery("");

	// All 10 new provider_setup plugins expose Set up with Aida and stage drafts.
	const newGuidedIds = [
		"asana",
		"box",
		"salesforce",
		"zoom",
		"docusign",
		"shopify",
		"plaid",
		"pagerduty",
		"snowflake",
		"databricks",
	];
	for (const id of newGuidedIds) {
		assert.ok(guided(id, "Aida"), `expected Set up with Aida on ${id}`);
	}
	await click(guided("salesforce", "Aida"));
	await settle(() => arrived(AIDA_SESSION));
	assert.ok(
		composerRow(AIDA_SESSION).currentInput.startsWith("Set up Salesforce MCP"),
	);
	assert.ok(
		composerRow(AIDA_SESSION).currentInput.includes("developer.salesforce.com"),
	);
});

test("RunDetailMcp starts browser sign-in directly on OAuth servers without a confirmation dialog", async (t) => {
	const pressed = [];
	const probed = [];
	window.api = {
		desktop: {
			request: async (request) => {
				if (request.op === "capabilities")
					return {
						status: 200,
						body: {
							result: {
								desktop_contract: 1,
								desktop_available: true,
								desktop_auth: "bearer",
								features: { mcp_auth: 1 },
							},
						},
					};
				if (
					request.op === "mcp.control" &&
					request.control.action === "probe"
				) {
					probed.push(request.control.name);
					if (request.control.name === "hubspot") {
						return {
							status: 200,
							body: {
								result: {
									data: {
										name: "hubspot",
										transport_oauth_supported: true,
										secret_refs: [],
										key_submission_supported: false,
									},
								},
							},
						};
					}
					return {
						status: 200,
						body: {
							result: {
								data: {
									name: request.control.name,
									transport_oauth_supported: false,
									secret_refs: [{ id: "API_TOKEN" }],
									key_submission_supported: true,
								},
							},
						},
					};
				}
				return {
					status: 200,
					body: { result: { data: { servers: [], operations: [] } } },
				};
			},
		},
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
		window.api = undefined;
	});
	const makeServerRow = (name, oauthSupported) => ({
		name,
		status: "auth-required",
		problem: true,
		toolCount: null,
		scope: "global",
		transport: "http",
		keyNames: [],
		oauthSupported,
		grant: null,
		remedy: { kind: "grant" },
		errorText: null,
	});
	await act(async () =>
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(
					HashRouter,
					null,
					h(RunDetailMcp, {
						servers: [
							makeServerRow("linear", true),
							makeServerRow("hubspot", null),
							makeServerRow("key-only", null),
						],
						grantRunning: false,
						paneWidth: 360,
						remedy: {
							sessionId: SESSION,
							press: (row, action) => pressed.push({ name: row.name, action }),
							pressKey: async () => false,
							cancel: () => {},
							reload: async () => false,
							pendingName: null,
							refusalFor: () => null,
							failureFor: () => null,
							clearFailure: () => {},
						},
					}),
				),
			),
		),
	);
	const buttons = [...container.querySelectorAll('[data-mcp-remedy="grant"]')];
	assert.equal(buttons.length, 3);

	// 1. Confirmed OAuth row: starts reauth directly, zero probe and zero modal.
	await click(buttons[0]);
	assert.deepEqual(pressed, [{ name: "linear", action: "reauth" }]);
	assert.deepEqual(probed, []);
	assert.equal(document.querySelector('[role="dialog"]'), null);

	// 2. Unprobed OAuth row: probes and immediately starts reauth, zero modal.
	await click(buttons[1]);
	await settle(() => pressed.length === 2);
	assert.deepEqual(pressed[1], { name: "hubspot", action: "reauth" });
	assert.deepEqual(probed, ["hubspot"]);
	assert.equal(document.querySelector('[role="dialog"]'), null);

	// 3. Unprobed key-only row: probes and opens key dialog directly.
	await click(buttons[2]);
	await settle(() =>
		document
			.querySelector('[role="dialog"]')
			?.textContent.includes("API_TOKEN"),
	);
});

test("RunDetailMcp surfaces direct sign-in failures inline, avoids duplicate probes, and disables failed Try again while another grant runs", async (t) => {
	let probeCount = 0;
	let reauthMode = "503";
	window.api = {
		desktop: {
			request: async (request) => {
				if (request.op === "capabilities")
					return {
						status: 200,
						body: {
							result: {
								desktop_contract: 1,
								desktop_available: true,
								desktop_auth: "bearer",
								features: { mcp_auth: 1 },
							},
						},
					};
				if (
					request.op === "mcp.control" &&
					request.control.action === "probe"
				) {
					probeCount += 1;
					return {
						status: 503,
						body: {
							detail: {
								code: "session_unavailable",
								message:
									"Session owner is unavailable. Reconnect and reconcile before retrying.",
							},
						},
					};
				}
				if (
					request.op === "mcp.control" &&
					request.control.action === "reauth"
				) {
					if (reauthMode === "503") {
						return {
							status: 503,
							body: {
								detail: {
									code: "session_unavailable",
									message:
										"Session owner is unavailable. Reconnect and reconcile before retrying.",
								},
							},
						};
					}
					return {
						status: 409,
						body: { detail: "Conflict" },
					};
				}
				return {
					status: 200,
					body: { result: { data: { servers: [], operations: [] } } },
				};
			},
		},
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
		window.api = undefined;
	});

	const makeServerRow = (name, patch = {}) => ({
		name,
		status: "auth-required",
		problem: true,
		toolCount: null,
		scope: "global",
		transport: "http",
		keyNames: [],
		oauthSupported: true,
		grant: null,
		remedy: { kind: "grant" },
		errorText: null,
		...patch,
	});

	function LiveRunDetail({ servers, grantRunning = false }) {
		const remedy = useMcpRemedy({ sessionId: SESSION });
		return h(RunDetailMcp, {
			servers,
			grantRunning,
			paneWidth: 360,
			remedy,
		});
	}

	const renderLive = (servers, grantRunning = false) =>
		act(async () =>
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(HashRouter, null, h(LiveRunDetail, { servers, grantRunning })),
				),
			),
		);

	// 1. Direct reauth returning 503 surfaces [role="alert"] + Try again + Open in Settings inline.
	await renderLive([
		makeServerRow("linear"),
		makeServerRow("broken-probe", { oauthSupported: null }),
		makeServerRow("failed-grant", {
			grant: { id: "op-old", status: "failed", credentialRemoved: false },
		}),
	]);
	await click(container.querySelectorAll('[data-mcp-remedy="grant"]')[0]);
	await settle(() => container.querySelector('[role="alert"]'));
	const alert503 = container.querySelector('[role="alert"]');
	assert.ok(alert503.textContent.length > 0);
	assert.ok(byText("Try again", container));
	assert.ok(container.querySelector('[data-mcp-failure-action="settings"]'));

	// 2. Direct reauth returning 409 while another grant runs surfaces busy [role="alert"] inline.
	reauthMode = "409";
	client.setQueryData(mcpKeys.list(SESSION), {
		servers: [],
		operations: [
			{
				id: "op-running",
				name: "other",
				action: "reauth",
				status: "running",
				created_at: 1,
				credential_removed: false,
			},
		],
	});
	await click(byText("Try again", container));
	await settle(() =>
		container
			.querySelector('[role="alert"]')
			?.textContent.toLowerCase()
			.includes("already running"),
	);

	// 3. While another grant runs (`grantRunning: true`), a failed grant's Try again is disabled.
	await renderLive(
		[
			makeServerRow("failed-grant", {
				grant: { id: "op-old", status: "failed", credentialRemoved: false },
			}),
		],
		true,
	);
	const failedRetry = byText("Try again", container);
	assert.ok(failedRetry);
	assert.equal(failedRetry.disabled, true);

	// 4. Failed direct probe passes error into McpAuthDialog with probeCount === 1 (no duplicate probe).
	client.setQueryData(mcpKeys.list(SESSION), { servers: [], operations: [] });
	await renderLive([makeServerRow("broken-probe", { oauthSupported: null })]);
	await click(container.querySelector('[data-mcp-remedy="grant"]'));
	await settle(() => document.querySelector('[role="dialog"] [role="alert"]'));
	assert.equal(
		probeCount,
		1,
		"McpAuthDialog must display initialProbeError without sending a second probe",
	);
	// Explicit Try again inside the dialog issues a fresh probe.
	await click(byText("Try again", document.querySelector('[role="dialog"]')));
	await settle(() => probeCount === 2);
});

test("saving an API key after oauth_unsupported clears the stale inline refusal alert", async (t) => {
	t.after(() => {
		window.localStorage.removeItem(
			"local-operator.settings.integrations.row-memory",
		);
	});
	const keyOnly = remote("acme-key-recovery", "https://acme.test.invalid/mcp", {
		status: "needs_sign_in",
		auth: { kind: "unknown", signed_in: false, secret_refs: [] },
		actions: ["sign_in", "add_key", "test", "remove"],
	});
	await mount(t, {
		servers: [keyOnly],
		signInOutcome: () => ({ status: 409, code: "oauth_unsupported" }),
	});
	await settle(() => configured("acme-key-recovery"));

	await click(
		configured("acme-key-recovery").querySelector(
			'[data-integration-action="sign_in"]',
		),
	);
	await settle(() =>
		configured("acme-key-recovery").querySelector('[role="alert"]'),
	);
	assert.ok(
		configured("acme-key-recovery").textContent.includes("Needs a key"),
	);

	await click(
		configured("acme-key-recovery").querySelector(
			'[data-integration-action="set_key"]',
		),
	);
	await settle(() => document.querySelector('[role="dialog"]'));
	const dialog = document.querySelector('[role="dialog"]');
	const inputs = [...dialog.querySelectorAll("input")];
	assert.ok(inputs.length >= 2);
	const setInput = async (input, value) => {
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				window.HTMLInputElement.prototype,
				"value",
			).set.call(input, value);
			input.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
	};
	await setInput(inputs[0], "Authorization");
	await setInput(inputs[1], "test-secret-value");
	await click(byText("Save and test", dialog));
	await settle(
		() =>
			!document.querySelector('[role="dialog"]') &&
			configured("acme-key-recovery").textContent.includes("Connected"),
	);
	assert.equal(
		configured("acme-key-recovery").querySelector('[role="alert"]'),
		null,
		"saving a key must clear the stale oauth_unsupported failure alert",
	);
});

test("Snowflake and Databricks tenant subdomains group under their brands while lookalikes stay standalone", () => {
	const provider = (url) =>
		pluginDirectory(expandedCatalogue, [remote("custom-name", url)]).find(
			(entry) => entry.servers?.length,
		)?.plugin.id;
	for (const [url, expected] of [
		["https://acme.snowflakecomputing.com/mcp", "snowflake"],
		["https://org.us-east-1.snowflakecomputing.com/mcp", "snowflake"],
		["https://dbc-1234.cloud.databricks.com/mcp", "databricks"],
		["https://adb-5678.azuredatabricks.net/mcp", "databricks"],
		["https://9012.gcp.databricks.com/mcp", "databricks"],
	]) {
		assert.equal(provider(url), expected, url);
	}
	for (const bad of [
		"https://snowflakecomputing.com/mcp",
		"https://evil-snowflakecomputing.com/mcp",
		"https://acme.snowflakecomputing.com.evil.com/mcp",
		"https://evil..snowflakecomputing.com/mcp",
		"https://cloud.databricks.com/mcp",
		"https://evil-cloud.databricks.com/mcp",
		"https://azuredatabricks.net/mcp",
		"https://evil-azuredatabricks.net/mcp",
		"https://gcp.databricks.com/mcp",
		"https://evil-gcp.databricks.com/mcp",
	]) {
		assert.equal(provider(bad), undefined, bad);
	}
});

test("configured MCP plugins keep their descriptions while hiding unconfigured setup notes and buttons", async (t) => {
	const servers = [
		remote("minerva", "https://mcp.gominerva.com/mcp", {
			status: "connected",
			status_basis: "live",
			tool_count: 14,
			tool_count_basis: "live",
		}),
		remote("slack", "https://mcp.slack.com/mcp", {
			status: "connected",
			status_basis: "live",
			tool_count: 18,
			tool_count_basis: "live",
		}),
		remote("linear", "https://mcp.linear.app/mcp", {
			status: "connected",
			status_basis: "live",
			tool_count: 12,
			tool_count_basis: "live",
		}),
		remote("notion", "https://mcp.notion.com/mcp", {
			status: "connected",
			status_basis: "live",
			tool_count: 9,
			tool_count_basis: "live",
		}),
	];
	await mount(t, { servers, features: guidedFeatures });
	await settle(
		() =>
			configured("minerva") &&
			configured("slack") &&
			configured("linear") &&
			configured("notion"),
	);

	// Connected MCP rows render their concise descriptions and suppress unconfigured actions/caveats.
	assert.equal(
		row("minerva").querySelector("p")?.textContent,
		"Compliance operating system for AML and fraud risk detection and prevention.",
	);
	assert.equal(row("minerva").querySelector("button"), null);

	const slackParagraphs = [...row("slack").querySelectorAll("p")].map(
		(el) => el.textContent,
	);
	assert.deepEqual(slackParagraphs, [
		"Search channels, read threads, and post updates in Slack.",
	]);
	assert.equal(row("slack").querySelector("button"), null);
	assert.ok(
		!row("slack").textContent.includes(
			bundledCatalogues.en["ui.plugins.provider_setup_note"],
		),
		"connected Slack row must not render unconfigured provider_setup_note",
	);

	assert.equal(
		row("linear").querySelector("p")?.textContent,
		bundledCatalogues.en["ui.plugins.descriptions.linear"],
	);
	assert.equal(
		row("notion").querySelector("p")?.textContent,
		bundledCatalogues.en["ui.plugins.descriptions.notion"],
	);

	// Unconfigured HubSpot still keeps both its concise product description and provider_setup_note.
	const hubspotParagraphs = [...row("hubspot").querySelectorAll("p")].map(
		(el) => el.textContent,
	);
	assert.deepEqual(hubspotParagraphs, [
		"Search and update HubSpot CRM contacts, companies, and deals.",
		bundledCatalogues.en["ui.plugins.provider_setup_note"],
	]);

	// Searching by AML or fraud alias matches Minerva.
	await enterQuery("aml");
	assert.deepEqual(ids(), ["minerva"]);
	await enterQuery("fraud");
	assert.deepEqual(ids(), ["minerva"]);
	await enterQuery("");
});

test("every curated desktop plugin description is concise, single-sentence, and non-placeholder", () => {
	const entries = Object.entries(bundledCatalogues.en).filter(([key]) =>
		key.startsWith("ui.plugins.descriptions."),
	);
	assert.equal(entries.length, 46);
	for (const [key, value] of entries) {
		assert.equal(typeof value, "string", key);
		const trimmed = value.trim();
		assert.ok(trimmed.length > 0, `${key}: empty description`);
		assert.ok(
			trimmed.length <= 90,
			`${key}: too long (${trimmed.length} chars): ${trimmed}`,
		);
		assert.ok(trimmed.endsWith("."), `${key}: must end with a period`);
		assert.ok(!trimmed.includes("\n"), `${key}: must be a single line`);
		assert.ok(
			!trimmed.slice(0, -1).includes(". "),
			`${key}: must be a single sentence`,
		);
		assert.ok(
			!trimmed.startsWith("Setup instructions for "),
			`${key}: placeholder setup-instructions prefix`,
		);
		assert.ok(
			!trimmed.startsWith("Documentation for "),
			`${key}: placeholder documentation prefix`,
		);
	}
});

test("Pergamon renders distinct packaged light/dark logos and groups official prod/QA endpoints only", async (t) => {
	const provider = (server) =>
		pluginDirectory(expandedCatalogue, [server]).find(
			(entry) => entry.servers?.length,
		)?.plugin.id;

	for (const server of [
		remote("pergamon", "https://mcp.pergamonhq.com/mcp"),
		remote("pergamon-readonly", "https://mcp.pergamonhq.com/mcp/readonly"),
		remote("pergamon-qa", "https://mcp.qa.pergamonhq.com/mcp"),
		remote("custom-alias", "https://mcp.qa.pergamonhq.com/mcp"),
		local("pergamon"),
		local("Pergamon_QA"),
		local("pergamon-mcp"),
	]) {
		assert.equal(
			provider(server),
			"pergamon",
			server.endpoint.url ?? server.name,
		);
	}
	for (const server of [
		local("pergamon-private"),
		remote("pergamon", "https://mcp.pergamonhq.com.invalid/mcp"),
		remote("pergamon", "https://mcp.linear.app/mcp"),
		remote("pergamon", "http://mcp.pergamonhq.com/mcp"),
		remote("pergamon", "https://user@mcp.pergamonhq.com/mcp"),
	]) {
		assert.equal(
			provider(server),
			undefined,
			server.endpoint.url ?? server.name,
		);
	}

	const expectedFiles = ["pergamon-on-light.png", "pergamon-on-dark.png"];
	const expectedDigests = [
		"2eb20eca465d24df1e78e3758b666fc8589d3f0922910c9fc694d3ec4898522c",
		"d3ce7739dbb02baebe9eca1da9207329a23ed89979a41d32d9cba7f962efd07a",
	];
	await mount(t, { rows: expandedCatalogue });
	const initialTheme = useUiPreferencesStore.getState().themeName;
	t.after(() => useUiPreferencesStore.getState().setTheme(initialTheme));
	await settle(() => row("pergamon"));

	for (const [index, theme] of [
		"localOperatorLight",
		"localOperatorDark",
	].entries()) {
		await act(async () => useUiPreferencesStore.getState().setTheme(theme));
		const tile = row("pergamon");
		assertDiscoveryOnly(tile);
		const slot = mark(tile);
		const img = slot.querySelector("img");
		assert.ok(img, `pergamon/${theme}: missing image`);
		const png = readFileSync(
			new URL(
				`../src/renderer/src/assets/plugin-logos/${expectedFiles[index]}`,
				import.meta.url,
			),
		);
		assert.equal(
			png.subarray(0, 8).toString("hex"),
			"89504e470d0a1a0a",
			expectedFiles[index],
		);
		assert.equal(
			createHash("sha256").update(png).digest("hex"),
			expectedDigests[index],
			theme,
		);
		assert.equal(
			img.getAttribute("src"),
			`data:image/png;base64,${png.toString("base64")}`,
			`pergamon/${theme}: expected ${expectedFiles[index]}`,
		);
		assert.equal(img.width, 24);
		assert.equal(img.height, 24);
	}
	assert.notEqual(expectedDigests[0], expectedDigests[1]);
});
