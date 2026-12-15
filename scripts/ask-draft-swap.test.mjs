import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE ASKS DRAWER, driven through the shipped components and the shipped store.
 *
 * Why this file exists: the converged BLOCKER of round 1 was invisible to every
 * rig in the repo. `ask-queue.test.mjs` can assert the read model but not a
 * render; the composer suite predates these modules; and the store's own text
 * tests replace the composer with a stand-in. The defect that mattered most then -
 * a chat draft being submitted as the agent's ANSWER, and an answer being posted
 * as a chat message - came from the composer's old ask mode (design §5.0, R7),
 * which swapped one box between a chat buffer and an answer buffer. That mode was
 * retired on 2026-10-07 (the main composer is an ordinary chat box in every state;
 * `ask-composer-no-routing.test.mjs` pins its absence), and with it the swap. What
 * this file keeps is the part that outlived it: the drawer's own mount behaviour.
 *
 * WHAT THIS PINS
 *
 *  1. The door: a mount into a queue that is published but EMPTY must NOT fire the
 *     drawer's close door (a settle from the terminal or the phone, or a timeout)
 *     - reachable on every conversation switch. The old shape of this test also
 *     pinned a door that said "collapsed" to an already-collapsed page; there is
 *     no collapsed mount any more (the drawer is mounted only while open, and the
 *     flag that decides it is the store's), so that half is gone with the state it
 *     described rather than weakened.
 *  2. The store's two writers: `setCurrentInput` (the keystroke writer) must not bump
 *     the revision the composer mirrors on; `setComposerText` (the app's writer)
 *     must. The ask lane no longer calls the second, but the contract is the
 *     store's and its other callers (the agents config box, the canonical store's
 *     held-draft return) rely on it.
 *
 * WHAT IT DOES NOT CLAIM: that a real keystroke produces the same state, or
 * anything about layout. The end-to-end wiring of the box is a frame-rig
 * measurement (the QA round drove it over CDP); this file is the regression
 * signal that would have caught the blocker without one.
 */

const bootstrap = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
globalThis.localStorage = bootstrap.window.localStorage;
// React refuses `act` outside a declared act environment, and says so on every render.
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// Close the shared JSDOM window on exit so component countdown intervals
// (window.setInterval) do not keep the Node event loop alive for 30s after pass.
after(() => {
	bootstrap.window.close();
});
const { createRoot } = await import("react-dom/client");

const bundle = await build({
	stdin: {
		contents: `
			export { AskDrawer } from "./src/renderer/src/features/chat/components/asks/ask-drawer";
			export { LAPSE_NOTE_CLEAR_MS } from "./src/renderer/src/features/chat/components/asks/ask-panel";
			export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";
			export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";
		`,
		loader: "tsx",
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	define: { "import.meta.env": "{}" },
	jsx: "automatic",
	/*
	 * EVERYTHING IS BUNDLED EXCEPT THE REACT FAMILY. The drawer reads the shared
	 * store since round-1 Q1 (`askOpenIntent`), and the store reaches `base-theme`,
	 * which imports `@mui/material/styles` - a directory import that Node's ESM
	 * loader refuses when it is left external; `ask-open-render.test.mjs` carries
	 * this same list and its derivation. React stays external so the hooks inside
	 * the bundle and the `react-dom/client` this file mounts with are ONE copy.
	 */
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"react/jsx-dev-runtime",
	],
	/* A CJS module inside the bundle calls `require("react")`, which an ESM bundle
	 * cannot satisfy on its own; the banner lets it reach the same React. */
	banner: {
		js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
	},
	// The renderer's own aliases, so the bundle reads the real modules rather than a
	// stand-in.
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	// This DOM fixture mounts Markdown without loading KaTeX's visual assets.
	loader: { ".css": "empty" },
	write: false,
	logLevel: "silent",
});
const bundlePath = new URL(
	`./_ask-draft-swap-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	AskDrawer,
	LAPSE_NOTE_CLEAR_MS,
	useConversationInputStore,
	useUiPreferencesStore,
} = await import(bundlePath.href);
await unlink(bundlePath).catch(() => {});

const h = React.createElement;
const TS = 1_760_000_000_000;

const openAsk = {
	ask_id: "a-7f3c",
	created_at: TS,
	expires_at: TS + 3_600_000,
	timeout_s: 3600,
	status: "open",
	delivered: false,
	questions: [
		{
			id: "target",
			question: "Which environment?",
			options: [{ label: "staging" }],
		},
	],
};

/** A published queue carrying `asks`, which is what the surfaces gate on. */
const frontend = (asks) => ({
	asks,
	asks_open:
		asks === null ? null : asks.filter((row) => row.status === "open").length,
	asks_truncated: null,
});

const mount = async (element) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(element);
	});
	return {
		container,
		async rerender(next) {
			await act(async () => {
				root.render(next);
			});
		},
		async unmount() {
			await act(async () => {
				root.unmount();
			});
			container.remove();
		},
	};
};

/**
 * MOUNT FOR A TEST, WITH THE TEARDOWN HANDED TO THE RUNNER (agent review round 2, N2).
 *
 * The tests below unmount at their own end, which is fine on the pass path and useless
 * on the fail path: a failing assertion throws before that line, the mounted drawer's
 * clock keeps the event loop alive, and the file-level run then waits out its bound
 * instead of reporting a clean red - measured on the round-0 tree (259 s, `cancelled 1`,
 * "Promise resolution is still pending"). `t.after` unmounts exactly once whether the
 * body passed, failed or threw, so a non-vacuity re-run is a red, not a hang.
 */
const mountFor = async (t, element) => {
	const view = await mount(element);
	t.after(() => view.unmount());
	return view;
};

/* --------------------------------------------------------------- the door ---- */

test("a mount over a queue with nothing to show closes itself, unless a door opened it", async () => {
	/*
	 * THE SWITCH (the stuck-slot defect). `SessionPanel` is keyed by conversation and
	 * the open flag is the STORE's, so a drawer left open in one conversation MOUNTS
	 * over the next conversation's frame with no door behind it. When that frame has
	 * nothing to show, the mount used to keep the right slot with nothing drawn at all
	 * - no bar, no dismiss, no exit - so it now closes itself.
	 */
	const switched = [];
	const view = await mount(
		h(AskDrawer, {
			frontend: frontend([]),
			scope: "session",
			onClose: () => switched.push(true),
		}),
	);
	assert.deepEqual(
		switched,
		[true],
		"a mount over a queue with nothing to show closes itself",
	);
	await view.unmount();

	/*
	 * THE DOOR: the fleet trigger is offered at ZERO outstanding asks, so a press on
	 * it opens this surface over an empty queue ON PURPOSE - closing that mount would
	 * be a control refusing its own door. The signal is the lane's own: the entry move
	 * accepts the composer chip (`ASK_ITEM_SELECTOR`) or the rail item
	 * (`ASK_RAIL_ITEM_SELECTOR`, the header trigger until #896), so the rig puts focus
	 * on the rail door before mounting, which is the state a press leaves behind.
	 */
	const pressed = [];
	const door = document.createElement("button");
	door.setAttribute("data-tour-tag", "ask-pane-trigger");
	document.body.appendChild(door);
	door.focus();
	const held = await mount(
		h(AskDrawer, {
			frontend: frontend([]),
			scope: "fleet",
			onClose: () => pressed.push(true),
		}),
	);
	assert.deepEqual(
		pressed,
		[],
		"the user's own press on a door keeps the surface that door opened",
	);
	await held.unmount();
	door.remove();
});

/*
 * THE UNREAD FRAME IS NOT AN EMPTY ONE (the WIRE FIX). `frontend: null` is "the read
 * has not answered" - the fleet pane's first commits, or a session frame that has not
 * landed - and it must close NOTHING: the drawer's own slot is claimed by the mount,
 * so a close fired on a pending read would take the surface away from a user whose
 * queue is about to arrive. It must also not TRAP: the chrome renders over it, and
 * the frame's absence is what the body states.
 */
test("an unresolved frame neither closes the drawer nor draws nothing", async (t) => {
	const calls = [];
	const view = await mountFor(
		t,
		h(AskDrawer, {
			frontend: null,
			scope: "session",
			onClose: () => calls.push(true),
		}),
	);
	assert.deepEqual(calls, [], "an unread frame is not an emptied queue");
	assert.ok(
		view.container.querySelector("[data-lo-ask-surfaces]") !== null,
		"the drawer drew nothing over an unread frame, which is the claimed slot with no close control the whole fix exists to remove",
	);
	assert.ok(
		view.container.textContent.includes("Reading the asks"),
		"the unread frame must say what the surface is doing rather than a count it cannot substantiate",
	);
	/*
	 * AND THE BAR NAMES NOTHING ELSE (design round 1, D5). The scope line used to carry
	 * `Not read yet` while the body said `Reading the asks…` - the same fact twice in the
	 * same register 30 px apart, which reads as one paragraph rather than as chrome plus
	 * body. The clause is gone and the body holds the fact.
	 */
	const bar = view.container.querySelector("[data-ask-scope]");
	assert.ok(bar !== null, "the bar is the thing being asserted about");
	assert.equal(
		bar.textContent.trim(),
		"This conversation",
		"the scope line drops its clause while unresolved, rather than dangling a separator",
	);
});

/*
 * THE UNREAD FRAME IS NOT AN UNSUPPORTED ONE EITHER (design round 1, D1). Both carry
 * no rows and neither is publishable, so they used to share their copy - which parked the
 * in-flight line on a runtime that can never answer, reachable because the header door is
 * offered at zero asks. `view.unread` is what tells them apart, and the difference is
 * visible: the bar states the capability it lacks, the body says what that means, and the
 * word `Reading` is not on the surface at all.
 */
test("a runtime that publishes no engine gets its own state, not the in-flight copy", async (t) => {
	const view = await mountFor(
		t,
		h(AskDrawer, {
			frontend: { asks: null, asks_open: null },
			scope: "session",
			onClose: () => {},
		}),
	);
	assert.ok(
		view.container.querySelector("[data-lo-ask-surfaces]") !== null,
		"the chrome renders, so the slot it claims always carries a close control",
	);
	assert.ok(
		view.container.textContent.includes("Asks unavailable"),
		"the bar must state the capability this runtime lacks",
	);
	assert.ok(
		view.container.textContent.includes("doesn't support queued asks"),
		"and the body must say what that means, rather than promising a read",
	);
	assert.ok(
		!view.container.textContent.includes("Reading the asks"),
		"a progress claim that can never complete is not this frame's to wear",
	);
});

/*
 * THE WIRE BOUND'S FRAME: NO ROWS, A LIVE TALLY (remediation round 1, R1). The runtime
 * drops the whole row list while deliberately keeping `asks_open`
 * (`_bound_asks_in_place`), so a mount can arrive over four answerable asks with nothing
 * to draw. Two things must not happen: the surface must not deny the count, and the
 * auto-close must not fire - closing over it releases the slot and leaves every one of
 * those asks unreachable, which is the reported defect with the sign flipped.
 */
test("a mount over dropped rows with a live tally keeps the drawer and states the count", async (t) => {
	const calls = [];
	const view = await mountFor(
		t,
		h(AskDrawer, {
			frontend: { asks: null, asks_open: 4, asks_truncated: true },
			scope: "session",
			onClose: () => calls.push(true),
		}),
	);
	assert.deepEqual(
		calls,
		[],
		"the drawer closed over a rowless frame that stands for four answerable asks",
	);
	assert.ok(
		view.container.textContent.includes("4 outstanding"),
		"the tally is what this frame carries, so the bar must count it",
	);
	assert.ok(
		!view.container.textContent.includes("No asks outstanding"),
		"the panel denied a count its own bar states",
	);
	assert.ok(
		!view.container.textContent.includes("carries the count, not the rows"),
		"the panel must not repeat the bar's count in wire vocabulary (D2-1, U2-2)",
	);
	assert.ok(
		view.container.textContent.includes(
			"details for these asks could not be loaded",
		),
		"the panel must say which half of the frame is missing, in the user's words",
	);
});

/*
 * THE ZERO-ROW PANE'S LANDING (UX round 2, U2-1). R3/Q1 gave a live-but-EMPTY queue a
 * door, and the pane that door opens has NO rows and no focusable control except the
 * bar's dismiss - so the entry move's landing chain used to stop at the bare `panel`
 * term, whose root is a plain `<div>` with no `tabIndex`. `focus()` on it is inert, the
 * `?? root` term below it was dead code, and focus stayed on the HEADER DOOR - which the
 * lane's Escape claim does NOT include - so Escape did nothing on a fully mounted pane.
 *
 * THE ASSERTIONS ARE THE CLAIM: with the door under focus, the mount must put the
 * keyboard INSIDE the surface (that is what makes Escape the lane's own), and an Escape
 * from there must close. The mount is door-opened, so the auto-close stands down and the
 * pane is genuinely on screen to be escaped from - which is the state the round-1 tests
 * could not reach, since the door was not offered on a zero-row queue then.
 */
test("a door-opened pane with no rows lands focus inside the surface, where Escape closes (U2-1)", async (t) => {
	const calls = [];
	const door = document.createElement("button");
	door.setAttribute("data-tour-tag", "ask-pane-trigger");
	document.body.appendChild(door);
	door.focus();
	const view = await mountFor(
		t,
		h(AskDrawer, {
			frontend: frontend([]),
			scope: "session",
			onClose: () => calls.push(true),
		}),
	);
	const surface = view.container.querySelector("[data-lo-ask-surfaces]");
	assert.ok(surface !== null, "the pane is mounted over the empty queue");
	assert.ok(
		surface.contains(document.activeElement),
		"the entry move left the keyboard outside the pane, where the lane's Escape claim does not reach",
	);
	assert.equal(
		document.activeElement,
		surface,
		"and it landed on the surface itself, the stop the chain's last resort names",
	);
	await act(async () => {
		document.activeElement.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
	});
	assert.deepEqual(
		calls,
		[true],
		"Escape from the landing must close the pane",
	);
	door.remove();
});

/*
 * THE RETRY BOUND, BEHAVIOURALLY (agent review round 1, R4). The structural check in
 * `fleet-asks.test.mjs` pins the source shape of the entry move (no dependency array, the
 * retry spelled on the frame); this is the same claim executed - a door under focus while
 * the frame is unread moves NOTHING, and the one-shot resolves on the commit that carries
 * the rows, once.
 */
test("the entry move waits for the frame and moves focus once it lands (R4)", async (t) => {
	const door = document.createElement("button");
	door.setAttribute("data-tour-tag", "ask-pane-trigger");
	document.body.appendChild(door);
	door.focus();
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: null, scope: "session", onClose: () => {} }),
	);
	const surface = view.container.querySelector("[data-lo-ask-surfaces]");
	assert.ok(surface !== null, "the chrome is up on the unread commit");
	assert.equal(
		document.activeElement,
		door,
		"the keyboard stayed on the door while the frame that carries its surface was unread",
	);
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend([radioAsk]),
			scope: "session",
			onClose: () => {},
		}),
	);
	const active = document.activeElement;
	assert.ok(
		surface.contains(active),
		"the one-shot never resolved once the rows landed",
	);
	assert.equal(
		active?.getAttribute("data-ask-option"),
		"staging",
		"and it landed on the card's first option, as the entry rule says",
	);
	await view.unmount();
	door.remove();
});

/*
 * THE PRESS SURVIVES OUR OWN INERT, BEHAVIOURALLY (agent review round 1, m1; round 2,
 * m-r2-1 and m-r2-2). The covered column is made inert on the commit the drawer opens;
 * `inert` blurs the chip the user pressed to `<body>`. The latch is what remembers that
 * press across the read wait, and the marker is what tells it apart from a keyboard that
 * left of its own accord.
 */
test("a press blurred by our own inert still lands in the drawer (m1)", async (t) => {
	const covered = document.createElement("div");
	const door = document.createElement("button");
	door.setAttribute("data-tour-tag", "ask-pane-trigger");
	covered.appendChild(door);
	document.body.appendChild(covered);
	door.focus();
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: null, scope: "session", onClose: () => {} }),
	);
	assert.equal(
		document.activeElement,
		door,
		"the unread commit moves nothing - the press waits",
	);
	/* The parent's layout effect on that same commit, in order: the marker, the blur. */
	covered.setAttribute("inert", "");
	door.blur();
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend([radioAsk]),
			scope: "session",
			onClose: () => {},
		}),
	);
	const active = document.activeElement;
	const surface = view.container.querySelector("[data-lo-ask-surfaces]");
	assert.ok(
		surface?.contains(active ?? null),
		"the press that our own inert blurred must still reach the drawer",
	);
	assert.equal(
		active?.getAttribute("data-ask-option"),
		"staging",
		"on the card's first option, the same landing a visible door gets",
	);
	covered.remove();
});

/*
 * AND BODY ALONE IS NOT THAT EVIDENCE (agent review round 2, m-r2-2): a click on
 * non-focusable chrome parks the keyboard in exactly the same place, so the latch may
 * only be adopted when the pressed control really is inside an inert subtree (or was
 * removed by our own commit). Without the marker the move stands down.
 */
test("a keyboard that left for <body> without our inert moves nothing (m-r2-2)", async (t) => {
	const door = document.createElement("button");
	door.setAttribute("data-tour-tag", "ask-pane-trigger");
	document.body.appendChild(door);
	door.focus();
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: null, scope: "session", onClose: () => {} }),
	);
	door.blur();
	assert.equal(
		document.activeElement,
		document.body,
		"the user clicked somewhere inert-free, which looks like our blur",
	);
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend([radioAsk]),
			scope: "session",
			onClose: () => {},
		}),
	);
	assert.equal(
		document.activeElement,
		document.body,
		"but without the marker the drawer must not adopt a keyboard it did not take",
	);
	door.remove();
});

/*
 * A PRESS FROM AN ORDINARY CONTROL, WHICH IS THE CONFIRM'S "Open asks panel" (agent
 * review round 2, M2-r2): the drawer cannot treat it as a door (it carries no door
 * marker), and the control is REMOVED with the confirm on the commit the sheet mounts.
 * The chord's request latches it, and its own removal is evidence enough that our own
 * commit took it away - so the keyboard lands in the sheet instead of on `<body>`.
 */
test("a chord press whose control our commit removed still lands in the drawer", async (t) => {
	const store = useUiPreferencesStore;
	const button = document.createElement("button");
	document.body.appendChild(button);
	button.focus();
	store.getState().requestAskOpen("session", "chord");
	const view = await mountFor(
		t,
		h(AskDrawer, {
			frontend: null,
			scope: "session",
			onClose: () => {},
			presentation: "overlay",
		}),
	);
	button.remove();
	assert.equal(
		document.activeElement,
		document.body,
		"the pressed control is gone",
	);
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend([radioAsk]),
			scope: "session",
			onClose: () => {},
			presentation: "overlay",
		}),
	);
	const active = document.activeElement;
	assert.equal(
		active?.getAttribute("data-ask-option"),
		"staging",
		"the press the confirm unmounted must still reach the sheet",
	);
});

/*
 * THE DOCKED PANE TAKES NOTHING AWAY, SO IT LATCHES NOTHING (agent review round 3,
 * MINOR-1). An asks request raised while the composer holds focus used to adopt the
 * textarea as a "press origin" and pull the caret into the pane - a docked regression
 * that only the sheet can justify, because only there does our own commit inert the
 * control. Behavioural both ways: the composer keeps its caret in the docked pane, and
 * a notice press under the sheet still lands.
 */
test("a chord request never pulls the caret out of the composer in the docked pane", async (t) => {
	const store = useUiPreferencesStore;
	const textarea = document.createElement("textarea");
	document.body.appendChild(textarea);
	textarea.focus();
	store.getState().requestAskOpen("session", "chord");
	const mountView = async () => {
		const view = await mountFor(
			t,
			h(AskDrawer, { frontend: null, scope: "session", onClose: () => {} }),
		);
		await view.rerender(
			h(AskDrawer, {
				frontend: frontend([radioAsk]),
				scope: "session",
				onClose: () => {},
			}),
		);
		return view;
	};
	await mountView();
	assert.ok(
		document.activeElement === textarea,
		"the docked pane must leave a control it does not cover exactly where the user left it",
	);
	textarea.remove();
});

test("a notice press under the sheet still lands in the drawer", async (t) => {
	const store = useUiPreferencesStore;
	const covered = document.createElement("div");
	const press = document.createElement("button");
	press.textContent = "Open asks";
	covered.appendChild(press);
	document.body.appendChild(covered);
	press.focus();
	store.getState().requestAskOpen("session", "chord");
	const view = await mountFor(
		t,
		h(AskDrawer, {
			frontend: null,
			scope: "session",
			onClose: () => {},
			presentation: "overlay",
		}),
	);
	/* Our own commit, in order: the covered marker lands, the focused control blurs. */
	covered.setAttribute("inert", "");
	press.blur();
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend([radioAsk]),
			scope: "session",
			onClose: () => {},
			presentation: "overlay",
		}),
	);
	const active = document.activeElement;
	assert.equal(
		active?.getAttribute("data-ask-option"),
		"staging",
		"the press is still the user's last act, so the sheet takes the keyboard",
	);
	covered.remove();
});

test("the close door fires ONCE per emptying", async () => {
	const calls = [];
	const props = { scope: "session", onClose: () => calls.push(true) };
	const view = await mount(
		h(AskDrawer, { frontend: frontend([openAsk]), ...props }),
	);
	assert.deepEqual(calls, [], "mount with rows is not an emptying");
	await view.rerender(h(AskDrawer, { frontend: frontend([]), ...props }));
	assert.deepEqual(calls, [true], "one close, delivered once");
	// And not again on the renders that follow it.
	await view.rerender(h(AskDrawer, { frontend: frontend([]), ...props }));
	await view.rerender(h(AskDrawer, { frontend: frontend([]), ...props }));
	assert.deepEqual(calls, [true], "the transition fires once, not per render");
});

/*
 * A RECONNECT GAP IS NOT AN EMPTYING (agent review m3 of the always-visible rail). A
 * gap nulls the session frame for ~1.5-4 s; the drawer used to read that as "the rows
 * went away" and close while the user was answering. The frame that comes back
 * decides: rows keep the drawer, an empty queue is a real emptying and closes it.
 */
test("a reconnect gap under a populated drawer closes nothing; the frame after it decides", async (t) => {
	const calls = [];
	const props = { scope: "session", onClose: () => calls.push(true) };
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend([openAsk]), ...props }),
	);
	await view.rerender(h(AskDrawer, { frontend: null, ...props }));
	assert.deepEqual(calls, [], "the gap's unread frame closed the drawer");
	await view.rerender(
		h(AskDrawer, { frontend: frontend([openAsk]), ...props }),
	);
	assert.deepEqual(calls, [], "the same rows back after the gap: still open");
	await view.rerender(h(AskDrawer, { frontend: null, ...props }));
	await view.rerender(h(AskDrawer, { frontend: frontend([]), ...props }));
	assert.deepEqual(calls, [true], "the ask settled during the gap: one close");
});

/* ---------------------------------------------------------- the authority ---- */

test("only the app's writer bumps the revision the composer mirrors on", () => {
	// The ask lane no longer writes the box (the routing is retired), but the store
	// contract stays: `setComposerText` is how the app moves the box's text at all.

	const store = () => useConversationInputStore.getState();
	const id = "sess-swap";
	// The keystroke path: the composer calls this on every change, so it must stay
	// silent or the composer would mirror its own typing back at itself.
	store().setCurrentInput(id, "chat draft");
	const afterKeystroke = store().inputByConversation[id].textRevision ?? 0;
	store().setCurrentInput(id, "chat draft two");
	assert.equal(
		store().inputByConversation[id].textRevision ?? 0,
		afterKeystroke,
		"the keystroke writer is not the box's author",
	);
	// The app's writer: this is what makes an app-side write reach the box at all.
	store().setComposerText(id, "answer draft");
	assert.ok(
		(store().inputByConversation[id].textRevision ?? 0) > afterKeystroke,
		"the app's writer must bump the revision, or the box never adopts the swap",
	);
	assert.equal(store().inputByConversation[id].currentInput, "answer draft");
	// An EMPTY value is an instruction here, not "no change": the box must be empty.
	store().setComposerText(id, "");
	assert.equal(store().inputByConversation[id].currentInput, "");
	assert.equal(store().inputByConversation[id].unredactedChars, 0);
});

/*
 * ---------------------------------------------------------------------------
 * The drawer's own affordances, on the same mount.
 *
 * WHY HERE. This file is the drawer's jsdom mount rig - the one place the shipped
 * `AskDrawer` renders against the shipped stores - so the claims the round-1 reviews
 * made about the SURFACE rather than about the swap are pinned on the same
 * instrument: where the keyboard lands when a card is there to land on (UX U4) and
 * when only settled rows are (agent review m1), what the settled header says (agent
 * review M1 = UX U1 = design D1), what the bar counts (UX U5), and what the card
 * draws for an answer the option list never offered (design D2's addendum). Each of
 * those was found by looking at a frame or driving the app; none of them had a
 * signal in CI, which is the defect this section closes.
 * ---------------------------------------------------------------------------
 */

/** An ask whose first question carries a radio pair, plus the settled fixtures. */
const radioAsk = {
	...openAsk,
	questions: [
		{
			id: "target",
			question: "Which environment?",
			options: [{ label: "staging" }, { label: "production" }],
		},
	],
};

const settled = (status, id) => ({
	...openAsk,
	ask_id: id,
	status,
	questions: [
		{
			id: "target",
			question: "Which environment?",
			options: [{ label: "staging" }, { label: "production" }],
		},
	],
});

test("the keyboard lands on the card's first option, not on the dismiss (UX U4)", async () => {
	// The trigger the app's own press leaves focus on: the chip is the only state
	// the mount's focus move accepts, which is what keeps it the user's gesture.
	const chip = document.createElement("button");
	chip.setAttribute("data-lo-ask-item-toggle", "");
	document.body.appendChild(chip);
	chip.focus();
	assert.equal(document.activeElement, chip);
	const view = await mount(
		h(AskDrawer, { frontend: frontend([radioAsk]), scope: "session" }),
	);
	const active = document.activeElement;
	assert.equal(
		active?.getAttribute("data-ask-option"),
		"staging",
		"the surface must not open with its own exit under the keyboard",
	);
	assert.notEqual(active?.getAttribute("aria-label"), "Close asks");
	// And the bar is still reachable: one Shift+Tab up, which jsdom cannot walk -
	// the assertion that it is focusable at all is the point here.
	const dismiss = view.container.querySelector('[aria-label="Close asks"]');
	assert.ok(dismiss, "the dismiss is still the bar's trailing control");
	await view.unmount();
	chip.remove();
});

test("a settled-only queue lands on the first settled row, never on the filter (agent review m1)", async () => {
	/*
	 * THE OTHER HALF OF U4, which the first fix left broken: scoping the entry walk to
	 * `[data-lo-ask-row]` holds while a pending card is drawn, but a settled row lives
	 * inside its own `Disclosure` and a COLLAPSED `Disclosure` paints no children - so a
	 * settled-only queue had no `[data-lo-ask-row]` at all and the walk fell through to
	 * the new filter's first button. This is the reproduction, kept as the pin: the
	 * filter is asserted PRESENT in the same render, because a render without it could
	 * not tell the two landings apart.
	 */
	const chip = document.createElement("button");
	chip.setAttribute("data-lo-ask-item-toggle", "");
	document.body.appendChild(chip);
	chip.focus();
	const view = await mount(
		h(AskDrawer, {
			frontend: frontend([
				/*
				 * BOTH TERMINAL, and deliberately not `answered`: an answered ask whose answer has
				 * not been delivered is a DELIVERING row, which the panel draws as a pending card
				 * - so a fixture built from one is not a settled-only queue at all, and the first
				 * draft of this test measured that instead (the chip and two landing targets).
				 * `declined` and `dismissed` are settled on both halves of the predicate.
				 */
				settled("declined", "a-declined"),
				settled("dismissed", "a-dismissed"),
			]),
			scope: "session",
		}),
	);
	assert.ok(
		view.container.querySelector("[data-lo-ask-filter]"),
		"the filter control is rendered here, which is what makes this test discriminate",
	);
	const group = view.container.querySelector("[data-lo-ask-settled]");
	assert.ok(group, "the settled group renders");
	const active = document.activeElement;
	assert.ok(
		active,
		"the entry move still lands somewhere in a settled-only queue",
	);
	assert.ok(
		group.contains(active),
		"the landing is inside the settled group rather than on the filter above the list",
	);
	assert.equal(
		active?.getAttribute("aria-expanded"),
		"false",
		"and it is the first settled row's own trigger, so the reader can open it",
	);
	await view.unmount();
	chip.remove();
});

test("a filter whose half is empty says so, and the boundary label goes with the boundary (design D1 = UX U2)", async (t) => {
	/*
	 * THE REPORTED REPRO, on the shipped panel: one open ask, press the chip whose count
	 * is zero. Before the fix the pane went blank under the chips - no empty copy at all
	 * - which reads as "there are no asks" over a queue that has one, and the drawer's
	 * own bar was still saying "1 question waiting" above it.
	 */
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend([radioAsk]), scope: "session" }),
	);
	const chip = [
		...view.container.querySelectorAll("[data-lo-ask-filter] button"),
	].find((b) => (b.textContent ?? "").startsWith("Settled"));
	if (!chip) throw new Error("the zero-count chip is not rendered");
	assert.equal(chip.textContent, "Settled 0", "the chip counts the empty half");
	await act(async () => {
		chip.click();
	});
	const panel = view.container.querySelector("[data-lo-ask-panel]");
	const text = panel?.textContent ?? "";
	assert.ok(
		text.includes("No asks have settled yet"),
		"the empty half states its own emptiness rather than leaving the pane blank",
	);
	assert.ok(
		text.includes("They are all still pending."),
		"and names the half that does hold the asks, so it cannot read as an empty queue",
	);
	assert.ok(
		[...view.container.querySelectorAll("[data-lo-ask-filter] button")].some(
			(b) => b.textContent === "Pending 1",
		),
		"the half is named `Pending`, the opposite of `Settled` (design round 1 on #1116, D1)",
	);
	assert.equal(
		view.container.querySelectorAll("[data-lo-ask-row]").length,
		0,
		"and the pending card it points at is genuinely not drawn under this filter",
	);
	/*
	 * THE OTHER HALF OF THE SAME PRESS (design round 1, D2 = UX round 1, U4): the settled
	 * boundary label is drawn only while there is a pending half above it, so under
	 * `Settled` it is absent - which is what stopped the pane reading `Settled · 3` twice.
	 * Asserted on the same mount by switching back to `All`.
	 */
	const allChip = [
		...view.container.querySelectorAll("[data-lo-ask-filter] button"),
	].find((b) => (b.textContent ?? "").startsWith("All"));
	if (!allChip) throw new Error("the All chip is not rendered");
	await act(async () => {
		allChip.click();
	});
	const group = view.container.querySelector("[data-lo-ask-settled]");
	assert.equal(
		group,
		null,
		"with one pending ask and none settled, there is no group to head",
	);
});

test("the settled group labels only what it holds, and each row carries its own word (M1 = U1 = D1)", async () => {
	const view = await mount(
		h(AskDrawer, {
			frontend: frontend([radioAsk, settled("declined", "a-declined")]),
			scope: "session",
		}),
	);
	const header = view.container.querySelector("[data-lo-ask-settled]");
	assert.ok(header, "the section renders for one settled ask");
	const text = header.textContent ?? "";
	assert.ok(
		text.includes("Settled"),
		"the section is still headed by the boundary label",
	);
	/*
	 * AND THE COUNT IS NOT RESTATED HERE (design round 1, D2 = UX round 1, U4): the
	 * `Settled · N` filter chip ~190px above owns the number, and under the `Settled`
	 * filter the group's heading is not drawn at all, because there is no pending half
	 * for it to separate from. Both halves of that are asserted where they are facts
	 * about the render (`ask-panel.tsx`); what this file can pin is that the heading no
	 * longer carries a count of its own.
	 */
	assert.ok(
		!text.includes("Settled ·"),
		"the boundary label does not restate the filter chip's count",
	);
	/*
	 * THE WORD MOVED FROM THE HEADER TO THE ROW (operator ask, 2026-10-05). The
	 * section used to name its statuses in a subtitle above the list; it now prints
	 * one status CHIP per row, so the word is still asserted here - and still only
	 * the word this section can hold - but it is read off the row that carries it.
	 */
	assert.ok(
		text.includes("Declined"),
		"the one word the section holds is named, on its own row",
	);
	// The two claims the fixed legend made and could not keep: `timed out` can never
	// be in the section (the outstanding set folds it in), and a word the section
	// does not hold must not be printed.
	assert.ok(!text.includes("timed out"), "a word the section cannot hold");
	assert.ok(
		!text.toLowerCase().includes("answered"),
		"a word not in this section",
	);
	assert.ok(!text.includes("dismissed"), "a word not in this section");
	await view.unmount();
});

test("the bar counts the Pending half, and a timed-out-only drawer is settled (design D2, UX U2)", async (t) => {
	const movedOn = { ...radioAsk, ask_id: "a-moved", status: "timed_out" };
	const view = await mountFor(
		t,
		h(AskDrawer, {
			frontend: frontend([radioAsk, movedOn]),
			scope: "session",
		}),
	);
	const scope = view.container.querySelector("[data-ask-scope]");
	/*
	 * THE WIDE REGISTER, not the bar's whole text: below its 520px breakpoint the bar
	 * draws the clause alone, so both registers are in the DOM at once and only the
	 * marked one can be read as the sentence. `[data-ask-scope-clause]` is the narrow
	 * half (see the bar's own note).
	 */
	assert.ok(
		scope?.querySelector("svg"),
		"below the 520px register the scope glyph is what names the queue",
	);
	assert.equal(
		scope?.querySelector("[data-ask-scope-line]")?.textContent,
		"This conversation · 1 question waiting",
		"the timed-out ask is a settled row, and settled rows are not in the title",
	);
	const lapsedOnly = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend([movedOn]), scope: "session" }),
	);
	assert.equal(
		lapsedOnly.container.querySelector("[data-ask-scope-line]")?.textContent,
		"This conversation · All asks settled",
	);
	const pendingChip = [
		...lapsedOnly.container.querySelectorAll("[data-lo-ask-filter] button"),
	].find((b) => (b.textContent ?? "").startsWith("Pending"));
	if (!pendingChip) throw new Error("the Pending chip is not rendered");
	await act(async () => {
		pendingChip.click();
	});
	assert.equal(
		lapsedOnly.container.querySelector("[data-lo-ask-empty]")?.textContent,
		"No asks are pending. They have all settled — see Settled.",
		"the empty Pending half and the bar now say the same thing",
	);
});

/*
 * AN ASK THAT LAPSES UNDER THE READER (UX round 1 on #1116, U1, MAJOR). The card used
 * to leave the pending half on the frame that lapsed it, so the next card slid up into
 * its place: that card's one-click, irreversible Decline landed exactly where the
 * reader's pointer was, and keyboard focus fell to BODY. The lapsed card now stays in
 * its slot, read-only, until the next mount files it under Settled.
 */
test("a card that lapses while the drawer is open stays in its slot, read-only (UX U1)", async (t) => {
	const a1 = { ...radioAsk, ask_id: "a-1", created_at: TS };
	const a2 = { ...radioAsk, ask_id: "a-2", created_at: TS + 10 };
	/*
	 * Document order of the cards and of a HELD row (a card that lapsed in place,
	 * `data-lo-ask-held`); a collapsed settled row paints no card, so it is absent.
	 */
	const order = (view) =>
		[
			...view.container.querySelectorAll(
				"[data-lo-ask-row], [data-lo-ask-held]",
			),
		].map((row) =>
			row.hasAttribute("data-lo-ask-held")
				? `${row.getAttribute("data-lo-ask-held")}:held`
				: `${row.getAttribute("data-lo-ask-row")}:pending`,
		);
	const props = { scope: "session" };
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend([a1, a2]), ...props }),
	);
	assert.deepEqual(order(view), ["a-1:pending", "a-2:pending"]);
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend([{ ...a1, status: "timed_out" }, a2]),
			...props,
		}),
	);
	assert.deepEqual(
		order(view),
		["a-1:held", "a-2:pending"],
		"the lapsed card collapses in its own slot, above a-2, not at the bottom",
	);
	const lapsed = view.container.querySelector('[data-lo-ask-held="a-1"]');
	const header = lapsed.querySelector("button[aria-expanded]");
	assert.equal(header?.getAttribute("aria-expanded"), "false", "collapsed");
	assert.match(header?.getAttribute("aria-label") ?? "", /^Timed out - /);
	assert.ok(
		!lapsed.closest("[data-lo-ask-settled]"),
		"held in the pending half, not filed under Settled yet",
	);
	/* Opened by the reader, it is read-only: no option, no Send answer, no Decline. */
	await act(async () => {
		header.click();
	});
	assert.equal(
		lapsed.querySelectorAll("button[data-ask-option]:not([disabled])").length,
		0,
		"held, but read-only: no enabled option",
	);
	assert.ok(
		![...lapsed.querySelectorAll("button")].some((b) =>
			["Send answer", "Decline"].includes(b.textContent ?? ""),
		),
		"no Send answer or Decline on the held row",
	);
	/* The next open of the drawer files it with the settled rows. */
	const reopened = await mountFor(
		t,
		h(AskDrawer, {
			frontend: frontend([{ ...a1, status: "timed_out" }, a2]),
			...props,
		}),
	);
	assert.deepEqual(order(reopened), ["a-2:pending"], "nothing is held");
	assert.ok(
		reopened.container.querySelector("[data-lo-ask-settled]"),
		"the lapsed ask is a collapsed settled row on the next open",
	);
});

test("focus inside a card that lapses stays on that card, never on BODY (UX U1)", async (t) => {
	const a1 = { ...radioAsk, ask_id: "a-1", created_at: TS };
	const a2 = { ...radioAsk, ask_id: "a-2", created_at: TS + 10 };
	const props = { scope: "session" };
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend([a1, a2]), ...props }),
	);
	const option = view.container.querySelector(
		'[data-lo-ask-row="a-1"] [data-ask-option="production"]',
	);
	option.focus();
	assert.equal(document.activeElement, option);
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend([{ ...a1, status: "timed_out" }, a2]),
			...props,
		}),
	);
	const active = document.activeElement;
	assert.notEqual(active, document.body, "focus must not fall to BODY");
	const header = view.container.querySelector(
		'[data-lo-ask-held="a-1"] button[aria-expanded]',
	);
	assert.equal(
		active,
		header,
		`focus lands on the lapsed row's own header, got ${active?.outerHTML?.slice(0, 80)}`,
	);
	assert.ok(
		!view.container.querySelector('[data-lo-ask-row="a-2"]').contains(active),
		"never on the next ask's controls",
	);
});

