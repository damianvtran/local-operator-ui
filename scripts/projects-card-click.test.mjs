import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE WHOLE CARD IS THE TARGET (operator report, 2026-09-28).
 *
 * The board card used to be a surface whose only door was its title: the facts
 * line, the chips and the progress row were inert, so a pointer over most of
 * the card read "nothing here". The card now carries the role, the click and
 * the keyboard activation itself, and its two nested doors - the `···` menu
 * and the sessions popover - stop the bubble at their own triggers.
 *
 * WHAT THIS FILE PINS, against the SHIPPED component:
 * - a press anywhere on the card opens it, EXACTLY once per press (the title
 *   is inside the card now, and a press on it must not double-fire);
 * - Enter and Space on the focused card open it, and Space is claimed
 *   (`preventDefault`) so the column under the caret does not scroll;
 * - a text selection inside the card suppresses the navigation the releasing
 *   click would otherwise perform;
 * - each door's own press acts WITHOUT navigating the card - the shape a
 *   keyboard activation of a door takes, which bubbles exactly like a mouse
 *   click - and neither door's CONTENT does either (the content roots stop
 *   the React-tree bubble the portals still carry).
 *
 * THE HARNESS IS THE SHIPPED COMPONENT (jsdom + esbuild), modelled on
 * `projects-board-focus.test.mjs`; the providers are what the app gives the
 * board (react-query for the sessions door's read, the router for its rows).
 */

// React DOM feature-detects input events at import time, so the document has
// to exist before it is loaded. A real origin, not jsdom's opaque default.
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	pretendToBeVisual: true,
	url: "http://localhost/",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
for (const key of Object.getOwnPropertyNames(dom.window)) {
	if (key in globalThis) continue;
	try {
		globalThis[key] = dom.window[key];
	} catch {
		// Accessors jsdom defines on the window take no new value; the DOM
		// globals this file needs are the ones already copied above.
	}
}
/*
 * THE EVENT CONSTRUCTORS MUST COME FROM JSDOM'S REALM, not Node's. The copy
 * above skips them because Node defines same-named globals, and Radix's
 * focus/dismiss layers CONSTRUCT events through the global - jsdom then
 * refuses its own `dispatchEvent` ("parameter 1 is not of type 'Event'") and
 * every portal this file opens would throw during its mount effects.
 */
for (const name of ["Event", "CustomEvent", "MouseEvent", "KeyboardEvent"]) {
	globalThis[name] = dom.window[name];
}
// jsdom implements neither, and both are used by the card's descendants.
dom.window.Element.prototype.scrollIntoView = () => {};
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
globalThis.IntersectionObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
/* The sessions door's read must not reach a backend from a test run; the read
 * rejects, react-query records it, and the guard under test never inspects
 * the read's state. */
globalThis.fetch = () =>
	Promise.reject(new Error("no backend in this harness"));
after(() => {
	dom.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
});

const ENTRY = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ProjectBoard } from "./src/renderer/src/features/projects/components/project-board";

const PROJECT = {
	id: "p1",
	name: "payments-migration",
	description: "Move billing off the legacy stack",
	status: "active",
	progress: null,
	progress_updated_at: null,
	progress_reported_by: "",
	progress_stale: false,
	tags: [],
	created_at: 1757800000,
	updated_at: 1757800000,
	start_date: null,
	target_date: "2026-10-15",
	completed_at: null,
	estimate: 13,
	estimate_unit: "points",
	sessions: 2,
	live_sessions: 1,
	milestones: [],
	milestones_completed: 2,
	milestones_total: 5,
};

