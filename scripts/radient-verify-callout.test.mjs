import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, afterEach, test } from "node:test";
import { notifyManager } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE VERIFY-TO-CLAIM CALLOUT — when it appears, what it promises, and the
 * press that opens the claim page.
 *
 * The account section is rendered from a seeded query cache against a real
 * `QueryClient`, the way `scripts/settings-account-gate.test.mjs` renders the
 * page: the section reads `user.radientUser.verification`, so what is under
 * test is which branch the SHIPPED component takes for each lifecycle value
 * and for its absence.
 *
 * The four claims this file pins, one per failure it exists for:
 *  - unclaimed renders with the amount the backend captured;
 *  - the amount falls back to the advertised price WHEN the capture is absent,
 *    and degrades to words when neither exists - never to a number nobody
 *    promised;
 *  - claimed, or a backend that sends no verification block at all, renders
 *    NOTHING (an older backend must not be nagged at);
 *  - the CTA opens the claim URL the backend named, through the same
 *    `window.api.openExternal` call the low-credits flow uses.
 */

const bootstrapDOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
});
for (const key of Object.getOwnPropertyNames(bootstrapDOM.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis) continue;
	try {
		globalThis[key] = bootstrapDOM.window[key];
	} catch {
		// jsdom accessors that refuse to be read out of context.
	}
}
globalThis.window = bootstrapDOM.window;
globalThis.document = bootstrapDOM.window.document;
// Radix dispatches DOM events which Node's built-in Event classes cannot fulfill.
globalThis.Event = bootstrapDOM.window.Event;
globalThis.CustomEvent = bootstrapDOM.window.CustomEvent;
globalThis.localStorage = bootstrapDOM.window.localStorage;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
after(() => {
	bootstrapDOM.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
});

globalThis.__RIG_ENV__ = {
	VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:1",
	VITE_RADIENT_SERVER_BASE_URL: "https://api.example.invalid/v1",
	VITE_RADIENT_CLIENT_ID: "rig",
	VITE_GOOGLE_CLIENT_ID: "rig.apps.googleusercontent.com",
	VITE_MICROSOFT_CLIENT_ID: "00000000-0000-0000-0000-000000000000",
	VITE_MICROSOFT_TENANT_ID: "common",
	VITE_PUBLIC_POSTHOG_KEY: "",
	VITE_PUBLIC_POSTHOG_HOST: "https://us.i.posthog.com",
	VITE_LOG_LEVEL: "info",
};

/** Claim URLs the renderer asked the desktop shell to open. */
const opened = [];
globalThis.window.api = {
	openExternal: (url) => opened.push(url),
	desktop: {
		// Everything the section would fetch is seeded; this answers only if a
		// render slips past the fixture.
		request: async () => ({ status: 503, body: { detail: "seeded fixture" } }),
	},
};

const bundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			export { RadientAccountSection } from "./src/renderer/src/features/settings/components/radient-account-section";
			export { radientUserKeys } from "./src/renderer/src/shared/hooks/use-radient-user-query";
			export { radientPricesKeys } from "./src/renderer/src/shared/hooks/use-radient-prices-query";
			export { desktopKeys } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";
			export { createElement };
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	external: [
		"react",
		"react-dom",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	packages: "external",
	loader: {
		".css": "empty",
		".png": "empty",
		".svg": "empty",
		".webp": "empty",
	},
	define: { "import.meta.env": "globalThis.__RIG_ENV__" },
	jsx: "automatic",
	plugins: [
		{
			// `use-message-input` reads `shortcutBindings` off the preferences store
			// (the send chords). Its theme import pulls in MUI, whose directory import
			// Node's ESM loader refuses from a bundle that leaves packages external;
			// the shipped initial state is empty, so every action dispatches on its
			// registry default. Same stub as echo-delivery.test.mjs.
			name: "ui-preferences-stub",
			setup(builder) {
				builder.onResolve(
					{ filter: /^@shared\/store\/ui-preferences-store$/ },
					() => ({ path: "ui-preferences", namespace: "ui-preferences-stub" }),
				);
				builder.onLoad(
					{ filter: /.*/, namespace: "ui-preferences-stub" },
					() => ({
						contents: `const state = { shortcutBindings: {} };
export const useUiPreferencesStore = { getState: () => state, subscribe: () => () => {} };`,
						loader: "js",
					}),
				);
			},
		},
	],
	write: false,
});