/*
 * THE HELD SLOT KEEPS THE CARD'S HEIGHT (agent review round 2 on #1116, M1 = QA Q-3).
 * Collapsing the held card to its 32px header still slid everything below it up by the
 * card's height less the header's, and when the lapsing card had one more option row than
 * the next one that shift put the next card's live Decline exactly under the old Decline
 * point (QA: `onDecline("a-2")` fired). The slot now reserves the card's last measured
 * height until the next mount, header at the top, so nothing below it moves.
 *
 * jsdom has no layout, so the card's height is STUBBED per option count and the
 * assertion is on the reservation itself: a slot whose min-height equals the card it
 * replaced cannot move anything below it. The real-layout half (the next card's buttons
 * at the same point, and nothing actionable under the old Decline) is the Chrome rig's
 * measurement in the PR thread.
 */
const optionAsk = (id, count, at) => ({
	...radioAsk,
	ask_id: id,
	created_at: at,
	questions: [
		{
			id: "target",
			question: `Question ${id}?`,
			options: Array.from({ length: count }, (_, i) => ({
				label: `${id}-opt-${i + 1}`,
			})),
		},
	],
});
const cardHeight = (options) => 120 + 46 * options;
const stubCardLayout = (t) => {
	const proto = window.HTMLElement.prototype;
	const original = proto.getBoundingClientRect;
	proto.getBoundingClientRect = function () {
		const id = this.getAttribute?.("data-lo-ask-row");
		if (id !== null && id !== undefined) {
			const options = this.querySelectorAll("[data-ask-option]").length;
			const height = cardHeight(options);
			return {
				x: 0,
				y: 0,
				top: 0,
				left: 0,
				width: 536,
				height,
				right: 536,
				bottom: height,
			};
		}
		return original.call(this);
	};
	t.after(() => {
		proto.getBoundingClientRect = original;
	});
};

