/**
 * The hub's Teams tab count: the public catalogue's total, and the org roster's
 * length, on the same strip as the other two views.
 *
 *     node --test scripts/agent-hub-teams-tab-count.test.mjs
 *
 * Count and tenant subscription claims, each measured off a mounted page
 * rather than read off source. The count has these five invariants:
 *
 * 1. THE PUBLIC COUNT IS `total_records`, NOT THE ROWS ON SCREEN. The public
 *    team catalogue is paginated, so a page of three rows under a catalogue of
 *    sixteen must not paint "3". The same total must appear on the library's own
 *    count line, because two observers of one query disagreeing about the
 *    number is the defect this surface exists to prevent.
 *
 * 2. ZERO IS A NUMBER. A catalogue holding no teams must render `0`, not a
 *    blank tab that reads as loading or broken.
 *
 * 3. THE COUNT FOLLOWS THE SCOPE CHIP, and each scope is ONE read: the public
 *    page observes page 1 and the library mounts on the same key, so the
 *    transport sees a single request; the org roster is read once through the
 *    credential proxy and the tab paints that roster's length (the route
 *    returns no total of its own).
 *
 * 4. THE FILTER SUPPRESSION IS THE AGENTS TAB'S, unchanged: an active search
 *    clears BOTH counts, and clearing the search brings them back.
 *
 * 5. AN UNRESOLVED OR FAILED READ RENDERS NOTHING. A tab that cannot know its
 *    number shows no number, rather than a zero it would have invented.
 *
 * The subscription drives the real switch and proxy, with controlled backend
 * replies and a ledger that distinguishes reads from explicit writes.
 *
 * WHAT THIS DOES NOT PROVE: that the live hub serves these shapes or that the
 * tab looks right. The mount is jsdom, not a browser; pixel proof belongs to
 * the evidence frames. What it does prove is the number's source, the zero
 * state, the scope switch and the single shared read - the four things the
 * change names.
 */

import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const FEATURE = "src/renderer/src/features/agent-hub";

/*
 * `@shared/config` builds the app's environment at module scope and throws in a
 * bare node import ("Failed to load configuration"). The page only reads
 * `apiConfig.radientBaseUrl`, so both aliases point at the same two-name stub -
 * the subpath needs its own file because esbuild's alias rewrites by prefix.
 */
const configStubPath = new URL(
	`./_hub-teams-tab-count-config-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(
	configStubPath,
	`export const apiConfig = { baseUrl: "http://127.0.0.1:1", radientBaseUrl: "https://hub.test" };
	export const config = {};
	export const setDiscoveredBackendUrl = () => {};`,
);
const apiConfigStubPath = new URL(
	`./_hub-teams-tab-count-api-config-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(
	apiConfigStubPath,
	`export const apiConfig = { baseUrl: "http://127.0.0.1:1", radientBaseUrl: "https://hub.test" };
	export const setDiscoveredBackendUrl = () => {};`,
);
/*
 * The page reaches `shared/themes` through the UI-preferences store, whose
 * store module builds the default theme at import time. That module's only MUI
 * VALUE is `createTheme`, and leaving `@mui/material/styles` external makes
 * Node's ESM resolver refuse the package's directory import (the package is
 * bundled-style, resolved by a bundler in the app). A passthrough factory is
 * enough to build the theme object the store reads a name from; nothing in
 * this test renders MUI.
 */
const muiStubPath = new URL(
	`./_hub-teams-tab-count-mui-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(
	muiStubPath,
	`export const createTheme = (options) => options;
	export const ThemeProvider = ({ children }) => children;`,
);

const mountBundle = await build({
	stdin: {
		contents: `
			export { AgentHubPage } from "./${FEATURE}/agent-hub-page";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
export { MemoryRouter,Routes,Route } from "react-router-dom";
export {AgentDetailsPage} from "./${FEATURE}/agent-details-page";
			export { defaultQueryOptions } from "@shared/api/query-client";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	loader: { ".css": "empty" },
	jsx: "automatic",
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
		"@shared/config": configStubPath.pathname,
		"@shared/config/api-config": apiConfigStubPath.pathname,
		"@mui/material/styles": muiStubPath.pathname,
	},
	write: false,
});
/*
 * The stubs go NOW, not in a hook: both bundles have inlined them by this point,
 * and a hook can run while a parallel build is still resolving its aliases (the
 * race the public-teams suite records).
 */