const bundlePath = new URL(
	`./_radient-verify-callout-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	QueryClient,
	QueryClientProvider,
	RadientAccountSection,
	radientUserKeys,
	radientPricesKeys,
	desktopKeys,
	createElement,
} = await import(bundlePath.href);
await unlink(bundlePath);

const ACCOUNT = {
	account: {
		id: "acct_verify_callout",
		tenant_id: "ten_verify_callout",
		email: "verify@example.test",
		name: "Verify Callout",
		role: "owner",
		status: "active",
		created_at: "2026-01-02T03:04:05Z",
		updated_at: "2026-01-02T03:04:05Z",
	},
	identity: {
		email: "verify@example.test",
		provider: "google",
		provider_id: "google-verify-callout",
	},
};

const CLAIM_URL = "https://console.radienthq.com/dashboard/verification";
const DISCOVERY_ACCOUNT = "acc_onboarding";
const OTHER_ACCOUNT = "acc_other_onboarding";
const HOME = "3419f498-9189-42fa-87e5-13dbf6bbc3d3";
const PAID = {
	tenant_id: "957b902e-bc3b-4e74-a992-2a33d3b3165f",
	name: "Northwind",
};
const TRIAL = {
	tenant_id: "8a240760-866c-48bc-bbd6-2e254800f14d",
	name: "Contoso",
};

function discoveryReply(
	request,
	workspaces,
	tenantId = null,
	state = "enroll_required",
) {
	return {
		status: 200,
		body: {
			result: {
				version: 1,
				account_id: request.expected_account_id,
				workspaces,
				tenant_id: tenantId,
				state,
				setup:
					state === "enroll_required"
						? "identity_binding_unavailable"
						: "not_applicable",
			},
		},
	};
}

async function mountDiscovery(t, initialAccountId, answer) {
	// Flush actual TanStack observer notifications with React act, not a sleep.
	notifyManager.setScheduler(queueMicrotask);
	const window = bootstrapDOM.window;
	const oldApi = window.api;
	const calls = [];
	const external = [];
	window.api = {
		openExternal: (url) => external.push(url),
		desktop: {
			request: async (request) => {
				if (!request.op.startsWith("vault."))
					return oldApi.desktop.request(request);
				calls.push(request);
				assert.equal(request.op, "vault.onboarding.read");
				return answer(request);
			},
		},
	};
	const client = seededClient();
	// This rig owns its cache teardown: the outer hook runs before t.after.
	activeClients.delete(client);
	const setAccount = (id) =>
		client.setQueryData(
			radientUserKeys.user(),
			id
				? {
						...ACCOUNT,
						account: { ...ACCOUNT.account, id, tenant_id: HOME },
					}
				: null,
		);
	setAccount(initialAccountId);
	let visible = true;
	let focused = true;
	t.mock.method(document, "hasFocus", () => focused);
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		get: () => (visible ? "visible" : "hidden"),
	});
	window.HTMLElement.prototype.scrollIntoView ??= () => {};
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const entry = () =>
		container.querySelector('[data-testid="radient-vault-discovery"]');
	const activate = (el) => act(async () => el.click());
	const emit = (target, type) => target.dispatchEvent(new window.Event(type));
	const press = (el, key) =>
		el.dispatchEvent(
			new window.KeyboardEvent("keydown", { bubbles: true, key }),
		);
	t.after(async () => {
		await act(async () => {
			root.unmount();
			client.clear();
		});
		container.remove();
		notifyManager.setScheduler((cb) => setTimeout(cb, 0));
		window.api = oldApi;
		Reflect.deleteProperty(document, "visibilityState");
	});
	await act(async () => {
		root.render(
			createElement(
				React.StrictMode,
				null,
				createElement(
					QueryClientProvider,
					{ client },
					createElement(RadientAccountSection),
				),
			),
		);
	});
	return {
		calls,
		external,
		entry,
		activate,
		container,
		setAccount: (id) => act(async () => setAccount(id)),
		foreground: (nextVisible, nextFocused, order) =>
			act(async () => {
				visible = nextVisible;
				focused = nextFocused;
				for (const name of order)
					emit(name === "visibilitychange" ? document : window, name);
			}),
		select: async (name) => {
			await act(async () =>
				press(entry().querySelector('[role="combobox"]'), "Enter"),
			);
			const option = [...document.querySelectorAll('[role="option"]')].find(
				(row) => row.textContent === name,
			);
			assert.ok(option, `missing verified Team ${name}`);
			await act(async () => press(option, "Enter"));
		},
	};
}

function discoveryRequest(accountId, tenantId) {
	return {
		op: "vault.onboarding.read",
		expected_account_id: accountId,
		...(tenantId ? { tenant_id: tenantId } : {}),
	};
}

test("Account discovers paid Vault then rechecks unscoped only on visible, focused return from Team checkout", async (t) => {
	let trialStarted = false;
	const rig = await mountDiscovery(t, null, (request) => {
		if (!trialStarted) return discoveryReply(request, [PAID], PAID.tenant_id);
		if (!request.tenant_id)
			return discoveryReply(request, [PAID, TRIAL], null, "select_workspace");
		return discoveryReply(request, [PAID, TRIAL], request.tenant_id);
	});
	assert.deepEqual(rig.calls, []);
	assert.equal(rig.entry(), null);
	await rig.setAccount(DISCOVERY_ACCOUNT);
	assert.deepEqual(rig.calls, [discoveryRequest(DISCOVERY_ACCOUNT)]);
	assert.ok(rig.entry().textContent.includes(PAID.name));
	assert.ok(
		rig
			.entry()
			.textContent.includes("Guided setup isn’t available in Desktop."),
	);
	assert.deepEqual(rig.external, []);

	await rig.activate(
		rig.container.querySelector(
			'[data-testid="radient-team-plan-line"] button',
		),
	);
	assert.deepEqual(rig.external, [
		`https://console.radienthq.com/dashboard/team?tenant=${HOME}&src=lop`,
	]);
	await rig.foreground(false, false, ["blur", "visibilitychange"]);
	trialStarted = true;
	await rig.foreground(false, true, ["focus"]); // focused but still hidden
	await rig.foreground(true, false, ["visibilitychange"]); // visible but not focused
	assert.equal(rig.calls.length, 1);
	await rig.foreground(true, true, ["visibilitychange", "focus", "focus"]);
	assert.deepEqual(rig.calls, [
		discoveryRequest(DISCOVERY_ACCOUNT),
		discoveryRequest(DISCOVERY_ACCOUNT),
	]);
	assert.equal(rig.entry().querySelector("button:not([role=combobox])"), null);
	await rig.select(TRIAL.name);
	assert.deepEqual(
		rig.calls.at(-1),
		discoveryRequest(DISCOVERY_ACCOUNT, TRIAL.tenant_id),
	);
	const cta = rig.entry().querySelector("button:not([role=combobox])");
	assert.equal(cta.textContent, "Open Vault in Console");
	await rig.activate(cta);
	assert.equal(
		rig.external.at(-1),
		"https://console.radienthq.com/dashboard/vaults",
	);
	assert.equal(
		rig.calls.length,
		3,
		"neither Console click creates a local mutation",
	);
});

