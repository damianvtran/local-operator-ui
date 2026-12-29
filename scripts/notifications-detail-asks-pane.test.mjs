import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build, stop } from "esbuild";
import { askFixture, startAsksAppFixture } from "./asks-app-fixture.mjs";

/*
 * THE NOTIFICATIONS DETAIL PANE, MOUNTED - its READ state, layout and secret field.
 *
 * WHY THIS FILE EXISTS. The pane's rows are a READ that core stops answering once an
 * ask is settled (`notifications/items.py::detail` keeps only OUTSTANDING ask rows, so
 * the refetch is a 404 and the query keeps the stale `open` rows), and the card's
 * answer path has to reconcile against that. Only a mount of the shipped
 * `NotificationsPage` over a bridge that behaves like core can see it, so this renders
 * the page in jsdom at `/notifications/<ask item id>` with a real `QueryClient`.
 *
 * WHAT IS HERE: what the pane READS and how it is bounded - jsdom has no layout, so the
 * overflow case asserts STRUCTURE (`min-w-0` on the pane column and its scroller, no
 * `overflow-x-hidden` mask) rather than pixels; the overlay over a timed_out ask; the
 * settled word in all seven translated locales; and the secret field's state
 * discipline (R1-1: no typed secret in DOM, React state or record; R2-1: a Retry
 * repeats the original request while an edit sends the new one, and closing the surface
 * clears the form). The card's WRITE path is `notifications-detail-asks-card.test.mjs`.
 *
 * WHAT IS STUBBED: the transport (`window.api.desktop.request`), which 404s a settled
 * ask exactly as core does. The narrow handoff case injects the shipped desktop
 * transport instead, so its list, detail and read hit the native proof's fixture.
 */

const pageBundle = await build({
	stdin: {
		contents: [
			'export { requestDesktop } from "./src/main/desktop-transport";',
			'export { desktopEndpoint } from "./src/shared/desktop-contract";',
			'export { BrowserPage } from "./src/renderer/src/features/browser/components/browser-page";',
			'export { NotificationsPage } from "./src/renderer/src/features/notifications/components/notifications-page";',
			'export { FleetAskDrawer } from "./src/renderer/src/features/chat/components/asks/fleet-ask-drawer";',
			'export { fleetAskDraftKey, useFleetAskDraftCache } from "./src/renderer/src/features/chat/fleet-ask-drafts";',
			'export { useFleetAsks } from "./src/renderer/src/features/chat/fleet-asks";',
			'export { RightCanvas } from "./src/renderer/src/features/chat/components/canvas/right-canvas";',
			'export { useCanvasStore } from "./src/renderer/src/shared/store/canvas-store";',
			'export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";',
			'export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";',
			'export { setDiscoveredBackendUrl } from "./src/renderer/src/shared/config/api-config";',
			'export { chordPlatform } from "./src/renderer/src/shared/navigation-gesture";',
			'export { askQueueView, askRevisionEvidence, askAttentionCount, askChipClause, ASK_STATUS_COPY, askStatusWord } from "./src/renderer/src/features/chat/ask-queue";',
			'export { useAskClock } from "./src/renderer/src/features/chat/use-ask-clock";',
			'export { setLocale } from "./src/i18n";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	/* React is CJS-only; a real `require` keeps the CJS half of the graph on ONE copy. */
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	/* External so the provider and the bundled hooks share one React and one client context. */
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"react-router-dom",
		"@tanstack/react-query",
	],
	/*
	 * Minified and written as UTF-8 for the SHARD's memory, not this file's
	 * convenience, and split from the card's answer path so one process no longer
	 * carries both halves of the graph: measured 2026-10-30 on head a4922b13, the
	 * single file reached 5.9 GB before the guard killed it while fifteen of its cases
	 * had shared ~620 MB of process tree. The full measured table, the reason
	 * `charset: "utf8"` earns its place across eight locales, and the rejected
	 * `packages: "external"` build are in the sibling's build comment.
	 *
	 * This half names the page, the fleet drawer, the ask-queue copy and `setLocale`,
	 * because it is the half that renders the overlay and the settled word in every
	 * locale. Nothing here is named that only the sibling reads.
	 */

	minify: true,
	charset: "utf8",
	tsconfig: "tsconfig.web.json",
});
/* On disk for the length of the import only: a data: URL cannot resolve bare specifiers. */
const pageBundlePath = new URL(
	`./_notifications-detail-asks-pane-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(pageBundlePath, pageBundle.outputFiles[0].text);
/*
 * Release the esbuild service BEFORE the module graph is imported, which is the
 * same reason the bundle is minified above: the child esbuild spawns stays
 * resident until `stop()`, so its footprint overlaps the import of a 5.5 MB
 * graph plus jsdom instead of following it. Measured three rounds on this
 * exact sequence (build -> write -> stop -> import React Query, jsdom, bundle),
 * process-group peak: 589 -> 476, 635 -> 510, 636 -> 322 MB. The output is
 * complete once `build()` resolves, and this file never builds again.
 */
await stop();
/*
 * React Query is loaded BEFORE the DOM globals, as it was when the bundle was: it
 * decides `isServer` from `window` at module load, and loaded after it would arm
 * five-minute gc timers and the asks poll, holding this file's event loop open.
 */
await import("@tanstack/react-query");
const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = dom;
const NoopObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
	takeRecords() {
		return [];
	}
};
const shims = {
	window,
	document: window.document,
	navigator: window.navigator,
	localStorage: window.localStorage,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback) => setTimeout(callback, 0),
	cancelAnimationFrame: (id) => clearTimeout(id),
	IS_REACT_ACT_ENVIRONMENT: true,
	CSS: { escape: (value) => value },
	ResizeObserver: NoopObserver,
	IntersectionObserver: NoopObserver,
	matchMedia: (query) => ({
		matches: false,
		media: query,
		onchange: null,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
		dispatchEvent: () => false,
	}),
};
for (const key of [
	"Element",
	"Node",
	"HTMLElement",
	"HTMLButtonElement",
	"HTMLDivElement",
	"HTMLInputElement",
	"SVGElement",
	"MouseEvent",
	"KeyboardEvent",
	"FocusEvent",
	"PointerEvent",
	"Event",
	"CustomEvent",
	"MutationObserver",
	"DOMParser",
])
	if (key in window) shims[key] = window[key];
const originals = new Map();
for (const [key, value] of Object.entries(shims)) {
	originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
window.matchMedia ??= shims.matchMedia;
window.CSS ??= { escape: (value) => value };
after(() => {
	for (const [key, descriptor] of originals)
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	window.close();
});

/*
 * AFTER the DOM globals, not before: react-dom decides at module load whether the
 * `input` event exists (`canUseDOM`), and loaded first it never wires `onChange` for
 * an <input> - typing into the masked secret field would change nothing.
 */
const PAGE = await import(pageBundlePath.href);
await unlink(pageBundlePath);
const { createRoot } = await import("react-dom/client");
const { act, createElement: h, StrictMode } = await import("react");
const { HashRouter, MemoryRouter, Route, Routes } = await import(
	"react-router-dom"
);
const { QueryClient, QueryClientProvider } = await import(
	"@tanstack/react-query"
);

const NOW = Date.now();
const SESSION = "aaaaaaaaaaa2";
const MINUTE = 60_000;

/** Two near-identical asks in ONE conversation: the confusion the operator hit. */
const askRow = (askId, question) => ({
	ask_id: askId,
	session_id: SESSION,
	created_at: NOW - 20 * MINUTE,
	expires_at: NOW + 23 * 60 * MINUTE,
	timeout_s: 86_400,
	urgent: false,
	status: "open",
	delivered: false,
	questions: [
		{
			id: "q1",
			question,
			multi: false,
			options: [
				{ label: "Rotate after the leaks close" },
				{ label: "No rotation" },
			],
		},
	],
});
const QUESTION_A = "Should the edge secret be rotated once the fixes are live?";
const QUESTION_B =
	"Should the edge secret be rotated before the fixes are live?";
const itemFor = (ask) => ({
	id: `ask:${SESSION}:${ask.ask_id}`,
	source: "ask",
	priority: "high",
	title: ask.questions[0].question,
	excerpt: "",
	created_at: ask.created_at,
	updated_at: ask.created_at,
	seq: 1,
	revision: 1,
	read: false,
	read_via: null,
	dismissed: false,
	repeat_count: 1,
	session: { id: SESSION, title: "POC Radient proxy" },
	ask: { status: "open", question_count: 1, deadline_at: ask.expires_at },
});
const LONG_TOKEN = "x".repeat(200);
const NOTE = {
	id: "n_longbodyeo",
	source: "notify",
	priority: "normal",
	title: "Cloud node: Slack works remotely now",
	excerpt: "",
	created_at: NOW - MINUTE,
	updated_at: NOW - MINUTE,
	seq: 2,
	revision: 1,
	read: false,
	read_via: null,
	dismissed: false,
	repeat_count: 1,
	session: { id: SESSION, title: "POC Radient proxy" },
};
/**
 * Mount the page on one item, over a bridge that answers like core does.
 *
 * `answer` decides the `sessions.answer` reply per call (a function of the call count),
 * so a failure-then-success sequence is one mount.
 */
async function mount({
	openId,
	notes = [NOTE],
	wide = false,
	surface = "pane",
	answer = () => ({ status: 200 }),
	/** Edit the seeded asks (a secret question, a timed-out ask, a withdrawn one). */
	seed = () => {},
	/**
	 * Freeze `asks.list` at its FIRST answer, the window the overlay paints in - the
	 * aggregate poll has not landed yet. This is where a secret leaked (R1-1).
	 */
	holdAggregate = false,
	/** A valid snapshot can include acceptance but still predate a later revision. */
	holdAnsweredAggregate = false,
	browser,
	transport,
} = {}) {
	const previousMatchMedia = window.matchMedia;
	if (wide)
		window.matchMedia = (query) => ({
			...shims.matchMedia(query),
			matches: query.includes("min-width: 1100px"),
		});
	const asks = [askRow("a-1111", QUESTION_A), askRow("a-2222", QUESTION_B)];
	seed(asks);
	let firstAggregate = null;
	let firstAnsweredAggregate = null;
	const reads = { aggregate: 0 };
	const posts = [];
	window.api = {
		browser,
		desktop: {
			request: async (request) => {
				if (transport) return transport(request);
				switch (request.op) {
					case "capabilities":
						return {
							status: 200,
							body: {
								result: {
									desktop_contract: 1,
									desktop_available: true,
									desktop_auth: "bearer",
									features: { notifications: 1, ask_dismiss: 1 },
								},
							},
						};
					case "notifications.list":
					case "notifications.count": {
						const waiting = asks
							.filter((ask) => ask.status === "open")
							.map(itemFor);
						const items =
							request.source === "notify" || request.op === "notifications.list"
								? notes
								: [];
						return {
							status: 200,
							body: {
								result: {
									items,
									observed: items.map((row) => ({
										id: row.id,
										revision: row.revision,
									})),
									waiting,
									unread_count: 1,
									waiting_count: waiting.length,
									waiting_unread_count: waiting.length,
									high_water: 2,
								},
							},
						};
					}
					case "notifications.get": {
						if (request.id === NOTE.id)
							return {
								status: 200,
								body: {
									result: {
										item: {
											...NOTE,
											body_md: `A token: ${LONG_TOKEN}\n\n\`\`\`\nssh -L 8000:localhost:8000 -i ~/.ssh/key.pem ec2-user@16.52.14.1 ${LONG_TOKEN}\n\`\`\``,
										},
										history: [],
										session: NOTE.session,
										anchor: null,
										projects: [],
										asks: [],
									},
								},
							};
						const ask = asks.find((row) =>
							request.id.endsWith(`:${row.ask_id}`),
						);
						/* Core's rule: a SETTLED ask's item is no longer found. */
						if (!ask || ask.status !== "open")
							return { status: 404, body: { detail: "no such notification" } };
						return {
							status: 200,
							body: {
								result: {
									item: itemFor(ask),
									history: [],
									session: itemFor(ask).session,
									anchor: null,
									projects: [],
									asks: structuredClone(asks),
								},
							},
						};
					}
					case "notifications.read":
						return {
							status: 200,
							body: { result: { changed: [], skipped: [] } },
						};
					case "asks.list":
						reads.aggregate += 1;
						if (holdAggregate) firstAggregate ??= structuredClone(asks);
						if (
							holdAnsweredAggregate &&
							asks.some((ask) => ask.status === "answered")
						)
							firstAnsweredAggregate ??= structuredClone(asks);
						return {
							status: 200,
							body: {
								result: {
									asks: holdAggregate
										? structuredClone(firstAggregate)
										: structuredClone(firstAnsweredAggregate ?? asks),
								},
							},
						};
					case "sessions.answer": {
						posts.push(request);
						const reply = await answer(posts.length);
						if (reply.status !== 200)
							return {
								status: reply.status,
								body: {
									detail:
										typeof reply.detail === "object"
											? reply.detail
											: (reply.detail ?? "offline"),
								},
							};
						const ask = asks.find((row) => row.ask_id === request.askId);
						if (request.decline) ask.status = "declined";
						else if (request.dismiss) {
							ask.status = "dismissed";
							ask.dismissed_reason = request.dismiss.reason ?? request.dismiss;
						} else {
							ask.status = "answered";
							/* Core's rule: a secret cell is stored as its KEY NAME, never the value. */
							ask.answers = Object.fromEntries(
								Object.entries(request.answers).map(([id, cell]) => [
									id,
									ask.questions.find((q) => q.id === id)?.secret
										? [`[${id.toUpperCase()}]`]
										: cell,
								]),
							);
						}
						return {
							status: 200,
							body: { result: { status: "accepted", ask_id: request.askId } },
						};
					}
					default:
						return {
							status: 404,
							body: { detail: `test bridge: ${request.op}` },
						};
				}
			},
		},
	};
	const container = window.document.createElement("div");
	window.document.body.append(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRoot(container);
	await act(async () => {
		root.render(
			h(
				MemoryRouter,
				{
					initialEntries: [
						openId
							? `/notifications/${encodeURIComponent(openId)}`
							: "/notifications",
					],
				},
				h(
					QueryClientProvider,
					{ client },
					surface === "fleet"
						? h(PAGE.FleetAskDrawer, { onClose: () => {} })
						: h(
								Routes,
								null,
								h(Route, {
									path: "/notifications/:notificationId?",
									element: h(PAGE.NotificationsPage, { nowMs: NOW }),
								}),
								h(Route, { path: "/browser", element: h(PAGE.BrowserPage) }),
							),
				),
			),
		);
	});
	const pane = () =>
		surface === "fleet"
			? container
			: container.querySelector("[data-notification-detail]");
	const card = (askId) =>
		pane()?.querySelector(`[data-lo-ask-row="${askId}"]`) ?? null;
	const filterText = () =>
		[...(pane()?.querySelectorAll("[data-lo-ask-filter] button") ?? [])].map(
			(node) => node.textContent,
		);
	const settle = async (done = () => true, budgetMs = 4_000) => {
		const started = Date.now();
		do {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 15));
			});
			if (done()) return true;
		} while (Date.now() - started < budgetMs);
		return false;
	};
	const press = async (node) => {
		await act(async () => {
			node.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		});
	};
	const buttonIn = (scope, label) =>
		[...(scope?.querySelectorAll("button") ?? [])].find(
			(node) => node.textContent.trim() === label,
		) ?? null;
	/* The settled half's one-line rows: `<status word> - <question>` triggers. */
	const settledRows = () =>
		[...(pane()?.querySelectorAll("[data-lo-ask-settled] button") ?? [])].map(
			(node) => node.textContent,
		);
	const unmount = async () => {
		await act(async () => root.unmount());
		/* The aggregate polls; a client left holding it keeps the file's event loop open. */
		client.clear();
		container.remove();
		window.matchMedia = previousMatchMedia;
	};
	return {
		container,
		client,
		reads,
		pane,
		card,
		filterText,
		settledRows,
		settle,
		press,
		buttonIn,
		posts,
		asks,
		unmount,
	};
}
test("reel preserves visible row offset across refresh, then follows the next user scroll", async () => {
	const notes = Array.from({ length: 30 }, (_, i) => ({
		...NOTE,
		id: `n_fixture${i}`,
		seq: 30 - i,
	}));
	const page = await mount({ openId: "not-selected", notes });
	try {
		await page.settle(() =>
			Boolean(page.container.querySelector("[data-notifications-list]")),
		);
		const port = page.container.querySelector("[data-notifications-list]");
		assert.ok(port);
		let shift = 0;
		port.getBoundingClientRect = () => ({ top: 0, bottom: 300, height: 300 });
		const measureRows = () => {
			[...port.querySelectorAll("[data-notification-row]")].forEach(
				(row, i) => {
					row.getBoundingClientRect = () => ({
						top: i * 56 + shift - port.scrollTop,
						bottom: (i + 1) * 56 + shift - port.scrollTop,
						height: 56,
					});
				},
			);
		};
		measureRows();
		const scroll = async (top) => {
			await act(async () => {
				port.scrollTop = top;
				port.dispatchEvent(new window.Event("scroll", { bubbles: true }));
			});
		};
		const refresh = async (delta) => {
			shift += delta;
			await act(async () =>
				page.client.setQueriesData(
					{ queryKey: ["desktop", "notifications", "list"] },
					(data) => {
						if (!data?.pages) return data;
						return {
							...data,
							pages: data.pages.map((p) => ({
								...p,
								items: p.items.map((row) => ({
									...row,
									revision: row.revision + 1,
								})),
							})),
						};
					},
				),
			);
			await page.settle(() => port.scrollTop !== (delta === 80 ? 500 : 700));
		};
		await scroll(500);
		await refresh(80);
		assert.equal(
			port.scrollTop,
			580,
			"refresh keeps the visible row at its previous offset",
		);
		await scroll(700);
		await refresh(24);
		assert.equal(
			port.scrollTop,
			724,
			"the next user scroll replaces the old viewport anchor",
		);
	} finally {
		await page.unmount();
	}
});