await unlink(configStubPath).catch(() => {});
await unlink(apiConfigStubPath).catch(() => {});
await unlink(muiStubPath).catch(() => {});
const mountPath = new URL(
	`./_hub-teams-tab-count-mount-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(mountPath, mountBundle.outputFiles[0].text);
after(async () => {
	await unlink(mountPath).catch(() => {});
});

/** One public team row, in the list form's own shape; the card reads these. */
const teamRow = (index, over = {}) => ({
	id: `team-${String(index).padStart(3, "0")}`,
	name:
		["support-desk", "data-quality", "release-crew"][index - 1] ??
		`team-${index}`,
	description: "A published team.",
	manager: "manager",
	project: "",
	version: "1.0.0",
	members: [{ role: "researcher", kind: "agent", count: 2 }],
	account_metadata: { name: "Damian Tran" },
	created_date: "2026-10-03T11:38:21.442Z",
	updated_at: "2026-10-03T11:38:21.442Z",
	...over,
});

const rows = (count) =>
	Array.from({ length: count }, (_, index) => teamRow(index + 1));

const membership = {
	tenant_id: "org-1",
	tenant_name: "Minerva",
	role: "admin",
	status: "active",
	is_home: true,
	plan: { status: "active", seats: 4 },
};

const jsonResponse = (status, body) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => body,
});

const ok = (result) => ({ status: 200, body: { result } });
/** The Radient proxy's two envelopes: `radientProxy` unwraps `data`. */
const proxy = (envelope) => ok({ data: envelope });

/*
 * jsdom installs these on its own `window`, while the shipped tree references
 * several by BARE identifier (`@radix-ui/react-select` reads `HTMLFormElement`
 * in a passive effect, React DOM reads `Node`/`Element` for `instanceof`), and
 * the mount bundle runs in Node's global scope. Copying them across is the
 * cheapest honest harness: the same globals a browser gives the app.
 */
const DOM_GLOBALS = [
	"HTMLElement",
	"HTMLFormElement",
	"HTMLInputElement",
	"HTMLButtonElement",
	"HTMLSelectElement",
	"HTMLAnchorElement",
	"HTMLDivElement",
	"Element",
	"Node",
	"NodeFilter",
	"Event",
	"MouseEvent",
	"CustomEvent",
	"KeyboardEvent",
	"FocusEvent",
	"Document",
	"DocumentFragment",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"ResizeObserver",
	"MutationObserver",
	"IntersectionObserver",
	"DOMRect",
	"navigator",
	"localStorage",
];

/** Copy the DOM globals a jsdom window owns onto `globalThis`; returns a restore. */
const installDomGlobals = (dom) => {
	const saved = new Map();
	for (const key of DOM_GLOBALS) {
		saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		let value;
		try {
			value = dom.window[key];
		} catch {
			value = undefined;
		}
		if (value === undefined) continue;
		try {
			Object.defineProperty(globalThis, key, {
				value,
				configurable: true,
				writable: true,
			});
		} catch {
			// A fixed engine global that refuses shadowing: the mount will name it if
			// it truly needed it, rather than this helper failing on an unrelated one.
		}
	}
	return () => {
		for (const [key, descriptor] of saved) {
			try {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			} catch {
				// Same rule as above: restore what can be restored.
			}
		}
	};
};

/**
 * Mount the shipped page with its desktop bridge and the public-hub fetch
 * stubbed, and the real transport, queries and components above them.
 *
 * `hub_skills` is deliberately ABSENT: this file is about the Teams tab, and
 * withholding the capability keeps the Skills tab (and its read) out of the
 * picture rather than making every assertion carry an unrelated one.
 */
const mountPage = async ({
	publicTotal = 9,
	publicPageRows = 3,
	orgTeamRows = 2,
	signedIn = false,
	withOrg = true,
	orgs = withOrg ? [membership] : [],
	subscriptionVersion,
	autoSyncVersion,
	subscriptionReply,
	failPublicTeams = false,
	/*
	 * The agent grid's own read, held open. The browse controls (search, scope,
	 * sort) are INERT once an empty hub settles - there is no query to clear - so
	 * the filter-suppression claim needs the cold-load state, where they are on
	 * screen, to type into. That is the state a reader's first paint has anyway.
	 */
	holdAgents = false,
	agentJourney = false,
} = {}) => {
	const dom = new JSDOM("<!doctype html><div id='root'></div>", {
		pretendToBeVisual: true,
		url: "http://localhost/",
	});
	const previous = {
		window: globalThis.window,
		document: globalThis.document,
		fetch: globalThis.fetch,
	};
	const restoreDomGlobals = installDomGlobals(dom);
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.IS_REACT_ACT_ENVIRONMENT = true;

	const agentRequests = [];
	const agent = {
		id: "agent-1",
		name: "support-writer",
		description: "Compose a reply.",
		categories: ["research"],
		tags: ["desk"],
		created_at: "2026-04-13T12:00:00Z",
		updated_at: "2026-04-13T12:00:00Z",
		download_count: 0,
		like_count: 0,
		favourite_count: 0,
		account_metadata: { name: "Publisher" },
	};
	// jsdom supplies no geometry for scrollIntoView, so exercise scrollTop on the directory itself.
	dom.window.HTMLElement.prototype.scrollIntoView = () => {};
	const publicTeamReads = [];
	const orgTeamReads = [];
	const bridgeReads = [];
	const subscriptionCalls = [];
	/*
	 * The gate a held agent read waits on, and the one call that opens it.
	 * TEARDOWN OPENS IT: a promise left pending keeps the lane's event loop alive
	 * after the last assertion, which node:test reports as the FILE failing while
	 * every test inside it passed (measured on the first run of this one).
	 */
	let openAgentsGate = () => {};
	const agentsGate = holdAgents
		? new Promise((resolve) => {
				openAgentsGate = resolve;
			})
		: Promise.resolve();

	const hubFetch = async (input) => {
		const url = new URL(String(input));
		if (url.pathname === "/v1/teams") {
			const page = Number(url.searchParams.get("page") ?? 1);
			const perPage = Number(url.searchParams.get("per_page"));
			publicTeamReads.push({ page, perPage });
			if (failPublicTeams) {
				return jsonResponse(500, { detail: "The catalogue is unavailable." });
			}
			return jsonResponse(200, {
				msg: "Teams listed successfully",
				result: {
					page,
					per_page: perPage,
					// The short page deliberately holds fewer rows than the total.
					total_pages: Math.max(1, Math.ceil(publicTotal / perPage)),
					total_records: publicTotal,
					records: rows(publicPageRows),
				},
			});
		}
		if (url.pathname.startsWith("/v1/teams/")) {
			publicTeamReads.push({ detail: decodeURIComponent(url.pathname) });
			const id = decodeURIComponent(url.pathname.split("/v1/teams/")[1]);
			const row = rows(publicPageRows).find((team) => team.id === id);
			return jsonResponse(200, {
				msg: "Team retrieved successfully",
				result: { ...row, instructions: "Screen, then report." },
			});
		}
		throw new Error(`unexpected public-hub fetch: ${url}`);
	};
	dom.window.fetch = hubFetch;
	globalThis.fetch = hubFetch;

	const bridge = async (request) => {
		bridgeReads.push(request.op ?? request.control?.operation);
		if (request.op === "capabilities") {
			return ok({
				desktop_contract: 1,
				desktop_available: true,
				desktop_auth: "bearer",
				features: {
					radient: 1,
					radient_org: 1,
					hub_links: 1,
					...(autoSyncVersion === undefined
						? {}
						: { org_auto_sync: autoSyncVersion }),
					...(subscriptionVersion === undefined
						? {}
						: { org_team_subscription: subscriptionVersion }),
				},
			});
		}
		if (request.op === "hub.links") {
			return ok({ links: [], unresolved: [] });
		}
		if (request.op === "radient.request") {
			switch (request.control?.operation) {
				case "account":
					if (!signedIn) {
						return {
							status: 409,
							body: { detail: "Sign in to Radient to access your account" },
						};
					}
					return proxy({
						account: {
							id: "acct-1",
							tenant_id: "tenant-1",
							email: "dana@example.com",
							name: "Dana Whitfield",
							role: "member",
						},
						identity: {
							email: "dana@example.com",
							provider: "radient",
							provider_id: "provider-1",
						},
					});
				case "memberships.list":
					return proxy({
						msg: "Memberships listed successfully",
						result: { memberships: orgs },
					});
				case "org_auto_sync.get":
				case "org_auto_sync.set":
				case "org_team_subscription.get":
				case "org_team_subscription.set":
					subscriptionCalls.push(request.control);
					return subscriptionReply?.(request.control) ?? { status: 422 };
				case "agents.get":
					return proxy({ msg: "Agent retrieved successfully", result: agent });
				case "agents.list":
				case "org_agents.list":
					if (holdAgents) {
						await agentsGate;
					}
					agentRequests.push(request.control.query);
					if (agentJourney)
						return proxy({
							msg: "Agents listed successfully",
							result: {
								page: Number(request.control.query?.page ?? 1),
								per_page: 12,
								total_pages: 2,
								total_records: 13,
								records: [agent],
							},
						});
					return proxy({
						msg: "Agents listed successfully",
						result: {
							page: 1,
							per_page: 12,
							total_pages: 0,
							total_records: 0,
							records: [],
						},
					});
				case "org_teams.list": {
					const tenant = request.control?.tenant_id;
					orgTeamReads.push(tenant);
					return proxy({
						msg: "Teams listed successfully",
						result: { teams: rows(orgTeamRows) },
					});
				}
				default:
					return {
						status: 404,
						body: { detail: `unknown operation ${request.control?.operation}` },
					};
			}
		}
		return { status: 404, body: { detail: `unknown op ${request.op}` } };
	};
	dom.window.api = { desktop: { request: bridge } };

	const mod = await import(mountPath.href);
	const { createRoot } = await import("react-dom/client");
	const queryClient = new mod.QueryClient({
		defaultOptions: {
			queries: { ...mod.defaultQueryOptions.queries, retry: false, gcTime: 0 },
			mutations: { ...mod.defaultQueryOptions.mutations, gcTime: 0 },
		},
	});
	// Preserve cached subscription reads/refusals across scope visits just as the
	// app does. The fixture clears them at teardown rather than starting GC timers.
	for (const mode of ["org-team-subscription", "org-auto-sync"])
		queryClient.setQueryDefaults([mode], { gcTime: Number.POSITIVE_INFINITY });
	const root = createRoot(dom.window.document.getElementById("root"));
	await act(async () => {
		root.render(
			React.createElement(
				mod.QueryClientProvider,
				{ client: queryClient },
				React.createElement(
					mod.MemoryRouter,
					{ initialEntries: ["/agent-hub"] },
					React.createElement(
						mod.Routes,
						null,
						React.createElement(mod.Route, {
							path: "/agent-hub",
							element: React.createElement(mod.AgentHubPage),
						}),
						React.createElement(mod.Route, {
							path: "/agent-hub/:agentId",
							element: React.createElement(mod.AgentDetailsPage),
						}),
					),
				),
			),
		);
	});

	return {
		dom,
		queryClient,
		publicTeamReads,
		orgTeamReads,
		agentRequests,
		bridgeReads,
		subscriptionCalls,
		teardown: async () => {
			openAgentsGate();
			await act(async () => root.unmount());
			// Radix defers focus restoration; keep its CustomEvent in this DOM realm.
			await new Promise((resolve) => setTimeout(resolve, 0));
			for (const mutation of queryClient.getMutationCache().getAll()) {
				mutation.destroy();
			}
			// React Query keeps a gc timer per cached query; without this the
			// process lives ten more minutes and the suite's lane bound reads it as
			// a stall.
			queryClient.clear();
			dom.window.close();
			restoreDomGlobals();
			globalThis.window = previous.window;
			globalThis.document = previous.document;
			globalThis.fetch = previous.fetch;
			globalThis.IS_REACT_ACT_ENVIRONMENT = false;
		},
	};
};

const tab = (dom, value) =>
	dom.window.document.querySelector(`[data-testid="agent-hub-view-${value}"]`);

/** The count span inside a tab, or null when the tab rendered no number. */
const tabCount = (dom, value) =>
	tab(dom, value)?.querySelector("span")?.textContent ?? null;

/*
 * A REAL PRESS, in the order a browser sends it. Radix's `TabsTrigger`
 * activates on `mousedown` (and on focus), not on `click` alone - a bare
 * `click` event left the tab unchanged, which is how this file's sibling
 * (the skills count) first reported its library missing.
 */
const click = async (dom, element) => {
	assert.ok(element, "the control to press exists");
	await act(async () => {
		const init = { bubbles: true, cancelable: true, button: 0 };
		element.dispatchEvent(new dom.window.MouseEvent("mousedown", init));
		element.dispatchEvent(new dom.window.MouseEvent("mouseup", init));
		element.dispatchEvent(new dom.window.MouseEvent("click", init));
	});
};

/**
 * Type into a React-controlled input the way a browser does.
 *
 * Assigning `.value` directly is swallowed by React's value tracker, so the
 * native setter is called first and then the `input` event is dispatched - the
 * pair that makes React read the new value and fire `onChange`.
 */
const type = async (dom, element, value) => {
	assert.ok(element, "the input to type into exists");
	await act(async () => {
		const setter = Object.getOwnPropertyDescriptor(
			dom.window.HTMLInputElement.prototype,
			"value",
		)?.set;
		setter?.call(element, value);
		element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
};

/**
 * Flush until `predicate` holds, or fail by name. Query settles land in
 * microtasks the render's own `act` does not flush, so every assertion after an
 * action needs this; the bound is the rig's, so a fixture that never settles
 * fails loudly rather than hanging the runner.
 *
 * THE STEP IS 20MS, NOT 0. React Query's retry delay before the second attempt
 * is a real second (its default), so a zero-delay loop expires before a 500's
 * retry has even been issued. 200 x 20ms is a four-second budget, and the
 * retry test below waits for the query's own `error` state rather than for the
 * tab, which is blank in every state before success.
 */
const settle = async (predicate, label) => {
	for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
	}
	assert.ok(predicate(), label);
};

const text = (dom) => dom.window.document.body.textContent ?? "";

/*
 * The library's count sentence, held at the top level: a regex literal inside a
 * callback is what `useTopLevelRegex` reports, and hoisting changes nothing
 * about what is asserted.
 */
const SIXTEEN_TEAMS = /16 teams in the public hub/;

test("the public Teams tab counts total_records, not the page's rows", async () => {
	const mounted = await mountPage({ publicTotal: 16, publicPageRows: 3 });
	try {
		await settle(
			() => tabCount(mounted.dom, "teams") === "16",
			"the tab carries the catalogue's total",
		);
		assert.equal(
			tab(mounted.dom, "teams")?.textContent?.startsWith("Teams"),
			true,
			"the count sits on the Teams tab, whose label it follows",
		);
		assert.equal(
			tab(mounted.dom, "teams").getAttribute("aria-selected"),
			"true",
		);
		assert.equal(
			mounted.dom.window.document.querySelector('[role="tab"]'),
			tab(mounted.dom, "teams"),
		);
		assert.equal(
			mounted.publicTeamReads.length,
			1,
			"the tab count is one read, issued before the tab is opened",
		);
		assert.deepEqual(
			mounted.publicTeamReads[0],
			{ page: 1, perPage: 100 },
			"and it observes the library's own page 1",
		);

		await click(mounted.dom, tab(mounted.dom, "teams"));
		await settle(
			() => SIXTEEN_TEAMS.test(text(mounted.dom)),
			"the library's own count line states the same total",
		);
		assert.equal(
			mounted.dom.window.document.querySelectorAll(
				'[data-testid="agent-hub-public-team"]',
			).length,
			3,
			"the page really holds fewer rows than the total it reports",
		);
		// Glass targets the element painting the sunken fill, not the input inside it.
		const { document } = mounted.dom.window;
		assert.ok(
			document.querySelector(
				'.bg-sunken[data-glass-well] > [data-testid="agent-hub-public-teams-search"]',
			),
			"the search well follows canvas glass",
		);
		assert.ok(
			document.querySelector(
				'[data-testid="agent-hub-public-teams-signed-out"] button.bg-sunken[data-glass-well]',
			),
			"the signed-out settings action follows canvas glass",
		);
		assert.equal(
			mounted.publicTeamReads.length,
			1,
			"the library's first page shares the tab's cache entry",
		);
		/*
		 * LIST entries only: a card that is not open still registers the DETAIL
		 * observer under `publicTeamKeys.detail("")`, and that disabled entry is not
		 * one of the two observers this claim is about.
		 */
		const entries = mounted.queryClient
			.getQueryCache()
			.findAll({ queryKey: ["public-teams", "list"] });
		assert.equal(
			entries.length,
			1,
			"the tab and the library are one cache entry, not two observers of two reads",
		);
		assert.deepEqual(
			entries[0].queryKey,
			["public-teams", "list", { page: 1, perPage: 100 }],
			"under the key the library's first page registers",
		);
	} finally {
		await mounted.teardown();
	}
});

test("zero renders as 0 on the tab, never as a blank tab", async () => {
	const mounted = await mountPage({ publicTotal: 0, publicPageRows: 0 });
	try {
		await settle(
			() => tabCount(mounted.dom, "teams") === "0",
			"a zero total is a rendered number",
		);
		assert.equal(
			mounted.dom.window.document.querySelectorAll(
				'[data-testid="agent-hub-public-team"]',
			).length,
			0,
			"the catalogue really is empty",
		);
		await click(mounted.dom, tab(mounted.dom, "teams"));
		await settle(
			() =>
				(
					mounted.dom.window.document.querySelector(
						'[data-testid="agent-hub-public-teams-empty"]',
					)?.textContent ?? ""
				).includes("No teams have been published"),
			"the library states the same empty catalogue",
		);
	} finally {
		await mounted.teardown();
	}
});

test("the count follows the scope chip, and each scope is one read", async () => {
	const mounted = await mountPage({
		publicTotal: 9,
		publicPageRows: 3,
		orgTeamRows: 2,
		signedIn: true,
	});
	try {
		await settle(
			() => tabCount(mounted.dom, "teams") === "9",
			"the public total is the first scope's number",
		);
		await settle(
			() =>
				mounted.dom.window.document.querySelector(
					'[data-testid="agent-hub-scope-org-org-1"]',
				) !== null,
			"the organization chip is offered to an entitled member",
		);
		const orgChip = mounted.dom.window.document.querySelector(
			'[data-testid="agent-hub-scope-org-org-1"]',
		);

		assert.ok(
			orgChip.parentElement.matches(".bg-sunken[data-glass-well]"),
			"the scope track follows canvas glass",
		);
		await click(mounted.dom, orgChip);
		await settle(
			() => tabCount(mounted.dom, "teams") === "2",
			"the tab follows the scope chip to the organization's roster length",
		);
		const directory = mounted.dom.window.document.querySelector(
			'[data-testid="org-teams"]',
		);
		await type(
			mounted.dom,
			directory.querySelector('input[type="search"]'),
			"support desk",
		);
		assert.equal(directory.querySelectorAll("[data-hub-item]").length, 1);
		assert.ok(directory.textContent.includes("Support Desk"));
		assert.deepEqual(
			mounted.orgTeamReads,
			["org-1"],
			"the org roster was read once, through the credential proxy",
		);

		await click(
			mounted.dom,
			mounted.dom.window.document.querySelector(
				'[data-testid="agent-hub-scope-public"]',
			),
		);
		await settle(
			() => tabCount(mounted.dom, "teams") === "9",
			"and back to the public total",
		);
		assert.equal(
			mounted.publicTeamReads.length,
			1,
			"the public total is still served from the scope's one cache entry",
		);
	} finally {
		await mounted.teardown();
	}
});

test("an active search clears the count, and clearing it restores the number", async () => {
	const mounted = await mountPage({
		publicTotal: 9,
		publicPageRows: 3,
		holdAgents: true,
	});
	try {
		await settle(
			() => tabCount(mounted.dom, "teams") === "9",
			"the unfiltered tab carries its number",
		);
		await click(mounted.dom, tab(mounted.dom, "agents"));
		const search = mounted.dom.window.document.querySelector(
			'[data-testid="agent-hub-search"]',
		);
		await type(mounted.dom, search, "support");
		await settle(
			() => tabCount(mounted.dom, "teams") === null,
			"an active search suppresses the Teams count, as it does the Agents one",
		);
		assert.equal(
			tabCount(mounted.dom, "agents"),
			null,
			"the Agents tab is suppressed by the same filter",
		);

		await type(mounted.dom, search, "");
		await settle(
			() => tabCount(mounted.dom, "teams") === "9",
			"clearing the search brings the number back",
		);
	} finally {
		await mounted.teardown();
	}
});

test("agent preview, full details and Back preserve search, page, scroll and focus", async () => {
	const mounted = await mountPage({ agentJourney: true });
	try {
		const { dom } = mounted;
		const { document } = dom.window;
		const query = (selector) => document.querySelector(selector);
		const search = () => query('[data-testid="agent-hub-search"]');
		const trigger = () =>
			query('[data-agent-id="agent-1"] button[aria-expanded]');
		await settle(() => tabCount(dom, "agents") === "13", "agents load");
		// The onboarding tour uses focus to select Agents through Radix's automatic activation.
		await act(async () => tab(dom, "agents").focus());
		await settle(() => search(), "focus follows the Agents tab");
		assert.equal(
			query('[data-testid="agent-hub-category"][role="combobox"]')?.textContent,
			"All categories",
		);
		await type(dom, search(), "support");
		await settle(
			() => mounted.agentRequests.at(-1)?.name === "support",
			"real query submitted",
		);
		await click(dom, query('[aria-label="Next page"]'));
		await settle(() => text(dom).includes("Page 2 of 2"), "agent page changed");
		const details = () => query('[data-testid="agent-hub-full-details"]');
		const dialog = () => query('[role="dialog"]');
		const headingFocused = () =>
			document.activeElement === dialog()?.querySelector("h2");
		assert.equal(trigger().getAttribute("aria-expanded"), "false");
		await click(dom, details());
		await settle(
			() => query('[aria-label="Back to Agent Hub"]') && !trigger(),
			"collapsed agent has a direct full details action",
		);
		await click(dom, query('[aria-label="Back to Agent Hub"]'));
		await settle(
			() => trigger() && text(dom).includes("Page 2 of 2"),
			"returned to second page",
		);
		assert.equal(trigger().getAttribute("aria-expanded"), "false");
		await click(dom, trigger());
		assert.ok(headingFocused(), "the preview starts at its title, never Like");
		assert.ok(!query('[role="tooltip"]'));
		await act(async () => {
			document.activeElement.dispatchEvent(
				new dom.window.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await settle(
			() => !dialog() && document.activeElement === trigger(),
			"one Escape closes the preview and restores focus",
		);
		await click(dom, trigger());
		assert.ok(dialog().querySelector('[data-testid="agent-like-heart"]'));
		assert.equal(query('[data-testid="agent-like-count"]'), null);
		assert.equal(query('[data-testid="agent-favourite-count"]'), null);
		assert.equal(trigger().getAttribute("aria-expanded"), "true");
		assert.ok(document.getElementById(trigger().getAttribute("aria-controls")));
		trigger().closest("[data-lo-pane-edge-cues]").scrollTop = 64;
		await click(
			dom,
			dialog().querySelector('[data-testid="agent-hub-full-details"]'),
		);
		await settle(
			() => query('[aria-label="Back to Agent Hub"]') && !trigger(),
			"agent detail route",
		);
		await click(dom, query('[aria-label="Back to Agent Hub"]'));
		await settle(
			() => trigger() && text(dom).includes("Page 2 of 2"),
			"returned to second page",
		);
		assert.equal(search().value, "support");
		assert.equal(trigger().getAttribute("aria-expanded"), "true");
		assert.ok(
			headingFocused(),
			"Back restores focus inside the reopened preview",
		);
		assert.equal(trigger().closest("[data-lo-pane-edge-cues]").scrollTop, 64);
		assert.equal(tab(dom, "agents").getAttribute("aria-selected"), "true");
	} finally {
		await mounted.teardown();
	}
});
test("a failed catalogue read leaves the tab blank, not zero", async () => {
	const mounted = await mountPage({ failPublicTeams: true });
	try {
		await settle(
			() =>
				mounted.queryClient.getQueryState([
					"public-teams",
					"list",
					{ page: 1, perPage: 100 },
				])?.status === "error",
			"the public catalogue really failed (its one retry included)",
		);
		assert.equal(
			tabCount(mounted.dom, "teams"),
			null,
			"the tab renders no number after a failure",
		);
		assert.equal(
			tab(mounted.dom, "teams")?.querySelector("span"),
			null,
			"there is no count span to misread as zero",
		);
		await click(mounted.dom, tab(mounted.dom, "teams"));
		await settle(
			() =>
				mounted.dom.window.document.querySelector(
					'[data-testid="agent-hub-public-teams-error"]',
				) !== null,
			"the library states the failure it shares",
		);
	} finally {
		await mounted.teardown();
	}
});

const orgChip = (dom, scope = "org-org-1") =>
	dom.window.document.querySelector(`[data-testid="agent-hub-scope-${scope}"]`);
const subscriptionRow = (dom) =>
	dom.window.document.querySelector('[data-testid="org-team-subscription"]');
const subscriptionSwitch = (dom) =>
	subscriptionRow(dom)?.querySelector('[role="switch"]');
const checked = (dom) => subscriptionSwitch(dom)?.getAttribute("aria-checked");
const subscriptionStatus = (dom) =>
	subscriptionRow(dom)?.querySelector("output")?.textContent;
const subscriptionRetry = (dom) =>
	subscriptionRow(dom)?.querySelector('button:not([role="switch"])');
const subscriptionReady = (dom, enabled) =>
	checked(dom) === String(enabled) &&
	!subscriptionSwitch(dom).hasAttribute("aria-disabled");
const preference = (enabled) => ok({ data: { enabled } });
const subscriptionRefusal = (status, code) => ({
	status,
	body: { detail: { code, message: "Synthetic subscription refusal" } },
});
const subscriptionRead = (tenant_id = "org-1") => ({
	operation: "org_team_subscription.get",
	account_id: "acct-1",
	tenant_id,
});

const openOrg = async (dom, scope) => {
	await settle(() => orgChip(dom, scope), "the eligible scope is available");
	await click(dom, orgChip(dom, scope));
};

test("the subscription is not offered or requested outside an eligible, capable private scope", async (t) => {
	for (const [label, options, enterOrg] of [
		["public (signed in)", { subscriptionVersion: 1 }, false],
		["signed out", { signedIn: false, subscriptionVersion: 1 }, false],
		[
			"inactive team plan",
			{
				subscriptionVersion: 1,
				orgs: [
					{ ...membership, plan: { ...membership.plan, status: "canceled" } },
				],
			},
			false,
		],
		[
			"inactive membership",
			{
				subscriptionVersion: 1,
				orgs: [{ ...membership, status: "disabled" }],
			},
			false,
		],
		["legacy backend", {}, true],
		["insufficient feature version", { subscriptionVersion: 0 }, true],
	]) {
		await t.test(label, async () => {
			const mounted = await mountPage({
				signedIn: true,
				autoSyncVersion: enterOrg ? 0 : 1,
				...options,
			});
			const { dom } = mounted;
			try {
				await settle(
					() => tabCount(dom, "teams") === "9",
					"public catalogue loaded",
				);
				if (enterOrg) {
					await openOrg(dom);
					await settle(
						() => tabCount(dom, "teams") === "2",
						"private catalogue loaded",
					);
				} else if (label === "public (signed in)") {
					await settle(
						() => orgChip(dom),
						"signed-in private scope exists but is not selected",
					);
				} else {
					await settle(
						() => mounted.queryClient.isFetching() === 0,
						"account and applicable membership reads settled",
					);
					assert.equal(orgChip(dom), null);
				}
				await click(dom, tab(dom, "teams"));
				assert.equal(subscriptionRow(dom), null);
				assert.equal(autoSyncRow(dom), null);
				assert.deepEqual(mounted.subscriptionCalls, []);
			} finally {
				await mounted.teardown();
			}
		});
	}
});

const autoSyncRow = (dom) =>
	dom.window.document.querySelector('[data-testid="org-auto-sync"]');
const syncTrigger = (dom) =>
	autoSyncRow(dom)?.querySelector("button[aria-expanded]");
const syncChoice = (dom, name) =>
	autoSyncRow(dom)?.querySelector(`[role="checkbox"][aria-label="${name}"]`);
const syncAction = (dom, name) =>
	[...autoSyncRow(dom).querySelectorAll("button")].find(
		(button) => button.textContent === name,
	);
const syncStatus = (dom) =>
	autoSyncRow(dom)?.querySelector("output")?.textContent;
const allKinds = { team: true, agent: true, skill: true, subscribe: false };
const noKinds = { team: false, agent: false, skill: false, subscribe: false };
const updates = "Also subscribe to updates";
const selection = ({ team, agent, skill, subscribe }) => ({
	team,
	agent,
	skill,
	subscribe,
});
const syncRead = (tenantId) => ({
	...subscriptionRead(tenantId),
	operation: "org_auto_sync.get",
});

test("a stale mounted private selection cannot reverse another writer's Teams opt-out", async () => {
	let current = allKinds;
	const mounted = await mountPage({
		signedIn: true,
		autoSyncVersion: 1,
		subscriptionReply: ({ payload }) => {
			if (!payload) return ok({ data: current });
			if (payload.expected?.team !== current.team)
				return subscriptionRefusal(409, "org_auto_sync_changed");
			current = selection(payload);
			return ok({ data: current });
		},
	});
	const { dom, queryClient, subscriptionCalls } = mounted;
	try {
		await openOrg(dom);
		await settle(() => syncTrigger(dom), "initial selection");
		await click(dom, syncTrigger(dom));
		current = { ...allKinds, team: false };
		await click(dom, syncChoice(dom, "Skills"));
		await settle(
			() => subscriptionCalls.length >= 2 && !queryClient.isMutating(),
			"write settled",
		);
		assert.equal(current.team, false, "Skills must not re-enable Teams");
		await settle(
			() => syncChoice(dom, "Teams").getAttribute("aria-checked") === "false",
			"reloaded the concurrent change",
		);
		assert.equal(
			syncStatus(dom),
			"This policy changed elsewhere. Review the latest values before trying again.",
		);
		assert.equal(autoSyncRow(dom).querySelector("output + button"), null);
		assert.deepEqual(subscriptionCalls, [
			syncRead(),
			subscriptionCalls[1],
			syncRead(),
		]);
		assert.deepEqual(subscriptionCalls[1].payload.expected, allKinds);
		await click(dom, syncChoice(dom, "Skills"));
		await settle(() => !current.skill, "a new, deliberate edit is accepted");
		assert.deepEqual(subscriptionCalls[3].payload.expected, {
			...allKinds,
			team: false,
		});
		assert.equal(current.team, false);
	} finally {
		await mounted.teardown();
	}
});

test("a replayed private receipt after a dropped reply cannot resurrect Teams", async () => {
	let current = allKinds;
	let receipt;
	const mounted = await mountPage({
		signedIn: true,
		autoSyncVersion: 1,
		subscriptionReply: ({ payload }) => {
			if (!payload) return ok({ data: current });
			if (receipt) return ok({ data: receipt });
			receipt = selection(payload);
			current = receipt;
			return { status: 503 };
		},
	});
	const { dom, subscriptionCalls } = mounted;
	try {
		await openOrg(dom);
		await settle(() => syncTrigger(dom), "initial selection");
		await click(dom, syncTrigger(dom));
		await click(dom, syncChoice(dom, "Skills"));
		await settle(
			() => syncStatus(dom) === "Couldn’t confirm the change.",
			"lost reply",
		);
		current = { ...current, team: false };
		await click(dom, orgChip(dom, "public"));
		await openOrg(dom);
		await settle(
			() =>
				subscriptionCalls.length === 3 &&
				syncStatus(dom) === "Couldn’t confirm the change.",
			"uncertain intent retained across remount",
		);
		await click(dom, syncTrigger(dom));
		assert.equal(
			syncChoice(dom, "Teams").getAttribute("aria-checked"),
			"false",
		);
		await click(dom, autoSyncRow(dom).querySelector("output + button"));
		await settle(
			() => subscriptionCalls.length >= 4 && !syncStatus(dom),
			"replay settled",
		);
		assert.deepEqual(subscriptionCalls[3], subscriptionCalls[1]);
		assert.equal(
			syncChoice(dom, "Teams").getAttribute("aria-checked"),
			"false",
			"receipt is not current state",
		);
		assert.deepEqual(subscriptionCalls.slice(4), [syncRead()]);
	} finally {
		await mounted.teardown();
	}
});

test("a failed reconciliation keeps stale values locked and retries only the read", async (t) => {
	for (const conflict of [true, false]) {
		await t.test(conflict ? "stale selection" : "receipt replay", async () => {
			const refresh = Promise.withResolvers();
			let reads = 0;
			let writes = 0;
			const mounted = await mountPage({
				signedIn: true,
				autoSyncVersion: 1,
				subscriptionReply: ({ payload }) => {
					if (!payload) {
						if (++reads === 1) return ok({ data: allKinds });
						if (reads === 2) return refresh.promise;
						return ok({ data: { ...allKinds, team: false } });
					}
					writes++;
					if (conflict)
						return subscriptionRefusal(409, "org_auto_sync_changed");
					return writes === 1
						? { status: 503 }
						: ok({ data: selection(payload) });
				},
			});
			const { dom, subscriptionCalls } = mounted;
			const retry = () => autoSyncRow(dom).querySelector("output + button");
			try {
				await openOrg(dom);
				await settle(() => syncTrigger(dom), "initial selection");
				await click(dom, syncTrigger(dom));
				await click(dom, syncChoice(dom, updates));
				if (!conflict) {
					await settle(retry, "an uncertain write offers receipt retry");
					await click(dom, retry());
				}
				// The refusal and the read it triggers can both finish in microtasks,
				// before React Query's timer tells the page to paint "saving". So wait
				// for the painted lock; the read stays open until `refresh` resolves.
				await settle(
					() =>
						reads === 2 &&
						syncChoice(dom, updates).getAttribute("aria-disabled") === "true",
					"the controls lock while the authoritative read is open",
				);
				const optIn = syncChoice(dom, updates);
				assert.equal(optIn.getAttribute("aria-checked"), "false");
				await click(dom, optIn);
				refresh.resolve({ status: 503 });
				await settle(
					() => syncStatus(dom).includes("Couldn’t load sync settings."),
					"read failed",
				);
				if (conflict)
					assert.ok(syncStatus(dom).includes("This policy changed elsewhere."));
				assert.equal(optIn.getAttribute("aria-disabled"), "true");
				await click(dom, retry());
				await settle(
					() => !optIn.hasAttribute("aria-disabled"),
					"fresh read unlocked the controls",
				);
				assert.equal(
					syncChoice(dom, "Teams").getAttribute("aria-checked"),
					"false",
				);
				assert.deepEqual(subscriptionCalls.slice(-2), [syncRead(), syncRead()]);
				assert.equal(writes, conflict ? 1 : 2);
			} finally {
				refresh.resolve({ status: 503 });
				await mounted.teardown();
			}
		});
	}
});

test("one private selector follows tabs and keeps the updates opt-in independent for all eight category combinations", async () => {
	const mounted = await mountPage({
		signedIn: true,
		orgTeamRows: 0,
		orgs: [{ ...membership, role: "member" }],
		autoSyncVersion: 1,
		subscriptionVersion: 1,
		subscriptionReply: ({ payload }) =>
			ok({ data: payload ? selection(payload) : allKinds }),
	});
	const { dom, subscriptionCalls } = mounted;
	try {
		await openOrg(dom);
		await settle(() => subscriptionCalls.length > 0, "preference loaded");
		assert.deepEqual(subscriptionCalls, [syncRead()]);
		assert.equal(subscriptionRow(dom), null);
		await settle(
			() =>
				syncTrigger(dom)?.textContent ===
				"Auto-download · Everything · New items only",
			"confirmed all",
		);
		const trigger = syncTrigger(dom);
		assert.equal(trigger.getAttribute("aria-expanded"), "false");
		assert.equal(syncChoice(dom, "Teams"), null);
		await click(dom, trigger);
		await click(dom, tab(dom, "teams"));
		await settle(
			() => tabCount(dom, "teams") === "0",
			"empty private catalogue",
		);
		assert.equal(syncTrigger(dom), trigger);
		assert.equal(trigger.getAttribute("aria-expanded"), "true");
		assert.ok(
			autoSyncRow(dom).textContent.includes(
				"Existing subscriptions stay as they are.",
			),
		);
		assert.equal(
			autoSyncRow(dom).querySelectorAll('[role="checkbox"]').length,
			4,
		);
		assert.equal(
			syncChoice(dom, updates).getAttribute("aria-checked"),
			"false",
		);
		const requests = new Set();
		let previous = allKinds;
		const save = async (label, desired, summary) => {
			const suffix =
				summary === "Off"
					? ""
					: desired.subscribe
						? " · With updates"
						: " · New items only";
			await click(dom, syncChoice(dom, label) ?? syncAction(dom, label));
			await settle(
				() =>
					subscriptionCalls.length === requests.size + 2 &&
					trigger.textContent === `Auto-download · ${summary}${suffix}` &&
					!syncStatus(dom) &&
					!syncChoice(dom, "Teams").hasAttribute("aria-disabled"),
				`confirmed ${summary}`,
			);
			const { request_id, ...intent } = subscriptionCalls.at(-1);
			assert.ok(request_id && !requests.has(request_id));
			requests.add(request_id);
			assert.deepEqual(intent, {
				...syncRead(),
				operation: "org_auto_sync.set",
				payload: { ...desired, expected: previous },
			});
			previous = desired;
			for (const [name, kind] of [
				["Teams", "team"],
				["Agents", "agent"],
				["Skills", "skill"],
				[updates, "subscribe"],
			]) {
				assert.equal(
					syncChoice(dom, name).getAttribute("aria-checked"),
					String(desired[kind]),
				);
			}
			const optIn = syncChoice(dom, updates);
			assert.equal(optIn.disabled, summary === "Off");
			if (optIn.disabled) {
				assert.ok(
					autoSyncRow(dom).textContent.includes(
						"Select a category to enable updates.",
					),
				);
				await click(dom, optIn);
				assert.equal(subscriptionCalls.length, requests.size + 1);
			}
		};
		for (const subscribe of [false, true]) {
			if (subscribe)
				await save(updates, { ...allKinds, subscribe }, "Everything");
			for (const [label, categories, summary] of [
				["Clear all", noKinds, "Off"],
				["Skills", { ...noKinds, skill: true }, "Skills"],
				["Teams", { ...allKinds, agent: false }, "Teams, Skills"],
				["Skills", { ...noKinds, team: true }, "Teams"],
				["Agents", { ...allKinds, skill: false }, "Teams, Agents"],
				["Teams", { ...noKinds, agent: true }, "Agents"],
				["Skills", { ...allKinds, team: false }, "Agents, Skills"],
				["Select all", allKinds, "Everything"],
			])
				await save(label, { ...categories, subscribe }, summary);
		}
		await save(updates, allKinds, "Everything");
		await click(dom, trigger);
		assert.equal(syncChoice(dom, "Skills"), null);
		await click(dom, orgChip(dom, "public"));
		assert.equal(autoSyncRow(dom), null);
		assert.equal(subscriptionCalls.length, 19);
	} finally {
		await mounted.teardown();
	}
});

test("auto-sync fails closed on malformed reads, then retries a mismatched ack with the same full intent and focus", async () => {
	let reads = 0;
	let writes = 0;
	let finishWrite;
	const pending = new Promise((resolve) => {
		finishWrite = resolve;
	});
	const mounted = await mountPage({
		signedIn: true,
		autoSyncVersion: 1,
		subscriptionReply: ({ payload }) => {
			if (!payload)
				return ok({
					data:
						++reads === 1
							? { team: true, skill: "false" }
							: { ...allKinds, skill: !writes },
				});
			return ++writes === 1 ? pending : ok({ data: selection(payload) });
		},
	});
	const { dom, subscriptionCalls } = mounted;
	try {
		await openOrg(dom);
		await settle(
			() => syncStatus(dom) === "Couldn’t load sync settings.",
			"malformed read is not Off",
		);
		assert.equal(syncTrigger(dom), null);
		const retryRead = autoSyncRow(dom).querySelector("button");
		await act(async () => retryRead.focus());
		await click(dom, retryRead);
		await settle(
			() =>
				syncTrigger(dom) &&
				dom.window.document.activeElement === syncTrigger(dom),
			"read retry restores focus",
		);
		await click(dom, syncTrigger(dom));
		const skills = syncChoice(dom, "Skills");
		skills.focus();
		await click(dom, skills);
		await settle(() => syncStatus(dom) === "Saving...", "write is pending");
		assert.equal(skills.getAttribute("aria-checked"), "true");
		assert.equal(skills.getAttribute("aria-disabled"), "true");
		assert.equal(dom.window.document.activeElement, skills);
		await click(dom, syncChoice(dom, "Teams"));
		await click(dom, syncAction(dom, "Clear all"));
		assert.equal(writes, 1);
		await click(dom, syncChoice(dom, updates));
		assert.equal(writes, 1);
		finishWrite(ok({ data: { ...allKinds, skill: false, subscribe: true } }));
		await settle(
			() => syncStatus(dom) === "Couldn’t confirm the change.",
			"update consent differs from intent",
		);
		assert.equal(
			syncTrigger(dom).textContent,
			"Auto-download · Everything · New items only",
		);
		await click(dom, skills);
		assert.equal(writes, 1);
		const retryWrite = autoSyncRow(dom).querySelector("output + button");
		await act(async () => retryWrite.focus());
		await click(dom, retryWrite);
		await settle(
			() =>
				skills.getAttribute("aria-checked") === "false" &&
				dom.window.document.activeElement === syncTrigger(dom),
			"retry acknowledges the selection and restores focus",
		);
		assert.deepEqual(subscriptionCalls, [
			syncRead(),
			syncRead(),
			subscriptionCalls[2],
			subscriptionCalls[2],
			syncRead(),
		]);
	} finally {
		await mounted.teardown();
	}
});

test("a private sync write cannot leak across tenants or be overtaken by a remount read", async () => {
	const write = Promise.withResolvers();
	const stale = Promise.withResolvers();
	let reads = 0;
	const mounted = await mountPage({
		signedIn: true,
		orgs: [
			membership,
			{ ...membership, tenant_id: "org-2", tenant_name: "Northwind" },
		],
		autoSyncVersion: 1,
		subscriptionReply: ({ payload, tenant_id }) => {
			if (payload) return write.promise;
			if (tenant_id === "org-2") return ok({ data: noKinds });
			return ++reads === 1 ? ok({ data: allKinds }) : stale.promise;
		},
	});
	const { dom, subscriptionCalls } = mounted;
	try {
		await openOrg(dom);
		await settle(() => syncTrigger(dom), "first tenant preference loaded");
		await click(dom, syncTrigger(dom));
		await click(dom, syncChoice(dom, "Agents"));
		await settle(
			() => syncStatus(dom) === "Saving...",
			"first tenant save pending",
		);
		await openOrg(dom, "org-org-2");
		await settle(
			() => syncTrigger(dom)?.textContent.endsWith("Off"),
			"other tenant has its own selection",
		);
		assert.equal(syncTrigger(dom).getAttribute("aria-expanded"), "false");
		await openOrg(dom);
		await settle(
			() => reads === 2 && syncStatus(dom) === "Saving...",
			"remount sees pending intent",
		);
		await click(dom, syncTrigger(dom));
		assert.equal(
			syncChoice(dom, "Agents").getAttribute("aria-checked"),
			"true",
		);
		await click(dom, syncChoice(dom, "Skills"));
		assert.deepEqual(
			subscriptionCalls.map(({ tenant_id, operation }) => [
				tenant_id,
				operation,
			]),
			[
				["org-1", "org_auto_sync.get"],
				["org-1", "org_auto_sync.set"],
				["org-2", "org_auto_sync.get"],
				["org-1", "org_auto_sync.get"],
			],
		);
		write.resolve(ok({ data: { ...allKinds, agent: false } }));
		await settle(
			() =>
				syncTrigger(dom)?.textContent.endsWith(
					"Teams, Skills · New items only",
				),
			"ack wins",
		);
		await act(async () => stale.resolve(ok({ data: allKinds })));
		assert.equal(
			syncChoice(dom, "Agents").getAttribute("aria-checked"),
			"false",
		);
	} finally {
		write.resolve({ status: 503 });
		stale.resolve({ status: 503 });
		await mounted.teardown();
	}
});

test("a private selection requires direct data, not a nested Hub envelope or extra fields", async () => {
	const replies = [
		{ result: allKinds },
		{ ...allKinds, other: true },
		{ team: true, skill: true },
		{ ...allKinds, agent: 1 },
		{ team: true, agent: true, skill: true },
		{ ...allKinds, subscribe: 0 },
		{ ...allKinds, expected: allKinds },
	];
	const cases = replies.length;
	const mounted = await mountPage({
		signedIn: true,
		autoSyncVersion: 1,
		subscriptionReply: () => ok({ data: replies.shift() }),
	});
	const { dom, subscriptionCalls } = mounted;
	try {
		await openOrg(dom);
		for (let index = 0; index < cases; index++) {
			await settle(
				() =>
					subscriptionCalls.length === index + 1 &&
					mounted.queryClient.isFetching() === 0 &&
					(syncStatus(dom) === "Couldn’t load sync settings." ||
						syncTrigger(dom)),
				"response settled",
			);
			assert.ok(!syncTrigger(dom), "malformed data must not be actionable");
			if (!replies.length) break;
			await click(dom, autoSyncRow(dom).querySelector("button"));
		}
		assert.deepEqual(subscriptionCalls, Array(cases).fill(syncRead()));
	} finally {
		await mounted.teardown();
	}
});

test("a just-refreshed selection cannot be overwritten by a stale checkbox handler", async () => {
	let current = allKinds;
	const mounted = await mountPage({
		signedIn: true,
		autoSyncVersion: 1,
		subscriptionReply: ({ payload }) =>
			ok({ data: payload ? selection(payload) : current }),
	});
	const { dom, queryClient, subscriptionCalls } = mounted;
	try {
		await openOrg(dom);
		await settle(() => syncTrigger(dom), "initial preference");
		await click(dom, syncTrigger(dom));
		const agents = syncChoice(dom, "Agents");
		// Query notifications can be batched after the response. A click on
		// the preceding frame must not turn Skills back on as a side effect.
		current = { ...allKinds, skill: false };
		await act(async () => {
			await queryClient.refetchQueries({ queryKey: ["org-auto-sync"] });
			agents.click();
		});
		assert.deepEqual(subscriptionCalls, [syncRead(), syncRead()]);
		await settle(
			() => syncChoice(dom, "Skills").getAttribute("aria-checked") === "false",
			"new choice is visible",
		);
		await click(dom, agents);
		await settle(
			() => subscriptionCalls.length === 3,
			"fresh click was accepted",
		);
		assert.deepEqual(subscriptionCalls.at(-1).payload, {
			...current,
			agent: false,
			expected: current,
		});
	} finally {
		await mounted.teardown();
	}
});

test("an empty private Teams catalogue has an acknowledged, recoverable two-way switch", async () => {
	let finishRead;
	let finishWrite;
	const firstRead = new Promise((resolve) => {
		finishRead = resolve;
	});
	const firstWrite = new Promise((resolve) => {
		finishWrite = resolve;
	});
	let writes = 0;
	const mounted = await mountPage({
		signedIn: true,
		orgs: [{ ...membership, role: "member" }],
		orgTeamRows: 0,
		subscriptionVersion: 1,
		subscriptionReply: (request) =>
			request.operation === "org_team_subscription.get"
				? firstRead
				: ++writes === 1
					? firstWrite
					: preference(request.payload.enabled),
	});
	const { dom, subscriptionCalls } = mounted;
	try {
		await openOrg(dom);
		await click(dom, tab(dom, "teams"));
		await settle(
			() => subscriptionStatus(dom) === "Loading subscription…",
			"pending read",
		);
		assert.equal(
			subscriptionSwitch(dom),
			null,
			"unknown does not render as Off",
		);
		await settle(
			() => tabCount(dom, "teams") === "0",
			"private catalogue is empty",
		);
		assert.deepEqual(subscriptionCalls, [subscriptionRead()]);
		finishRead(preference(false));
		await settle(() => checked(dom) === "false", "Off came from the backend");
		const toggle = subscriptionSwitch(dom);
		assert.equal(
			dom.window.document.getElementById(toggle.getAttribute("aria-labelledby"))
				.textContent,
			"Automatically add new teams",
		);
		assert.ok(
			dom.window.document.getElementById(
				toggle.getAttribute("aria-describedby"),
			),
		);
		toggle.focus();
		await click(dom, toggle);
		await settle(
			() => toggle.getAttribute("aria-disabled") === "true",
			"in-flight switch is disabled",
		);
		assert.equal(
			toggle.getAttribute("aria-checked"),
			"false",
			"not optimistic",
		);
		assert.equal(subscriptionStatus(dom), "Saving...");
		assert.equal(
			dom.window.document.activeElement,
			toggle,
			"focus stays on the switch",
		);
		await click(dom, toggle);
		assert.equal(writes, 1, "no duplicate in-flight write");

		// A successful HTTP response without the requested state isn't an ack.
		finishWrite(preference(false));
		await settle(
			() => subscriptionStatus(dom) === "Couldn’t confirm the change.",
			"write failed without a matching ack",
		);
		assert.equal(checked(dom), "false");
		const retry = subscriptionRow(dom).querySelector(
			"button:not([role='switch'])",
		);
		await act(async () => retry.focus());
		await click(dom, retry);
		await settle(
			() =>
				checked(dom) === "true" && dom.window.document.activeElement === toggle,
			"retry confirms On and restores focus",
		);
		const [, failed, retried] = subscriptionCalls;
		assert.deepEqual(failed, {
			operation: "org_team_subscription.set",
			account_id: "acct-1",
			tenant_id: "org-1",
			request_id: failed.request_id,
			payload: { enabled: true },
		});
		assert.ok(failed.request_id);
		assert.deepEqual(
			retried,
			failed,
			"same explicit intent reuses the request ID",
		);
		await click(dom, toggle);
		await settle(
			() => checked(dom) === "false",
			"an explicit Off is also acknowledged",
		);
		assert.deepEqual(subscriptionCalls.at(-1).payload, { enabled: false });
		assert.notEqual(subscriptionCalls.at(-1).request_id, failed.request_id);
		assert.equal(writes, 3);
	} finally {
		finishRead(preference(false));
		finishWrite(preference(false));
		await mounted.teardown();
	}
});

test("a malformed read offers a retry, never an invented state or a write", async () => {
	let reads = 0;
	const mounted = await mountPage({
		signedIn: true,
		subscriptionVersion: 1,
		subscriptionReply: () =>
			++reads === 1 ? preference("false") : preference(true),
	});
	const { dom, subscriptionCalls } = mounted;
	try {
		await openOrg(dom);
		await settle(
			() =>
				subscriptionStatus(dom) === "Couldn’t load the subscription setting.",
			"malformed preference is an error",
		);
		assert.equal(subscriptionSwitch(dom), null);
		const retry = subscriptionRow(dom).querySelector("button");
		await act(async () => retry.focus());
		await click(dom, retry);
		await settle(
			() =>
				checked(dom) === "true" &&
				dom.window.document.activeElement === subscriptionSwitch(dom),
			"read retry loads On and gives the new switch focus",
		);
		assert.deepEqual(
			subscriptionCalls.map(({ operation }) => operation),
			["org_team_subscription.get", "org_team_subscription.get"],
		);
	} finally {
		await mounted.teardown();
	}
});

test("an old tenant's delayed ack cannot repaint another tenant or public scope", async () => {
	let finishWrite;
	const pendingWrite = new Promise((resolve) => {
		finishWrite = resolve;
	});
	const mounted = await mountPage({
		signedIn: true,
		orgs: [
			membership,
			{ ...membership, tenant_id: "org-2", tenant_name: "Northwind" },
		],
		subscriptionVersion: 1,
		subscriptionReply: ({ operation }) =>
			operation === "org_team_subscription.get"
				? preference(false)
				: pendingWrite,
	});
	const { dom, subscriptionCalls } = mounted;
	try {
		await openOrg(dom);
		await settle(
			() => checked(dom) === "false",
			"first organization starts Off",
		);
		await click(dom, subscriptionSwitch(dom));
		await settle(
			() => subscriptionCalls.length === 2,
			"first organization write is in flight",
		);
		await openOrg(dom, "org-org-2");
		await settle(
			() => checked(dom) === "false",
			"second organization shows its own confirmed Off",
		);
		finishWrite(preference(true));
		await settle(
			() => mounted.queryClient.isMutating() === 0,
			"late write has settled",
		);
		assert.equal(checked(dom), "false");
		await click(dom, orgChip(dom, "public"));
		assert.equal(subscriptionRow(dom), null);
		assert.deepEqual(
			subscriptionCalls.map(({ operation, tenant_id }) => [
				operation,
				tenant_id,
			]),
			[
				["org_team_subscription.get", "org-1"],
				["org_team_subscription.set", "org-1"],
				["org_team_subscription.get", "org-2"],
			],
		);
	} finally {
		finishWrite(preference(true));
		await mounted.teardown();
	}
});

test("a broker login replacement cannot read or change another displayed account's preference", async () => {
	let brokerAccount = "acct-1";
	const stored = new Map([
		["acct-1", false],
		["acct-2", false],
	]);
	const wakes = [];
	const { dom, subscriptionCalls, teardown } = await mountPage({
		signedIn: true,
		subscriptionVersion: 1,
		subscriptionReply: ({ operation, account_id, payload }) => {
			if (account_id !== brokerAccount)
				return subscriptionRefusal(409, "radient_credential_refused");
			if (operation === "org_team_subscription.set") {
				stored.set(brokerAccount, payload.enabled);
				wakes.push(brokerAccount);
			}
			return preference(stored.get(brokerAccount));
		},
	});
	try {
		await openOrg(dom);
		await settle(() => subscriptionReady(dom, false), "displayed A is Off");
		brokerAccount = "acct-2"; // B is also eligible; the renderer still shows A.
		await click(dom, subscriptionSwitch(dom));
		await settle(
			() => subscriptionStatus(dom) === "Couldn’t confirm the change.",
			"account mismatch offers recovery without claiming a change",
		);
		assert.equal(checked(dom), "false");
		assert.equal(subscriptionCalls[1].account_id, "acct-1");
		assert.deepEqual([...stored.values()], [false, false]);
		assert.deepEqual(wakes, []);
		await click(dom, orgChip(dom, "public"));
		await openOrg(dom);
		await settle(
			() =>
				subscriptionStatus(dom) === "Couldn’t load the subscription setting.",
			"re-entry GET for A cannot return B's preference either",
		);
		assert.deepEqual(subscriptionCalls[2], subscriptionRead());
		assert.ok(subscriptionRetry(dom));
	} finally {
		await teardown();
	}
});

test("a lost write reply stays unresolved through re-entry and mutation GC, even after a fresh read", async () => {
	let finishWrite;
	const firstWrite = new Promise((resolve) => {
		finishWrite = resolve;
	});
	let reads = 0;
	let writes = 0;
	let persisted = false;
	const lost = subscriptionRefusal(503, "fixture_lost_ack");
	const { dom, queryClient, subscriptionCalls, teardown } = await mountPage({
		signedIn: true,
		subscriptionVersion: 1,
		subscriptionReply: ({ operation, payload }) => {
			if (operation === "org_team_subscription.get")
				return preference(++reads <= 2 ? false : persisted);
			if (++writes > 1)
				return writes === 2
					? subscriptionRefusal(403, "not_a_member")
					: preference(persisted); // replay receipt after membership restored
			persisted = payload.enabled;
			return firstWrite;
		},
	});
	try {
		await openOrg(dom);
		await settle(() => subscriptionReady(dom, false), "initial confirmed Off");
		await click(dom, subscriptionSwitch(dom));
		await settle(() => persisted, "On is stored but not acknowledged");
		await click(dom, orgChip(dom, "public"));
		await openOrg(dom);
		await settle(
			() => reads === 2 && subscriptionStatus(dom) === "Saving...",
			"returning during the save starts one read and retains pending feedback",
		);
		assert.equal(checked(dom), "false");
		finishWrite(lost);
		await settle(
			() => subscriptionStatus(dom) === "Couldn’t confirm the change.",
			"stale Off is not actionable after the unacknowledged write",
		);
		assert.equal(checked(dom), "false");
		assert.equal(subscriptionSwitch(dom).getAttribute("aria-disabled"), "true");
		await click(dom, subscriptionSwitch(dom));
		assert.equal(writes, 1);
		await click(dom, orgChip(dom, "public"));
		await settle(
			() => queryClient.getMutationCache().getAll().length === 0,
			"the unobserved mutation has been collected",
		);
		await openOrg(dom);
		await settle(
			() => checked(dom) === "true" && Boolean(subscriptionRetry(dom)),
			"even a read of On is not the receipt for the outstanding intent",
		);
		assert.equal(subscriptionSwitch(dom).getAttribute("aria-disabled"), "true");
		await click(dom, subscriptionSwitch(dom));
		assert.equal(writes, 1, "cannot send an opposite write before replay");
		await click(dom, subscriptionRetry(dom));
		await settle(
			() => writes === 2 && !subscriptionRow(dom),
			"membership denial closes the row",
		);
		assert.deepEqual(subscriptionCalls.at(-1), subscriptionCalls[1]);
		await click(dom, orgChip(dom, "public"));
		await openOrg(dom);
		await settle(
			() =>
				reads === 4 &&
				subscriptionStatus(dom) === "Couldn’t confirm the change.",
			"restored access still requires resolving the original receipt",
		);
		await act(async () => subscriptionRetry(dom).focus());
		await click(dom, subscriptionRetry(dom));
		await settle(
			() =>
				subscriptionReady(dom, true) &&
				dom.window.document.activeElement === subscriptionSwitch(dom),
			"the same receipt restores a usable switch and its focus",
		);
		assert.equal(reads, 4);
		assert.equal(writes, 3);
		assert.deepEqual(subscriptionCalls.at(-1), subscriptionCalls[1]);
	} finally {
		finishWrite(lost);
		await teardown();
	}
});

test("a late re-entry read cannot repaint a newer write acknowledgment", async () => {
	let finishWrite;
	let finishStaleRead;
	const write = new Promise((resolve) => {
		finishWrite = resolve;
	});
	const staleRead = new Promise((resolve) => {
		finishStaleRead = resolve;
	});
	let reads = 0;
	const { dom, subscriptionCalls, teardown } = await mountPage({
		signedIn: true,
		subscriptionVersion: 1,
		subscriptionReply: ({ operation }) =>
			operation === "org_team_subscription.set"
				? write
				: ++reads === 1
					? preference(false)
					: staleRead,
	});
	try {
		await openOrg(dom);
		await settle(() => subscriptionReady(dom, false), "initial confirmed Off");
		await click(dom, subscriptionSwitch(dom));
		await click(dom, orgChip(dom, "public"));
		await openOrg(dom);
		await settle(() => reads === 2, "new scope read while write pending");
		assert.equal(checked(dom), "false");
		finishWrite(preference(true));
		await settle(
			() => subscriptionReady(dom, true),
			"the exact write ack arrives first",
		);
		await act(async () => finishStaleRead(preference(false)));
		assert.ok(subscriptionReady(dom, true), "late Off cannot replace the ack");
		assert.equal(subscriptionCalls.length, 3, "no implicit repeat after ack");
	} finally {
		finishWrite(preference(true));
		finishStaleRead(preference(false));
		await teardown();
	}
});

test("a departed scope's pending read is not reused when deliberately re-entered", async () => {
	let finishStaleRead;
	const staleRead = new Promise((resolve) => {
		finishStaleRead = resolve;
	});
	let reads = 0;
	const { dom, subscriptionCalls, teardown } = await mountPage({
		signedIn: true,
		subscriptionVersion: 1,
		subscriptionReply: () => (++reads === 1 ? staleRead : preference(true)),
	});
	try {
		await openOrg(dom);
		await settle(() => reads === 1, "original read is in flight");
		await click(dom, orgChip(dom, "public"));
		await openOrg(dom);
		await settle(
			() => subscriptionReady(dom, true),
			"re-entry gets current On",
		);
		await act(async () => finishStaleRead(preference(false)));
		assert.ok(subscriptionReady(dom, true));
		assert.deepEqual(subscriptionCalls, [
			subscriptionRead(),
			subscriptionRead(),
		]);
	} finally {
		finishStaleRead(preference(false));
		await teardown();
	}
});

test("only typed org read denials hide the row and returning revalidates them once", async (t) => {
	for (const code of [
		"not_a_member",
		"insufficient_role",
		"team_plan_required",
	]) {
		await t.test(code, async () => {
			let restored = false;
			const { dom, queryClient, subscriptionCalls, teardown } = await mountPage(
				{
					signedIn: true,
					orgs: [
						membership,
						{ ...membership, tenant_id: "org-2", tenant_name: "Northwind" },
					],
					subscriptionVersion: 1,
					subscriptionReply: ({ tenant_id }) =>
						tenant_id === "org-1" && !restored
							? subscriptionRefusal(403, code)
							: preference(false),
				},
			);
			try {
				await openOrg(dom);
				await settle(
					() =>
						subscriptionCalls.length === 1 &&
						queryClient.isFetching() === 0 &&
						!subscriptionRow(dom),
					"the authoritative denial hides the row",
				);
				await act(async () => {
					focusManager.setFocused(false);
					focusManager.setFocused(true);
					onlineManager.setOnline(false);
					onlineManager.setOnline(true);
				});
				assert.deepEqual(
					subscriptionCalls,
					[subscriptionRead()],
					"no focus/reconnect retry",
				);
				restored = true;
				await click(dom, orgChip(dom, "public"));
				assert.equal(subscriptionRow(dom), null);
				await openOrg(dom, "org-org-2");
				await settle(
					() => subscriptionReady(dom, false),
					"the other tenant is unaffected",
				);
				await openOrg(dom);
				await settle(
					() => subscriptionReady(dom, false),
					"purposeful return revalidates the denial",
				);
				assert.deepEqual(subscriptionCalls, [
					subscriptionRead(),
					subscriptionRead("org-2"),
					subscriptionRead(),
				]);
			} finally {
				await teardown();
				focusManager.setFocused(undefined);
			}
		});
	}
});

test("a definite write denial hides only until a fresh scope read admits the account", async () => {
	let writes = 0;
	const { dom, queryClient, subscriptionCalls, teardown } = await mountPage({
		signedIn: true,
		subscriptionVersion: 1,
		subscriptionReply: ({ operation }) =>
			operation === "org_team_subscription.get"
				? preference(false)
				: ++writes === 1
					? subscriptionRefusal(403, "not_a_member")
					: preference(true),
	});
	try {
		await openOrg(dom);
		await settle(() => subscriptionReady(dom, false), "initial confirmed Off");
		await click(dom, subscriptionSwitch(dom));
		await settle(
			() => queryClient.isMutating() === 0 && !subscriptionRow(dom),
			"the definite refusal closes the row",
		);
		assert.equal(
			subscriptionCalls.length,
			2,
			"a denial does not trigger a background read",
		);
		await click(dom, orgChip(dom, "public"));
		await openOrg(dom);
		await settle(
			() => subscriptionReady(dom, false),
			"fresh membership admits the switch",
		);
		assert.equal(subscriptionRetry(dom), null);
		await click(dom, subscriptionSwitch(dom));
		await settle(() => subscriptionReady(dom, true), "new explicit consent");
		assert.notEqual(
			subscriptionCalls[1].request_id,
			subscriptionCalls[3].request_id,
		);
	} finally {
		await teardown();
	}
});

test("untyped and credential 403s use the existing retry UI and preserve keyboard focus", async () => {
	let reads = 0;
	let writes = 0;
	const { dom, subscriptionCalls, teardown } = await mountPage({
		signedIn: true,
		subscriptionVersion: 1,
		subscriptionReply: ({ operation, payload }) =>
			operation === "org_team_subscription.get"
				? ++reads === 1
					? subscriptionRefusal(403)
					: preference(false)
				: ++writes === 1
					? subscriptionRefusal(403, "radient_credential_refused")
					: preference(payload.enabled),
	});
	try {
		await openOrg(dom);
		await settle(
			() => Boolean(subscriptionRetry(dom)),
			"untyped 403 offers a read retry",
		);
		assert.equal(
			subscriptionStatus(dom),
			"Couldn’t load the subscription setting.",
		);
		assert.equal(checked(dom), undefined);
		await act(async () => subscriptionRetry(dom).focus());
		await click(dom, subscriptionRetry(dom));
		await settle(() => subscriptionReady(dom, false), "the read recovers");
		assert.equal(dom.window.document.activeElement, subscriptionSwitch(dom));
		await click(dom, subscriptionSwitch(dom));
		await settle(
			() => Boolean(subscriptionRetry(dom)),
			"credential 403 offers a save retry",
		);
		assert.equal(subscriptionStatus(dom), "Couldn’t confirm the change.");
		assert.equal(checked(dom), "false");
		assert.equal(dom.window.document.activeElement, subscriptionSwitch(dom));
		await act(async () => subscriptionRetry(dom).focus());
		await click(dom, subscriptionRetry(dom));
		await settle(() => subscriptionReady(dom, true), "the same write recovers");
		assert.equal(dom.window.document.activeElement, subscriptionSwitch(dom));
		assert.deepEqual(subscriptionCalls[2], subscriptionCalls[3]);
	} finally {
		await teardown();
	}
});