test("a held slot reserves the lapsed card's last height, so nothing below it moves (M1 = Q-3)", async (t) => {
	stubCardLayout(t);
	for (const [above, below] of [
		[3, 2],
		[4, 3],
		[3, 3],
	]) {
		const a1 = optionAsk("a-1", above, TS);
		const a2 = optionAsk("a-2", below, TS + 10);
		const view = await mountFor(
			t,
			h(AskDrawer, { frontend: frontend([a1, a2]), scope: "session" }),
		);
		await view.rerender(
			h(AskDrawer, {
				frontend: frontend([{ ...a1, status: "timed_out" }, a2]),
				scope: "session",
			}),
		);
		const slot = view.container.querySelector('[data-lo-ask-held="a-1"]');
		if (!slot) throw new Error(`${above}-over-${below}: no held slot`);
		assert.equal(
			slot.style.minHeight,
			`${cardHeight(above)}px`,
			`${above}-over-${below}: the slot reserves the card's own height`,
		);
		assert.match(
			slot.firstElementChild
				?.querySelector("button[aria-expanded]")
				?.getAttribute("aria-label") ?? "",
			/^Timed out - Question a-1\?/,
			`${above}-over-${below}: the collapsed header sits at the top of the slot`,
		);
		assert.equal(
			slot.nextElementSibling?.getAttribute("data-lo-ask-row"),
			"a-2",
			`${above}-over-${below}: the next card follows the reserved slot directly`,
		);
	}
});

