import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE OPEN POLICY, DRIVEN THROUGH THE SHIPPED HOOK, STORES AND DRAWER.
 *
 * `ask-open-policy.test.mjs` pins the DECISION over facts. This file pins the other
 * half: that the React shell (`use-ask-open-policy.ts`) feeds that decision the right
 * facts and applies the verdict to the right place, with the REAL zustand stores and
 * the REAL `AskDrawer`. The failure modes it exists for are all shell failures that a
 * pure test cannot see: an effect that loops on a flag it also writes, a view that is
 * rebuilt under StrictMode (a second "once"), a dismissal that is read off the wrong
 * edge, and an open that moves the keyboard.
 *
 * THE HARNESS (`Pane`) IS `ChatContent`'s RELEVANT SLICE and nothing more: the same
 * hook call, the same session-scope mount gate (`isAskDrawerOpen && scope ===
 * "session" && sessionId`), the same close door (`setAskDrawerOpen(false, "session")`),
 * and a textarea labelled `Message` standing in for the composer. It is keyed by the
 * conversation exactly as `SessionPanel key={identity}` is, so a "switch" here is an
 * unmount and a mount - a new view. `ChatContent` itself cannot be mounted in a node
 * test (it needs the canonical stream), so the call site is pinned by source at the
 * bottom of this file, and the real path is the committed live frames.
 *
 * WHAT IT CANNOT CLAIM: layout, or that Electron's focus model matches jsdom's. Focus
 * here is `document.activeElement`, which is the same fact the drawer's entry move
 * reads; the live frames carry the rest.
 */

const bootstrap = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
globalThis.localStorage = bootstrap.window.localStorage;
/*
 * THE DOM CONSTRUCTORS COME FROM JSDOM TOO, not from Node. Two independent reasons, both
 * measured by the U1 arms - the first cases in this file to FOCUS a tooltip-wrapped control
 * (the drawer's dismiss, which is the reported repro):
 *
 *  - jsdom brand-checks what is dispatched: Radix's Tooltip dispatches a `CustomEvent` on
 *    focus, and a Node-realm event is refused ("parameter 1 is not of type 'Event'");
 *  - Floating UI's `isElement` reads the bare `Element`, which Node does not define, so the
 *    Tooltip's positioning threw a ReferenceError the moment its content mounted.
 *
 * The bundle resolves these bare names against `globalThis`, so they must name the same realm
 * `document` does. `getComputedStyle` (Radix's `Presence` reads it for animation state) and
 * the frame helpers are the same class of global.
 */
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
]) {
	if (bootstrap.window[name] !== undefined)
		globalThis[name] = bootstrap.window[name];
}
for (const name of [
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
]) {
	if (typeof bootstrap.window[name] === "function") {
		globalThis[name] = bootstrap.window[name].bind(bootstrap.window);
	}
}
// React refuses `act` outside a declared act environment, and says so on every render.
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
/*
 * jsdom implements no canvas and logs "Not implemented: HTMLCanvasElement.prototype.
 * getContext" the first time a measuring helper probes one. The drawer's rows do not
 * need a context, and the sibling rigs stub it the same way (`agents-composer-mount`),
 * so the log stays about the things this file asserts.
 */
bootstrap.window.HTMLCanvasElement.prototype.getContext = () => null;
const { createRoot } = await import("react-dom/client");