test("Vault discovery suppresses stale explicit Team and account replies", async (t) => {
	const pending = Promise.withResolvers();
	const supersededAccount = Promise.withResolvers();
	let delayTrial = false;
	const rig = await mountDiscovery(t, DISCOVERY_ACCOUNT, (request) => {
		if (request.expected_account_id === OTHER_ACCOUNT)
			return discoveryReply(request, [], null, "unavailable");
		if (request.tenant_id === PAID.tenant_id) return pending.promise;
		if (!request.tenant_id)
			return discoveryReply(request, [PAID, TRIAL], null, "select_workspace");
		return delayTrial
			? supersededAccount.promise
			: discoveryReply(request, [PAID, TRIAL], TRIAL.tenant_id, "paused");
	});
	await rig.select(PAID.name);
	await rig.select(TRIAL.name);
	assert.deepEqual(rig.calls, [
		discoveryRequest(DISCOVERY_ACCOUNT),
		discoveryRequest(DISCOVERY_ACCOUNT, PAID.tenant_id),
		discoveryRequest(DISCOVERY_ACCOUNT, TRIAL.tenant_id),
	]);
	await act(async () =>
		pending.resolve(
			discoveryReply(rig.calls[1], [PAID, TRIAL], PAID.tenant_id),
		),
	);
	assert.ok(rig.entry().textContent.includes("Vault is paused."));
	assert.equal(rig.entry().querySelector("button:not([role=combobox])"), null);
	delayTrial = true;
	await rig.foreground(true, false, ["blur"]);
	await rig.foreground(true, true, ["focus", "visibilitychange"]);
	assert.deepEqual(
		rig.calls.at(-1),
		discoveryRequest(DISCOVERY_ACCOUNT, TRIAL.tenant_id),
	);
	await rig.setAccount(OTHER_ACCOUNT);
	assert.deepEqual(rig.calls.at(-1), discoveryRequest(OTHER_ACCOUNT));
	await act(async () =>
		supersededAccount.resolve(
			discoveryReply(rig.calls.at(-2), [PAID, TRIAL], TRIAL.tenant_id),
		),
	);
	assert.equal(rig.entry(), null);
	await rig.setAccount(null);
	await rig.foreground(true, false, ["blur"]);
	await rig.foreground(true, true, ["focus"]);
	assert.equal(rig.calls.length, 5, "signed-out focus never reads Vault");
	assert.deepEqual(rig.external, []);
});

