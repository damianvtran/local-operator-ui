import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";
import { MemoryRouter } from "react-router-dom";

/*
 * THE DRAWER'S "SHOW IN CONVERSATION" BUTTON, driven against the SHIPPED
 * transcript.
 *
 * OPERATOR REPORT (2026-11-03): "this show in session button does not work."
 * The chevron-up on an Updates row in the notifications drawer did nothing.
 * Root cause: its handler looked for the flag line with `document.querySelector`
 * and scrolled it. A `notify` call inside a COLLAPSED turn is not mounted (the
 * turn's work is behind a bar), so the lookup found nothing and the press was a
 * silent no-op. The fix routes the press to the transcript's own jump
 * (`jumpTo`: page in, open the bar, land, flash).
 *
 * This mounts the real `DrawerUpdates` beside the real `CanonicalTranscript`,
 * as `chat-content.tsx` does, over a turn that arrives collapsed, and asserts
 * the observable: after one press the notify row is mounted, and the bar that
 * hid it is open. jsdom has no layout, so scroll position is not asserted.
 */
const bootstrapDOM = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = bootstrapDOM;
const originals = new Map();
const rafQueue = [];
const scrollCalls = [];
const observers = new Set();
let hitElement = null;
const shims = {
	window,
	document: window.document,
	HTMLElement: window.HTMLElement,
	Node: window.Node,
	Element: window.Element,
	SVGElement: window.SVGElement,
	MouseEvent: window.MouseEvent,
	KeyboardEvent: window.KeyboardEvent,
	FocusEvent: window.FocusEvent,
	Event: window.Event,
	CustomEvent: window.CustomEvent,
	CSS: { escape: (value) => value },
	HTMLButtonElement: window.HTMLButtonElement,
	HTMLDivElement: window.HTMLDivElement,
	PointerEvent: window.PointerEvent,
	DOMParser: window.DOMParser,
	localStorage: window.localStorage,
	navigator: window.navigator,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback) => {
		rafQueue.push(callback);
		return rafQueue.length;
	},
	cancelAnimationFrame: () => {},
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	/*
	 * jsdom implements neither. The bar's press path mounts the transcript's own
	 * rows, and one of those (the cross-session receipt row) observes mutations -
	 * the same shim every other harness in `scripts/` carries.
	 */
	MutationObserver: window.MutationObserver,
	/*
	 * The focus manager the bar's press path reaches for walks tabbables with
	 * `NodeFilter`; jsdom implements it on the window.
	 */
	NodeFilter: window.NodeFilter,
	HTMLInputElement: window.HTMLInputElement,
	IntersectionObserver: class {
		constructor(callback) {
			this.callback = callback;
			this.elements = new Set();
			observers.add(this);
		}
		observe(element) {
			this.elements.add(element);
		}
		unobserve(element) {
			this.elements.delete(element);
		}
		disconnect() {
			this.elements.clear();
			observers.delete(this);
		}
		takeRecords() {
			return [];
		}
	},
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
for (const [key, value] of Object.entries(shims)) {
	originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
window.matchMedia ??= shims.matchMedia;
/*
 * THE QUEUE ON THE JSDOM WINDOW AS WELL AS ON `globalThis`. The two are not the
 * same object here, and which one a caller reaches for depends on how it was
 * written: the transcript reads the global, while `failed-row-jump.ts` calls
 * `window.requestAnimationFrame` explicitly — and jsdom's own rAF (real, via
 * `pretendToBeVisual`) never fires inside a synchronous test. Without this the
 * failure jump's chain is queued to a frame loop that does not run.
 */
window.requestAnimationFrame = shims.requestAnimationFrame;
window.cancelAnimationFrame = shims.cancelAnimationFrame;
const windowKeyListeners = new Set();
const originalAddEventListener = window.addEventListener.bind(window);
const originalRemoveEventListener = window.removeEventListener.bind(window);
window.addEventListener = (type, listener, options) => {
	if (type === "keydown" && typeof listener === "function")
		windowKeyListeners.add(listener);
	return originalAddEventListener(type, listener, options);
};
window.removeEventListener = (type, listener, options) => {
	if (type === "keydown" && typeof listener === "function")
		windowKeyListeners.delete(listener);
	return originalRemoveEventListener(type, listener, options);
};
// jsdom implements neither; the failure jump uses `scrollIntoView` and the
// disclosure section uses `ResizeObserver` (`shims` above).
window.Element.prototype.scrollIntoView = function scrollIntoView(options) {
	scrollCalls.push({ element: this, options });
};
window.document.hasFocus = () => true;
window.document.elementFromPoint = () => hitElement;
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
after(() => {
	bootstrapDOM.window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

const bundle = await build({
	stdin: {
		contents: [
			'export { applyHistoryPage, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";',
			'export { DrawerUpdates } from "./src/renderer/src/features/notifications/components/drawer-updates";',
			'export { createNotificationFixture } from "./src/renderer/src/features/notifications/notifications-fixture";',
			'export { IN_VIEW_DWELL_MS } from "./src/renderer/src/features/notifications/in-view-read";',
			'export { __resetTurnCollapseOpen } from "./src/renderer/src/shared/store/turn-collapse-open";',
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
	`./_notification-show-in-session-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	applyHistoryPage,
	EMPTY_TRANSCRIPT,
	CanonicalTranscript,
	DrawerUpdates,
	createNotificationFixture,
	IN_VIEW_DWELL_MS,
	__resetTurnCollapseOpen,
} = await import(bundlePath.href);
await unlink(bundlePath);

const SESSION = "aaaaaaaaaaa1";
const NOW = new Date(2026, 10, 3, 12, 42, 0).getTime();
const NOTIFY_CALL = "call-notify";
let sequence = 0;
const entry = (payload) => {
	sequence += 1;
	return {
		id: `entry-${sequence}`,
		ts: new Date(NOW + sequence * 1000).toISOString(),
		type: "message",
		payload,
	};
};
const toolCall = (callId, name, args) =>
	entry({
		kind: "message",
		role: "assistant",
		tool_calls: [{ id: callId, name, arguments: args }],
		stop_reason: "toolUse",
	});
const toolResult = (callId, name, isError = false) =>
	entry({
		kind: "message",
		role: "tool",
		tool_call_id: callId,
		tool_name: name,
		content: [{ text: isError ? "failed" : "ok" }],
		is_error: isError,
	});

/** One completed turn: non-error notify stays pinned inline between two collapsed bash calls. */
const turn = ({ notifyError = false } = {}) => {
	sequence = 0;
	return [
		entry({
			kind: "message",
			role: "user",
			content: [{ text: "Check billing." }],
		}),
		toolCall("call-1", "bash", { command: "pnpm test", i: "Testing" }),
		toolResult("call-1", "bash"),
		toolCall(NOTIFY_CALL, "notify", { title: "QA is blocked", i: "Flagging" }),
		toolResult(NOTIFY_CALL, "notify", notifyError),
		toolCall("call-2", "bash", { command: "pnpm lint", i: "Linting" }),
		toolResult("call-2", "bash"),
		entry({
			kind: "message",
			role: "assistant",
			content: [{ text: "QA is blocked for billing." }],
			stop_reason: "stop",
		}),
	];
};

const item = {
	id: "n_blocked",
	source: "notify",
	priority: "normal",
	title: "QA is still blocked for billing",
	excerpt: "",
	created_at: NOW,
	updated_at: NOW,
	seq: 1,
	revision: 1,
	read: false,
	read_via: null,
	dismissed: false,
	repeat_count: 1,
	anchor_id: NOTIFY_CALL,
	session: { id: SESSION, title: "billing" },
};

const flushFrames = async () => {
	for (let depth = 0; depth < 12 && rafQueue.length > 0; depth += 1) {
		const queued = rafQueue.splice(0);
		await act(async () => {
			for (const callback of queued) callback(0);
		});
	}
};
const settle = async (done, budgetMs = 4_000) => {
	const started = Date.now();
	do {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 15));
		});
		await flushFrames();
		if (done()) return true;
	} while (Date.now() - started < budgetMs);
	return false;
};

const mount = async (
	t,
	{
		itemOverride = item,
		itemsOverride,
		entriesOverride,
		notifyError = false,
		withOuterOwner = false,
	} = {},
) => {
	__resetTurnCollapseOpen();
	scrollCalls.length = 0;
	const seenRequests = [];
	const fixture = createNotificationFixture(
		itemsOverride ?? [itemOverride],
		[],
	);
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
				if (request.op === "notifications.seen") {
					seenRequests.push(request);
					return {
						status: 200,
						body: {
							result: {
								changed: request.items.map((entryItem) => entryItem.id),
								skipped: [],
								unread_count: 0,
								low_unread_count: 0,
								waiting_count: 0,
								waiting_unread_count: 0,
								high_water: 10,
							},
						},
					};
				}
				return (
					fixture.request(request) ?? {
						status: 404,
						body: { detail: `test bridge: ${request.op}` },
					}
				);
			},
		},
	};
	const container = document.createElement("div");
	document.body.appendChild(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const entries = entriesOverride ?? turn({ notifyError });
	const state = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries,
		has_more: false,
		cursor_missing: false,
	});
	const root = createRoot(container);
	t.after(async () => {
		hitElement = null;
		await act(async () => root.unmount());
		container.remove();
	});
	const transcriptNode = h(
		"div",
		{ "data-test-transcript": "" },
		h(CanonicalTranscript, {
			frontend: { session_id: SESSION },
			attachmentScope: undefined,
			transcript: {
				...state,
				records: state.records,
				viewEpoch: undefined,
			},
			openFrame: undefined,
			gate: null,
			waiting: false,
			workingLine: undefined,
			loadingOlder: false,
			onLoadOlder: async () => true,
			containerRef: { current: container },
			isSmallView: false,
			status: "live",
			failure: null,
			awaitingHydration: false,
			onReconnect: () => {},
		}),
	);
	const chatPane = withOuterOwner
		? h(
				"div",
				{ "data-notification-owner": SESSION, "data-test-chat-pane": "" },
				transcriptNode,
				h("textarea", { "data-test-composer": "" }),
			)
		: transcriptNode;
	await act(async () => {
		root.render(
			h(
				MemoryRouter,
				null,
				h(
					QueryClientProvider,
					{ client },
					h(
						"aside",
						{ "data-test-sidebar": "" },
						h("button", { type: "button", "data-test-sidebar-btn": "" }, "Nav"),
					),
					h(DrawerUpdates, { sessionId: SESSION, nowMs: NOW }),
					chatPane,
				),
			),
		);
	});
	await flushFrames();
	return { container, fixture, entries, seenRequests };
};

const showButton = (container) =>
	container.querySelector('button[aria-label="Show in conversation"]');
const notifyRow = (container) =>
	container.querySelector(
		'[data-record-id="tool:call-notify"]:not([data-turn-summary])',
	);
const bar = (container) => container.querySelector("[data-turn-summary]");

test("non-error notify stays pinned inline as a FlagLine while surrounding bash calls collapse, and Show in conversation lands on it", async (t) => {
	const { container } = await mount(t);
	assert.ok(
		await settle(() => showButton(container)),
		"the row's button is drawn",
	);
	assert.ok(
		bar(container),
		"surrounding bash calls still collapse behind bars",
	);
	assert.ok(
		await settle(() => notifyRow(container) !== null),
		"the non-error notify row stays pinned inline without expanding bars",
	);
	assert.ok(
		await settle(
			() =>
				container.querySelector('[data-notification-flag="n_blocked"]') !==
				null,
		),
		"FlagLine mounts immediately inside the pinned notify row",
	);
	await act(async () => {
		showButton(container).dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
	assert.ok(
		await settle(() =>
			notifyRow(container)?.hasAttribute("data-jump-highlight"),
		),
		"Show in conversation lands and highlights the pinned notify row",
	);
});

test("the chevron on an update row still reveals a collapsed tool anchor on first and second press", async (t) => {
	// A failed notify call rolls into its tool group, exercising collapsed reveal.
	const { container } = await mount(t, { notifyError: true });
	assert.ok(await settle(() => showButton(container)));
	assert.ok(bar(container), "the turn arrived collapsed behind a bar");
	assert.equal(
		notifyRow(container),
		null,
		"a failed notify call is collapsed behind the bar",
	);
	const press = async () => {
		await act(async () => {
			showButton(container).dispatchEvent(
				new window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
		});
		return settle(() => notifyRow(container) !== null);
	};
	assert.ok(await press(), "first press opens the bar and reveals the row");
	assert.equal(
		bar(container)?.querySelector("button")?.getAttribute("aria-expanded"),
		"true",
		"the bar that hid it is open",
	);
	await act(async () => {
		bar(container)
			.querySelector("button")
			.dispatchEvent(
				new window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
	});
	assert.ok(
		await settle(() => notifyRow(container) === null),
		"the reader closes the bar",
	);
	assert.ok(
		await press(),
		"the same row's button works again (new request each press)",
	);
});

test("assistant-anchored notifications mount FlagLine on AssistantRow and Show in conversation falls back to the assistant anchor", async (t) => {
	const entries = turn();
	const assistantEntry = entries.at(-1);
	const assistantItem = {
		...item,
		id: "n_assistant_completion",
		title: "Completion summary",
		anchor_id: assistantEntry.id,
	};
	const { container } = await mount(t, {
		entriesOverride: entries,
		itemOverride: assistantItem,
	});
	assert.ok(await settle(() => showButton(container)));
	const flag = await settle(() =>
		container.querySelector(
			'[data-notification-flag="n_assistant_completion"]',
		),
	);
	assert.ok(
		flag,
		"AssistantRow mounts FlagLine when anchor_id matches record.id",
	);
	await act(async () => {
		showButton(container).dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
	assert.ok(
		await settle(() =>
			container
				.querySelector(`[data-record-id="${assistantEntry.id}"]`)
				?.hasAttribute("data-jump-highlight"),
		),
		"Show in conversation falls back from tool:<id> to the assistant entry id",
	);
});

test("lifted [data-notification-owner] encloses transcript and composer without nesting, and typing in composer triggers in-view read while sidebar does not", async (t) => {
	const entries = turn();
	const assistantEntry = entries.at(-1);
	const now = Date.now();
	const notifyItem = {
		...item,
		id: "n_live_notify",
		created_at: now - 5_000,
		updated_at: now - 5_000,
		anchor_id: NOTIFY_CALL,
	};
	const assistantItem = {
		...item,
		id: "n_live_assistant",
		seq: 2,
		created_at: now - 5_000,
		updated_at: now - 5_000,
		title: "Assistant completion",
		anchor_id: assistantEntry.id,
	};
	const { container, seenRequests } = await mount(t, {
		entriesOverride: entries,
		itemsOverride: [notifyItem, assistantItem],
		withOuterOwner: true,
	});
	assert.ok(
		await settle(
			() =>
				container.querySelector('[data-notification-flag="n_live_notify"]') &&
				container.querySelector('[data-notification-flag="n_live_assistant"]'),
		),
		"both pinned notify and AssistantRow flag lines are mounted",
	);
	const owners = container.querySelectorAll("[data-notification-owner]");
	assert.equal(
		owners.length,
		1,
		"FlagLinesProvider reuses the outer [data-notification-owner] without stamping a nested duplicate",
	);
	assert.equal(owners[0].getAttribute("data-test-chat-pane"), "");

	const notifyFlag = container.querySelector(
		'[data-notification-flag="n_live_notify"]',
	);
	const assistantFlag = container.querySelector(
		'[data-notification-flag="n_live_assistant"]',
	);
	for (const el of [notifyFlag, assistantFlag]) {
		el.getBoundingClientRect = () => ({
			left: 10,
			top: 10,
			width: 200,
			height: 20,
			right: 210,
			bottom: 30,
		});
	}
	// Mark both flag lines visible via IntersectionObserver and uncovered via elementFromPoint.
	window.document.elementFromPoint = () => notifyFlag;
	for (const obs of observers) {
		const observed = [];
		if (obs.elements.has(notifyFlag))
			observed.push({ target: notifyFlag, intersectionRatio: 1 });
		if (obs.elements.has(assistantFlag))
			observed.push({ target: assistantFlag, intersectionRatio: 1 });
		if (observed.length > 0) obs.callback(observed);
	}

	const dispatchTrustedKey = (target) => {
		for (const listener of [...windowKeyListeners]) {
			listener({ isTrusted: true, key: "a", target });
		}
	};

	/*
	 * THE DWELL IS DRIVEN, NOT WAITED ON.
	 *
	 * The product holds an input edge for IN_VIEW_DWELL_MS (contract § 6.4 d)
	 * before it posts. This used to sleep a wall-clock 1.15 s and then `settle` up
	 * to 2.5 s for the post, which is two bounds on a clock the test does not own:
	 * the red nightlies (2026-12-09, 2026-12-20) were that `settle` seeing no
	 * request. The cause was in the product's own timer (an early wake read as a
	 * failed dwell and the edge dropped, see `in-view-read.ts`), and a wall-clock
	 * wait cannot tell that from a slow runner. A fake `setTimeout` + `Date` makes
	 * the elapsed time the test's to choose, so both halves are exact: nothing
	 * posts one millisecond short of the dwell, and the post lands at the dwell.
	 * Enabled only now, after the mount, because mounting `settle`s on real timers.
	 */
	assert.ok(
		IN_VIEW_DWELL_MS >= 1_000,
		"the dwell this test drives is the contract's 1 s floor or more, never shortened to make the test pass",
	);
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	// Advance the fake clock inside `act` (the post's cache write is a React
	// update), then let the post's promise chain run: the fixture bridge resolves
	// in microtasks, so a few macrotask turns settle it with no clock involved.
	const advance = (ms) =>
		act(async () => {
			t.mock.timers.tick(ms);
			for (let turn = 0; turn < 20; turn += 1)
				await new Promise((resolve) => setImmediate(resolve));
		});
	try {
		// Input in sidebar (outside [data-notification-owner]) must NOT acknowledge,
		// however long the fake clock runs on afterwards.
		const beforeSidebar = Date.now();
		dispatchTrustedKey(container.querySelector("[data-test-sidebar-btn]"));
		await advance(IN_VIEW_DWELL_MS * 3);
		assert.equal(
			Date.now() - beforeSidebar,
			IN_VIEW_DWELL_MS * 3,
			"the fake clock really ran three dwells past the sidebar key",
		);
		assert.equal(
			seenRequests.length,
			0,
			"keydown in sidebar outside [data-notification-owner] never posts seen",
		);

		// Input in composer (sibling of transcript INSIDE [data-notification-owner]) DOES acknowledge.
		// Return the element matching whichever flag is queried by coordinates.
		notifyFlag.getBoundingClientRect = () => ({
			left: 10,
			top: 10,
			width: 200,
			height: 20,
			right: 210,
			bottom: 30,
		});
		assistantFlag.getBoundingClientRect = () => ({
			left: 10,
			top: 60,
			width: 200,
			height: 20,
			right: 210,
			bottom: 80,
		});
		window.document.elementFromPoint = (_x, y) =>
			y < 40 ? notifyFlag : assistantFlag;

		dispatchTrustedKey(container.querySelector("[data-test-composer]"));
		await advance(IN_VIEW_DWELL_MS - 1);
		assert.equal(
			seenRequests.length,
			0,
			"nothing is posted before the dwell has elapsed (a scroll-past or a half-second glance is not a read)",
		);
		await advance(1);
		assert.equal(
			seenRequests.length,
			1,
			"keydown in composer inside [data-notification-owner] posts notifications.seen once the dwell has elapsed",
		);
	} finally {
		t.mock.timers.reset();
	}
	const postedIds = seenRequests
		.flatMap((req) => req.items.map((entryItem) => entryItem.id))
		.sort();
	assert.deepEqual(
		postedIds,
		["n_live_assistant", "n_live_notify"],
		"both pinned notify and AssistantRow flag lines auto-read from composer engagement",
	);
});

test("standalone FlagLinesProvider without an outer owner sets fallback [data-notification-owner]", async (t) => {
	const { container } = await mount(t, { withOuterOwner: false });
	assert.ok(
		await settle(
			() =>
				container.querySelectorAll("[data-notification-owner]").length === 1,
		),
		"standalone mount still provides a fallback [data-notification-owner] attribute",
	);
	assert.equal(
		container
			.querySelector("[data-notification-owner]")
			.getAttribute("data-notification-owner"),
		SESSION,
	);
});

test("an update with no transcript anchor does nothing, and says nothing wrong", async (t) => {
	const { anchor_id: _anchor, ...withoutAnchor } = item;
	const { container } = await mount(t, {
		itemOverride: withoutAnchor,
		notifyError: true,
	});
	assert.ok(await settle(() => showButton(container)));
	await act(async () => {
		showButton(container).dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
	await settle(() => false, 300);
	assert.ok(bar(container), "the turn stays collapsed");
	assert.equal(notifyRow(container), null);
});
