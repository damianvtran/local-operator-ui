import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE DISMISS CHOOSER'S BEHAVIOUR, DRIVEN THROUGH THE SHIPPED PANEL.
 *
 * `ask-dismiss.test.mjs` pins the wire, the capability gate and the static copy.
 * This file pins what only a mounted card can show - the states UX round 1 measured
 * and design round 1 measured on a frame:
 *
 *  - D1: while the chooser is open it is the only live intent. The action row is
 *    UNMOUNTED, not disabled, so a misclick cannot send the answer the reader had
 *    stepped away from.
 *  - U2: Cancel returns the keyboard to the trigger it re-mounts (the layout effect,
 *    not the handler that measures the trigger before it exists), and a landed
 *    dismissal hands it to the next card's first control, or to the list when no
 *    card is left.
 *  - U3/U6: the pressed reason says what is in flight, and a refusal keeps the
 *    chooser and the chosen reason on screen so the reader does not re-pick.
 *  - U7: Escape inside the chooser closes the chooser, not the drawer above it.
 *  - M1/N1/U1: a settled dismissal names its reason from the wire, draws no answer
 *    frame, and prints the sentence once.
 *
 * The panel's two containers (the session drawer and the fleet pane) are not
 * mounted here; the gate that decides whether `onDismiss` reaches this panel is
 * pinned in `ask-dismiss.test.mjs`. jsdom's `document.activeElement` is the same
 * fact the drawer's own focus moves read; layout and painting are not claimed.
 */