test("D1: scrolling back into the top band (<=24px) clears the reel anchor so incoming rows stay at the top", async () => {
	const notes = Array.from({ length: 30 }, (_, i) => ({
		...NOTE,
		id: `n_fixture${i}`,
		seq: 30 - i,
	}));
	const page = await mount({ openId: "not-selected", notes });
	try {
		await page.settle(() =>
			Boolean(page.container.querySelector("[data-notifications-list]")),
		);
		const port = page.container.querySelector("[data-notifications-list]");
		assert.ok(port);
		let shift = 0;
		port.getBoundingClientRect = () => ({ top: 0, bottom: 300, height: 300 });
		const measureRows = () => {
			[...port.querySelectorAll("[data-notification-row]")].forEach(
				(row, i) => {
					row.getBoundingClientRect = () => ({
						top: i * 56 + shift - port.scrollTop,
						bottom: (i + 1) * 56 + shift - port.scrollTop,
						height: 56,
					});
				},
			);
		};
		measureRows();
		const scroll = async (top) => {
			await act(async () => {
				port.scrollTop = top;
				port.dispatchEvent(new window.Event("scroll", { bubbles: true }));
			});
		};
		const refresh = async (delta) => {
			shift += delta;
			await act(async () =>
				page.client.setQueriesData(
					{ queryKey: ["desktop", "notifications", "list"] },
					(data) => {
						if (!data?.pages) return data;
						return {
							...data,
							pages: data.pages.map((p) => ({
								...p,
								items: p.items.map((row) => ({
									...row,
									revision: row.revision + 1,
								})),
							})),
						};
					},
				),
			);
		};
		await scroll(500);
		await refresh(80);
		await page.settle(() => port.scrollTop === 580);
		assert.equal(port.scrollTop, 580);

		// Scroll back into the top band (<=24px) where `isAtTop` flips true and
		// buffered arrivals flush: incoming rows must not yank scrollTop back down.
		await scroll(12);
		await refresh(56);
		assert.equal(
			port.scrollTop,
			12,
			"top-band scroll clears the stale mid-list anchor",
		);
	} finally {
		await page.unmount();
	}
});

for (const surface of ["pane", "fleet"]) {
	test(`R14 ${surface}: attention and real clock arming follow status transitions, not answer replacements`, async () => {
		const sessionId = "146600000014";
		const answered = {
			ask_id: "a-14aa",
			session_id: surface === "fleet" ? sessionId : undefined,
			created_at: NOW,
			expires_at: NOW + 3600000,
			status: "answered",
			delivered: false,
			questions: [
				{
					id: "CHOICE",
					question: "Count control",
					options: [{ label: "A" }, { label: "B" }],
				},
			],
			answers: { CHOICE: ["A"] },
		};
		const unrelated = {
			...answered,
			ask_id: "a-14bb",
			status: "open",
			answers: undefined,
		};
		const evidence = PAGE.askRevisionEvidence(
			answered,
			{ CHOICE: ["B"] },
			sessionId,
		);
		const outcome = {
			settled: {
				status: "answered",
				at: NOW,
				answers: { CHOICE: ["B"] },
				revision: {
					identity: evidence.identity,
					superseded: [evidence.before],
					accepted: evidence.after,
				},
			},
		};
		const context = surface === "pane" ? sessionId : undefined;
		const node = document.createElement("div");
		document.body.appendChild(node);
		const root = createRoot(node);
		const setInterval = window.setInterval;
		const clearInterval = window.clearInterval;
		const armed = new Set();
		let timerId = -1400;
		// Observe the real hook's browser timer boundary; do not wait 30 seconds or mock the hook.
		window.setInterval = (callback, ms, ...args) => {
			if (ms !== 30000) return setInterval.call(window, callback, ms, ...args);
			const id = timerId--;
			armed.add(id);
			return id;
		};
		window.clearInterval = (id) => {
			if (!armed.delete(id)) clearInterval.call(window, id);
		};
		function Probe({ frontier, outcomes }) {
			const view = PAGE.askQueueView(frontier, outcomes, context);
			PAGE.useAskClock(view.open > 0);
			return h(
				"output",
				null,
				JSON.stringify({
					open: view.open,
					waiting: view.waiting,
					attention: PAGE.askAttentionCount(view),
					clause: PAGE.askChipClause(view, NOW),
				}),
			);
		}
		const show = async (asks, asks_open, outcomes) => {
			await act(async () =>
				root.render(
					h(Probe, {
						frontier: { asks, asks_open, asks_truncated: true },
						outcomes,
					}),
				),
			);
			return JSON.parse(node.textContent);
		};
		try {
			assert.equal((await show([answered, unrelated], 1)).open, 1);
			assert.equal(armed.size, 1);
			const overlay = await show([answered, unrelated], 1, {
				[answered.ask_id]: outcome,
			});
			assert.deepEqual(overlay, {
				open: 1,
				waiting: 1,
				attention: 1,
				clause: "1 outstanding",
			});
			assert.equal(
				armed.size,
				1,
				"answers-only overlay must not disarm the unrelated decision's clock",
			);
			const rawOpen = { ...answered, status: "open", answers: undefined };
			assert.equal(
				(await show([rawOpen, unrelated], 2, { [rawOpen.ask_id]: outcome }))
					.open,
				1,
			);
			assert.equal(
				armed.size,
				1,
				"true first settlement decrements only one row",
			);
			const both = {
				[rawOpen.ask_id]: outcome,
				[unrelated.ask_id]: { settled: { status: "declined", at: NOW } },
			};
			assert.equal((await show([rawOpen, unrelated], 2, both)).open, 0);
			assert.equal(
				armed.size,
				0,
				"clock retires when the final actual outstanding row settles",
			);
			const authoritative = await show([answered, unrelated], 7, {
				[answered.ask_id]: outcome,
			});
			assert.equal(
				authoritative.attention,
				7,
				"truncated rows cannot replace the authoritative outstanding tally",
			);
			assert.equal(armed.size, 1);
		} finally {
			await act(async () => root.unmount());
			node.remove();
			window.setInterval = setInterval;
			window.clearInterval = clearInterval;
		}
	});
}

