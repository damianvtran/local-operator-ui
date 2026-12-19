/** Real React state/event checks only; browser geometry and rendered QA stay separate. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const require = createRequire(import.meta.url);
const React = require("react");
const { act } = React;
const { createRoot } = require("react-dom/client");
const dom = new JSDOM("<!doctype html>", { url: "http://localhost/" });
for (const key of [
	"window",
	"document",
	"HTMLElement",
	"Element",
	"Node",
	"SVGElement",
	"Event",
	"MouseEvent",
	"CustomEvent",
	"MutationObserver",
	"navigator",
]) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		value: dom.window[key],
	});
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const built = await build({
	stdin: {
		contents:
			'export { InlineProviderLoginCard } from "./src/renderer/src/features/chat/canonical/inline-provider-login-card";',
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "cjs",
	platform: "node",
	packages: "external",
	write: false,
	logLevel: "silent",
	jsx: "automatic",
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
});
const loaded = { exports: {} };
new Function("require", "module", "exports", built.outputFiles[0].text)(
	require,
	loaded,
	loaded.exports,
);
const { InlineProviderLoginCard } = loaded.exports;
const h = React.createElement;
const value = {
	type: "provider-login",
	target: { kind: "mcp_plugin", id: "notion" },
};
const view = {
	name: "Notion",
	description: "Connect a workspace for the agent to use.",
	icon: h("img", {
		alt: "",
		src: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
	}),
	status: "disconnected",
	statusLabel: "Not connected",
	actionLabel: "Sign in with browser",
	onAction: () => {},
};

after(() => dom.window.close());

function mount() {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	return {
		host,
		render: async (nextView) => {
			await act(async () => {
				root.render(h(InlineProviderLoginCard, { value, view: nextView }));
			});
		},
		close: async () => {
			await act(async () => root.unmount());
			host.remove();
		},
	};
}

test("the shell renders trusted props, one polite status, and one native action", async () => {
	const m = mount();
	try {
		await m.render(view);
		const card = m.host.querySelector('[data-lo-inline-ui="provider-login"]');
		assert.ok(card);
		assert.equal(
			card.getAttribute("data-provider-login-status"),
			"disconnected",
		);
		assert.ok(card.className.includes("rounded-md"));
		assert.ok(card.className.includes("border-hairline"));
		assert.ok(card.className.includes("p-3"));
		// A container-query variant styles DESCENDANTS of the container, never the
		// container itself: the card declares the container, and its first child
		// (the layout row) carries the responsive row/column switch.
		assert.ok(card.className.includes("@container/providerlogin"));
		assert.ok(
			card.firstElementChild.className.includes(
				"@min-[400px]/providerlogin:flex-row",
			),
		);
		assert.equal(card.querySelectorAll("button").length, 1);
		assert.equal(card.querySelectorAll("button button").length, 0);
		assert.equal(card.querySelectorAll("output").length, 1);
		const status = card.querySelector("output");
		assert.equal(status.getAttribute("aria-live"), "polite");
		assert.equal(status.getAttribute("role"), null);
		assert.equal(status.textContent, view.statusLabel);
		assert.ok(card.textContent.includes(view.name));
		assert.ok(card.textContent.includes(view.description));
		assert.equal(card.querySelector("img").getAttribute("alt"), "");
		assert.equal(
			card
				.querySelector("[data-provider-login-icon]")
				.getAttribute("aria-hidden"),
			"true",
		);
		const actionCell = card.querySelector("[data-provider-login-action]");
		assert.ok(actionCell.className.includes("self-start"));
		assert.ok(actionCell.className.includes("ps-11"));
		assert.ok(actionCell.className.includes("@min-[400px]/providerlogin:ps-0"));
		assert.equal(
			actionCell.className.includes("-m-1"),
			false,
			"D6: no negative horizontal margin offsets the stacked CTA off the text spine",
		);
		const statusDot = card.querySelector("[data-provider-login-status-dot]");
		assert.equal(statusDot.getAttribute("aria-hidden"), "true");
		assert.equal(
			statusDot.getAttribute("data-provider-login-status-dot"),
			"disconnected",
		);
		assert.equal(card.querySelector("p").className.includes("truncate"), false);
	} finally {
		await m.close();
	}
});

test("all four host states render without inventing copy or actions", async () => {
	const m = mount();
	try {
		for (const status of ["connected", "stale", "disconnected", "unknown"]) {
			const actionLabel = status === "unknown" ? undefined : `${status} action`;
			await m.render({
				...view,
				status,
				statusLabel: `${status} status`,
				actionLabel,
			});
			const card = m.host.querySelector('[data-lo-inline-ui="provider-login"]');
			assert.equal(card.getAttribute("data-provider-login-status"), status);
			assert.equal(
				card.querySelector("output").textContent,
				`${status} status`,
			);
			assert.equal(card.querySelectorAll("output").length, 1);
			assert.equal(card.querySelectorAll("button").length, actionLabel ? 1 : 0);
			assert.ok(card.textContent.includes(view.name));
			assert.ok(card.textContent.includes(view.description));
		}
	} finally {
		await m.close();
	}
});

test("mount, render, and replay have no auth effect; only the action callback runs", async () => {
	let calls = 0;
	const m = mount();
	try {
		const active = { ...view, onAction: () => calls++ };
		await m.render(active);
		await m.render(active);
		await m.render({ ...active, status: "stale", statusLabel: "Stale" });
		await m.render(active);
		assert.equal(calls, 0);
		const button = m.host.querySelector("button");
		await act(async () => button.click());
		assert.equal(calls, 1);
		await m.render({ ...active, actionDisabled: true });
		assert.equal(m.host.querySelector("button").disabled, true);
		await act(async () => m.host.querySelector("button").click());
		assert.equal(calls, 1);
		await m.render({ ...active, onAction: undefined });
		assert.equal(m.host.querySelector("button").disabled, true);
		assert.equal(calls, 1);
	} finally {
		await m.close();
	}
});

test("D5: stale uses primary emphasis by default, honours explicit outline fallback, and binds status dots", async () => {
	const m = mount();
	try {
		await m.render({ ...view, status: "disconnected" });
		const primaryClass = m.host.querySelector("button").className;

		await m.render({
			...view,
			status: "stale",
			statusLabel: "Needs re-authentication",
			actionLabel: "Sign in again",
		});
		const staleButton = m.host.querySelector("button");
		assert.equal(
			staleButton.className,
			primaryClass,
			"stale actionable sign-in shares primary emphasis with disconnected",
		);
		const staleDot = m.host.querySelector("[data-provider-login-status-dot]");
		assert.ok(staleDot.className.includes("bg-warning"));
		assert.equal(
			m.host.querySelector("output").textContent,
			"Needs re-authentication",
		);

		await m.render({
			...view,
			status: "stale",
			statusLabel: "Needs re-authentication",
			actionLabel: "Open Settings",
			actionVariant: "outline",
		});
		const outlineFallbackClass = m.host.querySelector("button").className;
		assert.notEqual(
			outlineFallbackClass,
			primaryClass,
			"explicit outline variant keeps settings fallbacks secondary",
		);

		await m.render({
			...view,
			status: "connected",
			statusLabel: "Connected",
			actionLabel: undefined,
			onAction: undefined,
		});
		assert.ok(
			m.host
				.querySelector("[data-provider-login-status-dot]")
				.className.includes("bg-success"),
		);
	} finally {
		await m.close();
	}
});
