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
const { outputFiles } = await build({
	stdin: {
		contents: `
			export { InlineUiHost } from "./src/renderer/src/features/chat/canonical/inline-ui-host";
			export { InlineUiProvider } from "./src/renderer/src/features/chat/canonical/inline-ui-context";
			export { IntegrationSignInDialog } from "./src/renderer/src/features/settings/components/integrations/integration-sign-in-dialog";
			export { InlineProviderLoginSettingsFallback } from "./src/renderer/src/features/chat/canonical/inline-provider-login-settings-fallback";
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
	plugins: [
		{
			name: "mock-provider-host-controller",
			setup(build) {
				build.onResolve({ filter: /^\.\/inline-provider-login-host$/ }, () => ({
					path: "provider-login-host",
					namespace: "mock-provider-host",
				}));
				build.onLoad(
					{ filter: /.*/, namespace: "mock-provider-host" },
					() => ({
						contents: `
							import { createElement } from "react";
							export function InlineProviderLoginHost({ value }) {
								return createElement("button", {
									"data-provider-adapter": value.target.id,
									onClick: () => { globalThis.__providerAuthCalls += 1; },
								});
							}
						`,
						loader: "js",
						// A virtual module has no directory of its own; without one esbuild
						// cannot resolve its bare `react` import ("Could not resolve").
						resolveDir: process.cwd(),
					}),
				);
			},
		},
	],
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

after(() => dom.window.close());

test("provider adapter is absent by default and independently gated by ambient context", () => {
	assert.equal(renderToStaticMarkup(h(m.InlineUiHost, { value })), "");
	assert.equal(
		renderToStaticMarkup(
			h(
				m.InlineUiProvider,
				{ providerLoginEnabled: false },
				h(m.InlineUiHost, { value }),
			),
		),
		"",
	);
	const enabled = renderToStaticMarkup(
		h(
			m.InlineUiProvider,
			{ providerLoginEnabled: true },
			h(m.InlineUiHost, { value }),
		),
	);
	assert.ok(enabled.includes('data-provider-adapter="synthetic-provider"'));
	const negotiatedReplay = renderToStaticMarkup(
		h(
			m.InlineUiProvider,
			{ providerLoginEnabled: true },
			h(m.InlineUiHost, { value }),
		),
	);
	assert.equal(negotiatedReplay, enabled);
	const revoked = renderToStaticMarkup(
		h(
			m.InlineUiProvider,
			{ providerLoginEnabled: false },
			h(m.InlineUiHost, { value }),
		),
	);
	assert.equal(revoked, "");
	assert.equal(
		globalThis.__providerAuthCalls,
		0,
		"negotiation, render, and replay never resolve a provider or start auth",
	);
});

test("unknown targets render only localized non-auth Settings fallbacks", () => {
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
		const markup = renderToStaticMarkup(
			h(m.InlineProviderLoginSettingsFallback, { kind }),
		);
		assert.ok(markup.includes(`data-provider-login-fallback="${kind}"`));
		assert.ok(markup.includes(m.t(labelKey)));
		assert.ok(markup.includes(m.t(descriptionKey)));
		assert.ok(markup.includes(m.t("ui.chat.voice.open_settings")));
		assert.equal(markup.includes("Synthetic provider"), false);
	}
	assert.equal(globalThis.__providerAuthCalls, 0);
});

test("negotiated gate replay and remount cause zero auth calls before a press", async () => {
	const mount = async () => {
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		await act(async () => {
			root.render(
				h(
					m.InlineUiProvider,
					{ providerLoginEnabled: true },
					h(m.InlineUiHost, { value }),
				),
			);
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