for (const surface of ["pane", "fleet"]) {
	for (const holdAggregate of [true, false]) {
		test(
			`R13 ${surface}: delayed genuine first acceptance after revision, held-open=${holdAggregate}`,
			{ timeout: 30_000 },
			async () => {
				const page = await openOnA({
					surface,
					wide: true,
					holdAggregate,
					answer: (call) =>
						call === 3
							? {
									status: 503,
									detail: {
										code: "transport.failed",
										message: "Interrupted revision",
									},
								}
							: { status: 200 },
					seed: (asks) =>
						asks[0].questions.push({
							id: "SECRET",
							question: "Synthetic ancestry marker",
							secret: true,
							persist: false,
							options: [],
						}),
				});
				const publish = async (rows) => {
					await act(async () =>
						page.client.setQueryData(
							["desktop", "asks"],
							structuredClone(rows),
						),
					);
					await page.settle(); // Flush the query observer before inspecting the committed DOM.
				};
				try {
					const open = structuredClone(page.asks);
					await chooseFirstOption(page);
					await typeSecret(page.card("a-1111"));
					await page.press(page.buttonIn(page.card("a-1111"), "Send answer"));
					assert.ok(
						await page.settle(() =>
							Boolean(page.buttonIn(page.card("a-1111"), "Change answer")),
						),
					);
					const firstAccepted = structuredClone(page.asks);
					await page.press(page.buttonIn(page.card("a-1111"), "Change answer"));
					await page.press(
						page.card("a-1111").querySelectorAll("[data-ask-option]")[1],
					);
					await typeSecret(page.card("a-1111"));
					await page.press(page.buttonIn(page.card("a-1111"), "Update answer"));
					assert.ok(
						await page.settle(
							() =>
								page.posts.length === 2 &&
								Boolean(page.buttonIn(page.card("a-1111"), "Change answer")),
						),
					);
					const acceptedB = structuredClone(page.asks);
					await publish(firstAccepted);
					assert.equal(
						page.card("a-1111").textContent.includes("No rotation"),
						true,
						"genuine delayed ANSWERED/A must not rewind accepted B",
					);
					await publish(acceptedB);
					await publish(firstAccepted);
					assert.equal(
						page.card("a-1111").textContent.includes("No rotation"),
						true,
						"confirmation B must not erase A ancestry",
					);
					await publish(holdAggregate ? open : acceptedB);
					await page.press(page.buttonIn(page.card("a-1111"), "Change answer"));
					assert.equal(
						page
							.card("a-1111")
							.querySelector('[data-ask-option][aria-checked="true"]')
							?.textContent.includes("No rotation"),
						true,
						"fleet edits the effective B, not raw OPEN",
					);
					await page.press(
						page.card("a-1111").querySelector("[data-ask-option-other]"),
					);
					await act(async () => {
						const field = page
							.card("a-1111")
							.querySelector("textarea[data-ask-other]");
						Object.getOwnPropertyDescriptor(
							window.HTMLTextAreaElement.prototype,
							"value",
						).set.call(field, "Accepted ancestry C");
						field.dispatchEvent(new window.Event("input", { bubbles: true }));
					});
					await typeSecret(page.card("a-1111"));
					await page.press(page.buttonIn(page.card("a-1111"), "Update answer"));
					assert.ok(
						await page.settle(() =>
							Boolean(page.buttonIn(page.card("a-1111"), "Retry")),
						),
					);
					assert.deepEqual(
						page.asks[0].answers.q1,
						["No rotation"],
						"failed C never reaches accepted ancestry",
					);
					await page.press(page.buttonIn(page.card("a-1111"), "Cancel"));
					await publish(firstAccepted);
					assert.equal(
						page.card("a-1111").textContent.includes("No rotation"),
						true,
						"a failed attempt must not advance current B",
					);
					const attemptedC = structuredClone(acceptedB);
					attemptedC[0].answers.q1 = ["Accepted ancestry C"];
					await publish(attemptedC);
					assert.equal(
						page.card("a-1111").textContent.includes("Accepted ancestry C"),
						true,
						"unaccepted C is not an ancestor to overwrite",
					);
					await page.press(page.buttonIn(page.card("a-1111"), "Retry"));
					assert.ok(
						await page.settle(
							() =>
								page.posts.length === 4 &&
								Boolean(page.buttonIn(page.card("a-1111"), "Change answer")),
						),
					);
					for (const old of [firstAccepted, acceptedB]) {
						await publish(old);
						assert.equal(
							page.card("a-1111").textContent.includes("Accepted ancestry C"),
							true,
							"both acknowledged predecessors remain superseded",
						);
					}
					assert.deepEqual(page.filterText(), [
						"All 2",
						"Pending 1",
						"Settled 1",
					]);
					assert.equal(stateBlob(page.container).includes(SECRET_VALUE), false);
					await page.press(page.buttonIn(page.card("a-1111"), "Change answer"));
					assert.equal(
						page.card("a-1111").querySelector("textarea[data-ask-other]")
							?.value,
						"Accepted ancestry C",
					);
					assert.equal(
						page.card("a-1111").querySelector("input[data-ask-secret]")?.value,
						"",
					);
					await page.press(page.buttonIn(page.card("a-1111"), "Cancel"));
					const unfamiliar = structuredClone(page.asks);
					unfamiliar[0].answers.q1 = ["Unfamiliar authoritative U"];
					await publish(unfamiliar);
					assert.equal(
						page
							.card("a-1111")
							.textContent.includes("Unfamiliar authoritative U"),
						true,
					);
					await page.press(page.buttonIn(page.card("a-1111"), "Change answer"));
					await act(async () => {
						const field = page
							.card("a-1111")
							.querySelector("textarea[data-ask-other]");
						Object.getOwnPropertyDescriptor(
							window.HTMLTextAreaElement.prototype,
							"value",
						).set.call(field, "New acknowledgement chain D");
						field.dispatchEvent(new window.Event("input", { bubbles: true }));
					});
					await typeSecret(page.card("a-1111"));
					await page.press(page.buttonIn(page.card("a-1111"), "Update answer"));
					assert.ok(
						await page.settle(
							() =>
								page.posts.length === 5 &&
								Boolean(page.buttonIn(page.card("a-1111"), "Change answer")),
						),
					);
					for (const obsolete of [firstAccepted, acceptedB]) {
						await publish(obsolete);
						assert.equal(
							page
								.card("a-1111")
								.textContent.includes(obsolete[0].answers.q1[0]),
							true,
							"editing unfamiliar U discards old A/B ancestry",
						);
						assert.equal(
							page
								.card("a-1111")
								.textContent.includes("New acknowledgement chain D"),
							false,
						);
					}
					await publish(unfamiliar);
					assert.equal(
						page
							.card("a-1111")
							.textContent.includes("New acknowledgement chain D"),
						true,
						"the newly edited exact U snapshot is superseded",
					);
					assert.equal(stateBlob(page.container).includes(SECRET_VALUE), false);
				} finally {
					await page.unmount();
				}
			},
		);
	}
}

for (const surface of ["pane", "fleet"]) {
	for (const read of ["fresh", "open", "answered"]) {
		test(
			`R12 ${surface}: accepted revision and reopened seed survive ${read} aggregate`,
			{ timeout: 30_000 },
			async () => {
				const page = await openOnA({
					surface,
					wide: true,
					holdAggregate: read === "open",
					holdAnsweredAggregate: read === "answered",
					answer: (call) =>
						call === 3
							? {
									status: 503,
									detail: {
										code: "transport.failed",
										message: "Synthetic interrupted revision",
									},
								}
							: { status: 200 },
					seed: (asks) =>
						asks[0].questions.push({
							id: "SECRET",
							question: "Synthetic revision marker",
							secret: true,
							persist: false,
							options: [],
						}),
				});
				try {
					await chooseFirstOption(page);
					await typeSecret(page.card("a-1111"));
					await page.press(page.buttonIn(page.card("a-1111"), "Send answer"));
					assert.ok(
						await page.settle(() =>
							Boolean(page.buttonIn(page.card("a-1111"), "Change answer")),
						),
					);
					if (read !== "open")
						assert.ok(
							await page.settle(() =>
								page.client
									.getQueryData(["desktop", "asks"])
									?.some(
										(ask) =>
											ask.ask_id === "a-1111" && ask.status === "answered",
									),
							),
						);
					await page.press(page.buttonIn(page.card("a-1111"), "Change answer"));
					await page.press(
						page.card("a-1111").querySelectorAll("[data-ask-option]")[1],
					);
					await typeSecret(page.card("a-1111"));
					await page.press(page.buttonIn(page.card("a-1111"), "Update answer"));
					assert.ok(
						await page.settle(
							() =>
								page.posts.length === 2 &&
								Boolean(page.buttonIn(page.card("a-1111"), "Change answer")),
						),
					);
					assert.equal(
						page.card("a-1111").textContent.includes("No rotation"),
						true,
						"a successful revision must replace the superseded public answer",
					);
					assert.deepEqual(page.filterText(), [
						"All 2",
						"Pending 1",
						"Settled 1",
					]);
					assert.equal(stateBlob(page.container).includes(SECRET_VALUE), false);
					await page.press(page.buttonIn(page.card("a-1111"), "Change answer"));
					const selected = page
						.card("a-1111")
						.querySelector('[data-ask-option][aria-checked="true"]');
					assert.equal(
						selected?.textContent.includes("No rotation"),
						true,
						"reopened form seeds from the reconciled receipt",
					);
					await page.press(
						page.card("a-1111").querySelector("[data-ask-option-other]"),
					);
					await act(async () => {
						const field = page
							.card("a-1111")
							.querySelector("textarea[data-ask-other]");
						Object.getOwnPropertyDescriptor(
							window.HTMLTextAreaElement.prototype,
							"value",
						).set.call(field, "Third accepted choice");
						field.dispatchEvent(new window.Event("input", { bubbles: true }));
					});
					await typeSecret(page.card("a-1111"));
					await page.press(page.buttonIn(page.card("a-1111"), "Update answer"));
					assert.ok(
						await page.settle(() =>
							Boolean(page.buttonIn(page.card("a-1111"), "Retry")),
						),
					);
					assert.equal(page.card("a-1111").dataset.loAskStatus, "answered");
					assert.deepEqual(page.filterText(), [
						"All 2",
						"Pending 1",
						"Settled 1",
					]);
					await page.press(page.buttonIn(page.card("a-1111"), "Retry"));
					assert.ok(
						await page.settle(
							() =>
								page.posts.length === 4 &&
								Boolean(page.buttonIn(page.card("a-1111"), "Change answer")),
						),
					);
					assert.equal(
						page.card("a-1111").textContent.includes("Third accepted choice"),
						true,
						"repeated revisions supersede the known older chain",
					);
					assert.equal(stateBlob(page.container).includes(SECRET_VALUE), false);
					await act(async () =>
						page.client.setQueryData(
							["desktop", "asks"],
							page.asks.map((ask) =>
								ask.ask_id === "a-1111"
									? {
											...ask,
											answers: {
												...ask.answers,
												q1: ["Unfamiliar authoritative answer"],
											},
										}
									: { ...ask },
							),
						),
					);
					assert.ok(
						await page.settle(() =>
							page
								.card("a-1111")
								.textContent.includes("Unfamiliar authoritative answer"),
						),
					);
					assert.equal(
						page.card("a-1111").textContent.includes("Third accepted choice"),
						false,
						"unrecognized authoritative answers are never blindly overwritten",
					);
					assert.equal(page.card("a-2222").dataset.loAskStatus, "open");
				} finally {
					await page.unmount();
				}
			},
		);
	}
}

for (const surface of ["pane", "fleet"]) {
	for (const holdAggregate of [true, false]) {
		test(
			`R11 ${surface}: revision keeps accepted receipt through sending failure retry (${holdAggregate ? "lagged" : "fresh"} read)`,
			{ timeout: 30_000 },
			async () => {
				let finishRevision;
				const page = await openOnA({
					surface,
					wide: true,
					holdAggregate,
					seed: (asks) =>
						asks[0].questions.push({
							id: "SECRET",
							question: "Synthetic mixed marker",
							secret: true,
							persist: false,
							options: [],
						}),
					answer: (call) =>
						call === 2
							? new Promise((resolve) => {
									finishRevision = resolve;
								})
							: { status: 200 },
				});
				try {
					await chooseFirstOption(page);
					await typeSecret(page.card("a-1111"));
					await page.press(page.buttonIn(page.card("a-1111"), "Send answer"));
					assert.ok(
						await page.settle(() =>
							Boolean(page.buttonIn(page.card("a-1111"), "Change answer")),
						),
					);
					const assertAccepted = (revisionFormLive = false) => {
						assert.deepEqual(page.filterText(), [
							"All 2",
							"Pending 1",
							"Settled 1",
						]);
						assert.equal(page.card("a-1111").dataset.loAskStatus, "answered");
						assert.equal(
							Boolean(page.buttonIn(page.card("a-1111"), "Send answer")),
							false,
						);
						assert.equal(
							page.card("a-1111").textContent.includes(SECRET_VALUE),
							false,
						);
						/* A live failed form keeps its retyped value for Retry/edit;
						 * neither successful acceptance may retain it in state. */
						if (!revisionFormLive)
							assert.equal(
								stateBlob(page.container).includes(SECRET_VALUE),
								false,
								"successful acceptance/revision retires the typed secret",
							);
					};
					assertAccepted();
					await page.press(page.buttonIn(page.card("a-1111"), "Change answer"));
					await page.press(
						page.card("a-1111").querySelectorAll("[data-ask-option]")[1],
					);
					await typeSecret(page.card("a-1111"));
					await page.press(page.buttonIn(page.card("a-1111"), "Update answer"));
					assert.ok(await page.settle(() => page.posts.length === 2));
					assertAccepted(true);
					await act(async () =>
						finishRevision({
							status: 503,
							detail: {
								code: "transport.failed",
								message: "Synthetic interrupted transport",
							},
						}),
					);
					assert.ok(
						await page.settle(() =>
							Boolean(page.buttonIn(page.card("a-1111"), "Retry")),
						),
					);
					assertAccepted(true);
					await page.press(page.buttonIn(page.card("a-1111"), "Retry"));
					assert.ok(
						await page.settle(
							() =>
								page.posts.length === 3 &&
								Boolean(page.buttonIn(page.card("a-1111"), "Change answer")),
						),
					);
					assertAccepted();
					assert.equal(
						page.card("a-1111").textContent.includes("No rotation"),
						true,
					);
					assert.equal(page.posts[2].revise, true);
					assert.equal(page.card("a-2222").dataset.loAskStatus, "open");
				} finally {
					finishRevision?.({ status: 200 });
					await page.unmount();
				}
			},
		);
	}
}