const bundle = await build({
	stdin: {
		contents: `
			export { AskDrawer } from "./src/renderer/src/features/chat/components/asks/ask-drawer";
			export { useAskOpenPolicy } from "./src/renderer/src/features/chat/use-ask-open-policy";
			export { askDismissals } from "./src/renderer/src/features/chat/ask-open-policy";
			export { resolveSessionAskFrame } from "./src/renderer/src/features/chat/session-asks";
			export { askQueueView } from "./src/renderer/src/features/chat/ask-queue";
			export { projectInlineAsks, inlineAsks } from "./src/renderer/src/features/chat/canonical/inline-asks";
			export { askClaimsEscape } from "./src/renderer/src/features/chat/ask-queue";
			export { registerComposerFocus } from "./src/renderer/src/features/chat/composer-field";
			export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";
			export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";
		`,
		loader: "tsx",
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	/*
	 * EVERYTHING IS BUNDLED EXCEPT THE REACT FAMILY. The stores reach `base-theme`, which
	 * imports `@mui/material/styles` - a directory import that Node's ESM loader refuses
	 * when it is left external - and the sibling rigs that load these stores
	 * (`right-slot-width.test.mjs`) bundle for the same reason. React stays external so
	 * the hook inside the bundle and the `react-dom/client` this file mounts with are ONE
	 * copy: two copies give the component a different dispatcher than the renderer.
	 */
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"react/jsx-dev-runtime",
	],
	/* `@shared/config` runs `Object.entries(import.meta.env)` at module scope. */
	define: { "import.meta.env": "{}" },
	/*
	 * A CJS module inside the bundle calls `require("react")`, which an ESM bundle cannot
	 * satisfy on its own. The bundle is written next to this file, so `createRequire`
	 * resolves the SAME React the test mounts with - one copy, as the note above needs.
	 */
	banner: {
		js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
	},
	// jsdom checks the drawer's behaviour, not its Markdown and KaTeX styles.
	loader: { ".css": "empty" },
	// The renderer's own aliases: the stores reach `@features` for the slot arithmetic.
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	write: false,
	logLevel: "silent",
});
const bundlePath = new URL(
	`./_ask-open-render-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
let mod;
try {
	mod = await import(bundlePath.href);
} finally {
	// Removed even when the import throws: a stray bundle in `scripts/` is repo scratch.
	await unlink(bundlePath).catch(() => {});
}
const {
	AskDrawer,
	useAskOpenPolicy,
	askDismissals,
	askQueueView,
	projectInlineAsks,
	inlineAsks,
	resolveSessionAskFrame,
	askClaimsEscape,
	registerComposerFocus,
	useUiPreferencesStore,
	useConversationInputStore,
} = mod;

const h = React.createElement;

/*
 * The call site and its import, as patterns hoisted to module scope (a regex literal in
 * a test body is rebuilt per call). The call is matched whole - four named arguments -
 * so a rewiring that dropped one (the composer key, say, or the presentation fact that
 * keeps an auto-open off the sheet) is a failure, not a pass.
 */
const HOOK_CALL =
	/useAskOpenPolicy\(\{\s*sessionId,\s*composerId: conversationId,\s*view: sessionAsksView,/;
/*
 * THE PRESENTATION FACT (design 2026-11-03, D5). Matched apart from the three wiring
 * arguments because the call site carries a long comment between them, and a pinned
 * gap would fail on the prose rather than on the fact.
 */
const HOOK_OVERLAY = /overlayPresentation:\s*inOverlayPresentation,/;
/*
 * ...AND THE READER ITSELF: the live presentation fact, from the measured row through
 * the one predicate (`canvasPaneMode`), not a boolean captured at render.
 */
const HOOK_OVERLAY_READER =
	/const inOverlayPresentation = useCallback\(\s*\(\) =>[\s\S]{0,200}?canvasPaneMode\(paneRowWidthRef\.current[\s\S]{0,120}?"overlay"/;
const HOOK_IMPORT =
	/import \{ useAskOpenPolicy \} from "\.\.\/use-ask-open-policy";/;
/** The call site CAPTURES the return (the live region's sentence; design review round 1, D1). */
const HOOK_RETURN = /const asksAnnouncement = useAskOpenPolicy\(/;

/* ------------------------------------------------------------- the wire ---- */

let counter = 0;
const NOW = () => Date.now();
/** One ask as the wire carries it. Old by default: queued a minute before the view. */
const ask = (status = "open", extra = {}) => {
	counter += 1;
	return {
		ask_id: `ask-${counter}`,
		created_at: NOW() - 60_000 + counter,
		expires_at: NOW() + 3_600_000,
		timeout_s: 3600,
		status,
		delivered: status !== "open" && status !== "timed_out",
		questions: [
			{
				id: "target",
				question: "Which environment?",
				options: [{ label: "staging" }],
			},
		],
		...extra,
	};
};
const OUTSTANDING = new Set(["open", "timed_out"]);
const withRows = (rows) => ({
	asks: rows,
	asks_open: rows.filter((row) => OUTSTANDING.has(row.status)).length,
	asks_truncated: null,
});
const liveEmpty = () => ({ asks: null, asks_open: 0 });
/** The wire's bounded PREFIX: the rows that fit, and the true outstanding count beside them. */
const prefixOf = (rows, tally) => ({
	asks: rows,
	asks_open: tally,
	asks_truncated: true,
});
/** The same row, settled: an answered ask is no longer outstanding and never comes back. */
const answered = (row) => ({ ...row, status: "answered", delivered: true });

/* ------------------------------------------------------------ the harness ---- */

/** `ChatContent`'s slice: the hook, the session mount gate, the close door, a composer. */
const Pane = ({ sessionId, frontend }) => {
	const view = React.useMemo(() => askQueueView(frontend), [frontend]);
	const announcement = useAskOpenPolicy({
		sessionId,
		composerId: sessionId,
		view,
		/* The harness is the DOCKED presentation: a sheet auto-open is
		 * `ask-open-policy`'s own arm, driven there as a pure input. */
		overlayPresentation: () => false,
	});
	/*
	 * THE COMPOSER'S REAL REGISTRATION (`registerComposerFocus`), not a stub that focuses the
	 * textarea directly: the drawer's close hands a stranded caret back through this hand-off
	 * (U1), and a stub would prove nothing about the shipped path - the app registers here
	 * from `MessageInput`.
	 */
	const composerRef = React.useRef(null);
	React.useEffect(
		() =>
			registerComposerFocus(
				() => composerRef.current?.focus(),
				() => composerRef.current,
			),
		[],
	);
	const open =
		useUiPreferencesStore(
			(s) => s.isAskDrawerOpen && s.askDrawerScope === "session",
		) && Boolean(sessionId);
	const setAskDrawerOpen = useUiPreferencesStore((s) => s.setAskDrawerOpen);
	return h(
		"div",
		null,
		/*
		 * THE LIVE REGION, mounted before it has text exactly as `chat-content.tsx` mounts it:
		 * it exists from the pane's first commit and only its CONTENT changes when a policy
		 * open writes the sentence (D1).
		 */
		h("output", { className: "sr-only", "aria-live": "polite" }, announcement),
		h("textarea", {
			"aria-label": "Message",
			id: "composer",
			ref: composerRef,
		}),
		open
			? h(AskDrawer, {
					frontend,
					scope: "session",
					/*
					 * `chat-content.tsx`'s own door, verbatim: the DRAWER decides which kind of close
					 * it is - the X passes `dismissSlot`, Escape and the emptied queue pass nothing -
					 * and this forwards it to the store (#1079). A rig that flattened the two would
					 * make every cell below blind to the difference the issue is about.
					 */
					onClose: (options) => setAskDrawerOpen(false, "session", options),
				})
			: null,
	);
};

/** Mount a pane for `sessionId`, keyed by it (a switch is an unmount and a mount). */
const rig = async (t, { strict = false } = {}) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const wrap = (el) => (strict ? h(React.StrictMode, null, el) : el);
	const api = {
		container,
		async show(sessionId, frontend) {
			await act(async () => {
				root.render(wrap(h(Pane, { key: sessionId, sessionId, frontend })));
			});
		},
		drawer: () => container.querySelector("[data-ask-drawer]"),
		composer: () => container.querySelector("#composer"),
		flag: () => useUiPreferencesStore.getState().isAskDrawerOpen,
		async press(label) {
			const button = container.querySelector(`[aria-label="${label}"]`);
			assert.ok(button, `no control labelled ${label}`);
			await act(async () => {
				button.dispatchEvent(
					new window.MouseEvent("click", { bubbles: true, cancelable: true }),
				);
			});
		},
	};
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	return api;
};

/** A clean store, a clean record and a clean document for every case. */
const reset = () => {
	askDismissals.clear();
	useUiPreferencesStore.setState({
		isAskDrawerOpen: false,
		askDrawerScope: "session",
		askDrawerEvictedPane: null,
		isCanvasOpen: false,
		isRunPanelOpen: false,
		isBrowserPaneOpen: false,
		isConsolePaneOpen: false,
	});
	useConversationInputStore.setState({ inputByConversation: {} });
	for (const node of document.body.querySelectorAll("[data-test-door]")) {
		node.remove();
	}
	document.body.focus();
};
test.beforeEach(reset);

/** A focused control standing in for one of the drawer's two doors. */
const doorFocused = () => {
	const door = document.createElement("button");
	door.setAttribute("data-tour-tag", "ask-pane-trigger");
	door.setAttribute("data-test-door", "");
	document.body.appendChild(door);
	door.focus();
	return door;
};

/* ======================================================== the four states ==== */

test("state 1 - no asks on open: the drawer stays closed, and an arriving ask does not open it", async (t) => {
	const view = await rig(t);
	/*
	 * THE FLAG'S WRITES, NOT ITS END VALUE, because the end value cannot tell a policy that
	 * stayed out from one that opened and was closed again: the drawer closes itself over a
	 * resolved queue with nothing outstanding (#864), so an over-eager open over this frame
	 * writes `true` and then `false`, and every end-state assertion in this case still reads
	 * a closed drawer. Measured with the `pendingRows <= 0` gate removed from
	 * `decideAskAutoOpen` (mutant M1 in `harness/mutate.py`): the writes over this frame were
	 * [true,false] and this case still passed. Other tests kill M1, but the case NAMED for
	 * the state did not, which is the one a reader would trust to. Same instrument, for the
	 * same reason, as the E2/E3 case below.
	 */
	const writes = [];
	const stop = useUiPreferencesStore.subscribe((state) => {
		writes.push(state.isAskDrawerOpen);
	});
	t.after(stop);
	await view.show("c-a", liveEmpty());
	assert.equal(
		writes.includes(true),
		false,
		`the policy opened the drawer over a queue with nothing pending (flag writes: ${JSON.stringify(writes)})`,
	);
	assert.equal(view.flag(), false);
	assert.equal(view.drawer(), null);
	await view.show(
		"c-a",
		withRows([ask("open", { created_at: NOW() + 30_000 })]),
	);
	assert.equal(
		view.flag(),
		false,
		"an ask ARRIVING never forces the surface open",
	);
	assert.equal(view.drawer(), null);
});

test("the inline press reveals and focuses the exact pending form, not the head or a reused id", async (t) => {
	reset();
	const sessionId = "fixture-session";
	const first = ask();
	const target = ask("open", {
		questions: [
			{
				id: "target",
				question: "See the [release guide](https://example.com/releases).",
				options: [{ label: "staging" }],
			},
		],
	});
	const other = ask("open", { session_id: "other-session" });
	const settled = ask("answered");
	const frontend = withRows([first, target, other, settled]);
	const projected = inlineAsks(sessionId, askQueueView(frontend).rows);
	assert.equal(
		projected.find((item) => item.target.askId === settled.ask_id)?.delivered,
		true,
	);
	const cards = projectInlineAsks(projected, []).fallback.map((card) => {
		assert.ok(
			"ask" in card,
			"no journal records means only Ask cards can fall back",
		);
		return card.ask;
	});
	assert.deepEqual(
		new Set(cards.map((card) => card.target.askId)),
		new Set([first.ask_id, target.ask_id]),
		"a delivered historical ask cannot become a door on a cold pane",
	);
	const pending = cards.find((card) => card.target.askId === target.ask_id);
	assert.ok(pending);
	const origin = document.createElement("button");
	const container = document.createElement("div");
	document.body.append(origin, container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		origin.remove();
		container.remove();
	});
	// jsdom has no layout. Model the measured short drawer: native focus may
	// land on the correct option without escaping the sticky action band.
	const listSelector = "[data-lo-ask-list]";
	const actionsSelector = "[data-lo-ask-actions]";
	const element = window.Element.prototype;
	const originalRect = element.getBoundingClientRect;
	const originalHeight = Object.getOwnPropertyDescriptor(
		element,
		"clientHeight",
	).get;
	const optionInTarget = (node) =>
		node.matches("[data-ask-option]") &&
		node.closest("[data-lo-ask-row]")?.dataset.loAskRow === target.ask_id;
	let listHeight = 540;
	t.mock.getter(element, "clientHeight", function () {
		return container.contains(this) && this.matches(listSelector)
			? listHeight
			: originalHeight.call(this);
	});
	t.mock.method(element, "getBoundingClientRect", function () {
		if (container.contains(this)) {
			if (this.matches(listSelector))
				return new window.DOMRect(0, 72, 400, listHeight);
			if (this.matches(actionsSelector))
				return new window.DOMRect(0, 529, 400, 83);
			if (optionInTarget(this)) {
				const list = this.closest(listSelector);
				return new window.DOMRect(16, 520.68 - list.scrollTop, 350, 31.5);
			}
		}
		return originalRect.call(this);
	});
	const nativeFocus = window.HTMLElement.prototype.focus;
	const insetsAtFocus = [];
	t.mock.method(window.HTMLElement.prototype, "focus", function (options) {
		if (container.contains(this) && optionInTarget(this)) {
			assert.equal(
				options?.preventScroll,
				true,
				"only the drawer moves on inline entry",
			);
			insetsAtFocus.push(
				this.closest(listSelector).style.getPropertyValue("--lo-ask-actions-h"),
			);
		}
		return nativeFocus.call(this, options);
	});
	let submits = 0;
	let handled = 0;
	const renderDrawer = async (reveal, frame = frontend) => {
		await act(async () =>
			root.render(
				h(AskDrawer, {
					frontend: frame,
					scope: "session",
					onAnswer: () => submits++,
					onClose: () => {},
					inlineAnswer: reveal && {
						sessionId,
						request: { target: reveal, origin },
						handled: () => handled++,
					},
				}),
			),
		);
	};
	await renderDrawer(pending.target);
	const list = container.querySelector(listSelector);
	const guide = list.querySelector('a[href="https://example.com/releases"]');
	assert.equal(guide.tabIndex, 0, "the link stays reachable by Tab");
	assert.ok(optionInTarget(document.activeElement));
	assert.equal(
		insetsAtFocus[0],
		"",
		"the cold landing precedes the passive height publisher",
	);
	assert.equal(
		list.scrollTop,
		28,
		"the option and 4px ring now clear the sticky band",
	);
	await renderDrawer(null);
	const settledFilter = [
		...container.querySelectorAll("[data-lo-ask-filter] button"),
	].find((el) => el.textContent.includes("Settled"));
	assert.ok(settledFilter);
	await act(async () => settledFilter.click());
	assert.equal(
		container.querySelector(`[data-lo-ask-row="${target.ask_id}"]`),
		null,
	);
	list.scrollTop = 0;
	await renderDrawer(pending.target);
	const active = document.activeElement;
	assert.equal(
		active.closest("[data-lo-ask-row]")?.dataset.loAskRow,
		target.ask_id,
	);
	assert.ok(active.matches("[data-ask-option]"));
	assert.equal(
		list.scrollTop,
		28,
		"revealing Pending also clears the new sticky band",
	);
	assert.equal(submits, 0, "focusing a particular ask cannot submit it");
	listHeight = 590;
	list.scrollTop = 0;
	await renderDrawer(pending.target);
	assert.equal(
		list.scrollTop,
		0,
		"a clear option does not reposition the list",
	);
	await renderDrawer({ ...pending.target, sessionId: "other-session" });
	assert.equal(document.activeElement.closest("[data-lo-ask-row]"), null);
	await renderDrawer(
		pending.target,
		withRows([first, { ...target, created_at: target.created_at + 1_000 }]),
	);
	assert.equal(document.activeElement.closest("[data-lo-ask-row]"), null);
	await renderDrawer(pending.target, withRows([first, answered(target)]));
	assert.equal(document.activeElement.closest("[data-lo-ask-row]"), null);
	assert.equal(
		handled,
		6,
		"each targeted request is consumed, including rejected ones",
	);
	assert.equal(submits, 0);
});

test("state 2 - pending on open: the drawer opens by itself, once", async (t) => {
	const view = await rig(t);
	const rows = [ask("open")];
	await view.show("c-a", withRows(rows));
	assert.equal(view.flag(), true);
	assert.ok(view.drawer() !== null, "the drawer is on screen");
	assert.equal(
		useUiPreferencesStore.getState().askDrawerScope,
		"session",
		"it opens the SESSION queue, the one the conversation owns",
	);
});

test("state 3 - all addressed on open: closed, and settling never re-opens", async (t) => {
	const view = await rig(t);
	await view.show("c-a", withRows([ask("answered"), ask("declined")]));
	assert.equal(view.flag(), false);
	assert.equal(view.drawer(), null);
	await view.show(
		"c-a",
		withRows([ask("answered"), ask("open", { created_at: NOW() + 30_000 })]),
	);
	assert.equal(view.flag(), false, "the view decided closed on open");
});

test("state 4 - dismissed while pending: stays closed through a re-render, a refresh, an arrival, and a switch away and back", async (t) => {
	const view = await rig(t);
	const rows = [ask("open")];
	await view.show("c-a", withRows(rows));
	assert.equal(view.flag(), true);

	// The user closes it with the chrome's X while the ask is still pending.
	await view.press("Close asks");
	assert.equal(view.flag(), false);
	assert.equal(askDismissals.has("c-a"), true, "the close was recorded");

	// A re-render with the same frame, a refreshed frame, and a NEW ask: all stay closed.
	await view.show("c-a", withRows(rows));
	await view.show("c-a", withRows([{ ...rows[0] }]));
	await view.show(
		"c-a",
		withRows([...rows, ask("open", { created_at: NOW() + 30_000 })]),
	);
	/*
	 * (No `timed_out` frame here: the waved-off ask LAPSING ends the record, because a
	 * lapsed ask is nothing to wave off (D12) - `ask-open-policy.test.mjs`, "a dismissal
	 * over open + lapsed asks".)
	 */
	assert.equal(view.flag(), false);
	assert.equal(view.drawer(), null);

	// Switch away (a conversation with nothing) and back: a NEW view, still closed.
	await view.show("c-b", liveEmpty());
	assert.equal(view.flag(), false);
	await view.show("c-a", withRows(rows));
	assert.equal(
		view.flag(),
		false,
		"a switch away and back must not undo a dismissal",
	);
	assert.equal(view.drawer(), null);
});

/* ================================================== every writer of the flag ==== */

test("Escape inside the drawer is a dismissal too: the watch is on the flag, not on a button", async (t) => {
	const view = await rig(t);
	await view.show("c-a", withRows([ask("open")]));
	const surface = view.container.querySelector("[data-lo-ask-surfaces]");
	assert.ok(surface !== null);
	await act(async () => {
		surface.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
	});
	assert.equal(view.flag(), false);
	assert.equal(askDismissals.has("c-a"), true);
});

test("another pane taking the slot is read as a dismissal: the user chose something else for it", async (t) => {
	const view = await rig(t);
	const row = ask("open");
	await view.show("c-a", withRows([row]));
	await act(async () => {
		useUiPreferencesStore.getState().setCanvasOpen(true);
	});
	assert.equal(view.flag(), false, "the canvas claimed the slot");
	assert.equal(askDismissals.has("c-a"), true);
	await view.show("c-b", liveEmpty());
	/* The SAME ask is still outstanding, so what was waved off is still waved off. */
	await view.show("c-a", withRows([row]));
	assert.equal(view.flag(), false);
});

test("the drawer's own close over a queue that emptied is NOT a dismissal", async (t) => {
	const view = await rig(t);
	const row = ask("open");
	await view.show("c-a", withRows([row]));
	assert.equal(view.flag(), true);
	/*
	 * The queue EMPTIES under the open drawer (rows gone, tally zero): `ask-drawer.tsx`
	 * closes itself (#864), through the same door a user's press uses. Nothing in that is
	 * the user turning the surface away, so nothing is recorded.
	 */
	await view.show("c-a", liveEmpty());
	assert.equal(
		view.flag(),
		false,
		"the drawer closed itself over the empty queue",
	);
	assert.equal(askDismissals.has("c-a"), false);
	// A later view of the same conversation with a fresh pending ask opens normally.
	await view.show("c-b", liveEmpty());
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(view.flag(), true);
});

test("the withdraw-kind closes still GIVE THE DISPLACED PANE BACK: Escape and an emptied queue are not the rail's press (#1079)", async (t) => {
	const view = await rig(t);
	await act(async () => {
		useUiPreferencesStore.getState().setCanvasOpen(true);
	});
	await view.show("c-a", withRows([ask("open")]));
	const state = () => useUiPreferencesStore.getState();
	assert.equal(state().isAskDrawerOpen, true);
	assert.equal(
		state().isCanvasOpen,
		false,
		"the drawer borrowed the canvas's slot",
	);
	assert.equal(state().askDrawerEvictedPane, "isCanvasOpen");
	/*
	 * ESCAPE is the drawer's own door, and "dismiss this overlay" is not "empty the
	 * slot": the borrow is given back rather than retracted, which is the U6
	 * behaviour #1079 deliberately leaves alone. Under the manager's rule - every
	 * close the USER ASKED FOR empties the slot - Escape is the one exception, and it
	 * is a key rather than a labelled control, so no label lies: the rail item, the
	 * header menu's row, the drawer's X and the composer chip all pass `dismissSlot`
	 * (see the pressed-kind cells here and in `panel-rail.test.mjs`).
	 */
	const surface = view.container.querySelector("[data-lo-ask-surfaces]");
	await act(async () => {
		surface.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
	});
	assert.equal(state().isAskDrawerOpen, false);
	assert.equal(state().isCanvasOpen, true, "the canvas comes back");
	assert.equal(state().askDrawerEvictedPane, null);
	/*
	 * The QUEUE EMPTYING under the open drawer (#864) closes through the same
	 * withdrawal, and gives the same pane back - the second acceptance case.
	 */
	await view.show("c-b", withRows([ask("open")]));
	assert.equal(
		state().isAskDrawerOpen,
		true,
		"a fresh conversation opens again",
	);
	assert.equal(state().isCanvasOpen, false, "over the canvas again");
	await view.show("c-b", liveEmpty());
	assert.equal(state().isAskDrawerOpen, false, "the drawer closed itself");
	assert.equal(
		state().isCanvasOpen,
		true,
		"and the pane it displaced is handed back",
	);
});

test("a settled-only queue keeps the drawer open (#864), and closing it records nothing", async (t) => {
	const view = await rig(t);
	const row = ask("open");
	await view.show("c-a", withRows([row]));
	assert.equal(view.flag(), true);
	// Answered: the row is still a ROW, so the drawer stays up to read the history.
	await view.show(
		"c-a",
		withRows([{ ...row, status: "answered", delivered: true }]),
	);
	assert.equal(
		view.flag(),
		true,
		"a settled row is history, not an emptied queue",
	);
	await view.press("Close asks");
	assert.equal(view.flag(), false);
	assert.equal(
		askDismissals.has("c-a"),
		false,
		"nothing remained to turn away: this close is not a dismissal",
	);
	// ...and it never re-opens while the view lives.
	await view.show(
		"c-a",
		withRows([ask("open", { created_at: NOW() + 30_000 })]),
	);
	assert.equal(view.flag(), false);
});

/* ============================================================== the guards ==== */

test("an unresolved frame opens nothing; the frame landing later opens once", async (t) => {
	const view = await rig(t);
	await view.show("c-a", null);
	assert.equal(view.flag(), false, "an unread frame is not pending asks");
	await view.show("c-a", { asks: null, asks_open: null });
	assert.equal(
		view.flag(),
		false,
		"a runtime that publishes no engine is not pending asks",
	);
	await view.show("c-a", { asks: null, asks_open: 4, asks_truncated: true });
	assert.equal(view.flag(), false, "a tally with no rows is not pending asks");
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(
		view.flag(),
		true,
		"the frame that can answer is the one that decides",
	);
});

test("a draft (no conversation) never opens anything", async (t) => {
	const view = await rig(t);
	await view.show(undefined, withRows([ask("open")]));
	assert.equal(view.flag(), false);
});

test("opening never takes the keyboard: the composer keeps focus and the drawer takes none", async (t) => {
	const view = await rig(t);
	await view.show("c-a", liveEmpty());
	const composer = view.composer();
	composer.focus();
	assert.equal(document.activeElement, composer);
	// The ask lands on a view that is still deciding: simulate by mounting a fresh view
	// over pending asks with the composer focused and EMPTY.
	await view.show("c-b", withRows([ask("open")]));
	assert.equal(
		view.flag(),
		true,
		"an empty, focused composer does not stop the open",
	);
	const next = view.composer();
	next.focus();
	assert.equal(document.activeElement, next, "the composer keeps the keyboard");
	const surface = view.container.querySelector("[data-lo-ask-surfaces]");
	assert.ok(surface !== null);
	assert.equal(
		surface.contains(document.activeElement),
		false,
		"the drawer must not have pulled focus into itself",
	);
});

test("the focus is still where it was after an auto-open that happens while the composer is focused", async (t) => {
	const view = await rig(t);
	await view.show("c-a", null);
	const composer = view.composer();
	composer.focus();
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(view.flag(), true);
	assert.equal(
		document.activeElement,
		view.composer(),
		"the very element that held focus before the open still holds it",
	);
});

/* ===================== U1: closing an auto-opened drawer must not strand the caret ==== */

test("U1 - closing an auto-opened drawer hands a stranded caret back to the composer", async (t) => {
	const view = await rig(t);
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(
		view.flag(),
		true,
		"the policy opened it: no door was pressed, so there is no door to return to",
	);
	/*
	 * THE REPORTED REPRO (UX round 1 / agent review round 1, U1): the reader tabs INTO the
	 * drawer - focus its dismiss control, the same one the mouse path presses - closes it,
	 * and the next keystroke must have somewhere to go. Before the fix focus fell to
	 * `<body>` and the words went nowhere.
	 */
	const dismiss = view.container.querySelector('[aria-label="Close asks"]');
	assert.ok(dismiss, "the drawer's dismiss control");
	await act(async () => {
		dismiss.focus();
	});
	await view.press("Close asks");
	await act(async () => {});
	assert.equal(view.flag(), false);
	assert.notEqual(
		document.activeElement,
		document.body,
		"focus must not be stranded on <body>",
	);
	assert.equal(
		document.activeElement,
		view.composer(),
		"the caret went back to the composer, the element that held it before the open",
	);
});

test("U1 - a drawer opened from a door still returns the keyboard to that door", async (t) => {
	const view = await rig(t);
	const door = doorFocused();
	// The door has the keyboard, so the policy declines; the press is the USER's.
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(view.flag(), false);
	await act(async () => {
		useUiPreferencesStore.getState().setAskDrawerOpen(true, "session");
	});
	assert.equal(view.flag(), true);
	const surface = view.container.querySelector("[data-lo-ask-surfaces]");
	assert.ok(
		surface?.contains(document.activeElement) === true,
		"the door-press entry moved the keyboard into the drawer",
	);
	await view.press("Close asks");
	await act(async () => {});
	assert.equal(
		document.activeElement,
		door,
		"the remembered door, not the composer: the door arm is unchanged",
	);
});

test("U6 - the composer's notice button is a door, and its press lands the keyboard in the card", async (t) => {
	const view = await rig(t);
	/*
	 * THE COMPOSER'S "Open asks" BUTTON, reproduced by the marks it carries: the
	 * `data-lo-ask-item-toggle` the composer chip publishes (UX round 2, U6), with
	 * the keyboard ON the button. A real press leaves it there - the round-1 claim
	 * held only for a programmatic click after `blur()`, which is why the jsdom case
	 * that asserted `onOpen`'s arguments passed while the app did not move focus.
	 *
	 * THE DOOR HOLDS THE KEYBOARD BEFORE THE SHOW, deliberately: over a pending ask
	 * the policy auto-opens the drawer when the keyboard is nowhere, and an already
	 * open drawer has spent its entry move (`wasBootstrapped`) - the m-D state, not
	 * this one. Focus on a control is the state in which the policy stands down and
	 * the press below is the user's own.
	 */
	const door = document.createElement("button");
	door.setAttribute("data-lo-ask-item-toggle", "");
	door.setAttribute("data-test-door", "");
	document.body.appendChild(door);
	await act(async () => {
		door.focus();
	});
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(
		view.flag(),
		false,
		"the drawer is shut, so the press has something to open",
	);
	assert.equal(
		document.activeElement === door,
		true,
		"the press starts on the button, which is the state the claim was false on",
	);
	/* `chat-content.tsx`'s door, verbatim: the flag first, then the chord request. */
	await act(async () => {
		door.dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
		useUiPreferencesStore.getState().setAskDrawerOpen(true, "session");
		useUiPreferencesStore.getState().requestAskOpen("session", "chord");
	});
	await act(async () => {});
	assert.equal(view.flag(), true, "the press opens the drawer");
	const surface = view.container.querySelector("[data-lo-ask-surfaces]");
	assert.ok(surface, "and it is drawn");
	assert.equal(
		surface.contains(document.activeElement),
		true,
		"and the keyboard is inside it, not left on the button (U6)",
	);
	assert.equal(
		document.activeElement === door,
		false,
		"the button no longer holds focus after the press",
	);
	/*
	 * AND THE ESCAPE CONSEQUENCE (UX round 2's derivation): while the drawer is up,
	 * a press that lands on this control is the ask lane's, so it collapses the
	 * panel instead of falling to the interrupt ladder and stopping the turn.
	 */
	assert.equal(
		askClaimsEscape({ key: "Escape", target: door }),
		true,
		"Escape from the notice button is claimed by the ask lane, not the turn's stop",
	);
});

test("U1 - a close that leaves focus somewhere real moves nothing", async (t) => {
	const view = await rig(t);
	/*
	 * A control that is neither a door nor inside the drawer: focus on it is not "stranded",
	 * so the close must leave it where it is. (`data-test-door` is the rig's cleanup marker,
	 * not a door - the drawer's doors are recognised by their tour tags.)
	 */
	const elsewhere = document.createElement("button");
	elsewhere.setAttribute("data-test-door", "");
	document.body.appendChild(elsewhere);
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(view.flag(), true);
	await act(async () => {
		elsewhere.focus();
	});
	await view.press("Close asks");
	await act(async () => {});
	assert.equal(
		document.activeElement,
		elsewhere,
		"only a STRANDED caret is restored; a close that left focus somewhere is left alone",
	);
});

test("the composer holding text keeps the drawer shut, and sending/clearing later does not open it", async (t) => {
	const view = await rig(t);
	useConversationInputStore.getState().setCurrentInput("c-a", "half a thought");
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(view.flag(), false, "the user is mid-sentence");
	useConversationInputStore.getState().setCurrentInput("c-a", "");
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(
		view.flag(),
		false,
		"the view decided on open; clearing the box later is not 'on open'",
	);
});

test("the keyboard on a door keeps the drawer shut: an open there would read as a press", async (t) => {
	const view = await rig(t);
	const door = doorFocused();
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(view.flag(), false);
	assert.equal(document.activeElement, door, "and the door keeps the keyboard");
});

test("a drawer the user already opened is left alone", async (t) => {
	const view = await rig(t);
	await act(async () => {
		useUiPreferencesStore.getState().setAskDrawerOpen(true, "session");
	});
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(view.flag(), true);
	await view.press("Close asks");
	assert.equal(view.flag(), false);
});

test("a fleet pane the user opened is not swapped for this conversation's", async (t) => {
	const view = await rig(t);
	await act(async () => {
		useUiPreferencesStore.getState().setAskDrawerOpen(true, "fleet");
	});
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(useUiPreferencesStore.getState().askDrawerScope, "fleet");
	assert.equal(
		view.drawer(),
		null,
		"the session drawer is not mounted over the fleet pane",
	);
});

test("StrictMode's second effect pass is not a second 'once'", async (t) => {
	const view = await rig(t, { strict: true });
	let opens = 0;
	const off = useUiPreferencesStore.subscribe((state, prev) => {
		if (state.isAskDrawerOpen && !prev.isAskDrawerOpen) opens += 1;
	});
	t.after(off);
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(opens, 1);
	await view.press("Close asks");
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(
		opens,
		1,
		"the double-invoked effect must not re-open a closed drawer",
	);
	assert.equal(view.flag(), false);
});

test("the policy opens through the store's one writer, borrowing a durable pane a withdrawal gives back", async (t) => {
	const view = await rig(t);
	await act(async () => {
		useUiPreferencesStore.getState().setCanvasOpen(true);
	});
	await view.show("c-a", withRows([ask("open")]));
	const state = () => useUiPreferencesStore.getState();
	assert.equal(state().isAskDrawerOpen, true);
	assert.equal(
		state().isCanvasOpen,
		false,
		"the slot is borrowed from the canvas",
	);
	assert.equal(state().askDrawerEvictedPane, "isCanvasOpen");
	/*
	 * THE DOOR THAT STILL GIVES IT BACK IS ESCAPE, NOT THE X (#1079): this cell's claim
	 * is about the BORROW, and the only closes that still return it are the ones nobody
	 * asked for - Escape, and the queue emptying. The X is a control the user aimed at,
	 * so it empties the slot instead (see the pressed-kind cell below); pressing it here
	 * would have measured a different request and left the borrow untested.
	 */
	const surface = view.container.querySelector("[data-lo-ask-surfaces]");
	await act(async () => {
		surface.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
	});
	assert.equal(state().isAskDrawerOpen, false, "the withdrawal closed it");
	assert.equal(state().isCanvasOpen, true, "and the close gives it back");
});

/*
 * AND THE X IS THE OTHER KIND (#1079, UX round 1 U2). The drawer's own dismiss is a
 * control the user AIMED AT, so under the manager's rule - every close the user asks for
 * empties the slot - it must leave the slot empty rather than hand back the pane it
 * displaced. This is the cell that would have failed before the rule was extended past
 * the rail item: its sibling above is the same drawer, the same borrowed canvas and the
 * same `onClose`, differing only in which arm fired.
 */
test("the drawer's X is the pressed kind: it empties the slot rather than handing the pane back (#1079)", async (t) => {
	const view = await rig(t);
	await act(async () => {
		useUiPreferencesStore.getState().setCanvasOpen(true);
	});
	await view.show("c-a", withRows([ask("open")]));
	const state = () => useUiPreferencesStore.getState();
	assert.equal(state().isAskDrawerOpen, true);
	assert.equal(
		state().isCanvasOpen,
		false,
		"the drawer borrowed the canvas's slot",
	);
	assert.equal(state().askDrawerEvictedPane, "isCanvasOpen");
	await view.press("Close asks");
	assert.equal(state().isAskDrawerOpen, false, "the X closed it");
	assert.equal(
		state().isCanvasOpen,
		false,
		"the canvas does NOT come back: the X is the user's own press, so it asks for an empty slot exactly as the rail item, the menu row and the chip do",
	);
	assert.equal(
		state().askDrawerEvictedPane,
		null,
		"and the borrow record is dropped rather than restored",
	);
});

/* ================================================ the flag follows the user ==== */

test("a policy-opened drawer carried onto a dismissed conversation is closed before it paints", async (t) => {
	const view = await rig(t);
	// B is dismissed: opened, then closed by the user.
	const waved = ask("open");
	await view.show("c-b", withRows([waved]));
	await view.press("Close asks");
	assert.equal(askDismissals.has("c-b"), true);
	// A opens by policy; the flag then FOLLOWS the user to B.
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(view.flag(), true);
	await view.show("c-b", withRows([waved]));
	assert.equal(
		view.flag(),
		false,
		"the carried drawer was closed for the dismissed conversation",
	);
	assert.equal(view.drawer(), null);
});

/* ============ U3: the carried drawer must not sit over a queue with nothing to show ==== */

test("U3 - a policy-opened drawer carried onto a conversation with nothing outstanding is closed", async (t) => {
	const view = await rig(t);
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(view.flag(), true);
	/*
	 * The landing frame is already RESOLVED (a cached conversation): the layout effect judges
	 * it before the browser paints, so the settled conversation never draws the borrowed
	 * drawer at all. Before the fix it stayed up on `All asks settled` with the composer
	 * narrowed (agent review round 1, U3).
	 */
	await view.show("c-b", withRows([answered(ask("open"))]));
	assert.equal(
		view.flag(),
		false,
		"rule 3 on the LANDING side: settled on arrival closes the carried drawer",
	);
	assert.equal(view.drawer(), null);
});

test("U3 - the same close when the landing frame arrives a beat late", async (t) => {
	const view = await rig(t);
	await view.show("c-a", withRows([ask("open")]));
	await view.show("c-b", null);
	assert.equal(
		view.flag(),
		true,
		"an unread landing frame proves nothing and closes nothing (fail closed)",
	);
	await view.show("c-b", withRows([answered(ask("open"))]));
	assert.equal(
		view.flag(),
		false,
		"the frame that can prove it empty is the one that closes the carried drawer",
	);
});

test("U3 - a carried drawer STAYS over a landing that has its own pending ask", async (t) => {
	const view = await rig(t);
	await view.show("c-a", withRows([ask("open")]));
	await view.show("c-b", withRows([ask("open")]));
	assert.equal(
		view.flag(),
		true,
		"c-b has an ask to show: the carried drawer is this conversation's surface too",
	);
});

/* ========================= the record names the asks it waved off (U10), in the app ==== */

/**
 * Dismiss `waved` on c-a, then land on c-b, whose pending ask the policy opens for: the
 * drawer flag is UP (and policy-opened) when the user goes back to c-a, which is the one
 * path where a stale record and a carried drawer meet.
 */
const dismissThenCarry = async (view) => {
	const waved = ask("open");
	await view.show("c-a", withRows([waved]));
	await view.press("Close asks");
	assert.equal(askDismissals.has("c-a"), true);
	await view.show("c-b", withRows([ask("open")]));
	assert.equal(
		view.flag(),
		true,
		"c-b's drawer is up: the flag is carried to c-a",
	);
	return waved;
};

test("E1 - a partial resolve holds, through the carried drawer: the same waved-off ask keeps c-a shut", async (t) => {
	const view = await rig(t);
	const a = ask("open");
	const b = ask("open");
	await view.show("c-a", withRows([a, b]));
	await view.press("Close asks");
	await view.show("c-b", withRows([ask("open")]));
	assert.equal(view.flag(), true);
	/* a was answered while away; b was not, and a newer ask sits beside it. */
	await view.show("c-a", null);
	await view.show("c-a", withRows([answered(a), b, ask("open")]));
	assert.equal(askDismissals.has("c-a"), true, "b is still outstanding");
	assert.equal(
		view.flag(),
		false,
		"the carried drawer was closed and stays closed",
	);
	assert.equal(view.drawer(), null);
});

test("E2/E3 - resolved while away and a new batch queued: c-a opens a fresh view, frame landing after the mount", async (t) => {
	const view = await rig(t);
	const waved = await dismissThenCarry(view);
	/*
	 * THE REAL APP'S ORDER: the pane mounts on an UNREAD frame and the real one lands a
	 * beat later. The carried drawer is closed at mount (nothing is known yet, and
	 * under-opening is the safe failure), and that close is the POLICY's own, not the
	 * user's - so it must not spend the view's one decision, or the frame that proves the
	 * record stale would arrive to a view that had already decided.
	 */
	await view.show("c-a", null);
	assert.equal(
		view.flag(),
		false,
		"nothing is known yet: the carried drawer is shut",
	);
	await view.show("c-a", withRows([answered(waved), ask("open")]));
	assert.equal(askDismissals.has("c-a"), false, "the record proved stale");
	assert.equal(view.flag(), true, "and the new batch opens a fresh view");
	assert.ok(view.drawer() !== null);
});

test("E2/E3 - the same, when the pane mounts with the frame already resolved", async (t) => {
	const view = await rig(t);
	const waved = await dismissThenCarry(view);
	/*
	 * No unread beat (a story, a rig, a seeded frame): the record must be settled against
	 * the mounting frame BEFORE the carried drawer is judged, or the layout effect would
	 * close the very drawer the view then opens for the new batch.
	 */
	await view.show("c-a", withRows([answered(waved), ask("open")]));
	assert.equal(askDismissals.has("c-a"), false);
	assert.equal(view.flag(), true);
	assert.ok(view.drawer() !== null);
});

test("E2/E3 - settling the record at mount means the carried drawer is never closed and re-opened", async (t) => {
	const view = await rig(t);
	const waved = await dismissThenCarry(view);
	/*
	 * THE END STATE CANNOT TELL THESE TWO PATHS APART, which is why the case before this one
	 * passes either way: without the mount-time settle the layout effect closes the carried
	 * drawer (the record still reads as held), and the passive effect then opens it again for
	 * the new batch - the same open drawer, one close-and-reopen later. That beat is a frame
	 * of the asks vanishing and returning on the one conversation that is supposed to get a
	 * fresh look, so the observable is the flag's WRITES: from the moment the pane mounts, the
	 * drawer flag must never read `false`.
	 */
	const seen = [];
	const stop = useUiPreferencesStore.subscribe((state) => {
		seen.push(state.isAskDrawerOpen);
	});
	t.after(stop);
	await view.show("c-a", withRows([answered(waved), ask("open")]));
	stop();
	assert.equal(
		seen.includes(false),
		false,
		`the carried drawer was closed on the way to being opened again (writes: ${JSON.stringify(seen)})`,
	);
	assert.equal(view.flag(), true);
	assert.ok(view.drawer() !== null);
});

test("U2 - a truncated frame cannot prove a record stale, so a refill beside it stays shut", async (t) => {
	const view = await rig(t);
	const a = ask("open");
	/* The close happened over a bounded PREFIX: one id named of three outstanding. */
	await view.show("c-a", prefixOf([a], 3));
	assert.equal(view.flag(), true);
	await view.press("Close asks");
	assert.equal(askDismissals.has("c-a"), true);
	await view.show("c-b", liveEmpty());
	/* A complete frame that lists none of the named ids: the unnamed two might be any of them. */
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(askDismissals.has("c-a"), true);
	assert.equal(view.flag(), false, "an unknown id list HOLDS");
	/* Only a complete, empty queue settles it; the refill after that opens. */
	await view.show("c-b", liveEmpty());
	await view.show("c-a", liveEmpty());
	assert.equal(askDismissals.has("c-a"), false);
	await view.show("c-b", liveEmpty());
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(view.flag(), true);
});

test("U2 - a sticky asks_truncated flag does not mute the conversation: the record clears on the frame that shows nothing outstanding", async (t) => {
	/*
	 * The core's text budget keeps seven of eight long asks and sets `asks_truncated`, and the
	 * flag STAYS set while the dropped row remains in the projection (see the policy suite's
	 * case of the same name for the four frames and where they come from). Through the real
	 * hook and drawer: close over the prefix, answer everything while away, and the frame that
	 * shows nothing outstanding must forget the record even though the flag is still on it -
	 * which is what lets the next batch open. The first cut read the flag and never did.
	 */
	const view = await rig(t);
	const settled = (count) =>
		Array.from({ length: count }, () => ask("answered"));
	await view.show(
		"c-a",
		prefixOf(
			Array.from({ length: 7 }, () => ask("open")),
			8,
		),
	);
	assert.equal(view.flag(), true, "pending on open over a bounded prefix");
	await view.press("Close asks");
	assert.equal(askDismissals.has("c-a"), true);
	await view.show("c-b", liveEmpty());
	await view.show("c-a", {
		asks: settled(7),
		asks_open: 0,
		asks_truncated: true,
	});
	assert.equal(
		askDismissals.has("c-a"),
		false,
		"complete, nothing outstanding: forgotten, flag or no flag",
	);
	assert.equal(view.flag(), false, "and nothing is pending to open over");
	await view.show("c-b", liveEmpty());
	await view.show("c-a", {
		asks: [ask("open"), ...settled(6)],
		asks_open: 1,
		asks_truncated: true,
	});
	assert.equal(
		view.flag(),
		true,
		"the new batch opens, on a frame whose flag is still set",
	);
	assert.ok(view.drawer() !== null);
});

/**
 * A conversation whose only ask is already answered: the policy leaves it alone
 * (`nothing-pending`), and the drawer stays up if it is opened over it (a settled row is
 * history, #864). It is where a USER-opened drawer can live without the drawer's own
 * "door-less mount over an empty queue closes itself" rule (#864) taking it away.
 */
const settledOnly = () => withRows([ask("answered")]);

test("a drawer the USER opened follows them onto a dismissed conversation, as it always did", async (t) => {
	const view = await rig(t);
	/*
	 * The SAME waved-off ask on the way back: a different one would make the record stale
	 * (the waved-off ask would no longer be outstanding), and this case would then be
	 * about a conversation that is not dismissed any more - it would pass for that reason
	 * and prove nothing about the user's own drawer.
	 */
	const waved = ask("open");
	await view.show("c-b", withRows([waved]));
	await view.press("Close asks");
	assert.equal(askDismissals.has("c-b"), true);
	await view.show("c-a", settledOnly());
	await act(async () => {
		useUiPreferencesStore.getState().setAskDrawerOpen(true, "session");
	});
	assert.equal(view.flag(), true, "the user's own open on c-a");
	await view.show("c-b", withRows([waved]));
	assert.equal(askDismissals.has("c-b"), true, "c-b is still dismissed");
	assert.equal(
		view.flag(),
		true,
		"a drawer the user opened is theirs to keep: it follows them, as it always did",
	);
});

test("provenance does not outlive the flag: a policy open, a close, then a hand-open is the user's", async (t) => {
	const view = await rig(t);
	// The policy opens c-a; the user closes it. The provenance must die with the flag.
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(view.flag(), true);
	await view.press("Close asks");
	// c-b is dismissed too.
	const waved = ask("open");
	await view.show("c-b", withRows([waved]));
	await view.press("Close asks");
	assert.equal(askDismissals.has("c-b"), true);
	// The user now opens the drawer by hand over a conversation that keeps it...
	await view.show("c-c", settledOnly());
	await act(async () => {
		useUiPreferencesStore.getState().setAskDrawerOpen(true, "session");
	});
	assert.equal(view.flag(), true);
	// ...and walks onto the dismissed conversation: a stale provenance would close it.
	await view.show("c-b", withRows([waved]));
	assert.equal(askDismissals.has("c-b"), true, "c-b is still dismissed");
	assert.equal(
		view.flag(),
		true,
		"a stale policy provenance closed a drawer the user opened by hand",
	);
});

/* ==================== D1: the open policy's live region (design review round 1) ==== */

test("D1 - a policy open speaks one sentence in the live region; a door press and a refresh do not", async (t) => {
	const view = await rig(t);
	const region = () => view.container.querySelector("output");
	/*
	 * THE PANE FIRST COMMITS OVER AN UNREAD FRAME (nothing opens yet): that commit is the
	 * one that must already carry the region, with empty text - a region that mounts
	 * together with its content is frequently not announced (design review round 1, D1).
	 */
	await view.show("c-a", null);
	assert.ok(
		region(),
		"the region is mounted with the pane, before it has anything to say",
	);
	assert.equal(
		region().textContent,
		"",
		"and it is silent until a policy open",
	);
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(
		region().textContent,
		"Opened your questions: 1 question waiting.",
		"one sentence, built from the chip's own count",
	);
	await view.press("Close asks");
	assert.equal(
		region().textContent,
		"",
		"cleared on close, so a later open can speak again",
	);
	/*
	 * THE READER'S OWN DOOR IS SILENT: reopen by hand and refresh the queue - the sentence
	 * is for an appearance the reader did not cause (design review round 1, D1).
	 */
	await act(async () => {
		useUiPreferencesStore.getState().setAskDrawerOpen(true, "session");
	});
	assert.equal(region().textContent, "", "a press on a door writes nothing");
	await view.show("c-a", withRows([ask("open"), ask("open")]));
	assert.equal(
		region().textContent,
		"",
		"a queue refresh is not an appearance",
	);
});

/*
 * U8, SCOPED TO THE ARM THE HOOK CAN ACTUALLY SEE (UX round 2). The settle writes the
 * region while the drawer stays open. The shipped drawer closes itself over an emptied
 * queue in the same frame, and the close clears the region - so the sentence is never
 * left stale, but it is also not heard in the single-ask case. This pins the hook's own
 * side of that: the transition, the sentence, and the fact that the hook does not close
 * the drawer. The end-to-end arm is the drawer's, and the PR note is scoped to match.
 */
test("U8 - the live region speaks the settled clause when the queue empties with the drawer still open", async () => {
	const Harness = ({ view }) => {
		const text = useAskOpenPolicy({
			sessionId: "c-u8",
			composerId: "c-u8",
			view,
			overlayPresentation: () => false,
		});
		return h("output", { "data-u8-announcer": "" }, text);
	};
	// Store state is shared across this file: start from the closed drawer the arm assumes.
	useUiPreferencesStore.getState().setAskDrawerOpen(false, "session");
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const render = async (view) =>
		act(async () => root.render(h(Harness, { view })));
	await render(askQueueView(withRows([ask("open")])));
	const region = () => container.querySelector("output")?.textContent;
	assert.equal(region(), "Opened your questions: 1 question waiting.");
	await render(askQueueView(withRows([])));
	assert.equal(useUiPreferencesStore.getState().isAskDrawerOpen, true);
	assert.equal(region(), "All asks settled.");
	await act(async () => root.unmount());
	container.remove();
});

test("D1 - the drawer's own empty close clears the sentence, and a fresh view re-announces", async (t) => {
	const view = await rig(t);
	const region = () => view.container.querySelector("output");
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(
		region().textContent,
		"Opened your questions: 1 question waiting.",
	);
	await view.show("c-a", liveEmpty());
	assert.equal(
		view.flag(),
		false,
		"the drawer closed itself over the emptied queue (#864)",
	);
	assert.equal(region().textContent, "", "the close cleared the sentence");
	await view.show("c-b", liveEmpty());
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(
		region().textContent,
		"Opened your questions: 1 question waiting.",
		"a new view's policy open speaks again",
	);
});

test("D1 - the region lives in chat-content, before the drawer gate, and not in the drawer", async () => {
	const { readFileSync } = await import("node:fs");
	const content = readFileSync(
		"src/renderer/src/features/chat/components/chat-content.tsx",
		"utf8",
	);
	const region = content.indexOf('aria-live="polite"');
	const gate = content.indexOf("{sessionAsksOpen && (");
	assert.ok(region !== -1, "the live region is gone from chat-content");
	assert.ok(
		gate !== -1 && region < gate,
		"the region must be mounted by the pane itself, before the drawer gate: a region that mounts together with its content is frequently not announced",
	);
	assert.match(content, HOOK_RETURN);
	const drawer = readFileSync(
		"src/renderer/src/features/chat/components/asks/ask-drawer.tsx",
		"utf8",
	);
	assert.ok(
		!drawer.includes("aria-live"),
		"the region must not live in the drawer (design review round 1, D1: it mounts with the open)",
	);
});

/* ============================================ the call site, pinned by source ==== */

test("ChatContent calls the hook with the conversation, the composer key and the queue view", async () => {
	const { readFileSync } = await import("node:fs");
	const source = readFileSync(
		"src/renderer/src/features/chat/components/chat-content.tsx",
		"utf8",
	);
	assert.match(
		source,
		HOOK_CALL,
		"the open policy is no longer wired at the mount that owns the drawer",
	);
	assert.match(
		source,
		HOOK_OVERLAY,
		"the mount no longer hands the policy its presentation fact: below the dock breakpoint an auto-open would cover and inert the conversation",
	);
	assert.match(
		source,
		HOOK_OVERLAY_READER,
		"the presentation fact no longer reads the measured row through `canvasPaneMode`; a render-time boolean would answer with the pre-measurement row",
	);
	assert.match(source, HOOK_IMPORT);
	const wired = source.indexOf("useAskOpenPolicy({");
	const viewDecl = source.indexOf("const sessionAsksView = useMemo(");
	assert.ok(
		viewDecl !== -1 && wired > viewDecl,
		"the hook reads the view, so it must be called after the view is built",
	);
});

test("the wiring leaves the composer's routing alone", async () => {
	const { readFileSync } = await import("node:fs");
	const hook = readFileSync(
		"src/renderer/src/features/chat/use-ask-open-policy.ts",
		"utf8",
	);
	for (const forbidden of [
		"sendToAsk",
		"askAnswering",
		"askComposerPlaceholder",
		"freeForm",
		"setComposerText",
	]) {
		assert.ok(
			!hook.includes(forbidden),
			`the open policy must not touch the composer's routing (${forbidden})`,
		);
	}
});