test("a filter press releases every hold, and a lapse under Pending leaves only an aria-hidden spacer (m1 = U4)", async (t) => {
	stubCardLayout(t);
	const a1 = optionAsk("a-1", 3, TS);
	const a2 = optionAsk("a-2", 2, TS + 10);
	const props = { scope: "session" };
	const chip = (view, name) => {
		const found = [
			...view.container.querySelectorAll("[data-lo-ask-filter] button"),
		].find((b) => (b.textContent ?? "").startsWith(name));
		if (!found) throw new Error(`no ${name} chip`);
		return found;
	};
	const press = async (view, name) => {
		const target = chip(view, name);
		await act(async () => {
			target.click();
		});
	};
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend([a1, a2]), ...props }),
	);
	await press(view, "Pending");
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend([{ ...a1, status: "timed_out" }, a2]),
			...props,
		}),
	);
	assert.equal(
		view.container.querySelector("[data-lo-ask-held]") === null,
		true,
		"no held ROW is drawn under Pending: it is not a pending ask",
	);
	const spacer = view.container.querySelector('[data-lo-ask-spacer="a-1"]');
	if (!spacer) throw new Error("no spacer holds the lapsed card's slot");
	assert.equal(spacer.getAttribute("aria-hidden"), "true");
	assert.equal(spacer.textContent, "", "the spacer says and offers nothing");
	assert.equal(spacer.style.minHeight, `${cardHeight(3)}px`);
	assert.equal(
		spacer.nextElementSibling?.getAttribute("data-lo-ask-row"),
		"a-2",
		"the still-pending card keeps its place under the spacer",
	);
	assert.equal(
		view.container.querySelector("[data-lo-ask-empty]") === null,
		true,
		"Pending is not empty, so no sentence is inserted above a-2",
	);
	assert.equal(chip(view, "Pending").textContent, "Pending 1");
	/* The last pending ask lapses too: Pending is truly 0, so the sentence is owed. */
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend([
				{ ...a1, status: "timed_out" },
				{ ...a2, status: "timed_out" },
			]),
			...props,
		}),
	);
	assert.equal(
		view.container.querySelector("[data-lo-ask-empty]")?.textContent,
		"No asks are pending. They have all settled — see Settled.",
	);
	/* A deliberate press is the reader's own act: it releases every hold. */
	await press(view, "Settled");
	await press(view, "Pending");
	assert.equal(
		view.container.querySelectorAll("[data-lo-ask-spacer], [data-lo-ask-held]")
			.length,
		0,
		"after a filter press nothing is held",
	);
	assert.equal(
		view.container.querySelector("[data-lo-ask-empty]")?.textContent,
		"No asks are pending. They have all settled — see Settled.",
	);
	await press(view, "All");
	assert.equal(
		view.container.querySelectorAll("[data-lo-ask-settled] [data-lo-ask-row]")
			.length +
			view.container.querySelectorAll(
				"[data-lo-ask-settled] button[aria-expanded]",
			).length,
		2,
		"under All both asks are filed under Settled, where the counts already put them",
	);
	/* Pressing the filter that is already selected releases too. */
	const again = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend([a1, a2]), ...props }),
	);
	await again.rerender(
		h(AskDrawer, {
			frontend: frontend([{ ...a1, status: "timed_out" }, a2]),
			...props,
		}),
	);
	assert.ok(again.container.querySelector('[data-lo-ask-held="a-1"]') !== null);
	await press(again, "All");
	assert.equal(
		again.container.querySelector("[data-lo-ask-held]") === null,
		true,
		"a press on the selected chip is still the reader's act",
	);
});