test(
	"R11: owner-closed revision keeps masked receipt and retires the secret form",
	{ timeout: 30_000 },
	async () => {
		const page = await openOnA({
			holdAggregate: true,
			wide: true,
			seed: (asks) =>
				asks[0].questions.push({
					id: "SECRET",
					question: "Synthetic mixed marker",
					secret: true,
					persist: false,
					options: [],
				}),
			answer: (call) =>
				call === 2
					? { status: 409, detail: "already answered by desktop." }
					: { status: 200 },
		});
		try {
			await chooseFirstOption(page);
			await typeSecret(page.card("a-1111"));
			await page.press(page.buttonIn(page.card("a-1111"), "Send answer"));
			assert.ok(
				await page.settle(() =>
					Boolean(page.buttonIn(page.card("a-1111"), "Change answer")),
				),
			);
			await page.press(page.buttonIn(page.card("a-1111"), "Change answer"));
			await typeSecret(page.card("a-1111"));
			await page.press(page.buttonIn(page.card("a-1111"), "Update answer"));
			assert.ok(
				await page.settle(
					() =>
						page.posts.length === 2 &&
						!page.buttonIn(page.card("a-1111"), "Change answer"),
				),
			);
			assert.deepEqual(page.filterText(), ["All 2", "Pending 1", "Settled 1"]);
			assert.equal(page.card("a-1111").dataset.loAskStatus, "answered");
			assert.equal(Boolean(page.buttonIn(page.card("a-1111"), "Retry")), false);
			assert.equal(stateBlob(page.container).includes(SECRET_VALUE), false);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"D9 U5: accepted ask keeps its action slot in All without changing truthful counts",
	{ timeout: 30_000 },
	async () => {
		const page = await openOnA({ wide: true, holdAggregate: true });
		try {
			const firstId = () =>
				page.pane().querySelector("[data-lo-ask-row]")?.dataset.loAskRow;
			assert.equal(firstId(), "a-1111");
			await chooseFirstOption(page);
			const send = page.buttonIn(page.card("a-1111"), "Send answer");
			send.focus();
			await page.press(send);
			assert.ok(
				await page.settle(() =>
					Boolean(page.buttonIn(page.card("a-1111"), "Change answer")),
				),
			);
			assert.equal(
				document.activeElement?.closest("[data-lo-ask-row]")?.dataset.loAskRow,
				"a-1111",
				"lost submit focus stays on its own acknowledgement",
			);
			assert.equal(
				firstId(),
				"a-1111",
				"the action slot acknowledges this ask instead of substituting the unrelated pending ask",
			);
			assert.deepEqual(page.filterText(), ["All 2", "Pending 1", "Settled 1"]);
			assert.equal(page.card("a-2222").dataset.loAskStatus, "open");
		} finally {
			await page.unmount();
		}
	},
);

const RX_7 = /\s+/;
const RX_NO_ANSWER = /No answer given/;
const BOUNDED = { timeout: 30_000 };
const ITEM_A = `ask:${SESSION}:a-1111`;
/** Open the pane on ask A and wait for both cards. */
async function openOnA(options) {
	const page = await mount({ openId: ITEM_A, ...options });
	assert.ok(
		await page.settle(() => page.card("a-1111") && page.card("a-2222")),
		"the detail pane drew both asks of the conversation",
	);
	return page;
}
/** Choose the first option on ask A's card. */
async function chooseFirstOption(page) {
	const option = page.card("a-1111").querySelector("[data-ask-option]");
	await page.press(option);
}
test(
	"accepted drawer answer settles only its bound reel row before authoritative refresh",
	BOUNDED,
	async () => {
		const page = await openOnA({ wide: true, holdAggregate: true });
		try {
			await chooseFirstOption(page);
			await page.press(page.buttonIn(page.card("a-1111"), "Send answer"));
			assert.ok(
				await page.settle(() =>
					page.container
						.querySelector(`[data-notification-row="${ITEM_A}"]`)
						?.textContent.includes("Answered"),
				),
			);
			const answered = page.container.querySelector(
				`[data-notification-row="${ITEM_A}"]`,
			);
			assert.ok(answered.textContent.includes("Answered"));
			assert.ok(page.card("a-2222").textContent.includes("Queued"));
			assert.ok(
				page.container.querySelector(`[data-notification-row="${NOTE.id}"]`),
			);
			assert.equal(page.posts.length, 1);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"the detail column is width-bounded: min-w-0 and no overflow-x mask",
	BOUNDED,
	async () => {
		const page = await mount({ openId: NOTE.id });
		try {
			assert.ok(
				await page.settle(() =>
					page.pane()?.textContent.includes(LONG_TOKEN.slice(0, 50)),
				),
				"the long body rendered",
			);
			const scroller = page.pane();
			const column = scroller.parentElement;
			const classes = (node) => node.className.split(RX_7);
			assert.ok(
				classes(column).includes("min-w-0"),
				`pane column has min-w-0 (${column.className})`,
			);
			assert.ok(
				classes(column).includes("rounded-md"),
				"pane column wears the panel radius",
			);
			assert.ok(
				classes(scroller).includes("min-w-0"),
				`pane scroller has min-w-0 (${scroller.className})`,
			);
			assert.ok(
				!classes(scroller).includes("overflow-x-hidden"),
				"no overflow-x mask on the scroller",
			);
			assert.ok(
				classes(scroller).includes("[overflow-wrap:anywhere]"),
				"long unbroken text wraps anywhere",
			);
			assert.ok(
				scroller.querySelector(".lo-markdown pre"),
				"the fenced command is a pre block",
			);
		} finally {
			await page.unmount();
		}
	},
);
/*
 * ROUND 1 REMEDIATION. R1-1: a typed SECRET answer must never be painted, held in
 * state or recorded - in the pane OR the fleet drawer - between accept and the next
 * aggregate read. The aggregate is frozen at its first answer so the overlay is the
 * only thing that could paint the answer.
 */
const SECRET_VALUE = "synthetic-edge-key-for-test";
const secretSeed = (asks) => {
	asks[0].questions = [
		{ id: "edge_key", question: "Paste the edge key", secret: true },
	];
};

/** Every string a React fiber holds in state for the subtree, as one blob. */
const stateBlob = (root) => {
	const seen = new Set();
	const parts = [];
	const walk = (value, depth) => {
		if (depth > 7 || value === null || value === undefined) return;
		if (typeof value === "string") {
			parts.push(value);
			return;
		}
		if (typeof value !== "object" || seen.has(value)) return;
		if (value instanceof window.Node) return;
		seen.add(value);
		for (const key of Object.keys(value)) {
			if (
				key === "_owner" ||
				key === "return" ||
				key === "child" ||
				key === "sibling"
			)
				continue;
			try {
				walk(value[key], depth + 1);
			} catch {
				/* a getter that throws is not state */
			}
		}
	};
	/*
	 * The node's fiber may be the STALE half of React's double buffer (it keeps the
	 * fiber it was created with); the live state is on whichever half the root's
	 * `current` tree reaches.
	 */
	const isCurrent = (fiber) => {
		let top = fiber;
		while (top.return) top = top.return;
		return top.stateNode?.current === top;
	};
	const visit = (node) => {
		const fiberKey = Object.keys(node).find((key) =>
			key.startsWith("__reactFiber$"),
		);
		let start = fiberKey ? node[fiberKey] : null;
		if (start && !isCurrent(start) && start.alternate) start = start.alternate;
		for (let fiber = start; fiber; fiber = fiber.return) {
			for (
				let hook = fiber.memoizedState;
				hook && typeof hook === "object";
				hook = hook.next
			) {
				walk(hook.memoizedState, 0);
				if (!("next" in hook)) break;
			}
		}
	};
	for (const node of root.querySelectorAll("*")) visit(node);
	return parts.join("\n");
};

/** Type into a secret field the way a reader does: React's value setter, then `input`. */
const typeSecret = async (scope, value = SECRET_VALUE) => {
	const field = scope.querySelector("input[data-ask-secret]");
	assert.ok(field, "the secret question has a field");
	const setter = Object.getOwnPropertyDescriptor(
		field instanceof window.HTMLTextAreaElement
			? window.HTMLTextAreaElement.prototype
			: window.HTMLInputElement.prototype,
		"value",
	).set;
	await act(async () => {
		setter.call(field, value);
		field.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
};

test(
	"R1-1 pane: after accept, no DOM node, state or record holds a typed secret",
	BOUNDED,
	async () => {
		const page = await openOnA({ seed: secretSeed, holdAggregate: true });
		try {
			/* Let the first aggregate read land, so the card is not re-keyed mid-typing. */
			await page.settle(() => page.reads.aggregate > 0);
			await page.settle(() => false, 100);
			await typeSecret(page.card("a-1111"));
			let send = page.buttonIn(page.card("a-1111"), "Send answer");
			await page.settle(
				() => !page.buttonIn(page.card("a-1111"), "Send answer")?.disabled,
				1_500,
			);
			const field = page.card("a-1111").querySelector("input[data-ask-secret]");
			send = page.buttonIn(page.card("a-1111"), "Send answer");
			assert.ok(
				send && !send.disabled,
				`Send answer is live after typing (field=${field?.value?.length}, send=${send?.disabled})`,
			);
			await page.press(send);
			assert.ok(
				await page.settle(
					() =>
						page.card("a-1111")?.getAttribute("data-lo-ask-status") ===
						"answered",
				),
				`the secret ask settled in place (posts=${page.posts.length}, status=${page.card("a-1111")?.getAttribute("data-lo-ask-status")})`,
			);
			assert.equal(
				page.posts[0].answers.edge_key[0],
				SECRET_VALUE,
				"the value WAS sent",
			);
			assert.ok(
				!page.container.innerHTML.includes(SECRET_VALUE),
				"no DOM node holds the value",
			);
			assert.ok(
				!stateBlob(page.container).includes(SECRET_VALUE),
				"no React state holds the value",
			);
			assert.ok(
				page.card("a-1111").textContent.includes("[EDGE_KEY]"),
				"the masked key form is painted",
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"R1-1 drawer: the fleet drawer's overlay never holds a typed secret either",
	BOUNDED,
	async () => {
		const asks = [askRow("a-1111", QUESTION_A)];
		secretSeed(asks);
		const posts = [];
		let frozen = null;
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
									features: {},
								},
							},
						};
					if (request.op === "asks.list") {
						frozen ??= structuredClone(asks);
						return {
							status: 200,
							body: { result: { asks: structuredClone(frozen) } },
						};
					}
					if (request.op === "sessions.answer") {
						posts.push(request);
						return { status: 200, body: { result: { status: "accepted" } } };
					}
					return {
						status: 404,
						body: { detail: `test bridge: ${request.op}` },
					};
				},
			},
		};
		const container = window.document.createElement("div");
		window.document.body.append(container);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					h(
						MemoryRouter,
						null,
						h(
							QueryClientProvider,
							{ client },
							h(PAGE.FleetAskDrawer, { onClose: () => {} }),
						),
					),
				);
			});
			const card = () => container.querySelector('[data-lo-ask-row="a-1111"]');
			for (let at = 0; at < 200 && !card(); at += 1)
				await act(
					async () => new Promise((resolve) => setTimeout(resolve, 15)),
				);
			assert.ok(card(), "the drawer drew the secret ask");
			await typeSecret(card());
			const send = [...card().querySelectorAll("button")].find(
				(node) => node.textContent.trim() === "Send answer",
			);
			await act(async () => {
				send.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
			});
			for (let at = 0; at < 200 && posts.length === 0; at += 1)
				await act(
					async () => new Promise((resolve) => setTimeout(resolve, 15)),
				);
			await act(async () => new Promise((resolve) => setTimeout(resolve, 100)));
			assert.equal(
				posts[0]?.answers.edge_key[0],
				SECRET_VALUE,
				"the value WAS sent",
			);
			assert.ok(
				!container.innerHTML.includes(SECRET_VALUE),
				"no DOM node holds the value",
			);
			assert.ok(
				!stateBlob(container).includes(SECRET_VALUE),
				"no React state holds the value",
			);
		} finally {
			await act(async () => root.unmount());
			client.clear();
			container.remove();
		}
	},
);

test(
	"R1-2 the overlay applies over a timed_out ask, not only an open one",
	BOUNDED,
	() => {
		/*
		 * `timed_out` is outstanding and still takes a dismissal (and core accepts a late
		 * answer), so an accepted act on it must paint at once exactly as on `open`. The
		 * view is what both the pane and the drawer render, so it is asserted directly.
		 */
		const lapsed = { ...askRow("a-1111", QUESTION_A), status: "timed_out" };
		const outcome = {
			sending: false,
			refused: null,
			settled: { status: "dismissed", at: Date.now(), reason: "moot" },
		};
		const view = PAGE.askQueueView(
			{ asks: [lapsed], asks_open: 1 },
			{ "a-1111": outcome },
		);
		const row = view.rows.find((entry) => entry.ask.ask_id === "a-1111");
		assert.equal(
			row.status,
			"dismissed",
			"the accepted dismissal paints over timed_out",
		);
		const untouched = PAGE.askQueueView({ asks: [lapsed], asks_open: 1 }, {});
		assert.equal(
			untouched.rows.find((entry) => entry.ask.ask_id === "a-1111").status,
			"timed_out",
			"without a record the wire's status stands",
		);
	},
);

test(
	"Q-2 a withdrawn ask reads Withdrawn under Settled, never Waiting on an answer",
	BOUNDED,
	async () => {
		const page = await openOnA({
			seed: (asks) => {
				asks.push({
					...askRow("a-3333", "A withdrawn question?"),
					status: "withdrawn",
				});
			},
		});
		try {
			assert.ok(
				await page.settle(() =>
					page
						.settledRows()
						.some((row) => row.includes("A withdrawn question?")),
				),
				`the withdrawn ask is filed under Settled (${JSON.stringify(page.settledRows())})`,
			);
			const row = page
				.settledRows()
				.find((text) => text.includes("A withdrawn question?"));
			assert.ok(row.startsWith("Withdrawn"), `it wears Withdrawn (${row})`);
			assert.ok(!page.pane().textContent.includes("Waiting on an answer"));
			await page.press(
				page
					.pane()
					.querySelector('[data-lo-ask-settled] button[aria-expanded="false"]'),
			);
			const expanded = page.pane().querySelector("[data-lo-ask-settled]");
			assert.equal(
				expanded.textContent.split("A withdrawn question?").length - 1,
				1,
				"the expanded withdrawn context does not repeat its question",
			);
			assert.match(expanded.textContent, RX_NO_ANSWER);
			/* Read after mount: neither the map nor the badge may freeze English at import. */
			for (const [locale, label] of Object.entries({
				fr: "Retirée",
				es: "Retirada",
				"zh-CN": "已撤回",
				ru: "Отозвано",
				vi: "Đã rút lại",
				ur: "واپس لیا گیا",
				hi: "वापस लिया गया",
			})) {
				await act(async () => PAGE.setLocale(locale));
				assert.equal(PAGE.askStatusWord("withdrawn"), label);
				assert.ok(PAGE.ASK_STATUS_COPY.withdrawn.startsWith(label));
				assert.ok(
					await page.settle(() =>
						page
							.settledRows()
							.some(
								(text) =>
									text.startsWith(label) &&
									text.includes("A withdrawn question?"),
							),
					),
					`the mounted Settled row follows ${locale}`,
				);
			}
		} finally {
			await act(async () => PAGE.setLocale("en"));
			await page.unmount();
		}
	},
);