/* ==================================== the resumed conversation's first frame ==== */

/*
 * THE OPERATOR'S SCREENSHOT, AS A REGRESSION (the resumed-ask fix).
 *
 * The durable checkpoint of a resumed conversation carries no ask claim, and
 * the aggregate index answers for it a few milliseconds later. The failure was
 * a copy claim, not a layout one: the session drawer rendered "This runtime
 * doesn't support queued asks." while the read was merely unfinished. So this
 * mounts the REAL drawer over the REAL resolver's answer for the claimless
 * frame - first with the aggregate in flight, then with its rows - and asserts
 * the two bodies and the absent unsupported copy.
 */
const mountDrawerFor = async (t, frontend) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(
			h(AskDrawer, {
				frontend,
				scope: "session",
				onClose: () => {},
			}),
		);
	});
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	return container;
};

test("a claimless frame whose aggregate is still in flight reads 'Reading the asks…', never 'doesn't support queued asks'", async (t) => {
	/* The exact frame a resumed checkpoint produces: present, no claim. */
	const claimless = { asks: null, asks_open: null, asks_truncated: null };
	const frame = resolveSessionAskFrame("fa1107000001", claimless, {
		rows: null,
		capability: "unknown",
	});
	assert.equal(
		frame,
		null,
		"the resolver's pending answer is the drawer's unread frame",
	);

	const container = await mountDrawerFor(t, frame);
	assert.match(
		container.textContent,
		/Reading the asks…/,
		"the in-flight read must say it is reading",
	);
	assert.doesNotMatch(
		container.textContent,
		/don't support queued asks|doesn't support queued asks/,
		"no read may be worded as an unsupported runtime while it is pending",
	);
	assert.doesNotMatch(container.textContent, /Asks unavailable/);
});