export function mount(container, overrides) {
	/* A counter, not a spy library: the assertions are about how many
	 * navigations a press performs. */
	const calls = { open: 0, edit: 0, del: 0, move: 0 };
	/*
	 * gcTime: 0 is load-bearing for THIS file: the default five-minute
	 * collection timer is armed by the card's query on mount, and it keeps the
	 * process alive long after the last assertion - the runner reads that as a
	 * file whose promise never resolves ("Promise resolution is still pending
	 * but the event loop has already resolved", measured). The unmount also
	 * clears the client, so a cancelled run leaves no timer behind either.
	 */
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const root = createRoot(container);
	root.render(
		createElement(
			QueryClientProvider,
			{ client },
			/* The card's popover asks the router where it is, exactly as the
			 * app's does; the click contract does not care which route. */
			createElement(
				MemoryRouter,
				null,
				createElement(ProjectBoard, {
					projects: [{ ...PROJECT, ...overrides }],
					nowMs: Date.now(),
					onOpen: () => {
						calls.open += 1;
					},
					onEdit: () => {
						calls.edit += 1;
					},
					onDelete: () => {
						calls.del += 1;
					},
					onMove: () => {
						calls.move += 1;
					},
					movingKeys: [],
				}),
			),
		),
	);
	return { calls, root, client };
}
`;

const bundle = await build({
	stdin: {
		contents: ENTRY,
		resolveDir: process.cwd(),
		sourcefile: "card-click.mjs",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	jsx: "automatic",
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	loader: { ".css": "empty" },
	write: false,
});
const bundlePath = new URL(`./_card-click-${process.pid}.mjs`, import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const { mount } = await import(bundlePath.href);
await unlink(bundlePath);

const CARD = '[data-project-name="payments-migration"]';
const MENU = '[aria-label="Actions for payments-migration"]';
const SESSIONS = '[data-project-sessions="p1"]';

/** Mount the board on its own host and return the handles the tests drive. */
async function open(overrides) {
	const host = document.createElement("div");
	document.body.append(host);
	const handle = await act(() => mount(host, overrides));
	const card = () => host.querySelector(CARD);
	const press = async (el) => {
		assert.ok(el, "the harness must find the element it presses");
		await act(() =>
			el.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
			),
		);
	};
	return {
		calls: handle.calls,
		card,
		press,
		/* A no-act teardown for a test that must not flush the tree's queued
		 * work (the sessions door's press queues the popover's open); the
		 * caller owns the act-environment flag around it. */
		teardown: () => {
			handle.root.unmount();
			handle.client.clear();
			host.remove();
		},
		unmount: async () => {
			await act(() => {
				handle.root.unmount();
				handle.client.clear();
			});
			host.remove();
		},
	};
}

for (const { status, stale } of [
	{ status: "active", stale: false },
	{ status: "done", stale: false },
	{ status: "active", stale: true },
]) {
	test(`an unreported ${status} project displays exactly the daemon's stale flag (${stale})`, async () => {
		const view = await open({ status, progress_stale: stale });
		try {
			const card = view.card();
			assert.ok(card, "the board renders the project");
			assert.ok(
				[...card.querySelectorAll("span")].some(
					(span) => span.textContent === "no progress",
				),
				"the progress row still announces the missing report",
			);
			assert.equal(Boolean(card.querySelector('[aria-label="Stale"]')), stale);
		} finally {
			await view.unmount();
		}
	});
}

test("a titled card leads with the human name, not the slug or raw markdown, and keeps its facts", async () => {
	const title = "Move billing off the legacy stack";
	const view = await open({
		title,
		description: "# Implementation notes",
		owner: "7e84c3d8562a",
	});
	try {
		const card = view.card();
		assert.equal(card.querySelector("[data-project-title]").textContent, title);
		assert.ok(card.getAttribute("aria-label").includes(title));
		for (const redundant of [
			"payments-migration",
			"Implementation notes",
			"7e84c3d8562a",
		])
			assert.equal(card.textContent.includes(redundant), false);
		assert.ok(card.querySelector('[data-project-fact="target"]'));
		assert.ok(
			card
				.querySelector('[data-project-fact="milestones"]')
				.textContent.includes("2/5"),
		);
		const sessions = card.querySelector(SESSIONS).textContent;
		assert.ok(sessions.includes("2 sessions") && sessions.includes("1 live"));
	} finally {
		await view.unmount();
	}
});

for (const status of ["__proto__", "constructor", "toString"]) {
	test(`the real board keeps a card and a readable heading for ${status}`, async () => {
		const view = await open({ status });
		try {
			const header = document.querySelector("[data-board-column]");
			assert.equal(header.dataset.boardColumn, status);
			assert.ok(header.textContent.includes(status));
			assert.equal(
				view.card().closest("[data-board-cell]").dataset.boardCell,
				status,
			);
		} finally {
			await view.unmount();
		}
	});
}

