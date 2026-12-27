/**
 * Narrow tests for the drawer scene's revised-row wait; no Electron, core or
 * provider launch. Regression for run 44677507218 (PR #2001), where the final
 * "Mark read" pressed a row still drawn at revision 1 and core correctly skipped it
 * as `stale_revision`. See `untilRevisionRendered` in the scene for the full why.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	REVISED_TITLE,
	assertPaneBox,
	click,
	closeFleetDrawerBeforeHandover,
	openDrawerViaHeaderMenu,
	restoreDrawerUnread,
	untilRevisionRendered,
	untilToastsGone,
} from "./notifications-drawer-scene.mjs";

/* A CDP stand-in that answers the probe from a scripted sequence of rendered
 * titles, evaluating the scene's own probe against a minimal DOM. */
function fakeCdp(titles) {
	const probes = [];
	let tick = 0;
	return {
		probes,
		async evaluate(expression) {
			probes.push(expression);
			const title = titles[Math.min(tick++, titles.length - 1)];
			const row = { textContent: title };
			const document = {
				querySelector: (selector) =>
					selector === '[data-drawer-update="n_row"]' ? row : null,
			};
			const CSS = { escape: (value) => value };
			return new Function("document", "CSS", `return ${expression}`)(
				document,
				CSS,
			);
		},
	};
}

/* `until`'s contract with a bounded number of polls instead of wall time. */
const boundedWait = (polls) => async (check, label) => {
	let last;
	for (let index = 0; index < polls; index += 1) {
		last = await check();
		if (last) return last;
	}
	throw new Error(`${label}: timed out (${JSON.stringify(last)})`);
};

const SESSION_READ_TIMEOUT = /foreground session read: timed out/;
const SESSION_READ_SKIPPED = /session read skipped/;
const SESSION_READ_TOKENS = /session read tokens/;
const SETUP_UNREAD_SKIPPED = /unread setup skipped/;

test("drawer setup waits for this visit's confirmed read and restores only its exact revisions", async () => {
	const items = [
		{ id: "n_bbbb", revision: 1 },
		{ id: "n_aaaa", revision: 2 },
	];
	const changed = items.map(({ id }) => id);
	const read = {
		status: 200,
		request: { op: "read", ids: [...items].reverse() },
		receipt: { result: { changed, skipped: [] } },
	};
	const patches = [read];
	const writes = [];
	const result = { changed, skipped: [] };
	const cdp = {
		async evaluate(expression) {
			const request = (body) => {
				writes.push(body);
				return { status: 200, body: { result } };
			};
			return new Function("window", `return ${expression}`)({
				api: { desktop: { request } },
			});
		},
	};
	const restore = () =>
		restoreDrawerUnread(cdp, patches, 1, items, boundedWait(1));
	await assert.rejects(restore, SESSION_READ_TIMEOUT);
	patches.push({
		...read,
		receipt: { result: { changed: ["n_aaaa"], skipped: [{ id: "n_bbbb" }] } },
	});
	await assert.rejects(restore, SESSION_READ_SKIPPED);
	patches[1] = {
		...read,
		request: { op: "read", ids: items.map(({ id }) => ({ id, revision: 1 })) },
	};
	await assert.rejects(restore, SESSION_READ_TOKENS);
	assert.deepEqual(writes, []);
	patches[1] = read;
	await restore();
	assert.deepEqual(writes, [
		{ op: "notifications.read", verb: "unread", target: { items } },
	]);
	result.skipped.push({ id: "n_aaaa", reason: "stale_revision" });
	await assert.rejects(restore, SETUP_UNREAD_SKIPPED);
});

test("waits until the revised revision is drawn, not just any row", async () => {
	const cdp = fakeCdp([
		"Drawer update 11: detailed verification",
		"Drawer update 11: detailed verification",
		REVISED_TITLE,
	]);
	assert.equal(await untilRevisionRendered(cdp, "n_row", boundedWait(5)), true);
	assert.equal(cdp.probes.length, 3);
});

test("a row that stays at its old revision is a timeout, never a press", async () => {
	const cdp = fakeCdp(["Drawer update 11: detailed verification"]);
	await assert.rejects(
		untilRevisionRendered(cdp, "n_row", boundedWait(4)),
		/revised revision rendered: timed out \(false\)/,
	);
});

test("the final Mark read waits for the revised row, after Undo and before the press", () => {
	const source = readFileSync(
		new URL("./notifications-drawer-scene.mjs", import.meta.url),
		"utf8",
	);
	const undo = source.indexOf('surface: "Undo refusal and retry"');
	const wait = source.indexOf("await untilRevisionRendered(cdp, stale.id)");
	const press = source.indexOf(
		'await click(cdp, "[data-drawer-mark-all-read]")',
		wait,
	);
	const empty = source.indexOf('"last unread empty state",', press);
	assert.ok(undo > 0 && wait > undo, "wait must follow the Undo retry");
	assert.ok(press > wait && empty > press, "wait must precede the final press");
	assert.ok(
		source.includes("title=${JSON.stringify(REVISED_TITLE)}"),
		"revise() must write the title the wait looks for",
	);
});