/* R2-1/U1: edits carry only a revision; Retry intentionally keeps its original request. */
for (const surface of ["pane", "fleet"]) {
	for (const mixed of [false, true]) {
		test(
			`R2-1 ${surface}: ${mixed ? "mixed" : "secret-only"} retry keeps original; an edit sends the new secret`,
			BOUNDED,
			async () => {
				const original = "synthetic-original-for-retry";
				const edited = "synthetic-corrected-for-new-send";
				const page = await openOnA({
					surface,
					holdAggregate: true,
					seed: (asks) => {
						const ordinary = asks[0].questions;
						secretSeed(asks);
						if (mixed) asks[0].questions.push(...ordinary);
					},
					answer: (call) =>
						call <= 2
							? {
									status: 503,
									detail: {
										code: "transport.failed",
										message:
											"The backend could not complete this request. Check its connection and try again.",
									},
								}
							: { status: 200 },
				});
				try {
					await page.settle(() => page.reads.aggregate > 0);
					await typeSecret(page.card("a-1111"), original);
					if (mixed) await chooseFirstOption(page);
					await page.press(page.buttonIn(page.card("a-1111"), "Send answer"));
					assert.ok(
						await page.settle(() =>
							page.buttonIn(page.card("a-1111"), "Retry"),
						),
					);
					assert.ok(page.buttonIn(page.card("a-1111"), "Send answer").disabled);
					await page.press(page.buttonIn(page.card("a-1111"), "Retry"));
					assert.ok(
						await page.settle(
							() =>
								page.posts.length === 2 &&
								page.buttonIn(page.card("a-1111"), "Retry"),
						),
					);
					assert.equal(
						page.posts[1].answers.edge_key[0],
						original,
						"unchanged Retry repeats original",
					);
					assert.ok(
						page.buttonIn(page.card("a-1111"), "Send answer").disabled,
						"new failed attempt resets revision baseline",
					);
					await typeSecret(page.card("a-1111"), edited);
					assert.equal(
						page.buttonIn(page.card("a-1111"), "Send answer").disabled,
						false,
						"secret edit re-arms a NEW Send answer",
					);
					assert.equal(
						page.buttonIn(page.card("a-1111"), "Retry"),
						null,
						"a corrected draft cannot resend the superseded request",
					);
					const liveControls = [
						...page
							.card("a-1111")
							.querySelectorAll(
								"button:not([disabled]), input:not([disabled]), textarea:not([disabled])",
							),
					];
					const fieldIndex = liveControls.indexOf(
						page.card("a-1111").querySelector("input[data-ask-secret]"),
					);
					/*
					 * U3: after the field, the first stop that is not one of the card's
					 * own ANSWER controls is the corrected Send answer, never a stale
					 * Retry. In the mixed card the ordinary question's option rows sit
					 * between the field and the actions, so the very next stop is an
					 * option there. Only the secret-only card has Send immediately after.
					 *
					 * Compare a string, never the elements themselves. If `assert.equal`
					 * gets two React-owned jsdom nodes that differ, it builds the failure
					 * by inspecting and diffing their whole object graph (fiber expandos,
					 * the owning document), which runs synchronously. That grew this
					 * process past 3 GB in under a second and was what killed Desktop
					 * Tests shard 2. A string keeps the failure readable at no cost.
					 */
					const ANSWER_CONTROL =
						"[data-ask-option], [data-ask-option-other], [data-ask-secret], [data-ask-other]";
					const nextAction = liveControls
						.slice(fieldIndex + 1)
						.find((node) => !node.matches(ANSWER_CONTROL));
					assert.equal(
						nextAction?.textContent.trim() ?? null,
						"Send answer",
						"the corrected action is the next keyboard stop after the answer fields",
					);
					assert.ok(
						nextAction === page.buttonIn(page.card("a-1111"), "Send answer"),
						"that stop is the card's own Send answer control",
					);
					if (!mixed)
						assert.ok(
							liveControls[fieldIndex + 1] === nextAction,
							"with no other question, Send answer directly follows the field",
						);
					await page.press(page.buttonIn(page.card("a-1111"), "Send answer"));
					assert.ok(
						await page.settle(
							() =>
								page.card("a-1111")?.getAttribute("data-lo-ask-status") ===
								"answered",
						),
					);
					assert.equal(page.posts.length, 3);
					assert.equal(
						page.posts[2].answers.edge_key[0],
						edited,
						"new send carries current secret, not retry snapshot",
					);
					if (mixed)
						assert.deepEqual(
							page.posts[2].answers.q1,
							page.posts[0].answers.q1,
							"ordinary choice survives secret correction",
						);
					assert.equal(page.buttonIn(page.card("a-1111"), "Retry"), null);
					for (const value of [original, edited]) {
						assert.ok(
							!page.container.innerHTML.includes(value),
							"no secret in settled DOM",
						);
						assert.ok(
							!stateBlob(page.container).includes(value),
							"no secret in current hook state after acceptance",
						);
					}
				} finally {
					await page.unmount();
				}
			},
		);
	}
	test(
		`R2-1 ${surface}: failed secret retry stays with its ask; closing clears the form`,
		BOUNDED,
		async () => {
			const seed = (asks) => {
				for (const ask of asks)
					ask.questions = [
						{ id: "edge_key", question: ask.ask_id, secret: true },
					];
			};
			let page = await openOnA({
				surface,
				seed,
				holdAggregate: true,
				answer: (call) =>
					call === 1
						? {
								status: 503,
								detail: {
									code: "transport.failed",
									message:
										"The backend could not complete this request. Check its connection and try again.",
								},
							}
						: { status: 200 },
			});
			try {
				await page.settle(() => page.reads.aggregate > 0);
				await typeSecret(page.card("a-1111"), "synthetic-failed-ask-a");
				await page.press(page.buttonIn(page.card("a-1111"), "Send answer"));
				assert.ok(
					await page.settle(() => page.buttonIn(page.card("a-1111"), "Retry")),
				);
				assert.equal(
					page.buttonIn(page.card("a-2222"), "Retry"),
					null,
					"another ask never inherits the retry closure",
				);
				await typeSecret(page.card("a-2222"), "synthetic-answer-ask-b");
				await page.press(page.buttonIn(page.card("a-2222"), "Send answer"));
				assert.ok(await page.settle(() => page.posts.length === 2));
				assert.equal(page.posts[1].askId, "a-2222");
				assert.equal(
					page.posts[1].answers.edge_key[0],
					"synthetic-answer-ask-b",
				);
			} finally {
				await page.unmount();
			}
			/* Close/cancel the surface, then reopen it: outcomes and secret fields are mount-local. */
			page = await openOnA({ surface, seed, holdAggregate: true });
			try {
				assert.equal(page.buttonIn(page.card("a-1111"), "Retry"), null);
				assert.equal(
					page.card("a-1111").querySelector("input[data-ask-secret]").value,
					"",
				);
				assert.ok(
					!stateBlob(page.container).includes("synthetic-failed-ask-a"),
				);
				assert.equal(
					page.posts.length,
					0,
					"reopening did not replay the old request",
				);
			} finally {
				await page.unmount();
			}
		},
	);
}

const BORDER_UTILITY_RE = /(^|\s)border(-|\s|$)/;
const HOVER_BG_RE = /hover:bg-/;
const OPACITY_UTILITY_RE = /opacity-/;
const TEXT_ACCENT_RE = /text-accent/;

function assertBrowserHandoffCue(
	button,
	host,
	tab,
	presentation,
	density = "card",
) {
	assert.equal(button?.tagName, "BUTTON");
	assert.equal(button.tabIndex, 0);
	assert.equal(button.disabled, false);
	assert.equal(button.getAttribute("aria-label"), null);
	assert.equal(button.title, "");
	assert.equal(button.dataset.density, density);
	assert.ok(button.classList.contains("relative"));
	if (density === "row") {
		assert.ok(
			button.parentElement?.classList.contains("@container/handoff-row"),
			"row density pill sits inside a full-width @container/handoff-row wrapper",
		);
		const bdis = button.querySelectorAll('bdi[dir="ltr"]');
		const indexBdi = bdis[bdis.length - 1];
		assert.ok(indexBdi?.classList.contains("shrink-0"));
		assert.ok(
			indexBdi?.parentElement?.classList.contains("items-baseline"),
			"#N is a direct non-shrinking sibling in row density",
		);
	}
	assert.doesNotMatch(button.className, BORDER_UTILITY_RE);
	assert.doesNotMatch(button.className, HOVER_BG_RE);
	assert.doesNotMatch(button.className, OPACITY_UTILITY_RE);
	assert.doesNotMatch(button.className, TEXT_ACCENT_RE);
	assert.equal(button.hasAttribute("data-glass-well"), false);
	assert.deepEqual(
		Array.from(
			button.querySelectorAll('bdi[dir="ltr"]'),
			(run) => run.textContent,
		),
		[host, `#${tab.tabId}`],
	);
	const canvas = presentation === "canvas";
	const rawTitle = (tab.title ?? "").trim();
	const hasDistinctTitle =
		rawTitle.length > 0 &&
		rawTitle !== host &&
		rawTitle !== tab.url &&
		rawTitle !== "New tab";
	assert.equal(
		button.textContent,
		hasDistinctTitle
			? `Open in browser ${rawTitle} ${host} · #${tab.tabId}`
			: `Open in browser ${host} #${tab.tabId}`,
	);
	for (const privateValue of [tab.browserHandoff.key, tab.url])
		assert.ok(!button.outerHTML.includes(privateValue));
	const icon = canvas ? "panel-right-open" : "app-window";
	assert.equal(
		button.querySelector(`svg.lucide-${icon}`)?.getAttribute("aria-hidden"),
		"true",
	);
}

function assertHandoffTab(button, tab) {
	assert.equal(button?.getAttribute("role"), "tab");
	const label = button.querySelector(
		"[data-right-canvas-tab-label], [data-browser-tab-label]",
	);
	const number = button.querySelector('bdi[dir="ltr"]');
	assert.equal(number?.textContent, `#${tab.tabId}`);
	assert.equal(number.closest('[aria-hidden="true"]'), null);
	assert.equal(label?.textContent, tab.title, "only the title is ellipsized");
	assert.equal(label.dir, "auto");
	const name = button.getAttribute("aria-label") ?? button.textContent;
	assert.ok(name.includes(`#${tab.tabId}`) && name.includes(tab.title));
	assert.ok(!button.outerHTML.includes(tab.browserHandoff.key));
}