const bootstrap = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
for (const name of [
	"Node",
	"Element",
	"HTMLElement",
	"SVGElement",
	"Event",
	"CustomEvent",
	"KeyboardEvent",
	"MouseEvent",
	"PointerEvent",
	"FocusEvent",
	"InputEvent",
	"DOMRect",
	"DocumentFragment",
	"MutationObserver",
]) {
	if (bootstrap.window[name] !== undefined)
		globalThis[name] = bootstrap.window[name];
}
for (const name of [
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
]) {
	if (typeof bootstrap.window[name] === "function")
		globalThis[name] = bootstrap.window[name].bind(bootstrap.window);
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
bootstrap.window.HTMLCanvasElement.prototype.getContext = () => null;

const { createRoot } = await import("react-dom/client");

const bundle = await build({
	stdin: {
		contents: [
			'export { AskPanel } from "./src/renderer/src/features/chat/components/asks/ask-panel";',
			'export { askQueueView } from "./src/renderer/src/features/chat/ask-queue";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	define: { "import.meta.env": "{}" },
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	loader: { ".css": "empty" },
	jsx: "automatic",
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
});

const bundlePath = new URL("./_ask-dismiss-panel.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const { AskPanel, askQueueView } = await import(bundlePath.href);
await unlink(bundlePath);

const { createElement } = React;
const NOW = 1_700_000_000_000;

const openAsk = (id, overrides = {}) => ({
	ask_id: id,
	created_at: NOW - 60_000,
	expires_at: NOW + 600_000,
	timeout_s: 900,
	urgent: false,
	status: "open",
	delivered: false,
	questions: [
		{
			id: "q1",
			question: "Which environment?",
			options: [{ label: "staging" }],
		},
	],
	...overrides,
});

const panelElement = (asks, extra = {}) =>
	createElement(AskPanel, {
		view: askQueueView({
			asks,
			asks_open: asks.filter((ask) => ask.status === "open").length,
		}),
		nowMs: NOW,
		answering: false,
		drafts: {},
		onDraftChange: () => undefined,
		onAnswer: () => undefined,
		onDecline: () => undefined,
		...extra,
	});

async function mount(element) {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const render = async (next) => {
		await act(async () => root.render(next));
	};
	await render(element);
	return {
		container,
		render,
		async unmount() {
			await act(async () => root.unmount());
			// Flush Radix FocusScope's `setTimeout(..., 0)` unmount cleanup so a
			// menu unmounted while open cannot fire focus restoration into the
			// next test.
			await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
			container.remove();
		},
	};
}

const rowOf = (container, id) =>
	container.querySelector(`[data-lo-ask-row="${id}"]`);
const buttonWithText = (root, text) =>
	[...root.querySelectorAll("button")].find(
		(button) => button.textContent?.trim() === text,
	);
/*
 * THE DOOR IS A MENU NOW (the 2026-11-24 ask-panel consult). `Dismiss…` is an item
 * of `More actions`, so a press is: open the menu from the trigger (Enter, the
 * keyboard route Radix's trigger answers in jsdom, which has no pointer layout),
 * then click the item. The menu portals to the document, not into the card.
 */
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
const moreTrigger = (row) => row.querySelector("[data-lo-ask-more]");
const menuItem = (text) =>
	[...document.querySelectorAll('[role="menuitem"]')].find(
		(node) => node.textContent?.trim() === text,
	);
async function openMore(row) {
	await act(async () => {
		moreTrigger(row).dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
		);
	});
}
async function pressDismiss(row) {
	await openMore(row);
	await act(async () => menuItem("Dismiss…").click());
}
const fire = (node, event) => {
	act(() => {
		node.dispatchEvent(event);
	});
};

test("the chooser is the only live intent, says what is in flight, and survives a refusal", async () => {
	const dismissed = [];
	const asks = [openAsk("a-1"), openAsk("a-2", { ask_id: "a-2" })];
	const rig = await mount(
		panelElement(asks, {
			onDismiss: (ask, reason) => dismissed.push([ask.ask_id, reason]),
		}),
	);
	const row = rowOf(rig.container, "a-1");
	assert.ok(
		buttonWithText(row, "Send answer"),
		"the action row is there before the press",
	);

	await pressDismiss(row);

	// D1: the accent action is not on screen at all while the chooser is open.
	assert.equal(
		buttonWithText(rowOf(rig.container, "a-1"), "Send answer"),
		undefined,
		"the action row gives the chooser its place",
	);
	assert.equal(
		buttonWithText(rowOf(rig.container, "a-2"), "Send answer") !== undefined,
		true,
		"the neighbouring card is untouched",
	);
	// D2/U5: the heading sits on the quiet rung and the notes are the half that yields.
	const heading = [...rowOf(rig.container, "a-1").querySelectorAll("p")].find(
		(node) => node.textContent === "Dismiss this ask",
	);
	assert.equal(heading.className.includes("text-ink-muted"), true);
	assert.equal(heading.className.includes("text-meta"), true);
	const note = rowOf(rig.container, "a-1").querySelector(
		'[data-lo-ask-dismiss-reason="moot"] .truncate',
	);
	assert.ok(note, "the note yields before the controls do");

	const moot = rowOf(rig.container, "a-1").querySelector(
		'[data-lo-ask-dismiss-reason="moot"]',
	);
	fire(moot, new window.MouseEvent("click", { bubbles: true }));
	assert.deepEqual(dismissed, [["a-1", "moot"]]);

	// U3: the request in flight is named on the row that carries it.
	await rig.render(
		panelElement(asks, {
			onDismiss: () => undefined,
			outcomes: { "a-1": { sending: true, refused: null } },
		}),
	);
	const pressed = rowOf(rig.container, "a-1").querySelector(
		'[data-lo-ask-dismiss-reason="moot"]',
	);
	assert.equal(pressed.textContent.includes("Dismissing…"), true);

	// U6: a refusal keeps the chooser and the chosen reason visible, and shows the
	// route's sentence verbatim.
	await rig.render(
		panelElement(asks, {
			onDismiss: () => undefined,
			outcomes: {
				"a-1": {
					sending: false,
					refused: "already answered by desktop.",
					refusedByOwner: true,
				},
			},
		}),
	);
	const afterRefusal = rowOf(rig.container, "a-1");
	assert.equal(
		afterRefusal.textContent.includes("already answered by desktop."),
		true,
	);
	assert.equal(
		afterRefusal.textContent.includes(
			"Couldn't dismiss this ask — nothing was sent.",
		),
		true,
		"the band says what did not happen before the route's reason",
	);
	assert.equal(
		buttonWithText(afterRefusal, "Cancel") !== undefined,
		true,
		"the chooser is still the surface the refusal landed on",
	);
	assert.equal(
		afterRefusal
			.querySelector('[data-lo-ask-dismiss-reason="moot"]')
			.className.includes("bg-sunken"),
		true,
		"the chosen reason is still marked",
	);
	await rig.unmount();
});

test("cancel returns the keyboard to the trigger it re-mounts", async () => {
	const rig = await mount(
		panelElement([openAsk("a-1")], { onDismiss: () => undefined }),
	);
	const row = rowOf(rig.container, "a-1");
	await pressDismiss(row);
	await act(async () => buttonWithText(row, "Cancel").click());
	const trigger = moreTrigger(rowOf(rig.container, "a-1"));
	assert.ok(trigger, "the door's trigger is back");
	assert.equal(document.activeElement, trigger, "focus is back on the door");
	await rig.unmount();
});

/*
 * THE BAND IS THE CARD'S FOOTER, AND DISMISS RIDES IN IT (#1901 band x #1363 trigger).
 *
 * Measured on real 2x Mac frames: the pinned band bleeds the card's whole bottom
 * padding (`-mb-3`), so whatever renders AFTER it starts 4 px under a `z-[1]` plate
 * (card `gap-2` 8 px minus 12 px). The old `self-start` trigger did, and the band
 * painted over its top 4 px and took the clicks there. jsdom does no layout, so the
 * contract is asserted as DOM order and classes: the trigger is inside the band as
 * its trailing quiet action, the answer pair is its own wrapping group, and nothing
 * after the band in the card is (or holds) a control. Without `onDismiss` the band
 * is still the last child, so the guard is not only about this one trigger.
 */
const WHITESPACE = /\s+/;
const CONTROL =
	"button, a[href], input, select, textarea, [tabindex], [role='button']";
const controlsAfter = (band) => {
	const found = [];
	for (let node = band.nextElementSibling; node; node = node.nextElementSibling)
		if (node.matches(CONTROL) || node.querySelector(CONTROL)) found.push(node);
	return found;
};

test("the band keeps one primary and one door, and nothing below the band is a control", async () => {
	const rig = await mount(
		panelElement([openAsk("a-1")], { onDismiss: () => undefined }),
	);
	const row = rig.container.querySelector('[data-lo-ask-row="a-1"]');
	const band = row.querySelector("[data-lo-ask-actions]");
	assert.ok(band, "the pinned band is mounted");
	assert.equal(band.parentElement, row, "the band is still the card's child");
	const trigger = moreTrigger(row);
	assert.ok(trigger, "the door is offered");
	assert.equal(band.contains(trigger), true, "the door lives inside the band");
	/*
	 * ONE PRIMARY, ONE DOOR (2026-11-24 consult): Send answer and `More actions`
	 * share the band's first row; Decline, Confirm and Dismiss… are items BEHIND the
	 * door, not buttons beside it, so the row cannot wrap to a third line at the
	 * drawer's floor. The foot below is still the band's last row.
	 */
	const send = buttonWithText(band, "Send answer");
	assert.ok(send, "send answer is in the band");
	const actionsRow = send.parentElement;
	assert.ok(actionsRow, "the actions have a row");
	assert.equal(
		actionsRow.parentElement,
		band,
		"the row is the band's first child",
	);
	assert.equal(trigger.parentElement, actionsRow, "the door rides with send");
	assert.equal(
		actionsRow.lastElementChild,
		trigger,
		"and is the row's trailing control",
	);
	assert.equal(
		actionsRow.querySelectorAll("button").length,
		2,
		"exactly two controls in the row: Send answer and More actions",
	);
	assert.equal(
		buttonWithText(band, "Decline"),
		undefined,
		"Decline is a menu item, not a row button",
	);
	assert.equal(
		trigger.getAttribute("aria-haspopup"),
		"menu",
		"the door announces a menu",
	);
	assert.ok(
		band.lastElementChild?.hasAttribute("data-lo-ask-foot"),
		"the band's own last row is the foot",
	);
	/* The menu holds the three distinct actions, in the consult's order. */
	await openMore(row);
	assert.equal(trigger.getAttribute("aria-expanded"), "true");
	assert.ok(menuItem("Decline"), "an open ask can be declined");
	assert.ok(menuItem("Dismiss…"), "dismiss is offered with the capability");
	assert.equal(
		menuItem("Confirm and send…"),
		undefined,
		"no confirm item without onConfirm",
	);
	const bandClasses = band.className.split(WHITESPACE);
	/*
	 * THE GROUND IS THE CARD'S AND THE RULE IS A HAIRLINE (design spec S2/D9); the
	 * sticky bleed, the z-index and the bottom padding are unchanged.
	 */
	for (const cls of [
		"flex-col",
		"sticky",
		"bottom-0",
		"z-[1]",
		"-mx-3",
		"-mb-3",
		"pt-2",
		"pb-3",
		"bg-surface",
		"border-t",
		"border-hairline",
	])
		assert.ok(bandClasses.includes(cls), `band keeps ${cls}`);
	for (const cls of ["bg-elevated", "-mt-2"])
		assert.equal(
			bandClasses.includes(cls),
			false,
			`the band no longer wears ${cls}`,
		);
	assert.equal(
		band.nextElementSibling,
		null,
		"the band is the card's last child: its full bottom bleed covers nothing",
	);
	assert.deepEqual(
		controlsAfter(band),
		[],
		"no control renders where the band overlaps it",
	);
	assert.equal(
		row.querySelectorAll("button").length,
		[...row.querySelectorAll("button")].filter(
			(b) => band.contains(b) || b.compareDocumentPosition(band) & 4,
		).length,
		"every button in the card sits in or above the band",
	);
	await act(async () => {
		document.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
	});
	await rig.unmount();

	/* Without onDismiss the door still holds Decline, and Dismiss… is not offered. */
	const plain = await mount(panelElement([openAsk("a-1")]));
	const plainRow = rowOf(plain.container, "a-1");
	const plainBand = plainRow.querySelector("[data-lo-ask-actions]");
	await openMore(plainRow);
	assert.ok(menuItem("Decline"), "decline is still behind the door");
	assert.equal(
		menuItem("Dismiss…"),
		undefined,
		"no dismiss without the capability",
	);
	assert.deepEqual(
		controlsAfter(plainBand),
		[],
		"still nothing under the band",
	);
	await plain.unmount();
});

test("More actions holds Confirm and send… only where a surface wires onConfirm, and the trigger carries the wait", async () => {
	const confirmed = [];
	const asks = [openAsk("a-1")];
	const drafts = { "a-1": { q1: ["staging"] } };
	const plain = await mount(panelElement(asks, { drafts }));
	await openMore(rowOf(plain.container, "a-1"));
	assert.equal(
		menuItem("Confirm and send…"),
		undefined,
		"no confirm item without onConfirm",
	);
	await plain.unmount();

	const rig = await mount(
		panelElement(asks, {
			drafts,
			onConfirm: (ask, answers, change) =>
				confirmed.push([ask.ask_id, answers, change]),
		}),
	);
	const row = rowOf(rig.container, "a-1");
	await openMore(row);
	const item = menuItem("Confirm and send…");
	assert.ok(item, "the confirm item is offered with onConfirm");
	assert.equal(item.hasAttribute("data-disabled"), false, "a ready draft");
	assert.equal(
		row.textContent.includes(
			"Only a confirmed answer counts as your approval for deleting or moving files.",
		),
		true,
		"the hint that says Send answer is not approval stays on the card",
	);
	await act(async () => item.click());
	assert.deepEqual(confirmed, [["a-1", { q1: ["staging"] }, false]]);

	/* While main's sheet is up the trigger says so, in the trigger's own place. */
	await rig.render(
		panelElement(asks, { drafts, answering: true, onConfirm: () => undefined }),
	);
	const trigger = moreTrigger(rowOf(rig.container, "a-1"));
	const waiting = [...trigger.querySelectorAll("span")].find(
		(node) => node.textContent === "Confirming…",
	);
	assert.ok(waiting, "the in-flight word lives in the trigger");
	assert.notEqual(waiting.getAttribute("aria-hidden"), "true");
	await rig.unmount();
});

const remoteHint =
	"You can send a reply to the agent from this device, but it won’t count as approval to delete or move files.";
// Publish placement independently of the ask payload, without opening the
// app's backend or canonical store from this standalone card fixture.
const fixtureLocalities = new Map();
const fixturePlacementListeners = new Set();
const fixtureApprovalPlacement = {
	isRemote: (sessionId) => fixtureLocalities.get(sessionId) === "remote",
	subscribe(onChange) {
		fixturePlacementListeners.add(onChange);
		return () => fixturePlacementListeners.delete(onChange);
	},
};
const publishAskPlacement = (sessionId, locality) => {
	if (locality === null) fixtureLocalities.delete(sessionId);
	else fixtureLocalities.set(sessionId, locality);
	for (const onChange of fixturePlacementListeners) onChange();
};
const setAskPlacement = (sessionId, locality) =>
	act(async () => publishAskPlacement(sessionId, locality));

const confirmChangeButton = (row) =>
	[...row.querySelectorAll("button")].find((button) =>
		button.textContent.includes("Confirm change…"),
	);

function assertRemoteHint(button) {
	const hint = document.getElementById(button.getAttribute("aria-describedby"));
	assert.equal(hint?.textContent, remoteHint);
	assert.ok(
		hint.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING,
	);
}

test("late peer placement withdraws Confirm without changing ordinary Send, Decline or Dismiss", async () => {
	const id = "a-remote";
	const sessionId = "fixture-peer-session";
	const asks = [openAsk(id)];
	const sent = [];
	const confirmed = [];
	const props = {
		approvalSessionIdOf: () => sessionId,
		approvalPlacement: fixtureApprovalPlacement,
		drafts: { [id]: { q1: ["staging"] } },
		onAnswer: (ask, answers) => sent.push([ask.ask_id, answers]),
		onConfirm: (...args) => confirmed.push(args),
		onDismiss: () => undefined,
	};
	const rig = await mount(panelElement(asks, props));
	try {
		const row = rowOf(rig.container, id);
		const trigger = moreTrigger(row);
		await openMore(row);
		assert.ok(menuItem("Confirm and send…"), "unknown still offers Confirm");
		await setAskPlacement(sessionId, "remote");
		assert.equal(trigger.getAttribute("aria-expanded"), "false");
		// Radix FocusScope restores focus to the trigger inside a
		// `setTimeout(..., 0)` unmount callback; React's `act()` flushes via
		// `setImmediate`, which can beat that timer under Node 22. Flush the
		// macrotask first, and compare by identity in `assert.ok` so any future
		// focus mismatch fails cheaply instead of making Node 22's
		// `assert.equal` inspect React-attached JSDOM nodes into a multi-GB OOM.
		await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
		assert.ok(
			document.activeElement === trigger,
			`expected focus to return to the More actions trigger, got ${document.activeElement?.tagName ?? "null"}`,
		);
		const send = buttonWithText(row, "Send answer");
		assertRemoteHint(send);
		assert.equal(row.textContent.includes("Only a confirmed answer"), false);
		await openMore(row);
		assert.equal(menuItem("Confirm and send…"), undefined);
		assert.ok(menuItem("Decline"));
		assert.ok(menuItem("Dismiss…"));
		await act(async () => {
			menuItem("Decline").dispatchEvent(
				new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			);
		});
		await act(async () => send.click());
		assert.deepEqual(sent, [[id, { q1: ["staging"] }]]);
		assert.deepEqual(confirmed, []);

		const renderOutcome = (outcome) =>
			rig.render(panelElement(asks, { ...props, outcomes: { [id]: outcome } }));
		await renderOutcome({ sending: true, refused: null });
		assert.equal(send.disabled, true);
		assert.ok(row.querySelector("[data-lo-ask-sending]"));
		assertRemoteHint(send);
		await renderOutcome({ sending: false, refused: "Fixture request failed." });
		assert.equal(
			row.querySelector("[data-lo-ask-refused]").textContent,
			"Fixture request failed.",
		);
		assert.equal(send.disabled, false);
		assertRemoteHint(send);
		await rig.render(
			panelElement(
				[
					openAsk(id, {
						status: "answered",
						delivered: true,
						answers: { q1: ["staging"] },
					}),
				],
				props,
			),
		);
		assert.equal(buttonWithText(rig.container, "Send answer"), undefined);
		assert.equal(rig.container.textContent.includes(remoteHint), false);
	} finally {
		await rig.unmount();
		await setAskPlacement(sessionId, null);
	}
});

test("a stale Confirm item re-reads placement on press", async () => {
	const id = "a-stale-confirm";
	const sessionId = "fixture-stale-confirm-session";
	const confirmed = [];
	const rig = await mount(
		panelElement([openAsk(id)], {
			approvalSessionIdOf: () => sessionId,
			approvalPlacement: fixtureApprovalPlacement,
			drafts: { [id]: { q1: ["staging"] } },
			onConfirm: (...args) => confirmed.push(args),
		}),
	);
	try {
		const row = rowOf(rig.container, id);
		await openMore(row);
		const item = menuItem("Confirm and send…");
		assert.ok(item);
		await act(async () => {
			publishAskPlacement(sessionId, "remote");
			// Still the old DOM: press before React commits the subscriber update.
			assert.equal(menuItem("Confirm and send…"), item);
			item.click();
		});
		assert.deepEqual(confirmed, []);
		assertRemoteHint(buttonWithText(row, "Send answer"));
	} finally {
		await rig.unmount();
		await setAskPlacement(sessionId, null);
	}
});

test("remote placement replaces Confirm change with the ordinary update disclosure", async () => {
	const id = "a-change-remote";
	const sessionId = "fixture-moving-session";
	const asks = [
		openAsk(id, {
			status: "answered",
			answered_at: NOW - 500,
			answered_by: { surface: "desktop" },
			answers: { q1: ["production"] },
		}),
	];
	const revised = [];
	const rig = await mount(
		panelElement(asks, {
			approvalSessionIdOf: () => sessionId,
			approvalPlacement: fixtureApprovalPlacement,
			onConfirm: () => assert.fail("no native confirm from a remote row"),
			onRevise: (ask, answers) => revised.push([ask.ask_id, answers]),
		}),
	);
	try {
		const row = rowOf(rig.container, id);
		await setAskPlacement(sessionId, "local");
		await act(async () => buttonWithText(row, "Change answer").click());
		const confirmChange = () => confirmChangeButton(row);
		const confirm = confirmChange();
		assert.ok(confirm);
		confirm.focus();
		assert.equal(document.activeElement, confirm);
		await setAskPlacement(sessionId, "remote");
		assert.equal(confirmChange(), undefined);
		assert.equal(row.textContent.includes("unconfirmed"), false);
		const update = buttonWithText(row, "Update answer");
		assert.equal(update.disabled, false);
		assert.ok(
			document.activeElement === update,
			"focus follows to Update answer",
		);
		assertRemoteHint(update);
		await act(async () => row.querySelector('[role="radio"]').click());
		await act(async () => update.click());
		assert.deepEqual(revised, [[id, { q1: ["staging"] }]]);
		await setAskPlacement(sessionId, "local");
		assert.ok(confirmChange());
		assert.equal(update.hasAttribute("aria-describedby"), false);

		const option = row.querySelector('[role="radio"]');
		option.focus();
		await setAskPlacement(sessionId, "remote");
		assert.equal(confirmChange(), undefined);
		assert.equal(document.activeElement, option, "don't steal unrelated focus");
	} finally {
		await rig.unmount();
		await setAskPlacement(sessionId, null);
	}
});

test("late remote placement keeps focus inside the change form when Update is disabled", async () => {
	const id = "a-change-busy";
	const remoteId = "fixture-peer-session";
	const asks = [
		openAsk(id, {
			status: "answered",
			answered_at: NOW - 500,
			answered_by: { surface: "desktop" },
			answers: { q1: ["staging"] },
		}),
	];
	const props = {
		approvalSessionIdOf: () => "fixture-unsettled-session",
		approvalPlacement: fixtureApprovalPlacement,
		onConfirm: () => assert.fail("confirmation must not be submitted"),
		onRevise: () => assert.fail("focus must not send an update"),
	};
	await setAskPlacement(remoteId, "remote");
	const rig = await mount(panelElement(asks, props));
	try {
		const row = rowOf(rig.container, id);
		await act(async () => buttonWithText(row, "Change answer").click());
		const confirm = confirmChangeButton(row);
		assert.ok(confirm);
		confirm.focus();
		assert.equal(document.activeElement, confirm);

		// Compose the fresh placement with a send in flight in a single commit.
		await rig.render(
			panelElement(asks, {
				...props,
				approvalSessionIdOf: () => remoteId,
				outcomes: { [id]: { sending: true, refused: null } },
			}),
		);
		assert.equal(confirmChangeButton(row), undefined);
		const update = buttonWithText(row, "Update answer");
		assert.equal(update.disabled, true);
		assert.ok(
			document.activeElement === update.parentElement,
			"a busy change form keeps focus on its own action band",
		);
	} finally {
		await rig.unmount();
		await setAskPlacement(remoteId, null);
	}
});

test("escape closes the chooser and nothing above it", async () => {
	const rig = await mount(
		panelElement([openAsk("a-1")], { onDismiss: () => undefined }),
	);
	const row = rowOf(rig.container, "a-1");
	await pressDismiss(row);
	const reason = rowOf(rig.container, "a-1").querySelector(
		'[data-lo-ask-dismiss-reason="moot"]',
	);
	assert.equal(document.activeElement, reason, "the chooser took the keyboard");
	const escapeKey = new window.KeyboardEvent("keydown", {
		key: "Escape",
		bubbles: true,
		cancelable: true,
	});
	fire(reason, escapeKey);
	assert.equal(escapeKey.defaultPrevented, true, "the chooser claimed the key");
	const after = rowOf(rig.container, "a-1");
	assert.equal(
		buttonWithText(after, "Cancel"),
		undefined,
		"the chooser closed",
	);
	assert.equal(
		document.activeElement,
		moreTrigger(after),
		"and the door has the keyboard",
	);
	await rig.unmount();
});

test("a landed dismissal hands the keyboard to the next card, or to the list", async () => {
	const asks = [openAsk("a-1"), openAsk("a-2", { ask_id: "a-2" })];
	const rig = await mount(panelElement(asks, { onDismiss: () => undefined }));
	await pressDismiss(rowOf(rig.container, "a-1"));
	await act(async () =>
		rowOf(rig.container, "a-1")
			.querySelector('[data-lo-ask-dismiss-reason="moot"]')
			.click(),
	);
	// The row leaves the frame the wire publishes next.
	await rig.render(
		panelElement([asks[1]], {
			onDismiss: () => undefined,
			outcomes: {
				"a-1": { sending: false, refused: null, dismissed: "moot" },
			},
		}),
	);
	const next = rowOf(rig.container, "a-2");
	assert.equal(
		next.contains(document.activeElement),
		true,
		"focus moved to the card that took the slot",
	);
	assert.equal(document.activeElement.tagName, "BUTTON");

	/*
	 * The last card: the composer takes it, not the list. The list is the element the
	 * drawer's #864 auto-close removes in the NEXT commit (QA round 2, Q-1), so landing
	 * there loses the keyboard to BODY one frame later - which is what the reader saw.
	 */
	const composer = document.createElement("textarea");
	composer.setAttribute("aria-label", "Message");
	document.body.append(composer);
	await pressDismiss(rowOf(rig.container, "a-2"));
	await act(async () =>
		rowOf(rig.container, "a-2")
			.querySelector('[data-lo-ask-dismiss-reason="moot"]')
			.click(),
	);
	await rig.render(
		panelElement([], {
			onDismiss: () => undefined,
			outcomes: {
				"a-1": { sending: false, refused: null, dismissed: "moot" },
				"a-2": { sending: false, refused: null, dismissed: "moot" },
			},
		}),
	);
	assert.equal(
		document.activeElement,
		composer,
		"the composer takes the keyboard when no card is left",
	);
	composer.remove();
	await rig.unmount();
});

test("with no composer in reach, the empty panel keeps the keyboard on its list", async () => {
	const asks = [openAsk("a-1")];
	const rig = await mount(panelElement(asks, { onDismiss: () => undefined }));
	await pressDismiss(rowOf(rig.container, "a-1"));
	await act(async () =>
		rowOf(rig.container, "a-1")
			.querySelector('[data-lo-ask-dismiss-reason="moot"]')
			.click(),
	);
	await rig.render(
		panelElement([], {
			onDismiss: () => undefined,
			outcomes: {
				"a-1": { sending: false, refused: null, dismissed: "moot" },
			},
		}),
	);
	assert.equal(
		document.activeElement,
		rig.container.querySelector("[data-lo-ask-panel]"),
		"the fleet pane, which has no composer, lands on the list",
	);
	await rig.unmount();
});

test("the response hands the keyboard on before the frame removes the card", async () => {
	const composer = document.createElement("textarea");
	composer.setAttribute("aria-label", "Message");
	document.body.append(composer);
	const asks = [openAsk("a-1")];
	const rig = await mount(panelElement(asks, { onDismiss: () => undefined }));
	await pressDismiss(rowOf(rig.container, "a-1"));
	await act(async () =>
		rowOf(rig.container, "a-1")
			.querySelector('[data-lo-ask-dismiss-reason="moot"]')
			.click(),
	);
	await rig.render(
		panelElement(asks, {
			onDismiss: () => undefined,
			outcomes: { "a-1": { sending: true, refused: null } },
		}),
	);
	/*
	 * THE GAP UX ROUND 3 MEASURED: the response lands, the chooser and the focused
	 * reason unmount, and the card stays until the next ask-state frame ~1.2 s later.
	 * Sampled on the response frame, with the card still drawn.
	 */
	await rig.render(
		panelElement(asks, {
			onDismiss: () => undefined,
			outcomes: { "a-1": { sending: false, refused: null, dismissed: "moot" } },
		}),
	);
	assert.equal(
		rowOf(rig.container, "a-1") !== null,
		true,
		"the card is still drawn: this is the delayed-frame case",
	);
	assert.equal(
		document.activeElement,
		composer,
		"the response hands off at once",
	);
	assert.notEqual(document.activeElement, document.body);
	await rig.render(
		panelElement([], {
			onDismiss: () => undefined,
			outcomes: { "a-1": { sending: false, refused: null, dismissed: "moot" } },
		}),
	);
	assert.equal(document.activeElement, composer);
	composer.remove();
	await rig.unmount();
});

test("the response hands the next card's first control the keyboard, before the frame", async () => {
	const asks = [openAsk("a-1"), openAsk("a-2", { ask_id: "a-2" })];
	const rig = await mount(panelElement(asks, { onDismiss: () => undefined }));
	await pressDismiss(rowOf(rig.container, "a-1"));
	await act(async () =>
		rowOf(rig.container, "a-1")
			.querySelector('[data-lo-ask-dismiss-reason="moot"]')
			.click(),
	);
	await rig.render(
		panelElement(asks, {
			onDismiss: () => undefined,
			outcomes: { "a-1": { sending: false, refused: null, dismissed: "moot" } },
		}),
	);
	const next = rowOf(rig.container, "a-2");
	assert.equal(next.contains(document.activeElement), true);
	assert.equal(document.activeElement.tagName, "BUTTON");
	await rig.unmount();
});

test("a dismissal that loses the race to another surface still hands off", async () => {
	const composer = document.createElement("textarea");
	composer.setAttribute("aria-label", "Message");
	document.body.append(composer);
	const asks = [openAsk("a-1")];
	const rig = await mount(panelElement(asks, { onDismiss: () => undefined }));
	await pressDismiss(rowOf(rig.container, "a-1"));
	await act(async () =>
		rowOf(rig.container, "a-1")
			.querySelector('[data-lo-ask-dismiss-reason="moot"]')
			.click(),
	);
	// Another surface settles the ask: the row leaves while this press is in flight.
	await rig.render(
		panelElement([], {
			onDismiss: () => undefined,
			outcomes: { "a-1": { sending: true, refused: null } },
		}),
	);
	assert.equal(document.activeElement, composer, "the departure hands off");
	// The held request then returns its 409.
	await rig.render(
		panelElement([], {
			onDismiss: () => undefined,
			outcomes: {
				"a-1": {
					sending: false,
					refused: "already answered by desktop.",
					refusedByOwner: true,
				},
			},
		}),
	);
	assert.equal(
		document.activeElement,
		composer,
		"the late refusal moves nothing",
	);
	assert.notEqual(document.activeElement, document.body);
	composer.remove();
	await rig.unmount();
});

test("a refusal that lands before the departure does not lose the keyboard either", async () => {
	const composer = document.createElement("textarea");
	composer.setAttribute("aria-label", "Message");
	document.body.append(composer);
	const asks = [openAsk("a-1")];
	const rig = await mount(panelElement(asks, { onDismiss: () => undefined }));
	await pressDismiss(rowOf(rig.container, "a-1"));
	await act(async () =>
		rowOf(rig.container, "a-1")
			.querySelector('[data-lo-ask-dismiss-reason="moot"]')
			.click(),
	);
	const refused = panelElement(asks, {
		onDismiss: () => undefined,
		outcomes: {
			"a-1": {
				sending: false,
				refused: "already answered by desktop.",
				refusedByOwner: true,
			},
		},
	});
	await rig.render(refused);
	// The other surface's frame removes the row after the refusal.
	await rig.render(
		panelElement([], {
			onDismiss: () => undefined,
			outcomes: {
				"a-1": {
					sending: false,
					refused: "already answered by desktop.",
					refusedByOwner: true,
				},
			},
		}),
	);
	assert.equal(document.activeElement, composer);
	composer.remove();
	await rig.unmount();
});

test("a settled dismissal names its reason and draws no answer frame", async () => {
	const rig = await mount(
		panelElement(
			[
				openAsk("a-1", {
					status: "dismissed",
					dismissed_reason: "moot",
				}),
			],
			{ onDismiss: () => undefined },
		),
	);
	const disclosure = rig.container.querySelector(
		'[data-lo-ask-panel] button[aria-expanded="false"]',
	);
	assert.ok(disclosure, "the settled row is collapsed");
	await act(async () => disclosure.click());
	const text = rig.container.querySelector("[data-lo-ask-panel]").textContent;
	assert.equal(text.includes("Dismissed — no longer needed"), true);
	assert.equal(text.includes("No answer given"), false);

	await rig.render(
		panelElement([openAsk("a-1", { status: "dismissed" })], {
			onDismiss: () => undefined,
		}),
	);
	const older = rig.container.querySelector(
		'[data-lo-ask-panel] button[aria-expanded="false"]',
	);
	if (older) await act(async () => older.click());
	const olderText = rig.container.querySelector(
		"[data-lo-ask-panel]",
	).textContent;
	assert.equal(olderText.includes("Dismissed — no reply was sent"), true);

	// The wire and the local outcome agree: one sentence, not two.
	await rig.render(
		panelElement(
			[openAsk("a-1", { status: "dismissed", dismissed_reason: "moot" })],
			{
				onDismiss: () => undefined,
				outcomes: {
					"a-1": { sending: false, refused: null, dismissed: "moot" },
				},
			},
		),
	);
	const again = rig.container.querySelector(
		'[data-lo-ask-panel] button[aria-expanded="false"]',
	);
	if (again) await act(async () => again.click());
	const agree = rig.container.querySelector("[data-lo-ask-panel]").textContent;
	assert.equal(
		agree.split("Dismissed — no longer needed").length - 1,
		1,
		"the status line is the receipt",
	);
	await rig.unmount();
});

test("a single-ask dismissal keeps the keyboard through the panel's unmount", async () => {
	const composer = document.createElement("textarea");
	composer.setAttribute("aria-label", "Message");
	document.body.append(composer);
	const asks = [openAsk("a-1")];
	const rig = await mount(panelElement(asks, { onDismiss: () => undefined }));
	await pressDismiss(rowOf(rig.container, "a-1"));
	const reason = rowOf(rig.container, "a-1").querySelector(
		'[data-lo-ask-dismiss-reason="moot"]',
	);
	await act(async () => reason.click());
	// In flight: the pressed control keeps focus (aria-disabled, not disabled).
	await rig.render(
		panelElement(asks, {
			onDismiss: () => undefined,
			outcomes: { "a-1": { sending: true, refused: null } },
		}),
	);
	assert.equal(
		document.activeElement,
		rowOf(rig.container, "a-1").querySelector(
			'[data-lo-ask-dismiss-reason="moot"]',
		),
		"the pressed reason keeps focus while the POST is in flight",
	);
	assert.equal(document.activeElement.getAttribute("aria-disabled"), "true");
	assert.equal(
		document.activeElement.hasAttribute("disabled"),
		false,
		"not a native disabled: that is what drops the element out of focus",
	);
	assert.notEqual(document.activeElement, document.body);
	// The frame that empties the queue: the composer is handed the keyboard before
	// the panel can unmount, and the unmount below must not take it away.
	await rig.render(
		panelElement([], {
			onDismiss: () => undefined,
			outcomes: {
				"a-1": { sending: false, refused: null, dismissed: "moot" },
			},
		}),
	);
	assert.equal(document.activeElement, composer);
	await rig.unmount();
	assert.equal(
		document.activeElement,
		composer,
		"the panel's unmount leaves the keyboard where it landed, not on the body",
	);
	composer.remove();
});

test("a refusal drops the hand-off, so a later departure cannot steal focus", async () => {
	const composer = document.createElement("textarea");
	composer.setAttribute("aria-label", "Message");
	document.body.append(composer);
	const asks = [openAsk("a-1"), openAsk("a-2")];
	const rig = await mount(panelElement(asks, { onDismiss: () => undefined }));
	await pressDismiss(rowOf(rig.container, "a-1"));
	await act(async () =>
		rowOf(rig.container, "a-1")
			.querySelector('[data-lo-ask-dismiss-reason="moot"]')
			.click(),
	);
	await rig.render(
		panelElement(asks, {
			onDismiss: () => undefined,
			outcomes: {
				"a-1": {
					sending: false,
					refused: "already answered by desktop.",
					refusedByOwner: true,
				},
			},
		}),
	);
	const band = rowOf(rig.container, "a-1").querySelector("output");
	assert.equal(
		band.textContent,
		"Couldn't dismiss this ask — nothing was sent. already answered by desktop.",
	);
	// The reader gives up and goes back to the composer; the row then leaves for
	// another surface's answer. Focus must not be pulled back into the panel.
	composer.focus();
	await rig.render(
		panelElement([asks[1]], {
			onDismiss: () => undefined,
			outcomes: {
				"a-1": {
					sending: false,
					refused: "already answered by desktop.",
					refusedByOwner: true,
				},
			},
		}),
	);
	assert.equal(document.activeElement, composer);
	composer.remove();
	await rig.unmount();
});

test("a transport refusal says what did not happen without repeating the wire", async () => {
	const asks = [openAsk("a-1")];
	const rig = await mount(panelElement(asks, { onDismiss: () => undefined }));
	await pressDismiss(rowOf(rig.container, "a-1"));
	await act(async () =>
		rowOf(rig.container, "a-1")
			.querySelector('[data-lo-ask-dismiss-reason="moot"]')
			.click(),
	);
	await rig.render(
		panelElement(asks, {
			onDismiss: () => undefined,
			outcomes: {
				"a-1": {
					sending: false,
					refused: "Desktop controls could not reach the backend process.",
				},
			},
		}),
	);
	const band = rowOf(rig.container, "a-1").querySelector("output");
	assert.equal(
		band.textContent,
		"Couldn't dismiss this ask — nothing was sent.",
	);
	await rig.unmount();
});

test("escape is claimed at the card, so a click elsewhere in it does not lose the panel", async () => {
	const asks = [openAsk("a-1")];
	const rig = await mount(panelElement(asks, { onDismiss: () => undefined }));
	await pressDismiss(rowOf(rig.container, "a-1"));
	const option = rowOf(rig.container, "a-1").querySelector(
		"button[data-ask-option]",
	);
	assert.ok(option, "the card still holds another control");
	await act(async () => option.focus());
	const key = new KeyboardEvent("keydown", {
		key: "Escape",
		bubbles: true,
		cancelable: true,
	});
	act(() => {
		option.dispatchEvent(key);
	});
	assert.equal(key.defaultPrevented, true);
	assert.equal(
		rowOf(rig.container, "a-1").querySelector("[data-lo-ask-dismiss-reason]"),
		null,
	);
	assert.equal(moreTrigger(rowOf(rig.container, "a-1")) !== undefined, true);
	await rig.unmount();
});

test("an unknown dismissed_reason falls back to the no-reply sentence", async () => {
	const rig = await mount(
		panelElement(
			[
				openAsk("a-1", {
					status: "dismissed",
					dismissed_reason: "not-a-reason",
				}),
			],
			{ onDismiss: () => undefined },
		),
	);
	const disclosure = rig.container.querySelector(
		'[data-lo-ask-panel] button[aria-expanded="false"]',
	);
	assert.ok(disclosure);
	await act(async () => disclosure.click());
	const text = rig.container.querySelector("[data-lo-ask-panel]").textContent;
	assert.equal(text.includes("Dismissed — no reply was sent"), true);
	assert.equal(text.includes("no longer needed"), false);
	await rig.unmount();
});

/*
 * THE ID SURVIVES THE STEP THE CHOOSER OPENS (agent review round 1, m1).
 *
 * The band that carries the card's foot is not drawn while the chooser is open - the
 * chooser takes its place - so the id used to leave the card on the very press that
 * begins a dismissal, and the spec's "the foot id shows in every state" was false for
 * exactly the state where the user is about to quote it back at the agent. The foot is
 * the card's own child now, shared by both states rather than owned by the band.
 */
test("the card's foot keeps the id visible while the chooser is open (agent review round 1, m1)", async () => {
	const rig = await mount(
		panelElement([openAsk("a-1")], { onDismiss: () => undefined }),
	);
	const footOf = () =>
		rowOf(rig.container, "a-1").querySelector("[data-lo-ask-foot]");
	assert.ok(footOf(), "the idle card draws its foot");

	await pressDismiss(rowOf(rig.container, "a-1"));
	const foot = footOf();
	assert.ok(foot, "the chooser is a step in the card, not a different card");
	/*
	 * AND IT IS THE ONLY FOOT ON SCREEN (agent review round 2, m-b): the live band's own
	 * copy must be gone while the chooser takes its place, or the card would show two ids.
	 */
	assert.equal(
		rig.container.querySelectorAll("[data-lo-ask-foot]").length,
		1,
		"exactly one foot is drawn while the chooser is open",
	);
	assert.equal(
		foot.textContent.includes("a-1"),
		true,
		"the id is still on screen while the reader picks a reason",
	);
	assert.ok(
		foot.querySelector('button[aria-label="Copy ask id a-1"]'),
		"and it is still the copyable one",
	);
	await rig.unmount();
});