/*
 * AFTER A LAPSE UNDER `Pending`, NO REFLEX KEY REACHES A RELEASE (UX round 4, U10/U11 =
 * QA round 5, Q-5). Landing on the selected chip let Space/Enter press it (U7); landing
 * on the filter group let Tab+Space press `All` (Q-5). Focus now lands on a hidden,
 * named, `tabIndex=-1` element AFTER the chips and BEFORE the first card, so the next
 * Tab goes forward into a-2 - never onto a chip - and only Shift+Tab reaches the chips.
 *
 * jsdom has no Tab traversal and no key-to-click activation, so the rig models the
 * browser's: Tab focuses the next tabbable element in document order (the drawer's own
 * tabbable selector), and Space/Enter on a button click it unless the keydown was
 * cancelled. Layout is the stub's; scrolling is pinned by the focus call's options.
 */
const TABBABLE =
	'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])';
const realKey = async (key) => {
	await act(async () => {
		const target = document.activeElement ?? document.body;
		if (key === "Tab") {
			const all = [...document.querySelectorAll(TABBABLE)];
			const next = all.find(
				(el) =>
					target.compareDocumentPosition(el) &
					window.Node.DOCUMENT_POSITION_FOLLOWING,
			);
			next?.focus();
			return;
		}
		const down = new window.KeyboardEvent("keydown", {
			key,
			bubbles: true,
			cancelable: true,
		});
		target.dispatchEvent(down);
		target.dispatchEvent(
			new window.KeyboardEvent("keyup", {
				key,
				bubbles: true,
				cancelable: true,
			}),
		);
		if (
			!down.defaultPrevented &&
			(key === " " || key === "Enter") &&
			target.tagName === "BUTTON"
		)
			target.click();
	});
};
const lapseUnderPending = async (t, focusIn = "a-1") => {
	stubCardLayout(t);
	const calls = [];
	const a1 = optionAsk("a-1", 3, TS);
	const a2 = optionAsk("a-2", 3, TS + 10);
	const a3 = optionAsk("a-3", 2, TS + 20);
	const props = {
		scope: "session",
		onAnswer: (id) => calls.push(`answer:${id}`),
		onDecline: (id) => calls.push(`decline:${id}`),
	};
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend([a1, a2, a3]), ...props }),
	);
	const pending = [
		...view.container.querySelectorAll("[data-lo-ask-filter] button"),
	].find((b) => (b.textContent ?? "").startsWith("Pending"));
	await act(async () => {
		pending.click();
	});
	view.container
		.querySelector(`[data-lo-ask-row="${focusIn}"] [data-ask-option]`)
		.focus();
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend([{ ...a1, status: "timed_out" }, a2, a3]),
			...props,
		}),
	);
	return { view, calls };
};

test("a lapse under Pending lands on a named landing after the chips, before the first card (U10 = Q-5, U11)", async (t) => {
	const focusCalls = [];
	const original = window.HTMLElement.prototype.focus;
	window.HTMLElement.prototype.focus = function (options) {
		focusCalls.push({ el: this, options });
		return original.call(this, options);
	};
	t.after(() => {
		window.HTMLElement.prototype.focus = original;
	});
	const { view } = await lapseUnderPending(t);
	const landing = document.activeElement;
	assert.equal(
		landing?.hasAttribute("data-lo-ask-lapse-landing"),
		true,
		`focus lands on the lapse landing, got ${landing?.outerHTML?.slice(0, 80)}`,
	);
	assert.equal(
		landing.textContent,
		"Question timed out",
		"it says why focus moved",
	);
	assert.equal(landing.getAttribute("tabindex"), "-1");
	const chips = view.container.querySelector("[data-lo-ask-filter]");
	const firstCard = view.container.querySelector("[data-lo-ask-row]");
	assert.ok(
		chips.compareDocumentPosition(landing) &
			window.Node.DOCUMENT_POSITION_FOLLOWING,
		"after the chips",
	);
	assert.ok(
		landing.compareDocumentPosition(firstCard) &
			window.Node.DOCUMENT_POSITION_FOLLOWING,
		"before the first card",
	);
	assert.equal(
		chips.hasAttribute("tabindex"),
		false,
		"the filter group is no longer a focus target",
	);
	const call = focusCalls.find((c) => c.el === landing);
	assert.equal(
		call?.options?.preventScroll,
		true,
		"the landing never scrolls the list (U10)",
	);
});

test("a lapse under All lands on the held header without scrolling (U10)", async (t) => {
	stubCardLayout(t);
	const focusCalls = [];
	const original = window.HTMLElement.prototype.focus;
	window.HTMLElement.prototype.focus = function (options) {
		focusCalls.push({ el: this, options });
		return original.call(this, options);
	};
	t.after(() => {
		window.HTMLElement.prototype.focus = original;
	});
	const a1 = optionAsk("a-1", 3, TS);
	const a2 = optionAsk("a-2", 3, TS + 10);
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend([a1, a2]), scope: "session" }),
	);
	view.container
		.querySelector('[data-lo-ask-row="a-1"] [data-ask-option]')
		.focus();
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend([{ ...a1, status: "timed_out" }, a2]),
			scope: "session",
		}),
	);
	const header = view.container.querySelector(
		'[data-lo-ask-held="a-1"] button[aria-expanded]',
	);
	assert.ok(document.activeElement === header, "focus is on the held header");
	assert.equal(
		focusCalls.find((c) => c.el === header)?.options?.preventScroll,
		true,
		"and the move does not scroll the list",
	);
});

test("after a lapse under Pending, reflex keys answer and decline nothing and move nothing (Q-5)", async (t) => {
	for (const keys of [
		[" "],
		["Enter"],
		["Tab", " "],
		["Tab", "Enter"],
		["Tab", "Tab", " "],
		["u", "s", " ", "e", "a", "s", "t"],
	]) {
		const { view, calls } = await lapseUnderPending(t);
		const before = view.container.querySelector('[data-lo-ask-spacer="a-1"]');
		assert.equal(before === null, false, `${keys}: the spacer is there`);
		for (const key of keys) await realKey(key);
		const spacer = view.container.querySelector('[data-lo-ask-spacer="a-1"]');
		assert.equal(
			spacer === null,
			false,
			`${JSON.stringify(keys)}: the hold stays`,
		);
		assert.equal(
			spacer.nextElementSibling?.getAttribute("data-lo-ask-row"),
			"a-2",
			`${JSON.stringify(keys)}: a-2 keeps its place under the spacer`,
		);
		assert.deepEqual(
			calls,
			[],
			`${JSON.stringify(keys)}: nothing answered or declined`,
		);
		assert.equal(
			view.container
				.querySelector("[data-lo-ask-filter]")
				?.getAttribute("data-lo-ask-filter"),
			"outstanding",
			`${JSON.stringify(keys)}: the filter did not change`,
		);
		if (keys[0] === "Tab")
			assert.ok(
				view.container
					.querySelector('[data-lo-ask-row="a-2"]')
					.contains(document.activeElement),
				`${JSON.stringify(keys)}: Tab goes forward into a-2, not onto a chip`,
			);
	}
});

test("Space is cancelled on the landing only: a chip still takes it (review m1)", async (t) => {
	const { view } = await lapseUnderPending(t);
	const landing = document.activeElement;
	const onLanding = new window.KeyboardEvent("keydown", {
		key: " ",
		bubbles: true,
		cancelable: true,
	});
	landing.dispatchEvent(onLanding);
	assert.equal(
		onLanding.defaultPrevented,
		true,
		"Space on the landing does not scroll",
	);
	const chip = [
		...view.container.querySelectorAll("[data-lo-ask-filter] button"),
	].find((b) => (b.textContent ?? "").startsWith("All"));
	const onChip = new window.KeyboardEvent("keydown", {
		key: " ",
		bubbles: true,
		cancelable: true,
	});
	chip.dispatchEvent(onChip);
	assert.equal(
		onChip.defaultPrevented,
		false,
		"Space on a chip keeps its default",
	);
	/* And a deliberate press on a chip still releases (U4). */
	await act(async () => {
		chip.click();
	});
	assert.equal(
		view.container.querySelector("[data-lo-ask-spacer]") === null,
		true,
		"a chip press releases the hold",
	);
});

/*
 * A SECOND LAPSE UNDER `Pending` LANDS TOO, AND A SPENT REQUEST NEVER FIRES LATER (agent
 * review round 6, M1 = QA round 6, Q-6). The second lapse set the SAME landing text, so
 * React bailed out of the update, nothing committed, focus stayed on BODY - and the
 * focus request stayed armed, so a later unrelated render (a clock tick, a new ask) took
 * the keyboard to the landing from wherever the reader had gone, even a textarea outside
 * the panel.
 */
const pendingDrawer = async (t, asks, extra = {}) => {
	stubCardLayout(t);
	const props = { scope: "session", ...extra };
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend(asks), ...props }),
	);
	const pending = [
		...view.container.querySelectorAll("[data-lo-ask-filter] button"),
	].find((b) => (b.textContent ?? "").startsWith("Pending"));
	await act(async () => {
		pending.click();
	});
	const render = (rows, more = {}) =>
		view.rerender(
			h(AskDrawer, { frontend: frontend(rows), ...props, ...more }),
		);
	return { view, render };
};
const isLanding = (el) =>
	el?.hasAttribute?.("data-lo-ask-lapse-landing") === true;

