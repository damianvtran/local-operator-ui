import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";

/*
 * THE DRAWER'S UPDATES TAB: VIEW DETAILS, BACK, AND "OPEN IN NOTIFICATIONS".
 *
 * WHY THIS FILE EXISTS. The operator (2026-11-13): "currently there's no way to
 * view details" from a notification in the conversation drawer, and asked for a
 * way to open the item in the Notifications page with that item selected.
 *
 * This mounts the shipped `DrawerUpdates` and `NotificationsPage` over a real
 * `QueryClient`, a real router and the shipped stateful fixture, and asserts what
 * the operator gets: a row's title is a real button that opens the shared
 * `NotificationDetail` in the drawer (marked read exactly as the page marks an
 * opened detail), focus moves into it and back to the row, Escape goes back
 * without closing the drawer, and "Open in Notifications" lands on the page with
 * that item's detail open - including an id carrying `:` and `/`. The transport
 * is the fixture; nothing here is pixel evidence.
 */

const bundle = await build({
	stdin: {
		contents: [
			'export { FlagLine } from "./src/renderer/src/features/notifications/components/flag-line";',
			'export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";',
			'export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";',
			'export { DrawerUpdates } from "./src/renderer/src/features/notifications/components/drawer-updates";',
			'export { NotificationsPage } from "./src/renderer/src/features/notifications/components/notifications-page";',
			'export { notificationPath } from "./src/renderer/src/features/notifications/components/notification-detail";',
			'export { createNotificationFixture } from "./src/renderer/src/features/notifications/notifications-fixture";',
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
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"react-router-dom",
		"@tanstack/react-query",
	],
	tsconfig: "tsconfig.web.json",
});
const bundlePath = new URL(
	`./_drawer-updates-details-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const DRAWER = await import(bundlePath.href);
await unlink(bundlePath);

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
	ResizeObserver: NoopObserver,
	IntersectionObserver: NoopObserver,
	CSS: { escape: (value) => value },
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

const { createRoot } = await import("react-dom/client");
const { act, createElement: h } = await import("react");
const { MemoryRouter, Route, Routes, useLocation } = await import(
	"react-router-dom"
);
const { QueryClient, QueryClientProvider } = await import(
	"@tanstack/react-query"
);

const NOW = new Date(2026, 9, 25, 15, 0, 0).getTime();
const UPDATE_ONE = /update 1/;
const SESSION = "aaaaaaaaaaa1";
/* An id with the characters a route segment must not carry raw: an ask-shaped
   `:` pair, a `/` and a `%`. The page has to come back with exactly this id. */
const COLON_ID = "n:aaaaaaaaaaa1:x/y%z";
const row = (index, over = {}) => ({
	id: `n_row${index}`,
	source: "notify",
	priority: "normal",
	title: `update ${index}`,
	excerpt: `excerpt ${index}`,
	created_at: NOW - (10 - index) * 60_000,
	updated_at: NOW - (10 - index) * 60_000,
	seq: index,
	revision: 1,
	read: false,
	read_via: null,
	dismissed: false,
	repeat_count: 1,
	session: { id: SESSION, title: "one conversation" },
	...over,
});

/** Where the router is, drawn so a test can read it. */
const LocationProbe = () => {
	const location = useLocation();
	return h("output", { "data-probe-path": "" }, location.pathname);
};

/**
 * Five unread rows, two read, and one read row with a colon id. The drawer is the
 * conversation route; the page is the real `NotificationsPage` on its real route
 * shape, so "Open in Notifications" is followed all the way to the page's detail.
 */
async function mount(options = {}) {
	const items = options.items ?? [
		...[1, 2, 3, 4, 5, 6, 7].map((index) =>
			row(index, {
				read: index <= 2,
				read_via: index <= 2 ? "explicit" : null,
			}),
		),
		row(0, {
			id: COLON_ID,
			title: "read update with a colon id",
			read: true,
			read_via: "explicit",
			seq: 0,
			created_at: NOW - 60 * 60_000,
			updated_at: NOW - 60 * 60_000,
		}),
	];
	const fixture = DRAWER.createNotificationFixture(items, []);
	const writes = [];
	const detailReads = [];
	let detailMode = options.detailMode ?? "answer";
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
								features: { notifications: 1 },
							},
						},
					};
				if (request.op === "notifications.get") {
					detailReads.push(request.id);
					if (detailMode === "fail")
						return { status: 503, body: { detail: "test bridge: down" } };
					/* The LIVE row from the fixture's store, as the core route reads it. */
					const live = items.find((item) => item.id === request.id);
					if (!live) return { status: 404, body: { detail: "no such item" } };
					return {
						status: 200,
						body: {
							result: {
								item: { ...live, body_md: `Full body of ${live.title}.` },
								history: [],
								session: live.session,
								anchor: null,
								projects: [],
								asks: [],
							},
						},
					};
				}
				if (
					request.op === "notifications.read" ||
					request.op === "notifications.dismiss"
				)
					writes.push(request);
				return (
					fixture.request(request) ?? {
						status: 404,
						body: { detail: `test bridge: ${request.op}` },
					}
				);
			},
		},
	};
	const container = window.document.createElement("div");
	window.document.body.append(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRoot(container);
	/* The drawer's host: its Escape closes the drawer, as `ask-drawer.tsx` does. */
	let drawerEscapes = 0;
	await act(async () => {
		root.render(
			h(
				MemoryRouter,
				{ initialEntries: [options.initialPath ?? `/chat/${SESSION}`] },
				h(
					QueryClientProvider,
					{ client },
					h(LocationProbe),
					h(
						Routes,
						null,
						h(Route, { path: "/chat", element: null }),
						h(Route, {
							path: "/flag",
							element: h(DRAWER.FlagLine, { item: items[0] }),
						}),
						h(Route, {
							path: "/chat/:sessionId",
							element: h(
								"div",
								{
									"data-probe-drawer": "",
									/* Focusable like `ask-drawer.tsx`'s pane section (U2): a press
									   on non-interactive content focuses the nearest such ancestor. */
									tabIndex: -1,
									onKeyDown: (event) => {
										if (event.key === "Escape") drawerEscapes += 1;
									},
								},
								h(DRAWER.DrawerUpdates, {
									sessionId: SESSION,
									nowMs: NOW,
									initialView: options.initialView ?? "unread",
								}),
							),
						}),
						h(Route, {
							path: "/notifications/:notificationId",
							element: h(DRAWER.NotificationsPage, { nowMs: NOW }),
						}),
						h(Route, {
							path: "/notifications",
							element: h(DRAWER.NotificationsPage, { nowMs: NOW }),
						}),
					),
				),
			),
		);
	});
	const q = (selector) => container.querySelector(selector);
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
	const click = async (selector) => {
		const node = q(selector);
		assert.ok(node, `${selector} is drawn`);
		await act(async () => {
			node.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		});
	};
	/*
	 * One press of a pointer sequence: `mousedown`, `mouseup`, `click`, each with
	 * the click count `detail` the browser gives them (1 for a fresh press, 2 for
	 * the second press of a double-click).
	 */
	const press = async (selector, detail = 1) => {
		const node = q(selector);
		assert.ok(node, `${selector} is drawn`);
		await act(async () => {
			for (const type of ["mousedown", "mouseup", "click"])
				node.dispatchEvent(
					new window.MouseEvent(type, {
						bubbles: true,
						cancelable: true,
						detail,
					}),
				);
		});
	};
	const key = async (node, value) => {
		await act(async () => {
			node.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: value,
					bubbles: true,
					cancelable: true,
				}),
			);
		});
	};
	const details = (id) =>
		q(`[data-drawer-update="${id}"] [data-row-action="details"]`);
	const unmount = async () => {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
	};
	return {
		q,
		settle,
		click,
		press,
		key,
		details,
		writes,
		detailReads,
		path: () => q("[data-probe-path]")?.textContent,
		drawerEscapes: () => drawerEscapes,
		setDetailMode: (mode) => {
			detailMode = mode;
		},
		unmount,
	};
}

const BOUNDED = { timeout: 30_000 };

// Exercise each entry point with the shipped router and both stores. Opening a
// detail already marks it read. Starting a chat should never write to the item.
for (const [surface, initialPath, selector] of [
	[
		"drawer row",
		`/chat/${SESSION}`,
		'[data-drawer-update="n_row7"] [data-row-action="start-chat"]',
	],
	[
		"drawer detail",
		`/chat/${SESSION}`,
		"[data-notification-detail] [data-notification-start-chat]",
	],
	[
		"page row",
		"/notifications",
		'[data-notification-row="n_row7"] [data-row-action="start-chat"]',
	],
	[
		"page detail",
		"/notifications/n_row7",
		"[data-notification-detail] [data-notification-start-chat]",
	],
	[
		"transcript flag",
		"/flag",
		"[data-notification-flag] [data-notification-start-chat]",
	],
]) {
	test(
		`${surface} opens a new chat with this update's full context, without changing it`,
		BOUNDED,
		async () => {
			const page = await mount({ initialPath, items: [row(7)] });
			try {
				if (surface === "drawer detail") {
					assert.ok(await page.settle(() => page.details("n_row7")));
					await page.click(
						'[data-drawer-update="n_row7"] [data-row-action="details"]',
					);
				}
				if (surface.endsWith("detail")) {
					assert.ok(
						await page.settle(
							() =>
								page
									.q("[data-notification-detail]")
									?.textContent.includes("Full body of update 7.") &&
								page.writes.length === 1,
						),
					);
				}
				assert.ok(await page.settle(() => page.q(selector)));
				const action = page.q(selector);
				assert.equal(
					action.getAttribute("aria-label") ?? action.textContent,
					"Start new chat",
				);
				const before =
					DRAWER.useCanonicalSessionsStore.getState().activeDraftKey;
				const writes = page.writes.length;
				await page.click(selector);
				assert.ok(await page.settle(() => page.path() === "/chat"));
				const key = DRAWER.useCanonicalSessionsStore.getState().activeDraftKey;
				assert.notEqual(key, before);
				assert.ok(key?.startsWith("draft:"));
				const draft =
					DRAWER.useConversationInputStore.getState().inputByConversation[key];
				assert.equal(draft.replies.length, 1);
				assert.ok(draft.replies[0].text.includes("Full body of update 7."));
				assert.equal(page.writes.length, writes);
			} finally {
				await page.unmount();
			}
		},
	);
}