test("missing older Core route stays silent, then focus can discover a newly eligible sole trial", async (t) => {
	let routeExists = false;
	const rig = await mountDiscovery(t, DISCOVERY_ACCOUNT, (request) =>
		routeExists
			? discoveryReply(request, [TRIAL], TRIAL.tenant_id)
			: { status: 404, body: { detail: "Not Found" } },
	);
	assert.equal(rig.entry(), null);
	assert.deepEqual(rig.external, []);
	t.mock.timers.enable({ apis: ["setInterval"] });
	await act(async () => t.mock.timers.tick(60_000));
	assert.equal(rig.calls.length, 1);
	routeExists = true;
	await rig.foreground(false, false, ["visibilitychange", "blur"]);
	await rig.foreground(true, true, ["focus", "visibilitychange"]);
	assert.equal(rig.calls.length, 2);
	assert.ok(rig.entry().textContent.includes(TRIAL.name));
	assert.deepEqual(rig.external, []);
});

/** Track every QueryClient created by tests so per-hook `gcTime` timers (e.g.
 * `useDesktopCapabilities`'s 600s GC timeout) are cancelled immediately after
 * each test instead of holding the Node event loop open for 10 minutes. */
const activeClients = new Set();
function clearActiveClients() {
	for (const client of activeClients) {
		for (const mutation of client.getMutationCache().getAll()) {
			mutation.destroy?.();
		}
		client.clear();
	}
	activeClients.clear();
}
afterEach(clearActiveClients);
after(clearActiveClients);

/** The client every case renders against: the section's reads all seeded. */
function seededClient({ verification, prices } = {}) {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
			mutations: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
	activeClients.add(client);
	client.setQueryData(desktopKeys.capabilities, {
		desktop_available: true,
		features: { radient: 1 },
	});
	client.setQueryData(radientUserKeys.user(), {
		...ACCOUNT,
		...(verification === undefined ? {} : { verification }),
	});
	if (prices !== undefined)
		client.setQueryData(radientPricesKeys.prices(), {
			default_new_credits: prices,
			default_registration_credits: 25,
		});
	return client;
}

async function renderStatic(client) {
	const { renderToStaticMarkup } = await import("react-dom/server");
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		createElement(
			QueryClientProvider,
			{ client },
			createElement(RadientAccountSection, {}),
		),
	);
	return container.textContent;
}

test("an unclaimed grant renders with the captured amount and the pending copy", async () => {
	const html = await renderStatic(
		seededClient({
			verification: {
				email_verified: false,
				signup_grant: "pending",
				grant_amount: 5,
				claim_url: CLAIM_URL,
			},
		}),
	);
	assert.ok(html.includes("Verify your email to claim $5.00 in free credits."));
	assert.ok(html.includes("Check your inbox for the link Radient sent."));
	assert.ok(html.includes("Open verification page"));
});