test("a second lapse under Pending lands on the landing again (M1 = Q-6)", async (t) => {
	const a1 = optionAsk("a-1", 3, TS);
	const a2 = optionAsk("a-2", 3, TS + 10);
	const a3 = optionAsk("a-3", 3, TS + 20);
	const { view, render } = await pendingDrawer(t, [a1, a2, a3]);
	view.container
		.querySelector('[data-lo-ask-row="a-1"] [data-ask-option]')
		.focus();
	await render([{ ...a1, status: "timed_out" }, a2, a3]);
	assert.ok(isLanding(document.activeElement), "the first lapse lands");
	/* Tab forward into a-2, as the landing invites. */
	await realKey("Tab");
	assert.ok(
		view.container
			.querySelector('[data-lo-ask-row="a-2"]')
			.contains(document.activeElement),
		"Tab reached a-2",
	);
	await render([
		{ ...a1, status: "timed_out" },
		{ ...a2, status: "timed_out" },
		a3,
	]);
	assert.ok(
		isLanding(document.activeElement),
		`the second lapse lands too, got ${document.activeElement?.outerHTML?.slice(0, 80)}`,
	);
});

test("a spent landing request never takes focus on a later render (M1)", async (t) => {
	const a1 = optionAsk("a-1", 3, TS);
	const a2 = optionAsk("a-2", 3, TS + 10);
	const a3 = optionAsk("a-3", 3, TS + 20);
	const { view, render } = await pendingDrawer(t, [a1, a2, a3]);
	view.container
		.querySelector('[data-lo-ask-row="a-1"] [data-ask-option]')
		.focus();
	await render([{ ...a1, status: "timed_out" }, a2, a3]);
	await realKey("Tab");
	await render([
		{ ...a1, status: "timed_out" },
		{ ...a2, status: "timed_out" },
		a3,
	]);
	/* The reader moves on, into a-3; then a clock tick and a new ask arrive. */
	const a3Option = view.container.querySelector(
		'[data-lo-ask-row="a-3"] [data-ask-option]',
	);
	a3Option.focus();
	const lapsed = [
		{ ...a1, status: "timed_out" },
		{ ...a2, status: "timed_out" },
		a3,
	];
	await render(lapsed, { nowMs: TS + 60_000 });
	assert.ok(
		document.activeElement === a3Option,
		"a clock tick does not move focus",
	);
	await render([...lapsed, optionAsk("a-4", 2, TS + 30)], {
		nowMs: TS + 61_000,
	});
	assert.ok(
		document.activeElement === a3Option,
		"a new ask does not move focus",
	);
});

test("focus in a textarea outside the panel is never taken by a landing (M1)", async (t) => {
	const composer = document.createElement("textarea");
	document.body.appendChild(composer);
	t.after(() => composer.remove());
	const a1 = optionAsk("a-1", 3, TS);
	const a2 = optionAsk("a-2", 3, TS + 10);
	const { view, render } = await pendingDrawer(t, [a1, a2]);
	view.container
		.querySelector('[data-lo-ask-row="a-1"] [data-ask-option]')
		.focus();
	await render([{ ...a1, status: "timed_out" }, a2]);
	assert.ok(isLanding(document.activeElement), "the lapse lands");
	await realKey("Tab");
	await render([
		{ ...a1, status: "timed_out" },
		{ ...a2, status: "timed_out" },
	]);
	composer.focus();
	await render([
		{ ...a1, status: "timed_out" },
		{ ...a2, status: "timed_out" },
		optionAsk("a-3", 2, TS + 20),
	]);
	assert.ok(document.activeElement === composer, "the composer keeps focus");
	/* And a lapse while the composer holds focus does not take it either. */
	await render([
		{ ...a1, status: "timed_out" },
		{ ...a2, status: "timed_out" },
		{ ...optionAsk("a-3", 2, TS + 20), status: "timed_out" },
	]);
	assert.ok(document.activeElement === composer, "nor does a lapse elsewhere");
});

test("the landing's sentence leaves reading order once focus leaves it (review m1 = UX U14)", async (t) => {
	const a1 = optionAsk("a-1", 3, TS);
	const a2 = optionAsk("a-2", 3, TS + 10);
	const { view, render } = await pendingDrawer(t, [a1, a2]);
	view.container
		.querySelector('[data-lo-ask-row="a-1"] [data-ask-option]')
		.focus();
	await render([{ ...a1, status: "timed_out" }, a2]);
	const landing = view.container.querySelector("[data-lo-ask-lapse-landing]");
	assert.equal(landing?.textContent, "Question timed out");
	await realKey("Tab");
	assert.equal(
		view.container.querySelector("[data-lo-ask-lapse-landing]")?.textContent ??
			"",
		"",
		"no stale sentence stays between the chips and the first card",
	);
});

test("two lapses under Pending are counted on the landing (U11)", async (t) => {
	stubCardLayout(t);
	const asks = ["a-1", "a-2", "a-3"].map((id, i) => optionAsk(id, 2, TS + i));
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend(asks), scope: "session" }),
	);
	const pending = [
		...view.container.querySelectorAll("[data-lo-ask-filter] button"),
	].find((b) => (b.textContent ?? "").startsWith("Pending"));
	await act(async () => {
		pending.click();
	});
	view.container
		.querySelector('[data-lo-ask-row="a-1"] [data-ask-option]')
		.focus();
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend(
				asks.map((ask) =>
					ask.ask_id === "a-3" ? ask : { ...ask, status: "timed_out" },
				),
			),
			scope: "session",
		}),
	);
	assert.equal(document.activeElement?.textContent, "2 questions timed out");
});

test("the reserved slot is drawn as the card's empty footprint (design D1 = UX U8)", async (t) => {
	stubCardLayout(t);
	const a1 = optionAsk("a-1", 3, TS);
	const a2 = optionAsk("a-2", 2, TS + 10);
	const props = { scope: "session" };
	for (const filter of ["All", "Pending"]) {
		const view = await mountFor(
			t,
			h(AskDrawer, { frontend: frontend([a1, a2]), ...props }),
		);
		const chip = [
			...view.container.querySelectorAll("[data-lo-ask-filter] button"),
		].find((b) => (b.textContent ?? "").startsWith(filter));
		await act(async () => {
			chip.click();
		});
		const card = view.container.querySelector('[data-lo-ask-row="a-1"]');
		const frame = ["rounded-md", "border", "border-hairline"];
		for (const name of frame)
			assert.ok(card.classList.contains(name), `the card wears ${name}`);
		await view.rerender(
			h(AskDrawer, {
				frontend: frontend([{ ...a1, status: "timed_out" }, a2]),
				...props,
			}),
		);
		const slot = view.container.querySelector(
			'[data-lo-ask-held="a-1"], [data-lo-ask-spacer="a-1"]',
		);
		if (!slot) throw new Error(`${filter}: no reserved slot`);
		for (const name of frame)
			assert.ok(
				slot.classList.contains(name),
				`${filter}: the slot wears ${name}`,
			);
		if (filter === "All")
			assert.ok(
				slot
					.querySelector("button[aria-expanded]")
					?.classList.contains("rounded-t-[9px]"),
				"the held header's hover and ring follow the frame's inner radius (design D6)",
			);
		assert.ok(
			![...slot.classList].some((name) => name.startsWith("bg-")),
			`${filter}: and no fill`,
		);
	}
});

test("two answers lost in one lapse are counted, not called one (UX U9)", async (t) => {
	const asks = ["a-1", "a-2", "a-3"].map((id, i) => optionAsk(id, 2, TS + i));
	const drafts = {
		"a-1": { target: ["a-1-opt-1"] },
		"a-2": { target: ["a-2-opt-2"] },
	};
	const props = { scope: "session", onDraftChange: () => undefined, drafts };
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend(asks), ...props }),
	);
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend(
				asks.map((ask) =>
					ask.ask_id === "a-3" ? ask : { ...ask, status: "timed_out" },
				),
			),
			...props,
		}),
	);
	assert.equal(
		view.container.querySelector("[data-lo-ask-lapse-note]")?.textContent,
		"2 questions timed out; your answers were not sent.",
	);
});

test("an answer in progress on a card that lapses is announced as not sent (UX U5)", async (t) => {
	const a1 = optionAsk("a-1", 3, TS);
	const a2 = optionAsk("a-2", 2, TS + 10);
	const props = { scope: "session", onDraftChange: () => undefined };
	const note = (view) =>
		view.container.querySelector("[data-lo-ask-lapse-note]");
	const drafted = await mountFor(
		t,
		h(AskDrawer, {
			frontend: frontend([a1, a2]),
			drafts: { "a-1": { target: ["use blu"] } },
			...props,
		}),
	);
	assert.equal(note(drafted)?.textContent, "", "the region is mounted empty");
	await drafted.rerender(
		h(AskDrawer, {
			frontend: frontend([{ ...a1, status: "timed_out" }, a2]),
			drafts: { "a-1": { target: ["use blu"] } },
			...props,
		}),
	);
	assert.equal(
		note(drafted)?.textContent,
		"That question timed out; your answer was not sent.",
	);
	const blank = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend([a1, a2]), ...props }),
	);
	await blank.rerender(
		h(AskDrawer, {
			frontend: frontend([{ ...a1, status: "timed_out" }, a2]),
			...props,
		}),
	);
	assert.equal(
		note(blank)?.textContent,
		"",
		"a card with nothing typed or picked loses nothing, so nothing is said",
	);
});

test("every drafted lapse is a fresh announcement, and the sentence does not linger (review m1 = QA Q-4)", async (t) => {
	/*
	 * A live region speaks on a DOM CHANGE. Writing the same sentence a second time
	 * changed nothing (QA counted one mutation across two lapses), so the second dropped
	 * answer went unsaid; and the stale sentence stayed for a reader browsing later.
	 */
	const asks = ["a-1", "a-2", "a-3"].map((id, i) => optionAsk(id, 2, TS + i));
	const drafts = {
		"a-1": { target: ["a-1-opt-1"] },
		"a-2": { target: ["a-2-opt-2"] },
	};
	const props = { scope: "session", onDraftChange: () => undefined, drafts };
	const lapse = (...ids) =>
		frontend(
			asks.map((ask) =>
				ids.includes(ask.ask_id) ? { ...ask, status: "timed_out" } : ask,
			),
		);
	const view = await mountFor(t, h(AskDrawer, { frontend: lapse(), ...props }));
	const region = view.container.querySelector("[data-lo-ask-lapse-note]");
	if (!region) throw new Error("no lapse-note region");
	const writes = [];
	const observer = new window.MutationObserver((records) => {
		for (const record of records)
			if (record.type === "childList" && record.addedNodes.length > 0)
				writes.push(region.textContent);
	});
	observer.observe(region, {
		childList: true,
		subtree: true,
		characterData: true,
	});
	t.after(() => observer.disconnect());
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await view.rerender(h(AskDrawer, { frontend: lapse("a-1"), ...props }));
	await view.rerender(
		h(AskDrawer, { frontend: lapse("a-1", "a-2"), ...props }),
	);
	await act(async () => {});
	assert.deepEqual(
		writes,
		[
			"That question timed out; your answer was not sent.",
			"That question timed out; your answer was not sent.",
		],
		"each drafted lapse writes the sentence into the region anew",
	);
	await act(async () => {
		t.mock.timers.tick(LAPSE_NOTE_CLEAR_MS);
	});
	assert.equal(
		region.textContent,
		"",
		"once it has had time to be read, the region empties",
	);
});

