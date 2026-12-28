import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, afterEach, test } from "node:test";
import { QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * The `/usage` CONTAINER's query wiring, asserted by rendering it.
 *
 * `usage-view.test.mjs` pins the arithmetic; nothing pinned what `UsageView`
 * hands `UsageDialog` across the live-ask lifecycle, and that is exactly where
 * two majors hid. Both are about which BRANCH renders, over time, against real
 * react-query state — neither is visible to a unit test over the model, and
 * neither is visible to a story, because a story supplies the props directly
 * and can therefore depict a state the container cannot produce:
 *
 *  - The cache snapshot alone omitted newly stored accounts until the user
 *    clicked. The open path now performs a distinct live-but-cache-aware read,
 *    and the explicit ask has its own forced identity for repeatable clicks.
 *  - Cached reports remain placeholders while either live mode is in flight,
 *    so the existing table stays visible during the provider round trip.
 *
 * These also decide whether the committed `loading` and `fetching` evidence
 * frames photograph reachable states, which is the one thing a reviewer cannot
 * check any other way.
 *
 * Rendered with `renderToStaticMarkup` against a real `QueryClient` and the
 * real transport, so the fault is injected at the bridge and the shipped code
 * builds every piece of state under assertion.
 */

const bundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			import { renderToStaticMarkup } from "react-dom/server";
			import { QueryClientProvider } from "@tanstack/react-query";
			import {
				UsageDialog,
				UsageReports,
				UsageView,
				ROW_GRID,
				ROW_GRID_WITH_RUNOUT,
				RUNOUT_COLUMN,
			} from "./src/renderer/src/features/chat/pickers/usage-view";
			import { PickerHost } from "./src/renderer/src/features/chat/pickers/picker-host";
			/*
			 * The STORIES themselves, so the evidence frames are asserted against
			 * the container rather than against a restatement of them here. A copy
			 * of the args would keep passing while the committed frame stayed a
			 * picture of an unreachable state, which is the whole finding.
			 */
			import { Checking, Fetching, Loading } from "./src/renderer/src/features/chat/pickers/usage-view.stories";
			export const loadingStoryArgs = Loading.args;
			export const fetchingStoryArgs = Fetching.args;
			export const checkingStoryArgs = Checking.args;
			export {
				UsageDialog,
				UsageView,
				UsageReports,
				ROW_GRID,
				ROW_GRID_WITH_RUNOUT,
				RUNOUT_COLUMN,
			};
			export const renderHost = (props) =>
				renderToStaticMarkup(
					createElement(PickerHost, {
						open: true,
						onClose: () => undefined,
						title: "Other picker",
						wide: true,
						body: createElement("div"),
						...props,
					}),
				);
			export const renderReports = (props) =>
				renderToStaticMarkup(createElement(UsageReports, props));
			export { QueryClient, QueryObserver } from "@tanstack/react-query";
			export {
				usageQueryOptions,
				nextUsageAskId,
			} from "./src/renderer/src/features/chat/pickers/usage-view";
			/*
			 * The reset attempts live in a MODULE-LEVEL store now, which is what makes
			 * an id survive a close/reopen (review round 1, B2). Shared across mounts
			 * is the point, so a test that wants a clean slate has to say so.
			 */
			export { resetResetAttempts } from "./src/renderer/src/features/chat/pickers/reset-attempts";
			/*
			 * The APP's own query defaults, so the client below is the shipped
			 * policy rather than a convenient one. See newClient.
			 */
			export { defaultQueryOptions } from "./src/renderer/src/shared/api/query-client";

			/*
			 * The picker registry mounts UsageView with a PickerContext; the only
			 * fields this container reads are \`onClose\` and \`action.args\` (the
			 * provider scope from the slash line).
			 */
			export const renderUsage = (client, args = "") =>
				renderToStaticMarkup(
					createElement(
						QueryClientProvider,
						{ client },
						createElement(UsageView, {
							onClose: () => undefined,
							action: { args },
						}),
					),
				);

			/*
			 * The dialog on its own, for the states whose INPUT is a container state
			 * that a static render cannot reach. renderToStaticMarkup mounts fresh
			 * every call, so the container's own useState (live, the last-known
			 * payload) always starts at its initial value - a test that rendered the
			 * container after a failed ask would be photographing a first paint, not
			 * the post-failure frame. So the lifecycle is asserted from the real
			 * observer and the FRAME is asserted here, from the props the container
			 * hands over at that point.
			 */
			export const renderDialog = (props) =>
				renderToStaticMarkup(
					createElement(UsageDialog, {
						onClose: () => undefined,
						onFetchLive: () => undefined,
						now: 1760000000000,
						...props,
					}),
				);
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	plugins: [
		{
			/*
			 * Un-portal the dialog chrome, and nothing else.
			 *
			 * Radix's `Portal` calls `createPortal` into `document.body`, which does
			 * not exist under `renderToStaticMarkup`, so the real `DialogContent`
			 * renders to the empty string and every assertion below would pass
			 * vacuously against `''`. The dialog chrome is replaced only for this
			 * static fixture; query transitions are covered by the real query
			 * observer below and the container wiring by a DOM mount.
			 *
			 * The four replacements are the overlay FRAME only — an element that
			 * renders its children inline. Everything under assertion stays the
			 * shipped code: `UsageView`'s query options, `UsageDialog`'s branch
			 * selection, `PickerHost`'s body/toolbar/result wiring, and the whole
			 * report table. Nothing here can make a failing branch pass, because
			 * none of these components decides what the body shows.
			 *
			 * `title`/`description` become real elements rather than being dropped,
			 * so the description line stays assertable.
			 */
			name: "dialog-chrome-fixture",
			setup(builder) {
				builder.onResolve({ filter: /ui\/dialog$/ }, () => ({
					path: "dialog",
					namespace: "chrome",
				}));
				builder.onLoad({ filter: /.*/, namespace: "chrome" }, () => ({
					contents: `
						import { createElement } from "react";
						const passthrough = (tag) => ({ children, open, onOpenChange, onOpenAutoFocus, showClose, ...rest }) =>
							open === false ? null : createElement(tag, rest, children);
						export const Dialog = passthrough("div");
						export const DialogContent = passthrough("div");
						export const DialogTitle = passthrough("h2");
						export const DialogDescription = passthrough("p");
					`,
					loader: "js",
					resolveDir: process.cwd(),
				}));
			},
		},
	],
	// React and React Query stay external so the bundle shares ONE copy with
	// this file's own imports; two copies give the component a different
	// QueryClient context than the one the test seeds.
	external: [
		"react",
		"react-dom",
		"react-dom/server",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	loader: { ".css": "empty" },
	jsx: "automatic",
	write: false,
});

/*
 * The desktop bridge. Every response the container sees is built by the SHIPPED
 * transport from what this returns, so a test cannot accidentally assert
 * against a hand-made payload shape the backend never sends.
 *
 * Must exist before the module graph is evaluated: without `window.api.desktop`
 * the renderer takes its browser-dev HTTP branch, which is not what ships.
 */
let respond = async () => ({ status: 200, body: { result: emptyPayload() } });
const requests = [];

/*
 * A REAL DOM, because the defects this file now pins are about what the
 * CONTAINER does over time and what it PAINTS while it does it.
 *
 * Every test below used to go through `renderToStaticMarkup`, and a static
 * render runs no effects: the mount effect that reached the automatic check
 * could not fire in the harness, so no test here could observe the request the
 * open is supposed to issue, the answer it abandoned, or the body it painted
 * while the live read was still out. That gap is exactly why two majors stayed
 * green (review R2/Q1/Q2): the suite pinned a shape the container never
 * creates. `react-dom/client` plus jsdom runs the effects, and the container's
 * own rendered DOM becomes the thing asserted.
 *
 * The static renders stay: they are how a CONTROLLED state - a specific prop
 * combination a mounted container cannot be frozen into - is asserted.
 */
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	pretendToBeVisual: true,
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
/* Radix Tooltip portals and floating-ui read these from the global scope (and
 * `window`) rather than off elements; jsdom's own constructors keep `instanceof`
 * and `dispatchEvent` brand checks inside jsdom. */
for (const key of [
	"Event",
	"CustomEvent",
	"KeyboardEvent",
	"FocusEvent",
	"MouseEvent",
	"PointerEvent",
	"Element",
	"Node",
	"SVGElement",
	"DOMRect",
	"DOMRectReadOnly",
]) {
	if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(
	dom.window,
);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(
	dom.window,
);
const noopObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
for (const key of ["ResizeObserver", "IntersectionObserver"]) {
	globalThis[key] ??= noopObserver;
	dom.window[key] ??= noopObserver;
}
dom.window.Element.prototype.scrollIntoView ??= () => {};
// React only wraps updates in `act` when it is told this is a test environment.
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
/** Track EVERY unsettled bridge request so teardown releases them and lets
 * `desktop-api`'s `withDeadline` `.finally()` cancel its 95s timers (even when
 * a test uses `openUsage({ hang: true })` or overwrites a local `release`). */
const pendingBridgeResolvers = new Set();
function holdBridgeRequest() {
	return new Promise((resolve) => {
		const cancel = () => {
			pendingBridgeResolvers.delete(cancel);
			resolve({ status: 503, body: { detail: "test teardown" } });
		};
		pendingBridgeResolvers.add(cancel);
	});
}
function releaseHeldBridgeRequests() {
	for (const cancel of [...pendingBridgeResolvers]) {
		cancel();
	}
	pendingBridgeResolvers.clear();
}
dom.window.api = {
	desktop: {
		request: (request) => {
			requests.push(request);
			return new Promise((resolve, reject) => {
				let settled = false;
				const finish = (fn, value) => {
					if (settled) return;
					settled = true;
					pendingBridgeResolvers.delete(cancel);
					fn(value);
				};
				const cancel = () =>
					finish(resolve, { status: 503, body: { detail: "test teardown" } });
				pendingBridgeResolvers.add(cancel);
				Promise.resolve()
					.then(() => respond(request))
					.then(
						(value) => finish(resolve, value),
						(error) => finish(reject, error),
					);
			});
		},
	},
};
afterEach(releaseHeldBridgeRequests);

after(() => {
	releaseHeldBridgeRequests();
	dom.window.close();
});

// Written to a real file rather than a data: URL: React DOM's server build
// resolves its own CJS entry at import time, which a data: URL has no base for.
const { createRoot } = await import("react-dom/client");
const bundlePath = new URL("./_usage-container.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	QueryClient,
	QueryObserver,
	UsageDialog,
	UsageView,
	ROW_GRID,
	ROW_GRID_WITH_RUNOUT,
	RUNOUT_COLUMN,
	renderHost,
	checkingStoryArgs,
	defaultQueryOptions,
	fetchingStoryArgs,
	loadingStoryArgs,
	renderDialog,
	renderReports,
	UsageReports,
	renderUsage,
	nextUsageAskId,
	resetResetAttempts,
	usageQueryOptions,
} = await import(bundlePath.href);
await unlink(bundlePath);

const NOW = 1_760_000_000_000;

const requestModeCounts = (observed) => ({
	cached: observed.filter((request) => !request.live && !request.refresh)
		.length,
	auto: observed.filter((request) => request.live && !request.refresh).length,
	ask: observed.filter((request) => request.live && request.refresh).length,
});

function assertRequestModeCounts(observed, expected) {
	assert.deepEqual(requestModeCounts(observed), expected);
	assert.equal(
		observed.length,
		Object.values(expected).reduce((total, count) => total + count, 0),
		"every bridge request must belong to exactly one usage mode",
	);
}

function emptyPayload() {
	return { reports: [], source: "cached", fetched_at: NOW };
}

/** A cached response carrying one real window, as the route shapes it. */
function payload(source = "cached", used_fraction = 0.62) {
	return {
		reports: [
			{
				provider: "anthropic",
				fetched_at: NOW,
				identity: "damian@example.com",
				notes: null,
				consecutive_failures: 0,
				usage_unavailable: false,
				next_probe_at_ms: null,
				credential_invalid: false,
				age_ms: 0,
				state: "available",
				limits: [
					{
						id: "five_hour",
						label: "5-hour",
						window: "five_hour",
						status: null,
						resets_at: null,
						resets_at_ms: NOW + 3_600_000,
						tier: "",
						shared: true,
						amount: {
							used: used_fraction * 100,
							limit: 100,
							remaining: null,
							used_fraction,
							unit: "percent",
						},
					},
				],
			},
		],
		source,
		fetched_at: NOW,
	};
}

/** The rendered text a user reads, with markup and layout whitespace removed. */
const text = (html) =>
	html
		.replace(/<[^>]*>/g, " ")
		.replace(/\s+/g, " ")
		.trim();

/**
 * A client running the SHIPPED policy.
 *
 * This used to build `retry: false`, and that one divergence is why a blocker
 * survived a full review round (UX U8): under `retry: false` a failure settles
 * in a single tick, so no test here could observe the window where an attempt
 * has failed, `errorUpdatedAt` is still 0, and the query reports neither
 * loading nor settled. The app spent ~1s in that window on every failed ask and
 * showed nothing at all. A test that only passes under a policy the app does
 * not use is not evidence about the app, so the defaults are IMPORTED.
 *
 * `gcTime` is the one deliberate override, and it is about the test rather than
 * the policy: `renderToStaticMarkup` mounts and unmounts on every call, and a
 * collected query between two steps would make a later assertion measure a cold
 * start instead of the state the previous step left behind.
 */
const newClient = () =>
	new QueryClient({
		defaultOptions: {
			...defaultQueryOptions,
			queries: {
				...defaultQueryOptions.queries,
				gcTime: Number.POSITIVE_INFINITY,
			},
			mutations: {
				...defaultQueryOptions.mutations,
				gcTime: Number.POSITIVE_INFINITY,
			},
		},
	});

/** Let react-query settle its microtasks and any queued state. */
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One button inside a mounted container, by the label the user reads.
 *
 * Found by LABEL rather than by position: a block carries a chip, a Confirm and a
 * Cancel at different moments, and the dialog's footer carries a `Close`.
 */
const buttonIn = (host, pattern) =>
	[...host.querySelectorAll("button")].find((node) =>
		pattern.test(node.textContent?.trim() ?? ""),
	);

/** A real click on a real control, so the shipped handler runs. */
const press = async (node, what = "the control under test") => {
	assert.ok(node, `${what} must render`);
	await act(async () => {
		node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
	});
};

/**
 * The dialog's action button, found by its LABEL rather than by position: the
 * footer's `Close` is a button too, and the toolbar's is the one under
 * assertion. Shared by the mount harness and the announcement test, so both
 * read the same control.
 */
const actionButtonIn = (host) =>
	[...host.querySelectorAll("button")].find((node) =>
		/^(Ask providers|Asking providers|Checking provider usage)/.test(
			node.textContent?.trim() ?? "",
		),
	);

/** The action's rendered label. */
const actionLabelIn = (host) => actionButtonIn(host)?.textContent?.trim() ?? "";

/**
 * One mounted `/usage` container, with its effects actually run.
 *
 * `renderUsage` above is a static render and stays the right tool for a
 * controlled prop state; this is for the questions a static render cannot
 * answer at all - which bridge requests an OPEN issues, and what is on screen
 * while one of them is still out. The waits go through `act` so React flushes
 * the state those promises produce before the assertions read the DOM.
 *
 * The dialog chrome is the same stub `renderUsage` uses, so what renders here
 * is the shipped container and body, not a Radix imitation of them.
 */
async function mountUsage(client, args = "") {
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client },
				React.createElement(UsageView, {
					onClose: () => undefined,
					action: { args },
				}),
			),
		);
	});
	return {
		/** The mounted container's element, for control lookups. */
		host: () => host,
		/** The text a user reads, with markup and layout whitespace removed. */
		text: () => text(host.innerHTML),
		html: () => host.innerHTML,
		/** The action's own label, as rendered. */
		actionLabel: () => actionLabelIn(host),
		/**
		 * Press the action, the way a user does — a real click on the real button,
		 * so the ask's query identity and the disable rule under it are the shipped
		 * ones rather than a call to the container's handler.
		 */
		clickAction: async () => {
			const button = actionButtonIn(host);
			assert.ok(button, "the dialog must render its action");
			await act(async () => {
				button.dispatchEvent(
					new dom.window.MouseEvent("click", { bubbles: true }),
				);
			});
		},
		/**
		 * Re-render the SAME mount under a new `/usage <provider>` scope, which is
		 * what a slash-line change does to a container the picker keeps mounted.
		 * A fresh root would reset the state the scope question is about.
		 */
		rerender: (args) =>
			act(async () => {
				root.render(
					React.createElement(
						QueryClientProvider,
						{ client },
						React.createElement(UsageView, {
							onClose: () => undefined,
							action: { args },
						}),
					),
				);
			}),
		/**
		 * Let time pass inside `act`, so every state update the bridge's promises
		 * produce is flushed to the DOM before an assertion reads it.
		 */
		settle: (ms = 30) =>
			act(async () => {
				await settle(ms);
			}),
		unmount: async () => {
			await act(async () => root.unmount());
			host.remove();
		},
	};
}