/*
 * The concurrent-dismiss press (runs 44570955816, 44603062498): an undo toast covered
 * the row's ✕, and on the red run the list moved between the measurement and the
 * press, so the press landed on the empty drawer, sent no PATCH, and the lane died
 * 30 s later as `optimistic dismiss: timed out`. The fake below is a tiny stacked
 * DOM that evaluates the scene's OWN probe strings and routes CDP mouse input to
 * whatever element is on top at the pressed point, the way Chromium does.
 */
function fakePage() {
	const nodes = [];
	const node = (tag, data, rect, parent = null) => {
		const el = {
			tagName: tag,
			className: "",
			dataset: data,
			rect: { ...rect },
			parent,
			textContent: data.text ?? "",
			contains(other) {
				for (let at = other; at; at = at.parent) if (at === el) return true;
				return false;
			},
			scrollIntoView() {},
			getBoundingClientRect() {
				const { x, y, width, height } = el.rect;
				return {
					x,
					y,
					width,
					height,
					left: x,
					top: y,
					right: x + width,
					bottom: y + height,
				};
			},
		};
		nodes.push(el);
		return el;
	};
	const drawer = node(
		"DIV",
		{ askDrawer: "session" },
		{ x: 0, y: 0, width: 400, height: 600 },
	);
	const row = node(
		"DIV",
		{ drawerUpdate: "n_c" },
		{ x: 0, y: 500, width: 400, height: 40 },
		drawer,
	);
	const dismiss = node(
		"BUTTON",
		{ rowAction: "dismiss" },
		{ x: 360, y: 508, width: 24, height: 24 },
		row,
	);
	const selectors = new Map([
		['[data-drawer-update="n_c"] [data-row-action="dismiss"]', dismiss],
	]);
	const listeners = new Set();
	const page = {
		nodes,
		dismiss,
		row,
		toast: null,
		pressed: [],
		evaluations: 0,
		/* Hooks a test sets to move the world at a precise CDP step. */
		onEvaluate: null,
		onMove: null,
	};
	const inside = (el, x, y) => {
		const r = el.getBoundingClientRect();
		return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
	};
	const document = {
		querySelector(selector) {
			if (selector === "[data-sonner-toast]") return page.toast;
			return selectors.get(selector) ?? null;
		},
		querySelectorAll(selector) {
			return selector === "[data-sonner-toast]" && page.toast
				? [page.toast]
				: [];
		},
		elementFromPoint(x, y) {
			const live = nodes.filter((el) => el !== page.removedToast);
			for (let i = live.length - 1; i >= 0; i -= 1)
				if (inside(live[i], x, y)) return live[i];
			return null;
		},
	};
	const window = {
		innerWidth: 400,
		innerHeight: 600,
		addEventListener: (type, fn) => type === "pointerdown" && listeners.add(fn),
		removeEventListener: (type, fn) =>
			type === "pointerdown" && listeners.delete(fn),
	};
	page.showToast = () => {
		page.removedToast = null;
		page.toast = node(
			"LI",
			{ sonnerToast: "", text: "Marked 1 read · Undo" },
			{ x: 200, y: 480, width: 200, height: 80 },
		);
	};
	page.hideToast = () => {
		page.removedToast = page.toast;
		page.toast = null;
	};
	page.cdp = {
		async evaluate(expression) {
			page.evaluations += 1;
			page.onEvaluate?.(page.evaluations);
			const CSS = { escape: (value) => value };
			return new Function("document", "window", "CSS", `return ${expression}`)(
				document,
				window,
				CSS,
			);
		},
		async send(method, params) {
			assert.equal(method, "Input.dispatchMouseEvent");
			if (params.type === "mouseMoved") page.onMove?.(params);
			if (params.type !== "mousePressed") return;
			const target = document.elementFromPoint(params.x, params.y);
			page.pressed.push(target);
			for (const fn of [...listeners]) fn({ target });
		},
	};
	return page;
}

const TOAST_TIMEOUT =
	/toast: timed out \(false\) - toasts still drawn: \["Marked 1 read · Undo"\]/;
const PRESS_MISSED =
	/^press missed \[data-drawer-update="n_c"\] \[data-row-action="dismiss"\]: /;
const DISMISS = '[data-drawer-update="n_c"] [data-row-action="dismiss"]';

test("the dismiss waits until the undo toast is gone, on the DOM fact", async () => {
	const page = fakePage();
	page.showToast();
	page.onEvaluate = (n) => n === 3 && page.hideToast();
	assert.equal(await untilToastsGone(page.cdp, "toast", boundedWait(5)), true);
	assert.equal(page.evaluations, 3);
	await click(page.cdp, DISMISS, { hoverMs: 0 });
	assert.deepEqual(page.pressed, [page.dismiss]);
});