test("a missing capture falls back to the advertised price, and to words when neither exists", async () => {
	const withPrices = await renderStatic(
		seededClient({
			verification: {
				email_verified: false,
				signup_grant: "pending",
				claim_url: CLAIM_URL,
			},
			prices: 7.5,
		}),
	);
	assert.ok(withPrices.includes("claim $7.50 in free credits"));

	/*
	 * The words half runs on the PENDING arm: `none` no longer claims anything
	 * (UX round 1, U1), so the arm whose copy degrades to "your free credits"
	 * is the one that actually has a grant to point at.
	 */
	const withNothing = await renderStatic(
		seededClient({
			verification: {
				email_verified: false,
				signup_grant: "pending",
				claim_url: CLAIM_URL,
			},
		}),
	);
	assert.ok(withNothing.includes("claim your free credits"));
	assert.ok(!withNothing.includes("$"), "no dollar figure may be invented");
});

test("expired and none point at a new link; pending points at the inbox", async () => {
	const expired = await renderStatic(
		seededClient({
			verification: {
				email_verified: false,
				signup_grant: "expired",
				grant_amount: 5,
				claim_url: CLAIM_URL,
			},
		}),
	);
	assert.ok(
		expired.includes("The link to claim $5.00 in free credits has expired"),
	);
	assert.ok(expired.includes("Request a new link"));

	const none = await renderStatic(
		seededClient({
			verification: {
				email_verified: false,
				signup_grant: "none",
				grant_amount: 5,
				claim_url: CLAIM_URL,
			},
		}),
	);
	assert.ok(none.includes("No signup grant is attached to this account"));
	assert.ok(none.includes("Open the verification page to check the account"));
	assert.ok(
		!none.includes("$"),
		"the none arm must carry no amount promise (UX round 1, U1)",
	);
});

test("a claimed grant, and a backend with no verification block, render nothing", async () => {
	const claimed = await renderStatic(
		seededClient({
			verification: {
				email_verified: true,
				signup_grant: "claimed",
				grant_amount: 5,
				claim_url: CLAIM_URL,
			},
		}),
	);
	assert.ok(
		!claimed.includes("Verify your email"),
		"a claimed grant must not keep nagging",
	);

	const olderBackend = await renderStatic(seededClient());
	assert.ok(
		!olderBackend.includes("Verify your email"),
		"a backend that sends no verification block must not be nagged at",
	);
});

test("the CTA opens the claim URL the backend named, through openExternal", async () => {
	opened.length = 0;
	const claimUrl = "https://example.invalid/agent-server-claim";
	const client = seededClient({
		verification: {
			email_verified: false,
			signup_grant: "pending",
			grant_amount: 5,
			claim_url: claimUrl,
		},
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				createElement(
					QueryClientProvider,
					{ client },
					createElement(RadientAccountSection, {}),
				),
			);
		});
		const button = [...container.querySelectorAll("button")].find((el) =>
			el.textContent.includes("Open verification page"),
		);
		assert.ok(button, "the callout's CTA must be rendered and pressable");
		await act(async () => {
			button.dispatchEvent(
				new bootstrapDOM.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.deepEqual(
			opened,
			[claimUrl],
			"the press must open the URL from the backend's own block",
		);
	} finally {
		await act(async () => root.unmount());
		container.remove();
	}
});

test("with no claim_url in the block, the CTA falls back to the console page", async () => {
	/*
	 * The fallback the first CTA test cannot reach (review round 1, R4): a
	 * backend that sends the verification block WITHOUT a `claim_url` binds the
	 * section's own constant, and a typo there would otherwise ship silently.
	 */
	opened.length = 0;
	const client = seededClient({
		verification: {
			email_verified: false,
			signup_grant: "pending",
			grant_amount: 5,
		},
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				createElement(
					QueryClientProvider,
					{ client },
					createElement(RadientAccountSection, {}),
				),
			);
		});
		const button = [...container.querySelectorAll("button")].find((el) =>
			el.textContent.includes("Open verification page"),
		);
		assert.ok(button, "the callout's CTA must be rendered and pressable");
		await act(async () => {
			button.dispatchEvent(
				new bootstrapDOM.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.deepEqual(
			opened,
			["https://console.radienthq.com/dashboard/verification"],
			"a block with no claim_url must fall back to the console's verification page",
		);
	} finally {
		await act(async () => root.unmount());
		container.remove();
	}
});
