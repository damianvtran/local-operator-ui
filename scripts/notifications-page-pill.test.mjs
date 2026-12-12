import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";

/*
 * THE REEL'S "N NEW" PILL, MOUNTED (QA round 6, Q13 and Q14).
 *
 * WHY THIS FILE EXISTS. The model's `newerCount` was right and its tests were green
 * while the page drew "100 new" after one scroll page with zero arrivals, and "3,142
 * new" at the oldest row: a SECOND source in the page (`newIds`) counted every id that
 * appeared while scrolled, older pages included. Only a mount of the shipped
 * `NotificationsPage` over the shipped list hook can see that, so this file renders the
 * page in jsdom against a real `QueryClient` and the shipped stateful fixture
 * (`createNotificationFixture`, the one the stories use), scrolls it, delivers late
 * arrivals and presses the pill.
 *
 * WHAT IS STUBBED: the transport (`window.api.desktop.request`, answered by the fixture)
 * and the geometry. jsdom has no layout, so `scrollTop` is a plain property on the grid
 * and `scrollTo` writes it and fires `scroll`; `scrollHeight` and `clientHeight` read 0,
 * which the page's own "near the bottom" test reads as "load the next page" - the same
 * thing a real scroll to the bottom does. Nothing here is pixel or geometry evidence.
 *
 * A late arrival is delivered the way a feed frame delivers it: the fixture adds the row,
 * then the facts root is invalidated - exactly the key `invalidateSoon` invalidates.
 */