test("the same claimless frame resolves to the aggregate's rows and renders the question", async (t) => {
	const claimless = { asks: null, asks_open: null, asks_truncated: null };
	const entry = {
		ask_id: "a-1",
		session_id: "fa1107000001",
		created_at: Date.now() - 60_000,
		expires_at: Date.now() + 3_600_000,
		timeout_s: 3600,
		urgent: false,
		status: "open",
		delivered: false,
		questions: [
			{
				id: "environment",
				question: "Which environment?",
				options: [{ label: "staging" }],
			},
		],
	};
	const frame = resolveSessionAskFrame("fa1107000001", claimless, {
		rows: [entry],
		capability: "live",
	});
	assert.notEqual(frame, null);

	const container = await mountDrawerFor(t, frame);
	assert.match(
		container.textContent,
		/Which environment\?/,
		"the aggregate's row must render as a card",
	);
	assert.doesNotMatch(container.textContent, /Reading the asks…/);
	assert.doesNotMatch(container.textContent, /doesn't support queued asks/);
});

/*
 * D5 / m2, DRIVEN THROUGH THE HOOK (review round 1): the sheet presentation is a
 * FACT the view decides on, so both consequences are observable here - the refusal
 * with the sentence that stands in for the open, and the carried-open close.
 */
test("D5 - the sheet presentation leaves the drawer shut, speaks the queue's clause, and widening later does not open it", async () => {
	const Harness = ({ view, overlay }) => {
		const text = useAskOpenPolicy({
			sessionId: "c-sheet",
			composerId: "c-sheet",
			view,
			overlayPresentation: () => overlay,
		});
		return h("output", { "data-sheet-announcer": "" }, text);
	};
	useUiPreferencesStore.getState().setAskDrawerOpen(false, "session");
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const render = async (view, overlay) =>
		act(async () => root.render(h(Harness, { view, overlay })));
	const region = () => container.querySelector("output")?.textContent;
	await render(askQueueView(withRows([ask("open")])), true);
	assert.equal(
		useUiPreferencesStore.getState().isAskDrawerOpen,
		false,
		"an auto-open must not cover and inert the conversation",
	);
	assert.equal(
		region(),
		"1 question waiting.",
		"the refusal still tells a reader who cannot see the chip that asks are waiting",
	);
	/*
	 * THE LEAVE IS FINAL FOR THE VIEW: a wider row is not a user asking for the
	 * drawer, so the decision is not un-spent (the policy comment says why).
	 */
	await render(askQueueView(withRows([ask("open")])), false);
	assert.equal(useUiPreferencesStore.getState().isAskDrawerOpen, false);
	/*
	 * AND THE SENTENCE GOES WHEN THE WAITING DOES (agent review round 2, m-r2-3): the
	 * refusal speaks over a SHUT drawer, so neither the close watch nor the open-drawer
	 * settle can ever end it - a queue that emptied left "1 question waiting." standing
	 * for the rest of the mount.
	 */
	await render(askQueueView(withRows([])), false);
	assert.equal(
		region(),
		"",
		"nothing is waiting and nothing is up: the region has nothing true left to say",
	);
	await act(async () => root.unmount());
	container.remove();
});

test("m2 - a carried open is closed as a withdrawal under the sheet, and kept when docked", async () => {
	const Harness = ({ view, overlay }) => {
		const text = useAskOpenPolicy({
			sessionId: "c-carried",
			composerId: "c-carried",
			view,
			overlayPresentation: () => overlay,
		});
		return h("output", {}, text);
	};
	const mount = async (overlay) => {
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		await act(async () =>
			root.render(
				h(Harness, { view: askQueueView(withRows([ask("open")])), overlay }),
			),
		);
		return { root, container };
	};
	/* The sheet: the flag outlived the conversation switch, so the view closes it. */
	useUiPreferencesStore.getState().setAskDrawerOpen(true, "session");
	const sheet = await mount(true);
	assert.equal(
		useUiPreferencesStore.getState().isAskDrawerOpen,
		false,
		"a modal sheet must not be carried onto a view with the keyboard on <body>",
	);
	await act(async () => sheet.root.unmount());
	sheet.container.remove();
	/* Docked: the same carried flag follows the user, as it always did. */
	useUiPreferencesStore.getState().setAskDrawerOpen(true, "session");
	const docked = await mount(false);
	assert.equal(useUiPreferencesStore.getState().isAskDrawerOpen, true);
	useUiPreferencesStore.getState().setAskDrawerOpen(false, "session");
	await act(async () => docked.root.unmount());
	docked.container.remove();
});