test("a toast that never leaves fails naming its text, never pressing under it", async () => {
	const page = fakePage();
	page.showToast();
	await assert.rejects(
		untilToastsGone(page.cdp, "toast", boundedWait(3)),
		TOAST_TIMEOUT,
	);
	assert.deepEqual(page.pressed, []);
});

test("a layout shift between the fresh measurement and the press fails as a missed press", async () => {
	const page = fakePage();
	/* Move the row up by its own height after the armed measurement, before the
	 * press - the red run's shape. The stale point now lies on the empty drawer. */
	page.onMove = () => {
		if (page.evaluations >= 2) {
			page.row.rect.y -= 40;
			page.dismiss.rect.y -= 40;
		}
	};
	await assert.rejects(
		click(page.cdp, DISMISS, { hoverMs: 0 }),
		(error) =>
			PRESS_MISSED.test(error.message) &&
			error.message.includes(
				'reached {"tag":"DIV","cls":"","data":{"askDrawer":"session"}}',
			),
	);
	assert.equal(
		page.pressed.length,
		1,
		"a missed press is reported, never re-pressed",
	);
});

test("the concurrent dismiss waits for the toast before its press", () => {
	const source = readFileSync(
		new URL("./notifications-drawer-scene.mjs", import.meta.url),
		"utf8",
	);
	const wait = source.indexOf(
		'await untilToastsGone(cdp, "undo toast cleared before dismiss")',
	);
	const press = source.indexOf('[data-row-action="dismiss"]`,', wait);
	const optimistic = source.indexOf('"optimistic dismiss",', press);
	assert.ok(
		wait > 0 && press > wait && optimistic > press,
		"toast wait must precede the dismiss press",
	);
});

/*
 * REGRESSION FOR PR #2282 + HOSTED RUN #48826984620:
 *   1. ChatHeader must keep `[data-header-all-asks]` reachable in the `...`
 *      overflow menu whenever `fleetAsksHandler` is provided (even when
 *      `fleetAsksCount === 0` on a live conversation), because `FleetAskDrawer`
 *      hosts the conversation's Updates/Read-history tab.
 *   2. ChatLayout's fleet pinning row (`[data-tour-tag="fleet-pane-row"]`) must
 *      use `overflow-clip` rather than `overflow-hidden` (D8) so `scrollIntoView`
 *      at 200% zoom cannot scroll the pinned overlay out of the viewport.
 */
const HEADER_SHOW_ALL_ASKS_RE =
	/const showFleetAsksItem = Boolean\(fleetAsksHandler\);/;
const FLEET_PANE_ROW_TAG_RE =
	/<div\s+[^>]*data-tour-tag="fleet-pane-row"[^>]*>/;
const OVERHANG_ERR_RE = /must lie fully within the viewport horizontally/;
const SPILL_ERR_RE = /must not spill its own content/;
const FLEET_ROW_SCROLL_ERR_RE = /fleet-pane-row.*must not be scrolled/;
const INNER_ROW_SCROLL_ERR_RE = /inner pane-row must not be scrolled/;
const MISSING_SCRIM_ERR_RE = /must draw the scrim/;
const WRONG_SCRIM_WIDTH_ERR_RE = /scrim covers the pane ROW/;
const SPURIOUS_SCRIM_ERR_RE = /no strip means no scrim/;
const NON_FLUSH_ERR_RE = /must sit flush with its row's inline end/;
const FLEET_COVERED_INERT_ERR_RE = /fleet-covered must be inert/;
const CHAT_COLUMN_INERT_ERR_RE = /chat-column must be inert/;
const MISSING_FLEET_COVERED_ERR_RE = /fleet-covered must be in the receipt/;
const GLASS_OVERLAY_ERR_RE = /must not wear the glass region marker/;
const MENU_ITEM_TIMEOUT_RE = /header all-asks menu item: timed out \(false\)/;
const UPDATES_SELECTED_TIMEOUT_RE =
	/drawer updates tab selected: timed out \(false\)/;
const HANDOVER_CLOSE_TIMEOUT_RE =
	/ask drawer closed before handover: timed out \(false\)/;