const pageBundle = await build({
	stdin: {
		contents: [
			'export { NotificationsPage } from "./src/renderer/src/features/notifications/components/notifications-page";',
			'export { createNotificationFixture } from "./src/renderer/src/features/notifications/notifications-fixture";',
			'export { notificationKeys, useNotificationBulkState } from "./src/renderer/src/features/notifications/notifications-api";',
			'export { NotificationDetail } from "./src/renderer/src/features/notifications/components/notification-detail";',
			'export { toast } from "sonner";',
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
	tsconfig: "tsconfig.web.json",
});
/* On disk for the length of the import only: a data: URL cannot resolve bare specifiers. */
const pageBundlePath = new URL(
	`./_notifications-page-pill-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(pageBundlePath, pageBundle.outputFiles[0].text);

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
	"NodeFilter",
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
// Radix chooses its layout-effect/portal path at module initialization. Import
// the renderer AFTER the browser globals exist, otherwise dialogs never mount
// and a confirmation test silently exercises a server-render-only component.
const PAGE = await import(pageBundlePath.href);
await unlink(pageBundlePath);
after(() => {
	for (const [key, descriptor] of originals)
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	window.close();
});

const { createRoot } = await import("react-dom/client");
const { act, createElement: h } = await import("react");
const { MemoryRouter, Route, Routes } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import(
	"@tanstack/react-query"
);

const NOW = new Date(2026, 9, 25, 15, 0, 0).getTime();
const TOTAL = 450;
const row = (index) => ({
	id: `n_row${String(index).padStart(4, "0")}`,
	source: "notify",
	priority: "normal",
	title: `update ${index}`,
	excerpt: "",
	created_at: NOW - (TOTAL - index) * 60_000,
	updated_at: NOW - (TOTAL - index) * 60_000,
	seq: index,
	revision: 1,
	read: false,
	read_via: null,
	dismissed: false,
	repeat_count: 1,
	session: { id: "aaaaaaaaaaa1", title: "one conversation" },
});

/** Mount the shipped page over a fresh fixture; the console's errors are collected. */
async function mount(options = {}) {
	const items =
		options.items ?? Array.from({ length: TOTAL }, (_, at) => row(TOTAL - at));
	const fixture = PAGE.createNotificationFixture(items, options.waiting ?? []);
	localStorage.setItem("notifications-read-state", options.state ?? "unread");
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
								features: {
									notifications: 1,
									...(options.bulk ? { notification_bulk_selection: 1 } : {}),
									...(options.askRead ? { notification_bulk_ask_read: 1 } : {}),
								},
							},
						},
					};
				return (
					fixture.request(request) ?? {
						status: 404,
						body: { detail: `test bridge: ${request.op}` },
					}
				);
			},
		},
	};
	const errors = [];
	const originalError = console.error;
	console.error = (...args) => {
		const line = args.map(String).join(" ");
		errors.push(line);
		/*
		 * A RENDER LOOP FAILS THE TEST INSTEAD OF HANGING IT (Q14). A passive-effect loop
		 * only WARNS and keeps going, and under `act` it never yields, so a per-test
		 * timeout cannot fire either (measured at 87013fe261: the file sat until the
		 * outer bound). Throwing from the warning unwinds the effect flush out of `act`.
		 */
		if (line.includes("Maximum update depth exceeded"))
			throw new Error(
				`render loop in NotificationsPage: ${line.slice(0, 200)}`,
			);
	};
	const container = window.document.createElement("div");
	window.document.body.append(container);
	const client = new QueryClient({
		// This fixture owns explicit disposal; browser-mode mutation GC timers are
		// otherwise still live for five minutes after the test has unmounted.
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
			mutations: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
	const root = createRoot(container);
	await act(async () => {
		root.render(
			h(
				MemoryRouter,
				{ initialEntries: [options.path ?? "/notifications"] },
				h(
					QueryClientProvider,
					{ client },
					h(
						Routes,
						null,
						h(Route, {
							path: "/notifications",
							element: h(PAGE.NotificationsPage, { nowMs: NOW }),
						}),
					),
				),
			),
		);
	});
	const rows = () =>
		[...container.querySelectorAll("[data-notification-row]")].map((node) =>
			node.getAttribute("data-notification-row"),
		);
	const pill = () =>
		container.querySelector("[data-notifications-back-to-top]")?.textContent ??
		null;
	const grid = () => container.querySelector("[data-notifications-list]");
	/** Let pending reads settle until `done` holds (or the budget runs out). */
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
	/* jsdom has no scroll geometry: give the grid a writable offset and a real event. */
	const scrollGridTo = async (top) => {
		const box = grid();
		box.scrollTop = top;
		await act(async () => {
			box.dispatchEvent(new window.Event("scroll"));
		});
	};
	const instrument = () => {
		const box = grid();
		let offset = 0;
		Object.defineProperty(box, "scrollTop", {
			configurable: true,
			get: () => offset,
			set: (value) => {
				offset = value;
			},
		});
		box.scrollTo = ({ top }) => {
			offset = top;
			box.dispatchEvent(new window.Event("scroll"));
		};
	};
	const unmount = async () => {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
		console.error = originalError;
	};
	return {
		container,
		client,
		fixture,
		rows,
		pill,
		grid,
		settle,
		scrollGridTo,
		instrument,
		unmount,
		errors,
	};
}

/*
 * A per-test bound: the unfixed page can spin React's update loop under jsdom, and a
 * hang there must read as a failure of THAT test, not as a stalled suite.
 */
const BOUNDED = { timeout: 30_000 };
const ANY_DIGIT = /\d/;
const LATE_ASK_SCOPE_NOTICE =
	/New items since you selected aren’t included\. Asks stay until they're answered\./;

/** Scroll to the bottom `pages` times, waiting for each page to land. */
async function scrollDeep(page, pages) {
	for (let at = 0; at < pages; at += 1) {
		const before = page.rows().length;
		await page.scrollGridTo(5_000 + at * 5_000);
		assert.ok(
			await page.settle(() => page.rows().length > before),
			`scroll ${at + 1} loaded another page (rows stayed at ${before})`,
		);
	}
}

test(
	"Q13a: scrolling down three pages with zero arrivals shows no pill",
	BOUNDED,
	async () => {
		const page = await mount();
		try {
			assert.ok(
				await page.settle(() => page.rows().length === 100),
				"page one drew",
			);
			/*
			 * NO HEADER ROW (2026-11-23): refresh renders inside the toolbar, and the
			 * only sibling before the toolbar is the compact header's sr-only h1.
			 */
			const toolbar = page.container.querySelector(
				"[data-notifications-toolbar]",
			);
			assert.ok(
				toolbar.contains(
					page.container.querySelector("[data-notifications-refresh]"),
				),
				"refresh is inside the toolbar",
			);
			const before = [...toolbar.parentElement.children].slice(
				0,
				[...toolbar.parentElement.children].indexOf(toolbar),
			);
			assert.deepEqual(
				before.map((node) => `${node.tagName}.${node.className}`),
				["H1.sr-only"],
				"nothing but the sr-only title precedes the toolbar",
			);
			page.instrument();
			await scrollDeep(page, 3);
			await page.settle();
			assert.equal(page.rows().length, 400, "four pages are drawn");
			assert.equal(
				page.pill(),
				null,
				"rows loaded by scrolling down are not new: no pill",
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"Q13b/c: two late arrivals while deep read '2 new'; back to top clears it and draws them first",
	BOUNDED,
	async () => {
		const page = await mount();
		try {
			await page.settle(() => page.rows().length === 100);
			page.instrument();
			await scrollDeep(page, 3);
			const deepest = page.rows().at(-1);

			const first = page.fixture.arrive(row(TOTAL + 1));
			const second = page.fixture.arrive(row(TOTAL + 2));
			/* What a feed frame does (`invalidateSoon`): refresh the facts, never the window. */
			await act(async () => {
				await page.client.invalidateQueries({
					queryKey: PAGE.notificationKeys.factsRoot,
				});
			});
			assert.ok(
				await page.settle(() => page.pill() !== null),
				"the pill appeared",
			);
			assert.equal(page.pill(), "2 new", "exactly the two arrivals");
			assert.equal(
				page.rows().at(-1),
				deepest,
				"the window did not move under the operator",
			);
			assert.ok(
				!page.rows().includes(first.id),
				"the arrivals are not drawn above a deep viewport",
			);

			/* In the toolbar, never inside the scroll port (design round 6, D1). */
			const button = window.document.querySelector(
				"[data-notifications-back-to-top]",
			);
			assert.ok(
				!page.grid().contains(button),
				"the chip takes no room in the list",
			);
			/* Beside refresh in the toolbar's trailing group, not a header row (2026-11-23). */
			assert.ok(
				page.container
					.querySelector("[data-notifications-toolbar-trailing]")
					?.contains(button),
				"the chip sits in the toolbar's trailing group",
			);
			await act(async () => {
				button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
			});
			assert.ok(
				await page.settle(
					() => page.pill() === null && page.rows()[0] === second.id,
				),
				`back to top: pill ${JSON.stringify(page.pill())}, first row ${page.rows()[0]}`,
			);
			assert.deepEqual(
				page.rows().slice(0, 2),
				[second.id, first.id],
				"newest first",
			);
			assert.equal(page.grid().scrollTop, 0, "and the reel is at the very top");
		} finally {
			await page.unmount();
		}
	},
);

test(
	"Q14: a deep scroll logs no 'Maximum update depth exceeded'",
	BOUNDED,
	async () => {
		const page = await mount();
		try {
			await page.settle(() => page.rows().length === 100);
			page.instrument();
			await scrollDeep(page, 3);
			await page.settle(() => false, 300);
			const loops = page.errors.filter((line) =>
				line.includes("Maximum update depth exceeded"),
			);
			assert.equal(
				loops.length,
				0,
				`no render loop (saw ${loops.length}: ${loops[0]?.slice(0, 160)})`,
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"D5 / Q15: a late row seen at the top stays in the list after scrolling, and the pill stays at 0",
	BOUNDED,
	async () => {
		const page = await mount();
		try {
			await page.settle(() => page.rows().length === 100);
			page.instrument();
			const late = page.fixture.arrive(row(TOTAL + 1));
			await act(async () => {
				await page.client.invalidateQueries({
					queryKey: PAGE.notificationKeys.factsRoot,
				});
			});
			assert.ok(
				await page.settle(() => page.rows()[0] === late.id),
				"at the top the late row is drawn at the head",
			);
			assert.equal(page.pill(), null, "and there is no pill");
			await scrollDeep(page, 2);
			await page.settle(() => false, 200);
			assert.equal(
				page.pill(),
				null,
				"the row the operator saw is not counted as new",
			);
			assert.equal(
				page.rows()[0],
				late.id,
				"and it is still the list's first row",
			);
		} finally {
			await page.unmount();
		}
	},
);

/*
 * D3: THE DETAIL'S DISMISS-ALL IS MOUNTED WHILE THE COUNT IS PENDING (design round 5).
 * jsdom has no layout, so the "same box" here is the same element, same classes and the
 * same label shape across the transition; the pixel measurement is in the PR's design
 * remediation (Storybook, harness browser).
 */
test(
	"D3: Dismiss all stays mounted and unavailable while counting, then shows the number",
	BOUNDED,
	async () => {
		const container = window.document.createElement("div");
		window.document.body.append(container);
		const root = createRoot(container);
		const client = new QueryClient({
			// This fixture owns explicit disposal; browser-mode mutation GC timers are
			// otherwise still live for five minutes after the test has unmounted.
			defaultOptions: {
				queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
				mutations: { retry: false, gcTime: Number.POSITIVE_INFINITY },
			},
		});
		const calls = [];
		const item = row(7);
		const render = (count) =>
			act(async () => {
				root.render(
					h(
						MemoryRouter,
						null,
						h(
							QueryClientProvider,
							{ client },
							h(PAGE.NotificationDetail, {
								item,
								detail: undefined,
								loading: false,
								error: false,
								nowMs: NOW,
								narrow: false,
								writesPaused: false,
								sessionDismissCount: count,
								onClose() {},
								onOpenConversation() {},
								onToggleRead() {},
								onDismiss() {},
								onDismissSession: (...args) => calls.push(args),
								onCopyLink() {},
								onOpenProject() {},
								onAsksSettled() {},
							}),
						),
					),
				);
			});
		const button = () => container.querySelector("[data-detail-dismiss-all]");
		try {
			await render(null);
			const pending = button();
			assert.ok(pending, "the button is mounted while counting");
			assert.equal(pending.getAttribute("data-detail-dismiss-all"), "counting");
			assert.equal(pending.getAttribute("aria-disabled"), "true");
			assert.ok(
				!ANY_DIGIT.test(pending.textContent),
				`no number while counting, never 0 (read ${JSON.stringify(pending.textContent)})`,
			);
			const pendingClass = pending.className;
			await act(async () => {
				pending.dispatchEvent(
					new window.MouseEvent("click", { bubbles: true }),
				);
			});
			assert.equal(calls.length, 0, "a pending count cannot be pressed");

			await render(42);
			const ready = button();
			assert.equal(ready, pending, "the same element: it was never unmounted");
			assert.equal(ready.className, pendingClass, "with the same box classes");
			assert.equal(ready.getAttribute("data-detail-dismiss-all"), "ready");
			assert.equal(ready.getAttribute("aria-disabled"), null);
			assert.equal(ready.textContent, "Dismiss all 42");
			await act(async () => {
				ready.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
			});
			assert.equal(calls.length, 1, "a known count dismisses");

			await render(0);
			assert.equal(button(), null, "a known zero has nothing to dismiss");
		} finally {
			await act(async () => root.unmount());
			container.remove();
		}
	},
);

const selectedRows = (page) => [
	...page.container.querySelectorAll(
		'[data-notification-row][aria-selected="true"]',
	),
];
const click = async (node, options = {}) => {
	assert.ok(node, "the control exists");
	await act(async () =>
		node.dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, ...options }),
		),
	);
};

test(
	"the page uses inline Undo for read, unread, dismiss and mark-all without receipts",
	BOUNDED,
	async () => {
		const item = row(1);
		const page = await mount({ state: "all", items: [item] });
		const undo = () =>
			page.container.querySelector("[data-notifications-undo]");
		try {
			assert.ok(await page.settle(() => page.rows().length === 1));
			const before = PAGE.toast.getHistory().length;
			// jsdom has no layout. Assert that the same localized button occupies
			// the slot throughout, only its visibility and interactivity changing.
			const slot = page.container.querySelector(
				"[data-notifications-toolbar-trailing] button.invisible",
			);
			assert.ok(slot?.disabled);
			assert.equal(slot.getAttribute("aria-hidden"), "true");
			const label = slot.textContent;
			for (const read of [true, false]) {
				await click(page.container.querySelector('[data-row-action="read"]'));
				assert.ok(await page.settle(() => item.read === read && undo()));
				assert.ok(undo() === slot, "the existing Undo slot becomes active");
				assert.equal(slot.textContent, label);
				assert.ok(!slot.disabled && !slot.classList.contains("invisible"));
			}
			for (const control of [
				'[data-row-action="dismiss"]',
				"[data-notifications-mark-all]",
			]) {
				await click(page.container.querySelector(control));
				assert.ok(
					await page.settle(() => (item.dismissed || item.read) && undo()),
				);
				undo().focus();
				await click(undo());
				assert.ok(
					await page.settle(() => !undo() && !item.read && !item.dismissed),
				);
				assert.ok(
					document.activeElement ===
						page.container.querySelector('[role="radio"][aria-checked="true"]'),
					"consuming focused Undo returns focus to the active filter",
				);
				assert.ok(
					slot.isConnected &&
						slot.disabled &&
						slot.classList.contains("invisible"),
				);
			}
			assert.equal(PAGE.toast.getHistory().length, before);
		} finally {
			await page.unmount();
		}
	},
);

test("list Undo shortcut keeps focus on the row", BOUNDED, async () => {
	const item = row(1);
	const page = await mount({ state: "all", items: [item] });
	try {
		assert.ok(await page.settle(() => page.rows().length === 1));
		await click(page.container.querySelector('[data-row-action="read"]'));
		assert.ok(
			await page.settle(
				() =>
					item.read &&
					page.container.querySelector("[data-notifications-undo]"),
			),
		);
		const target = page.container.querySelector("[data-notification-row]");
		await act(async () => target.focus());
		const key = new window.KeyboardEvent("keydown", {
			key: "z",
			ctrlKey: true,
			bubbles: true,
			cancelable: true,
		});
		await act(async () => target.dispatchEvent(key));
		assert.ok(key.defaultPrevented);
		assert.ok(await page.settle(() => !item.read));
		assert.ok(document.activeElement === target, "the row still owns focus");
	} finally {
		await page.unmount();
	}
});

test(
	"bulk selection: header starts unchecked, row Shift-click selects a range",
	BOUNDED,
	async () => {
		const page = await mount({ bulk: true, state: "all" });
		try {
			assert.ok(await page.settle(() => page.rows().length === 100));
			const header = page.container.querySelector(
				"[data-notifications-select-all]",
			);
			assert.equal(header.getAttribute("data-state"), "unchecked");
			const rows = [
				...page.container.querySelectorAll("[data-notification-row]"),
			];
			await click(rows[1].querySelector('[role="checkbox"]'));
			assert.equal(header.getAttribute("data-state"), "indeterminate");
			await click(rows[4].querySelector('[role="checkbox"]'), {
				shiftKey: true,
			});
			assert.equal(selectedRows(page).length, 4);
			const toolbar = page.container.querySelector(
				"[data-notifications-toolbar]",
			);
			assert.equal(toolbar.dataset.notificationsToolbar, "selection");
			/* Refresh stays reachable while selecting, as it was in the old header. */
			assert.ok(
				toolbar.contains(
					page.container.querySelector("[data-notifications-refresh]"),
				),
				"refresh is in the selection bar too",
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"R4: Cmd/Ctrl+A follows the real focused control, not a synthetic grid target",
	BOUNDED,
	async () => {
		const page = await mount({
			bulk: true,
			state: "all",
			items: [row(1), row(2)],
		});
		const chord = async (target, modifier) => {
			await act(async () => {
				target.focus();
				target.dispatchEvent(
					new window.KeyboardEvent("keydown", {
						key: "a",
						bubbles: true,
						[modifier]: true,
					}),
				);
			});
		};
		const clear = async () => {
			const button = [...page.container.querySelectorAll("button")].find(
				(node) => node.textContent.includes("Clear selection"),
			);
			if (button) await click(button);
		};
		try {
			assert.ok(await page.settle(() => page.rows().length === 2));
			const header = page.container.querySelector(
				"[data-notifications-select-all]",
			);
			await chord(header, "metaKey");
			assert.equal(selectedRows(page).length, 0, "header is outside the grid");
			assert.equal(document.activeElement, header);

			const rowCheckbox = page.container.querySelector(
				'[data-notification-row] [role="checkbox"]',
			);
			await chord(rowCheckbox, "ctrlKey");
			assert.ok(
				await page.settle(() => selectedRows(page).length === 2),
				"a row checkbox bubbles the chord to its containing grid",
			);

			const bulkControl = page.container.querySelector(
				'[data-notifications-bulk-read="read"]',
			);
			await chord(bulkControl, "metaKey");
			assert.equal(
				selectedRows(page).length,
				2,
				"the bulk bar neither clears nor expands the selection",
			);
			assert.equal(document.activeElement, bulkControl);

			await clear();
			const outside = document.createElement("button");
			document.body.append(outside);
			try {
				await chord(outside, "ctrlKey");
				assert.equal(selectedRows(page).length, 0, "outside focus is inert");
			} finally {
				outside.remove();
			}
		} finally {
			await page.unmount();
		}
	},
);

test(
	"bulk select-all is one snapshot for 650 items, unchecking preserves off-page rows, Undo restores",
	BOUNDED,
	async () => {
		const rows = Array.from({ length: 650 }, (_, i) => row(650 - i));
		const page = await mount({ bulk: true, state: "all", items: rows });
		try {
			assert.ok(await page.settle(() => page.rows().length === 100));
			await click(
				page.container.querySelector("[data-notifications-select-all]"),
			);
			assert.ok(
				await page.settle(() =>
					page.container.textContent.includes("650 selected"),
				),
			);
			assert.equal(selectedRows(page).length, 100);
			await click(
				page.container.querySelector(
					'[data-notification-row] [role="checkbox"]',
				),
			);
			assert.ok(page.container.textContent.includes("649 selected"));
			assert.equal(
				page.container
					.querySelector("[data-notifications-select-all]")
					.getAttribute("data-state"),
				"indeterminate",
			);
			await click(
				page.container.querySelector("[data-notifications-bulk-dismiss]"),
			);
			assert.ok(
				await page.settle(() =>
					document.querySelector("[data-notifications-confirm-view]"),
				),
				JSON.stringify({
					errors: page.errors,
					toolbar: page.container.querySelector("[data-notifications-toolbar]")
						?.textContent,
					dialogs: document.querySelectorAll('[role="dialog"]').length,
					writes: page.fixture.requests.filter(
						(request) => request.op === "notifications.dismiss",
					),
				}),
			);
			await click(document.querySelector("[data-notifications-confirm-view]"));
			assert.ok(
				await page.settle(
					() => rows.filter((row) => row.dismissed).length === 649,
				),
			);
			const writes = page.fixture.requests.filter(
				(request) => request.op === "notifications.dismiss",
			);
			assert.equal(
				writes.length,
				1,
				"one filtered PATCH, never a per-row loop",
			);
			assert.equal(writes[0].target.excludedIds.length, 1);
			assert.ok(await page.settle(() => page.rows().length === 1));
			await act(async () =>
				page.grid().dispatchEvent(
					new window.KeyboardEvent("keydown", {
						key: "z",
						ctrlKey: true,
						bubbles: true,
					}),
				),
			);
			assert.ok(await page.settle(() => rows.every((row) => !row.dismissed)));
			assert.equal(
				page.fixture.requests.filter((request) => request.verb === "undo")
					.length,
				1,
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"R3: a v1 explicit bulk write resets a deep window to page one and drops retained selection",
	BOUNDED,
	async () => {
		const rows = Array.from({ length: 250 }, (_, i) => row(250 - i));
		const page = await mount({ bulk: true, state: "all", items: rows });
		try {
			assert.ok(await page.settle(() => page.rows().length === 100));
			page.instrument();
			await scrollDeep(page, 1);
			assert.equal(page.rows().length, 200);
			assert.ok(page.grid().scrollTop > 0);

			/* Focus and select a row only present in the deep scroll window. */
			const deepRow = [
				...page.container.querySelectorAll("[data-notification-row]"),
			].at(-1);
			await click(deepRow.querySelector('[role="checkbox"]'));
			await act(async () => deepRow.focus());
			assert.equal(selectedRows(page).length, 1);
			assert.ok(page.grid().contains(document.activeElement));

			/* A facts/SSE arrival races the mutation's resetQueries settlement. */
			await act(async () => {
				page.fixture.arrive(row(251));
				await page.client.invalidateQueries({
					queryKey: PAGE.notificationKeys.factsRoot,
				});
			});
			await click(
				page.container.querySelector("[data-notifications-bulk-dismiss]"),
			);
			assert.ok(
				await page.settle(
					() => rows.filter((item) => item.dismissed).length === 1,
				),
			);
			assert.ok(
				await page.settle(() => page.rows().length === 100),
				"the old multi-page window is discarded rather than refetched deep",
			);
			assert.equal(page.grid().scrollTop, 0, "page one starts at the top");
			assert.equal(selectedRows(page).length, 0, "selection is not retained");
			assert.equal(
				page.container.querySelector("[data-notifications-toolbar]").dataset
					.notificationsToolbar,
				"filters",
			);
			assert.equal(
				document.activeElement,
				document.querySelector("[data-notifications-select-all]"),
				"focus returns to a surviving list control",
			);
			assert.equal(
				page.rows()[0],
				"n_row0251",
				"the concurrent arrival is present in the fresh page-one facts",
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"v2: select-all 650 + asks, uncheck one, read with a skipped row settles compactly, Undo reconciles",
	BOUNDED,
	async () => {
		/*
		 * The selection_version 2 path end to end: the preview asks for ask reads, the
		 * mutation carries bounded reconcile_ids, one row changed underneath the frozen
		 * token is SKIPPED by the server (never guessed as flipped), and Undo goes
		 * through `notifications.read` with the same reconcile_ids.
		 */
		const rows = Array.from({ length: 650 }, (_, i) => row(650 - i));
		const waiting = [1, 2].map((index) => ({
			...row(index),
			id: `ask:aaaaaaaaaaa1:v2-${index}`,
			source: "ask",
			priority: "high",
			seq: 0,
			ask: { status: "open" },
		}));
		const page = await mount({
			bulk: true,
			askRead: true,
			state: "all",
			items: rows,
			waiting,
		});
		try {
			assert.ok(await page.settle(() => page.rows().length >= 100));
			await click(
				page.container.querySelector("[data-notifications-select-all]"),
			);
			assert.ok(
				await page.settle(() =>
					page.container.textContent.includes("652 selected"),
				),
			);
			const preview = page.fixture.requests.find((request) => request.preview);
			assert.equal(preview.includeAskReads, true);
			await click(
				page.container.querySelector(
					'[data-notification-row="n_row0650"] [role="checkbox"]',
				),
			);
			assert.ok(page.container.textContent.includes("651 selected"));
			/* Changed after the gesture: the frozen token must skip it, not flip it. */
			const moved = rows.find((item) => item.id === "n_row0010");
			moved.revision += 1;
			const before = PAGE.toast.getHistory().length;
			await click(
				page.container.querySelector('[data-notifications-bulk-read="read"]'),
			);
			assert.ok(
				await page.settle(
					() => rows.filter((item) => item.read).length === 648,
				),
			);
			assert.ok(
				waiting.every((ask) => ask.read),
				"v2 read acknowledges asks",
			);
			assert.equal(page.fixture.counts().waiting_count, 2, "asks not settled");
			assert.equal(moved.read, false, "the skipped row is untouched");
			assert.ok(
				await page.settle(
					() =>
						!page.container.querySelector(
							'[data-notification-row="n_row0649"][data-notification-unread]',
						),
				),
				"the v2 receipt's reconciliation redraws the loaded row read",
			);
			const [partial] = PAGE.toast.getHistory().slice(before);
			assert.equal(
				partial?.action?.label,
				"Undo",
				"a skip keeps the actionable receipt",
			);
			assert.equal(partial.duration, Number.POSITIVE_INFINITY);
			assert.equal(
				page.container.querySelector("[data-notifications-undo]"),
				null,
			);
			const writes = page.fixture.requests.filter(
				(request) => request.op === "notifications.read",
			);
			assert.equal(
				writes.length,
				1,
				"one filtered PATCH, never a per-row loop",
			);
			assert.deepEqual(writes[0].target.excludedIds, ["n_row0650"]);
			assert.ok(writes[0].target.reconcileIds.length <= 500);
			await act(async () =>
				page.grid().dispatchEvent(
					new window.KeyboardEvent("keydown", {
						key: "z",
						ctrlKey: true,
						bubbles: true,
					}),
				),
			);
			assert.ok(
				await page.settle(() =>
					[...rows, ...waiting].every((item) => !item.read),
				),
			);
			const undo = page.fixture.requests.filter(
				(request) => request.verb === "undo",
			);
			assert.equal(undo.length, 1);
			assert.ok(
				!PAGE.toast.getToasts().some(({ id }) => id === partial.id),
				"keyboard Undo also retires the held action",
			);
			assert.equal(undo[0].op, "notifications.read");
			assert.ok(Array.isArray(undo[0].target.reconcileIds));
			/* Rows return from the authoritative reconciliation, drawn unread again. */
			assert.ok(
				await page.settle(() =>
					page.container.querySelector(
						'[data-notification-row="n_row0649"][data-notification-unread]',
					),
				),
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"Cmd+A selects the filtered result, including unloaded matches; old core never silently selects a page",
	BOUNDED,
	async () => {
		const items = Array.from({ length: 650 }, (_, i) => row(650 - i));
		for (let i = 550; i < 650; i++)
			items[i].session = { id: "bbbbbbbbbbb2", title: "Other" };
		const page = await mount({
			bulk: true,
			items,
			path: "/notifications?from=aaaaaaaaaaa1",
		});
		try {
			assert.ok(await page.settle(() => page.rows().length > 0));
			await act(async () =>
				page.grid().dispatchEvent(
					new window.KeyboardEvent("keydown", {
						key: "a",
						metaKey: true,
						bubbles: true,
					}),
				),
			);
			assert.ok(
				await page.settle(() =>
					page.container.textContent.includes("550 selected"),
				),
			);
			const preview = page.fixture.requests.find((request) => request.preview);
			assert.equal(preview.sessionId, "aaaaaaaaaaa1");
		} finally {
			await page.unmount();
		}
		const older = await mount({ bulk: false });
		try {
			assert.ok(await older.settle(() => older.rows().length === 100));
			assert.equal(
				older.container.querySelector("[data-notifications-select-all]")
					.disabled,
				true,
			);
			await act(async () =>
				older.grid().dispatchEvent(
					new window.KeyboardEvent("keydown", {
						key: "a",
						ctrlKey: true,
						bubbles: true,
					}),
				),
			);
			assert.equal(
				older.fixture.requests.filter((request) => request.preview).length,
				0,
			);
			assert.equal(selectedRows(older).length, 0);
		} finally {
			await older.unmount();
		}
	},
);

test(
	"mixed asks require confirmation and review is not settlement; ask-only frozen read is visibly unavailable",
	BOUNDED,
	async () => {
		const waiting = [1, 2].map((index) => ({
			...row(index),
			id: `ask:aaaaaaaaaaa1:question-${index}`,
			source: "ask",
			priority: "high",
			ask: { status: "open" },
		}));
		const page = await mount({
			bulk: true,
			state: "all",
			items: [row(10), row(11), row(12)],
			waiting,
		});
		try {
			assert.ok(await page.settle(() => page.rows().length === 5));
			await click(
				page.container.querySelector("[data-notifications-select-all]"),
			);
			assert.ok(
				await page.settle(() =>
					page.container.textContent.includes("5 selected"),
				),
			);
			assert.equal(
				page.container.querySelector("[data-notifications-asks-stay]").dataset
					.notificationsAsksStay,
				"2",
			);
			assert.match(
				page.container.querySelector('[data-notifications-bulk-read="read"]')
					.textContent,
				/3 updates/,
			);
			await click(
				page.container.querySelector("[data-notifications-bulk-dismiss]"),
			);
			assert.ok(
				await page.settle(() =>
					document.querySelector("[data-notifications-confirm-view]"),
				),
			);
			assert.equal(
				page.fixture.requests.filter(
					(request) => request.op === "notifications.dismiss",
				).length,
				0,
			);
			const review = [
				...document.querySelectorAll('[role="dialog"] button'),
			].find((button) => button.textContent.includes("Review unanswered asks"));
			await click(review);
			assert.ok(await page.settle(() => page.rows().length === 2));
			assert.equal(page.fixture.counts().waiting_count, 2);
			assert.equal(
				page.fixture.requests.filter(
					(request) => request.op === "sessions.answer",
				).length,
				0,
			);
			await click(
				page.container.querySelector("[data-notifications-select-all]"),
			);
			assert.ok(
				await page.settle(() =>
					page.container.textContent.includes("2 selected"),
				),
			);
			assert.equal(
				page.container.querySelector('[data-notifications-bulk-read="read"]')
					.disabled,
				true,
			);
			assert.equal(
				page.container.querySelector('[data-notifications-bulk-read="unread"]')
					.disabled,
				true,
			);
			await click(
				[...page.container.querySelectorAll("button")].find((button) =>
					button.textContent.includes("Clear selection"),
				),
			);
			await click(
				page.container.querySelector(
					'[data-notification-row] [role="checkbox"]',
				),
			);
			assert.equal(
				page.container.querySelector('[data-notifications-bulk-read="read"]')
					.disabled,
				false,
			);
			await click(
				page.container.querySelector('[data-notifications-bulk-read="read"]'),
			);
			assert.ok(await page.settle(() => waiting.some((ask) => ask.read)));
			assert.equal(
				page.fixture.counts().waiting_count,
				2,
				"read never settles an ask",
			);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"R1: the explicit-item dismiss boundary refuses a late ask and reports it skipped",
	BOUNDED,
	async () => {
		/*
		 * Call the mutation boundary directly: the button's earlier dismissPlan cannot
		 * protect a frozen item array when an ask arrives after that render/check.
		 */
		const update = row(1);
		const lateAsk = {
			...row(2),
			id: "ask:aaaaaaaaaaa1:after-check",
			source: "ask",
			priority: "high",
			ask: { status: "open" },
		};
		const page = await mount({ bulk: true, state: "all", items: [update] });
		const container = window.document.createElement("div");
		window.document.body.append(container);
		const root = createRoot(container);
		const actions = { current: null };
		const Harness = () => {
			actions.current = PAGE.useNotificationBulkState();
			return null;
		};
		try {
			await act(async () =>
				root.render(
					h(QueryClientProvider, { client: page.client }, h(Harness)),
				),
			);
			let outcome;
			await act(async () => {
				outcome = await actions.current.applyItems(
					"dismiss",
					[update, lateAsk],
					2,
				);
			});
			const writes = page.fixture.requests.filter(
				(request) => request.op === "notifications.dismiss",
			);
			assert.equal(writes.length, 1);
			assert.deepEqual(
				writes[0].target.items.map((token) => token.id),
				[update.id],
				"a pending ask never reaches notifications.dismiss",
			);
			assert.equal(outcome.skippedAsks, 1, "the local skip stays visible");
			assert.equal(update.dismissed, true);
			assert.equal(lateAsk.dismissed, false);
		} finally {
			await act(async () => root.unmount());
			container.remove();
			await page.unmount();
		}
	},
);

test(
	"small visible dismiss needs no confirmation and partial selection uses sequence-guarded receipt",
	BOUNDED,
	async () => {
		const items = [row(1), row(2), row(3)];
		const page = await mount({ bulk: true, state: "all", items });
		try {
			assert.ok(await page.settle(() => page.rows().length === 3));
			const before = PAGE.toast.getHistory().length;
			await click(
				page.container.querySelector(
					'[data-notification-row] [role="checkbox"]',
				),
			);
			await click(
				page.container.querySelector("[data-notifications-bulk-dismiss]"),
			);
			assert.ok(
				await page.settle(
					() => items.filter((item) => item.dismissed).length === 1,
				),
			);
			assert.equal(
				document.querySelector("[data-notifications-confirm-view]"),
				null,
			);
			const write = page.fixture.requests.find(
				(request) => request.op === "notifications.dismiss",
			);
			assert.equal(write.target.receipt, true);
			assert.equal(write.target.throughSeq, 3);
			assert.equal(write.target.items.length, 1);
			const undo = () =>
				page.container.querySelector("[data-notifications-undo]");
			assert.ok(await page.settle(undo));
			await click(undo());
			assert.ok(
				await page.settle(() => items.every((item) => !item.dismissed)),
			);
			assert.equal(undo(), null);
			assert.equal(PAGE.toast.getHistory().length, before);
		} finally {
			await page.unmount();
		}
	},
);

test(
	"an ask arriving after the frozen gesture is never auto-checked",
	BOUNDED,
	async () => {
		const waiting = [
			{
				...row(1),
				id: "ask:aaaaaaaaaaa1:original",
				source: "ask",
				priority: "high",
				seq: 0,
				ask: { status: "open" },
			},
		];
		const page = await mount({
			bulk: true,
			askRead: true,
			state: "all",
			items: [row(2)],
			waiting,
		});
		try {
			assert.ok(await page.settle(() => page.rows().length === 2));
			await click(
				page.container.querySelector("[data-notifications-select-all]"),
			);
			assert.ok(
				await page.settle(() =>
					page.container.textContent.includes("2 selected"),
				),
			);
			const preview = page.fixture.requests.find((request) => request.preview);
			assert.equal(preview.includeAskReads, true);
			const arriving = {
				...waiting[0],
				id: "ask:aaaaaaaaaaa1:later",
				title: "A later ask",
			};
			await act(async () => {
				page.fixture.arriveAsk(arriving);
				await page.client.invalidateQueries({
					queryKey: PAGE.notificationKeys.factsRoot,
				});
			});
			assert.ok(await page.settle(() => page.rows().length === 3));
			const later = [
				...page.container.querySelectorAll("[data-notification-row]"),
			].find((row) => row.dataset.notificationRow === arriving.id);
			assert.equal(later.getAttribute("aria-selected"), "false");
			const scopeNotice = page.container.querySelector(
				"[data-notifications-new-outside-selection]",
			);
			assert.ok(scopeNotice, "visible late asks get an explicit scope notice");
			assert.match(
				scopeNotice.textContent,
				LATE_ASK_SCOPE_NOTICE,
				"the frozen count's unchecked late ask is explained inline",
			);
			assert.equal(
				later.querySelector('[role="checkbox"]').getAttribute("data-state"),
				"unchecked",
			);
			assert.ok(
				page.container.textContent.includes("2 selected"),
				"bar count remains server snapshot count",
			);
		} finally {
			await page.unmount();
		}
	},
);

/*
 * DESIGN ROUND 1, D3: ON A SURFACE WITH NOTHING ON IT, `Dismiss all` MUST BE
 * GENUINELY INERT, NOT MERELY PAINTED GREY.
 *
 * Two defects met on the "All caught up" page: the control carried the enabled
 * secondary ground beside a correctly-greyed `Mark all read`, and pressing it
 * captured a frozen selection BEFORE noticing the preview answered zero - which
 * `allChecked` then painted as a filled checkbox over an empty list, clearable
 * only by pressing that checkbox again. So this asserts the press is refused at
 * the control AND, by dispatching the event past the disabled semantics
 * directly, that the capture path refuses it too. jsdom still delivers a
 * dispatched event to a disabled button, which is what makes the second half
 * measurable rather than assumed.
 */
test(
	"D3: on an empty surface Dismiss all is disabled, and the press freezes nothing",
	BOUNDED,
	async () => {
		const page = await mount({ bulk: true, items: [] });
		try {
			assert.ok(
				await page.settle(
					() =>
						page.container
							.querySelector("[data-notifications-empty]")
							?.getAttribute("data-notifications-empty") === "caught_up",
				),
				"the empty surface is the caught-up page",
			);
			const dismissAll = page.container.querySelector(
				"[data-notifications-dismiss-all]",
			);
			assert.equal(
				dismissAll.disabled,
				true,
				"nothing to dismiss means the control is disabled, not just grey",
			);
			const selectAll = () =>
				page.container.querySelector("[data-notifications-select-all]");
			assert.equal(selectAll().getAttribute("data-state"), "unchecked");

			/*
			 * THE PHANTOM HALF IS REACHED THROUGH THE HEADER CHECKBOX, which is live on
			 * this surface: `Dismiss all` is disabled, but select-all is not, and it runs
			 * the same capture. The guard that refuses an empty preview is what keeps the
			 * checkbox unchecked - the defect was the capture being frozen before anyone
			 * asked whether it held anything. (A dispatched click on the DISABLED button
			 * proves nothing here: the DOM suppresses it, which is the first half's own
			 * win, so it is asserted as a no-op rather than relied on for the second.)
			 */
			await click(selectAll());
			assert.ok(await page.settle(() => true, 400));
			assert.equal(
				selectAll().getAttribute("data-state"),
				"unchecked",
				"no phantom checked select-all over an empty list",
			);

			/* Past the DOM's own suppression: the handler must still refuse to freeze. */
			await click(dismissAll);
			assert.ok(await page.settle(() => true, 400));

			assert.equal(
				page.container.querySelector("[data-notifications-confirm-view]"),
				null,
				"an empty capture opens no confirmation",
			);
			assert.equal(
				page.container
					.querySelector("[data-notifications-toolbar]")
					.getAttribute("data-notifications-toolbar"),
				"filters",
				"the bar stays in filters mode: no selection was taken",
			);
			assert.equal(
				selectAll().getAttribute("data-state"),
				"unchecked",
				"the empty press leaves the checkbox unchecked",
			);
			assert.deepEqual(
				page.fixture.requests.filter(
					(request) =>
						request.op === "notifications.dismiss" ||
						(request.op === "notifications.read" && !request.preview),
				),
				[],
				"an empty press sends no write",
			);
		} finally {
			await page.unmount();
		}

		/* The other half: a surface with rows must still be pressable. */
		const full = await mount({ bulk: true, items: [row(10), row(11)] });
		try {
			assert.ok(await full.settle(() => full.rows().length === 2));
			assert.equal(
				full.container.querySelector("[data-notifications-dismiss-all]")
					.disabled,
				false,
				"the disabled condition does not spread to a surface with rows",
			);
		} finally {
			await full.unmount();
		}
	},
);

test("default priority filter hides low updates cleanly, surfaces footer + Show all, and keeps footer visible on All caught up", async () => {
	const normalRow = row(20);
	const lowRow1 = { ...row(19), priority: "low", title: "low update 1" };
	const lowRow2 = { ...row(18), priority: "low", title: "low update 2" };

	// 1. Mixed list: normal row visible, 2 low rows hidden behind subtle footer, no Clear filters lit.
	const mixed = await mount({ items: [normalRow, lowRow1, lowRow2] });
	try {
		assert.ok(await mixed.settle(() => mixed.rows().length === 1));
		assert.equal(
			[...mixed.container.querySelectorAll("button")].some((btn) =>
				btn.textContent?.includes("Clear filters"),
			),
			false,
			"default normal_up filter does not show Clear filters",
		);
		const footer = mixed.container.querySelector(
			"[data-notifications-low-hidden]",
		);
		assert.ok(footer, "hidden low-priority footer renders beneath the list");
		assert.ok(
			(footer.textContent ?? "").includes("2 low-priority updates hidden"),
		);
		assert.ok(
			(footer.textContent ?? "").includes("·"),
			"footer renders a quiet dot separator between summary and button (D2)",
		);
		assert.ok(
			footer.className.includes("mx-3"),
			"list-pane footer uses mx-3 to align with 12px group headers (D3)",
		);
		const showAll = mixed.container.querySelector(
			"[data-notifications-low-hidden-show-all]",
		);
		assert.ok(showAll, "inline Show low priority action renders");
		assert.equal(
			showAll.textContent?.trim(),
			"Show low priority",
			"disambiguated from Show all notifications (D1)",
		);
		assert.ok(
			showAll.className.includes("min-h-6") &&
				showAll.className.includes("underline"),
			"footer button meets >=24px target floor and has a resting underline (D2)",
		);
		await act(async () => {
			showAll.dispatchEvent(
				new window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
		});
		assert.ok(
			await mixed.settle(() => mixed.rows().length === 3),
			"clicking Show low priority reveals all low-priority rows",
		);
		assert.equal(
			mixed.container.querySelector("[data-notifications-low-hidden]"),
			null,
			"footer hides once Priority is Any",
		);
		const clearBtn = [...mixed.container.querySelectorAll("button")].find(
			(btn) => btn.textContent?.includes("Clear filters"),
		);
		assert.ok(clearBtn, "switching to Any activates Clear filters");
		await act(async () => {
			clearBtn.dispatchEvent(
				new window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
		});
		assert.ok(
			await mixed.settle(() => mixed.rows().length === 1),
			"Clear filters resets cleanly back to default normal_up",
		);
	} finally {
		await mixed.unmount();
	}

	// 2. Empty All caught up state with only low-priority unread updates: footer STILL appears,
	// and switching to All (readState="all") stays in caught_up (never "No notifications yet")
	// without showing the redundant "Show all notifications" button (D1).
	const lowOnly = await mount({ items: [lowRow1, lowRow2] });
	try {
		assert.ok(
			await lowOnly.settle(
				() =>
					lowOnly.container.querySelector(
						'[data-notifications-empty="caught_up"]',
					) !== null,
			),
			"empty state shows All caught up when unread_count and waiting_unread_count are 0",
		);
		const emptyFooter = lowOnly.container.querySelector(
			"[data-notifications-low-hidden]",
		);
		assert.ok(
			emptyFooter,
			"All caught up still surfaces hidden low-priority updates so the user is never stranded",
		);
		assert.ok(
			emptyFooter.className.includes("px-0") &&
				emptyFooter.className.includes("py-0"),
			"centered empty-state footer avoids double horizontal padding (D3)",
		);
		assert.ok(
			(emptyFooter.textContent ?? "").includes("2 low-priority updates hidden"),
		);
		// Click "Show all notifications" (switches readState to "all" while Priority stays normal_up).
		const showAllNotifsBtn = [
			...lowOnly.container.querySelectorAll("button"),
		].find((btn) => btn.textContent?.trim() === "Show all notifications");
		assert.ok(
			showAllNotifsBtn,
			"Show all notifications renders in Unread mode",
		);
		await act(async () => {
			showAllNotifsBtn.dispatchEvent(
				new window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
		});
		assert.ok(
			await lowOnly.settle(
				() =>
					lowOnly.container.querySelector(
						'[data-notifications-empty="caught_up"]',
					) !== null &&
					![...lowOnly.container.querySelectorAll("button")].some(
						(btn) => btn.textContent?.trim() === "Show all notifications",
					),
			),
			"in All mode with hidden low items, stays caught_up (never 'No notifications yet') and omits redundant Show all notifications button (D1)",
		);
		assert.equal(
			lowOnly.container.querySelector('[data-notifications-empty="none"]'),
			null,
			"never contradicts hidden low updates with 'No notifications yet' (D1)",
		);
		await act(async () => {
			lowOnly.container
				.querySelector("[data-notifications-low-hidden-show-all]")
				.dispatchEvent(
					new window.MouseEvent("click", { bubbles: true, cancelable: true }),
				);
		});
		assert.ok(
			await lowOnly.settle(() => lowOnly.rows().length === 2),
			"Show low priority from empty state reveals the hidden low-priority updates",
		);
	} finally {
		await lowOnly.unmount();
	}

	// 3. Broadest filter ({ kind: "all", priority: "any", from: null }) on a truly empty inbox
	// must render "none" (in All) or "caught_up" (in Unread), NEVER "filtered" (D1).
	const emptyAll = await mount({ items: [lowRow1], state: "all" });
	try {
		assert.ok(
			await emptyAll.settle(
				() =>
					emptyAll.container.querySelector(
						"[data-notifications-low-hidden-show-all]",
					) !== null,
			),
		);
		// Switch priority to Any first so we have the broadest filter active.
		await act(async () => {
			emptyAll.container
				.querySelector("[data-notifications-low-hidden-show-all]")
				.dispatchEvent(
					new window.MouseEvent("click", { bubbles: true, cancelable: true }),
				);
		});
		assert.ok(await emptyAll.settle(() => emptyAll.rows().length === 1));
		// Dismiss the sole low item so the inbox is completely empty under Priority: Any.
		const dismissRowBtn = emptyAll.container.querySelector(
			'button[aria-label="Dismiss"]',
		);
		assert.ok(dismissRowBtn);
		await act(async () => {
			dismissRowBtn.dispatchEvent(
				new window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
		});
		assert.ok(
			await emptyAll.settle(
				() =>
					emptyAll.container.querySelector(
						'[data-notifications-empty="none"]',
					) !== null,
			),
			"empty All view under broadest Priority: Any shows 'No notifications yet', never 'Nothing matches these filters' (D1)",
		);
		assert.equal(
			emptyAll.container.querySelector('[data-notifications-empty="filtered"]'),
			null,
		);
	} finally {
		await emptyAll.unmount();
	}
});

test("M1: serverLowUnreadCount follows high_water across facts vs count and Refresh refetches count", async () => {
	// Scenario A (remote clear): initial count + facts have hw=10, low=5.
	// Refresh returns facts hw=20, low=0 while stale count keeps hw=10, low=5.
	// The footer must clear immediately AND Refresh must also trigger notifications.count.
	let factsState = {
		items: [],
		observed: [],
		waiting: [],
		next_cursor: null,
		unread_count: 0,
		low_unread_count: 5,
		waiting_count: 0,
		waiting_unread_count: 0,
		high_water: 10,
	};
	let countState = {
		unread_count: 0,
		low_unread_count: 5,
		waiting_count: 0,
		waiting_unread_count: 0,
		high_water: 10,
	};
	let countCalls = 0;
	const page = await mount({ items: [] });
	try {
		// Wait for capabilities + initial mount so the toolbar and Refresh button exist.
		assert.ok(
			await page.settle(
				() =>
					page.container.querySelector("[data-notifications-refresh]") !==
						null &&
					!page.container.querySelector("[data-notifications-refresh]")
						.disabled,
			),
			"toolbar and Refresh button mounted",
		);
		const originalRequest = window.api.desktop.request;
		window.api.desktop.request = async (request) => {
			if (request.op === "notifications.list") {
				return { status: 200, body: { result: structuredClone(factsState) } };
			}
			if (request.op === "notifications.count") {
				countCalls += 1;
				return { status: 200, body: { result: structuredClone(countState) } };
			}
			return originalRequest(request);
		};
		const clickRefresh = async () => {
			assert.ok(
				await page.settle(
					() =>
						!page.container.querySelector("[data-notifications-refresh]")
							?.disabled,
				),
				"Refresh button enabled",
			);
			await act(async () => {
				page.container
					.querySelector("[data-notifications-refresh]")
					.dispatchEvent(
						new window.MouseEvent("click", { bubbles: true, cancelable: true }),
					);
			});
		};
		// Trigger initial refresh with hw=10, low=5.
		await clickRefresh();
		assert.ok(
			await page.settle(() =>
				(
					page.container.querySelector("[data-notifications-low-hidden]")
						?.textContent ?? ""
				).includes("5 low-priority updates hidden"),
			),
			"shows 5 hidden low-priority updates at hw=10",
		);
		const callsBeforeRefresh = countCalls;
		// Remote clear: facts jumps to hw=20, low=0 while count stays stale at hw=10, low=5.
		factsState = { ...factsState, low_unread_count: 0, high_water: 20 };
		await clickRefresh();
		assert.ok(
			await page.settle(
				() =>
					page.container.querySelector("[data-notifications-low-hidden]") ===
					null,
			),
			"newer facts high_water (20 > 10) clears hidden-low footer despite stale count (M1)",
		);
		assert.ok(
			countCalls > callsBeforeRefresh,
			"Refresh button also refetches notifications.count alongside facts (M1)",
		);

		// Scenario B (reverse): count advances to hw=30, low=4 while facts stays at hw=20, low=0.
		countState = { ...countState, low_unread_count: 4, high_water: 30 };
		await clickRefresh();
		assert.ok(
			await page.settle(() =>
				(
					page.container.querySelector("[data-notifications-low-hidden]")
						?.textContent ?? ""
				).includes("4 low-priority updates hidden"),
			),
			"newer count high_water (30 > 20) surfaces 4 hidden low-priority updates (M1)",
		);
	} finally {
		await page.unmount();
	}
});

/*
 * OD6 INERT :ACTIVE SUPPRESSION + D1 TOOLBAR HEIGHT LOCK (Wave 1 remediation).
 * `Button variant="ghost"` wears `active:bg-accent-wash active:text-accent`. Native
 * `:disabled` wins over `:active` in Tailwind, but `aria-disabled` is NOT `:disabled`
 * — so every `aria-disabled` ghost control must suppress `:active` alongside `:hover`,
 * or pressing an inert control flashes accent wash and ink. The toolbar also pins
 * `min-h-10` (40px) across filter and selection modes so switching modes causes 0px
 * vertical jump below it.
 */
test(
	"OD6 / D1: inert aria-disabled ghost buttons suppress :active and toolbar locks min-h-10 across modes",
	BOUNDED,
	async () => {
		const tokens = (el) => new Set((el?.className ?? "").split(" "));
		const assertInertGhost = (el, label) => {
			assert.ok(el, `${label} is mounted`);
			assert.equal(
				el.getAttribute("aria-disabled"),
				"true",
				`${label} is inert`,
			);
			const cls = tokens(el);
			assert.ok(cls.has("text-ink-disabled"), `${label} dims text`);
			assert.ok(
				cls.has("hover:bg-transparent") && cls.has("hover:text-ink-disabled"),
				`${label} suppresses :hover`,
			);
			assert.ok(
				cls.has("active:bg-transparent") && cls.has("active:text-ink-disabled"),
				`${label} suppresses :active`,
			);
			assert.ok(
				!cls.has("active:bg-accent-wash") && !cls.has("active:text-accent"),
				`${label} drops ghost :active accent tokens`,
			);
		};

		// 1. Detail pane controls: toggle-read, dismiss, From-card dismiss-all, and orphan-ask dismiss.
		const detailHost = window.document.createElement("div");
		window.document.body.append(detailHost);
		const detailRoot = createRoot(detailHost);
		const detailClient = new QueryClient({
			defaultOptions: {
				queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
				mutations: { retry: false, gcTime: Number.POSITIVE_INFINITY },
			},
		});
		const renderDetail = (item, sessionDismissCount) =>
			act(async () => {
				detailRoot.render(
					h(
						MemoryRouter,
						null,
						h(
							QueryClientProvider,
							{ client: detailClient },
							h(PAGE.NotificationDetail, {
								item,
								detail: undefined,
								loading: false,
								error: false,
								nowMs: NOW,
								narrow: false,
								writesPaused: true,
								sessionDismissCount,
								onClose() {},
								onOpenConversation() {},
								onToggleRead() {},
								onDismiss() {},
								onDismissSession() {},
								onCopyLink() {},
								onOpenProject() {},
								onAsksSettled() {},
							}),
						),
					),
				);
			});
		try {
			await renderDetail(row(7), null);
			assertInertGhost(
				detailHost.querySelector("[data-notification-toggle-read]"),
				"detail Mark read/unread",
			);
			assertInertGhost(
				detailHost.querySelector("[data-notification-dismiss]"),
				"detail Dismiss",
			);
			const fromDismissAll = detailHost.querySelector(
				"[data-detail-dismiss-all]",
			);
			assert.ok(fromDismissAll, "From card Dismiss all is mounted");
			assert.equal(fromDismissAll.getAttribute("aria-disabled"), "true");
			const fromCls = tokens(fromDismissAll);
			for (const required of [
				"aria-disabled:text-ink-disabled",
				"aria-disabled:hover:bg-transparent",
				"aria-disabled:hover:text-ink-disabled",
				"aria-disabled:active:bg-transparent",
				"aria-disabled:active:text-ink-disabled",
			])
				assert.ok(
					fromCls.has(required),
					`From card Dismiss all carries ${required}`,
				);

			const orphanAsk = {
				...row(8),
				id: "ask:aaaaaaaaaaa1:ask_orphan",
				source: "ask",
				conversation_deleted: true,
				ask: { status: "open", question_count: 1 },
			};
			await renderDetail(orphanAsk, 1);
			assertInertGhost(
				detailHost.querySelector("[data-orphan-ask-dismiss]"),
				"orphan ask Dismiss",
			);
		} finally {
			await act(async () => detailRoot.unmount());
			detailHost.remove();
		}

		// 2. Page toolbar controls: selection bar (read/unread/dismiss) + filter bar (mark all read) + min-h-10.
		const liveAsk = {
			...row(10),
			id: "ask:aaaaaaaaaaa1:ask_live",
			source: "ask",
			ask: { status: "open", question_count: 1 },
		};
		const page = await mount({
			items: [row(11)],
			waiting: [liveAsk],
			bulk: true,
		});
		try {
			assert.ok(
				await page.settle(() => page.rows().length === 2),
				"list rendered with one update and one live ask",
			);
			const filterToolbar = page.container.querySelector(
				'[data-notifications-toolbar="filters"]',
			);
			assert.ok(
				tokens(filterToolbar).has("min-h-10"),
				"filter toolbar locks min-h-10",
			);

			// Select only the live ask -> selection bar opens with dismissableCount === 0.
			const askCheckbox = page.container.querySelector(
				'[data-notification-row="ask:aaaaaaaaaaa1:ask_live"] [role="checkbox"]',
			);
			await act(async () => {
				askCheckbox.dispatchEvent(
					new window.MouseEvent("click", { bubbles: true, cancelable: true }),
				);
			});
			const selectionToolbar = page.container.querySelector(
				'[data-notifications-toolbar="selection"]',
			);
			assert.ok(
				tokens(selectionToolbar).has("min-h-10"),
				"selection toolbar locks min-h-10 (0px jump vs filter bar)",
			);
			assertInertGhost(
				page.container.querySelector('[data-notifications-bulk-dismiss="0"]'),
				"selection Dismiss 0 (ask-only)",
			);

			// Force a refresh failure while cached rows stay on screen -> writesPaused === true.
			const originalRequest = window.api.desktop.request;
			window.api.desktop.request = async (request) => {
				if (request.op === "notifications.list")
					return { status: 503, body: { detail: "offline" } };
				return originalRequest(request);
			};
			await act(async () => {
				page.container
					.querySelector("[data-notifications-refresh]")
					.dispatchEvent(
						new window.MouseEvent("click", { bubbles: true, cancelable: true }),
					);
			});
			assert.ok(
				await page.settle(
					() =>
						page.container.querySelector(
							"[data-notifications-refresh-error]",
						) !== null,
				),
				"refresh error banner appears and pauses writes",
			);
			assertInertGhost(
				page.container.querySelector('[data-notifications-bulk-read="read"]'),
				"selection Mark read (writesPaused)",
			);
			assertInertGhost(
				page.container.querySelector('[data-notifications-bulk-read="unread"]'),
				"selection Mark unread (writesPaused)",
			);
			assertInertGhost(
				page.container.querySelector("[data-notifications-bulk-dismiss]"),
				"selection Dismiss (writesPaused)",
			);

			// Clear selection back to filter bar and verify Mark all read under writesPaused.
			const clearBtn = [...page.container.querySelectorAll("button")].find(
				(btn) => btn.textContent?.includes("Esc"),
			);
			assert.ok(clearBtn, "Clear selection button found");
			await act(async () => {
				clearBtn.dispatchEvent(
					new window.MouseEvent("click", { bubbles: true, cancelable: true }),
				);
			});
			assert.ok(
				await page.settle(
					() =>
						page.container.querySelector(
							'[data-notifications-toolbar="filters"]',
						) !== null,
				),
				"returned to filter toolbar",
			);
			assertInertGhost(
				page.container.querySelector("[data-notifications-mark-all]"),
				"toolbar Mark all read (writesPaused)",
			);
		} finally {
			await page.unmount();
		}
	},
);
