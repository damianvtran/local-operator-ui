import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
/*
 * jsdom's own event and DOM constructors are FORCED onto the global. Node defines
 * `Event` and `CustomEvent` itself, and Radix's DismissableLayer builds a
 * CustomEvent from whichever class is global, which jsdom's `dispatchEvent` then
 * refuses ("parameter 1 is not of type 'Event'") inside the commit phase. The
 * recipe is the one `monitor-cancel-dialog.test.mjs` already uses.
 */
const FORCE_FROM_JSDOM = [
	"Event",
	"CustomEvent",
	"UIEvent",
	"MouseEvent",
	"PointerEvent",
	"KeyboardEvent",
	"FocusEvent",
	"InputEvent",
	"CompositionEvent",
	"HTMLElement",
	"Element",
	"Node",
	"DocumentFragment",
	"Range",
	"Selection",
	"DOMRect",
	"DOMRectReadOnly",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
];
for (const key of Object.getOwnPropertyNames(dom.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis && !FORCE_FROM_JSDOM.includes(key)) continue;
	try {
		globalThis[key] = dom.window[key];
	} catch {
		// Accessors that refuse to be read out of context are not needed here.
	}
}
for (const key of ["window", "document", "navigator"]) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value: dom.window[key],
	});
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
dom.window.matchMedia = () => ({
	matches: false,
	addEventListener() {},
	removeEventListener() {},
	addListener() {},
	removeListener() {},
});
globalThis.ResizeObserver = dom.window.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
dom.window.Element.prototype.scrollIntoView = () => {};
globalThis.__providerAuthCalls = 0;