test("opening Other without typing is not an answer in progress (review m2)", async (t) => {
	const a1 = optionAsk("a-1", 2, TS);
	const a2 = optionAsk("a-2", 2, TS + 10);
	const props = {
		scope: "session",
		onDraftChange: () => undefined,
		drafts: { "a-1": { target: [""] } },
	};
	const view = await mountFor(
		t,
		h(AskDrawer, { frontend: frontend([a1, a2]), ...props }),
	);
	await view.rerender(
		h(AskDrawer, {
			frontend: frontend([{ ...a1, status: "timed_out" }, a2]),
			...props,
		}),
	);
	assert.equal(
		view.container.querySelector("[data-lo-ask-lapse-note]")?.textContent,
		"",
		"an opened, empty Other field held nothing that could have been sent",
	);
});

test("the session drawer is remounted per conversation, so a hold never crosses one (UX U6)", async () => {
	/*
	 * The hold lives for the panel's mount. The session drawer is mounted inside
	 * `ChatContent`, which renders only inside `SessionPanel`, and the page keys that by
	 * the conversation's identity - so a switch is an unmount and a mount, and A -> B -> A
	 * files a lapsed A ask under Settled. `ChatPage` cannot be mounted in a node test, so
	 * the chain is pinned by source.
	 */
	const { readFileSync } = await import("node:fs");
	const page = readFileSync(
		"src/renderer/src/features/chat/components/chat-page.tsx",
		"utf8",
	);
	const panelStart = page.indexOf("function SessionPanel(");
	const pageStart = page.indexOf("export function ChatPage(");
	const content = page.indexOf("<ChatContent", panelStart);
	assert.ok(
		panelStart !== -1 && content > panelStart && content < pageStart,
		"ChatContent renders inside SessionPanel",
	);
	assert.match(
		page.slice(pageStart),
		/<SessionPanel\s+key=\{mountKey\}/,
		"SessionPanel is keyed by the conversation's mount key",
	);
	/*
	 * The mount key is the conversation identity except across a draft's OWN
	 * admission (`panelMountKeyFor`; the send-flicker fix). A switch to another
	 * conversation still changes it - `canonical-chat.test.mjs` walks both arms.
	 */
	assert.match(
		page.slice(pageStart),
		/const mountKey = panelMountKeyFor\(panelMount\.current, draftKey, id\);/,
		"and that key is the conversation (session id, else draft key), held only across admission",
	);
	const chat = readFileSync(
		"src/renderer/src/features/chat/components/chat-content.tsx",
		"utf8",
	);
	assert.match(
		chat,
		/<AskBar\s+key=\{sessionId\}/,
		"ChatContent mounts the session AskBar keyed by conversation identity",
	);
});

test("an answer that is not one of the labels is DRAWN as Other (design D2)", async (t) => {
	/*
	 * A draft value no option row could have written. The card's own `Other` field writes
	 * the typed text into the question's draft (the retired composer routing used to), so
	 * it arrives as a plain string - and the card has to SHOW it as the user's own answer
	 * rather than draw an empty group beside a question that is already answered.
	 *
	 * What changed with the explicit `Other` row: the value is no longer a separate
	 * readout row keyed by its text (`data-ask-option-other="prod"`); the trailing
	 * `Other` row IS that readout. It mounts selected, with the field open and holding
	 * the text, and takes no focus (the full matrix is `ask-other.test.mjs`).
	 * `mountFor`, not `mount`: a failing assertion before a manual unmount leaves the
	 * drawer's clock running and the file waits out its whole bound.
	 */
	const view = await mountFor(
		t,
		h(AskDrawer, {
			frontend: frontend([radioAsk]),
			scope: "session",
			drafts: { "a-7f3c": { target: ["prod"] } },
			onDraftChange: () => undefined,
		}),
	);
	const row = view.container.querySelector("[data-ask-option-other]");
	assert.ok(row, "the free-form answer is on the card");
	assert.equal(row.getAttribute("role"), "radio");
	assert.equal(row.getAttribute("aria-checked"), "true");
	assert.ok(
		(row.textContent ?? "").includes("Other"),
		"and it is marked as the other kind",
	);
	assert.equal(
		view.container.querySelector("textarea[data-ask-other]")?.value,
		"prod",
		"the value is shown in the field the row opened",
	);
	assert.equal(
		document.activeElement,
		document.body,
		"and mounting it took no focus",
	);
	// The option rows are NOT selected: the value came from elsewhere, and the card
	// says so rather than showing an empty group beside a question already answered.
	const production = view.container.querySelector(
		'[data-ask-option="production"]',
	);
	assert.equal(production?.getAttribute("aria-checked"), "false");
});

/*
 * THE ID IS VISIBLE, AND ITS COPY CONTROL IS A REAL BUTTON (design spec D13/S2).
 *
 * The card used to draw the id as a blank span whose only content was a hover
 * `title` - unreadable to touch and to the keyboard, uncopyable, and invisible in
 * a screenshot - so the one string a user quotes back at the agent was the one
 * thing on the card nobody could read. This pins the replacement: text on the
 * card, a labelled control, and the id verbatim on the clipboard.
 */
test("the ask id is visible on the card and its copy control copies it", async (t) => {
	const view = await mountFor(
		t,
		h(AskDrawer, {
			frontend: frontend([radioAsk]),
			scope: "session",
			onDraftChange: () => undefined,
		}),
	);
	const row = view.container.querySelector('[data-lo-ask-row="a-7f3c"]');
	assert.ok(row?.textContent.includes("a-7f3c"), "the id is visible text");
	assert.equal(
		row?.querySelector('[title="a-7f3c"]'),
		null,
		"no blank span carries the id only in a title",
	);
	const copy = row?.querySelector('button[aria-label="Copy ask id a-7f3c"]');
	assert.ok(copy, "the id carries a labelled copy control");

	const writes = [];
	/*
	 * `navigator` in the bundle is Node's global, not the JSDOM window's: the
	 * component (like the shared `CopyButton`) reads the bare global, so this
	 * stubs the global and puts the original back afterwards.
	 */
	const navigatorDescriptor = Object.getOwnPropertyDescriptor(
		globalThis,
		"navigator",
	);
	Object.defineProperty(globalThis, "navigator", {
		configurable: true,
		value: {
			clipboard: {
				writeText: async (value) => {
					writes.push(value);
				},
			},
		},
	});
	try {
		await act(async () => copy.click());
		assert.deepEqual(writes, ["a-7f3c"], "the id is copied verbatim");
		assert.ok(
			row.textContent.includes("Copied"),
			"the control confirms the press",
		);
	} finally {
		if (navigatorDescriptor === undefined) {
			Reflect.deleteProperty(globalThis, "navigator");
		} else {
			Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
		}
	}
});

/*
 * THE SETTLED ROW'S ID MOVES TO THE FRAME'S FOOT WHEN IT OPENS (design spec S3).
 * The collapsed row carries the id at its end - so a Withdrawn ask leaves a trace
 * outside the chat message that mentioned it - and the expanded frame carries the
 * copyable one. Drawing both would print the same token twice, 20px apart.
 */
test("a settled row shows the id, and the expanded frame owns its copy control", async (t) => {
	const view = await mountFor(
		t,
		h(AskDrawer, {
			frontend: frontend([settled("declined", "a-declined")]),
			scope: "session",
		}),
	);
	const row = view.container.querySelector("[data-lo-ask-settled]");
	const trigger = row?.querySelector("button[aria-expanded]");
	assert.ok(row?.textContent.includes("a-declined"), "the id is on the row");
	assert.ok(
		trigger?.getAttribute("aria-label")?.endsWith(", a-declined"),
		"the trigger's name carries the id",
	);
	assert.equal(
		row?.querySelector('button[aria-label="Copy ask id a-declined"]'),
		null,
		"the collapsed row shows the id quietly, with no copy control",
	);

	await act(async () => trigger.click());
	assert.equal(trigger.getAttribute("aria-expanded"), "true", "the row opened");
	assert.equal(
		row?.querySelector("[data-lo-ask-id]"),
		null,
		"the row's own id steps aside while the frame is open",
	);
	assert.ok(
		row?.querySelector('button[aria-label="Copy ask id a-declined"]'),
		"the expanded frame's foot owns the copy control",
	);
});

test("the recommendation survives the selection moving (operator ask, 2026-10-04)", async () => {
	// The recommendation is a mark of its OWN, and the selection is the draft's
	// ground plus its drawn radio. The two must be readable at once, and the
	// reason is the wire's own shape: the harness hoists the recommended option to
	// index 0, so the two coincide until the user clicks something else - and a
	// mark that were the selection's twin would be ERASED by the first click on
	// the alternative the user is choosing against.
	//
	// THE FIXTURE CARRIES THE WIRE'S OWN SHAPE (agent review round 1, R1-1): the
	// recommendation is the QUESTION's integer index, the option object is exactly
	// `{label, description}`. The earlier version of this case put a
	// `recommended: true` flag on the option - a key no producer emits (the core'
	// `AskOption` forbids extras) - so it proved a story, not the surface, while
	// the drawer read a field that was never there.
	const recommended = {
		...radioAsk,
		questions: [
			{
				id: "target",
				question: "Which environment?",
				recommended: 0,
				options: [{ label: "staging" }, { label: "production" }],
			},
		],
	};
	const view = await mount(
		h(AskDrawer, {
			frontend: frontend([recommended]),
			scope: "session",
			// The draft sits on the option the model did NOT recommend.
			drafts: { "a-7f3c": { target: ["production"] } },
			onDraftChange: () => undefined,
		}),
	);
	const staging = view.container.querySelector('[data-ask-option="staging"]');
	const production = view.container.querySelector(
		'[data-ask-option="production"]',
	);
	assert.equal(staging?.getAttribute("aria-checked"), "false");
	assert.equal(production?.getAttribute("aria-checked"), "true");
	const stagingText = staging?.textContent ?? "";
	assert.ok(
		stagingText.includes("Recommended"),
		"the advice is still on the row after the selection moved",
	);
	/*
	 * THE PILL IS THE MARK, AND THE LABEL KEEPS ITS WEIGHT (design spec, D5).
	 * The drawer's rows used to bold the recommended label; a list where only some
	 * labels carry a weight step reads as two kinds of row, so the badge is now an
	 * object beside the label and no row changes weight.
	 */
	const recommendedMark = Array.from(
		staging?.querySelectorAll("span") ?? [],
	).find((element) => element.textContent === "Recommended");
	assert.ok(
		recommendedMark?.className.includes("rounded-full"),
		"the mark is drawn as a pill",
	);
	assert.equal(
		staging?.querySelector(".font-semibold"),
		null,
		"the recommended label is not bolded (D5)",
	);
	assert.equal(
		production?.querySelector(".font-semibold"),
		null,
		"the selected row is not the recommended one, and must not borrow its weight",
	);
	assert.ok(!(production?.textContent ?? "").includes("Recommended"));
	await view.unmount();
});

