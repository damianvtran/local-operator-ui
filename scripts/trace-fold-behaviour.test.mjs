import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE FOLD'S BEHAVIOURS, driven through the SHIPPED component.
 *
 * `trace-fold-model.test.mjs` asserts the ARITHMETIC (what folds, what the
 * summary says, the span, the live clause). This file asserts what the pure
 * model cannot: when the fold is OPEN. Those are the rules the operator's two
 * reports are about, and the failure they guard against is exactly the kind
 * nobody sees in a still:
 *
 *   - a group that ARRIVES OPEN (the shipped defect: auto-opened for the newest
 *     turn and never closed, so a finished turn was a wall of expanded groups);
 *   - a fold that closes UNDER THE READER while its conversation updates -
 *     which is every close this component used to own. The 2026-09-27 report
 *     is the spec now: "they shouldn't be closed/contracted simply by state
 *     updates if they've been explicitly opened." The condense #537 shipped
 *     (close once, when the section stops being live) was written for the
 *     auto-open that no longer exists; with groups arriving condensed its
 *     remaining client was the READER'S OWN fold - measured on the rig closing
 *     at every turn end (`expanded true -> false`) - so the close is gone and
 *     the reader's press is the only one left, in BOTH directions: an
 *     explicitly-closed fold must not be re-opened by updates either.
 *
 * WHY A MOUNT AND NOT A FRAME. A frame says what the condensed and expanded
 * states LOOK like; it cannot say why a fold that was open is now closed, and
 * the closes this file polices are transitions with guards rather than states.
 * jsdom has no layout engine, so "the rows are visible" is asserted as the
 * component's own contract - a text-only exit retains rows until height
 * completion or the 240ms missing-event bound; steady closed bodies have no
 * rows, and media folds swap immediately - never as geometry. Pixels live on the rig (`scripts/scroll-shift-evidence.mjs`) and in
 * `docs/evidence/scroll-shift/`.
 *
 * The harness is this repository's committed one for a rendered surface: esbuild
 * bundles the shipped component against the renderer's own aliases and React
 * stays external, so the mounted tree shares THIS process's `act`; the DOM is
 * jsdom with a real `react-dom/client` root, as `backend-settings-collapse.test.mjs`
 * does.
 */

// React DOM feature-detects input events at import time, so give it a document
// before loading it rather than activating its legacy IE event polyfill.
const bootstrapDOM = new JSDOM("<!doctype html><html><body></body></html>", {
	// `useNowMs` arms `window.setInterval`, which jsdom only owns when it is
	// visual; the fold's clock is asserted below, so the window must have one.
	pretendToBeVisual: true,
});
/*
 * jsdom's window IS the DOM, but it is not the global environment the bundled
 * component runs in: components here reference `HTMLElement`/`Element` as bare
 * globals, which jsdom defines on its window and Node does not define at all.
 */
for (const key of Object.getOwnPropertyNames(bootstrapDOM.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis) continue;
	try {
		globalThis[key] = bootstrapDOM.window[key];
	} catch {
		// A few of jsdom's own accessors refuse to be read out of context; the
		// ones the components need are plain constructors and do not.
	}
}
globalThis.window = bootstrapDOM.window;
globalThis.document = bootstrapDOM.window.document;
// React 18's `act` refuses to work, and warns per call, unless the environment
// says it is a test one (`scripts/browser-file-transfer-row.test.mjs:48`'s
// rule); without it every act() below floods stderr (agent review R5).
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// CSS motion is not simulated by jsdom. The query is a controllable negative
// control: reduction must remove the exit body immediately, not after a timer.
let reduceMotion = false;
window.matchMedia = () => ({
	matches: reduceMotion,
	addEventListener() {},
	removeEventListener() {},
});
const { createRoot } = await import("react-dom/client");
after(() => {
	bootstrapDOM.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
});

const bundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			export { TraceFold } from "./src/renderer/src/features/chat/components/trace/trace-fold";
			export { Disclosure } from "./src/renderer/src/shared/components/ui/disclosure";
			export { foldSummary, foldSummarySpec, foldUnitSeparator } from "./src/renderer/src/features/chat/canonical/trace-fold-model";
			export { setLocale } from "./src/renderer/src/shared/i18n";
			export { createElement };
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	// The renderer's aliases are tsconfig paths, not node resolutions.
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	// React stays external so the bundle shares ONE copy with this file's own
	// imports: two copies give the component a different dispatcher than the one
	// `act` drives. `packages: "external"` is what keeps react-dom's own CJS
	// internals out of an ESM bundle, where its `require("react")` cannot resolve.
	external: ["react", "react-dom", "react/jsx-runtime"],
	packages: "external",
	// Stylesheets carry no assertion here and Node cannot import them.
	loader: { ".css": "empty" },
	jsx: "automatic",
	write: false,
});