test("UsageView opens with a scoped snapshot and automatic check, then sends a scoped ask", async () => {
	const client = newClient();
	const before = requests.length;
	respond = async (request) => ({
		status: 200,
		body: { result: payload(request.live ? "live" : "cached") },
	});
	const view = await mountUsage(client, "  anthropic  ");
	try {
		await view.settle();
		assertRequestModeCounts(requests.slice(before), {
			cached: 1,
			auto: 1,
			ask: 0,
		});
		await view.clickAction();
		await view.settle();
		const observed = requests.slice(before);
		assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 1 });
		assert.ok(observed.every(({ provider }) => provider === "anthropic"));
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("a fresh automatic entry is re-checked on both ways into the key", async () => {
	/*
	 * R1/R2. The previous option set covered only ONE of the two ways this key can
	 * be entered, and the test beside it pinned the way the container never took,
	 * which is why the defect was green. Both are asserted here, against an entry
	 * that the APP's own policy calls FRESH, because fresh is the state the defect
	 * lived in:
	 *
	 *  - SUBSCRIBE on the key: the container's own mount path, answered by
	 *    `refetchOnMount: "always"`;
	 *  - `setOptions` ONTO the key: a provider-argument change or a remount, which
	 *    never consults `refetchOnMount` and is answered by `staleTime: 0` instead.
	 */
	const client = newClient();
	const observed = [];
	respond = async (request) => {
		observed.push(request);
		return { status: 200, body: { result: payload("live") } };
	};
	const options = usageQueryOptions("radient", "auto");
	await client.fetchQuery(options);
	assert.equal(observed.length, 1, "the cache is primed by a real bridge read");
	assert.equal(observed[0].live, true);
	assert.equal(observed[0].refresh, false);
	const primed = client.getQueryCache().find({ queryKey: options.queryKey });
	assert.ok(primed);
	assert.ok(primed.state.dataUpdatedAt > 0);
	assert.equal(
		primed.isStaleByTime(defaultQueryOptions.queries.staleTime),
		false,
		"the re-check must start with a fresh, not merely stale, cache entry",
	);

	// The mount path, which is the shape the container now takes.
	const beforeMount = observed.length;
	const reopened = new QueryObserver(client, options);
	const unsubscribe = reopened.subscribe(() => {});
	await settle();
	assert.equal(observed.length, beforeMount + 1);
	assert.deepEqual(observed.at(-1), {
		op: "usage.get",
		provider: "radient",
		live: true,
		refresh: false,
	});
	unsubscribe();

	// The key-switch path. `setOptions` asks only whether the target query is
	// stale, so this fetches nothing unless the entry is PERMANENTLY stale — the
	// assertion that fails on the previous head.
	const switched = new QueryObserver(
		client,
		usageQueryOptions("radient", "cached"),
	);
	const stopSwitched = switched.subscribe(() => {});
	await settle();
	const beforeSwitch = observed.length;
	switched.setOptions(options);
	await settle();
	assert.equal(
		observed.length,
		beforeSwitch + 1,
		"a transition INTO the automatic key must re-check even a fresh entry",
	);
	assert.deepEqual(observed.at(-1), {
		op: "usage.get",
		provider: "radient",
		live: true,
		refresh: false,
	});

	stopSwitched();
	client.clear();
});

test("slash provider argument reaches the usage bridge request", async () => {
	const client = newClient();
	const before = requests.length;
	respond = async () => ({ status: 200, body: { result: payload("live") } });
	await client.fetchQuery(usageQueryOptions("radient", "auto"));
	assert.equal(requests.length, before + 1);
	assert.equal(requests.at(-1).provider, "radient");
	client.clear();
});

test("scoped Ultra usage reads locally once and renders observations without a meter or an ask", async () => {
	const client = newClient();
	const before = requests.length;
	const now = Date.now();
	const provider = "google-ai-ultra";
	const base = {
		...payload().reports[0],
		provider,
		limits: [],
		state: "unavailable",
		notes: "raw provider error fixture",
		resets_available: 3,
		credential_ref: "fixture-unspendable",
	};
	const reports = [
		{ ...base, identity: "unknown@example.test", fetched_at: 0 },
		{ ...base, identity: "observed@example.test", fetched_at: now - 60_000 },
		{
			...base,
			identity: "known-reset@example.test",
			fetched_at: now - 60_000,
			state: "available",
			limits: [
				{
					...payload().reports[0].limits[0],
					id: "google-ai-ultra:monthly",
					label: "raw provider limit fixture",
					window: "monthly",
					status: "exhausted",
					resets_at_ms: now + 7_230_000,
					amount: {
						used: null,
						limit: null,
						remaining: null,
						used_fraction: 1,
						unit: "percent",
					},
				},
			],
		},
	];
	respond = async () => ({
		status: 200,
		body: { result: { reports, source: "cached", fetched_at: now } },
	});
	const view = await mountUsage(client, provider);
	try {
		await view.settle();
		assert.deepEqual(requests.slice(before), [
			{ op: "usage.get", provider, live: false, refresh: false },
		]);
		assert.equal(view.actionLabel(), "");
		assert.match(
			view.text(),
			/Google AI Ultra.*unknown@example\.test.*Monthly allowance unknown\./,
		);
		assert.match(
			view.text(),
			/observed@example\.test.*Monthly allowance was exhausted\. Reset time unknown\./,
		);
		assert.match(
			view.text(),
			/known-reset@example\.test.*Monthly allowance exhausted\. Resets in 2h\./,
		);
		assert.doesNotMatch(view.text(), /%|raw provider|Ask providers|Reset ·/);

		const mixed = text(
			renderDialog({
				payload: {
					reports: [payload().reports[0], ...reports],
					source: "cached",
					fetched_at: now,
				},
				now,
			}),
		);
		assert.match(mixed, /62%/);
		assert.match(mixed, /Ask providers now/);
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("older core refusing scoped Ultra usage does not leak the response or offer a probe", async () => {
	const client = newClient();
	respond = async () => ({
		status: 422,
		body: { detail: "raw provider error fixture" },
	});
	const view = await mountUsage(client, "google-ai-ultra");
	try {
		await view.settle();
		assert.match(view.text(), /Usage unavailable/);
		assert.doesNotMatch(view.text(), /raw provider error|Ask providers/);
		assert.equal(view.actionLabel(), "");
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("unscoped Ultra-only use reads just the fresh census, even after a mixed mount", async () => {
	for (const probe_available of [false, undefined]) {
		const client = newClient();
		const before = requests.length;
		client.setQueryData(usageQueryOptions(undefined, "cached").queryKey, {
			...payload(),
			probe_available: true,
		});
		client.setQueryData(
			usageQueryOptions(undefined, "auto").queryKey,
			payload("live"),
		);
		const ultra = {
			...payload().reports[0],
			provider: "google-ai-ultra",
			identity: "ultra@example.test",
			fetched_at: 0,
			limits: [],
		};
		const census = Promise.withResolvers();
		respond = async (request) => {
			assert.equal(request.live, false);
			await census.promise;
			return {
				status: 200,
				body: {
					result: { ...emptyPayload(), probe_available, reports: [ultra] },
				},
			};
		};
		const view = await mountUsage(client);
		try {
			assert.equal(view.actionLabel(), "", "a stale cache cannot offer an ask");
			census.resolve();
			await view.settle();
			assertRequestModeCounts(requests.slice(before), {
				cached: 1,
				auto: 0,
				ask: 0,
			});
			assert.match(view.text(), /Google AI Ultra.*Monthly allowance unknown/);
			assert.doesNotMatch(
				view.text(),
				/anthropic|Ask providers|Providers answered|Live report/i,
			);
			assert.equal(view.actionLabel(), "");
		} finally {
			census.resolve();
			await view.unmount();
			client.clear();
		}
	}
});

const passiveUltraReport = {
	...payload().reports[0],
	provider: "google-ai-ultra",
	identity: "ultra@example.test",
	fetched_at: 0,
	limits: [],
};

const censusKey = () => usageQueryOptions(undefined, "cached").queryKey;
const unavailableCensus = {
	status: 503,
	body: { detail: "Census unavailable" },
};
const ultraUnknown = /Google AI Ultra.*Monthly allowance unknown/;
const falseProviderReceipt = /Ask providers|Providers answered|Live report/;

test("an unscoped cached 503 never licenses a probe, with or without a stale mixed cache", async () => {
	for (const warm of [false, true]) {
		const client = newClient();
		const before = requests.length;
		if (warm) {
			client.setQueryData(censusKey(), payload());
			client.setQueryData(
				usageQueryOptions(undefined, "auto").queryKey,
				payload("live"),
			);
		}
		respond = async (request) =>
			request.live
				? {
						status: 200,
						body: {
							result: { ...payload("live"), reports: [passiveUltraReport] },
						},
					}
				: unavailableCensus;
		const view = await mountUsage(client);
		try {
			await view.settle();
			assertRequestModeCounts(requests.slice(before), {
				cached: 1,
				auto: 0,
				ask: 0,
			});
			assert.equal(view.actionLabel(), "");
			assert.doesNotMatch(view.text(), falseProviderReceipt);
			assert.doesNotMatch(view.text(), /No usage reports/);
			if (warm) assert.match(view.text(), /anthropic/);
		} finally {
			await view.unmount();
			client.clear();
		}
	}
});

test("a legacy Ultra-only probe after account removal revokes the mixed census until renewal", async () => {
	const client = newClient();
	const before = requests.length;
	let mixed = true;
	let failCensus = false;
	respond = async (request) => {
		if (!request.live && failCensus) return unavailableCensus;
		return {
			status: 200,
			body: {
				result: {
					...payload(request.live ? "live" : "cached"),
					reports: mixed
						? [passiveUltraReport, ...payload().reports]
						: [passiveUltraReport],
				},
			},
		};
	};
	let view = await mountUsage(client);
	try {
		await view.settle();
		await view.settle();
		await view.clickAction();
		await view.settle();
		assert.match(view.text(), /Providers answered/);
		mixed = false;
		await view.clickAction();
		await view.settle();
		assert.match(view.text(), ultraUnknown);
		assert.doesNotMatch(view.text(), falseProviderReceipt);
		assert.doesNotMatch(view.text(), /anthropic/);
		assertRequestModeCounts(requests.slice(before), {
			cached: 1,
			auto: 1,
			ask: 2,
		});

		// Only a new successful census can lift the passive reply's veto. It
		// must never replay the earlier ask or bring back that ask's receipt.
		mixed = true;
		await act(async () => client.refetchQueries({ queryKey: censusKey() }));
		await view.settle();
		assert.equal(view.actionLabel(), "Ask providers now");
		assert.doesNotMatch(view.text(), /Providers answered/);
		assertRequestModeCounts(requests.slice(before), {
			cached: 2,
			auto: 1,
			ask: 2,
		});

		await view.unmount();
		failCensus = true;
		view = await mountUsage(client);
		await view.settle();
		assert.equal(view.actionLabel(), "");
		assert.doesNotMatch(view.text(), falseProviderReceipt);
		assertRequestModeCounts(requests.slice(before), {
			cached: 3,
			auto: 1,
			ask: 2,
		});
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("a passive automatic reply blocks the ask for both current and legacy cores", async () => {
	for (const probe_available of [false, undefined]) {
		const client = newClient();
		const before = requests.length;
		const muse = { ...passiveUltraReport, provider: "meta-muse" };
		respond = async (request) => ({
			status: 200,
			body: {
				result: request.live
					? {
							...payload("live"),
							probe_available,
							reports:
								probe_available === false
									? [passiveUltraReport, ...payload().reports]
									: [passiveUltraReport, muse],
						}
					: payload(),
			},
		});
		const view = await mountUsage(client);
		try {
			await view.settle();
			await view.settle();
			assert.match(view.text(), ultraUnknown);
			assert.equal(view.actionLabel(), "");
			assert.doesNotMatch(view.text(), falseProviderReceipt);
			assertRequestModeCounts(requests.slice(before), {
				cached: 1,
				auto: 1,
				ask: 0,
			});
		} finally {
			await view.unmount();
			client.clear();
		}
	}
});

test("unscoped Ultra plus a cold queryable login retains automatic and forced probes", async () => {
	const client = newClient();
	const before = requests.length;
	const ultra = {
		...payload().reports[0],
		provider: "google-ai-ultra",
		identity: "ultra@example.test",
		fetched_at: 0,
		limits: [],
	};
	respond = async (request) => ({
		status: 200,
		body: {
			result: {
				source: request.live ? "live" : "cached",
				fetched_at: Date.now(),
				probe_available: true,
				reports: request.live ? [ultra, ...payload().reports] : [ultra],
			},
		},
	});
	const view = await mountUsage(client);
	try {
		await view.settle();
		await view.settle();
		assertRequestModeCounts(requests.slice(before), {
			cached: 1,
			auto: 1,
			ask: 0,
		});
		assert.equal(requests[before].live, false);
		assert.match(view.text(), /Google AI Ultra.*Monthly allowance unknown/);
		assert.match(view.text(), /anthropic/);
		assert.match(view.actionLabel(), /Ask providers/);
		await view.clickAction();
		await view.settle();
		assertRequestModeCounts(requests.slice(before), {
			cached: 1,
			auto: 1,
			ask: 1,
		});
		assert.match(view.text(), /Providers answered/);
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("ask identities survive observer remounts and force distinct bridge reads", async () => {
	const client = newClient();
	const observed = [];
	respond = async (request) => {
		observed.push(request);
		return { status: 200, body: { result: payload("live") } };
	};

	const firstId = nextUsageAskId();
	const firstOptions = usageQueryOptions("radient", "ask", firstId);
	const first = new QueryObserver(client, firstOptions);
	const stopFirst = first.subscribe(() => {});
	await settle();
	assert.equal(observed.length, 1);
	assert.equal(observed[0].live, true);
	assert.equal(observed[0].refresh, true);
	stopFirst();

	// A separate mount gets its id from the same module sequence the component
	// uses. The distinct query identity must bypass the still-fresh ask cache.
	const secondId = nextUsageAskId();
	assert.ok(secondId > firstId, "ask ids must be monotonic across mounts");
	const secondOptions = usageQueryOptions("radient", "ask", secondId);
	assert.notDeepEqual(secondOptions.queryKey, firstOptions.queryKey);
	const second = new QueryObserver(client, secondOptions);
	const stopSecond = second.subscribe(() => {});
	await settle();
	assert.equal(observed.length, 2, "the remounted ask must reach the bridge");
	assert.deepEqual(
		observed.map(({ live, refresh }) => ({ live, refresh })),
		[
			{ live: true, refresh: true },
			{ live: true, refresh: true },
		],
	);

	stopSecond();
	client.clear();
});

test("open paints cached rows, discovers Radient automatically, then forces each ask", async () => {
	const client = newClient();
	const fresh = payload("live");
	fresh.reports[0].provider = "radient";
	fresh.reports[0].identity = "radient@example.com";
	let release;
	const { observer, unsubscribe, ask, observed } = await openUsage(client, {
		response: (request) =>
			request.refresh
				? Promise.resolve({ status: 200, body: { result: fresh } })
				: new Promise((resolve) => {
						release = () => resolve({ status: 200, body: { result: fresh } });
					}),
	});

	assert.equal(
		observer.getCurrentResult().data.reports[0].provider,
		"anthropic",
	);
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 0 });
	assert.equal(observed.at(-1).live, true);
	assert.equal(observed.at(-1).refresh, false);
	assert.equal(observer.getCurrentResult().isFetching, true);
	release();
	await settle();
	assert.equal(observer.getCurrentResult().data.reports[0].provider, "radient");
	assert.equal(
		observer.getCurrentResult().data.reports[0].identity,
		"radient@example.com",
	);

	ask(1);
	await settle();
	assert.equal(observed.at(-1).refresh, true);
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 1 });
	ask(2);
	await settle();
	assert.equal(observed.at(-1).refresh, true);
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 2 });

	unsubscribe();
	client.clear();
});

test("the loading story photographs the first automatic read in a scoped open", async () => {
	// The `loading` frame has been a picture of an unreachable toolbar TWICE.
	// First it showed `Ask providers now`, ENABLED, while the action was disabled
	// for every in-flight read; then it carried `Reading cached usage`, a third
	// in-flight label fed by a `checking` flag only a story sets — while the
	// container ENTERS on the automatic check and so paints `Checking provider
	// usage` from its first frame (design D1). Loading is precisely the state a
	// reviewer cannot check any other way, which is what makes an unreachable
	// frame worse than no frame.
	//
	// The third arm of the label and the flag that fed it are gone from the
	// shipped dialog now, so the question this test asks is the reachable one: do
	// the story's own args describe the frame a real open produces? The frame is
	// asserted against the story module's args (a copy would keep passing while
	// the committed frame stayed wrong) and the mount is asserted to paint the
	// same three things — skeleton body, the check's label, a usable action.
	const client = newClient();

	let release;
	respond = async () =>
		new Promise((resolve) => {
			release = () =>
				resolve({ status: 200, body: { result: payload("live") } });
		});
	const view = await mountUsage(client, "anthropic");
	try {
		assert.match(
			view.text(),
			/Loading provider usage/,
			"the skeleton is the first paint of an open",
		);
		assert.match(
			view.text(),
			/Checking provider usage/,
			"the open's own read is what the first paint names",
		);
		assert.doesNotMatch(
			view.text(),
			/Asking providers/,
			"first paint must not claim an ask the user never made",
		);
		assert.doesNotMatch(
			view.html(),
			/<button[^>]*\sdisabled(?=[\s>=])/,
			"a background read must leave the action usable",
		);
		assert.doesNotMatch(view.text(), /No usage reports/);
	} finally {
		release?.();
		await view.unmount();
	}

	// The story's own args, read from the story module rather than restated
	// here. Every flag is the one the container hands over at first paint: no
	// payload yet, a read in flight, nothing asked for by the user.
	assert.equal(
		loadingStoryArgs.payload,
		null,
		"an open starts with no payload of its own",
	);
	assert.equal(
		loadingStoryArgs.fetching,
		true,
		"the automatic check is out on the first frame",
	);
	assert.equal(
		loadingStoryArgs.loading,
		true,
		"and nothing has answered it yet",
	);
	assert.equal(
		Boolean(loadingStoryArgs.asked),
		false,
		"the first paint is not an ask the user made",
	);

	const beforeStatic = requests.length;
	const storyFrame = renderDialog({ ...loadingStoryArgs });
	const storyText = text(storyFrame);
	assert.match(
		storyText,
		/Checking provider usage/,
		"the frame must carry the label a real open paints, not a story-only one",
	);
	assert.match(storyText, /Loading provider usage/);
	assert.doesNotMatch(storyText, /Asking providers/);
	assert.doesNotMatch(
		storyText,
		/Reading cached usage/,
		"that label no longer exists in the shipped dialog, so a frame carrying it photographs nothing",
	);
	assert.doesNotMatch(
		storyFrame,
		/<button[^>]*\sdisabled(?=[\s>=])/,
		"the frame must agree with the story it is captured from: a background read leaves the action enabled",
	);
	assert.doesNotMatch(storyText, /No usage reports/);
	assert.equal(
		requests.length - beforeStatic,
		0,
		"a static render issues no backend requests",
	);

	client.clear();
});

test("the fetching story photographs a state the container can now reach", async () => {
	// The `fetching` frame showed cached numbers retained during a live ask,
	// which the container could not produce: `live` is in the key, so the ask
	// started a query with no data and the body rendered the word `Loading`.
	// The frame was hand-fed story props. With `placeholderData` the state is
	// real, and this asserts the story's args are the ones the container
	// actually hands over mid-ask.
	const client = newClient();
	const { observer, unsubscribe, release, observed } = await askLive(client);
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 1 });
	const live = observer.getCurrentResult();

	// What the container passes at this instant.
	const fromContainer = {
		payload: live.data,
		loading: live.isLoading,
		fetching: live.isFetching,
		asked: true,
	};
	// What the story pins. The flags must agree, or the frame is fiction.
	assert.equal(fetchingStoryArgs.fetching, fromContainer.fetching);
	assert.equal(Boolean(fetchingStoryArgs.loading), fromContainer.loading);
	assert.ok(fromContainer.payload, "the container must still hold a payload");
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 1 });
	// Both render a table with the in-flight label above it.
	for (const [name, args] of [
		["container", fromContainer],
		["story", fetchingStoryArgs],
	]) {
		const frame = text(renderDialog(args));
		assert.match(frame, /Asking providers/, name);
		assert.match(frame, /5-hour/, `${name} keeps the cached numbers`);
		assert.doesNotMatch(frame, /No usage reports/, name);
	}

	release();
	await settle();
	unsubscribe();
	client.clear();
});

test("opening /usage re-checks a FRESH automatic entry, so a new login appears", async () => {
	/*
	 * R1/Q1, reproduced on the path the container actually takes.
	 *
	 * The previous revision subscribed on the `cached` key and switched to `auto`
	 * from a mount effect. react-query consults `refetchOnMount` only from
	 * `QueryObserver.onSubscribe`, so the switch went through `setOptions` — which
	 * asks only whether the target query `isStale` — and inside the app's
	 * 5-minute `staleTime` the answer was no: the open issued NO request at all.
	 * That is the reported flow exactly (open `/usage`, store a Radient login,
	 * open it again seconds later), and the provider set stayed as it was.
	 *
	 * So the entry is primed with a real bridge read and confirmed FRESH under
	 * the app's own policy before the view opens; the open must still cross the
	 * bridge. On the previous head this assertion reads 0.
	 */
	const client = newClient();
	const observed = [];
	respond = async (request) => {
		observed.push(request);
		return { status: 200, body: { result: payload("live") } };
	};
	const options = usageQueryOptions("radient", "auto");
	await client.fetchQuery(options);
	assert.equal(observed.length, 1, "the cache is primed by a real bridge read");
	const primed = client.getQueryCache().find({ queryKey: options.queryKey });
	assert.equal(
		primed.isStaleByTime(defaultQueryOptions.queries.staleTime),
		false,
		"the reopen starts from an entry the app's own 5-minute policy calls fresh",
	);

	const before = observed.length;
	const view = await mountUsage(client, "radient");
	await view.settle();
	try {
		const opened = observed.slice(before);
		assertRequestModeCounts(opened, { cached: 1, auto: 1, ask: 0 });
		const autoRequest = opened.find(
			(request) => request.live && !request.refresh,
		);
		assert.deepEqual(autoRequest, {
			op: "usage.get",
			provider: "radient",
			live: true,
			refresh: false,
		});
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("a cold open paints the cached rows while the live read is still out", async () => {
	/*
	 * Q2/D1/U1. The cached snapshot answers in a local read; the live check is a
	 * network round trip across every signed-in provider. The previous revision
	 * switched keys before the snapshot answered, so its result was never
	 * rendered and the body was the skeleton for the whole live check — worse
	 * than the branch it replaced, which painted the backend's cached rows on a
	 * single SQLite read. Measured here as the user sees it: the row label is on
	 * screen while the live read is deliberately never answered.
	 */
	const client = newClient();
	respond = async (request) =>
		request.live
			? holdBridgeRequest()
			: { status: 200, body: { result: payload("cached") } };
	const view = await mountUsage(client);
	await view.settle(60);
	try {
		assert.match(
			view.text(),
			/5-hour/,
			"the cached numbers must paint while the live read is out",
		);
		assert.doesNotMatch(
			view.text(),
			/Loading provider usage/,
			"the skeleton must be gone once the cached answer landed",
		);
		assert.match(view.text(), /Checking provider usage/);
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("a failed automatic read keeps the cached numbers on screen", async () => {
	/*
	 * Q3, same root cause as Q2. The automatic read is unforced and unrequested,
	 * and when it failed the cached answer that had arrived seconds earlier was
	 * thrown away with it, so the open ended in an error body where `main` kept
	 * the table. A failure of a probe the user did not start must not take their
	 * numbers with it.
	 */
	const client = newClient();
	respond = async (request) => {
		if (!request.live)
			return { status: 200, body: { result: payload("cached") } };
		throw new Error("providers refused");
	};
	const view = await mountUsage(client);
	await view.settle(80);
	try {
		assert.match(
			view.text(),
			/5-hour/,
			"the cached numbers must survive a failed automatic read",
		);
		assert.doesNotMatch(view.text(), /Loading provider usage/);
		assert.doesNotMatch(
			view.text(),
			/No usage reports/,
			"the empty state must never render for a user who has numbers",
		);
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("the checking story's args are the ones the container hands over, and the check is announced", async () => {
	/*
	 * D2: `Checking` was the one in-flight story the container pin did not
	 * reach, so it could drift into depicting a toolbar the container cannot
	 * produce — the failure mode the pin exists for.
	 *
	 * U3: the polite region stayed silent for the automatic check, which is the
	 * only in-flight state this view adds. The label that changes is on a
	 * disabled-then-enabled control the user is not on, so a screen-reader user
	 * had no in-flight state and no completion signal for the flow this view
	 * exists to fix. Its sentence is now its own rather than the button's label
	 * (design D2), and the region is mounted empty and filled from an effect so
	 * the sentence is a CHANGE to a region that already exists — see
	 * `the polite region is mounted empty...` below.
	 */
	const client = newClient();
	const observed = [];
	respond = async (request) => {
		observed.push(request);
		return { status: 200, body: { result: payload("live") } };
	};
	// Prime the automatic key so the re-check has rows to keep on screen and
	// `isLoading` is false, then let the re-check hang: that is the instant the
	// story depicts.
	await client.fetchQuery(usageQueryOptions(undefined, "auto"));
	respond = async (request) =>
		request.live
			? holdBridgeRequest()
			: { status: 200, body: { result: payload("cached") } };
	const view = await mountUsage(client);
	await view.settle();
	const observer = new QueryObserver(
		client,
		usageQueryOptions(undefined, "auto"),
	);
	const stop = observer.subscribe(() => {});
	try {
		const live = observer.getCurrentResult();
		// What the container passes at this instant, read from the same query the
		// container renders rather than restated.
		const fromContainer = {
			payload: live.data,
			loading: live.isLoading,
			fetching: live.isFetching,
			asked: false,
		};
		assert.ok(fromContainer.payload, "the container must still hold a payload");
		assert.equal(checkingStoryArgs.fetching, fromContainer.fetching);
		assert.equal(Boolean(checkingStoryArgs.loading), fromContainer.loading);
		assert.equal(Boolean(checkingStoryArgs.asked), false);
		for (const [name, args] of [
			["container", fromContainer],
			["story", checkingStoryArgs],
		]) {
			const frame = text(renderDialog(args));
			assert.match(frame, /Checking provider usage/, name);
			assert.match(frame, /5-hour/, `${name} keeps the cached numbers`);
			assert.doesNotMatch(frame, /Asking providers/, name);
		}
		/*
		 * The check is announced through the polite region — and with a sentence of
		 * its own rather than the button's label, which is the echo the region
		 * exists to avoid (design D2). Read from the MOUNT: a static render runs no
		 * effects and so paints the region empty by construction.
		 */
		assert.match(
			view.html(),
			/<output[^>]*aria-live="polite"[^>]*>Checking for an updated usage report\.<\/output>/,
			"the automatic check must be announced through the polite region",
		);
		assert.doesNotMatch(view.html(), /Getting fresh usage from providers\./);
	} finally {
		stop();
		await view.unmount();
		client.clear();
	}
});

test("a failed explicit ask keeps the live rows it discovered", async () => {
	/*
	 * Review R8 / QA Q1, at the level the defect lived at.
	 *
	 * Every failed-ask assertion in this file drove a bare `QueryObserver` or read
	 * the receipt copy, and none of them mounted the container — which is exactly
	 * why the defect stayed green. It was a render-ORDER bug in the container's
	 * own last-known store: the cached snapshot re-asserted itself on the render
	 * where the ask's `data` is undefined, and that is the render react-query
	 * produces for a failed forced ask. So a user who opened `/usage` (the
	 * automatic check discovering the newly stored login), then pressed the ask
	 * and had it fail, watched the row this PR exists to surface leave the screen
	 * while the age line fell back from `Live report` to `Cached report`.
	 *
	 * Mounted, clicked, failed, read: the live rows must still be the ones on
	 * screen after that failure.
	 */
	const client = newClient();
	const live = payload("live");
	live.reports.push({
		...live.reports[0],
		provider: "radient",
		identity: "radient@example.com",
	});
	respond = async (request) => {
		if (!request.live)
			return { status: 200, body: { result: payload("cached") } };
		if (request.refresh) throw new Error("providers refused");
		return { status: 200, body: { result: live } };
	};
	const view = await mountUsage(client);
	try {
		await view.settle(); // Commit the local census before the auto query can start.
		await view.settle(60);
		assert.match(
			view.text(),
			/radient/,
			"the open's live read discovers the newly stored provider",
		);
		assert.match(view.text(), /Live report/);

		await view.clickAction();
		await view.settle(150);

		assert.equal(view.actionLabel(), "Ask providers again");
		assert.match(
			view.text(),
			/radient/,
			"a failed ask must not drop the rows the live read discovered",
		);
		assert.match(
			view.text(),
			/Live report/,
			"and the age line must keep the live vintage rather than the older cached one",
		);
		assert.doesNotMatch(view.text(), /Cached report/);
		assert.doesNotMatch(view.text(), /No usage reports/);
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("the last-known payload is scoped to the provider argument", async () => {
	/*
	 * QA R9. The store is a ref and a ref outlives the provider argument: the
	 * picker re-renders this container when the slash line changes, so a payload
	 * remembered for one provider would paint under another's scope until that
	 * scope's own read landed. A skeleton is honest about not knowing; another
	 * provider's rows are not, and nothing on screen would say whose they were.
	 *
	 * The new scope's reads are left unanswered, so the only rows that could
	 * appear are the previous scope's.
	 */
	const client = newClient();
	const radientOnly = payload("live");
	radientOnly.reports[0].provider = "radient";
	radientOnly.reports[0].identity = "radient@example.com";
	respond = async (request) =>
		request.provider === "anthropic"
			? holdBridgeRequest()
			: { status: 200, body: { result: radientOnly } };
	const view = await mountUsage(client, "radient");
	try {
		await view.settle(40);
		assert.match(
			view.text(),
			/radient/,
			"the scoped open must paint its own provider's rows",
		);

		await view.rerender("anthropic");
		await view.settle(40);

		assert.doesNotMatch(
			view.text(),
			/radient/,
			"the previous scope's rows must not paint under the new one",
		);
		assert.match(
			view.text(),
			/Loading provider usage/,
			"the new scope has no answer yet, and that is what it must say",
		);
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("the polite region is mounted empty, and its sentence arrives as a change", async () => {
	/*
	 * Design D2 / code R9. A live region announces a CHANGE to a region that is
	 * already in the document; a sentence that arrives WITH the node is its
	 * initial content, which browsers and screen readers do not reliably
	 * announce. Measured on the previous head: the commit that created the
	 * `<output>` already carried `Checking provider usage`, in a single insertion
	 * with no `characterData` record — so the automatic check, the announcement
	 * this region was added for, was silent, and the region's own comment claimed
	 * the opposite.
	 *
	 * Three things, all at MOUNT level because a static render runs no effects and
	 * so paints the region empty whatever the component does:
	 *  1. the region is EMPTY in the first committed frame;
	 *  2. its sentence arrives as a MUTATION of the region, `characterData`/child
	 *     insertion into a node the document already has — not carried in with it;
	 *  3. the two in-flight sentences are distinct from each other and from the
	 *     action's label, the region goes quiet on settle, and a plain re-render
	 *     repeats neither.
	 */
	const CHECK_SENTENCE = "Checking for an updated usage report.";
	const ASK_SENTENCE = "Getting fresh usage from providers.";
	const client = newClient();
	const census = Promise.withResolvers();

	let release = () => undefined;
	respond = async (request) =>
		request.live
			? new Promise((resolve) => {
					release = () =>
						resolve({ status: 200, body: { result: payload("live") } });
				})
			: census.promise.then(() => ({
					status: 200,
					body: { result: payload("cached") },
				}));

	const host = document.createElement("div");
	document.body.appendChild(host);
	const frames = [];
	const changes = [];
	const region = () => host.querySelector('output[aria-live="polite"]');
	const regionText = () => region()?.textContent ?? null;
	/*
	 * The instrument is pointed at the REGION, not at the host, and it is
	 * attached from inside the first layout effect — the only moment at which the
	 * region is known to be in the document and still empty. A region that
	 * arrives already carrying its text produces no record HERE, which is
	 * precisely the shape that is not announced; a sentence written afterwards is
	 * a mutation of a node the document already has, which is.
	 */
	const watcher = new dom.window.MutationObserver((entries) => {
		for (const entry of entries) changes.push(entry.type);
	});
	let watching = false;

	let bump = () => undefined;
	function Wrapper() {
		const [, setTick] = React.useState(0);
		bump = () => setTick((tick) => tick + 1);
		/*
		 * A parent LAYOUT effect, so each reading is the COMMITTED frame rather
		 * than a later look at it: passive effects — where the sentence is written
		 * — run after layout effects, which is what makes "empty at first paint"
		 * measurable instead of a race.
		 */
		React.useLayoutEffect(() => {
			frames.push(regionText());
			if (!watching && region()) {
				watching = true;
				watcher.observe(region(), {
					childList: true,
					characterData: true,
					subtree: true,
				});
			}
		});
		return React.createElement(UsageView, {
			onClose: () => undefined,
			action: { args: "" },
		});
	}

	const root = createRoot(host);
	await act(async () => {
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client },
				React.createElement(Wrapper),
			),
		);
	});
	try {
		assert.ok(region(), "the region must be mounted from the first paint");
		assert.equal(
			frames[0],
			"",
			"the region must enter the document EMPTY: text that arrives with the node is its initial content, and is not announced",
		);

		assert.ok(
			changes.length > 0,
			"the sentence must arrive as a MUTATION of the region: text that arrives with the node is its initial content, and is not announced",
		);
		assert.equal(
			regionText(),
			CHECK_SENTENCE,
			"the automatic check is what the open announces",
		);
		assert.notEqual(
			CHECK_SENTENCE,
			ASK_SENTENCE,
			"the check and the ask must not be the same sentence",
		);
		assert.equal(
			actionLabelIn(host),
			"",
			"no live action until the census replies",
		);
		census.resolve();
		await act(async () => {
			await settle();
		});
		assert.equal(actionLabelIn(host), "Checking provider usage");
		assert.notEqual(
			CHECK_SENTENCE,
			actionLabelIn(host),
			"the announced sentence must not echo the button's label",
		);

		// The user's own ask gets its own sentence, on the same mounted region.
		await act(async () => {
			actionButtonIn(host).dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.equal(actionLabelIn(host), "Asking providers");
		assert.equal(
			regionText(),
			ASK_SENTENCE,
			"the ask announces itself in its own words",
		);

		// A plain re-render must not repeat it.
		const before = changes.length;
		await act(async () => {
			bump();
		});
		await act(async () => {
			bump();
		});
		assert.equal(
			changes.length,
			before,
			"a re-render of the same in-flight state must write nothing into the region",
		);
		assert.equal(regionText(), ASK_SENTENCE);

		// And it goes quiet once the read settles: nothing to announce.
		release();
		await act(async () => {
			await settle(60);
		});
		assert.equal(
			regionText(),
			"",
			"the region must be silent once the read settles",
		);
	} finally {
		census.resolve();
		watcher.disconnect();
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	}
});

/**
 * Drive the shipped query options through the same cache/auto/ask transitions
 * as the container. The observer is what `useQuery` is built on, and its bridge
 * requests let these tests verify the mode contract alongside its state.
 */
async function openUsage(client, { hang = true, response } = {}) {
	let release;
	const observed = [];
	const answer = (request) => {
		if (!request.live)
			return { status: 200, body: { result: payload("cached") } };
		if (response) return response(request);
		return hang
			? new Promise((resolve) => {
					release = () =>
						resolve({ status: 200, body: { result: payload("live") } });
				})
			: Promise.reject(new Error("providers refused"));
	};
	respond = (request) => {
		observed.push(request);
		return answer(request);
	};

	const observer = new QueryObserver(
		client,
		usageQueryOptions(undefined, "cached"),
	);
	const unsubscribe = observer.subscribe(() => {});
	await settle();
	observer.setOptions(usageQueryOptions(undefined, "auto"));
	await settle(5);
	return {
		observer,
		unsubscribe,
		observed,
		release: () => release?.(),
		ask: (requestId) =>
			observer.setOptions(usageQueryOptions(undefined, "ask", requestId)),
	};
}

async function askLive(client, options) {
	const opened = await openUsage(client, options);
	opened.ask(1);
	await settle(5);
	return opened;
}

test("asking for live numbers keeps the cached table on screen", async () => {
	// `live` is part of the query key, so the ask starts a query with no cached
	// entry. Without `placeholderData` the body rendered the bare word
	// `Loading` and the tally vanished for the whole probe — a regression
	// against the TUI, which paints cached reports while the fetch runs behind
	// them (`UsagePanel.show_cached`).
	const client = newClient();

	const { observer, unsubscribe, release, observed } = await askLive(client);
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 1 });
	const state = observer.getCurrentResult();

	// The state the dialog receives mid-ask: the previous payload is STILL there
	// and the query is visibly fetching. Without `placeholderData` this is
	// `data: undefined, isLoading: true`, which renders the word `Loading`.
	assert.equal(state.isFetching, true, "the ask must be in flight");
	assert.ok(state.data, "the cached payload must survive the key switch");
	assert.equal(state.data.reports[0].limits[0].label, "5-hour");
	// `isLoading` is false precisely because placeholder data stands in, which
	// is what lets the dialog's `loading && !payload` guard keep the table up.
	assert.equal(state.isLoading, false);

	release();
	await settle();
	unsubscribe();
	client.clear();
});

test("a failed ask never shows empty-state copy to a user who has reports", async () => {
	// During a failed attempt's retry backoff the query reports neither loading
	// nor fetching, and the body fell through to "No usage reports. Sign in to a
	// provider that publishes quota…" — shown to someone looking at their own
	// reports a moment earlier. That is a false claim about their situation.
	const client = newClient();

	const { observer, unsubscribe, observed } = await askLive(client, {
		hang: false,
	});
	await settle(60);
	const state = observer.getCurrentResult();
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 1 });

	assert.equal(state.isError, true, "the ask must have failed");
	// react-query DROPS the placeholder on a final error, so the query itself
	// no longer holds the payload. That is the state the empty-state copy used
	// to render in — `isPending` is false, `isFetching` is false, and `data` is
	// undefined, so every guard phrased in terms of the query alone falls
	// through to "you have no reports" in front of someone who does.
	assert.equal(state.data, undefined);
	assert.equal(state.isFetching, false);

	// The container holds the last-known payload across that drop, so the frame
	// it renders in this state still has numbers in it. Asserted on the dialog
	// with the props the container hands over here, because a static render
	// remounts the container and cannot carry its state across the failure.
	const frame = text(
		renderDialog({
			payload: payload("cached"),
			loading: false,
			fetching: false,
			asked: true,
			error: null,
			outcome: { tone: "error", text: "providers refused" },
		}),
	);
	assert.match(frame, /5-hour/, "the last-known table must stay on screen");
	assert.doesNotMatch(
		frame,
		/No usage reports/,
		"empty-state copy must never render for a user who has reports",
	);
	// The failure is still reported, in the action's receipt rather than by
	// blanking the numbers.
	assert.match(frame, /providers refused/);

	unsubscribe();
	client.clear();
});

test("a failed ask with nothing cached still reports the failure", async () => {
	// The guard above must not swallow the error for a user who has no numbers:
	// with nothing to keep on screen, the error IS the body.
	const frame = text(
		renderDialog({
			payload: null,
			loading: false,
			fetching: false,
			asked: true,
			error: "The backend could not be reached.",
		}),
	);
	assert.match(frame, /The backend could not be reached\./);
	assert.doesNotMatch(frame, /No usage reports/);
});

test("each explicit ask gets a fresh query key", async () => {
	// Why "Ask providers again" was inert: the handler was `setLive(true)`, and
	// once `live` is already true that is a React no-op — the query key does not
	// change, so react-query re-applies the SAME options and a still-fresh query
	// does not refetch. The button relabelled itself to promise a repeat and
	// then did nothing; the only recovery was Esc and reopen.
	//
	// This pins the trap itself, at the bridge, so the fix cannot regress into
	// another key-identity trick: re-applying identical options sends nothing,
	// therefore the handler MUST issue an explicit refetch.
	//
	// NOTE this test characterises react-query rather than falsifying the old
	// code: it passes on the parent commit too, because the dead path was in
	// the CLICK HANDLER and a static render dispatches no events. The handler
	// itself is verified against the running app's request log — see the
	// remediation comment on the PR.
	const client = newClient();
	const { unsubscribe, ask, observed } = await openUsage(client, {
		response: async () => ({ status: 200, body: { result: payload("live") } }),
	});
	await settle(30);
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 0 });
	assert.equal(observed.at(-1).refresh, false);

	ask(1);
	await settle(30);
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 1 });
	assert.equal(observed.at(-1).refresh, true);
	ask(2);
	await settle(30);
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 2 });
	const last = observed[observed.length - 1];
	assert.equal(last.op, "usage.get");
	assert.equal(last.live, true);
	assert.equal(last.refresh, true);

	unsubscribe();
	client.clear();
});

test("the empty-state copy still renders when there genuinely are no reports", async () => {
	// The guard above must not be so broad that the real empty state stops
	// rendering: a user with no quota-publishing provider still needs the
	// sentence that names the remedy.
	const client = newClient();
	client.setQueryData(
		usageQueryOptions(undefined, "cached").queryKey,
		emptyPayload(),
	);
	const beforeRender = requests.length;
	const rendered = text(renderUsage(client));
	assert.equal(requests.length - beforeRender, 0);
	assert.match(rendered, /No usage reports/);
	assert.match(rendered, /Sign in to a provider that publishes quota/);
	// And no tally, since there is nothing to count.
	assert.doesNotMatch(rendered, /\d+ window/);
	client.clear();
});

test("the scroll body is a labelled, focusable region", async () => {
	// The rows are plain `li`s with nothing focusable in them, so without an
	// explicit tab stop the container could not receive focus and PageDown /
	// End / arrows did nothing — at real-account density roughly two thirds of
	// the content sits below the fold, locked behind a mouse wheel.
	const client = newClient();
	client.setQueryData(
		usageQueryOptions(undefined, "cached").queryKey,
		payload("cached"),
	);
	const rendered = renderUsage(client);
	// A labelled `<section>` IS the region landmark, so the role is implicit —
	// asserted on the element rather than on a `role` attribute that biome
	// correctly rejects as redundant.
	assert.match(
		rendered,
		/<section[^>]*aria-label="Report list"[^>]*>/,
		"the scroll body must be a labelled region",
	);
	assert.match(
		rendered,
		/<section[^>]*tabindex="0"[^>]*aria-label="Report list"/i,
		"the region must be a tab stop, or a keyboard user cannot scroll it",
	);
	// And it is the element that actually scrolls, not a sibling of it: the
	// overflow container has to be its ancestor for the key events to land.
	assert.match(
		rendered,
		/overflow-y-auto[^"]*"[^>]*>\s*<section[^>]*tabindex="0"/i,
		"the tab stop must sit inside the overflow container",
	);
	client.clear();
});

/*
 * ---------------------------------------------------------------------------
 * The failure contract, under the policy the app actually ships.
 *
 * These exist because the round that verified the receipt and the re-ask wiring
 * did so under a `retry: false` client this file used to construct, and the app
 * runs `retry: 1`. Everything below therefore asserts against `newClient()`,
 * which imports `defaultQueryOptions` from the app.
 * ---------------------------------------------------------------------------
 */

test("the query owns its retry contract instead of inheriting the global one", () => {
	// The app-wide default is `retry: 1`, which is right for a cheap read and
	// wrong for a fan-out across every signed-in provider's rate-limited usage
	// endpoint — and, left inherited, it put a silent retry window between the
	// click and any settled state, which is the window a failed ask showed
	// nothing in. The value matters less than the fact that this query STATES
	// one; an option object that omits `retry` is the defect.
	const options = usageQueryOptions(undefined, "ask", 1);
	assert.ok(
		Object.hasOwn(options, "retry"),
		"usageQueryOptions must state its own retry policy, not inherit it",
	);
	assert.equal(options.retry, 0);

	// And the policy it is being stated AGAINST is the one the app ships, so a
	// change to `query-client.ts` re-opens this decision rather than silently
	// altering what these tests are evidence about.
	assert.equal(defaultQueryOptions.queries.retry, 1);
});

test("a failed ask settles and carries a reason under the shipped policy", async () => {
	// The blocker: under `retry: 1` the failure did not settle inside the window
	// the user was looking at, so `errorUpdatedAt` stayed 0 and the view had
	// nothing to report. With the contract owned above, one attempt fires and
	// the query settles into a real error state carrying the provider's own
	// message.
	const client = newClient();
	const { observer, unsubscribe, observed } = await askLive(client, {
		hang: false,
	});
	await settle(60);
	const state = observer.getCurrentResult();
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 1 });

	assert.equal(state.isError, true, "the failed ask must reach an error state");
	assert.ok(
		state.errorUpdatedAt > 0,
		"the failure must be stamped, or no receipt can be derived from it",
	);
	assert.equal(state.fetchStatus, "idle", "nothing may still be in flight");
	// Exactly one attempt per ask: the retry contract, observed at the bridge
	// rather than read off the options.
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 1 });
	// The reason survives, which is what the receipt prints. `askLive`'s failure
	// mode is a rejected bridge call, so the shipped transport reports it as an
	// unreachable backend rather than as a provider's own refusal — either way
	// the receipt has a real sentence to print instead of nothing.
	assert.match(
		String(state.failureReason ?? state.error),
		/could not reach the backend/i,
	);

	unsubscribe();
	client.clear();
});

test("the re-ask sends a request after a failure, measured at the bridge", async () => {
	// U8's user-visible half: after a failed ask the button relabelled itself
	// and then sent nothing. Asserted by REQUEST COUNT rather than by reading
	// the rendered label, because the label was already right while the click
	// was dead.
	const client = newClient();

	const { observer, unsubscribe, ask, observed } = await askLive(client, {
		hang: false,
	});
	await settle(60);
	assert.equal(observer.getCurrentResult().isError, true);
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 1 });

	const afterFailure = observed.length;
	// Re-enter ask mode with a new identity, as the button handler does.
	ask(2);
	await settle(60);

	assert.equal(observed.length - afterFailure, 1);
	assertRequestModeCounts(observed, { cached: 1, auto: 1, ask: 2 });
	const last = observed[observed.length - 1];
	assert.equal(last.op, "usage.get");
	assert.equal(last.live, true);
	assert.equal(last.refresh, true);

	unsubscribe();
	client.clear();
});

test("a failed initial load shows the failure, never the sign-in copy", async () => {
	// The second consequence of U8: with the backend down at open there is no
	// payload, so `reports.length === 0` was true and the body told a user with
	// eleven reports to go sign in to a provider — outage advice replaced by
	// sign-in advice. The empty state is a claim about an ANSWER, so it now
	// requires one.
	const frame = text(
		renderDialog({
			payload: null,
			loading: false,
			fetching: false,
			asked: false,
			error: "Providers refused.",
		}),
	);
	assert.match(frame, /Providers refused\./);
	assert.doesNotMatch(
		frame,
		/No usage reports/,
		"a failed load must not render the empty state",
	);
	assert.doesNotMatch(frame, /Sign in to a provider that publishes quota/);
});

test("an unanswered load shows neither the empty copy nor a false receipt", async () => {
	// The in-between: no payload, no error, nothing settled. Previously this
	// fell through to the empty-state sentence as well, because every branch
	// above it required a payload or an error.
	const frame = text(
		renderDialog({
			payload: null,
			loading: false,
			fetching: true,
			asked: false,
			error: null,
		}),
	);
	assert.doesNotMatch(frame, /No usage reports/);
	assert.doesNotMatch(frame, /Sign in to a provider that publishes quota/);
});

test("the in-flight label names the read that is out, and only that read", async () => {
	// Opening does a cache-aware check, not the user's forced ask. The label has
	// TWO in-flight arms and this view can only paint two: ask and check. It used
	// to carry a third, `Reading cached usage`, fed by a `checking` flag no wiring
	// could set — the container enters on the automatic check, so the arm was
	// unreachable and a committed frame photographed it anyway (design D1). The
	// flag and the arm are gone, and this asserts what replaced them: an in-flight
	// non-ask read reads as the check, and the settled states keep their verbs.
	//
	// The region is EMPTY in every render below, and that is a property of the
	// instrument rather than a gap: `renderToStaticMarkup` runs no effects, and
	// the sentence is written by an effect so that it is a CHANGE to a region
	// that already exists. The mount-level half lives in
	// `the polite region is mounted empty...` below.
	const automaticCheckMarkup = renderDialog({
		payload: payload("cached"),
		loading: false,
		fetching: true,
	});
	const automaticCheck = text(automaticCheckMarkup);
	assert.match(automaticCheck, /Checking provider usage/);
	assert.doesNotMatch(automaticCheck, /Asking providers/);
	assert.doesNotMatch(automaticCheck, /Reading cached usage/);
	assert.match(
		automaticCheckMarkup,
		/<output[^>]*aria-live="polite"[^>]*><\/output>/,
		"the region is mounted from the first paint and filled later, so a static render shows the empty node its sentence lands in",
	);
	assert.doesNotMatch(
		automaticCheckMarkup,
		/Getting fresh usage from providers\./,
	);

	const liveAskMarkup = renderDialog({
		payload: payload("cached"),
		loading: false,
		fetching: true,
		asked: true,
	});
	const liveAsk = text(liveAskMarkup);
	assert.match(liveAsk, /Asking providers/);
	assert.doesNotMatch(liveAsk, /Checking provider usage/);
	assert.match(
		liveAskMarkup,
		/<output[^>]*aria-live="polite"[^>]*><\/output>/,
		"and empty here too: the ask's sentence is an effect's work, not markup",
	);

	// Settled, both modes return the action to its imperative.
	assert.match(
		text(
			renderDialog({
				payload: payload("live"),
				loading: false,
				fetching: false,
			}),
		),
		/Ask providers now/,
	);
	assert.match(
		text(
			renderDialog({
				payload: payload("live"),
				loading: false,
				fetching: false,
				asked: true,
			}),
		),
		/Ask providers again/,
	);
});

test("a balance row is spoken as missing a limit, not as missing a report", async () => {
	// U10: a remaining-only row prints `519.86 USD left` and was announced
	// `519.86 USD left, not reported` — the spoken status contradicting the
	// printed number. What is missing is the LIMIT.
	const balance = payload("cached");
	balance.reports[0].limits[0].amount = {
		used: null,
		limit: null,
		remaining: 519.86,
		used_fraction: null,
		unit: "usd",
	};
	const frame = text(renderDialog({ payload: balance, now: NOW }));
	assert.match(frame, /519\.86 USD left/);
	assert.match(frame, /no limit reported/);
	assert.doesNotMatch(
		frame,
		/519\.86 USD left, not reported/,
		"the spoken status must not contradict the printed number",
	);
});

/*
 * THE RESET WIRING, driven through the REAL container: a chip click, a
 * confirmation, the bridge, and the cache write the answer produces.
 *
 * Every claim below is about a path a unit test over the state machine cannot
 * reach. The first test pins the spend path as it shipped; the rest pin the
 * review round 1 findings against the real transition that produced them:
 *   B2  the pending id survives a close and reopen (the store is module-level);
 *   M1  an unscoped reset merges its ONE provider into the cached set;
 *   M2  two accounts' attempts settle independently;
 *   M3  focus follows every control an outcome unmounts;
 *   m2  the chip's spoken name carries the count;
 *   m3  a read that landed after the attempt started is not overwritten.
 */

/** One stored login on openai, as the route shapes a spendable block. */
const accountReport = ({
	ref = "cred:1",
	identity = "me@example.com",
	credits = 3,
} = {}) => ({
	provider: "openai",
	fetched_at: NOW,
	identity,
	notes: null,
	consecutive_failures: 0,
	usage_unavailable: false,
	next_probe_at_ms: null,
	credential_invalid: false,
	age_ms: 0,
	state: "available",
	resets_available: credits,
	// The backend publishes `cred:<row id>` here when the row has no identity
	// key, and an email/org id when it does: a fixture the schema refuses is a
	// fixture that hides a blocker (review round 1, B1).
	credential_ref: ref,
	limits: [
		{
			id: "five_hour",
			label: "5-hour",
			window: "five_hour",
			status: "exhausted",
			resets_at: null,
			resets_at_ms: NOW + 3_600_000,
			tier: "",
			shared: true,
			amount: {
				used: 100,
				limit: 100,
				remaining: 0,
				used_fraction: 1,
				unit: "percent",
			},
		},
	],
});

const resetPayload = (credits, over = {}, source = "cached") => ({
	reports: [accountReport({ ...over, credits })],
	source,
	fetched_at: NOW,
});

/** Two stored logins on ONE provider: the case the per-account map exists for. */
const twoAccountPayload = (creditsA, creditsB, source = "cached") => ({
	reports: [
		accountReport({
			ref: "cred:a",
			identity: "a@example.com",
			credits: creditsA,
		}),
		accountReport({
			ref: "cred:b",
			identity: "b@example.com",
			credits: creditsB,
		}),
	],
	source,
	fetched_at: NOW,
});

/** A provider the reset never touched, so "the reset erased it" is observable. */
const anthropicRow = () => payload().reports[0];

/** The redeem route's answer: one outcome plus, on a definitive one, the rows. */
const resetAnswer = (outcome, usage) => ({
	status: 200,
	body: {
		result: {
			reset: {
				outcome,
				windows_reset: outcome === "reset" ? 2 : 0,
				detail: "",
				refused: outcome === "refused",
			},
			usage,
		},
	},
});

test("a confirmed reset posts once, writes the returned report, and the result outlives the chip", async () => {
	resetResetAttempts();
	const client = newClient();
	const posted = [];
	respond = async (request) => {
		if (request.op === "usage.reset") {
			posted.push(request);
			// The post-spend report: the same account, credits at zero.
			return resetAnswer("reset", resetPayload(0, {}, "live"));
		}
		return { status: 200, body: { result: resetPayload(3) } };
	};
	const view = await mountUsage(client);
	await view.settle(60);
	const host = view.host();
	try {
		// The chip names the count and is reachable by its accessible name.
		const chip = buttonIn(host, /^Reset · 3$/);
		assert.ok(
			chip,
			`the chip must render on a spendable account: ${view.text()}`,
		);
		const name = chip.getAttribute("aria-label") ?? "";
		assert.match(name, /Reset the rate limits for openai · me@example\.com/);
		// m2: the spoken name carries the number the chip draws.
		assert.match(name, /3 reset credits left/);

		await press(chip, "the reset chip");
		// The confirmation states the cost and the account, and Cancel holds focus.
		assert.match(view.text(), /Reset openai · me@example\.com\?/);
		assert.match(view.text(), /Uses 1 of 3 reset credits/);
		assert.equal(
			document.activeElement?.textContent?.trim(),
			"Cancel",
			"the spending confirmation must open with Cancel focused",
		);

		await press(buttonIn(host, /^Confirm$/), "the confirmation's Confirm");
		await view.settle(80);

		assert.equal(posted.length, 1, "one confirm is one request");
		assert.equal(posted[0].op, "usage.reset");
		assert.equal(posted[0].provider, "openai");
		assert.equal(posted[0].credentialRef, "cred:1");
		assert.match(
			posted[0].redeemRequestId,
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			"the request must carry the UUID idempotency key",
		);
		// The result line is the success arm, and it is still there after the
		// chip went away: the answer's credits are zero, so the account is no
		// longer spendable and `canReset` now says so.
		assert.match(view.text(), /Cleared 2 rate-limit windows for openai/);
		assert.equal(
			buttonIn(host, /^Reset · /),
			undefined,
			"no chip once no credits are left",
		);
		// M3: the busy region unmounted while it held focus, and the result line
		// took the focus it handed back rather than dropping it to `<body>`.
		assert.equal(
			document.activeElement?.tagName,
			"OUTPUT",
			"the result line must receive the focus",
		);
		assert.match(
			document.activeElement?.textContent?.trim() ?? "",
			/Cleared 2 rate-limit windows/,
		);
		// And the rows behind it are the POST-SPEND ones the answer carried, not
		// a fabricated refresh: the cache write is what makes that true.
		const cached = client.getQueryData(
			usageQueryOptions(undefined, "auto", 0).queryKey,
		);
		assert.equal(cached?.reports?.[0]?.resets_available, 0);
		assert.equal(cached?.source, "live");
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("a failed reset keeps its request id across a close and reopen, so the retry cannot spend a second credit", async () => {
	resetResetAttempts();
	const client = newClient();
	const posted = [];
	respond = async (request) => {
		if (request.op === "usage.reset") {
			posted.push(request);
			/*
			 * BOTH the first attempt AND its one automatic retry fail, so the app
			 * ends in the unknown arm with the id still owed. The retry re-sends the
			 * same variables, which is exactly why that retry is safe on a spend:
			 * one id, one attempt at the vendor.
			 */
			if (posted.length <= 2) throw new Error("transport refused");
			return resetAnswer("already_redeemed", resetPayload(1, {}, "live"));
		}
		return { status: 200, body: { result: resetPayload(2) } };
	};
	let view = await mountUsage(client);
	await view.settle(60);
	try {
		await press(buttonIn(view.host(), /^Reset · 2$/), "the reset chip");
		await press(
			buttonIn(view.host(), /^Confirm$/),
			"the confirmation's Confirm",
		);
		// Past the app's own one-retry policy, so the unknown arm is the settled one.
		await view.settle(300);

		// The unknown arm: the line says so, and it offers the retry.
		assert.match(view.text(), /did not report a result/);
		assert.match(view.text(), /will not spend a second credit/);
		assert.ok(
			buttonIn(view.host(), /^Retry$/),
			"the unknown outcome must offer a retry",
		);
		assert.equal(posted.length, 2, "the app retried once, with the same id");
		const firstId = posted[0].redeemRequestId;

		/*
		 * CLOSING THE PANEL UNMOUNTS THIS VIEW, and that is the transition that used
		 * to lose the id: it lived in view state, so a reopen found `idle`, minted a
		 * fresh UUID, and the vendor — which only joins on an identical id — saw a
		 * second attempt on the same login (review round 1, B2).
		 */
		await view.unmount();
		view = await mountUsage(client);
		await view.settle(60);
		assert.match(
			view.text(),
			/did not report a result/,
			"the unknown outcome must survive the reopen",
		);
		await press(buttonIn(view.host(), /^Retry$/), "the retry");
		await press(
			buttonIn(view.host(), /^Confirm$/),
			"the reopened confirmation",
		);
		await view.settle(200);

		assert.equal(posted.length, 3);
		assert.equal(
			posted[2].redeemRequestId,
			firstId,
			"the retry after a reopen must carry the SAME id",
		);
		// The third answer is definitive, and says no second credit was spent.
		assert.match(view.text(), /had already been redeemed/);
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("an unscoped reset merges its provider into the cached set and keeps every other block", async () => {
	resetResetAttempts();
	const client = newClient();
	respond = async (request) => {
		if (request.op === "usage.reset") {
			/*
			 * The backend refreshed ONLY the provider it spent
			 * (`fetch_usage([body.provider], force_refresh=True)`), so this answer is
			 * a PARTIAL set. Writing it over the cache used to delete every other
			 * provider's block until the next read (review round 1, M1).
			 */
			return resetAnswer("reset", resetPayload(0, {}, "live"));
		}
		return {
			status: 200,
			body: {
				result: {
					reports: [accountReport({ credits: 3 }), anthropicRow()],
					source: "cached",
					fetched_at: NOW,
				},
			},
		};
	};
	const view = await mountUsage(client);
	await view.settle(60);
	try {
		assert.match(view.text(), /anthropic/);
		await press(buttonIn(view.host(), /^Reset · 3$/), "the reset chip");
		await press(
			buttonIn(view.host(), /^Confirm$/),
			"the confirmation's Confirm",
		);
		await view.settle(80);

		const cached = client.getQueryData(
			usageQueryOptions(undefined, "auto", 0).queryKey,
		);
		assert.deepEqual(
			(cached?.reports ?? []).map((report) => report.provider),
			["openai", "anthropic"],
			"the spent provider is replaced IN PLACE and the other one survives",
		);
		assert.equal(cached.reports[0].resets_available, 0);
		assert.equal(cached.reports[1].resets_available, undefined);
		assert.equal(cached.source, "live");
		assert.match(
			view.text(),
			/anthropic/,
			"its block must still be on screen after the spend",
		);
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("two accounts confirmed back-to-back both settle, and neither stays busy", async () => {
	resetResetAttempts();
	const client = newClient();
	const posted = [];
	let releaseFirst;
	const firstIsOut = new Promise((resolve) => {
		releaseFirst = resolve;
	});
	respond = async (request) => {
		if (request.op === "usage.reset") {
			posted.push(request);
			// Account A's answer is held until the test says so, so B is confirmed
			// while A is genuinely in flight.
			if (request.credentialRef === "cred:a") await firstIsOut;
			return resetAnswer(
				"reset",
				twoAccountPayload(
					request.credentialRef === "cred:a" ? 0 : 2,
					request.credentialRef === "cred:a" ? 2 : 0,
					"live",
				),
			);
		}
		return { status: 200, body: { result: twoAccountPayload(2, 2) } };
	};
	const view = await mountUsage(client);
	await view.settle(60);
	const host = view.host();
	const chipFor = (identity) =>
		[...host.querySelectorAll("button")].find((node) =>
			(node.getAttribute("aria-label") ?? "").includes(identity),
		);
	try {
		await press(chipFor("a@example.com"), "account A's reset chip");
		await press(buttonIn(host, /^Confirm$/), "A's Confirm");
		assert.equal(posted.length, 1, "A's spend is out");
		/*
		 * B is confirmed while A is still out. One shared `useMutation` with
		 * per-call callbacks kept only the LATEST call's handlers, so A's answer was
		 * never recorded: it sat in `busy` with disabled buttons and its rows were
		 * never written (review round 1, M2).
		 */
		await press(chipFor("b@example.com"), "account B's reset chip");
		await press(buttonIn(host, /^Confirm$/), "B's Confirm");
		assert.equal(posted.length, 2, "both accounts' spends are out");
		assert.equal(
			new Set(posted.map((request) => request.redeemRequestId)).size,
			2,
			"each account mints its own id",
		);

		releaseFirst();
		await view.settle(120);

		assert.match(
			view.text(),
			/Cleared 2 rate-limit windows for openai · a@example\.com/,
		);
		assert.match(
			view.text(),
			/Cleared 2 rate-limit windows for openai · b@example\.com/,
		);
		assert.doesNotMatch(
			view.text(),
			/Waiting for openai/,
			"neither account may be left in flight",
		);
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("focus follows the control every outcome unmounts", async () => {
	resetResetAttempts();
	const client = newClient();
	let spends = 0;
	respond = async (request) => {
		if (request.op === "usage.reset") {
			spends += 1;
			// The first spend leaves a credit (the chip comes back); the second
			// takes the account to zero (the chip cannot).
			return resetAnswer(
				"reset",
				resetPayload(spends === 1 ? 1 : 0, {}, "live"),
			);
		}
		return { status: 200, body: { result: resetPayload(3) } };
	};
	const view = await mountUsage(client);
	await view.settle(60);
	const host = view.host();
	try {
		// Cancel unmounts the confirmation that held the focus.
		await press(buttonIn(host, /^Reset · 3$/), "the reset chip");
		await press(buttonIn(host, /^Cancel$/), "the confirmation's Cancel");
		assert.equal(
			document.activeElement?.textContent?.trim(),
			"Reset · 3",
			"Cancel must hand the focus back to the chip",
		);

		// A definitive outcome unmounts the busy region.
		await press(buttonIn(host, /^Reset · 3$/), "the reset chip");
		await press(buttonIn(host, /^Confirm$/), "the confirmation's Confirm");
		await view.settle(80);
		assert.equal(
			document.activeElement?.tagName,
			"OUTPUT",
			"the result line must take the focus the busy region handed on",
		);

		// Dismiss unmounts the result line, and the chip is back: return to it.
		await press(buttonIn(host, /^Dismiss$/), "the result's Dismiss");
		assert.equal(
			document.activeElement?.textContent?.trim(),
			"Reset · 1",
			"Dismiss must return the focus to the chip",
		);

		// The second spend leaves no chip at all, so the block heading is the
		// only place left inside the block the user was reading.
		await press(buttonIn(host, /^Reset · 1$/), "the reset chip");
		await press(buttonIn(host, /^Confirm$/), "the confirmation's Confirm");
		await view.settle(80);
		await press(buttonIn(host, /^Dismiss$/), "the result's Dismiss");
		assert.equal(
			document.activeElement?.tagName,
			"H3",
			"with no chip left, the focus must land on the block heading",
		);
	} finally {
		await view.unmount();
		client.clear();
	}
});

test("a read that lands after the attempt started is not overwritten by the reset's answer", async () => {
	resetResetAttempts();
	const client = newClient();
	const posted = [];
	let liveReads = 0;
	let releaseReset;
	const resetIsOut = new Promise((resolve) => {
		releaseReset = resolve;
	});
	respond = async (request) => {
		if (request.op === "usage.reset") {
			posted.push(request);
			await resetIsOut;
			return resetAnswer("reset", resetPayload(0, {}, "live"));
		}
		if (request.live && !request.refresh) {
			liveReads += 1;
			// The open's own check answers 3 credits; the refetch below answers 5.
			return {
				status: 200,
				body: { result: resetPayload(liveReads === 1 ? 3 : 5, {}, "live") },
			};
		}
		return { status: 200, body: { result: resetPayload(3) } };
	};
	const view = await mountUsage(client);
	await view.settle(60);
	const host = view.host();
	try {
		await press(buttonIn(host, /^Reset · 3$/), "the reset chip");
		await press(buttonIn(host, /^Confirm$/), "the confirmation's Confirm");
		assert.equal(posted.length, 1, "the spend is out");
		/*
		 * A read lands on the SAME key while the spend is still out, so its rows are
		 * newer than the attempt. Writing the reset's answer over them rewound the
		 * table to a state the read had already replaced (review round 1, m3).
		 */
		await act(async () => {
			await client.refetchQueries({
				queryKey: usageQueryOptions(undefined, "auto", 0).queryKey,
			});
		});
		releaseReset();
		await view.settle(120);

		assert.ok(
			buttonIn(host, /^Reset · 5$/),
			`the newer read's credits must survive: ${view.text()}`,
		);
		const cached = client.getQueryData(
			usageQueryOptions(undefined, "auto", 0).queryKey,
		);
		assert.equal(cached?.reports?.[0]?.resets_available, 5);
	} finally {
		await view.unmount();
		client.clear();
	}
});

/* -------------------------------- run rates, Radient spend, and bottom inset */

const spendLimit = (over) => ({
	window: "monthly",
	status: null,
	resets_at: null,
	resets_at_ms: null,
	tier: "",
	shared: false,
	paid_fallback: false,
	...over,
	amount: {
		used: null,
		limit: null,
		remaining: null,
		used_fraction: null,
		unit: "usd",
		...(over.amount ?? {}),
	},
});

const spendReport = (over = {}) => ({
	provider: "radient",
	fetched_at: NOW,
	identity: "rk-…9c2e",
	notes: null,
	consecutive_failures: 0,
	usage_unavailable: false,
	next_probe_at_ms: null,
	credential_invalid: false,
	age_ms: 0,
	state: "available",
	limits: [],
	...over,
});

const spendPayload = (reports) => ({
	reports,
	source: "cached",
	fetched_at: NOW,
});

const RUN_RATE_GROUP = '[role="group"][aria-label="Estimated spend run rates"]';
const KEY_RUN_RATE_HINT = "Estimated from recent spend on this API key.";
const ACCOUNT_RUN_RATE_HINT =
	"Estimated from your own recent usage, not total organization spend.";

const runRateLaneAfter = (ul, label) => {
	const row = [...ul.querySelectorAll(":scope > li")].find(
		(li) =>
			!li.querySelector(RUN_RATE_GROUP) &&
			li.querySelectorAll(":scope > span")[1]?.textContent === label,
	);
	assert.ok(row, `row ${label} must render inside the rows list`);
	return row.nextElementSibling;
};

const assertRunRateGroup = ({ group, doc, hint, dailyText, monthlyText }) => {
	assert.ok(group, "run-rate group must render");
	assert.equal(group.getAttribute("role"), "group");
	assert.equal(group.getAttribute("aria-label"), "Estimated spend run rates");
	assert.equal(group.getAttribute("title"), hint);
	const hintId = group.getAttribute("aria-describedby");
	assert.ok(hintId, "group must reference its hint with aria-describedby");
	const hintNode = doc.getElementById(hintId);
	assert.ok(hintNode, "aria-describedby must resolve to a rendered element");
	assert.equal(hintNode.textContent, hint);
	assert.ok(hintNode.classList.contains("sr-only"), "hint node is sr-only");
	for (const p of doc.querySelectorAll("p")) {
		assert.ok(!p.textContent.includes(hint), "hint never renders as a <p>");
	}
	const visible = [...group.children].filter(
		(el) => !el.classList.contains("sr-only"),
	);
	assert.equal(visible.length, 2);
	assert.equal(visible[0].textContent, "Daily run rate");
	const figures = [...visible[1].children].map((el) => el.textContent);
	assert.deepEqual(figures, [dailyText, " · ", monthlyText]);
	assert.equal(group.querySelectorAll("ul, li, section, p").length, 0);
};

test("UsageDialog renders run rates, localized spend labels, detail, and pb-4 scroller", () => {
	const keyReport = spendReport({
		spend_run_rate: {
			daily_usd: 3.14,
			monthly_usd: 92.75,
			scope: "key",
			basis: "opaque-estimator-tag",
			sample_days: 20,
			as_of_ms: NOW,
		},
		limits: [
			spendLimit({
				id: "radient:balance",
				label: "Credit balance (USD)",
				shared: true,
				status: "ok",
				window: "lifetime",
				amount: { remaining: 42.18 },
			}),
			spendLimit({
				id: "radient:key-spend",
				// Deliberately not the desktop label: id mapping must win.
				label: "Wire key label",
				amount: { used: 84.2 },
				detail: "Last 30 days · $84.20 own · $312.55 team",
			}),
		],
	});
	const userReport = spendReport({
		identity: "user@example.com",
		spend_run_rate: {
			daily_usd: 2.05,
			monthly_usd: 61.9,
			scope: "account",
			basis: "opaque-account-tag",
			sample_days: 18,
			as_of_ms: NOW,
		},
		limits: [
			spendLimit({
				id: "radient:user-spend",
				label: "Wire user label",
				amount: { used: 61.4 },
				detail: "Last 30 days · $61.40 own",
			}),
		],
	});

	const markup = renderDialog({
		payload: spendPayload([keyReport, userReport]),
		now: NOW,
	});
	const rendered = text(markup);

	assert.match(rendered, /Key spend/);
	assert.doesNotMatch(rendered, /Wire key label/);
	assert.match(rendered, /Your spend/);
	assert.doesNotMatch(rendered, /Wire user label/);
	assert.match(rendered, /42\.18 USD left/);
	assert.match(rendered, /84\.20 USD/);
	assert.match(rendered, /Last 30 days · \$84\.20 own · \$312\.55 team/);
	assert.match(rendered, /Last 30 days · \$61\.40 own/);
	assert.match(rendered, /Daily run rate/);
	assert.match(rendered, /3\.14 USD\/day/);
	assert.doesNotMatch(rendered, /Monthly run rate/);
	assert.match(rendered, /92\.75 USD\/mo/);
	assert.match(rendered, /2\.05 USD\/day/);
	assert.match(rendered, /61\.90 USD\/mo/);
	// Opaque estimator basis tags never reach the screen.
	assert.doesNotMatch(rendered, /opaque-estimator-tag|opaque-account-tag/);

	const doc = new JSDOM(markup).window.document;
	const groups = [...doc.querySelectorAll(RUN_RATE_GROUP)];
	assert.equal(groups.length, 2);
	assertRunRateGroup({
		group: groups[0],
		doc,
		hint: KEY_RUN_RATE_HINT,
		dailyText: "3.14 USD/day",
		monthlyText: "92.75 USD/mo",
	});
	assertRunRateGroup({
		group: groups[1],
		doc,
		hint: ACCOUNT_RUN_RATE_HINT,
		dailyText: "2.05 USD/day",
		monthlyText: "61.90 USD/mo",
	});
	// Both reports have their exact spend anchor row, so each lane is an <li>
	// inside its <ul>, and no card grows a bottom footer section.
	[keyReport.limits.length, userReport.limits.length].forEach(
		(rowCount, index) => {
			const lane = groups[index].closest("li");
			assert.ok(lane, "attached lane renders as an <li>");
			assert.ok(lane.parentElement.tagName === "UL");
			assert.equal(
				lane.parentElement.querySelectorAll(":scope > li").length,
				rowCount + 1,
			);
			for (const li of lane.parentElement.querySelectorAll(":scope > li")) {
				assert.equal(li.tagName, "LI");
			}
		},
	);
	for (const card of doc.querySelectorAll("section")) {
		assert.equal(card.querySelectorAll(":scope > section").length, 0);
	}

	// The dialog-shell scroll box keeps its top/side insets and gains pb-4 so the
	// bottom card does not sit flush against the footer divider rule.
	const scroller = doc.querySelector("[data-panel-body]");
	assert.ok(scroller, "dialog body scroller must render");
	assert.ok(scroller.classList.contains("max-h-[min(60vh,520px)]"));
	assert.ok(scroller.classList.contains("pb-4"));
	assert.ok(scroller.classList.contains("px-5"));
	assert.ok(scroller.classList.contains("pt-3"));
});

test("UsageDialog attaches OpenRouter key run rate after openrouter:spend and before Total spend", () => {
	const reportEntry = spendReport({
		provider: "openrouter",
		identity: null,
		spend_run_rate: {
			daily_usd: 412.18,
			monthly_usd: 12365.4,
			scope: "key",
			basis: "openrouter_key_windows",
			sample_days: 6,
			as_of_ms: NOW,
		},
		limits: [
			spendLimit({
				id: "openrouter:balance",
				label: "Credits balance",
				status: "ok",
				window: "lifetime",
				amount: { remaining: 1250.82 },
				detail: "$43650.00 purchased",
			}),
			spendLimit({
				id: "openrouter:spend",
				label: "Key spend",
				window: "lifetime",
				amount: { used: 9187.69 },
				detail: "$382.94 today · $1097.60 this week · $2176.01 this month",
			}),
			spendLimit({
				id: "openrouter:total-spend",
				label: "Total spend",
				window: "lifetime",
				amount: { used: 42399.18 },
			}),
		],
	});
	const markup = renderDialog({
		payload: spendPayload([reportEntry]),
		now: NOW,
	});
	const rendered = text(markup);
	const doc = new JSDOM(markup).window.document;
	const ul = doc.querySelector("section ul");
	assert.ok(ul, "rows list must render");
	// 3 quota rows + 1 attached run-rate lane; every direct <ul> child is an <li>.
	assert.equal(ul.children.length, 4);
	assert.equal(ul.querySelectorAll(":scope > li").length, 4);
	assert.ok([...ul.children].every((el) => el.tagName === "LI"));
	// Only the three real meter rows carry meter labels.
	const meterLabels = [...ul.querySelectorAll(":scope > li")]
		.filter((li) => !li.querySelector(RUN_RATE_GROUP))
		.map((li) => li.querySelectorAll(":scope > span")[1]?.textContent);
	assert.deepEqual(meterLabels, [
		"Credits balance",
		"Key spend",
		"Total spend",
	]);

	const lane = runRateLaneAfter(ul, "Key spend");
	assert.equal(lane?.tagName, "LI");
	assert.ok(lane.classList.contains("pt-0"));
	assert.ok(lane.classList.contains("pb-0.5"));
	assert.ok(!lane.classList.contains("border-t"));
	assert.equal(lane.getAttribute("title"), KEY_RUN_RATE_HINT);
	// Immediately before the Total spend row, never below it.
	const afterLane = lane.nextElementSibling;
	assert.ok(afterLane);
	assert.equal(
		afterLane.querySelectorAll(":scope > span")[1]?.textContent,
		"Total spend",
	);
	// Cumulative spend-so-far detail above the lane is retained verbatim.
	assert.ok(
		lane.previousElementSibling.textContent.includes(
			"$382.94 today · $1097.60 this week · $2176.01 this month",
		),
	);

	const groups = doc.querySelectorAll(RUN_RATE_GROUP);
	assert.equal(groups.length, 1);
	assertRunRateGroup({
		group: groups[0],
		doc,
		hint: KEY_RUN_RATE_HINT,
		dailyText: "412.18 USD/day",
		monthlyText: "12365.40 USD/mo",
	});
	// Hint appears once in rendered text (the sr-only span), never as visible prose.
	assert.equal(rendered.split(KEY_RUN_RATE_HINT).length - 1, 1);
	assert.doesNotMatch(rendered, /openrouter_key_windows|Monthly run rate/);
});

test("UsageDialog attaches generic key run rate after provider :key-spend row, never Credits balance or Total spend", () => {
	const reportEntry = spendReport({
		provider: "openai",
		identity: null,
		spend_run_rate: {
			daily_usd: 12.34,
			monthly_usd: 370.2,
			scope: "key",
			basis: "openai_key_windows",
			sample_days: 7,
			as_of_ms: NOW,
		},
		limits: [
			spendLimit({
				id: "openai:balance",
				label: "Credits balance",
				status: "ok",
				window: "lifetime",
				amount: { remaining: 50 },
				// Non-empty detail traps any account-style detail fallback.
				detail: "$50.00 available",
			}),
			spendLimit({
				id: "openai:key-spend",
				label: "API key spend",
				amount: { used: 123.45 },
				detail: "Last 30 days · $123.45",
			}),
			spendLimit({
				id: "openai:total-spend",
				label: "Total spend",
				window: "lifetime",
				amount: { used: 999.99 },
			}),
		],
	});
	const markup = renderDialog({
		payload: spendPayload([reportEntry]),
		now: NOW,
	});
	const doc = new JSDOM(markup).window.document;
	const card = doc.querySelector("section");
	const ul = card.querySelector("ul");
	assert.ok(ul, "rows list must render");
	// 3 meter rows + 1 attached run-rate lane, all <li> inside <ul>.
	assert.equal(ul.children.length, 4);
	assert.equal(ul.querySelectorAll(":scope > li").length, 4);
	assert.ok([...ul.children].every((el) => el.tagName === "LI"));
	assert.equal(card.querySelectorAll("li").length, 4);

	const groups = card.querySelectorAll(RUN_RATE_GROUP);
	assert.equal(groups.length, 1, "run rate renders exactly once");
	const lane = runRateLaneAfter(ul, "API key spend");
	assert.equal(lane.tagName, "LI");
	assert.equal(
		lane.parentElement,
		ul,
		"lane sits inside <ul>, not bottom <div>",
	);
	assert.equal(groups[0].closest("li"), lane);
	assert.equal(groups[0].closest("ul"), ul);

	// Immediately before Total spend, and never after Credits balance.
	assert.equal(
		lane.nextElementSibling.querySelectorAll(":scope > span")[1]?.textContent,
		"Total spend",
	);
	const balanceRow = [...ul.querySelectorAll(":scope > li")].find(
		(li) =>
			li.querySelectorAll(":scope > span")[1]?.textContent ===
			"Credits balance",
	);
	assert.notEqual(balanceRow.nextElementSibling, lane);
	assert.equal(
		balanceRow.nextElementSibling.querySelectorAll(":scope > span")[1]
			?.textContent,
		"API key spend",
	);
	assertRunRateGroup({
		group: groups[0],
		doc,
		hint: KEY_RUN_RATE_HINT,
		dailyText: "12.34 USD/day",
		monthlyText: "370.20 USD/mo",
	});
});

test("UsageDialog picks first :key-spend row in row order when multiple key-spend rows exist", () => {
	const reportEntry = spendReport({
		provider: "openai",
		identity: null,
		spend_run_rate: {
			daily_usd: 4.2,
			monthly_usd: 126,
			scope: "key",
			basis: "provider_key_windows",
			sample_days: 6,
			as_of_ms: NOW,
		},
		limits: [
			spendLimit({
				id: "vendor:balance",
				label: "Credits balance",
				window: "lifetime",
				amount: { remaining: 20 },
				detail: "$20.00 available",
			}),
			spendLimit({
				id: "anthropic:key-spend",
				label: "Anthropic key spend",
				amount: { used: 40 },
				detail: "Last 30 days · $40.00",
			}),
			spendLimit({
				id: "google:key-spend",
				label: "Google key spend",
				amount: { used: 25 },
				detail: "Last 30 days · $25.00",
			}),
			spendLimit({
				id: "openai:total-spend",
				label: "Total spend",
				window: "lifetime",
				amount: { used: 200 },
			}),
		],
	});
	const markup = renderDialog({
		payload: spendPayload([reportEntry]),
		now: NOW,
	});
	const doc = new JSDOM(markup).window.document;
	const card = doc.querySelector("section");
	const ul = card.querySelector("ul");
	assert.ok(ul);
	assert.equal(ul.querySelectorAll(":scope > li").length, 5);
	assert.ok([...ul.children].every((el) => el.tagName === "LI"));

	const lane = runRateLaneAfter(ul, "Anthropic key spend");
	assert.equal(lane.tagName, "LI");
	assert.equal(lane.parentElement, ul);
	// Lane sits between the first and second :key-spend rows, nowhere else.
	assert.equal(
		lane.nextElementSibling.querySelectorAll(":scope > span")[1]?.textContent,
		"Google key spend",
	);
	const balanceRow = [...ul.querySelectorAll(":scope > li")].find(
		(li) =>
			li.querySelectorAll(":scope > span")[1]?.textContent ===
			"Credits balance",
	);
	const secondKeyRow = [...ul.querySelectorAll(":scope > li")].find(
		(li) =>
			li.querySelectorAll(":scope > span")[1]?.textContent ===
			"Google key spend",
	);
	const totalRow = [...ul.querySelectorAll(":scope > li")].find(
		(li) =>
			li.querySelectorAll(":scope > span")[1]?.textContent === "Total spend",
	);
	assert.notEqual(balanceRow.nextElementSibling, lane);
	assert.notEqual(secondKeyRow.nextElementSibling, lane);
	assert.equal(secondKeyRow.nextElementSibling, totalRow);
	assert.notEqual(totalRow.previousElementSibling, lane);
	assert.equal(card.querySelectorAll(RUN_RATE_GROUP).length, 1);
	assert.equal(card.querySelectorAll(RUN_RATE_GROUP)[0].closest("ul"), ul);
});

test("UsageDialog keeps explicit key anchors, no-key-spend fallback, and account anchor rules unchanged", () => {
	const keyRate = (daily = 2.5) => ({
		daily_usd: daily,
		monthly_usd: daily * 30,
		scope: "key",
		basis: "key_windows",
		sample_days: 5,
		as_of_ms: NOW,
	});
	const labelOf = (li) => li?.querySelectorAll(":scope > span")[1]?.textContent;

	// Explicit ids still win over an earlier generic :key-spend row, and a lone
	// radient:key-spend or openrouter:spend still anchors its own lane.
	const priorityCases = [
		{
			id: "radient:key-spend",
			label: "Key spend",
			limits: [
				spendLimit({
					id: "vendor:key-spend",
					label: "Vendor key spend",
					amount: { used: 10 },
					detail: "Last 30 days",
				}),
				spendLimit({
					id: "radient:key-spend",
					label: "Key spend",
					amount: { used: 84.2 },
					detail: "Last 30 days",
				}),
			],
		},
		{
			id: "openrouter:spend",
			label: "Key spend",
			limits: [
				spendLimit({
					id: "openrouter:balance",
					label: "Credits balance",
					amount: { remaining: 50 },
				}),
				spendLimit({
					id: "openrouter:key-spend",
					label: "OpenRouter key window spend",
					amount: { used: 30 },
				}),
				spendLimit({
					id: "openrouter:spend",
					label: "Key spend",
					amount: { used: 9187.69 },
					detail: "$382.94 today",
				}),
			],
		},
	];
	for (const { limits, label } of priorityCases) {
		const markup = renderDialog({
			payload: spendPayload([
				spendReport({
					spend_run_rate: keyRate(),
					limits: [
						...limits,
						spendLimit({
							id: "vendor:total-spend",
							label: "Total spend",
							amount: { used: 500 },
						}),
					],
				}),
			]),
			now: NOW,
		});
		const doc = new JSDOM(markup).window.document;
		const ul = doc.querySelector("section ul");
		assert.equal(ul.querySelectorAll(":scope > li").length, limits.length + 2);
		const lane = runRateLaneAfter(ul, label);
		assert.equal(lane.tagName, "LI");
		assert.equal(labelOf(lane.nextElementSibling), "Total spend");
		for (const li of ul.querySelectorAll(":scope > li")) {
			if (labelOf(li) !== label) assert.notEqual(li.nextElementSibling, lane);
		}
		assert.equal(doc.querySelectorAll(RUN_RATE_GROUP).length, 1);
	}

	// No exact :key-spend suffix (near-miss ids or Total spend do not qualify):
	// lane falls back to a <div> outside <ul>.
	const fallbackMarkup = renderDialog({
		payload: spendPayload([
			spendReport({
				provider: "openai",
				identity: null,
				spend_run_rate: keyRate(1.75),
				limits: [
					spendLimit({
						id: "openai:balance",
						label: "Credits balance",
						amount: { remaining: 12 },
						detail: "$12.00 available",
					}),
					spendLimit({
						id: "openai:total-spend",
						label: "Total spend",
						amount: { used: 300 },
						detail: "$300.00 lifetime",
					}),
					spendLimit({
						id: "openai:key-spend-monthly",
						label: "Monthly key spend cap",
						amount: { used: 40, limit: 100 },
					}),
				],
			}),
		]),
		now: NOW,
	});
	const fallbackDoc = new JSDOM(fallbackMarkup).window.document;
	const fallbackCard = fallbackDoc.querySelector("section");
	const fallbackUl = fallbackCard.querySelector("ul");
	assert.equal(fallbackUl.querySelectorAll(":scope > li").length, 3);
	assert.equal(fallbackUl.querySelectorAll(RUN_RATE_GROUP).length, 0);
	assert.equal(fallbackCard.querySelectorAll("li").length, 3);
	const fallbackGroups = fallbackCard.querySelectorAll(RUN_RATE_GROUP);
	assert.equal(fallbackGroups.length, 1);
	const fallbackWrapper = fallbackGroups[0].parentElement;
	assert.equal(fallbackWrapper.tagName, "DIV");
	assert.equal(fallbackWrapper.closest("ul"), null);

	// Account scope ignores :key-spend suffixes: prefers radient:user-spend, then
	// first row with detail.
	for (const [limits, expectedLabel] of [
		[
			[
				spendLimit({
					id: "openai:key-spend",
					label: "OpenAI key spend",
					amount: { used: 40 },
					detail: "Last 30 days",
				}),
				spendLimit({
					id: "radient:user-spend",
					label: "Wire user label",
					amount: { used: 61.4 },
					detail: "Last 30 days",
				}),
			],
			"Your spend",
		],
		[
			[
				spendLimit({
					id: "openai:key-spend",
					label: "OpenAI key spend",
					amount: { used: 40 },
					detail: "",
				}),
				spendLimit({
					id: "openai:extra-spend",
					label: "Extra spend",
					amount: { used: 12 },
					detail: "Last 7 days",
				}),
			],
			"Extra spend",
		],
	]) {
		const markup = renderDialog({
			payload: spendPayload([
				spendReport({
					spend_run_rate: { ...keyRate(3.1), scope: "account" },
					limits,
				}),
			]),
			now: NOW,
		});
		const doc = new JSDOM(markup).window.document;
		const ul = doc.querySelector("section ul");
		const lane = runRateLaneAfter(ul, expectedLabel);
		assert.equal(lane.tagName, "LI");
		for (const li of ul.querySelectorAll(":scope > li")) {
			if (labelOf(li) !== expectedLabel) {
				assert.notEqual(li.nextElementSibling, lane);
			}
		}
	}
});

test("UsageDialog binds Radient account run rate to Your spend, never Key spend, Credit balance, or card bottom", () => {
	const reportEntry = spendReport({
		identity: "damian@radienthq.com",
		spend_run_rate: {
			daily_usd: 364.27,
			monthly_usd: 10928.1,
			scope: "account",
			basis: "radient_series",
			sample_days: 7,
			as_of_ms: NOW,
		},
		limits: [
			spendLimit({
				id: "radient:balance",
				label: "Credit balance (USD)",
				status: "ok",
				window: "lifetime",
				amount: { remaining: 2945.02 },
				detail: "$2945.02 available",
			}),
			spendLimit({
				id: "radient:key-spend",
				label: "Wire key label",
				amount: { used: 84.2 },
				detail: "Last 30 days · $84.20 own",
			}),
			spendLimit({
				id: "radient:user-spend",
				label: "Wire user label",
				window: "30d",
				amount: { used: 2176.01 },
				detail: "$2176.01 last 30 days · $382.94 last 24h",
			}),
			spendLimit({
				id: "radient:extra",
				label: "Team allowance",
				amount: { used: 10, limit: 100, unit: "percent", used_fraction: 0.1 },
			}),
		],
	});
	const markup = renderDialog({
		payload: spendPayload([reportEntry]),
		now: NOW,
	});
	const rendered = text(markup);
	const doc = new JSDOM(markup).window.document;
	const ul = doc.querySelector("section ul");
	assert.ok(ul);
	assert.equal(ul.querySelectorAll(":scope > li").length, 5);
	assert.ok([...ul.children].every((el) => el.tagName === "LI"));

	const lane = runRateLaneAfter(ul, "Your spend");
	assert.equal(lane?.tagName, "LI");
	assert.ok(lane.querySelector(RUN_RATE_GROUP));
	// Key spend is immediately followed by Your spend, NOT by the run-rate lane.
	const keyRow = [...ul.querySelectorAll(":scope > li")].find(
		(li) =>
			li.querySelectorAll(":scope > span")[1]?.textContent === "Key spend",
	);
	assert.equal(
		keyRow.nextElementSibling.querySelectorAll(":scope > span")[1]?.textContent,
		"Your spend",
	);
	// Neither Credit balance nor the trailing row is followed by the lane.
	const balanceRow = [...ul.querySelectorAll(":scope > li")].find(
		(li) =>
			li.querySelectorAll(":scope > span")[1]?.textContent ===
			"Credit balance (USD)",
	);
	assert.notEqual(balanceRow.nextElementSibling, lane);
	assert.equal(
		lane.nextElementSibling.querySelectorAll(":scope > span")[1]?.textContent,
		"Team allowance",
	);
	assertRunRateGroup({
		group: doc.querySelector(RUN_RATE_GROUP),
		doc,
		hint: ACCOUNT_RUN_RATE_HINT,
		dailyText: "364.27 USD/day",
		monthlyText: "10928.10 USD/mo",
	});
	assert.doesNotMatch(rendered, /radient_series/);
});

test("UsageDialog anchors DeepSeek balance_drawdown run rate under the balance detail row", () => {
	const reportEntry = spendReport({
		provider: "deepseek",
		identity: null,
		spend_run_rate: {
			daily_usd: 6.42,
			monthly_usd: 192.6,
			scope: "account",
			basis: "balance_drawdown",
			sample_days: 4,
			as_of_ms: NOW,
		},
		limits: [
			spendLimit({
				id: "deepseek:balance:usd",
				label: "Balance (USD)",
				status: "ok",
				window: "lifetime",
				amount: { remaining: 86.4 },
				detail: "80.00 USD paid · 6.40 USD granted",
			}),
		],
	});
	const markup = renderDialog({
		payload: spendPayload([reportEntry]),
		now: NOW,
	});
	const rendered = text(markup);
	const doc = new JSDOM(markup).window.document;
	const ul = doc.querySelector("section ul");
	assert.ok(ul);
	assert.equal(ul.querySelectorAll(":scope > li").length, 2);
	assert.ok([...ul.children].every((el) => el.tagName === "LI"));
	const lane = runRateLaneAfter(ul, "Balance (USD)");
	assert.equal(lane?.tagName, "LI");
	assert.equal(lane.nextElementSibling, null, "lane is the last item in <ul>");
	assertRunRateGroup({
		group: lane.querySelector(RUN_RATE_GROUP),
		doc,
		hint: ACCOUNT_RUN_RATE_HINT,
		dailyText: "6.42 USD/day",
		monthlyText: "192.60 USD/mo",
	});
	assert.doesNotMatch(rendered, /balance_drawdown/);
});

test("UsageDialog renders non-attached run-rate fallback once outside <ul> with strict list semantics", () => {
	const cases = [
		{
			// Key scope with no openrouter:spend and no :key-spend suffix row.
			reportEntry: spendReport({
				provider: "openrouter",
				spend_run_rate: {
					daily_usd: 1.25,
					monthly_usd: 37.5,
					scope: "key",
					basis: "unmatched_key_basis",
					sample_days: 5,
					as_of_ms: NOW,
				},
				limits: [
					spendLimit({
						id: "openrouter:balance",
						label: "Credits balance",
						amount: { remaining: 50 },
						detail: "$50.00 purchased",
					}),
					spendLimit({
						id: "openrouter:total-spend",
						label: "Total spend",
						amount: { used: 900 },
					}),
				],
			}),
			hint: KEY_RUN_RATE_HINT,
			dailyText: "1.25 USD/day",
			monthlyText: "37.50 USD/mo",
			rowCount: 2,
		},
		{
			// Account scope never binds to openrouter:spend, and with no row
			// carrying detail there is no firstDetail anchor either.
			reportEntry: spendReport({
				provider: "openrouter",
				spend_run_rate: {
					daily_usd: 4.5,
					monthly_usd: 135,
					scope: "account",
					basis: "account_no_detail_basis",
					sample_days: 5,
					as_of_ms: NOW,
				},
				limits: [
					spendLimit({
						id: "openrouter:spend",
						label: "Key spend",
						amount: { used: 100 },
					}),
				],
			}),
			hint: ACCOUNT_RUN_RATE_HINT,
			dailyText: "4.50 USD/day",
			monthlyText: "135.00 USD/mo",
			rowCount: 1,
		},
	];

	for (const { reportEntry, hint, dailyText, monthlyText, rowCount } of cases) {
		const markup = renderDialog({
			payload: spendPayload([reportEntry]),
			now: NOW,
		});
		const rendered = text(markup);
		const doc = new JSDOM(markup).window.document;
		const card = doc.querySelector("section");
		const ul = card.querySelector("ul");
		assert.ok(ul);
		assert.equal(ul.children.length, rowCount);
		assert.equal(ul.querySelectorAll(":scope > li").length, rowCount);
		assert.ok([...ul.children].every((el) => el.tagName === "LI"));
		assert.equal(
			ul.querySelectorAll(RUN_RATE_GROUP).length,
			0,
			"fallback lane never sits inside <ul>",
		);
		assert.equal(
			card.querySelectorAll("li").length,
			rowCount,
			"no stray <li> is rendered outside <ul>",
		);
		const groups = card.querySelectorAll(RUN_RATE_GROUP);
		assert.equal(groups.length, 1, "fallback lane renders exactly once");
		const wrapper = groups[0].parentElement;
		assert.equal(wrapper.tagName, "DIV");
		assert.equal(wrapper.closest("ul"), null);
		assert.equal(wrapper.getAttribute("title"), hint);
		assertRunRateGroup({
			group: groups[0],
			doc,
			hint,
			dailyText,
			monthlyText,
		});
		assert.doesNotMatch(
			rendered,
			/unmatched_key_basis|account_no_detail_basis/,
		);
	}
});

test("UsageDialog omits run-rate lane when spend_run_rate is null, absent, or invalid", () => {
	const baseLimits = [
		spendLimit({
			id: "radient:key-spend",
			label: "Wire key label",
			amount: { used: 84.2 },
		}),
	];
	const { spend_run_rate: _ignored, ...noFieldReport } = spendReport({
		spend_run_rate: null,
		limits: baseLimits,
	});
	const invalidRates = [
		null,
		undefined,
		{ daily_usd: Number.NaN, monthly_usd: 92.75 },
		{ daily_usd: 3.14, monthly_usd: Number.POSITIVE_INFINITY },
		{ daily_usd: -0.5, monthly_usd: 92.75 },
		{ daily_usd: 3.14, monthly_usd: -1 },
	];

	const cases = [
		{ ...noFieldReport, limits: baseLimits },
		...invalidRates.map((spend_run_rate) =>
			spendReport({ limits: baseLimits, spend_run_rate }),
		),
	];
	for (const reportEntry of cases) {
		const markup = renderDialog({
			payload: spendPayload([reportEntry]),
			now: NOW,
		});
		const rendered = text(markup);
		assert.doesNotMatch(rendered, /Daily run rate/);
		assert.doesNotMatch(rendered, /Monthly run rate/);
		const doc = new JSDOM(markup).window.document;
		assert.equal(doc.querySelector(RUN_RATE_GROUP), null);
		// Only the real spend row's <li> exists.
		assert.equal(doc.querySelectorAll("li").length, 1);
		// The spend row itself and the window tally still render unchanged.
		assert.match(rendered, /Key spend/);
		assert.match(rendered, /84\.20 USD/);
		assert.match(rendered, /1 window/);
	}
});

const DETAIL_HINT_TEXT =
	"Rough estimate from OpenAI of how many messages your remaining extra credits can buy. Actual counts vary.";
const DETAIL_HINT_TRIGGER = '[data-testid="detail-hint-trigger"]';

const detailHintReport = () =>
	spendReport({
		provider: "openai",
		identity: "damian.tran@minervaai.io",
		limits: [
			spendLimit({
				id: "openai:credits",
				label: "Extra credits",
				window: "lifetime",
				status: "ok",
				paid_fallback: true,
				available: true,
				amount: { remaining: 625, unit: "credits" },
				detail: "~15,625–81,250 local messages · ~1,200–3,000 cloud tasks",
				detail_hint: DETAIL_HINT_TEXT,
			}),
			spendLimit({
				id: "openai:weekly",
				label: "7 day",
				window: "weekly",
				status: "ok",
				amount: { used_fraction: 0 },
				detail: "~4,000 local messages per week",
			}),
			spendLimit({
				id: "openai:no-detail",
				label: "5 hour",
				window: "five_hour",
				status: "ok",
				amount: { used_fraction: 0.2 },
				detail: "",
				detail_hint: DETAIL_HINT_TEXT,
			}),
		],
	});

test("LimitRowView renders detail hint trigger only beside non-empty detail", () => {
	const markup = renderDialog({
		payload: spendPayload([detailHintReport()]),
		now: NOW,
	});
	const doc = new JSDOM(markup).window.document;
	const ul = doc.querySelector("ul");
	assert.ok(ul, "report rows render inside a <ul>");
	// Only row 1 has both detail and detail_hint: row 2 has detail but no hint,
	// and row 3 has a stray hint but empty detail (no detail row, no orphan icon).
	assert.equal(ul.children.length, 3);
	assert.equal(ul.querySelectorAll(":scope > li").length, 3);
	for (const child of ul.children) assert.equal(child.tagName, "LI");

	const triggers = ul.querySelectorAll(DETAIL_HINT_TRIGGER);
	assert.equal(triggers.length, 1, "exactly one hint trigger renders");
	const [fundedLi, weeklyLi, noDetailLi] = ul.querySelectorAll(":scope > li");

	const trigger = fundedLi.querySelector(DETAIL_HINT_TRIGGER);
	assert.ok(trigger, "funded row renders its hint trigger");
	assert.equal(trigger.tagName, "SPAN");
	assert.equal(trigger.getAttribute("tabindex"), "0");
	assert.equal(trigger.getAttribute("aria-label"), DETAIL_HINT_TEXT);
	assert.equal(
		trigger.hasAttribute("title"),
		false,
		"no native title tooltip stacks on the Radix tooltip",
	);
	assert.equal(
		trigger.hasAttribute("role"),
		false,
		"passive trigger has no button role",
	);
	assert.ok(trigger.querySelector("svg"), "trigger draws an info icon");

	const detailSpan = fundedLi.querySelector(":scope > span.col-span-4");
	assert.ok(detailSpan, "detail wrapper renders across tracks 2-5");
	assert.ok(detailSpan.classList.contains("col-start-2"));
	assert.ok(!detailSpan.classList.contains("col-span-5"));
	assert.ok(
		detailSpan.contains(trigger),
		"hint icon sits inside the detail line",
	);
	const detailText = detailSpan.querySelector("span[title]");
	assert.ok(detailText, "detail text span renders");
	assert.equal(
		detailText.getAttribute("title"),
		"~15,625–81,250 local messages · ~1,200–3,000 cloud tasks",
	);
	assert.equal(
		detailText.textContent,
		"~15,625–81,250 local messages · ~1,200–3,000 cloud tasks",
	);

	assert.equal(weeklyLi.querySelector(DETAIL_HINT_TRIGGER), null);
	assert.match(weeklyLi.textContent, /~4,000 local messages per week/);
	assert.equal(noDetailLi.querySelector(DETAIL_HINT_TRIGGER), null);
	assert.equal(
		noDetailLi.querySelector("span.col-span-4, span.col-span-5"),
		null,
	);
	assert.equal(
		noDetailLi.children.length,
		5,
		"five meter cells and no run-out slot when no row has a hint",
	);
});

test("detail hint tooltip opens on keyboard focus and dismisses on Escape", async () => {
	const client = newClient();
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	const tooltipPanel = () => document.querySelector("[data-lo-tooltip-panel]");
	const findPanelWithHint = () => {
		const panel = tooltipPanel();
		return panel?.textContent?.includes(DETAIL_HINT_TEXT) ? panel : null;
	};
	const waitFor = async (predicate, label) => {
		const deadline = Date.now() + 500;
		while (Date.now() < deadline) {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			if (predicate()) return;
		}
		assert.ok(predicate(), `${label} within 500ms`);
	};

	try {
		await act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client },
					React.createElement(UsageDialog, {
						onClose: () => undefined,
						onFetchLive: () => undefined,
						now: NOW,
						payload: spendPayload([detailHintReport()]),
					}),
				),
			);
		});

		const trigger = host.querySelector(DETAIL_HINT_TRIGGER);
		assert.ok(trigger, "mounted dialog renders the hint trigger");
		assert.equal(tooltipPanel(), null, "tooltip panel is closed before focus");

		await act(async () => {
			trigger.focus();
			trigger.dispatchEvent(
				new dom.window.FocusEvent("focusin", { bubbles: true }),
			);
		});
		await waitFor(
			findPanelWithHint,
			"focus opens tooltip with detail_hint text",
		);
		assert.equal(
			document.activeElement,
			trigger,
			"keyboard focus stays on the trigger while the hint is open",
		);
		// Radix wires aria-describedby to the open tooltip content for screen readers.
		const describedBy = trigger.getAttribute("aria-describedby");
		if (describedBy) {
			assert.ok(
				document
					.getElementById(describedBy)
					?.textContent?.includes(DETAIL_HINT_TEXT),
				"aria-describedby resolves to the open tooltip content",
			);
		}

		await act(async () => {
			trigger.dispatchEvent(
				new dom.window.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await waitFor(() => !tooltipPanel(), "Escape dismisses the tooltip");
	} finally {
		await act(async () => {
			if (document.activeElement instanceof dom.window.HTMLElement) {
				document.activeElement.blur();
			}
			root.unmount();
		});
		host.remove();
		client.clear();
	}
});

const RUNOUT_HINT_SELECTOR = "[data-runout-hint]";
const ROW_GRID_TEMPLATE =
	"grid grid-cols-[0.375rem_9rem_minmax(6rem,1fr)_11rem_7.5rem] max-[767px]:grid-cols-[0.375rem_8rem_minmax(3rem,1fr)_9rem_6.5rem] items-center gap-x-2";
const ROW_GRID_WITH_RUNOUT_TEMPLATE =
	"grid grid-cols-[0.375rem_9rem_minmax(6rem,1fr)_11rem_7.5rem_6.5rem] max-[767px]:grid-cols-[0.375rem_6.5rem_minmax(3rem,1fr)_9rem_6.5rem_6.5rem] items-center gap-x-2";
const ROW_GRID_CLASS = `${ROW_GRID_TEMPLATE} py-0.5`;
const ROW_GRID_WITH_RUNOUT_CLASS = `${ROW_GRID_WITH_RUNOUT_TEMPLATE} py-0.5`;
const COL_START_RE = /^col-start-(\d+)$/;
const COL_SPAN_RE = /^col-span-(\d+)$/;

/**
 * Every `<li>` in the table (meter row AND attached run-rate lane, across every
 * provider card) carries the exact same fixed `ROW_GRID`/`ROW_GRID_WITH_RUNOUT`
 * template, places its cells into tracks 1..N without wrapping, and places
 * every explicit `col-start-*` child so `col-start + col-span <= N + 1` — so CSS
 * Grid never synthesizes an implicit column in 5- or 6-track mode.
 */
const assertSingleGridTemplate = (doc, trackCount) => {
	const template =
		trackCount === 6 ? ROW_GRID_WITH_RUNOUT_TEMPLATE : ROW_GRID_TEMPLATE;
	const expectedGridToken = template.split(" ")[1];
	const lis = [...doc.querySelectorAll("ul > li")];
	assert.ok(lis.length > 0, "table renders rows");
	const gridTokens = new Set();
	for (const li of lis) {
		const gridToken = [...li.classList].find((c) =>
			c.startsWith("grid-cols-["),
		);
		gridTokens.add(gridToken);
		assert.ok(li.classList.contains("grid"));
		assert.equal(gridToken, expectedGridToken);
		assert.ok(li.className.includes(template));
		assert.ok(!li.className.includes("grid-cols-subgrid"));
		if (li.querySelector(":scope > [role='group']")) {
			// Attached RunRateLane: one explicit `col-span-4 col-start-2` child.
			assert.equal(li.children.length, 1);
		} else {
			const hasDetail = [...li.children].some((c) =>
				c.classList.contains("col-start-2"),
			);
			const expectedCells = trackCount + (hasDetail ? 1 : 0);
			assert.equal(li.children.length, expectedCells);
		}
		for (const cell of li.children) {
			const startMatch = [...cell.classList]
				.map((c) => COL_START_RE.exec(c))
				.find(Boolean);
			if (!startMatch) continue;
			const colStart = Number(startMatch[1]);
			const spanMatch = [...cell.classList]
				.map((c) => COL_SPAN_RE.exec(c))
				.find(Boolean);
			assert.ok(spanMatch, "explicit col-start child declares col-span");
			const colSpan = Number(spanMatch[1]);
			assert.ok(
				colStart + colSpan <= trackCount + 1,
				`col-start-${colStart} + col-span-${colSpan} creates an implicit track in a ${trackCount}-track grid`,
			);
		}
	}
	assert.equal(
		gridTokens.size,
		1,
		"every li (meter and run-rate alike, all cards) shares one grid-cols template",
	);

	for (const section of doc.querySelectorAll("section")) {
		const cluster = section.querySelector(".ms-auto.flex.items-baseline");
		if (!cluster) continue;
		assert.equal(cluster.children.length, trackCount === 6 ? 3 : 2);
		const last = cluster.lastElementChild;
		assert.ok(cluster.children[0].classList.contains("w-44"));
		assert.ok(cluster.children[0].classList.contains("max-[767px]:w-36"));
		assert.ok(cluster.children[1].classList.contains("w-30"));
		assert.ok(cluster.children[1].classList.contains("max-[767px]:w-26"));
		if (trackCount === 6) {
			assert.ok(last.classList.contains("w-[6.5rem]"));
			assert.equal(last.getAttribute("aria-hidden"), "true");
		} else {
			assert.ok(last.classList.contains("w-30"));
			assert.ok(!cluster.querySelector(".w-\\[6\\.5rem\\]"));
		}
	}
};
const RUNOUT_TOOLTIP_TEXT =
	"Projected time until quota runs out at current burn rate, not the reset time";
const stripBidiMarks = (value) =>
	value.replace(/[\u200e\u200f\u2066-\u2069]/g, "");
const expectedRunoutText = (duration) => `out in ~\u2068${duration}\u2069`;

const runoutEst = (over = {}) => ({
	window_key: "5h",
	kind: "5h",
	used_ratio: 0.62,
	burn_per_hour: 0.3,
	eta_seconds: 9_600,
	runout_at_ms: NOW + 9_600_000,
	time_until_reset_seconds: 14_400,
	will_exhaust_before_reset: true,
	depleted: false,
	surface: true,
	as_of_ms: NOW,
	samples_used: 20,
	primary: true,
	...over,
});

const runoutLimit = (id, over = {}) =>
	spendLimit({
		id,
		label: "5 hour",
		window: "five_hour",
		shared: true,
		resets_at_ms: NOW + 4 * 3_600_000,
		...over,
		amount: {
			used: 62,
			limit: 100,
			used_fraction: 0.62,
			unit: "percent",
			...(over.amount ?? {}),
		},
	});

const runoutReport = (limits, over = {}) =>
	spendReport({
		provider: "anthropic",
		identity: "person@example.test",
		limits,
		...over,
	});

const renderTableDoc = (reports, now = NOW) =>
	new JSDOM(renderReports({ reports, source: "live", now })).window.document;

test("non-risk rows use 5-track template with no track-6 slot, bounded content label, bar floor, and consistent col-span", () => {
	assert.equal(ROW_GRID, ROW_GRID_TEMPLATE);
	assert.equal(ROW_GRID_WITH_RUNOUT, ROW_GRID_WITH_RUNOUT_TEMPLATE);
	assert.equal(RUNOUT_COLUMN, "w-[6.5rem]");

	const baseLimits = [
		runoutLimit("anthropic:5h"),
		runoutLimit("anthropic:7d", {
			label: "7 day",
			window: "weekly",
			detail: "Weekly pool shared across models",
		}),
	];
	const baseDoc = renderTableDoc([runoutReport(baseLimits)]);
	const baselineHtml = baseDoc.body.innerHTML;
	const baseLis = baseDoc.querySelectorAll("ul > li");
	assert.equal(baseLis.length, 2);
	assert.equal(baseLis[0].children.length, 5, "five meter cells, no 6th slot");
	assert.equal(baseLis[1].children.length, 6, "five meter cells plus detail");
	assert.equal(baseDoc.querySelector("ul").getAttribute("class"), "pt-1.5");
	for (const li of baseLis) {
		assert.equal(li.getAttribute("class"), ROW_GRID_CLASS);
		assert.equal(li.getAttribute("title"), null);
		assert.ok(!li.textContent.includes("out in"));
		assert.ok(
			![...li.querySelectorAll("[title]")].some(
				(el) => el.getAttribute("title") === RUNOUT_TOOLTIP_TEXT,
			),
		);
		// Zero run-out space reserved anywhere on a non-risk row (no 6th cell,
		// no `w-[6.5rem]` placeholder) and no extra tab stops.
		assert.equal(li.querySelectorAll(".w-\\[6\\.5rem\\]").length, 0);
		assert.equal(li.querySelectorAll("[tabindex], button, a").length, 0);
	}
	assert.equal(
		baseLis[0].querySelector(".sr-only")?.textContent,
		", within limit",
	);
	assert.equal(baseDoc.querySelectorAll(RUNOUT_HINT_SELECTOR).length, 0);
	assert.equal(baseDoc.querySelector("[class*='@container']"), null);

	// Label track is fixed `9rem` on desktop (`8rem` narrow) with `max-w-full
	// truncate` + native `title` tooltip; bar floor is `minmax(6rem,1fr)` on
	// desktop and `minmax(3rem,1fr)` narrow; no track 6 in `ROW_GRID`.
	assert.equal(
		ROW_GRID.split(" ")[1],
		"grid-cols-[0.375rem_9rem_minmax(6rem,1fr)_11rem_7.5rem]",
	);
	assert.ok(!ROW_GRID.includes("minmax(3rem,max-content)"));
	const labelSpan = baseLis[0].children[1];
	assert.ok(labelSpan.classList.contains("min-w-0"));
	assert.ok(labelSpan.classList.contains("max-w-full"));
	assert.ok(labelSpan.classList.contains("truncate"));
	assert.equal(labelSpan.getAttribute("title"), labelSpan.textContent);

	// Exact baseline classes on the fixed amount and countdown cells (tracks 4
	// and 5 untouched) and detail spanning tracks 2–5 (`col-span-4 col-start-2`).
	const amountSpan = baseLis[0].children[3];
	const countdownSpan = baseLis[0].children[4];
	assert.equal(
		amountSpan.getAttribute("class"),
		"truncate text-end font-mono text-mono-sm tabular-nums text-ink-muted",
	);
	assert.equal(
		countdownSpan.getAttribute("class"),
		"truncate text-end text-ink-dim text-meta",
	);
	assert.equal(countdownSpan.textContent, "resets in 4h");
	const detailSpan = baseLis[1].children[5];
	assert.ok(detailSpan.classList.contains("col-span-4"));
	assert.ok(detailSpan.classList.contains("col-start-2"));
	assert.ok(!detailSpan.classList.contains("col-span-5"));
	assertSingleGridTemplate(baseDoc, 5);

	const quietVariants = [
		{ quota_runout: null },
		{ quota_runout: undefined },
		{ quota_runout: runoutEst({ surface: false }) },
		{
			quota_runout: runoutEst({
				surface: false,
				will_exhaust_before_reset: false,
			}),
		},
		{
			quota_runout: runoutEst({
				depleted: true,
				will_exhaust_before_reset: true,
				surface: false,
				runout_at_ms: null,
			}),
		},
		{ quota_runout: runoutEst({ as_of_ms: NOW - 30 * 60_000 - 1 }) },
		{ quota_runout: runoutEst({ as_of_ms: NOW + 5 * 60_000 + 1 }) },
		{ quota_runout: runoutEst({ runout_at_ms: NOW - 5 * 60_000 }) },
		{ quota_runout: runoutEst({ runout_at_ms: Number.NaN }) },
	];
	for (const over of quietVariants) {
		const quietLimits = [
			runoutLimit("anthropic:5h", over),
			runoutLimit("anthropic:7d", {
				label: "7 day",
				window: "weekly",
				detail: "Weekly pool shared across models",
				...over,
			}),
		];
		const doc = renderTableDoc([runoutReport(quietLimits)]);
		assert.equal(
			doc.body.innerHTML,
			baselineHtml,
			`non-risk variant ${JSON.stringify(over)} changed innerHTML`,
		);
		const li0 = doc.querySelectorAll("ul > li")[0];
		assert.equal(li0.children.length, 5);
		assertSingleGridTemplate(doc, 5);
		assert.equal(li0.querySelector(".sr-only")?.textContent, ", within limit");
		assert.equal(doc.querySelectorAll(RUNOUT_HINT_SELECTOR).length, 0);
	}

	// Paid fallback, unlimited, degraded, usage_unavailable and credential_invalid
	// reports render the exact same DOM as the same rows with quota_runout omitted.
	const gatedBase = [
		runoutLimit("anthropic:5h", { paid_fallback: true, available: true }),
		runoutLimit("anthropic:7d", {
			label: "7 day",
			window: "weekly",
			detail: "Weekly pool shared across models",
			unlimited: true,
		}),
	];
	const withRunout = (limits) =>
		limits.map((l) => ({ ...l, quota_runout: runoutEst() }));
	assert.equal(
		renderTableDoc([runoutReport(withRunout(gatedBase))]).body.innerHTML,
		renderTableDoc([runoutReport(gatedBase)]).body.innerHTML,
	);
	for (const reportOver of [
		{ state: "unavailable" },
		{ state: "reauth_required" },
		{ usage_unavailable: true },
		{ credential_invalid: true },
	]) {
		const quietReport = [runoutReport(baseLimits, reportOver)];
		const gatedReport = [runoutReport(withRunout(baseLimits), reportOver)];
		assert.equal(
			renderTableDoc(gatedReport).body.innerHTML,
			renderTableDoc(quietReport).body.innerHTML,
			`report flags ${JSON.stringify(reportOver)} leaked run-out DOM`,
		);
		assert.equal(
			renderTableDoc(gatedReport).querySelectorAll(RUNOUT_HINT_SELECTOR).length,
			0,
		);
	}

	// Loading skeleton renders 5 grid children on the 5-track ROW_GRID.
	const loadingDoc = new JSDOM(renderDialog({ loading: true, payload: null }))
		.window.document;
	const skeletonGrids = [
		...loadingDoc.querySelectorAll("div[class*='grid-cols-']"),
	];
	assert.ok(skeletonGrids.length > 0, "skeleton grid rows render");
	for (const grid of skeletonGrids) {
		assert.ok(grid.className.includes(ROW_GRID_TEMPLATE));
		assert.equal(grid.children.length, 5);
		assert.ok(!grid.querySelector(".w-\\[6\\.5rem\\]"));
	}

	// UsageDialog alone widens its PickerHost shell to 58rem bounded by viewport;
	// other `wide` pickers keep `max-w-3xl` untouched.
	const dialogDoc = new JSDOM(
		renderDialog({
			payload: spendPayload([runoutReport(baseLimits)]),
			now: NOW,
		}),
	).window.document;
	const shells = [...dialogDoc.querySelectorAll("div")].filter((el) =>
		el.classList.contains("max-w-[58rem]"),
	);
	assert.equal(shells.length, 1, "usage dialog shell carries max-w-[58rem]");
	assert.ok(shells[0].classList.contains("w-full"));
	assert.ok(!shells[0].classList.contains("max-w-3xl"));
	const otherShells = [
		...new JSDOM(renderHost({})).window.document.querySelectorAll(
			"div[class*='max-w-']",
		),
	].map((el) => el.className);
	assert.ok(otherShells.some((cls) => cls.includes("max-w-3xl")));
	assert.ok(otherShells.every((cls) => !cls.includes("max-w-[58rem]")));
	// Direct PickerHost contract: passing contentClassName merges width overrides
	// over `wide` defaults (twMerge drops max-w-3xl when max-w-[58rem] follows).
	const customHostShells = [
		...new JSDOM(
			renderHost({ contentClassName: "w-full max-w-[58rem]" }),
		).window.document.querySelectorAll("div[class*='max-w-']"),
	].map((el) => el.className);
	assert.ok(
		customHostShells.some(
			(cls) => cls.includes("max-w-[58rem]") && !cls.includes("max-w-3xl"),
		),
	);
});

test("risk row renders one compact inline run-out fragment with tooltip, sr-only run-out, fixed 6-track grid and intact tracks 1-5", () => {
	const riskLimit = runoutLimit("anthropic:5h", { quota_runout: runoutEst() });
	const calmLimit = runoutLimit("anthropic:7d", {
		label: "7 day",
		window: "weekly",
		quota_runout: null,
	});
	const baseDoc = renderTableDoc([
		runoutReport([
			runoutLimit("anthropic:5h"),
			runoutLimit("anthropic:7d", {
				label: "7 day",
				window: "weekly",
			}),
		]),
	]);
	const doc = renderTableDoc([runoutReport([riskLimit, calmLimit])]);

	// Never an extra row, card, list item or divider: same element counts.
	for (const tag of ["li", "ul", "section", "div", "hr"]) {
		assert.equal(
			doc.querySelectorAll(tag).length,
			baseDoc.querySelectorAll(tag).length,
			`element count for <${tag}> changed`,
		);
	}

	const [riskLi, calmLi] = doc.querySelectorAll("ul > li");
	const baseRiskLi = baseDoc.querySelectorAll("ul > li")[0];
	// Non-risk row in a mixed panel has the exact same child count and exact same
	// 6-track <li> grid template as the risk row (0px track shift, columns aligned),
	// even though a pure non-risk panel omits track 6.
	assert.equal(calmLi.children.length, 6);
	assert.equal(riskLi.children.length, 6);
	assert.equal(baseRiskLi.children.length, 5);
	assert.equal(riskLi.getAttribute("class"), ROW_GRID_WITH_RUNOUT_CLASS);
	assert.equal(riskLi.getAttribute("class"), calmLi.getAttribute("class"));
	assert.equal(baseRiskLi.getAttribute("class"), ROW_GRID_CLASS);
	assert.notEqual(
		riskLi.getAttribute("class"),
		baseRiskLi.getAttribute("class"),
	);
	assert.ok(!riskLi.getAttribute("class").includes("@min-"));
	for (const cls of ["grid", "items-center", "gap-x-2", "py-0.5"]) {
		assert.ok(riskLi.classList.contains(cls), `row missing class ${cls}`);
	}

	const hints = doc.querySelectorAll(RUNOUT_HINT_SELECTOR);
	assert.equal(hints.length, 1);
	const hint = hints[0];
	assert.equal(hint.tagName, "SPAN");
	assert.equal(hint.textContent, expectedRunoutText("2h40m"));
	assert.equal(stripBidiMarks(hint.textContent), "out in ~2h40m");
	// Inner text span carries the native burn-vs-reset tooltip; outer cell span
	// is the grid track cell itself.
	assert.equal(hint.getAttribute("title"), null);
	const inner = hint.querySelector(":scope > span");
	assert.ok(inner);
	assert.equal(inner.getAttribute("title"), RUNOUT_TOOLTIP_TEXT);
	assert.equal(inner.textContent, expectedRunoutText("2h40m"));
	assert.equal(hint.parentElement, riskLi);
	assert.equal(riskLi.children[5], hint);
	for (const cls of [
		"w-full",
		"ps-1.5",
		"truncate",
		"text-start",
		"font-mono",
		"text-meta-sm",
		"text-warning",
		"tabular-nums",
	]) {
		assert.ok(hint.classList.contains(cls), `hint missing class ${cls}`);
	}
	for (const cls of [
		"hidden",
		"text-right",
		"text-left",
		"text-meta",
		"text-mono-sm",
		"w-[6.5rem]",
	]) {
		assert.ok(!hint.classList.contains(cls), `hint must not have ${cls}`);
	}

	// Non-risk row's 6th child is the empty placeholder, and its `sr-only` is unchanged.
	const calmSlot = calmLi.children[5];
	assert.ok(calmSlot.classList.contains("w-[6.5rem]"));
	assert.equal(calmSlot.getAttribute("aria-hidden"), "true");
	assert.equal(calmSlot.textContent, "");
	assert.equal(calmSlot.getAttribute("title"), null);
	assert.equal(calmSlot.querySelector("[title]"), null);
	assert.equal(calmLi.querySelector(RUNOUT_HINT_SELECTOR), null);
	assert.ok(!calmLi.textContent.includes("out in"));
	assert.equal(calmLi.querySelector(".sr-only").textContent, ", within limit");
	assert.equal(
		calmLi.querySelector(".sr-only").textContent,
		baseRiskLi.querySelector(".sr-only").textContent,
	);

	// Risk row's `sr-only` appends the run-out hint to the spoken status.
	assert.equal(
		riskLi.querySelector(".sr-only").textContent,
		`, within limit, ${expectedRunoutText("2h40m")}`,
	);

	// Tracks 1–5 classes and countdown markup are untouched; amount differs only
	// inside its `.sr-only` (spoken run-out), never in visible text or classes.
	assert.equal(
		riskLi.children[3].getAttribute("class"),
		baseRiskLi.children[3].getAttribute("class"),
	);
	const visibleAmount = (el) => {
		const clone = el.cloneNode(true);
		for (const n of clone.querySelectorAll(".sr-only")) n.remove();
		return clone.innerHTML;
	};
	assert.equal(
		visibleAmount(riskLi.children[3]),
		visibleAmount(baseRiskLi.children[3]),
	);
	assert.equal(
		riskLi.children[4].getAttribute("class"),
		baseRiskLi.children[4].getAttribute("class"),
	);
	assert.equal(riskLi.children[4].innerHTML, baseRiskLi.children[4].innerHTML);

	// Heading binding cluster keeps `ms-auto flex items-baseline gap-x-2` with the
	// trailing fixed `w-[6.5rem]` spacer while track 6 exists (and no me-30 / @container).
	const bindingCluster = doc.querySelector(
		"section .ms-auto.flex.items-baseline",
	);
	assert.ok(bindingCluster);
	assert.equal(bindingCluster.children.length, 3);
	const headingSpacer = bindingCluster.lastElementChild;
	assert.ok(headingSpacer.classList.contains("w-[6.5rem]"));
	assert.equal(headingSpacer.getAttribute("aria-hidden"), "true");
	assert.ok(!bindingCluster.className.includes("me-30"));
	assert.equal(doc.querySelector("[class*='@container/usage']"), null);
	assertSingleGridTemplate(doc, 6);

	// `surface` is the sole backend verdict (not will_exhaust_before_reset).
	const flagOnly = renderTableDoc([
		runoutReport([
			runoutLimit("anthropic:5h", {
				quota_runout: runoutEst({ will_exhaust_before_reset: false }),
			}),
		]),
	]);
	assert.equal(
		flagOnly.querySelector(RUNOUT_HINT_SELECTOR)?.textContent,
		expectedRunoutText("2h40m"),
	);
	assert.equal(
		flagOnly.querySelector(RUNOUT_HINT_SELECTOR).getAttribute("class"),
		hint.getAttribute("class"),
	);
});

test("multiple providers share ONE 6-track template iff ANY row has a runout hint (SPEC rule 9), dropping to ONE 5-track template when none do", () => {
	const reportsWithRisk = [
		runoutReport([
			runoutLimit("anthropic:5h", { quota_runout: runoutEst() }),
			runoutLimit("anthropic:7d", {
				label: "7 day",
				quota_runout: runoutEst({ surface: false }),
				detail: "Weekly pool shared across models",
			}),
		]),
		// Provider with zero run-out hints of its own must STILL use the shared
		// 6-track template and heading spacer so columns align across the table.
		runoutReport(
			[
				runoutLimit("openai:5h", {
					quota_runout: runoutEst({
						surface: false,
						will_exhaust_before_reset: true,
					}),
				}),
			],
			{ provider: "openai", identity: null },
		),
		runoutReport(
			[
				runoutLimit("deepseek:a", {
					quota_runout: runoutEst({ runout_at_ms: NOW + 45 * 60_000 }),
				}),
				runoutLimit("deepseek:b", {
					quota_runout: runoutEst({ runout_at_ms: NOW + 65 * 60_000 }),
				}),
			],
			{ provider: "deepseek", identity: null },
		),
	];
	const doc = renderTableDoc(reportsWithRisk);

	const lis = [...doc.querySelectorAll("ul > li")];
	assert.equal(lis.length, 5);
	assert.equal(doc.querySelectorAll("section").length, 3);
	const meterLis = lis.filter(
		(li) => !li.querySelector(":scope > [role='group']"),
	);
	const classSet = new Set(meterLis.map((li) => li.getAttribute("class")));
	assert.equal(classSet.size, 1, "every meter row shares one grid class");
	assert.equal(
		classSet.has(ROW_GRID_WITH_RUNOUT_CLASS),
		true,
		"every row across all cards uses fixed 6-track ROW_GRID_WITH_RUNOUT",
	);
	const hints = [...doc.querySelectorAll(RUNOUT_HINT_SELECTOR)];
	assert.deepEqual(
		hints.map((h) => stripBidiMarks(h.textContent)),
		["out in ~2h40m", "out in ~45m", "out in ~1h5m"],
	);
	assert.deepEqual(
		hints.map((h) => h.textContent),
		[
			expectedRunoutText("2h40m"),
			expectedRunoutText("45m"),
			expectedRunoutText("1h5m"),
		],
	);
	for (const li of meterLis) {
		// Amount (4th span) and countdown (5th span) and 6 meter grid cells (plus
		// optional col-span-4 detail line) are fixed on every row, risk or not.
		assert.equal(li.children[3].classList.contains("truncate"), true);
		assert.match(li.children[3].textContent, /62%/);
		assert.equal(li.children[4].textContent, "resets in 4h");
	}
	assertSingleGridTemplate(doc, 6);

	// Same providers with NO surfacing hints anywhere: ONE 5-track template and
	// zero run-out slots on every row and every heading (detail spans tracks 2-5).
	const quietReports = reportsWithRisk.map((r) => ({
		...r,
		limits: r.limits.map(({ quota_runout: _ignored, ...l }) => l),
	}));
	const quietDoc = renderTableDoc(quietReports);
	const quietMeterLis = [...quietDoc.querySelectorAll("ul > li")].filter(
		(li) => !li.querySelector(":scope > [role='group']"),
	);
	assert.equal(quietMeterLis.length, 5);
	for (const li of quietMeterLis)
		assert.equal(li.getAttribute("class"), ROW_GRID_CLASS);
	assert.equal(quietDoc.querySelectorAll(".w-\\[6\\.5rem\\]").length, 0);
	assertSingleGridTemplate(quietDoc, 5);
});

test("attached run-rate lanes follow the table's shared 5- or 6-track grid without creating implicit columns", () => {
	const spendLimitWithDetail = (id, label, over = {}) =>
		runoutLimit(id, {
			label,
			detail: "Spend on this key",
			amount: { used: 12, limit: 100, used_fraction: 0.12, unit: "usd" },
			...over,
		});
	const keyRate = {
		daily_usd: 3.14,
		monthly_usd: 92.75,
		scope: "key",
		basis: "test",
		sample_days: 20,
		as_of_ms: NOW,
	};
	const withRate = (limits) =>
		spendReport({
			provider: "openrouter",
			identity: null,
			limits,
			spend_run_rate: keyRate,
		});

	const fiveDoc = renderTableDoc([
		withRate([
			spendLimitWithDetail("openrouter:spend", "API key spend"),
			spendLimitWithDetail("openrouter:other", "Other window"),
		]),
	]);
	assertSingleGridTemplate(fiveDoc, 5);
	const fiveLane = fiveDoc.querySelector("li > [role='group']")?.parentElement;
	assert.ok(fiveLane, "attached run-rate lane <li> renders");
	assert.equal(
		fiveLane.getAttribute("class"),
		`${ROW_GRID_TEMPLATE} pt-0 pb-0.5`,
	);
	assert.ok(fiveLane.classList.contains("pt-0"));
	assert.ok(fiveLane.classList.contains("pb-0.5"));
	const fiveLaneSpan = fiveLane.querySelector(":scope > [role='group']");
	assert.ok(fiveLaneSpan.classList.contains("col-span-4"));
	assert.ok(fiveLaneSpan.classList.contains("col-start-2"));

	const sixDoc = renderTableDoc([
		withRate([
			spendLimitWithDetail("openrouter:spend", "API key spend"),
			spendLimitWithDetail("openrouter:other", "Other window", {
				quota_runout: runoutEst(),
			}),
		]),
	]);
	assertSingleGridTemplate(sixDoc, 6);
	const sixLane = sixDoc.querySelector("li > [role='group']")?.parentElement;
	assert.ok(sixLane, "attached run-rate lane <li> renders with runout");
	assert.equal(
		sixLane.getAttribute("class"),
		`${ROW_GRID_WITH_RUNOUT_TEMPLATE} pt-0 pb-0.5`,
	);
	const sixLaneSpan = sixLane.querySelector(":scope > [role='group']");
	assert.ok(sixLaneSpan.classList.contains("col-span-4"));
	assert.ok(sixLaneSpan.classList.contains("col-start-2"));
});

test("showRunout toggles between 6 and 5 tracks in place without remounting rows, and stays 6-track while any sibling hint remains", async () => {
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	const renderWith = (hints) =>
		root.render(
			React.createElement(UsageReports, {
				reports: [
					runoutReport([
						runoutLimit("anthropic:5h", {
							quota_runout: hints.a ? runoutEst() : null,
						}),
						runoutLimit("anthropic:7d", {
							label: "7 day",
							window: "weekly",
							quota_runout: hints.b
								? runoutEst({ runout_at_ms: NOW + 86_400_000 })
								: null,
						}),
					]),
				],
				source: "live",
				now: NOW,
			}),
		);
	try {
		await act(async () => {
			await renderWith({ a: false, b: false });
		});
		const ul = host.querySelector("ul");
		const [liA, liB] = host.querySelectorAll("ul > li");
		const labelA = liA.children[1];
		assert.equal(liA.getAttribute("class"), ROW_GRID_CLASS);

		// First hint appears on row B: every <li> switches to 6 tracks in place.
		await act(async () => {
			await renderWith({ a: false, b: true });
		});
		assert.equal(host.querySelector("ul"), ul);
		assert.equal(host.querySelectorAll("ul > li")[0], liA);
		assert.equal(host.querySelectorAll("ul > li")[1], liB);
		assert.equal(liA.getAttribute("class"), ROW_GRID_WITH_RUNOUT_CLASS);
		assert.equal(liB.getAttribute("class"), ROW_GRID_WITH_RUNOUT_CLASS);
		assert.equal(liA.querySelectorAll(".w-\\[6\\.5rem\\]").length, 1);

		// Second hint appears on row A while B also has one: still 6 tracks.
		await act(async () => {
			await renderWith({ a: true, b: true });
		});
		assert.equal(liA.getAttribute("class"), ROW_GRID_WITH_RUNOUT_CLASS);
		assert.equal(host.querySelectorAll(RUNOUT_HINT_SELECTOR).length, 2);

		// Row B's hint clears while A still has one: template does NOT move.
		await act(async () => {
			await renderWith({ a: true, b: false });
		});
		assert.equal(liA.getAttribute("class"), ROW_GRID_WITH_RUNOUT_CLASS);
		assert.equal(liB.getAttribute("class"), ROW_GRID_WITH_RUNOUT_CLASS);
		assert.equal(liB.children.length, 6);
		assert.ok(liB.children[5].classList.contains("w-[6.5rem]"));
		assert.equal(liB.querySelectorAll("[data-runout-hint]").length, 0);

		// Last hint clears: both <li> drop back to 5 tracks on the same nodes.
		await act(async () => {
			await renderWith({ a: false, b: false });
		});
		assert.equal(host.querySelectorAll("ul > li")[0], liA);
		assert.equal(host.querySelectorAll("ul > li")[1], liB);
		assert.equal(liA.getAttribute("class"), ROW_GRID_CLASS);
		assert.equal(liB.getAttribute("class"), ROW_GRID_CLASS);
		assert.equal(liA.children[1], labelA);
		assert.equal(liA.children.length, 5);
		assert.equal(liB.children.length, 5);
		assert.equal(host.querySelectorAll(".w-\\[6\\.5rem\\]").length, 0);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

test("run-out countdown ticks on the shared now prop without remounting rows and reacts to runout_at_ms changes", async () => {
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	const mkReports = (runoutOffsetMs) => [
		runoutReport([
			runoutLimit("anthropic:5h", {
				quota_runout: runoutEst({ runout_at_ms: NOW + runoutOffsetMs }),
			}),
		]),
	];
	try {
		await act(async () => {
			root.render(
				React.createElement(UsageReports, {
					reports: mkReports(9_600_000),
					source: "live",
					now: NOW,
				}),
			);
		});
		const liBefore = host.querySelector("ul > li");
		assert.equal(
			host.querySelector(RUNOUT_HINT_SELECTOR)?.textContent,
			expectedRunoutText("2h40m"),
		);
		assert.equal(liBefore.children[4].textContent, "resets in 4h");

		const laterNow = NOW + 15 * 60_000;
		await act(async () => {
			root.render(
				React.createElement(UsageReports, {
					reports: mkReports(9_600_000),
					source: "live",
					now: laterNow,
				}),
			);
		});
		assert.equal(
			host.querySelector("ul > li"),
			liBefore,
			"row DOM node is updated in place, never remounted by countdown",
		);
		assert.equal(
			host.querySelector(RUNOUT_HINT_SELECTOR)?.textContent,
			expectedRunoutText("2h25m"),
		);
		assert.equal(liBefore.children[4].textContent, "resets in 3h45m");

		// New backend estimate at the SAME clock value still repaints.
		await act(async () => {
			root.render(
				React.createElement(UsageReports, {
					reports: mkReports(12_000_000),
					source: "live",
					now: laterNow,
				}),
			);
		});
		assert.equal(
			host.querySelector(RUNOUT_HINT_SELECTOR)?.textContent,
			expectedRunoutText("3h5m"),
		);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

test("UsageView's existing 30s clock tick advances run-out with reset and adds zero timers", async (t) => {
	let fakeNow = NOW;
	const realSetInterval = globalThis.setInterval;
	const intervals = [];
	t.mock.method(Date, "now", () => fakeNow);
	t.mock.method(globalThis, "setInterval", (fn, ms, ...rest) => {
		intervals.push({ fn, ms });
		return realSetInterval(fn, ms, ...rest);
	});

	const client = newClient();
	respond = async (request) => ({
		status: 200,
		body: {
			result: {
				...spendPayload([
					runoutReport([
						runoutLimit("anthropic:5h", { quota_runout: runoutEst() }),
					]),
				]),
				source: request.live ? "live" : "cached",
				fetched_at: fakeNow,
			},
		},
	});
	const beforeRisk = intervals.length;
	const view = await mountUsage(client, "anthropic");
	try {
		await view.settle(80);
		const riskAdded = intervals.slice(beforeRisk);
		const clockIntervals = riskAdded.filter((entry) => entry.ms === 30_000);
		assert.ok(
			clockIntervals.length >= 1,
			"container clock interval registered",
		);

		// A non-risk mount registers the exact same interval set: run-out adds
		// zero timers of any cadence and rides the existing 30s clock.
		const nonRiskClient = newClient();
		respond = async (request) => ({
			status: 200,
			body: {
				result: {
					...spendPayload([runoutReport([runoutLimit("anthropic:5h")])]),
					source: request.live ? "live" : "cached",
					fetched_at: fakeNow,
				},
			},
		});
		const beforeNonRisk = intervals.length;
		const nonRiskView = await mountUsage(nonRiskClient, "anthropic");
		try {
			await nonRiskView.settle(60);
			const nonRiskAdded = intervals.slice(beforeNonRisk);
			assert.deepEqual(
				riskAdded.map((entry) => entry.ms).sort((a, b) => a - b),
				nonRiskAdded.map((entry) => entry.ms).sort((a, b) => a - b),
				"risk mount registers no extra intervals beyond non-risk mount",
			);
		} finally {
			await nonRiskView.unmount();
			nonRiskClient.clear();
		}

		assert.equal(
			view.host().querySelector(RUNOUT_HINT_SELECTOR)?.textContent,
			expectedRunoutText("2h40m"),
		);
		fakeNow = NOW + 20 * 60_000;
		await act(async () => {
			for (const entry of clockIntervals) entry.fn();
		});
		await view.settle(30);
		assert.equal(
			view.host().querySelector(RUNOUT_HINT_SELECTOR)?.textContent,
			expectedRunoutText("2h20m"),
			"run-out countdown ticks down on the container's 30s clock",
		);
		assert.match(view.text(), /resets in 3h40m/);
	} finally {
		await view.unmount();
		client.clear();
	}
});