/*
 * THE INDEX IS VALIDATED, NOT CLAMPED (agent review round 1, R1-1).
 *
 * The dock card has proven this range since the ask-picker contract landed
 * (`ask-options.test.mjs`: "recommended is optional, and marks only a real
 * index"). The drawer card had no such case, which is half of why its dead
 * `option.recommended` read survived every rig in the repo - so the same range
 * is pinned here, on the shape the queued-ask wire actually sends.
 *
 * `bad` is every value that must badge NOTHING rather than the wrong row: absent,
 * null, out of range, negative, a float, and the two malformed values a
 * truthiness read would have accepted (the STRING "0", and `NaN`). A real index
 * still marks exactly its own row and no other.
 */
test("the drawer badges nothing for an index that is not a real row", async () => {
	const marked = async (recommended) => {
		const view = await mount(
			h(AskDrawer, {
				frontend: frontend([
					{
						...radioAsk,
						questions: [
							{
								id: "target",
								question: "Which environment?",
								options: [
									{ label: "staging" },
									{ label: "production" },
									{ label: "sandbox" },
								],
								...(recommended === undefined ? {} : { recommended }),
							},
						],
					},
				]),
				scope: "session",
				onDraftChange: () => undefined,
			}),
		);
		const labels = ["staging", "production", "sandbox"];
		const badged = labels.filter((label) =>
			(
				view.container.querySelector(`[data-ask-option="${label}"]`)
					?.textContent ?? ""
			).includes("Recommended"),
		);
		const bolded = labels.filter((label) =>
			Boolean(
				view.container
					.querySelector(`[data-ask-option="${label}"]`)
					?.querySelector(".font-semibold"),
			),
		);
		await view.unmount();
		return { badged, bolded };
	};

	for (const bad of [undefined, null, 99, -1, 1.5, "0", Number.NaN]) {
		const { badged, bolded } = await marked(bad);
		assert.deepEqual(
			badged,
			[],
			`recommended ${String(bad)} must not badge a row`,
		);
		assert.deepEqual(
			bolded,
			[],
			`recommended ${String(bad)} must not bold a row`,
		);
	}

	// And a REAL index that is not 0 still marks exactly the row it names - which
	// is what rules out a "truthiness" read resolving it to index 0. No row is
	// bolded for it: the D5 mark is the pill, applied by the rendering itself.
	const real = await marked(2);
	assert.deepEqual(real.badged, ["sandbox"]);
	assert.deepEqual(real.bolded, []);
});

/*
 * SEVERAL RECOMMENDED ROWS ON A MULTI-SELECT ASK (operator report, 2026-11-10:
 * "if it's a checkbox option then we provide multiple recommended answers").
 *
 * The wire sends `recommended` (the first row, always 0) AND `recommended_all`
 * (`[0..k-1]`, only when k >= 2). Each case reads the DRAWER's rendered rows, and
 * the draft is read back through `onDraftChange`'s absence: nothing here seeds a
 * selection, so no checkbox may come up ticked.
 */
test("a multi-select ask marks every recommended row and ticks none", async () => {
	const labels = ["staging", "production", "sandbox"];
	const probe = async (question) => {
		const view = await mount(
			h(AskDrawer, {
				frontend: frontend([
					{
						...radioAsk,
						questions: [
							{
								id: "target",
								question: "Which environments?",
								options: labels.map((label) => ({ label })),
								...question,
							},
						],
					},
				]),
				scope: "session",
				onDraftChange: () => undefined,
			}),
		);
		const row = (label) =>
			view.container.querySelector(`[data-ask-option="${label}"]`);
		const result = {
			badged: labels.filter((label) =>
				(row(label)?.textContent ?? "").includes("Recommended"),
			),
			bolded: labels.filter((label) =>
				Boolean(row(label)?.querySelector(".font-semibold")),
			),
			checked: labels.filter(
				(label) => row(label)?.getAttribute("aria-pressed") === "true",
			),
		};
		await view.unmount();
		return result;
	};

	// A set of two: both rows carry the badge, and neither is bolded (D5).
	const two = await probe({
		multi: true,
		recommended: 0,
		recommended_all: [0, 1],
	});
	assert.deepEqual(two.badged, ["staging", "production"]);
	assert.deepEqual(two.bolded, []);
	assert.deepEqual(two.checked, [], "the recommendation never pre-ticks a row");

	// An old backend: `recommended` alone still marks exactly one row.
	const old = await probe({ multi: true, recommended: 0 });
	assert.deepEqual(old.badged, ["staging"]);
	assert.deepEqual(old.bolded, []);
	assert.deepEqual(old.checked, []);

	// A null set is the same as an absent one.
	const nulled = await probe({
		multi: true,
		recommended: 0,
		recommended_all: null,
	});
	assert.deepEqual(nulled.badged, ["staging"]);

	// Single-select is unchanged: one index, one badge.
	const single = await probe({ recommended: 2 });
	assert.deepEqual(single.badged, ["sandbox"]);

	// Out-of-range and malformed entries are dropped, never clamped: the real
	// entry still marks its row and nothing marks the last one.
	const partial = await probe({
		multi: true,
		recommended: 0,
		recommended_all: [0, 99, -1, 1.5, "1", Number.NaN],
	});
	assert.deepEqual(partial.badged, ["staging"]);
	assert.deepEqual(partial.bolded, []);

	// A set with no usable entry falls back to `recommended`, the first member.
	const unusable = await probe({
		multi: true,
		recommended: 0,
		recommended_all: [99],
	});
	assert.deepEqual(unusable.badged, ["staging"]);
	// ...and a set that is not a list is ignored.
	const notAList = await probe({
		multi: true,
		recommended: 0,
		recommended_all: "0,1",
	});
	assert.deepEqual(notAList.badged, ["staging"]);
});

/*
 * THE SUGGESTED-COMMAND ROW IS NOT THE ENTRY LANDING (UX round 1, U2). The row is
 * drawn under the prose, ABOVE the options, so the drawer's "first control in the
 * head row" walk landed on its Copy. The landing must be what it is for the same
 * ask without a command: the answer control.
 */
test("a door-opened drawer lands on the answer, not on the suggested command's Copy (U2)", async (t) => {
	const landingFor = async (question) => {
		const door = document.createElement("button");
		door.setAttribute("data-tour-tag", "ask-pane-trigger");
		document.body.appendChild(door);
		door.focus();
		const view = await mount(
			h(AskDrawer, {
				frontend: frontend([
					{ ...openAsk, questions: [{ ...openAsk.questions[0], ...question }] },
				]),
				scope: "session",
				onClose: () => {},
				onAnswer: () => {},
				onDecline: () => {},
				onCommand: () => true,
				commandPlacementOf: () => ({ kind: "here" }),
			}),
		);
		t.after(() => view.unmount());
		const landed = document.activeElement;
		const reading = {
			inCommandRow: landed?.closest("[data-ask-command]") !== null,
			tag: landed?.tagName,
			text: landed?.textContent,
			rowHasCommand:
				view.container.querySelector("[data-ask-command]") !== null,
		};
		door.remove();
		return reading;
	};
	const plain = await landingFor({});
	const withCommand = await landingFor({
		command: "glab auth login",
		command_target: "agent",
	});
	assert.equal(withCommand.rowHasCommand, true, "the row is drawn");
	assert.equal(
		withCommand.inCommandRow,
		false,
		"the entry move skips the command row",
	);
	assert.deepEqual(
		{ tag: withCommand.tag, text: withCommand.text },
		{ tag: plain.tag, text: plain.text },
		"and lands where it lands on the same ask without a command",
	);
});

/*
 * THE SETTLED ROW'S IDENTITY IS THE ASK, NOT ITS POSITION (agent review round 1, M1).
 *
 * `SettledRow` owns its row's `open` state and the settled half is newest-first, so an
 * insertion above an expanded row is an ordinary event (another ask settles) - and an
 * unkeyed list reconciles that by POSITION, which moves the expansion onto its
 * neighbour. The `Disclosure` used to carry `key={ask_id}`; this pins that the wrapper
 * carries it now, with the row's own state as the witness rather than the markup.
 */
test("an expanded settled row stays open when a newer ask is inserted above it (agent review round 1, M1)", async (t) => {
	const view = await mountFor(
		t,
		h(AskDrawer, {
			frontend: frontend([settled("declined", "a-old")]),
			scope: "session",
		}),
	);
	const triggerOf = (id) =>
		[
			...view.container.querySelectorAll(
				"[data-lo-ask-settled] button[aria-expanded]",
			),
		].find((button) => button.getAttribute("aria-label")?.endsWith(`, ${id}`));
	const opened = triggerOf("a-old");
	assert.ok(opened, "the settled row is drawn");
	await act(async () => {
		opened.click();
	});
	assert.equal(
		triggerOf("a-old")?.getAttribute("aria-expanded"),
		"true",
		"the row opened",
	);

	await view.rerender(
		h(AskDrawer, {
			frontend: frontend([
				{
					...settled("answered", "a-new"),
					delivered: true,
					created_at: TS + 10 * 60_000,
				},
				settled("declined", "a-old"),
			]),
			scope: "session",
		}),
	);
	/*
	 * THE SAME NODE, WHICH IS THE MECHANISM RATHER THAN A SYMPTOM. React's own key
	 * warning is a poor witness here: it is emitted once per component in a dev run, so
	 * by the time this test renders, another test in this file has usually spent it -
	 * measured, the warning printed from the unkeyed control run and this assertion
	 * still read empty. A keyed child is REUSED for its ask when another is inserted
	 * above it; an unkeyed one is reused for its POSITION, which mounts a fresh,
	 * collapsed row for `a-old` and leaves the expansion on `a-new`.
	 */
	/*
	 * IDENTITY, COMPARED AS A BOOLEAN (QA round 2, m1): `assert.equal` on two jsdom nodes
	 * serialises the DOM into the failure message when it mismatches, and the mutated run
	 * was killed by the machine's memory guard before it could print. `===` keeps the
	 * witness - and the message - small.
	 */
	assert.ok(
		triggerOf("a-old") === opened,
		"the expanded settled row must be the same DOM node after an ask is inserted above it",
	);
	assert.equal(
		triggerOf("a-old")?.getAttribute("aria-expanded"),
		"true",
		"the open row is the ask that was opened, whatever arrived above it",
	);
	assert.equal(
		triggerOf("a-new")?.getAttribute("aria-expanded"),
		"false",
		"the newcomer takes its own state, not the position's",
	);
});