// Written to a real file rather than imported as a data: URL: modules resolved
// from a data: URL have no base path for the renderer's aliases.
const bundlePath = new URL(
	"./_trace-fold-behaviour.bundle.mjs",
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
after(() => unlink(bundlePath).catch(() => {}));

const {
	TraceFold,
	Disclosure,
	createElement,
	foldSummary,
	foldSummarySpec,
	foldUnitSeparator,
	setLocale,
} = await import(bundlePath.href);

/**
 * Controlled the way the transcript drives it, so the mount exercises the
 * SHIPPED contract rather than a self-managed fold: `open` comes in, the
 * press is reported upward, and the harness keeps that state across
 * re-renders the way the transcript's registry does (`fold-open.ts`).
 */
const ControlledFold = ({ initialOpen = false, rowMedia, ...props }) => {
	const [open, setOpen] = React.useState(initialOpen);
	return createElement(
		TraceFold,
		{ ...props, open, onOpenChange: setOpen },
		createElement("span", { "data-testid": "fold-row" }, "row"),
		rowMedia,
	);
};

/** The running call the frames use: `wait` blocks for an hour, named in words. */
const LIVE = { verb: "Running", object: "pnpm vitest run" };

// Top-level (biome's `useTopLevelRegex`): the copy these assertions pin.
const SUMMARY_MIXED = /3 shell · 1 python/;
const SUMMARY_UPDATED = /4 shell · 1 python/;
const SUMMARY_GROWN = /5 shell · 1 python/;
const NEVER_A_ZERO = /0s/;
const LIVE_SPAN_SECONDS = /^4[45]s$/;
const BIDI_ISOLATES = /[\u2066-\u2069]/g;
const SHRINK_LIVE_RE = /shrink-\[100000\]/;

const element = (props) =>
	createElement(ControlledFold, {
		summary: { units: ["3 shell", "1 python"], prose: false },
		recordIds: ["t0"],
		...props,
	});

const mount = async (t, props) => {
	/* Teardown is armed FIRST, so a throw anywhere in a body still unmounts. */
	const mounted = {};
	t.after(async () => {
		await act(async () => {
			mounted.root?.unmount();
		});
		mounted.container?.remove();
	});
	mounted.container = document.createElement("div");
	document.body.appendChild(mounted.container);
	mounted.render = async (next) => {
		await act(async () => {
			mounted.root.render(element(next));
		});
	};
	await act(async () => {
		mounted.root = createRoot(mounted.container);
		mounted.root.render(element(props));
	});
	return mounted;
};

const rows = (mounted) =>
	mounted.container.querySelectorAll('[data-testid="fold-row"]').length;
const liveClause = (mounted) =>
	mounted.container.querySelector("[data-fold-live]")?.textContent ?? null;
const spanText = (mounted) =>
	mounted.container.querySelector("[data-fold-span]")?.textContent ?? null;
const click = async (mounted, finish = true) => {
	const trigger = mounted.container.querySelector("button");
	assert.ok(trigger, "the fold's trigger exists");
	await act(async () => {
		trigger.dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
	if (finish && trigger.getAttribute("aria-expanded") === "false") {
		await finishExit(mounted);
	}
};

// Dispatch the browser's completion, not an assertion about jsdom geometry.
const finishExit = async (mounted, propertyName = "grid-template-rows") => {
	const body = mounted.container.querySelector("[data-disclosure-body]");
	if (!body) return;
	const event = new window.Event("transitionend", { bubbles: true });
	Object.defineProperty(event, "propertyName", { value: propertyName });
	await act(async () => body.dispatchEvent(event));
};

/*
 * The media is a stand-in here on purpose: this file bundles the FOLD, and the
 * real strip pulls this repository's MUI tree in through `CanonicalImage`,
 * which node's ESM resolver will not take (the same reason
 * `chat-image-expand.test.mjs` bundles its picture components its own way).
 * What this file asserts is the FOLD's half: the media is on screen while the
 * group is condensed, gone when the reader opens it, and the same node across
 * the live-to-settled transition.
 *
 * THE PICTURE'S OWN HALF IS NOT ASSERTED HERE, and that is now stated rather
 * than implied (agent review round 1, P2: the body claimed node identity on the
 * `[data-fold-media]` subtree's `<img>` while this file's media was a `<span>`,
 * so the claim had no assertion behind it in either file). The `<img>`'s survival
 * across the settle is asserted in `chat-image-expand.test.mjs`, which mounts the
 * real `TraceFold` + `FoldMedia` + `CanonicalImage` + `ImageAttachment` tree; the
 * name of that test says which node it holds. Anything this file says about a
 * picture is about the SLOT the fold reserves for one.
 */
const mediaStrip = () =>
	createElement("span", { "data-testid": "fold-media" }, "picture");

test("aggregate exit retains rows only until height completes, inert immediately", async (t) => {
	const mounted = await mount(t, { span: null, live: null });
	await click(mounted);
	await click(mounted, false);
	const body = mounted.container.querySelector("[data-disclosure-body]");
	assert.equal(rows(mounted), 1, "the exit has a body to interpolate");
	assert.equal(body.getAttribute("aria-hidden"), "true");
	assert.equal(body.hasAttribute("inert"), true);
	await finishExit(mounted, "opacity");
	assert.equal(
		rows(mounted),
		1,
		"opacity must not truncate the height transition",
	);
	await finishExit(mounted);
	assert.equal(rows(mounted), 0, "closed steady state retains no payload");
});

test("rapid reopen ignores a stale close completion", async (t) => {
	const mounted = await mount(t, { span: null, live: null });
	await click(mounted);
	await click(mounted, false);
	await click(mounted);
	await finishExit(mounted);
	const body = mounted.container.querySelector("[data-disclosure-body]");
	assert.equal(rows(mounted), 1);
	assert.equal(body.getAttribute("aria-hidden"), "false");
	assert.equal(body.hasAttribute("inert"), false);
});

test("cancelled transitions cannot keep a closed payload mounted indefinitely", async (t) => {
	const mounted = await mount(t, { span: null, live: null });
	await click(mounted);
	await click(mounted, false);
	await act(async () => new Promise((resolve) => setTimeout(resolve, 260)));
	assert.equal(
		rows(mounted),
		0,
		"the bounded fallback releases a missing end event",
	);
});

test("reduced motion closes without transient retention", async (t) => {
	reduceMotion = true;
	t.after(() => {
		reduceMotion = false;
	});
	const mounted = await mount(t, { span: null, live: null });
	await click(mounted);
	await click(mounted, false);
	assert.equal(rows(mounted), 0);
});

test("default-off disclosures retain immediate unmount and original body markup", async (t) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	await act(async () =>
		root.render(
			createElement(
				Disclosure,
				{
					summary: "Tool detail",
				},
				createElement("span", { "data-testid": "fold-row" }, "payload"),
			),
		),
	);
	const mounted = { container };
	await click(mounted);
	assert.equal(rows(mounted), 1);
	assert.equal(container.querySelector("[data-disclosure-body]"), null);
	await click(mounted, false);
	assert.equal(rows(mounted), 0);
});

test("a media fold swaps its image atomically, with no duplicate exit-retained row", async (t) => {
	const mounted = await mount(t, {
		span: null,
		live: null,
		rowMedia: createElement("img", {
			src: "expanded-fixture",
			alt: "Expanded picture",
		}),
		condensedMedia: () =>
			createElement("img", { src: "strip-fixture", alt: "Condensed picture" }),
	});
	for (let press = 0; press < 4; press += 1) {
		assert.equal(
			mounted.container.querySelectorAll("img").length,
			1,
			"exactly one presentation at every swap",
		);
		if (
			mounted.container
				.querySelector("button")
				.getAttribute("aria-expanded") === "false"
		) {
			assert.equal(
				mounted.container.querySelector("[data-disclosure-body]"),
				null,
				"a closed media fold must not retain the outgoing representation",
			);
		}
		await click(mounted, false);
	}
	assert.equal(mounted.container.querySelectorAll("img").length, 1);
});

test("the first media arriving while open does not remount existing tool content", async (t) => {
	const mounted = await mount(t, { span: null, live: null });
	await click(mounted);
	const row = mounted.container.querySelector('[data-testid="fold-row"]');
	await mounted.render({
		span: null,
		live: null,
		rowMedia: createElement("img", {
			src: "expanded-fixture",
			alt: "Expanded picture",
		}),
		condensedMedia: () =>
			createElement("img", { src: "strip-fixture", alt: "Condensed picture" }),
	});
	assert.ok(
		mounted.container.querySelector('[data-testid="fold-row"]') === row,
		"changing media availability must not reset already-open tool disclosures",
	);
	assert.equal(mounted.container.querySelectorAll("img").length, 1);
	await click(mounted, false);
	assert.equal(rows(mounted), 0, "the later media close is atomic");
	assert.equal(mounted.container.querySelectorAll("img").length, 1);
});

test("a condensed run keeps the pictures its rows would have drawn", async (t) => {
	/*
	 * The operator's report, as a behaviour: a group that has produced a picture
	 * is condensed, and the picture is on screen anyway. Before this, the only
	 * way to the artifact was the very press condensing exists to make
	 * unnecessary.
	 */
	const mounted = await mount(t, {
		span: null,
		live: null,
		sectionLive: false,
		condensedMedia: () => mediaStrip(),
	});
	assert.equal(rows(mounted), 0, "the group arrives condensed");
	assert.ok(
		mounted.container.querySelector('[data-testid="fold-media"]'),
		"and the picture it produced is on screen anyway",
	);

	/* Pressing is what puts the strip away - the rows draw the picture then. */
	await click(mounted);
	assert.equal(rows(mounted), 1);
	assert.equal(
		mounted.container.querySelector('[data-testid="fold-media"]'),
		null,
		"open, the rows draw their own media and the strip would double it",
	);
});

test("a run with no pictures is the group it was", async (t) => {
	/*
	 * The overwhelmingly common case: the fold must not grow a slot, a rule or an
	 * empty row for an image nobody produced. The wrapper's own child count is
	 * the claim - the disclosure, and nothing beside it.
	 */
	const mounted = await mount(t, {
		span: null,
		live: null,
		sectionLive: false,
		condensedMedia: undefined,
	});
	assert.equal(
		mounted.container.querySelector('[data-testid="fold-media"]'),
		null,
	);
	assert.equal(
		mounted.container.firstElementChild.childElementCount,
		1,
		"the condensed fold is its header and nothing else",
	);
});

test("the picture does not flicker at the settle transition", async (t) => {
	/*
	 * The manager's second question, as an assertion a still cannot make. The
	 * image a call wrote lands WHILE the run is live, and the group is condensed
	 * in both windows (a fold arrives condensed; only the reader opens it). The
	 * risk is not that the picture is missing - it is that the settle transition
	 * re-mounts it, which the eye reads as a flicker and which a fresh `img` pays
	 * for again in decode time.
	 */
	const mounted = await mount(t, {
		span: { startedAtMs: 1_000, endedAtMs: 11_000, running: true },
		live: LIVE,
		sectionLive: true,
		condensedMedia: () => mediaStrip(),
	});
	const liveNode = mounted.container.querySelector(
		'[data-testid="fold-media"]',
	);
	assert.ok(liveNode, "the picture is there while the run is still going");

	// The section ends and its last call settles: the one event that condenses.
	await mounted.render({
		span: { startedAtMs: 1_000, endedAtMs: 23_000, running: false },
		live: null,
		sectionLive: false,
		condensedMedia: () => mediaStrip(),
	});
	assert.equal(
		mounted.container.querySelector('[data-testid="fold-media"]'),
		liveNode,
		"the same node survives the transition rather than a fresh one",
	);
	assert.equal(
		liveClause(mounted),
		null,
		"the header is the part that settles",
	);
});

test("a group arrives condensed and names the running call", async (t) => {
	const mounted = await mount(t, {
		span: { startedAtMs: 1_000, endedAtMs: 23_000, running: false },
		live: LIVE,
	});
	assert.equal(rows(mounted), 0, "the rows are not on screen until asked for");
	assert.equal(liveClause(mounted), "Running pnpm vitest run");
	assert.equal(spanText(mounted), "22s", "first start to last completion");
	assert.match(mounted.container.textContent, SUMMARY_MIXED);
	/*
	 * The yield factor (see the summary's `data-fold-summary` pin): the live
	 * clause pays the row's deficit, so the counts keep their one-line width
	 * while the name truncates - D1's priority - and the summary's own wrap is
	 * the backstop under it, taken only once this clause has no width left to
	 * give. `chat-alignment-geometry.mjs` is where the pair's numbers are
	 * measured on the rendered DOM; the factor is an order of magnitude above
	 * the summary's default because 999 still left the counts 0.05px short and
	 * wrapped them (measured, Chrome, 1280px).
	 */
	const clause = mounted.container.querySelector("[data-fold-live]");
	assert.ok(clause, "the live clause is on screen");
	assert.ok(
		String(clause.className).includes("shrink-[100000]"),
		"the name is the element that yields",
	);
});

test("the reader's press opens it, and conversation updates leave it open", async (t) => {
	const mounted = await mount(t, {
		span: { startedAtMs: 1_000, endedAtMs: 23_000, running: false },
		live: LIVE,
	});
	await click(mounted);
	assert.equal(rows(mounted), 1, "the press is the one thing that opens it");
	assert.equal(
		liveClause(mounted),
		null,
		"the live clause yields to the live row it would restate",
	);
	// The section keeps running and the counts update: nothing may close it.
	await mounted.render({
		summary: { units: ["4 shell", "1 python"], prose: false },
		span: { startedAtMs: 1_000, endedAtMs: 23_000, running: true },
		live: LIVE,
	});
	assert.equal(
		rows(mounted),
		1,
		"an update to a running section never closes the reader's fold",
	);
	assert.match(mounted.container.textContent, SUMMARY_UPDATED);
	/*
	 * THE LIVE-AND-IDLE WINDOW: the run's calls have all settled but the TURN is
	 * still finishing. Updates keep arriving here - the target of the operator's
	 * report - and the fold is the reader's throughout.
	 */
	await mounted.render({
		summary: { units: ["4 shell", "1 python"], prose: false },
		span: { startedAtMs: 1_000, endedAtMs: 23_000, running: false },
		live: null,
	});
	assert.equal(
		rows(mounted),
		1,
		"a live section with nothing in flight does not close the reader's fold",
	);
	/*
	 * THE SECTION'S OWN END - the event the shipped condense closed on, and the
	 * close the 2026-09-27 report rules out for an explicitly-opened fold:
	 * "they shouldn't be closed/contracted simply by state updates if they've
	 * been explicitly opened." Measured on the rig before this change: the fold
	 * went `expanded true -> false` on this exact transition, at every turn end.
	 */
	await mounted.render({
		summary: { units: ["4 shell", "1 python"], prose: false },
		span: { startedAtMs: 1_000, endedAtMs: 45_000, running: false },
		live: null,
	});
	assert.equal(
		rows(mounted),
		1,
		"the section's end does not close a fold the reader opened",
	);
	// And the next turn's updates find it exactly as the reader left it.
	await mounted.render({
		summary: { units: ["4 shell", "1 python"], prose: false },
		span: { startedAtMs: 46_000, endedAtMs: null, running: true },
		live: LIVE,
	});
	assert.equal(
		rows(mounted),
		1,
		"a fold the reader opened survives the next turn's updates too",
	);
});

test("the reader's own press is the only close, in both directions", async (t) => {
	const mounted = await mount(t, {
		span: { startedAtMs: 1_000, endedAtMs: 23_000, running: false },
		live: LIVE,
	});
	await click(mounted);
	assert.equal(rows(mounted), 1);
	await click(mounted);
	assert.equal(rows(mounted), 0, "the reader can always put it back");
	/*
	 * BOTH DIRECTIONS (the report's own ask): a fold the reader CLOSED is as much
	 * theirs as one they opened, and no update may re-open it - the close is a
	 * decision, not a default.
	 */
	await mounted.render({
		summary: { units: ["5 shell", "1 python"], prose: false },
		span: { startedAtMs: 1_000, endedAtMs: null, running: true },
		live: LIVE,
	});
	assert.equal(
		rows(mounted),
		0,
		"a fold the reader closed is not re-opened by updates",
	);
	assert.match(mounted.container.textContent, SUMMARY_GROWN);
	// And their next press opens it again, for good.
	await click(mounted);
	await mounted.render({
		summary: { units: ["6 shell", "1 python"], prose: false },
		span: { startedAtMs: 1_000, endedAtMs: null, running: true },
		live: LIVE,
	});
	assert.equal(
		rows(mounted),
		1,
		"re-opening is the reader's, and stays open under updates",
	);
});

test("the section ending while the fold is open never closes it", async (t) => {
	/*
	 * THE TRANSITION THIS PINS: the section was LIVE and stops being so while the
	 * reader watches. On the unfixed tree that transition armed and fired the
	 * component's own condense (`!sectionLive && armed && live === null`) and shut
	 * the reader's fold; the fixed component has no condense to fire. `sectionLive`
	 * is not part of this component's contract any more - it rides along so THIS
	 * case can drive the old trigger on the base tree in a before/after swap.
	 */
	const mounted = await mount(t, {
		span: { startedAtMs: 1_000, endedAtMs: null, running: true },
		live: LIVE,
		sectionLive: true,
	});
	await click(mounted);
	assert.equal(rows(mounted), 1, "the press is the one thing that opens it");
	await mounted.render({
		span: { startedAtMs: 1_000, endedAtMs: 23_000, running: false },
		live: null,
		sectionLive: false,
	});
	assert.equal(
		rows(mounted),
		1,
		"a section ending under the reader never closes their fold",
	);
});

test("a fold the reader opens after its section ended stays open", async (t) => {
	// The restored-history shape, and the failed-row jump's: the fold has never
	// been live in this mount, and nothing about its section's state changes
	// what the reader's press means.
	const mounted = await mount(t, {
		span: null,
		live: null,
	});
	await click(mounted);
	assert.equal(rows(mounted), 1);
	await mounted.render({ span: null, live: null });
	assert.equal(rows(mounted), 1, "its section ended before the reader arrived");
});

test("no stamps, no clock - and never a `0s`", async (t) => {
	const mounted = await mount(t, {
		span: null,
		live: null,
	});
	assert.equal(
		spanText(mounted),
		null,
		"a run that cannot date itself renders no duration at all",
	);
	assert.doesNotMatch(mounted.container.textContent, NEVER_A_ZERO);
	// A sub-second span reads in the rows' own tenths, never as `0s`.
	await mounted.render({
		span: { startedAtMs: 1_000, endedAtMs: 1_300, running: false },
		live: null,
	});
	assert.equal(spanText(mounted), "0.3s");
});

test("a live span computes against now and keeps ticking", async (t) => {
	// Started 45s ago and still in flight: the header reads the elapsed span,
	// and the clock interval is armed while it runs.
	const mounted = await mount(t, {
		span: { startedAtMs: Date.now() - 45_000, endedAtMs: null, running: true },
		live: LIVE,
	});
	assert.match(spanText(mounted) ?? "", LIVE_SPAN_SECONDS);
});

/*
 * The operator's nine-type run (2026-10-01 report), as the header's own
 * composition reads it: six fetches for the `searches` class, one task, two
 * browser calls, and the six singleton kinds the report names.
 */
const MANY_TYPES_ACTIONS = [
	...Array.from({ length: 6 }, () => ({ name: "web_fetch", failed: false })),
	{ name: "task", failed: false },
	...Array.from({ length: 2 }, () => ({ name: "browser", failed: false })),
	{ name: "ai_search", failed: false },
	{ name: "get_tool_access", failed: false },
	{ name: "query_data_sources", failed: false },
	{ name: "todo", op: "add", failed: false },
	{ name: "wait", failed: false },
	{ name: "workspace_get_gmail_thread_content", failed: false },
];

test("the painted count line is the capped one, and it may wrap", async (t) => {
	/*
	 * `trace-fold-model.test.mjs` pins the cap's ARITHMETIC; this pins the
	 * PAINTED line. The header must render exactly the string the shipped
	 * composition produces for the operator's run - five segments and the
	 * `and N other actions` tail - and the summary span must keep the classes
	 * the WRAP rides on: `min-w-0` so it can shrink below its content, no
	 * `truncate` (the ellipsis the report replaced: a cut count line cannot
	 * say which actions the run hid) and no `shrink-0` (the refusal that made
	 * a long line overflow a narrow row). jsdom has no layout engine, so the
	 * wrap itself is the rig's to photograph - the `many-types` and
	 * `many-types-narrow` frames under `docs/evidence/chat-trace-fold/` - and
	 * the class set is what this can and does assert mechanically.
	 */
	/* The tail is four CALLS (the four hidden singletons), not four types: one
	 * number either way here, and the instance-counting rule is the model test's. */
	const capped =
		"6 searches · 1 task · 2 browser actions · 1 ai_search · 1 get_tool_access · and 4 other actions";
	assert.equal(
		foldSummary(MANY_TYPES_ACTIONS),
		capped,
		"the model composes the capped line for the operator's run",
	);
	const mounted = await mount(t, {
		summary: foldSummarySpec(MANY_TYPES_ACTIONS),
		span: null,
		live: null,
		sectionLive: false,
	});
	const summary = mounted.container.querySelector("[data-fold-summary]");
	assert.ok(summary, "the header's summary span is on screen");
	assert.equal(
		summary.textContent,
		capped,
		"and the header paints exactly that string",
	);
	/*
	 * THE TOOLTIP IS THE SAME LINE. It used to compose `${actionCount} actions`
	 * from a separate prop, which a receipt-only group made a false `0 actions`;
	 * it now reads the units the header paints, so the two cannot disagree.
	 */
	assert.equal(
		// The tooltip isolates each unit with FSI/PDI (see the bidi test below);
		// the marks are invisible, so the words and separators are what is compared.
		summary
			.getAttribute("title")
			.replace(BIDI_ISOLATES, ""),
		capped,
		"the header's own tooltip states the units it paints",
	);
	const classes = String(summary.className);
	assert.ok(
		!classes.includes("truncate"),
		"no ellipsis: the counts are never silently cut",
	);
	assert.ok(
		!classes.includes("shrink-0"),
		"nothing refuses the squeeze the wrap needs",
	);
	assert.ok(
		classes.includes("min-w-0"),
		"it shrinks below its content, so it wraps instead of overflowing",
	);
	/*
	 * THE UNITS, AS PAINTED (design round 1, D1; the code half is agent review
	 * R1-4): one `whitespace-nowrap` span per unit, with the ` · ` between them as
	 * its own node - so the only break opportunity the browser is given is a
	 * separator. The 640px frame broke `and 4 other actions` between the numeral
	 * and its noun before this, which is what these assertions pin mechanically
	 * (jsdom has no layout engine; the frames are the rig's half).
	 */
	const painted = [...summary.querySelectorAll("span:not([aria-hidden])")];
	assert.deepEqual(
		painted.map((unit) => unit.textContent),
		[
			"6 searches",
			"1 task",
			"2 browser actions",
			"1 ai_search",
			"1 get_tool_access",
			"and 4 other actions",
		],
		"one span per unit, in the line's own order",
	);
	assert.ok(
		painted.every((unit) =>
			String(unit.className).includes("whitespace-nowrap"),
		),
		"and every unit holds together, the tail phrase included",
	);
	assert.deepEqual(
		[...summary.querySelectorAll("span[aria-hidden]")].map(
			(node) => node.textContent,
		),
		Array.from({ length: 5 }, () => " · "),
		"the separators are the line's only break opportunities",
	);
	/*
	 * AND THE SHAPE DECIDES THE BREAKING (agent review round 2, R2-1; QA bounded
	 * the same defect as Q-r2-3). `break-words` cannot act inside a nowrap box, so
	 * these two assertions together state what actually holds: the count line's
	 * units ARE unbreakable (the wrap may only fall at a separator, which is D1's
	 * guarantee) and the property is present for the PROSE form, where a
	 * single over-long word inside the clause breaks instead of painting past the
	 * box. The next test pins the prose half on the rendered DOM, because a class
	 * string alone is exactly what round 1 got wrong here.
	 */
	assert.ok(
		classes.includes("break-words"),
		"the summary carries `break-words` for the prose form's own breaks",
	);
	assert.ok(
		painted.every((unit) =>
			String(unit.className).includes("whitespace-nowrap"),
		),
		"and the count line's units are unbreakable, which is what keeps a wrap at a ` · `",
	);
	/*
	 * THE ORDERING, pinned as the two factors it is: the live clause pays
	 * (`shrink-[100000]`, asserted where the clause mounts) and the summary
	 * carries NO factor - the default 1 takes the whole deficit once the clause
	 * is out of the way, which is the wrap. A tuned factor here would be a
	 * re-derivation of the frames under `docs/evidence/chat-trace-fold/`, which
	 * is why the numbers are asserted rather than left to a comment: a low factor
	 * (0.01) left the capped line 52.7px wider than its row at 640px and pushed
	 * the stamp and the time off it (measured, Chrome).
	 */
	assert.ok(
		!classes.includes("shrink-"),
		"the summary carries no factor of its own, so it takes the whole deficit",
	);
	assert.ok(
		!classes.includes("grow"),
		"and it does not stretch either: it holds its content width while the clause has room",
	);
});

/**
 * THE PROSE FORM WRAPS AS PROSE (agent review round 2, R2-1).
 *
 * Round 1 painted every unit `whitespace-nowrap`, which made the sentence form's
 * clause unbreakable - a behaviour change that diff did not intend: the same
 * string was plain, wrappable text before it. The header is now told the shape,
 * and this is the rendered half of that contract: the sentence's one unit
 * carries `whitespace-normal`, so the browser's own line breaking applies (jsdom
 * has no layout engine, so the break itself is the rig's; what is asserted here
 * is the CSS the break rides on).
 */
test("a sentence summary is painted to wrap, not held whole", async (t) => {
	const sentence = "Explored 4 files, delegated 3 tasks";
	const mounted = await mount(t, {
		summary: { units: [sentence], prose: true },
		span: null,
		live: null,
		sectionLive: false,
	});
	const summary = mounted.container.querySelector("[data-fold-summary]");
	assert.ok(summary, "the header's summary span is on screen");
	assert.equal(summary.textContent, sentence, "it paints the clause verbatim");
	const painted = [...summary.querySelectorAll("span:not([aria-hidden])")];
	assert.equal(painted.length, 1, "a sentence is ONE unit");
	assert.ok(
		String(painted[0].className).includes("whitespace-normal"),
		"and it is NOT held whole: the browser breaks it at its own spaces",
	);
	assert.ok(
		!String(painted[0].className).includes("whitespace-nowrap"),
		"the nowrap the count line needs must not reach the prose",
	);
	assert.equal(
		summary.querySelectorAll("span[aria-hidden]").length,
		0,
		"and a sentence carries no ` · ` separators to break at",
	);
});

/**
 * EACH COUNT UNIT IS ITS OWN BIDI ISOLATE, IN THE LOCALE'S DIRECTION (UBA rule
 * W7; ui1753 audit and design round 1 D1, ur).
 *
 * In an RTL locale a unit that ends in a Latin run (`Python`, or a Latin tool
 * name from `fold.count.named`) turns the NEXT unit's leading European number
 * into L, and the line reorders across the ` · `: fribidi paints the ur units
 * `3 Python` and `1 <Arabic-script noun>` as `<noun> Python · 1 3`. A bare
 * `<bdi>` cures that but picks its direction from the unit's FIRST STRONG
 * LETTER, so `3 Python <noun>` (Latin first) laid out LTR with its count at the
 * left edge while its neighbours laid out RTL (measured in the browser: the
 * line read `1 · 3`). So each `<bdi>` is told the locale's direction, and the
 * tooltip - a string with no DOM, where FSI has the same first-letter rule -
 * wraps each unit in RLI/PDI, but ONLY in an RTL locale: an LTR tooltip is the
 * plain join, with no invisible mark in `en` text.
 *
 * jsdom has no bidi engine, so what is pinned is the structure the browser
 * lays out from: the `dir` each unit actually gets and the exact tooltip
 * bytes; the words, order and separators stay exactly the plain line's.
 */
const unitsFixture = ["3 Python", "1 \u0634\u06cc\u0644", "2 Rust"];

for (const [locale, dir] of [
	["en", "ltr"],
	["ur", "rtl"],
]) {
	test(`every count unit is an isolated bidi run with the ${locale} direction (${dir}), in the line and in the tooltip`, async (t) => {
		setLocale(locale);
		t.after(() => setLocale("en"));
		// Escaped so no right-to-left character sits in this source: Urdu "shell".
		const units = unitsFixture;
		const mounted = await mount(t, {
			summary: { units, prose: false },
			span: null,
			live: null,
			sectionLive: false,
		});
		const summary = mounted.container.querySelector("[data-fold-summary]");
		assert.ok(summary, "the header's summary span is on screen");
		const isolates = [...summary.querySelectorAll("bdi")];
		assert.deepEqual(
			isolates.map((node) => node.textContent),
			units,
			"one <bdi> per unit, each holding exactly its own unit",
		);
		assert.deepEqual(
			isolates.map((node) => node.getAttribute("dir")),
			units.map(() => dir),
			"every unit states the locale's direction, whatever letter it starts with",
		);
		assert.equal(
			summary.querySelectorAll("span[aria-hidden] bdi").length,
			0,
			"the ` · ` separators stay outside the isolates, between them",
		);
		const separator = summary.querySelector("span[aria-hidden]").textContent;
		assert.equal(
			summary.textContent,
			units.join(separator),
			"the wrapper adds no text: the painted line is the plain join",
		);
		const title = summary.getAttribute("title");
		const glue = foldUnitSeparator();
		assert.equal(
			title,
			dir === "rtl"
				? units.map((unit) => `\u2067${unit}\u2069`).join(glue)
				: units.join(glue),
			dir === "rtl"
				? "the RTL tooltip isolates each unit with RLI/PDI (never FSI) before joining"
				: "the LTR tooltip is the plain join: no invisible mark in en text",
		);
		assert.equal(
			title.replace(BIDI_ISOLATES, ""),
			units.join(glue),
			"and stripped of the marks it is the plain join",
		);
		if (dir === "ltr") {
			assert.equal(title.match(BIDI_ISOLATES), null, "LTR carries no marks");
		}
	});
}

test("closed fold mounts lazily with zero animated wrapper DOM until opened", async (t) => {
	const mounted = await mount(t, { span: null, live: null });
	assert.equal(
		mounted.container.querySelector("[data-disclosure-body]"),
		null,
		"closed fold keeps zero animated wrapper DOM at rest",
	);
	await click(mounted);
	assert.ok(
		mounted.container.querySelector("[data-disclosure-body]"),
		"opening mounts the animated wrapper",
	);
	await click(mounted);
	assert.equal(
		mounted.container.querySelector("[data-disclosure-body]"),
		null,
		"settled close unmounts the animated wrapper cleanly",
	);
});

test("live clause swaps and count increments stay steady at full opacity on one persistent node and remove synchronously on null", async (t) => {
	const mounted = await mount(t, {
		summary: { units: ["3 commands"], prose: false },
		span: null,
		live: { verb: "Running", object: "pnpm test" },
	});
	const initial = mounted.container.querySelector("[data-fold-live]");
	const summaryEl = mounted.container.querySelector("[data-fold-summary]");
	assert.ok(initial, "live clause mounts");
	assert.ok(summaryEl, "summary counts mount");
	assert.equal(initial.getAttribute("title"), "Running pnpm test");
	assert.equal(
		mounted.container.querySelectorAll(
			".lo-tool-state-fade, .lo-tool-state-fade-alt",
		).length,
		0,
		"initial mount never applies fade classes",
	);
	await mounted.render({
		summary: { units: ["4 commands"], prose: false },
		span: null,
		live: { verb: "Reading", object: "docs/branding.md" },
	});
	const swapped = mounted.container.querySelector("[data-fold-live]");
	assert.ok(swapped, "swapped live clause is present");
	assert.equal(
		swapped === initial,
		true,
		"live-clause swap keeps the exact same DOM node (preserving tooltip/selection)",
	);
	assert.equal(swapped.getAttribute("title"), "Reading docs/branding.md");
	assert.equal(
		mounted.container.querySelector("[data-fold-summary]") === summaryEl,
		true,
		"summary container stays the exact same DOM node as counts increment",
	);
	assert.equal(summaryEl.textContent, "4 commands");
	assert.equal(
		mounted.container.querySelectorAll(
			".lo-tool-state-fade, .lo-tool-state-fade-alt",
		).length,
		0,
		"swapping live clause and incrementing count (3 -> 4) keeps zero fade classes",
	);
	assert.match(swapped.className, SHRINK_LIVE_RE);
	await mounted.render({
		summary: { units: ["5 commands"], prose: false },
		span: null,
		live: { verb: "Editing", object: "src/index.ts" },
	});
	const swappedAgain = mounted.container.querySelector("[data-fold-live]");
	assert.equal(
		swappedAgain === initial,
		true,
		"consecutive live-clause swap keeps the exact same DOM node",
	);
	assert.equal(swappedAgain.getAttribute("title"), "Editing src/index.ts");
	assert.equal(summaryEl.textContent, "5 commands");
	assert.equal(
		mounted.container.querySelectorAll(
			".lo-tool-state-fade, .lo-tool-state-fade-alt",
		).length,
		0,
		"consecutive swap and count increment (4 -> 5) keeps zero fade classes",
	);
	await mounted.render({
		summary: { units: ["5 commands"], prose: false },
		span: null,
		live: null,
	});
	assert.equal(
		mounted.container.querySelector("[data-fold-live]"),
		null,
		"live === null removes the clause synchronously",
	);
});