test(
	"a row's title is a real button named for its action, never nested in another control",
	BOUNDED,
	async () => {
		const page = await mount();
		try {
			assert.ok(await page.settle(() => page.details("n_row7")));
			const button = page.details("n_row7");
			assert.equal(button.tagName, "BUTTON");
			assert.equal(button.type, "button");
			assert.equal(button.getAttribute("aria-label"), "View details: update 7");
			/* The time is the button's description, so it is still announced. */
			const described = window.document.getElementById(
				button.getAttribute("aria-describedby"),
			);
			assert.ok(described && button.contains(described));
			/* No interactive element inside it, and it is inside none. */
			/* `=== null`, never `assert.equal` on a node: its failure message
			   inspects the React-mounted tree and hangs the run (code review m1). */
			assert.ok(button.querySelector("button, a, [tabindex]") === null);
			assert.ok(button.parentElement.closest("button") === null);
			/* The row's other controls are still drawn beside it. */
			for (const action of ["read", "dismiss"])
				assert.ok(
					page.q(`[data-drawer-update="n_row7"] [data-row-action="${action}"]`),
				);
			assert.ok(
				page.q(
					'[data-drawer-update="n_row7"] [aria-label="Show in conversation"]',
				),
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"opening shows the full detail in the drawer, focuses its heading and marks it read once, like the page",
	BOUNDED,
	async () => {
		const page = await mount();
		try {
			assert.ok(await page.settle(() => page.details("n_row5")));
			await page.click(
				'[data-drawer-update="n_row5"] [data-row-action="details"]',
			);
			assert.ok(
				await page.settle(() =>
					page
						.q('[data-notification-detail="n_row5"]')
						?.textContent.includes("Full body of update 5."),
				),
				"the detail read's body is drawn",
			);
			assert.equal(
				window.document.activeElement?.hasAttribute(
					"data-notification-detail-title",
				),
				true,
				"focus moved into the detail's heading",
			);
			/* The list is swapped out; the view switch and footer stay put. */
			assert.ok(page.q("[data-drawer-updates]") === null, "list swapped out");
			assert.ok(page.q('[data-drawer-read-view="unread"]'));
			assert.ok(page.q("[data-notification-detail-back]"));
			assert.equal(
				page.q("[data-notification-detail-back]").textContent,
				"Back to updates",
			);
			/* No conversation-wide dismiss without the page's confirmation. */
			assert.ok(page.q("[data-detail-dismiss-all]") === null);
			/* No primary that reopens this same conversation (D3), and no bulk
			   "Mark read" beside the item's own while the detail is open (D5). */
			assert.ok(page.q("[data-notification-open-conversation]") === null);
			assert.ok(page.q("[data-drawer-mark-all-read]") === null);
			assert.ok(await page.settle(() => page.writes.length > 0));
			await page.settle(() => false, 120);
			const reads = page.writes.filter(
				(write) => write.op === "notifications.read",
			);
			assert.equal(reads.length, 1, "one explicit read per opening");
			assert.deepEqual(
				reads[0].target.items.map((token) => token.id),
				["n_row5"],
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"Back returns to the same view and hands focus to the row the press came from",
	BOUNDED,
	async () => {
		/* Read view: the row is still there after Back, so focus returns to IT. */
		const page = await mount({ initialView: "read" });
		try {
			assert.ok(await page.settle(() => page.details("n_row2")));
			/* jsdom keeps an assigned scrollTop, which is all this needs: the list
			   remounts on Back and must be put back where it was left. */
			page.q("[data-drawer-updates]").scrollTop = 40;
			await page.click(
				'[data-drawer-update="n_row2"] [data-row-action="details"]',
			);
			assert.ok(
				await page.settle(() => page.q("[data-notification-detail-back]")),
			);
			await page.click("[data-notification-detail-back]");
			assert.equal(
				page.q("[data-drawer-updates]").scrollTop,
				40,
				"the list's scroll position is restored",
			);
			assert.ok(
				page.q('[data-drawer-view-list="read"]'),
				"still the Read view",
			);
			assert.ok(
				window.document.activeElement === page.details("n_row2"),
				"focus returned to n_row2's details button",
			);
			/* Already read: opening it wrote nothing. */
			assert.equal(page.writes.length, 0);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"Back from an Unread row that opening marked read lands on the SAME row, kept on Unread until the view changes (U4)",
	BOUNDED,
	async () => {
		const page = await mount();
		try {
			assert.ok(await page.settle(() => page.details("n_row6")));
			/* Unread order is newest first: 7, 6, 5, 4, 3. */
			await page.click(
				'[data-drawer-update="n_row6"] [data-row-action="details"]',
			);
			assert.ok(await page.settle(() => page.writes.length > 0));
			/* Let the read's receipt land, so the row is really read when Back runs. */
			await page.settle(() => false, 120);
			await page.click("[data-notification-detail-back]");
			assert.ok(page.q('[data-drawer-view-list="unread"]'));
			assert.ok(
				page.q('[data-drawer-update="n_row6"]'),
				"the opened row is still on Unread",
			);
			assert.ok(
				window.document.activeElement === page.details("n_row6"),
				"focus returned to the row that was opened, not its successor",
			);
			/* Drawn as read: its own toggle now offers "Mark unread". */
			assert.equal(
				page
					.q('[data-drawer-update="n_row6"] [data-row-action="read"]')
					?.getAttribute("aria-label"),
				"Mark unread",
			);
			/* A view change is the navigation that releases it. */
			await page.click('[data-drawer-read-view="read"]');
			await page.click('[data-drawer-read-view="unread"]');
			assert.ok(
				await page.settle(() => !page.q('[data-drawer-update="n_row6"]')),
				"released from Unread after the view changed",
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"Escape in the detail goes back to the list and does not also close the drawer",
	BOUNDED,
	async () => {
		const page = await mount({ initialView: "read" });
		try {
			assert.ok(await page.settle(() => page.details("n_row1")));
			await page.click(
				'[data-drawer-update="n_row1"] [data-row-action="details"]',
			);
			assert.ok(await page.settle(() => page.q("[data-notification-detail]")));
			await page.key(window.document.activeElement, "Escape");
			assert.ok(page.q("[data-notification-detail]") === null);
			assert.equal(page.drawerEscapes(), 0, "the drawer did not see it");
			assert.ok(
				window.document.activeElement === page.details("n_row1"),
				"focus returned to n_row1's details button",
			);
			/* In the list, Escape is the drawer's again. */
			await page.key(window.document.activeElement, "Escape");
			assert.equal(page.drawerEscapes(), 1);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"the arrow keys land on a row's details button, so Enter on a focused row opens it",
	BOUNDED,
	async () => {
		const page = await mount();
		try {
			assert.ok(await page.settle(() => page.details("n_row7")));
			const first = page.details("n_row7");
			/* Focus opens the row's tooltip: a state update, so inside act. */
			await act(async () => first.focus());
			await page.key(first, "ArrowDown");
			assert.ok(
				window.document.activeElement === page.details("n_row6"),
				"ArrowDown moved focus to n_row6's details button",
			);
			/* Enter on a native button is its click; jsdom does not synthesise it. */
			await page.key(window.document.activeElement, "Enter");
			await act(async () => window.document.activeElement.click());
			assert.ok(
				await page.settle(() => page.q('[data-notification-detail="n_row6"]')),
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"a refused detail read keeps the row's own content and says the detail failed",
	BOUNDED,
	async () => {
		const page = await mount({ initialView: "read", detailMode: "fail" });
		try {
			assert.ok(await page.settle(() => page.details("n_row1")));
			await page.click(
				'[data-drawer-update="n_row1"] [data-row-action="details"]',
			);
			assert.ok(
				await page.settle(() =>
					page.q('[data-notification-detail="n_row1"] [role="alert"]'),
				),
			);
			assert.match(
				page.q('[data-notification-detail="n_row1"]').textContent,
				UPDATE_ONE,
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"Open in Notifications lands on the page with that item's detail, for a read item off the page's default filter and an id with ':' and '/'",
	BOUNDED,
	async () => {
		assert.equal(
			DRAWER.notificationPath(COLON_ID),
			"/notifications/n%3Aaaaaaaaaaaa1%3Ax%2Fy%25z",
		);
		const page = await mount({ initialView: "read" });
		try {
			assert.ok(await page.settle(() => page.details(COLON_ID)));
			await page.click(
				`[data-drawer-update="${COLON_ID}"] [data-row-action="details"]`,
			);
			assert.ok(
				await page.settle(() =>
					page.q("[data-notification-open-in-notifications]"),
				),
			);
			await page.click("[data-notification-open-in-notifications]");
			assert.equal(page.path(), DRAWER.notificationPath(COLON_ID));
			/* The page opens THIS item's detail although its default Unread
			   filter does not list it: the id round-tripped through the route. */
			assert.ok(
				await page.settle(() =>
					page
						.q(`[data-notification-detail="${COLON_ID}"]`)
						?.textContent.includes("Full body of read update with a colon id."),
				),
				"the page's detail is open on the item",
			);
			/*
			 * WAIT FOR THE PAGE'S END STATE BEFORE READING THE RECORD (flaky in CI:
			 * runs 44819563750 and 44748413720 read `[COLON_ID, 'n_row3']`).
			 *
			 * The detail above is already cached from the drawer, so the predicate
			 * passes on the page's first render - before its Unread list lands. When
			 * the list lands, two shipped rules fire: the deep-linked read item is
			 * kept on the Unread filter, after the unread rows (U3, `keptLink` in
			 * notifications-page.tsx), and once the open detail has landed the rows
			 * either side of it are warmed (NEIGHBOUR PREFETCH, same file). n_row3,
			 * the oldest unread row, is the row just above the kept item, so the page
			 * issues a `notifications.get` for it. Whether that landed before the
			 * assertion depended on which tick the list resolved in, so the test
			 * waited on the wrong thing. It now waits for that neighbour read (the
			 * observable end of the page's settling: this file's `matchMedia` stub
			 * matches nothing, so the page is in its narrow layout, where an open
			 * detail hides the list and no row is drawn to wait on) and asserts it
			 * explicitly.
			 */
			assert.ok(
				await page.settle(() => page.detailReads.includes("n_row3")),
				"the page keeps the linked read row on Unread and warms its neighbour, n_row3",
			);
			/* Every detail read named a raw id: nothing was read with the encoded
			   form, which would be the router handing back `%3A`. The only other
			   read is the neighbour prefetch, never a second read of the item. */
			assert.deepEqual([...new Set(page.detailReads)], [COLON_ID, "n_row3"]);
			/* A prefetch is a GET: warming n_row3 did not mark it read. */
			assert.ok(
				!page.writes.some(
					(write) =>
						write.op === "notifications.read" &&
						write.target?.items?.some((token) => token.id === "n_row3"),
				),
				"warming the neighbour did not mark it read",
			);
		} finally {
			await page.unmount();
		}
	},
);

/*
 * ROUND-1 REMEDIATION. Each test below names its finding and fails on the
 * round-1 head (0b2d3aa2b).
 */

test(
	"a double-click does not carry across the list/detail swap (U1)",
	BOUNDED,
	async () => {
		const page = await mount();
		try {
			assert.ok(await page.settle(() => page.details("n_row7")));
			/* First press of a double-click on the title opens the detail... */
			await page.press(
				'[data-drawer-update="n_row7"] [data-row-action="details"]',
				1,
			);
			assert.ok(
				await page.settle(() => page.q("[data-notification-detail-back]")),
			);
			/* ...and its second press lands on Back, which took the title's place. */
			await page.press("[data-notification-detail-back]", 2);
			assert.ok(
				page.q('[data-notification-detail="n_row7"]'),
				"the second click of the double-click did not close the detail",
			);
			/* A fresh press is a new intent and goes through. */
			await page.press("[data-notification-detail-back]", 1);
			assert.ok(await page.settle(() => page.details("n_row6")));
			/* The second press of a double-click on Back lands on a row: ignored. */
			await page.press(
				'[data-drawer-update="n_row6"] [data-row-action="details"]',
				2,
			);
			await page.settle(() => false, 120);
			assert.ok(
				page.q("[data-notification-detail]") === null,
				"the carried-over click opened no other item",
			);
			const reads = page.writes.filter(
				(write) => write.op === "notifications.read",
			);
			assert.deepEqual(
				reads.flatMap((write) => write.target.items.map((token) => token.id)),
				["n_row7"],
				"only the item actually opened was marked read",
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"after a press on the detail's body, Escape still goes back to the list, not out of the drawer (U2)",
	BOUNDED,
	async () => {
		const page = await mount({ initialView: "read" });
		try {
			assert.ok(await page.settle(() => page.details("n_row1")));
			await page.click(
				'[data-drawer-update="n_row1"] [data-row-action="details"]',
			);
			const paragraph = () =>
				[
					...(page
						.q('[data-notification-detail="n_row1"]')
						?.querySelectorAll("p") ?? []),
				].find((node) => node.textContent.includes("Full body of update 1."));
			assert.ok(await page.settle(() => paragraph()));
			/* jsdom moves no focus on a press: do what the browser does, focus the
			   nearest focusable ancestor of the pressed text. */
			const target = paragraph().closest(
				"[tabindex], button, a[href], input, select, textarea",
			);
			assert.ok(target, "some ancestor takes the press's focus");
			await act(async () => target.focus());
			await page.key(window.document.activeElement, "Escape");
			assert.equal(page.drawerEscapes(), 0, "the drawer did not close");
			assert.ok(
				page.q("[data-notification-detail]") === null,
				"Escape went back to the list",
			);
			assert.ok(page.q('[data-drawer-view-list="read"]'));
		} finally {
			await page.unmount();
		}
	},
);

test(
	"the detail offers Mark unread once opening has marked the item read (D4)",
	BOUNDED,
	async () => {
		const page = await mount();
		try {
			assert.ok(await page.settle(() => page.details("n_row5")));
			await page.click(
				'[data-drawer-update="n_row5"] [data-row-action="details"]',
			);
			assert.ok(await page.settle(() => page.writes.length > 0));
			const toggle = () =>
				page.q(
					'[data-notification-detail="n_row5"] [data-notification-toggle-read]',
				)?.textContent;
			assert.ok(
				await page.settle(() => toggle() === "Mark unread", 1_500),
				`the toggle reads "Mark unread" after the read (it read "${toggle()}")`,
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"Open in Notifications on an item opening marked read shows it selected on the page's default Unread filter (U3)",
	BOUNDED,
	async () => {
		/* A wide window, where the page draws its list beside the detail: the
		   narrow page hides the list while a detail is open. */
		const narrowMedia = window.matchMedia;
		window.matchMedia = (query) => ({
			...narrowMedia(query),
			matches: query === "(min-width: 1100px)",
		});
		const page = await mount();
		try {
			assert.ok(await page.settle(() => page.details("n_row5")));
			await page.click(
				'[data-drawer-update="n_row5"] [data-row-action="details"]',
			);
			assert.ok(await page.settle(() => page.writes.length > 0));
			await page.settle(() => false, 120);
			await page.click("[data-notification-open-in-notifications]");
			assert.equal(page.path(), DRAWER.notificationPath("n_row5"));
			assert.ok(
				await page.settle(() =>
					page.q('[data-notification-row="n_row5"][data-notification-open]'),
				),
				"the page lists the item's row, selected, although it is read",
			);
		} finally {
			await page.unmount();
			window.matchMedia = narrowMedia;
		}
	},
);

test(
	"the detail's title cannot be shrunk to nothing by its scrolling column (D1)",
	BOUNDED,
	async () => {
		/*
		 * jsdom has no layout, so the 0 px height itself is pixel evidence (design
		 * and QA frames). This pins its cause: a `line-clamp` (overflow hidden) flex
		 * item in an `overflow-y-auto` column must not be allowed to shrink.
		 */
		const page = await mount({ initialView: "read" });
		try {
			assert.ok(await page.settle(() => page.details("n_row1")));
			await page.click(
				'[data-drawer-update="n_row1"] [data-row-action="details"]',
			);
			const title = await (async () => {
				await page.settle(() => page.q("[data-notification-detail-title]"));
				return page.q("[data-notification-detail-title]");
			})();
			assert.ok(title, "the title is drawn");
			assert.ok(title.classList.contains("line-clamp-3"));
			assert.ok(
				title.classList.contains("shrink-0"),
				"the clamped title is not a shrinkable flex item",
			);
		} finally {
			await page.unmount();
		}
	},
);