const require = createRequire(import.meta.url);
const { createRoot } = require("react-dom/client");
const { QueryClient, QueryClientProvider } = require("@tanstack/react-query");
const { outputFiles } = await build({
	stdin: {
		contents: `
			export { InlineUiHost } from "./src/renderer/src/features/chat/canonical/inline-ui-host";
			export { InlineUiProvider } from "./src/renderer/src/features/chat/canonical/inline-ui-context";
			export { InlineProviderLoginHostProvider } from "./src/renderer/src/features/chat/canonical/inline-provider-login-host-context";
			export { InlineProviderLoginHost } from "./src/renderer/src/features/chat/canonical/inline-provider-login-host";
			export { InlineProviderLoginPlaceholder } from "./src/renderer/src/features/chat/canonical/inline-provider-login-placeholder";
			export { IntegrationSignInDialog } from "./src/renderer/src/features/settings/components/integrations/integration-sign-in-dialog";
			export { InlineProviderLoginSettingsFallback } from "./src/renderer/src/features/chat/canonical/inline-provider-login-settings-fallback";
			export { useSettingsDialogStore } from "./src/renderer/src/features/settings/settings-dialog-store";
			export { ProviderDetail } from "./src/renderer/src/features/providers/provider-detail";
			export { resolveModelProviderLogin } from "./src/renderer/src/features/chat/canonical/inline-provider-login-census";
			export { resetSignInSessions } from "./src/renderer/src/features/providers/sign-in-sessions";
			export { resetSignInRegistry } from "./src/renderer/src/features/providers/sign-in-flow";
			export { t } from "./src/i18n/messages";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "cjs",
	platform: "node",
	packages: "external",
	write: false,
	jsx: "automatic",
	tsconfig: "tsconfig.web.json",
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
		"@assets": `${process.cwd()}/src/renderer/src/assets`,
	},
	loader: { ".css": "empty", ".png": "dataurl", ".svg": "text" },
	define: { "import.meta.env": "{}" },
	logLevel: "silent",
});
const loaded = { exports: {} };
new Function("require", "module", "exports", outputFiles[0].text)(
	require,
	loaded,
	loaded.exports,
);
const m = loaded.exports;
const h = React.createElement;
const value = {
	type: "provider-login",
	target: { kind: "model_provider", id: "synthetic-provider" },
};

/*
 * The trusted host is INJECTED by the app shell, so the gate is exercised with a
 * stand-in supplied through the same context. A press is the only thing that
 * counts as an auth call; render, replay and remount must never reach it.
 */
function StubHost({ value: card }) {
	return h("button", {
		"data-provider-adapter": card.target.id,
		onClick: () => {
			globalThis.__providerAuthCalls += 1;
		},
	});
}
const withHost = (Host, ...children) =>
	h(m.InlineProviderLoginHostProvider, { value: Host }, ...children);
const gated = (enabled, Host = StubHost) =>
	withHost(
		Host,
		h(
			m.InlineUiProvider,
			{ providerLoginEnabled: enabled },
			h(m.InlineUiHost, { value }),
		),
	);

after(() => dom.window.close());

test("provider adapter is absent by default and independently gated by ambient context", () => {
	// No flag, no provider: nothing renders, even with a host available.
	assert.equal(renderToStaticMarkup(h(m.InlineUiHost, { value })), "");
	assert.equal(
		renderToStaticMarkup(withHost(StubHost, h(m.InlineUiHost, { value }))),
		"",
	);
	assert.equal(renderToStaticMarkup(gated(false)), "");
	const enabled = renderToStaticMarkup(gated(true));
	assert.ok(
		enabled.includes(`data-provider-adapter="${value.target.id}"`),
		"the injected host renders when the capability is negotiated",
	);
	assert.equal(renderToStaticMarkup(gated(true)), enabled, "replay is stable");
	assert.equal(renderToStaticMarkup(gated(false)), "", "revocation removes it");
	assert.equal(
		globalThis.__providerAuthCalls,
		0,
		"negotiation, render, and replay never resolve a provider or start auth",
	);
});

test("a negotiated card with no injected host shows only the localized Settings destination", () => {
	for (const card of [
		value,
		{ type: "provider-login", target: { kind: "mcp_plugin", id: "notion" } },
	]) {
		const markup = renderToStaticMarkup(
			h(
				m.InlineUiProvider,
				{ providerLoginEnabled: true },
				h(m.InlineUiHost, { value: card }),
			),
		);
		assert.ok(
			markup.includes(`data-provider-login-fallback="${card.target.kind}"`),
		);
		assert.ok(markup.includes(m.t("ui.chat.voice.open_settings")));
		assert.equal(markup.includes("data-provider-adapter"), false);
	}
	assert.equal(globalThis.__providerAuthCalls, 0);
});

test("a lazily loaded host suspends locally, then renders without any auth call", async () => {
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const LazyHost = React.lazy(() => gate.then(() => ({ default: StubHost })));
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			h(
				"div",
				null,
				h("p", { "data-sibling": "" }, "transcript row"),
				gated(true, LazyHost),
			),
		);
	});
	assert.ok(
		host.querySelector("[data-sibling]"),
		"loading the host never replaces the surrounding transcript",
	);
	const placeholder = host.querySelector("[data-provider-login-placeholder]");
	assert.ok(
		placeholder,
		"D3: Suspense renders the fixed-height placeholder frame instead of null",
	);
	assert.equal(placeholder.getAttribute("aria-busy"), "true");
	assert.ok(placeholder.className.includes("min-h-[96px]"));
	assert.equal(host.querySelector("[data-provider-adapter]"), null);
	assert.equal(host.querySelector("[data-provider-login-fallback]"), null);
	await act(async () => {
		release();
		await gate;
	});
	assert.equal(host.querySelector("[data-provider-login-placeholder]"), null);
	assert.ok(host.querySelector("[data-provider-adapter]"));
	assert.equal(globalThis.__providerAuthCalls, 0);
	await act(async () => root.unmount());
	host.remove();
});

test("a host that fails to load or render degrades to the Settings destination", async () => {
	const failures = [
		React.lazy(() => Promise.reject(new Error("chunk replaced by an update"))),
		function Throws() {
			throw new Error("host render fault");
		},
	];
	// React and the local boundary both log a caught render error.
	const logged = console.error;
	console.error = () => {};
	try {
		for (const Failing of failures) {
			const host = document.createElement("div");
			document.body.append(host);
			const root = createRoot(host);
			await act(async () => {
				root.render(
					h(
						"div",
						null,
						h("p", { "data-sibling": "" }, "transcript row"),
						gated(true, Failing),
					),
				);
			});
			assert.ok(host.querySelector("[data-sibling]"));
			assert.ok(
				host.querySelector(
					`[data-provider-login-fallback="${value.target.kind}"]`,
				),
			);
			assert.equal(host.querySelector("[data-provider-adapter]"), null);
			await act(async () => root.unmount());
			host.remove();
		}

		// Boundary resets in place when target.id or target.kind changes.
		function FailsForOneTarget({ value: card }) {
			if (
				card.target.kind === "model_provider" &&
				card.target.id === "broken-provider"
			) {
				throw new Error("broken target render fault");
			}
			return h(StubHost, { value: card });
		}
		const renderCard = (card) =>
			withHost(
				FailsForOneTarget,
				h(
					m.InlineUiProvider,
					{ providerLoginEnabled: true },
					h(m.InlineUiHost, { value: card }),
				),
			);
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () => {
				root.render(
					renderCard({
						type: "provider-login",
						target: { kind: "model_provider", id: "broken-provider" },
					}),
				);
			});
			assert.ok(
				host.querySelector('[data-provider-login-fallback="model_provider"]'),
				"faulty target degrades to Settings fallback",
			);
			assert.equal(host.querySelector("[data-provider-adapter]"), null);

			await act(async () => {
				root.render(
					renderCard({
						type: "provider-login",
						target: { kind: "model_provider", id: "healthy-provider" },
					}),
				);
			});
			assert.equal(host.querySelector("[data-provider-login-fallback]"), null);
			assert.ok(
				host.querySelector('[data-provider-adapter="healthy-provider"]'),
				"changing target.id resets the error boundary in place",
			);

			await act(async () => {
				root.render(
					renderCard({
						type: "provider-login",
						target: { kind: "model_provider", id: "broken-provider" },
					}),
				);
			});
			assert.ok(
				host.querySelector('[data-provider-login-fallback="model_provider"]'),
			);

			await act(async () => {
				root.render(
					renderCard({
						type: "provider-login",
						target: { kind: "mcp_plugin", id: "broken-provider" },
					}),
				);
			});
			assert.equal(host.querySelector("[data-provider-login-fallback]"), null);
			assert.ok(
				host.querySelector('[data-provider-adapter="broken-provider"]'),
				"changing target.kind with the same id also resets the boundary",
			);
		} finally {
			await act(async () => root.unmount());
			host.remove();
		}
	} finally {
		console.error = logged;
	}
	assert.equal(globalThis.__providerAuthCalls, 0);
});

test("unknown targets render only localized non-auth Settings fallbacks with descendant container query and landmarks (D1/m1/D8)", async () => {
	for (const [kind, labelKey, descriptionKey] of [
		[
			"model_provider",
			"ui.settings.navigation.settings_dialog.panel.models.label",
			"ui.settings.navigation.settings_dialog.panel.models.description",
		],
		[
			"mcp_plugin",
			"ui.settings.navigation.settings_sidebar.integrations",
			"ui.plugins.intro",
		],
	]) {
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () => {
				root.render(h(m.InlineProviderLoginSettingsFallback, { kind }));
			});
			const section = host.querySelector(
				`section[data-provider-login-fallback="${kind}"]`,
			);
			assert.ok(section);
			assert.equal(
				section.getAttribute("data-lo-inline-ui"),
				"provider-login",
				"D8: fallback carries the inline-ui marker",
			);
			assert.ok(section.className.includes("@container/providerlogin"));
			assert.equal(
				section.className.includes("@min-[400px]/providerlogin:flex-row"),
				false,
				"D1: container query variant must not sit on the container itself",
			);
			assert.ok(
				section.firstElementChild.className.includes(
					"@min-[400px]/providerlogin:flex-row",
				),
				"D1: responsive row switch sits on the inner descendant wrapper",
			);
			const heading = section.querySelector("h3");
			const description = section.querySelector("p");
			assert.ok(heading.id);
			assert.ok(description.id);
			assert.equal(section.getAttribute("aria-labelledby"), heading.id);
			assert.equal(section.getAttribute("aria-describedby"), description.id);
			const actionCell = section.querySelector("[data-provider-login-action]");
			assert.ok(actionCell);
			assert.ok(actionCell.className.includes("self-start"));
			assert.ok(actionCell.className.includes("ps-11"));
			assert.ok(section.textContent.includes(m.t(labelKey)));
			assert.ok(section.textContent.includes(m.t(descriptionKey)));
			assert.ok(
				section.textContent.includes(m.t("ui.chat.voice.open_settings")),
			);
			assert.equal(section.textContent.includes("Synthetic provider"), false);
		} finally {
			await act(async () => root.unmount());
			host.remove();
		}
	}
	assert.equal(globalThis.__providerAuthCalls, 0);
});

test("negotiated gate replay and remount cause zero auth calls before a press", async () => {
	const mount = async () => {
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		await act(async () => {
			root.render(gated(true));
		});
		return { host, root };
	};
	const first = await mount();
	const replay = await mount();
	assert.equal(globalThis.__providerAuthCalls, 0);
	await act(async () => first.root.unmount());
	await act(async () => replay.root.unmount());
	first.host.remove();
	replay.host.remove();
	const remounted = await mount();
	assert.equal(globalThis.__providerAuthCalls, 0);
	const button = remounted.host.querySelector("[data-provider-adapter]");
	await act(async () => button.click());
	assert.equal(globalThis.__providerAuthCalls, 1);
	await act(async () => remounted.root.unmount());
	remounted.host.remove();
});

test("reauth intent opens confirmation with zero grant calls until Replace is pressed", async () => {
	let starts = 0;
	const closes = [];
	const mount = async () => {
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		await act(async () => {
			root.render(
				h(m.IntegrationSignInDialog, {
					name: "Synthetic MCP",
					keyRoute: false,
					phase: { kind: "confirm_reauth" },
					onStart: () => {
						starts += 1;
					},
					onCancel: () => {},
					onOpenLink: () => {},
					onClose: (outcome) => closes.push(outcome),
				}),
			);
		});
		return { host, root };
	};
	const button = (label) =>
		[...document.querySelectorAll("button")].find(
			(candidate) => candidate.textContent === label,
		);
	const first = await mount();
	assert.equal(starts, 0);
	assert.ok(button(m.t("ui.chat.run_details.mcp_auth.replace_grant")));
	await act(async () =>
		button(
			m.t("ui.settings.integrations.integration_sign_in_dialog.close"),
		).click(),
	);
	assert.equal(starts, 0);
	assert.deepEqual(closes, ["dismissed"]);
	await act(async () => first.root.unmount());
	first.host.remove();

	const remounted = await mount();
	assert.equal(starts, 0, "remount must not replay reauth");
	await act(async () =>
		button(m.t("ui.chat.run_details.mcp_auth.replace_grant")).click(),
	);
	assert.equal(starts, 1);
	await act(async () => remounted.root.unmount());
	remounted.host.remove();
});

const ok = (result) => ({ status: 200, body: { result } });
const waitFor = async (predicate, label, timeoutMs = 4000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const found = predicate();
		if (found) return found;
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 15));
		});
	}
	throw new Error(`Timed out waiting for ${label}`);
};

const syntheticProvider = (overrides = {}) => ({
	id: "synthetic-provider",
	storage_id: "synthetic-storage",
	name: "Synthetic (Browser)",
	brand: "Synthetic",
	state: "needs_login",
	local: false,
	credential_optional: false,
	has_credential: false,
	configured: false,
	auth_methods: [
		{
			id: "synthetic-auth-id",
			method_id: "synthetic-browser",
			kind: "browser",
			label: "Browser",
			requires_secret_input: false,
			paste_fallback: false,
		},
	],
	...overrides,
});

const syntheticPlugin = (overrides = {}) => ({
	id: "notion",
	name: "Notion",
	kind: "mcp",
	description: "Synthetic plugin",
	installed: true,
	enabled: true,
	server_name: "notion-main",
	setup_action: "oauth",
	docs_url: null,
	...overrides,
});

const syntheticIntegration = (overrides = {}) => ({
	id: "notion-main",
	name: "notion-main",
	scope: "global",
	project_cwd: null,
	source: {
		kind: "local-operator",
		path: "/synthetic/mcp.json",
		editable: true,
		owned_scope: "global",
	},
	transport: "remote_url",
	endpoint: {
		command: null,
		url: "https://mcp.notion.com/mcp",
		endpoint_redacted: false,
	},
	status: "needs_sign_in",
	status_reason: null,
	status_observed_at: null,
	status_basis: "stored",
	auth: { kind: "oauth", signed_in: false, secret_refs: [] },
	tool_count: null,
	tool_count_basis: null,
	actions: ["test", "sign_in", "remove"],
	credential_state: "needs_operator_login",
	credential_reason: "",
	...overrides,
});

test("D3/D4/M1/m3: ModelProviderLoginAdapter reserves placeholder, runs browser sign-in directly in chat with method.id, retries after failure, and re-auths stale after prior success", async () => {
	m.resetSignInSessions();
	m.resetSignInRegistry();
	m.useSettingsDialogStore.setState({
		open: false,
		panel: "models",
		request: null,
	});

	const started = [];
	const providersGate = Promise.withResolvers();
	let currentProviders = [syntheticProvider()];
	let attempt = 0;
	let opStates = [];

	dom.window.api = {
		desktop: {
			request: async (request) => {
				switch (request.op) {
					case "capabilities":
						return ok({
							desktop_contract: 1,
							desktop_available: true,
							desktop_auth: "bearer",
							features: { auth: 1, config: 1, tunnel: 1 },
						});
					case "accounts.list":
						return ok({
							accounts: [],
							radient_login: { state: "ok", credential_id: 1 },
						});
					case "providers.list":
						await providersGate.promise;
						return ok({ providers: currentProviders });
					case "config.get":
						return ok({
							version: 1,
							metadata: {},
							values: { hosting: "openai", model: "gpt-5" },
						});
					case "auth.start": {
						started.push(request.provider);
						attempt += 1;
						const nextState = opStates.shift() ?? "succeeded";
						return ok({
							id: `op-${attempt}`,
							provider: request.provider,
							state: nextState,
							message:
								nextState === "failed"
									? "Provider refused."
									: "Sign-in complete.",
							auth_url:
								nextState === "waiting"
									? "https://synthetic.example.test/oauth"
									: null,
							instructions: null,
							input_required: false,
							prompt_id: null,
							expires_in: 300,
						});
					}
					case "auth.status": {
						const nextState = opStates.shift() ?? "succeeded";
						return ok({
							id: request.id,
							provider: "synthetic-auth-id",
							state: nextState,
							message:
								nextState === "failed"
									? "Provider refused."
									: "Sign-in complete.",
							auth_url: "https://synthetic.example.test/oauth",
							instructions: null,
							input_required: false,
							prompt_id: null,
							expires_in: 300,
						});
					}
					case "auth.cancel":
						return ok({ id: request.id, state: "cancelled" });
					default:
						return ok(null);
				}
			},
			openAuthorization: async () => ({ opened: true }),
		},
	};

	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { gcTime: 0 },
		},
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(
						m.InlineUiProvider,
						{ providerLoginEnabled: true },
						h(m.InlineProviderLoginHost, { value }),
					),
				),
			);
		});
		// D3: pending census query renders placeholder instead of null.
		assert.ok(
			host.querySelector('[data-provider-login-placeholder][aria-busy="true"]'),
			"D3: pending providers.list shows placeholder frame",
		);
		assert.equal(started.length, 0);

		providersGate.resolve();
		const signInBtn = await waitFor(
			() => host.querySelector("button"),
			"model provider Sign in button",
		);
		assert.equal(started.length, 0, "render never starts auth");

		// Attempt 1: fails -> settled state.
		opStates = ["failed"];
		await act(async () => {
			signInBtn.click();
		});
		await waitFor(() => started.length === 1, "first auth.start");
		assert.deepEqual(
			started,
			["synthetic-auth-id"],
			"m3: auth.start receives method.id, not chooser method_id",
		);
		assert.equal(
			m.useSettingsDialogStore.getState().open,
			false,
			"D4: browser sign-in executes directly in chat with zero Settings detour",
		);

		// Attempt 2 (M1): retry after failure from settled state -> succeeds -> Connected.
		opStates = ["succeeded"];
		const retryBtn = await waitFor(() => {
			const btn = host.querySelector("button");
			return btn && !btn.disabled ? btn : null;
		}, "re-enabled Sign in button after failure");
		currentProviders = [
			syntheticProvider({ state: "logged_in", has_credential: true }),
		];
		await act(async () => {
			retryBtn.click();
		});
		await waitFor(
			() =>
				started.length === 2 &&
				host
					.querySelector('[data-lo-inline-ui="provider-login"]')
					?.getAttribute("data-provider-login-status") === "connected",
			"M1 retry succeeded and card flipped to Connected",
		);
		assert.equal(host.querySelector("button"), null);

		// Attempt 3 (M1): provider becomes stale while session is still settled (succeeded).
		currentProviders = [
			syntheticProvider({
				state: "needs_login",
				has_credential: true,
				sign_in_required: true,
			}),
		];
		await act(async () => {
			await client.invalidateQueries({
				queryKey: ["desktop", "auth", "providers"],
			});
		});
		const reauthBtn = await waitFor(
			() => host.querySelector("button"),
			"stale Sign in again button",
		);
		assert.equal(
			reauthBtn.textContent,
			m.t("ui.providers.provider_detail.sign_in_again"),
		);
		opStates = ["succeeded"];
		await act(async () => {
			reauthBtn.click();
		});
		await waitFor(
			() => started.length === 3,
			"M1 stale re-auth starts cleanly after prior succeeded login",
		);
		assert.equal(m.useSettingsDialogStore.getState().open, false);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		await client.cancelQueries();
		client.clear();
		m.resetSignInSessions();
		m.resetSignInRegistry();
		dom.window.api = undefined;
	}
});

test("M1/m3: ProviderDetail nonced autoStart retries from settled state using method.id and never replays on remount", async () => {
	m.resetSignInSessions();
	m.resetSignInRegistry();
	const started = [];
	dom.window.api = {
		desktop: {
			request: async (request) => {
				switch (request.op) {
					case "capabilities":
						return ok({
							desktop_contract: 1,
							desktop_available: true,
							desktop_auth: "bearer",
							features: { auth: 1, config: 1, tunnel: 1 },
						});
					case "accounts.list":
						return ok({
							accounts: [],
							radient_login: { state: "ok", credential_id: 1 },
						});
					case "config.get":
						return ok({
							version: 1,
							metadata: {},
							values: { hosting: "openai", model: "gpt-5" },
						});
					case "auth.start":
						started.push(request.provider);
						return ok({
							id: `detail-op-${started.length}`,
							provider: request.provider,
							state: started.length === 1 ? "failed" : "succeeded",
							message:
								started.length === 1 ? "Sign-in failed." : "Sign-in complete.",
							auth_url: null,
							instructions: null,
							input_required: false,
							prompt_id: null,
							expires_in: 300,
						});
					default:
						return ok(null);
				}
			},
			openAuthorization: async () => ({ opened: true }),
		},
	};
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { gcTime: 0 },
		},
	});
	const row = syntheticProvider();
	const res = m.resolveModelProviderLogin(
		"synthetic-provider",
		[row],
		"working",
	);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const renderDetail = (props) =>
		act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(m.ProviderDetail, { provider: row, ...props }),
				),
			);
		});
	try {
		// Nonce 101 fails -> session settles.
		await renderDetail({
			key: "m1",
			autoStart: true,
			autoStartMethodId: res.action.methodId,
			autoStartIdentity: res.identity,
			autoStartNonce: 101,
		});
		await waitFor(() => started.length === 1, "first nonced autoStart");
		assert.deepEqual(started, ["synthetic-auth-id"]);

		// Remount with SAME nonce 101 must NOT replay.
		await renderDetail({
			key: "m2",
			autoStart: true,
			autoStartMethodId: res.action.methodId,
			autoStartIdentity: res.identity,
			autoStartNonce: 101,
		});
		assert.equal(started.length, 1, "same nonce never replays on remount");

		// New deliberate nonce 102 retries cleanly from `settled` state!
		await renderDetail({
			key: "m3",
			autoStart: true,
			autoStartMethodId: res.action.methodId,
			autoStartIdentity: res.identity,
			autoStartNonce: 102,
		});
		await waitFor(() => started.length === 2, "M1 second nonced retry");
		assert.deepEqual(started, ["synthetic-auth-id", "synthetic-auth-id"]);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		await client.cancelQueries();
		client.clear();
		m.resetSignInSessions();
		m.resetSignInRegistry();
		dom.window.api = undefined;
	}
});

test("D3/D4/M2/m4/D9: McpPluginLoginAdapter installs & logs in directly in chat, keeps dialogs alive across connecting, confirms reauth with zero nested Settings modal, and guards status/route", async () => {
	m.useSettingsDialogStore.setState({
		open: false,
		panel: "integrations",
		request: null,
	});
	const installs = [];
	const controls = [];
	const catalogGate = Promise.withResolvers();
	let plugins = [syntheticPlugin({ installed: false, server_name: null })];
	let catalogDoc = { cwd: null, servers: [], operations: [] };

	dom.window.api = {
		desktop: {
			request: async (request) => {
				switch (request.op) {
					case "capabilities":
						return ok({
							desktop_contract: 1,
							desktop_available: true,
							desktop_auth: "bearer",
							features: { plugins: 1, mcp_catalog: 1 },
						});
					case "plugins.list":
						await catalogGate.promise;
						return ok({ data: { items: plugins } });
					case "plugins.install":
						installs.push(request.id);
						plugins = [syntheticPlugin()];
						catalogDoc = {
							cwd: null,
							servers: [syntheticIntegration()],
							operations: [],
						};
						return ok({ data: { items: plugins } });
					case "mcp.catalog":
						await catalogGate.promise;
						return ok({ data: catalogDoc });
					case "mcp.catalog.control": {
						controls.push(request.control);
						const opId = `mcp-op-${controls.length}`;
						const action = request.control.action;
						if (action === "login" || action === "reauth") {
							const op = {
								id: opId,
								name: request.control.name,
								action,
								status: "running",
								browser_opened: false,
								authorization_url: "https://mcp.notion.com/oauth/start",
								created_at: controls.length,
								credential_removed: false,
							};
							// Immediately transition row to `connecting` and strip login/reauth
							// from actions — reproducing M2!
							catalogDoc = {
								cwd: null,
								servers: [
									syntheticIntegration({
										status: "connecting",
										actions: ["test", "remove"],
										auth: {
											kind: "oauth",
											signed_in: action === "reauth",
											secret_refs: [],
										},
										credential_state:
											action === "reauth" ? "expired" : "needs_operator_login",
									}),
								],
								operations: [op],
							};
							return ok({ data: { ...catalogDoc, operation: op } });
						}
						return ok({ data: catalogDoc });
					}
					default:
						return ok(null);
				}
			},
		},
	};

	const findDocButton = (label) =>
		[...document.querySelectorAll("button")].find(
			(candidate) => candidate.textContent === label,
		);
	const mcpValue = {
		type: "provider-login",
		target: { kind: "mcp_plugin", id: "notion" },
	};
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { gcTime: 0 },
		},
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(
						m.InlineUiProvider,
						{ providerLoginEnabled: true },
						h(m.InlineProviderLoginHost, { value: mcpValue }),
					),
				),
			);
		});
		// D3: pending catalog/plugin queries render placeholder.
		assert.ok(
			host.querySelector('[data-provider-login-placeholder][aria-busy="true"]'),
			"D3: pending MCP queries show placeholder frame",
		);
		catalogGate.resolve();

		// D9 + D4: uninstalled plugin shows "Not connected" + "Install & sign in",
		// installs in place with zero Settings modal, then starts login directly!
		const installBtn = await waitFor(
			() => findDocButton(m.t("ui.plugins.install_and_sign_in")),
			"Install & sign in button",
		);
		assert.equal(
			host.querySelector("output")?.textContent,
			m.t("ui.settings.integrations.integration_model.not_connected"),
			"D9: uninstalled plugin displays Not connected",
		);
		await act(async () => {
			installBtn.click();
		});
		await waitFor(
			() => installs.length === 1 && controls.length === 1,
			"direct install followed by direct login",
		);
		assert.equal(controls[0].action, "login");
		assert.equal(
			m.useSettingsDialogStore.getState().open,
			false,
			"D4: install + login stays directly in chat without opening Settings",
		);
		// M2: browser_opened === false opened the single-layer fallback dialog AND
		// survived row.status -> "connecting"!
		await waitFor(
			() =>
				document.body.textContent.includes(
					"https://mcp.notion.com/oauth/start",
				),
			"M2: fallback sign-in dialog survives row.status -> connecting",
		);

		// Complete login -> dialog auto-closes and card turns Connected!
		catalogDoc = {
			cwd: null,
			servers: [
				syntheticIntegration({
					status: "connected",
					status_basis: "probe",
					auth: { kind: "oauth", signed_in: true, secret_refs: [] },
					actions: ["test", "reauth", "sign_out", "remove"],
					credential_state: "synced",
				}),
			],
			operations: [
				{
					id: "mcp-op-1",
					name: "notion-main",
					action: "login",
					status: "complete",
					created_at: 1,
					credential_removed: false,
				},
			],
		};
		await act(async () => {
			await client.invalidateQueries({
				queryKey: ["desktop", "mcp-catalog"],
			});
		});
		await waitFor(
			() =>
				!document.body.textContent.includes(
					"https://mcp.notion.com/oauth/start",
				) &&
				host
					.querySelector('[data-lo-inline-ui="provider-login"]')
					?.getAttribute("data-provider-login-status") === "connected",
			"auto-closed dialog and Connected card",
		);

		// m4: installed disconnected row with status="not_started" ("Ready") OR
		// status="connected" (tone="success") must show "Needs sign-in", never "Ready"/"Connected".
		for (const misleadingStatus of ["not_started", "connected"]) {
			catalogDoc = {
				cwd: null,
				servers: [
					syntheticIntegration({
						status: misleadingStatus,
						status_basis: misleadingStatus === "connected" ? "probe" : "stored",
						auth: { kind: "oauth", signed_in: false, secret_refs: [] },
						actions: ["test", "sign_in", "remove"],
						credential_state: "needs_operator_login",
					}),
				],
				operations: [],
			};
			await act(async () => {
				await client.invalidateQueries({
					queryKey: ["desktop", "mcp-catalog"],
				});
			});
			await waitFor(
				() =>
					host.querySelector("output")?.textContent ===
					m.t("ui.settings.integrations.integration_model.needs_sign_in"),
				`m4: disconnected row with status=${misleadingStatus} shows Needs sign-in`,
			);
		}

		// D4 + M2 (stale reauth): opens single-layer confirm_reauth dialog directly
		// over chat (zero Settings modal!), zero control calls before Replace grant,
		// and survives status -> connecting after Replace grant!
		catalogDoc = {
			cwd: null,
			servers: [
				syntheticIntegration({
					status: "connected",
					status_basis: "probe",
					auth: { kind: "oauth", signed_in: true, secret_refs: [] },
					actions: ["test", "reauth", "sign_out", "remove"],
					credential_state: "expired",
				}),
			],
			operations: [],
		};
		await act(async () => {
			await client.invalidateQueries({
				queryKey: ["desktop", "mcp-catalog"],
			});
		});
		const reauthBtn = await waitFor(
			() =>
				findDocButton(
					m.t("ui.settings.integrations.integration_model.sign_in_again"),
				),
			"stale MCP Sign in again button",
		);
		await act(async () => {
			reauthBtn.click();
		});
		const replaceBtn = await waitFor(
			() => findDocButton(m.t("ui.chat.run_details.mcp_auth.replace_grant")),
			"single-layer Replace grant confirmation button",
		);
		assert.equal(
			m.useSettingsDialogStore.getState().open,
			false,
			"D4: zero nested Settings modal under reauth confirm dialog",
		);
		assert.equal(controls.length, 1, "zero control calls before Replace grant");

		await act(async () => {
			replaceBtn.click();
		});
		await waitFor(() => controls.length === 2, "reauth control after confirm");
		assert.equal(controls[1].action, "reauth");
		await waitFor(
			() =>
				document.body.textContent.includes(
					"https://mcp.notion.com/oauth/start",
				),
			"M2: post-confirm reauth dialog survives row.status -> connecting",
		);

		// Complete reauth -> dialog auto-closes.
		catalogDoc = {
			cwd: null,
			servers: [
				syntheticIntegration({
					status: "connected",
					status_basis: "probe",
					auth: { kind: "oauth", signed_in: true, secret_refs: [] },
					actions: ["test", "reauth", "sign_out", "remove"],
					credential_state: "synced",
				}),
			],
			operations: [
				{
					id: "mcp-op-2",
					name: "notion-main",
					action: "reauth",
					status: "complete",
					created_at: 2,
					credential_removed: false,
				},
			],
		};
		await act(async () => {
			await client.invalidateQueries({
				queryKey: ["desktop", "mcp-catalog"],
			});
		});
		await waitFor(
			() =>
				!document.body.textContent.includes(
					"https://mcp.notion.com/oauth/start",
				) &&
				host
					.querySelector('[data-lo-inline-ui="provider-login"]')
					?.getAttribute("data-provider-login-status") === "connected",
			"auto-closed reauth dialog on completion",
		);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		await client.cancelQueries();
		client.clear();
		dom.window.api = undefined;
	}
});

test("W2-M1: McpPluginLoginAdapter clears directSignIn when browser_opened=true refreshes with operations: [] to Connected or failed retry, while keeping pre-refetch watcher alive", async () => {
	const controls = [];
	let controlMode = "running_browser_opened";
	let catalogDoc = {
		cwd: null,
		servers: [syntheticIntegration()],
		operations: [],
	};
	dom.window.api = {
		desktop: {
			request: async (request) => {
				switch (request.op) {
					case "capabilities":
						return ok({
							desktop_contract: 1,
							desktop_available: true,
							desktop_auth: "bearer",
							features: { plugins: 1, mcp_catalog: 1 },
						});
					case "plugins.list":
						return ok({ data: { items: [syntheticPlugin()] } });
					case "mcp.catalog":
						return ok({ data: catalogDoc });
					case "mcp.catalog.control": {
						controls.push(request.control);
						const opId = `w2-m1-op-${controls.length}`;
						if (controlMode === "running_browser_opened") {
							const op = {
								id: opId,
								name: request.control.name,
								action: request.control.action,
								status: "running",
								browser_opened: true,
								authorization_url: "https://mcp.notion.com/oauth/browser",
								created_at: controls.length,
								credential_removed: false,
							};
							catalogDoc = {
								cwd: null,
								servers: [
									syntheticIntegration({
										status: "connecting",
										actions: ["test", "remove"],
									}),
								],
								operations: [op],
							};
							return ok({ data: { ...catalogDoc, operation: op } });
						}
						// Pre-refetch shape: control returns `operation` while `operations`
						// is still `[]` and the row has not transitioned to `connecting`.
						const preRefetchOp = {
							id: opId,
							name: request.control.name,
							action: request.control.action,
							status: "running",
							browser_opened: true,
							authorization_url: "https://mcp.notion.com/oauth/pre-refetch",
							created_at: controls.length,
							credential_removed: false,
						};
						catalogDoc = {
							cwd: null,
							servers: [syntheticIntegration()],
							operations: [],
						};
						return ok({ data: { ...catalogDoc, operation: preRefetchOp } });
					}
					default:
						return ok(null);
				}
			},
		},
	};

	const findDocButton = (label) =>
		[...document.querySelectorAll("button")].find(
			(candidate) => candidate.textContent === label,
		);
	const mcpValue = {
		type: "provider-login",
		target: { kind: "mcp_plugin", id: "notion" },
	};
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { gcTime: 0 },
		},
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(
						m.InlineUiProvider,
						{ providerLoginEnabled: true },
						h(m.InlineProviderLoginHost, { value: mcpValue }),
					),
				),
			);
		});

		const signInLabel = m.t(
			"ui.settings.integrations.integration_model.sign_in",
		);
		const signingInLabel = m.t(
			"ui.settings.integrations.integration_model.signing_in",
		);
		const connectedLabel = m.t(
			"ui.settings.integrations.integration_model.connected",
		);
		const needsSignInLabel = m.t(
			"ui.settings.integrations.integration_model.needs_sign_in",
		);

		// 1) browser_opened=true -> catalog refresh with operations: [] + Connected
		// must show Connected (NEVER "Signing in…"), clear directSignIn, and have no action button.
		const firstSignInBtn = await waitFor(
			() => findDocButton(signInLabel),
			"initial Sign in button",
		);
		await act(async () => {
			firstSignInBtn.click();
		});
		await waitFor(
			() =>
				controls.length === 1 &&
				host.querySelector("output")?.textContent === signingInLabel,
			"browser_opened=true directSignIn active",
		);

		catalogDoc = {
			cwd: null,
			servers: [
				syntheticIntegration({
					status: "connected",
					status_basis: "probe",
					auth: { kind: "oauth", signed_in: true, secret_refs: [] },
					actions: ["test", "reauth", "sign_out", "remove"],
					credential_state: "synced",
				}),
			],
			operations: [],
		};
		await act(async () => {
			await client.invalidateQueries({
				queryKey: ["desktop", "mcp-catalog"],
			});
		});
		await waitFor(
			() =>
				host
					.querySelector('[data-lo-inline-ui="provider-login"]')
					?.getAttribute("data-provider-login-status") === "connected",
			"Connected card after operations: [] refresh",
		);
		assert.equal(
			host.querySelector("output")?.textContent,
			connectedLabel,
			"W2-M1: Connected card displays connected label, never Signing in…",
		);
		assert.equal(
			host.querySelector("button"),
			null,
			"W2-M1: Connected card renders no action button",
		);

		// 2) browser_opened=true -> catalog refresh with operations: [] + needs_sign_in
		// (failed/cancelled & pruned) must clear directSignIn, re-enable button, and allow fresh retry.
		catalogDoc = {
			cwd: null,
			servers: [syntheticIntegration()],
			operations: [],
		};
		await act(async () => {
			await client.invalidateQueries({
				queryKey: ["desktop", "mcp-catalog"],
			});
		});
		const secondSignInBtn = await waitFor(() => {
			const btn = findDocButton(signInLabel);
			return btn && !btn.disabled ? btn : null;
		}, "re-enabled Sign in button after returning to needs_sign_in");
		await act(async () => {
			secondSignInBtn.click();
		});
		await waitFor(
			() =>
				controls.length === 2 &&
				host.querySelector("output")?.textContent === signingInLabel,
			"second browser_opened=true directSignIn active",
		);

		catalogDoc = {
			cwd: null,
			servers: [syntheticIntegration()],
			operations: [],
		};
		await act(async () => {
			await client.invalidateQueries({
				queryKey: ["desktop", "mcp-catalog"],
			});
		});
		const retryBtn = await waitFor(() => {
			const btn = findDocButton(signInLabel);
			return btn && !btn.disabled ? btn : null;
		}, "W2-M1: Sign in button re-enabled after pruned failed/cancelled operation");
		assert.equal(
			host.querySelector("output")?.textContent,
			needsSignInLabel,
			"W2-M1: status returns to Needs sign-in once directSignIn clears",
		);
		await act(async () => {
			retryBtn.click();
		});
		await waitFor(
			() => controls.length === 3,
			"W2-M1: clicking re-enabled Sign in dispatches a fresh retry login control",
		);
		assert.equal(controls[2].action, "login");

		// Settle retry back to needs_sign_in so we can exercise the pre-refetch case.
		catalogDoc = {
			cwd: null,
			servers: [syntheticIntegration()],
			operations: [],
		};
		await act(async () => {
			await client.invalidateQueries({
				queryKey: ["desktop", "mcp-catalog"],
			});
		});
		const preRefetchBtn = await waitFor(() => {
			const btn = findDocButton(signInLabel);
			return btn && !btn.disabled ? btn : null;
		}, "Sign in button ready for pre-refetch check");

		// 3) Immediate pre-refetch render with operations: [] and status="needs_sign_in"
		// must NOT falsely drop the directSignIn fallback watcher before the next refresh settles.
		controlMode = "pre_refetch_empty_ops";
		await act(async () => {
			preRefetchBtn.click();
		});
		await waitFor(
			() =>
				controls.length === 4 &&
				host.querySelector("output")?.textContent === signingInLabel,
			"W2-M1: pre-refetch operations: [] keeps directSignIn watcher alive",
		);
		assert.equal(
			findDocButton(signInLabel)?.disabled,
			true,
			"W2-M1: action stays disabled while pre-refetch directSignIn watcher is armed",
		);

		// Next catalog refresh reveals browser_opened=false -> watcher opens fallback dialog.
		catalogDoc = {
			cwd: null,
			servers: [
				syntheticIntegration({
					status: "connecting",
					actions: ["test", "remove"],
				}),
			],
			operations: [
				{
					id: "w2-m1-op-4",
					name: "notion-main",
					action: "login",
					status: "running",
					browser_opened: false,
					authorization_url:
						"https://mcp.notion.com/oauth/pre-refetch-fallback",
					created_at: 4,
					credential_removed: false,
				},
			],
		};
		await act(async () => {
			await client.invalidateQueries({
				queryKey: ["desktop", "mcp-catalog"],
			});
		});
		await waitFor(
			() =>
				document.body.textContent.includes(
					"https://mcp.notion.com/oauth/pre-refetch-fallback",
				),
			"W2-M1: preserved directSignIn watcher opens fallback dialog on subsequent refresh",
		);

		// 4) Pre-refetch empty-ops followed by a structurally identical needs_sign_in
		// refresh (operations: []) clears directSignIn via query cache update count so
		// the button re-enables for retry.
		catalogDoc = {
			cwd: null,
			servers: [syntheticIntegration()],
			operations: [
				{
					id: "w2-m1-op-4",
					name: "notion-main",
					action: "login",
					status: "complete",
					created_at: 4,
					credential_removed: false,
				},
			],
		};
		await act(async () => {
			await client.invalidateQueries({
				queryKey: ["desktop", "mcp-catalog"],
			});
		});
		const equalRefreshBtn = await waitFor(() => {
			const btn = findDocButton(signInLabel);
			return btn &&
				!btn.disabled &&
				!document.body.textContent.includes(
					"https://mcp.notion.com/oauth/pre-refetch-fallback",
				)
				? btn
				: null;
		}, "Sign in button ready for structurally identical refresh check");
		await act(async () => {
			equalRefreshBtn.click();
		});
		await waitFor(
			() =>
				controls.length === 5 &&
				host.querySelector("output")?.textContent === signingInLabel,
			"fifth login armed with pre-refetch empty ops",
		);
		// Refetch returns the exact same needs_sign_in + operations: [] payload.
		await act(async () => {
			await client.invalidateQueries({
				queryKey: ["desktop", "mcp-catalog"],
			});
		});
		await waitFor(() => {
			const btn = findDocButton(signInLabel);
			return btn && !btn.disabled ? btn : null;
		}, "W2-M1: structurally identical post-start refresh clears directSignIn");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		await client.cancelQueries();
		client.clear();
		dom.window.api = undefined;
	}
});

test("W2-m1: same-tick double-click on Replace grant and sign in dispatches exactly 1 reauth control call", async () => {
	const controls = [];
	const controlGate = Promise.withResolvers();
	let catalogDoc = {
		cwd: null,
		servers: [
			syntheticIntegration({
				status: "connected",
				status_basis: "probe",
				auth: { kind: "oauth", signed_in: true, secret_refs: [] },
				actions: ["test", "reauth", "sign_out", "remove"],
				credential_state: "expired",
			}),
		],
		operations: [],
	};

	dom.window.api = {
		desktop: {
			request: async (request) => {
				switch (request.op) {
					case "capabilities":
						return ok({
							desktop_contract: 1,
							desktop_available: true,
							desktop_auth: "bearer",
							features: { plugins: 1, mcp_catalog: 1 },
						});
					case "plugins.list":
						return ok({ data: { items: [syntheticPlugin()] } });
					case "mcp.catalog":
						return ok({ data: catalogDoc });
					case "mcp.catalog.control": {
						controls.push(request.control);
						await controlGate.promise;
						const op = {
							id: `reauth-op-${controls.length}`,
							name: request.control.name,
							action: request.control.action,
							status: "running",
							browser_opened: false,
							authorization_url: "https://mcp.notion.com/oauth/reauth-dedupe",
							created_at: controls.length,
							credential_removed: false,
						};
						catalogDoc = {
							cwd: null,
							servers: [
								syntheticIntegration({
									status: "connecting",
									actions: ["test", "remove"],
									auth: { kind: "oauth", signed_in: true, secret_refs: [] },
									credential_state: "expired",
								}),
							],
							operations: [op],
						};
						return ok({ data: { ...catalogDoc, operation: op } });
					}
					default:
						return ok(null);
				}
			},
		},
	};

	const findDocButton = (label) =>
		[...document.querySelectorAll("button")].find(
			(candidate) => candidate.textContent === label,
		);
	const mcpValue = {
		type: "provider-login",
		target: { kind: "mcp_plugin", id: "notion" },
	};
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { gcTime: 0 },
		},
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(
						m.InlineUiProvider,
						{ providerLoginEnabled: true },
						h(m.InlineProviderLoginHost, { value: mcpValue }),
					),
				),
			);
		});

		const reauthBtn = await waitFor(
			() =>
				findDocButton(
					m.t("ui.settings.integrations.integration_model.sign_in_again"),
				),
			"stale MCP Sign in again button",
		);
		await act(async () => {
			reauthBtn.click();
		});
		const replaceBtn = await waitFor(
			() => findDocButton(m.t("ui.chat.run_details.mcp_auth.replace_grant")),
			"Replace grant and sign in button",
		);

		// Two synchronous clicks in the same tick before React hides the confirm button.
		await act(async () => {
			replaceBtn.click();
			replaceBtn.click();
		});
		assert.equal(
			controls.length,
			1,
			"W2-m1: synchronous double-click dispatches exactly 1 reauth control call",
		);
		assert.equal(controls[0].action, "reauth");

		controlGate.resolve();
		await waitFor(
			() =>
				document.body.textContent.includes(
					"https://mcp.notion.com/oauth/reauth-dedupe",
				),
			"reauth dialog reaches running state",
		);
		assert.equal(controls.length, 1, "still exactly 1 reauth control call");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		await client.cancelQueries();
		client.clear();
		dom.window.api = undefined;
	}
});