test("Fleet Ask browser handoff waits for exact Canvas geometry and drafts follow only the authoritative Ask instance", async (t) => {
	const other = "bbbbbbbbbbb2";
	const host = "fixture.test:8443";
	const target = {
		surface: "ui:7",
		origin: `https://${host}`,
		key: "a".repeat(64),
	};
	const tab = {
		tabId: 7,
		sessionId: SESSION,
		owner: "agent",
		title: "Synthetic tab",
		url: `${target.origin}/sign-in`,
		browserHandoff: { origin: target.origin, key: target.key },
	};
	const otherTab = {
		...tab,
		tabId: 8,
		url: `${target.origin}/previous`,
		browserHandoff: { origin: target.origin, key: "e".repeat(64) },
	};
	const decoyProjection = {
		tabs: [tab, otherTab],
		activeTabId: otherTab.tabId,
		handoffLayoutFence: 0,
		handoffSelection: 1,
		url: otherTab.url,
		canGoBack: true,
		canGoForward: true,
	};
	const ask = {
		...askRow("a-browser", "Finish in the synthetic browser"),
		questions: [{ id: "q1", question: "Finish in the synthetic browser" }],
		browser_handoff: target,
	};
	const {
		useCanonicalSessionsStore: sessions,
		useCanvasStore: canvas,
		useUiPreferencesStore: ui,
	} = PAGE;
	const saved = [sessions.getState(), canvas.getState(), ui.getState()];
	const previousApi = window.api;
	const previousHash = window.location.hash;
	const reads = [];
	const traffic = [];
	const pageTraffic = [];
	const asksKey = ["desktop", "asks"];
	let browserState = decoyProjection;
	const pageAction = (kind, ...args) =>
		pageTraffic.push([kind, browserState.activeTabId, ...args]);
	const currentBrowserState = async () => browserState;
	let readBrowserState = currentBrowserState;
	let onRect = () => {};
	const requests = new Map();
	const twin = {
		...ask,
		ask_id: "a-twin",
		browser_handoff: { surface: "ui:8", ...otherTab.browserHandoff },
	};
	let rows = [ask, twin];
	let draftCache;
	let width = 0;
	const rect = { x: 20, y: 60, width: 500, height: 400 };
	const previousRaf = globalThis.requestAnimationFrame;
	const previousCancelRaf = globalThis.cancelAnimationFrame;
	const previousBounds = window.HTMLElement.prototype.getBoundingClientRect;
	const frames = new Map();
	const pending = [];
	const tabMenus = [];
	const stateObservers = new Set();
	const chordObservers = new Set();
	let nextFrame = 0;
	const shell = document.createElement("div");
	document.body.append(shell);
	const root = createRoot(shell);
	const client = new QueryClient({
		defaultOptions: { queries: { gcTime: 0, retry: false } },
	});
	const noSubscription = () => () => {};
	const closeCanvas = () => ui.getState().setRightCanvasOpen(false);
	const Selector = ({ showCanvas, showTabStrip }) => {
		// ChatPage observes the authoritative list even when Canvas replaces
		// the drawer. Without it, gcTime: 0 evicts the row mid-presentation.
		PAGE.useFleetAsks();
		draftCache = PAGE.useFleetAskDraftCache();
		const fleetOpen = ui(
			(state) => state.isAskDrawerOpen && state.askDrawerScope === "fleet",
		);
		const canvasOpen = ui((state) => state.isRightCanvasOpen);
		return fleetOpen
			? h(PAGE.FleetAskDrawer, {
					onClose: () => ui.getState().setAskDrawerOpen(false, "fleet"),
					draftCache,
				})
			: canvasOpen && showCanvas
				? h(PAGE.RightCanvas, {
						conversationId: SESSION,
						sessionId: SESSION,
						consoleOwner: SESSION,
						paneWidth: 600,
						documents: [],
						goalHistory: [],
						runDetails: null,
						pulses: {},
						onCloseCanvas: closeCanvas,
						showTabStrip,
					})
				: null;
	};
	const render = (showCanvas = true, showTabStrip = false) =>
		act(async () =>
			root.render(
				h(
					StrictMode,
					null,
					h(
						HashRouter,
						null,
						h(
							QueryClientProvider,
							{ client },
							h(Selector, { showCanvas, showTabStrip }),
						),
					),
				),
			),
		);
	const frame = () =>
		act(async () => {
			for (const id of [...frames.keys()]) {
				const callback = frames.get(id);
				frames.delete(id);
				callback?.(0);
			}
		});
	const see = async (predicate) => {
		for (let i = 0; i < 30 && !predicate(); i++) {
			await act(async () => {
				await new Promise((resolve) => setImmediate(resolve));
			});
		}
		assert.ok(predicate());
	};
	const handoff = () => shell.querySelector("[data-lo-ask-browser-handoff]");
	const field = () => shell.querySelector("textarea[data-ask-other]");
	const browserControl = (tag) =>
		shell.querySelector(`[data-tour-tag="browser-${tag}"]`);
	const primary =
		PAGE.chordPlatform() === "mac" ? { metaKey: true } : { ctrlKey: true };
	const pressBrowserKey = (element, key, modifiers = {}) =>
		element.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key,
				bubbles: true,
				cancelable: true,
				...modifiers,
			}),
		);
	const publishBrowserState = (next) => {
		browserState = next;
		for (const observer of stateObservers) observer();
	};
	const state = () => canvas.getState().conversations[SESSION];
	const receipt = () =>
		state()?.tabs.find((row) => row.id === "browser:7")?.browserHandoff;
	const noOrdinaryPresent = (start = 0) =>
		assert.equal(
			traffic
				.slice(start)
				.some(
					([kind, rect]) =>
						kind === "activate" ||
						kind === "close" ||
						kind === "close-tabs" ||
						(kind === "rect" && rect !== null),
				),
			false,
		);
	const setRows = (next) =>
		act(async () => {
			rows = next;
			client.setQueryData(asksKey, rows);
		});
	const reopenDrawer = () =>
		act(async () => ui.getState().setAskDrawerOpen(true, "fleet"));
	const type = (text) =>
		act(async () => {
			const input = field();
			Object.getOwnPropertyDescriptor(
				window.HTMLTextAreaElement.prototype,
				"value",
			).set.call(input, text);
			input.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
	try {
		globalThis.requestAnimationFrame = (callback) => {
			frames.set(++nextFrame, callback);
			return nextFrame;
		};
		globalThis.cancelAnimationFrame = (id) => frames.delete(id);
		window.HTMLElement.prototype.getBoundingClientRect = function () {
			if (this.dataset.tourTag !== "browser-content")
				return previousBounds.call(this);
			return {
				left: rect.x,
				top: rect.y,
				right: rect.x + width,
				bottom: rect.y + rect.height,
				width,
				height: rect.height,
			};
		};
		PAGE.setDiscoveredBackendUrl("http://127.0.0.1:1");
		window.history.replaceState(null, "", `#/chat/${other}`);
		sessions.setState({
			activeSessionId: other,
			activeDraftKey: null,
			placementFacts: {},
			sessions: [
				{ session_id: SESSION, title: "Owner", locality: "local" },
				{ session_id: other, title: "Other", locality: "local" },
			],
		});
		canvas.setState({ conversations: {} });
		ui.getState().setAskDrawerOpen(true, "fleet");
		window.api = {
			desktop: {
				request: async ({ op }) => {
					reads.push([op, window.location.hash]);
					if (op === "asks.list")
						return { status: 200, body: { result: { asks: rows } } };
					if (op === "capabilities")
						return {
							status: 200,
							body: {
								result: {
									desktop_contract: 1,
									desktop_available: true,
									desktop_auth: "bearer",
									features: {},
								},
							},
						};
					return { status: 404, body: { detail: "out of fixture scope" } };
				},
			},
			browser: {
				state: () => readBrowserState(),
				onStateChanged: (callback) => {
					stateObservers.add(callback);
					return () => stateObservers.delete(callback);
				},
				onConsentChanged: noSubscription,
				onConsentAttention: noSubscription,
				onChord: (callback) => {
					chordObservers.add(callback);
					return () => chordObservers.delete(callback);
				},
				setChordFocus: async () => {},
				activateTab: async (id) => traffic.push(["activate", id]),
				closeTab: async (id) => traffic.push(["close", id]),
				closeTabs: async (intent) => traffic.push(["close-tabs", intent]),
				tabActionsMenu: (request) => {
					const { promise, resolve } = Promise.withResolvers();
					tabMenus.push({ request, resolve });
					return promise;
				},
				navigate: async (url, expectedTabId) =>
					pageAction("navigate", url, expectedTabId),
				history: async (direction) => pageAction("history", direction),
				reload: async (hard) => pageAction("reload", hard === true),
				stop: async () => pageAction("stop"),
				home: async () => pageAction("home"),
				focusPage: async () => pageAction("focus-page"),
				setContentRect: async (rect) => {
					traffic.push(["rect", rect]);
					onRect(rect);
				},
				setViewVisible: async (visible) => traffic.push(["visible", visible]),
				beginHandoff: async (request) => {
					requests.set(request.sequence, request);
					traffic.push(["rect", null]); // native detach before pending is returned
					return {
						sequence: request.sequence,
						slot: request.slot,
						nonce: "synthetic",
					};
				},
				confirmHandoff: async (reservation) => {
					if (!requests.has(reservation.sequence)) return false;
					browserState = {
						...browserState,
						handoffAcknowledgement: reservation,
					};
					return true;
				},
				cancelHandoff: async (sequence) => {
					requests.delete(sequence);
					traffic.push(["rect", null]); // record the terminal native observation
					onRect(null);
				},
				presentHandoff: (reservation, rect) => {
					const { sessionId, proof: hint } = requests.get(reservation.sequence);
					traffic.push([
						"present",
						{ sessionId, hint, rect, route: window.location.hash },
					]);
					const { promise, resolve } = Promise.withResolvers();
					pending.push((proof) => resolve(proof === target));
					return promise;
				},
			},
		};
		await render();
		const cueFor = (row) =>
			shell.querySelector(
				`[data-lo-ask-row="${row.ask_id}"] [data-lo-ask-browser-handoff]`,
			);
		await see(() => cueFor(ask) && cueFor(twin) && field());
		for (const row of [ask, twin]) {
			const actions = shell.querySelector(
				`[data-lo-ask-row="${row.ask_id}"] [data-lo-ask-actions]`,
			);
			assert.ok(
				actions?.contains(cueFor(row)),
				`AskPanel (${row.ask_id}) pins browser handoff cue inside [data-lo-ask-actions] when canAnswer is true`,
			);
		}
		assertBrowserHandoffCue(cueFor(ask), host, tab, "canvas");
		assertBrowserHandoffCue(cueFor(twin), host, otherTab, "canvas");
		await setRows([ask]);
		await see(() => cueFor(ask) && !cueFor(twin));
		await act(async () =>
			publishBrowserState({ ...decoyProjection, tabs: [otherTab] }),
		);
		await see(() => field() && !handoff());
		assert.ok(!shell.textContent.includes("fixture.test"));
		await act(async () => publishBrowserState(decoyProjection));
		await see(handoff);
		assert.deepEqual(traffic, [], "rendering the fleet card is not a press");
		await type("Keep the synthetic draft");
		const draftKey = PAGE.fleetAskDraftKey(ask);
		assert.deepEqual(draftCache.getState()[draftKey], {
			q1: ["Keep the synthetic draft"],
		});
		const press = async () => {
			await act(async () => handoff().click());
			await see(
				() =>
					receipt() && shell.querySelector('[data-tour-tag="browser-content"]'),
			);
		};
		await press();
		await frame();
		assert.equal(sessions.getState().activeSessionId, SESSION);
		assert.deepEqual(
			client.getQueryData(asksKey),
			[ask],
			"the authoritative Ask survives the drawer-to-Canvas switch",
		);
		assert.equal(
			pending.length,
			0,
			"a zero-area layout does not consume the receipt",
		);
		noOrdinaryPresent();
		assert.deepEqual(
			receipt()?.proof,
			target,
			"a null rect does not finish the handoff",
		);
		width = rect.width;
		await frame();
		assert.equal(pending.length, 1);
		assert.deepEqual(traffic.at(-1), [
			"present",
			{ sessionId: SESSION, hint: target, rect, route: `#/chat/${SESSION}` },
		]);
		assert.ok(
			traffic
				.slice(0, -1)
				.some(([kind, rect]) => kind === "rect" && rect === null),
		);
		assert.deepEqual(
			receipt()?.proof,
			target,
			"the positive geometry request is still in flight",
		);
		noOrdinaryPresent();
		assert.ok(
			reads.some(
				([op, hash]) => op === "asks.list" && hash === `#/chat/${SESSION}`,
			),
			"the fleet source was refreshed after the owner opened",
		);
		assert.equal(canvas.getState().conversations[other], undefined);
		assert.equal(ui.getState().isAskDrawerOpen, false);
		assert.equal(handoff(), null, "Canvas has the one right slot");

		await t.test(
			"positive geometry does not enable controls while its exact ack is pending",
			async () => {
				assert.equal(browserState.activeTabId, otherTab.tabId);
				const surface = browserControl("canvas-surface");
				const address = browserControl("address");
				assert.ok(surface && address);
				assert.ok(
					chordObservers.size > 0,
					"the mounted shortcut door is listening",
				);
				await act(async () => {
					for (const name of ["address", "back", "forward", "reload", "home"]) {
						const element = browserControl(name);
						assert.equal(element?.disabled, true, `${name} is disabled`);
						element.click();
					}
					surface.focus();
					for (const key of ["l", "r", "[", "]"])
						pressBrowserKey(surface, key, primary);
					pressBrowserKey(surface, "g");
					for (const callback of chordObservers)
						callback({ intent: "hard-reload", origin: "chrome" });
				});
				assert.notEqual(document.activeElement, address);
				await act(async () =>
					publishBrowserState({
						...decoyProjection,
						loading: true,
						tabs: [{ ...tab, loading: true }, otherTab],
					}),
				);
				const stop = browserControl("stop");
				assert.equal(stop?.disabled, true);
				await act(async () => stop.click());
				assert.deepEqual(
					pageTraffic,
					[],
					"no action reached the previously active tab",
				);
				assert.deepEqual(receipt()?.proof, target);
				await act(async () => publishBrowserState(decoyProjection));
			},
		);

		await render(false);
		assert.ok(
			!state().tabs.some((row) => row.id === "browser:7"),
			"actual unmount discards an unacknowledged selection",
		);
		assert.equal(ui.getState().isRightCanvasOpen, false);
		await render();
		await frame();
		assert.equal(
			pending.length,
			1,
			"remount doesn't replay a withdrawn tab by id",
		);
		noOrdinaryPresent();

		await reopenDrawer();
		await see(() => field()?.value === "Keep the synthetic draft");
		await press();
		await frame();
		assert.equal(pending.length, 2, "only a fresh press can retry");
		const secondReceipt = receipt();
		await act(async () => pending[0](target));
		assert.equal(
			receipt(),
			secondReceipt,
			"a late ack after unmount cannot promote the new attempt",
		);
		await act(async () => pending[1]({ ...target, key: "b".repeat(64) }));
		await see(() => !ui.getState().isRightCanvasOpen);
		assert.ok(!state().tabs.some((row) => row.id === "browser:7"));
		noOrdinaryPresent();

		await reopenDrawer();
		await see(() => handoff() && field());
		await press();
		await frame();
		assert.equal(pending.length, 3);
		await act(async () => pending[2](null));
		await see(() => !ui.getState().isRightCanvasOpen);
		assert.ok(!state().tabs.some((row) => row.id === "browser:7"));
		noOrdinaryPresent();

		await reopenDrawer();
		await see(() => handoff() && field());
		await press();
		await frame();
		assert.equal(pending.length, 4);
		await act(async () => {
			// Close after the native attach but before the matching reply is
			// handled. Don't give the renderer a state push to tip it off.
			browserState = { ...decoyProjection, tabs: [otherTab] };
			pending[3](target);
		});
		await see(() => !ui.getState().isRightCanvasOpen);
		assert.ok(!state().tabs.some((row) => row.id === "browser:7"));
		noOrdinaryPresent();

		browserState = decoyProjection;
		await reopenDrawer();
		await see(() => handoff() && field());
		await press();
		await frame();
		assert.equal(pending.length, 5);
		await act(async () => {
			publishBrowserState({
				...browserState,
				activeTabId: tab.tabId,
				url: tab.url,
			});
			pending[4](target);
		});
		await see(() => state().activeTabId === "browser:7" && !receipt());
		await frame();
		assert.ok(
			traffic.some(([kind, rect]) => kind === "rect" && rect?.width === 500),
			"ordinary geometry resumes only after the matching ack",
		);
		assert.equal(
			traffic.some(([kind]) => kind === "activate"),
			false,
		);
		const destination = `${target.origin}/after-attach`;
		await t.test(
			"the matching acknowledgement enables the exact tab's toolbar",
			async () => {
				const address = browserControl("address");
				const surface = browserControl("canvas-surface");
				assert.equal(address?.disabled, false);
				assert.equal(browserControl("reload")?.disabled, false);
				await act(async () => {
					browserControl("reload").click();
					surface.focus();
					pressBrowserKey(surface, "l", primary);
				});
				assert.equal(document.activeElement, address);
				await act(async () => {
					Object.getOwnPropertyDescriptor(
						window.HTMLInputElement.prototype,
						"value",
					).set.call(address, destination);
					address.dispatchEvent(new window.Event("input", { bubbles: true }));
				});
				await act(async () => pressBrowserKey(address, "Enter"));
				assert.deepEqual(pageTraffic, [
					["reload", tab.tabId, false],
					["navigate", tab.tabId, destination, tab.tabId],
				]);
			},
		);

		// A different conversation may reuse the short ID even when it never
		// appears beside the original. A new instance in that session is also
		// distinct, and a disappearance while unmounted revokes a former draft.
		await reopenDrawer();
		await see(() => field()?.value === "Keep the synthetic draft");
		const otherAsk = { ...ask, session_id: other, browser_handoff: undefined };
		await setRows([otherAsk]);
		await see(() => field()?.value === "");
		assert.deepEqual(draftCache.getState(), {});
		await type("Other conversation draft");
		const replacement = { ...otherAsk, created_at: otherAsk.created_at + 1 };
		await setRows([replacement]);
		await see(() => field()?.value === "");
		assert.deepEqual(draftCache.getState(), {});
		await type("Draft before authority withdrew");
		await act(async () => ui.getState().setAskDrawerOpen(false, "fleet"));
		await setRows([{ ...replacement, status: "withdrawn" }]);
		assert.deepEqual(
			draftCache.getState(),
			{},
			"a resolved authoritative loss prunes while the drawer is absent",
		);
		await setRows([replacement]);
		await reopenDrawer();
		await see(() => field()?.value === "");
		const stageWithNeighbor = async (showTabStrip = false) => {
			browserState = decoyProjection;
			await reopenDrawer();
			await act(async () => {
				canvas.setState({ conversations: {} });
				canvas.getState().syncBrowserTabs(SESSION, [otherTab], otherTab.tabId);
			});
			await setRows([ask]);
			await render(true, showTabStrip);
			await see(() => handoff());
			const start = { traffic: traffic.length, requests: pending.length };
			await press();
			return start;
		};
		const assertCancelled = (start) => {
			assert.equal(ui.getState().isRightCanvasOpen, false);
			assert.equal(state().activeTabId, null);
			assert.deepEqual(
				state().tabs.map((row) => row.id),
				["browser:8"],
			);
			noOrdinaryPresent(start.traffic);
		};

		await t.test(
			"closing the pending tab in the real strip retracts before removing it, not showing its neighbor",
			async () => {
				const start = await stageWithNeighbor(true);
				await frame();
				assert.equal(pending.length, start.requests + 1);
				for (const row of [tab, otherTab]) {
					const button = shell.querySelector(
						`[data-right-canvas-tab="browser:${row.tabId}"] [role="tab"]`,
					);
					assertHandoffTab(button, row);
				}
				await act(async () => {
					browserState = { ...browserState, activeTabId: tab.tabId };
					for (const observer of stateObservers) observer();
				});
				const close = shell.querySelector(
					'[data-right-canvas-tab-close="browser:7"]',
				);
				assert.ok(close, "the actual strip renders the guarded close button");
				const beforeRemove = [];
				const atRemove = [];
				onRect = (rect) => {
					if (rect === null)
						beforeRemove.push([
							Boolean(receipt()),
							ui.getState().isRightCanvasOpen,
						]);
				};
				const unsubscribe = canvas.subscribe(() => {
					if (!receipt()) atRemove.push(ui.getState().isRightCanvasOpen);
				});
				try {
					await act(async () => close.click());
					await act(async () => pending[start.requests](target));
					await frame();
					await frame();
					assertCancelled(start);
					assert.deepEqual(
						beforeRemove[0],
						[true, true],
						"withdraw the geometry while the guarded row still owns the slot",
					);
					assert.equal(
						atRemove[0],
						false,
						"close the slot before pruning its row",
					);
				} finally {
					unsubscribe();
					onRect = () => {};
				}
			},
		);

		await t.test(
			"expired, withdrawn, replaced, or nonlocal Ask cannot send a positive layout sample",
			async () => {
				const cases = [
					() => setRows([{ ...ask, expires_at: NOW - 1 }]),
					() => setRows([{ ...ask, status: "withdrawn" }]),
					() => setRows([{ ...ask, created_at: ask.created_at + 1 }]),
					() =>
						act(async () =>
							sessions.setState({
								placementFacts: { [SESSION]: { locality: "remote" } },
							}),
						),
				];
				for (const invalidate of cases) {
					const start = await stageWithNeighbor();
					try {
						await invalidate();
						await frame();
						assert.equal(
							pending.length,
							start.requests,
							"invalid Ask sent guarded geometry",
						);
						assertCancelled(start);
					} finally {
						await act(async () => sessions.setState({ placementFacts: {} }));
					}
				}
			},
		);

		await t.test(
			"a matching ack cannot promote an Ask withdrawn during its fresh browser read",
			async () => {
				const start = await stageWithNeighbor();
				await frame();
				assert.equal(pending.length, start.requests + 1);
				const { promise, resolve } = Promise.withResolvers();
				let reading = false;
				readBrowserState = () => {
					reading = true;
					return promise;
				};
				try {
					await act(async () => pending[start.requests](target));
					await see(() => reading);
					assert.ok(receipt(), "promotion is still waiting for the fresh read");
					await setRows([]);
					await act(async () =>
						resolve({ ...browserState, activeTabId: tab.tabId }),
					);
					await frame();
					await frame();
					assertCancelled(start);
					assert.deepEqual(traffic.at(-1), ["rect", null]);
				} finally {
					readBrowserState = currentBrowserState;
					resolve(browserState);
				}
			},
		);
		await t.test(
			"a native menu opened before the receipt cannot close the guarded native tab",
			async () => {
				const ordinary = {
					...otherTab,
					browserHandoff: undefined,
					owner: "user",
				};
				const left = { ...ordinary, tabId: 6, title: "Left" };
				const right = { ...ordinary, tabId: 9, title: "Right", failed: true };
				const browserTabs = [left, otherTab, { ...tab, failed: true }, right];
				const cases = [
					["close-others", [6, 9], [8]],
					["close-right", [9], [6, 8]],
					["close-failed", [9], [6, 8, 9]],
					["close-conversation", [6, 8, 9], [6, 8, 9]],
				];
				for (const [action, nativeIds, canvasIds] of cases) {
					await act(async () => {
						publishBrowserState({ ...decoyProjection, tabs: browserTabs });
						canvas.setState({ conversations: {} });
						canvas
							.getState()
							.syncBrowserTabs(SESSION, browserTabs, otherTab.tabId);
						canvas.getState().activateCanvasTab(SESSION, "browser:8");
						ui.getState().setRightCanvasOpen(true);
					});
					await render(true, true);
					const anchor = shell.querySelector(
						'[data-right-canvas-tab="browser:8"]',
					);
					await see(
						() => browserControl("reload")?.disabled === false && anchor,
					);
					const menuCount = tabMenus.length;
					await act(async () =>
						anchor.dispatchEvent(
							new window.MouseEvent("contextmenu", {
								bubbles: true,
								cancelable: true,
								button: 2,
							}),
						),
					);
					assert.equal(tabMenus.length, menuCount + 1);
					const menu = tabMenus.at(-1);
					assert.equal(menu.request.tabId, otherTab.tabId);
					assert.ok(
						menu.request.items.some((item) => item.id === action),
						action,
					);
					const staleReload = browserControl("reload");
					const staged = {
						proof: target,
						reservation: {
							sequence: -1,
							slot: "canvas",
							nonce: "stale fixture",
						},
						cancel: () => {},
						controller: new AbortController(),
						isEligible: () => true,
					};
					const start = traffic.length;
					await act(async () => {
						const row = state().tabs.find(
							(candidate) => candidate.id === "browser:7",
						);
						canvas
							.getState()
							.openCanvasTab(SESSION, { ...row, browserHandoff: staged });
						// The store is already guarded, even though the previous render's
						// enabled control and its callback are still mounted in this turn.
						assert.equal(staleReload.disabled, false);
						staleReload.click();
					});
					await see(
						() => receipt() === staged && browserControl("reload")?.disabled,
					);
					await act(async () => menu.resolve(action));
					assert.equal(staged.controller.signal.aborted, true, action);
					assert.equal(ui.getState().isRightCanvasOpen, false, action);
					assert.equal(state().activeTabId, null, action);
					assert.deepEqual(
						state().tabs.map((row) => row.browserTabId),
						canvasIds,
						action,
					);
					assert.deepEqual(
						traffic.slice(start).filter(([kind]) => kind.startsWith("close")),
						nativeIds.length === 1
							? [["close", nativeIds[0]]]
							: [["close-tabs", { mode: "ids", tabIds: nativeIds }]],
						action,
					);
				}
			},
		);
		assert.ok(
			reads.every(([op]) => op !== "sessions.answer"),
			"neither staging, typing nor cancellation sent an answer",
		);
		assert.deepEqual(pageTraffic, [
			["reload", tab.tabId, false],
			["navigate", tab.tabId, destination, tab.tabId],
		]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		shell.remove();
		globalThis.requestAnimationFrame = previousRaf;
		globalThis.cancelAnimationFrame = previousCancelRaf;
		window.HTMLElement.prototype.getBoundingClientRect = previousBounds;
		window.history.replaceState(null, "", `/${previousHash}`);
		window.api = previousApi;
		PAGE.setDiscoveredBackendUrl(null);
		sessions.setState(saved[0]);
		canvas.setState(saved[1]);
		ui.setState(saved[2]);
	}
});

function notificationBrowser(sessionId) {
	const host = "handoff.example.test:8443";
	const proof = {
		surface: "ui:12",
		origin: `https://${host}`,
		key: "c".repeat(64),
	};
	const tab = {
		tabId: 12,
		sessionId,
		owner: "agent",
		title: "Exact synthetic browser page",
		url: `https://fixture-user@${host}/read?fixture=query#fragment`,
		browserHandoff: { key: proof.key, origin: proof.origin },
	};
	const neighbor = {
		...tab,
		tabId: 13,
		url: `${proof.origin}/neighbor`,
		browserHandoff: { origin: proof.origin, key: "f".repeat(64) },
	};
	const ordinary = {
		...tab,
		tabId: 14,
		owner: "user",
		browserHandoff: undefined,
	};
	const calls = [];
	const listeners = new Set();
	let request;
	let chrome = {
		tabs: [neighbor, tab, ordinary],
		activeTabId: neighbor.tabId,
		url: neighbor.url,
		canGoBack: false,
		canGoForward: false,
		handoffLayoutFence: 0,
		handoffSelection: 1,
	};
	const noSubscription = () => () => {};
	const browser = {
		state: async () => chrome,
		onStateChanged: (fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		onConsentAttention: noSubscription,
		onConsentChanged: noSubscription,
		onChord: noSubscription,
		setChordFocus: async () => {},
		setContentRect: async () => {},
		setViewVisible: async () => {},
		activateTab: async (...args) =>
			calls.push(["unexpected-activation", ...args]),
		newTab: async (...args) => calls.push(["unexpected-new-tab", ...args]),
		focusPage: async () => calls.push(["unexpected-focus"]),
		beginHandoff: async (value) => {
			request = value;
			calls.push(["begin", value.slot, value.sessionId, value.proof]);
			return {
				sequence: value.sequence,
				slot: value.slot,
				nonce: "fixture-main",
			};
		},
		presentHandoff: async (token, rect) => {
			calls.push([
				"present",
				token.sequence === request.sequence,
				token.slot,
				rect.width > 0,
			]);
			chrome = { ...chrome, activeTabId: tab.tabId, url: tab.url };
			return true;
		},
		confirmHandoff: async (reservation) => {
			calls.push(["confirm"]);
			chrome = {
				...chrome,
				handoffLayoutFence: 2,
				handoffAcknowledgement: reservation,
			};
			for (const fn of listeners) fn();
			return true;
		},
		cancelHandoff: async () => {},
	};
	const publishTabs = (tabs) =>
		act(async () => {
			chrome = { ...chrome, tabs };
			for (const fn of listeners) fn();
		});
	return { browser, calls, host, tab, proof, neighbor, ordinary, publishTabs };
}

function notificationBrowserContext(url) {
	const previousBounds = window.HTMLElement.prototype.getBoundingClientRect;
	const previousApi = window.api;
	const store = PAGE.useCanonicalSessionsStore;
	const saved = store.getState();
	window.HTMLElement.prototype.getBoundingClientRect = function () {
		return this.dataset.tourTag === "browser-content"
			? { left: 20, top: 40, right: 620, bottom: 450, width: 600, height: 410 }
			: previousBounds.call(this);
	};
	PAGE.setDiscoveredBackendUrl(url);
	return () => {
		window.HTMLElement.prototype.getBoundingClientRect = previousBounds;
		window.api = previousApi;
		PAGE.setDiscoveredBackendUrl(null);
		store.setState(saved);
	};
}

test("dashboard Ask row and detail independently open the same existing tab in the full Browser route", async (t) => {
	const restore = notificationBrowserContext("http://127.0.0.1:1");
	PAGE.useCanonicalSessionsStore.setState({
		sessions: [{ session_id: SESSION, title: "Owner", locality: "local" }],
		placementFacts: {},
	});
	try {
		for (const surface of ["row", "detail"])
			await t.test(surface, async () => {
				const {
					browser,
					calls,
					host,
					tab,
					proof,
					neighbor,
					ordinary,
					publishTabs,
				} = notificationBrowser(SESSION);
				const itemId = `ask:${SESSION}:a-1111`;
				const view = await mount({
					openId: surface === "detail" ? itemId : undefined,
					wide: true,
					browser,
					seed: (rows) => {
						rows[0].browser_handoff = proof;
						rows[1].browser_handoff = {
							surface: "ui:13",
							...neighbor.browserHandoff,
						};
					},
				});
				try {
					const source = (askId = "a-1111") =>
						surface === "detail"
							? view.card(askId)
							: view.container.querySelector(
									`[data-notification-row="ask:${SESSION}:${askId}"]`,
								);
					const action = (askId) =>
						source(askId)?.querySelector("[data-lo-ask-browser-handoff]");
					assert.equal(
						await view.settle(() => action() && action("a-2222")),
						true,
					);
					const density = surface === "row" ? "row" : "card";
					if (surface === "detail") {
						for (const askId of ["a-1111", "a-2222"]) {
							const actions = source(askId)?.querySelector(
								"[data-lo-ask-actions]",
							);
							assert.ok(
								actions?.contains(action(askId)),
								`AskPanel (${askId}) pins browser handoff cue inside [data-lo-ask-actions] when canAnswer is true`,
							);
						}
					}
					assertBrowserHandoffCue(action(), host, tab, "route", density);
					assertBrowserHandoffCue(
						action("a-2222"),
						host,
						neighbor,
						"route",
						density,
					);
					const keyOnFocus = async (key) => {
						const event = new window.KeyboardEvent("keydown", {
							key,
							bubbles: true,
							cancelable: true,
						});
						await act(async () => document.activeElement.dispatchEvent(event));
						return event;
					};
					if (surface === "row") {
						const shortcuts = view.container.querySelectorAll(
							"[data-notification-row] [data-lo-ask-browser-handoff]",
						);
						assert.equal(shortcuts.length, 2);
						// Flush the roving focus effect before sending the key. Dispatching
						// directly on a button would mask the row stealing its focus.
						await act(async () => shortcuts[1].focus());
						assert.ok(document.activeElement === shortcuts[1]);
						assert.equal(shortcuts[1].closest('[role="row"]').tabIndex, 0);
						assert.ok((await keyOnFocus("ArrowUp")).defaultPrevented);
						assert.ok(
							document.activeElement === shortcuts[0].closest('[role="row"]'),
						);
					}
					await act(async () => action().focus());
					assert.ok(document.activeElement === action());
					await publishTabs([
						{
							...tab,
							browserHandoff: { ...tab.browserHandoff, key: "d".repeat(64) },
						},
						neighbor,
					]);
					assert.equal(
						await view.settle(() => source() && !action()),
						true,
						"a changed tab identity removes the shortcut without hiding the Ask",
					);
					assert.ok(!source().textContent.includes("handoff.example.test"));
					assertBrowserHandoffCue(
						action("a-2222"),
						host,
						neighbor,
						"route",
						density,
					);
					await publishTabs([neighbor, tab, ordinary]);
					assert.equal(await view.settle(action), true);
					assert.deepEqual(
						calls,
						[],
						"rendering an outstanding item is not an open",
					);
					await act(async () => action().focus());
					assert.ok(document.activeElement === action());
					assertBrowserHandoffCue(
						document.activeElement,
						host,
						tab,
						"route",
						density,
					);
					if (surface === "row") {
						for (const key of [" ", "Enter"]) {
							const event = await keyOnFocus(key);
							assert.equal(
								event.defaultPrevented,
								false,
								"grid did not intercept activation",
							);
							assert.equal(
								view.pane(),
								null,
								"activation did not also open detail",
							);
							assert.equal(source().getAttribute("aria-selected"), "false");
						}
					}
					assert.ok(document.activeElement === action());
					await view.press(document.activeElement); // jsdom does not synthesize native keyboard clicks.
					assert.equal(
						await view.settle(() => calls.some(([kind]) => kind === "confirm")),
						true,
					);
					assert.ok(
						view.container.querySelector('[data-tour-tag="browser-route"]'),
					);
					assert.equal(view.pane(), null);
					assert.equal((await browser.state()).activeTabId, tab.tabId);
					const stripTab = (row) =>
						view.container.querySelector(
							`[data-tab-id="${row.tabId}"] [role="tab"]`,
						);
					assert.ok(
						await view.settle(
							() => stripTab(tab)?.getAttribute("aria-selected") === "true",
						),
					);
					assertHandoffTab(stripTab(tab), tab);
					assertHandoffTab(stripTab(neighbor), neighbor);
					assert.equal(stripTab(ordinary)?.textContent, ordinary.title);
					assert.deepEqual(calls, [
						["begin", "route", SESSION, proof],
						["present", true, "route", true],
						["confirm"],
					]);
					assert.deepEqual(view.posts, [], "opening did not answer the Ask");
				} finally {
					await view.unmount();
				}
			});
	} finally {
		restore();
	}
});

// The hosted proof uses this same server, not the pane rig's in-memory rows.
// Keep the browser IPC stand-in, but let main validate and serialize every
// desktop call, including the two buttons' independent click-time detail GETs.
test("narrow Notifications handoff: only the unread title spends a revision-bound read over loopback", async (t) => {
	const root = await mkdtemp(
		join(process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir(), "ask-reel-"),
	);
	const token = randomUUID();
	let fixture;
	t.after(async () => {
		await fixture?.close();
		await rm(root, { recursive: true, force: true });
	});
	fixture = await startAsksAppFixture({ root, port: 0, token, handoff: true });
	t.after(notificationBrowserContext(fixture.url));
	const ask = askFixture();
	const first = notificationBrowser(ask.session_id);
	ask.browser_handoff = first.proof;
	fixture.publishHandoff(ask, "live");
	const id = `ask:${ask.session_id}:${ask.ask_id}`;
	const row = `[data-notification-row="${id}"]`;
	const title = `${row}[data-notification-unread][data-notification-revision="1"] [data-notification-title]`;
	const card = `[data-notification-detail="${id}"] [data-lo-ask-row="${ask.ask_id}"]`;
	const open = "[data-lo-ask-browser-handoff]";
	const base = "/v1/desktop/notifications";
	const detailPath = `${base}/${encodeURIComponent(id)}`;
	const traffic = [];
	const transport = async (request) => {
		const entry = PAGE.desktopEndpoint(request);
		traffic.push(entry);
		const response = await PAGE.requestDesktop(request, fixture.url, token);
		entry.result = response.body.result;
		entry.status = response.status;
		return response;
	};
	const writes = () => fixture.requests.filter((r) => r.method !== "GET");
	const receipt = { id, revision: 1 };
	const read = {
		method: "PATCH",
		path: base,
		authenticated: true,
		acceptedHandoffDetailRead: receipt,
	};
	for (const detail of [false, true]) {
		const { browser, calls } = detail
			? notificationBrowser(ask.session_id)
			: first;
		const view = await mount({ browser, transport });
		const find = (selector) => view.container.querySelector(selector);
		try {
			// The actual catalogue supplies the owner. Don't bless a local row by hand.
			if (!detail)
				await act(async () =>
					PAGE.useCanonicalSessionsStore.getState().fetchSessions(),
				);
			const refresh =
				'[data-notifications-refresh]:not(:disabled):not([aria-busy="true"])';
			assert.ok(
				await view.settle(() => find(refresh) && !view.client.isFetching()),
			);
			const start = fixture.requests.length;
			const before = traffic.length;
			await view.press(find(refresh));
			const refreshed = () =>
				fixture.requests
					.slice(start)
					.find((r) => r.notificationState === "unread");
			assert.ok(
				await view.settle(
					() =>
						refreshed() &&
						find(title) &&
						find(`${row} ${open}`) &&
						!view.client.isFetching(),
				),
			);
			assert.deepEqual(refreshed(), {
				method: "GET",
				path: base,
				authenticated: true,
				notificationState: "unread",
				notificationWaiting: [{ ...receipt, read: false }],
			});
			const facts = traffic
				.slice(before)
				.find((r) => r.path.startsWith(`${base}?`));
			assert.equal(
				new URL(facts.path, fixture.url).searchParams.get("state"),
				"unread",
			);
			assert.equal(facts.result.waiting_unread_count, 1);
			assert.equal(find(title).textContent, ask.questions[0].question);
			assert.deepEqual(writes(), []);
			if (detail) {
				const revision = Number(find(row).dataset.notificationRevision);
				fixture.expectHandoffRead(ask, revision);
				await view.press(find(title));
				assert.ok(
					await view.settle(
						() => find(`${card} ${open}`) && !view.client.isMutating(),
					),
				);
				assert.deepEqual(writes(), [read]);
				assert.ok(find("[data-notification-detail-back]"));
				assert.equal(find(row), null, "the narrow detail replaces the reel");
				const patch = traffic.find((r) => r.method === "PATCH");
				assert.deepEqual(patch.body, { op: "read", ids: [receipt] });
				assert.deepEqual(patch.result.changed, [id]);
				assert.deepEqual(patch.result.skipped, []);
				assert.equal(patch.result.waiting_count, 1);
				assert.equal(patch.result.waiting_unread_count, 0);
				assert.equal(patch.result.unread_count, 0);
			}
			const click = traffic.length;
			await view.press(find(`${detail ? card : row} ${open}`));
			assert.ok(
				await view.settle(() => calls.some(([kind]) => kind === "confirm")),
			);
			assert.deepEqual(calls[0], [
				"begin",
				"route",
				ask.session_id,
				first.proof,
			]);
			const fresh = traffic.slice(click).find((r) => r.path === detailPath);
			assert.equal(fresh.method, "GET");
			assert.equal(fresh.result.item.read, detail);
			assert.equal(fresh.result.session.id, ask.session_id);
			assert.deepEqual(fresh.result.asks, [ask]);
		} finally {
			await view.unmount();
		}
		assert.deepEqual(writes(), detail ? [read] : []);
	}
	assert.ok(fixture.requests.every((r) => r.authenticated));
	const get = (path) =>
		fixture.requests.find((r) => r.method === "GET" && r.path === path);
	assert.ok(get("/v1/desktop/sessions"));
	assert.deepEqual(get("/v1/desktop/asks")?.handoffAskIds, [ask.ask_id]);
	assert.ok(get(detailPath));
	assert.deepEqual(
		traffic.filter((r) => r.status !== 200).map((r) => [r.path, r.status]),
		[],
	);
});

/*
 * THE PANE'S BOTTOM EDGE (agent review round 1, M1). Taking the bottom padding off
 * the scroller was right for the pinned ask band - a scroller clips at its padding
 * box, so `sticky bottom-0` stops short of it and leaves a strip of question text
 * under the bar - but it also took the bottom breathing room off EVERY other
 * notification type, which is what `py-4` was for. The remedy is an in-flow 16 px
 * tail block after the last section: it is never a strip under a band, because the
 * ask card is never this pane's last block (the `From` card always follows it).
 *
 * jsdom does no layout, so the numbers are the classes: 16 px tall, unshrinkable,
 * last child, decorative - plus the one rule this fix must not regress, that the
 * scroller itself carries no bottom padding.
 */
test("the detail pane ends in a 16 px tail, keeps no bottom padding, and avoids negative top margins on narrow sticky headers", async () => {
	const wideView = await mount({ wide: true, openId: NOTE.id, notes: [NOTE] });
	try {
		const present = await wideView.settle(
			() =>
				wideView.pane()?.querySelector("[data-notification-detail-tail]") !=
				null,
		);
		assert(present, "the wide detail pane must render its tail block");
		const pane = wideView.pane();
		const tail = pane.querySelector("[data-notification-detail-tail]");
		assert.equal(
			pane.lastElementChild,
			tail,
			"the tail is the pane's LAST child",
		);
		assert.match(tail.className, /(^|\s)h-4(\s|$)/, "16 px of breathing room");
		assert.match(
			tail.className,
			/(^|\s)shrink-0(\s|$)/,
			"a flex column must not squeeze it away",
		);
		assert.equal(
			tail.getAttribute("aria-hidden"),
			"true",
			"decoration, not content",
		);
		assert.doesNotMatch(
			pane.className,
			/(^|\s)pb-[0-9]/,
			"bottom padding on the scroller is the strip the pinned band cannot paint",
		);
		assert.match(
			pane.className,
			/(^|\s)pt-5(\s|$)/,
			"wide detail keeps top padding",
		);
	} finally {
		await wideView.unmount();
	}

	const narrowView = await mount({
		wide: false,
		openId: NOTE.id,
		notes: [NOTE],
	});
	try {
		const present = await narrowView.settle(
			() =>
				narrowView.pane()?.querySelector("[data-notification-detail-back]") !=
				null,
		);
		assert(present, "the narrow detail pane must render its sticky Back bar");
		const pane = narrowView.pane();
		const stickyBar = pane.querySelector(
			"[data-notification-detail-back]",
		)?.parentElement;
		assert.doesNotMatch(
			pane.className,
			/(^|\s)pb-[0-9]/,
			"narrow scroller keeps no bottom padding",
		);
		assert.match(
			pane.className,
			/(^|\s)pt-0(\s|$)/,
			"narrow scroller omits top padding so sticky top-0 sits flush at y=0",
		);
		assert.doesNotMatch(
			stickyBar?.className ?? "",
			/(^|\s)-mt-/,
			"sticky header must not carry a negative top margin that shifts it over the title",
		);
	} finally {
		await narrowView.unmount();
	}
});