test("ChatHeader keeps the overflow All asks item reachable whenever fleetAsksHandler is wired", () => {
	const header = readFileSync(
		new URL(
			"../src/renderer/src/features/chat/components/chat-header.tsx",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(
		header,
		HEADER_SHOW_ALL_ASKS_RE,
		"showFleetAsksItem must not gate on fleetAsksCount > 0 or !sessionId",
	);
	assert.ok(
		header.includes('data-header-all-asks=""'),
		"header overflow menu must retain the [data-header-all-asks] item",
	);
});

test("ChatLayout pins ask-fleet-slot inside an overflow-clip fleet-pane-row", () => {
	const layout = readFileSync(
		new URL(
			"../src/renderer/src/shared/components/common/chat-layout.tsx",
			import.meta.url,
		),
		"utf8",
	);
	const rowTag = layout.match(FLEET_PANE_ROW_TAG_RE);
	assert.ok(
		rowTag,
		'ChatLayout must name the fleet pinning row with data-tour-tag="fleet-pane-row"',
	);
	assert.ok(
		rowTag[0].includes("overflow-clip") &&
			!rowTag[0].includes("overflow-hidden"),
		`fleet-pane-row must use overflow-clip (not overflow-hidden) per D8: ${rowTag[0]}`,
	);
	const rowIndex = layout.indexOf('data-tour-tag="fleet-pane-row"');
	const slotIndex = layout.indexOf('tourTag="ask-fleet-slot"');
	assert.ok(
		rowIndex > 0 && slotIndex > rowIndex,
		"ask-fleet-slot must sit inside fleet-pane-row",
	);
});

/** Build a valid fleet-scope geometry receipt; overrides mutate individual boxes. */
function fleetState({
	dir = "ltr",
	mode = "overlay",
	viewportWidth = 1000,
	rowX = dir === "rtl" ? 0 : 260,
	rowWidth = 740,
	paneWidth = 400,
	rowScrollLeft = 0,
	innerRowScrollLeft = 0,
	drawerGlass = mode === "docked",
	scrimWidth = rowWidth,
	includeScrim = mode === "overlay" && rowWidth - paneWidth > 0.5,
	paneEdgeOffset = 0,
	paneScrollWidth = paneWidth,
	drawerScrollWidth = paneWidth,
	fleetCoveredInert = mode === "overlay",
	chatColumnInert = mode === "overlay",
	includeFleetCovered = true,
	includeChatColumn = true,
} = {}) {
	const paneX =
		(dir === "rtl" ? rowX : rowX + rowWidth - paneWidth) + paneEdgeOffset;
	const bounds = [
		{
			selector: "fleet-pane-row",
			x: rowX,
			y: 0,
			width: rowWidth,
			height: 900,
			scrollWidth: rowWidth,
			clientWidth: rowWidth,
			scrollLeft: rowScrollLeft,
			mode: undefined,
			glass: false,
		},
		{
			selector: "pane-row",
			x: rowX,
			y: 40,
			width: rowWidth,
			height: 860,
			scrollWidth: rowWidth,
			clientWidth: rowWidth,
			scrollLeft: innerRowScrollLeft,
			mode: undefined,
			glass: false,
		},
		{
			selector: "ask-fleet-slot",
			x: paneX,
			y: 0,
			width: paneWidth,
			height: 900,
			scrollWidth: paneScrollWidth,
			clientWidth: paneWidth,
			scrollLeft: 0,
			mode,
			glass: false,
		},
		{
			selector: "fleet",
			x: paneX,
			y: 0,
			width: paneWidth,
			height: 900,
			scrollWidth: drawerScrollWidth,
			clientWidth: paneWidth,
			scrollLeft: 0,
			mode: undefined,
			glass: drawerGlass,
		},
	];
	if (includeScrim) {
		bounds.push({
			selector: "scrim",
			x: rowX,
			y: 0,
			width: scrimWidth,
			height: 900,
			scrollWidth: scrimWidth,
			clientWidth: scrimWidth,
			scrollLeft: 0,
			mode: undefined,
			glass: false,
		});
	}
	const covered = [];
	if (includeFleetCovered)
		covered.push({ tag: "fleet-covered", inert: fleetCoveredInert });
	if (includeChatColumn)
		covered.push({ tag: "chat-column", inert: chatColumnInert });
	return {
		dir,
		viewport: { width: viewportWidth, height: 900 },
		covered,
		bounds,
	};
}

test("assertPaneBox accepts valid fleet overlay and docked receipts in LTR and RTL", () => {
	// LTR overlay with scrim
	assertPaneBox(fleetState({ dir: "ltr", mode: "overlay" }), "fleet-ltr");
	// RTL 200% zoom narrow overlay with scrim (500px viewport, 56px sidebar strip on right)
	assertPaneBox(
		fleetState({
			dir: "rtl",
			mode: "overlay",
			viewportWidth: 500,
			rowX: 0,
			rowWidth: 444,
			paneWidth: 400,
		}),
		"fleet-rtl-narrow",
	);
	// Scrimless full-row overlay when row <= 400px leaves no strip
	assertPaneBox(
		fleetState({
			dir: "rtl",
			mode: "overlay",
			viewportWidth: 456,
			rowX: 0,
			rowWidth: 400,
			paneWidth: 400,
			includeScrim: false,
		}),
		"fleet-rtl-full-row",
	);
	// Docked at 1500px in RTL (glass allowed, covered live, no scrim)
	assertPaneBox(
		fleetState({
			dir: "rtl",
			mode: "docked",
			viewportWidth: 1500,
			rowX: 0,
			rowWidth: 1240,
			paneWidth: 400,
		}),
		"fleet-rtl-docked",
	);
});

test("assertPaneBox rejects fleet geometry, scroll, scrim, flushness, inertness, and glass violations", () => {
	// 1. Horizontal overhang past viewport
	assert.throws(
		() =>
			assertPaneBox(
				fleetState({
					dir: "ltr",
					viewportWidth: 500,
					rowX: 56,
					rowWidth: 444,
					paneWidth: 400,
					paneEdgeOffset: 24,
				}),
				"overhang",
			),
		OVERHANG_ERR_RE,
	);
	// 2. Sideways content spill
	assert.throws(
		() =>
			assertPaneBox(fleetState({ drawerScrollWidth: 420 }), "sideways-spill"),
		SPILL_ERR_RE,
	);
	// 3. Scrolled fleet-pane-row (D8 regression)
	assert.throws(
		() =>
			assertPaneBox(fleetState({ rowScrollLeft: 24 }), "scrolled-fleet-row"),
		FLEET_ROW_SCROLL_ERR_RE,
	);
	// 3b. Scrolled inner pane-row
	assert.throws(
		() =>
			assertPaneBox(
				fleetState({ innerRowScrollLeft: 12 }),
				"scrolled-inner-row",
			),
		INNER_ROW_SCROLL_ERR_RE,
	);
	// 4. Missing scrim when strip > 0.5px
	assert.throws(
		() => assertPaneBox(fleetState({ includeScrim: false }), "missing-scrim"),
		MISSING_SCRIM_ERR_RE,
	);
	// 4b. Wrong scrim width (window instead of row)
	assert.throws(
		() => assertPaneBox(fleetState({ scrimWidth: 1000 }), "wrong-scrim-width"),
		WRONG_SCRIM_WIDTH_ERR_RE,
	);
	// 4c. Spurious scrim when pane fills row
	assert.throws(
		() =>
			assertPaneBox(
				fleetState({
					rowWidth: 400,
					paneWidth: 400,
					includeScrim: true,
					scrimWidth: 400,
				}),
				"spurious-scrim",
			),
		SPURIOUS_SCRIM_ERR_RE,
	);
	// 5. Non-flush inline end (unconditional even without a panel rail)
	assert.throws(
		() =>
			assertPaneBox(
				fleetState({ dir: "ltr", paneEdgeOffset: -12 }),
				"non-flush-ltr",
			),
		NON_FLUSH_ERR_RE,
	);
	assert.throws(
		() =>
			assertPaneBox(
				fleetState({ dir: "rtl", paneEdgeOffset: 12 }),
				"non-flush-rtl",
			),
		NON_FLUSH_ERR_RE,
	);
	// 6. Wrong inertness (overlay must inert both fleet-covered and chat-column; docked must leave both live)
	assert.throws(
		() =>
			assertPaneBox(
				fleetState({ mode: "overlay", fleetCoveredInert: false }),
				"not-inert-fleet",
			),
		FLEET_COVERED_INERT_ERR_RE,
	);
	assert.throws(
		() =>
			assertPaneBox(
				fleetState({ mode: "overlay", chatColumnInert: false }),
				"not-inert-chat",
			),
		CHAT_COLUMN_INERT_ERR_RE,
	);
	assert.throws(
		() =>
			assertPaneBox(
				fleetState({ mode: "docked", chatColumnInert: true }),
				"still-inert-docked",
			),
		CHAT_COLUMN_INERT_ERR_RE,
	);
	assert.throws(
		() =>
			assertPaneBox(
				fleetState({ includeFleetCovered: false }),
				"missing-fleet-covered",
			),
		MISSING_FLEET_COVERED_ERR_RE,
	);
	// 7. Translucent glass ground on overlay drawer
	assert.throws(
		() =>
			assertPaneBox(
				fleetState({ mode: "overlay", drawerGlass: true }),
				"glass-overlay",
			),
		GLASS_OVERLAY_ERR_RE,
	);
});

/** Minimal fake CDP + DOM state machine for `openDrawerViaHeaderMenu`. */
function fakeMenuCdp(initial = {}) {
	const state = {
		headerActions: true,
		menuOpen: false,
		hasAllAsksItem: true,
		drawerOpen: false,
		updatesMounted: false,
		updatesSelected: false,
		...initial,
	};
	const clicks = [];
	const nodeFor = (selector) => {
		for (const part of selector.split(",").map((s) => s.trim())) {
			if (part === "[data-conversation-actions]" && state.headerActions)
				return { getAttribute: () => null };
			if (
				part === '[role="menuitem"][data-header-all-asks]' &&
				state.menuOpen &&
				state.hasAllAsksItem
			)
				return { getAttribute: () => null };
			if (part === "[data-ask-drawer]" && state.drawerOpen)
				return { getAttribute: () => null };
			if (part === '[data-drawer-tab="updates"]' && state.updatesMounted)
				return {
					getAttribute: (name) =>
						name === "aria-selected"
							? state.updatesSelected
								? "true"
								: "false"
							: null,
				};
		}
		return null;
	};
	const cdp = {
		async evaluate(expression) {
			const document = { querySelector: nodeFor };
			return new Function("document", `return ${expression}`)(document);
		},
	};
	const press = async (_cdp, selector) => {
		clicks.push(selector);
		if (selector === "[data-conversation-actions]") state.menuOpen = true;
		else if (selector === '[role="menuitem"][data-header-all-asks]') {
			state.menuOpen = false;
			state.drawerOpen = !state.drawerOpen;
			state.updatesMounted = state.drawerOpen;
			state.updatesSelected = false;
		} else if (selector === '[data-drawer-tab="updates"]') {
			state.updatesSelected = true;
		}
	};
	return { state, clicks, cdp, press };
}

test("openDrawerViaHeaderMenu opens via overflow menu and selects Updates when requested", async () => {
	const { state, clicks, cdp, press } = fakeMenuCdp();
	await openDrawerViaHeaderMenu(cdp, {
		selectUpdates: true,
		wait: boundedWait(4),
		press,
	});
	assert.deepEqual(clicks, [
		"[data-conversation-actions]",
		'[role="menuitem"][data-header-all-asks]',
		'[data-drawer-tab="updates"]',
	]);
	assert.equal(state.drawerOpen, true);
	assert.equal(state.updatesSelected, true);
});

test("openDrawerViaHeaderMenu reopens drawer without clicking Updates when selectUpdates is false", async () => {
	const { state, clicks, cdp, press } = fakeMenuCdp();
	await openDrawerViaHeaderMenu(cdp, {
		selectUpdates: false,
		drawerLabel: "ask drawer reopened docked",
		wait: boundedWait(4),
		press,
	});
	assert.deepEqual(clicks, [
		"[data-conversation-actions]",
		'[role="menuitem"][data-header-all-asks]',
	]);
	assert.equal(state.drawerOpen, true);
	assert.equal(state.updatesSelected, false);
});

test("openDrawerViaHeaderMenu skips menu when Updates tab is already mounted", async () => {
	const { state, clicks, cdp, press } = fakeMenuCdp({
		drawerOpen: true,
		updatesMounted: true,
		updatesSelected: false,
	});
	await openDrawerViaHeaderMenu(cdp, {
		selectUpdates: true,
		wait: boundedWait(4),
		press,
	});
	assert.deepEqual(clicks, ['[data-drawer-tab="updates"]']);
	assert.equal(state.updatesSelected, true);

	// Already selected: zero clicks at all.
	clicks.length = 0;
	await openDrawerViaHeaderMenu(cdp, {
		selectUpdates: true,
		wait: boundedWait(4),
		press,
	});
	assert.deepEqual(clicks, []);
});

test("openDrawerViaHeaderMenu does not toggle closed when drawer is open while Updates hydrates", async () => {
	const { state, clicks, cdp, press } = fakeMenuCdp({
		drawerOpen: true,
		updatesMounted: false,
	});
	let polls = 0;
	const hydratingWait = async (check, label) => {
		for (let i = 0; i < 4; i += 1) {
			polls += 1;
			if (polls === 3) state.updatesMounted = true;
			const value = await check();
			if (value) return value;
		}
		throw new Error(`${label}: timed out`);
	};
	await openDrawerViaHeaderMenu(cdp, {
		selectUpdates: true,
		wait: hydratingWait,
		press,
	});
	assert.deepEqual(clicks, ['[data-drawer-tab="updates"]']);
	assert.equal(state.drawerOpen, true);
	assert.equal(state.updatesSelected, true);
});

test("openDrawerViaHeaderMenu fails loudly when [data-header-all-asks] never mounts", async () => {
	const { clicks, cdp, press } = fakeMenuCdp({ hasAllAsksItem: false });
	await assert.rejects(
		openDrawerViaHeaderMenu(cdp, {
			selectUpdates: true,
			wait: boundedWait(3),
			press,
		}),
		MENU_ITEM_TIMEOUT_RE,
	);
	assert.deepEqual(clicks, ["[data-conversation-actions]"]);
});

test("openDrawerViaHeaderMenu waits for aria-selected=true on Updates tab (menu and already-mounted paths)", async () => {
	// 1. Opening via overflow menu where aria-selected flips asynchronously after the click.
	const menuPath = fakeMenuCdp();
	let postClickPolls = 0;
	const delayedPress = async (cdp, selector) => {
		if (selector === '[data-drawer-tab="updates"]') {
			menuPath.clicks.push(selector);
			// Leave updatesSelected false; it flips on the 3rd poll of the post-click wait.
			return;
		}
		await menuPath.press(cdp, selector);
	};
	const asyncWait = async (check, label) => {
		let last;
		for (let i = 0; i < 5; i += 1) {
			if (label === "drawer updates tab selected") {
				postClickPolls += 1;
				if (postClickPolls === 3) menuPath.state.updatesSelected = true;
			}
			last = await check();
			if (last) return last;
		}
		throw new Error(`${label}: timed out (${JSON.stringify(last)})`);
	};
	await openDrawerViaHeaderMenu(menuPath.cdp, {
		selectUpdates: true,
		wait: asyncWait,
		press: delayedPress,
	});
	assert.deepEqual(menuPath.clicks, [
		"[data-conversation-actions]",
		'[role="menuitem"][data-header-all-asks]',
		'[data-drawer-tab="updates"]',
	]);
	assert.equal(postClickPolls, 3);
	assert.equal(menuPath.state.updatesSelected, true);

	// 2. Already mounted Updates tab: still waits until aria-selected becomes "true".
	const mountedPath = fakeMenuCdp({
		drawerOpen: true,
		updatesMounted: true,
		updatesSelected: false,
	});
	let mountedPolls = 0;
	await openDrawerViaHeaderMenu(mountedPath.cdp, {
		selectUpdates: true,
		wait: async (check, label) => {
			let last;
			for (let i = 0; i < 5; i += 1) {
				if (label === "drawer updates tab selected") {
					mountedPolls += 1;
					if (mountedPolls === 2) mountedPath.state.updatesSelected = true;
				}
				last = await check();
				if (last) return last;
			}
			throw new Error(`${label}: timed out (${JSON.stringify(last)})`);
		},
		press: async (_cdp, selector) => {
			mountedPath.clicks.push(selector);
		},
	});
	assert.deepEqual(mountedPath.clicks, ['[data-drawer-tab="updates"]']);
	assert.equal(mountedPolls, 2);
	assert.equal(mountedPath.state.updatesSelected, true);

	// 3. Fails cleanly if aria-selected never becomes "true".
	const stuck = fakeMenuCdp({
		drawerOpen: true,
		updatesMounted: true,
		updatesSelected: false,
	});
	await assert.rejects(
		openDrawerViaHeaderMenu(stuck.cdp, {
			selectUpdates: true,
			wait: boundedWait(3),
			press: async (_cdp, selector) => {
				stuck.clicks.push(selector);
			},
		}),
		UPDATES_SELECTED_TIMEOUT_RE,
	);
	assert.deepEqual(stuck.clicks, ['[data-drawer-tab="updates"]']);
});

/** Minimal fake CDP + DOM state machine for `closeFleetDrawerBeforeHandover`. */
function fakeHandoverCdp({
	drawerOpen = true,
	closeOnEscape = false,
	closeOnDomClick = false,
	closeAfterPolls = 0,
} = {}) {
	const state = {
		drawerOpen,
		clicks: [],
		keys: [],
		domClicks: 0,
		unmountPolls: 0,
	};
	const cdp = {
		async evaluate(expression) {
			const document = {
				querySelector(selector) {
					if (selector === "[data-ask-drawer]" && state.drawerOpen)
						return { dataset: { askDrawer: "fleet" } };
					if (
						selector === '[data-tour-tag="close-asks-button"]' &&
						state.drawerOpen
					)
						return {
							click() {
								state.domClicks += 1;
								if (closeOnDomClick) state.drawerOpen = false;
							},
						};
					return null;
				},
			};
			return new Function("document", `return ${expression}`)(document);
		},
		async send(method, params) {
			if (method === "Input.dispatchKeyEvent") {
				state.keys.push({ type: params.type, key: params.key });
				if (
					closeOnEscape &&
					params.type === "keyDown" &&
					params.key === "Escape"
				) {
					state.drawerOpen = false;
				}
			}
		},
	};
	const wait = async (check, label) => {
		let last;
		for (let i = 0; i < 4; i += 1) {
			state.unmountPolls += 1;
			if (closeAfterPolls > 0 && state.unmountPolls >= closeAfterPolls) {
				state.drawerOpen = false;
			}
			last = await check();
			if (last) return last;
		}
		throw new Error(`${label}: timed out (${JSON.stringify(last)})`);
	};
	return { state, cdp, wait };
}

test("closeFleetDrawerBeforeHandover is a no-op when no drawer is open", async () => {
	const { state, cdp, wait } = fakeHandoverCdp({ drawerOpen: false });
	const closed = await closeFleetDrawerBeforeHandover(cdp, {
		wait,
		press: async (_cdp, selector) => {
			state.clicks.push(selector);
		},
	});
	assert.equal(closed, false);
	assert.deepEqual(state.clicks, []);
	assert.deepEqual(state.keys, []);
	assert.equal(state.domClicks, 0);
	assert.equal(state.unmountPolls, 0);
});

test("closeFleetDrawerBeforeHandover clicks close-asks-button and waits for unmount", async () => {
	const { state, cdp, wait } = fakeHandoverCdp({
		drawerOpen: true,
		closeAfterPolls: 3,
	});
	const closed = await closeFleetDrawerBeforeHandover(cdp, {
		wait,
		press: async (_cdp, selector) => {
			state.clicks.push(selector);
		},
	});
	assert.equal(closed, true);
	assert.deepEqual(state.clicks, ['[data-tour-tag="close-asks-button"]']);
	assert.deepEqual(state.keys, []);
	assert.equal(state.domClicks, 0);
	assert.equal(state.unmountPolls, 3);
	assert.equal(state.drawerOpen, false);
});

test("closeFleetDrawerBeforeHandover falls back to Escape and direct button click when pointer press throws", async () => {
	// Escape closes drawer -> DOM button click is skipped because button already unmounted.
	const viaEscape = fakeHandoverCdp({
		drawerOpen: true,
		closeOnEscape: true,
	});
	const escapeClosed = await closeFleetDrawerBeforeHandover(viaEscape.cdp, {
		wait: viaEscape.wait,
		press: async () => {
			throw new Error("obstructed during error teardown");
		},
	});
	assert.equal(escapeClosed, true);
	assert.deepEqual(viaEscape.state.keys, [
		{ type: "keyDown", key: "Escape" },
		{ type: "keyUp", key: "Escape" },
	]);
	assert.equal(viaEscape.state.domClicks, 0);
	assert.equal(viaEscape.state.drawerOpen, false);

	// Escape swallowed -> direct DOM click closes drawer and wait confirms unmount.
	const viaDom = fakeHandoverCdp({
		drawerOpen: true,
		closeOnEscape: false,
		closeOnDomClick: true,
	});
	const domClosed = await closeFleetDrawerBeforeHandover(viaDom.cdp, {
		wait: viaDom.wait,
		press: async () => {
			throw new Error("obstructed during error teardown");
		},
	});
	assert.equal(domClosed, true);
	assert.equal(viaDom.state.keys.length, 2);
	assert.equal(viaDom.state.domClicks, 1);
	assert.equal(viaDom.state.drawerOpen, false);

	// Stuck drawer -> times out loudly rather than handing back an open drawer.
	const stuck = fakeHandoverCdp({ drawerOpen: true });
	await assert.rejects(
		closeFleetDrawerBeforeHandover(stuck.cdp, {
			wait: stuck.wait,
			press: async () => {
				throw new Error("obstructed");
			},
		}),
		HANDOVER_CLOSE_TIMEOUT_RE,
	);
});

test("m5 stays below 936px overlay width before closing X and finally closes FleetAskDrawer before handover", () => {
	const source = readFileSync(
		new URL("./notifications-drawer-scene.mjs", import.meta.url),
		"utf8",
	);
	const m5Start = source.indexOf("m5 - THE INERT LIFECYCLE");
	const resize900 = source.indexOf("await zoomTo(1, 900, 900);", m5Start);
	const beforeCloseState = source.indexOf(
		"const beforeClose = await stateOf(cdp);",
		resize900,
	);
	const beforeCloseMode = source.indexOf(
		'activeSlot(beforeClose)?.mode,\n\t\t\t"overlay",',
		beforeCloseState,
	);
	const beforeCloseInert = source.indexOf(
		"const coveredBeforeClose = (beforeClose.covered ?? []).filter(",
		beforeCloseMode,
	);
	const closeClick = source.indexOf(
		`await click(cdp, '[data-tour-tag="close-asks-button"]');`,
		beforeCloseInert,
	);
	const dockedResize = source.indexOf(
		"await zoomTo(1, 1500, 900);",
		closeClick,
	);
	assert.ok(
		m5Start > 0 &&
			resize900 > m5Start &&
			beforeCloseState > resize900 &&
			beforeCloseMode > beforeCloseState &&
			beforeCloseInert > beforeCloseMode &&
			closeClick > beforeCloseInert &&
			dockedResize > closeClick,
		"m5 must resize to 900x900 @ 1x and assert overlay mode + inert===true immediately before clicking close-asks-button",
	);

	const finallyStart = source.indexOf("} finally {", dockedResize);
	const restoreSize = source.indexOf(
		"await zoomTo(1, 1380, 900).catch(() => {});",
		finallyStart,
	);
	const restoreLtr = source.indexOf(
		"document.documentElement.dir === 'ltr'",
		restoreSize,
	);
	const closeHandover = source.indexOf(
		"await closeFleetDrawerBeforeHandover(cdp);",
		restoreLtr,
	);
	const settleReel = source.indexOf(
		"receipt.handover = await settleBackToReel();",
		closeHandover,
	);
	assert.ok(
		finallyStart > 0 &&
			restoreSize > finallyStart &&
			restoreLtr > restoreSize &&
			closeHandover > restoreLtr &&
			settleReel > closeHandover,
		"finally must restore 1380x900 @ 1x + LTR direction and close FleetAskDrawer before settleBackToReel()",
	);
});