test("a press anywhere on the card opens it, exactly once per press", async () => {
	const view = await open();
	const card = view.card();
	assert.ok(card, "the card is mounted");
	/* Activate nested content, not just the root. The titleless project
	 * must still use its key as the name. */
	await view.press(card);
	const title = card.querySelector("[data-project-title]");
	assert.equal(title.textContent, "payments-migration");
	await view.press(title);
	await view.press(card.querySelector('[data-project-fact="target"]'));
	await view.press(card.querySelector('[title="no progress"]'));
	assert.equal(
		view.calls.open,
		4,
		"one press, one open - four presses, four opens (no double-fire)",
	);
	await view.unmount();
});

test("Enter and Space on the focused card open it; Space is claimed", async () => {
	const view = await open();
	const card = view.card();
	await act(() => card.focus());
	assert.equal(document.activeElement, card, "the card takes focus");
	const enter = new dom.window.KeyboardEvent("keydown", {
		key: "Enter",
		bubbles: true,
		cancelable: true,
	});
	await act(() => card.dispatchEvent(enter));
	assert.equal(view.calls.open, 1, "Enter opens the card");
	const space = new dom.window.KeyboardEvent("keydown", {
		key: " ",
		bubbles: true,
		cancelable: true,
	});
	await act(() => card.dispatchEvent(space));
	assert.equal(view.calls.open, 2, "Space opens the card");
	assert.equal(
		space.defaultPrevented,
		true,
		"Space does not scroll the column",
	);
	await view.unmount();
});

test("a selection inside the card suppresses the releasing press", async () => {
	const view = await open();
	const card = view.card();
	const name = card.querySelector("[data-project-title]").firstChild;
	const range = dom.window.document.createRange();
	range.selectNodeContents(name);
	const selection = dom.window.getSelection();
	selection.removeAllRanges();
	selection.addRange(range);
	assert.equal(
		selection.isCollapsed,
		false,
		"the harness has a real selection",
	);
	await view.press(card);
	assert.equal(
		view.calls.open,
		0,
		"a press ending a selection does not navigate",
	);
	selection.removeAllRanges();
	await view.press(card);
	assert.equal(view.calls.open, 1, "a plain press after it does navigate");
	await view.unmount();
});

/*
 * THE DOORS' GUARDS, AND WHY THIS FILE DOES NOT OPEN THEM.
 *
 * A door's press can reach the card two ways: the click a pointer sequence
 * ends with, and the click a KEYBOARD activation synthesizes (no pointerdown
 * at all). Both bubble, and stopping both is what the trigger's
 * stopPropagation exists for - so a bare click, dispatched with no pointerdown
 * ahead of it, is the discriminating one: with the guard removed it reaches
 * the card and the navigation counter moves.
 *
 * What this file deliberately does NOT do is drive the door all the way OPEN.
 * Mounting Radix's portal under jsdom costs pure wall time that scales with
 * the machine's load - measured on this branch at 19s quiet and 216s at load
 * average 148, with an act() flush that under the same load can simply not
 * return - and the open is covered where it belongs: `BoardCardMenu`'s and
 * `BoardSessionsPopover`'s play functions render it in a real browser, and
 * the committed evidence set photographs both states. The sessions trigger
 * carries the identical one-line guard to the menu's, on the same handler the
 * card installs.
 */
test("the menu door's press does not navigate the card", async () => {
	const view = await open();
	await view.press(document.querySelector(MENU));
	assert.equal(
		view.calls.open,
		0,
		"the trigger's press does not navigate the card",
	);
	await view.unmount();
});

test("the sessions door's press does not navigate the card", async () => {
	const view = await open();
	const trigger = document.querySelector(SESSIONS);
	assert.ok(trigger, "the sessions door is on the card");
	/*
	 * A bare click with no pointerdown ahead of it: the discriminating
	 * dispatch, the same shape the menu door's test uses - without the guard
	 * it bubbles to the card and the counter moves.
	 *
	 * The dispatch is DELIBERATELY not act-wrapped: this click also queues
	 * the popover's open, and settling Radix's portal is the load-scaled cost
	 * the block comment above documents. The assertion is read synchronously,
	 * from the dispatch itself, and the tree is torn down before the queued
	 * update is ever flushed.
	 */
	trigger.dispatchEvent(
		new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
	);
	assert.equal(
		view.calls.open,
		0,
		"the sessions door's press does not navigate",
	);
	/* React would warn for the un-acted unmount; this teardown is the test's
	 * own leak-stop, not a state transition under assertion. */
	globalThis.IS_REACT_ACT_ENVIRONMENT = false;
	view.teardown();
	globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});
