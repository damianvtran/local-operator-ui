import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";

/*
 * THE FOOT SLOT: the working line's row is reserved in every state, so a turn's
 * start and end move nothing.
 *
 * THE DEFECT THIS PINS (operator report, 2026-09-27): "sometimes the whole
 * conversation including the leading edge shifts up even though we're now in
 * the scroll phase". Measured on `scripts/scroll-shift-evidence.mjs` (a tall
 * fixture at 1380x872; frames and traces in `docs/evidence/scroll-shift/`):
 * while the transcript is
 * anchored at the tail, the working line MOUNTING moved every settled row AND
 * the last row's bottom edge - the leading edge - up 29.4px in one frame at a
 * turn's start, and unmounting moved them back down at the turn's end. The
 * scroller is pinned at `scrollTop = 0`, so anything that appears below the
 * last row displaces the whole conversation.
 *
 * WHY THE ASSERTIONS ARE STRUCTURAL. jsdom has no layout engine, so nothing
 * here measures a pixel - the harness' frames and the per-frame trace carry
 * "the reserve is 29.4 and the rows do not move". What a DOM tree CAN pin is
 * the property the geometry follows from: the element that carries the line
 * exists WHILE NO TURN RUNS, with the same box (one reserved line of the
 * line's own type) as when one does. On the tree before the fix the idle pane
 * had no such element at all - the line's row appeared with the turn - which is
 * the shape every assertion below refuses.
 *
 * The boot below is `turn-timestamp.test.mjs`'s, deliberately: it mounts the
 * PRODUCTION `CanonicalTranscript` through jsdom with the same shims and for
 * the same reasons (React DOM feature-detects `document` at import time, the
 * transcript's imports reach the preference stores, and the theme/preference
 * readers want `matchMedia` on both the global and the jsdom window). The two
 * files differ in subject, not in harness.
 */
const bootstrapDOM = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = bootstrapDOM;
const originals = new Map();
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
	localStorage: window.localStorage,
	navigator: window.navigator,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: () => 0,
	cancelAnimationFrame: () => {},
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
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
/* `useMediaQuery` inside the working line reads the jsdom window's, not the global. */
window.matchMedia ??= shims.matchMedia;
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
after(() => {
	bootstrapDOM.window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

/*
 * The transcript reads its cross-session visibility through react-query
 * (`useCrossSessionHidden`), so the mount needs a client in scope - unseeded is
 * the fail-closed path, which is the pane this suite's states photograph
 * (nothing hidden). `@tanstack/react-query` is external to the bundle so the
 * hook inside it and the provider below share ONE copy.
 */
const queryClient = new QueryClient({
	defaultOptions: { queries: { retry: false, gcTime: 0 } },
});

const bundle = await build({
	stdin: {
		contents:
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	/* Vite's env, read in an effect by the transcript's dev-only readout. */
	define: { "import.meta.env": "{}" },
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
		"@tanstack/react-query",
	],
});
const bundlePath = new URL(`./_foot-slot-${process.pid}.mjs`, import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const { CanonicalTranscript } = await import(bundlePath.href);
await unlink(bundlePath);

const TS = 1_760_000_000_000;

const transcriptOf = (records) => ({
	records,
	index: new Map(records.map((record, position) => [record.id, position])),
	generation: 1,
	oldestId: null,
	hasMore: false,
	argsByCall: new Map(),
});

const userRecord = (id) => ({
	kind: "user",
	id,
	ts: TS,
	text: "Which invoices were late last month?",
	images: [],
});

const answerRecord = (id) => ({
	kind: "assistant",
	id,
	ts: TS,
	text: "Four invoices were late: 1042, 1088, 1103 and 1177.",
	streaming: false,
	stopReason: null,
	error: false,
});

/** The call in flight, which is the state a working line is derived from. */
const runningToolRecord = (id) => ({
	kind: "tool",
	id,
	ts: TS,
	toolCallId: id,
	toolName: "bash",
	intent: null,
	args: { command: "pnpm test:desktop" },
	phase: "running",
	argumentBytes: 0,
	output: null,
	isError: false,
	durationS: null,
	startedAt: null,
	images: [],
	added: 0,
	removed: 0,
	diff: null,
	stopped: false,
});

const SETTLED = [userRecord("user:1"), answerRecord("answer:1")];
const WORKING = [userRecord("user:1")];
/*
 * Hoisted for the same reason `canonical-chat.test.mjs` hoists its own: the
 * scanner's `useTopLevelRegex` charges a literal constructed inside a function,
 * and this one runs per assertion.
 */
const WHITESPACE = /\s+/;

const mount = (records, initial = {}) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const containerRef = { current: container };
	const render = (over) => {
		root.render(
			h(
				QueryClientProvider,
				{ client: queryClient },
				h(CanonicalTranscript, {
					transcript: transcriptOf(records),
					gate: over.gate ?? null,
					waiting: over.waiting ?? false,
					workingLine: over.workingLine,
					loadingOlder: false,
					onLoadOlder: async () => true,
					containerRef,
					isSmallView: over.isSmallView ?? false,
					remote: over.remote,
					hydrationProven: over.hydrationProven,
					status: over.status ?? "live",
					failure: null,
					awaitingHydration: over.awaitingHydration ?? false,
					onReconnect: () => {},
					stale: over.stale ?? false,
					syncingLatest: over.syncingLatest,
					// The indicator's hold, so the caption cases render the
					// post-threshold state without a clock.
					staleIndicatorDelayMs: over.staleIndicatorDelayMs ?? 0,
					paintRunning: over.paintRunning ?? false,
				}),
			),
		);
	};
	const rerender = (over) => act(() => render(over));
	rerender(initial);
	return {
		container,
		rerender,
		unmount: () => {
			act(() => root.unmount());
			container.remove();
		},
	};
};

const footSlot = (container) =>
	container.querySelector("[data-lo-transcript-foot]");

const hasBottomPadding = (container) =>
	container
		.querySelector("[data-lo-transcript-scroll]")
		.classList.contains("pb-4");

// ONE reserved box per tail-row configuration: a GAP margin-top on the 4px ramp
// and a fixed `h-8` status row, with the scroller's `pb-4` untouched below it.
// The retired `-mb-4 h-4` bar inset ate the whole bottom inset, left 0px above
// the caption and forced 16px leading onto the 17.94px `text-meta` pill.
const assertFootBox = (container, gapClass = "mt-3") => {
	const slot = footSlot(container);
	assert.ok(slot, "the foot slot is mounted");
	assert.ok(
		hasBottomPadding(container),
		"the scroller keeps its pb-4 bottom inset below the foot slot",
	);
	const tokens = new Set(slot.className.split(WHITESPACE));
	assert.ok(
		tokens.has(gapClass),
		`the foot slot carries its item/turn gap on top: expected \`${gapClass}\`, got \`${slot.className}\``,
	);
	for (const banned of [
		"-mb-4",
		"h-4",
		"leading-4",
		"justify-center",
		"[&_[data-lo-loading-pill]]:leading-4",
	]) {
		assert.ok(
			!tokens.has(banned),
			`the foot slot must not carry \`${banned}\` (inset cancellation, fixed 16px height or re-centring): \`${slot.className}\``,
		);
	}
	const statusRow = slot.lastElementChild;
	assert.ok(statusRow, "the foot slot ends in its status row");
	const statusTokens = new Set(statusRow.className.split(WHITESPACE));
	for (const token of ["h-8", "shrink-0", "items-center"]) {
		assert.ok(
			statusTokens.has(token),
			`the status row keeps \`${token}\` so its 32px box never shrinks or grows: got \`${statusRow.className}\``,
		);
	}
	return slot;
};

const assertBarInset = (container) => {
	assertFootBox(container, "mt-3");
};

test("the idle pane reserves the working line's row", () => {
	const { container, unmount } = mount(SETTLED);
	const slot = footSlot(container);
	assert.ok(
		slot,
		"a conversation with rows carries the foot slot while NO turn runs: the row the working line mounts into must exist before the line does, or the line's arrival moves the conversation (the report this file pins)",
	);
	assert.equal(
		container.querySelector("[data-lo-working-line]"),
		null,
		"and it is empty: no line is painted outside a turn",
	);
	assert.equal(slot.textContent, "", "the reserve paints no text of its own");
	/*
	 * With the same settled rows above it, idle, revalidation and renewed work
	 * use one reserved box; the browser story checks the actual pixels at handoff.
	 */
	assert.ok(hasBottomPadding(container));
	const tokens = new Set(slot.className.split(WHITESPACE));
	for (const token of ["mt-3", "shrink-0", "text-body-sm"])
		assert.ok(
			tokens.has(token),
			`the reserve carries the item-tier top gap and summary text tier on the slot: expected \`${token}\` on the slot, got \`${slot.className}\``,
		);
	assert.ok(
		!tokens.has("-mb-4") && !tokens.has("h-4") && !tokens.has("justify-center"),
	);
	const statusRow = slot.firstElementChild;
	assert.ok(
		statusRow?.classList.contains("h-8") &&
			statusRow.classList.contains("shrink-0") &&
			statusRow.classList.contains("items-center"),
		`the idle reserve's fixed 32px seat is its h-8 shrink-0 status row (separate from LiveTodoFoot flow): got \`${statusRow?.className}\``,
	);
	unmount();
});

test("the line mounts INTO the reserved row, and stays the last thing painted", () => {
	const idle = mount(WORKING);
	const idleSlot = footSlot(idle.container);
	const working = mount(WORKING, { waiting: true });
	const workingSlot = footSlot(working.container);
	const line = working.container.querySelector("[data-lo-working-line]");
	assert.ok(line, "a running turn paints the working line");
	assert.ok(
		workingSlot,
		"and the row it mounts into is there while the turn runs too - the SAME slot, not one that appeared with the line",
	);
	assert.equal(
		line.closest("[data-lo-transcript-foot]"),
		workingSlot,
		"the line mounts INSIDE the reserved slot: one row that changes contents, not a row that appears beside it",
	);
	assert.equal(
		idleSlot?.className,
		workingSlot.className,
		"and the slot's box is the same whether or not a turn is running - that equality IS the no-shift property (a different box would move the conversation by the difference)",
	);
	assert.equal(
		workingSlot.nextElementSibling,
		null,
		"the slot stays the last element of the conversation: nothing is painted below the line",
	);
	idle.unmount();
	working.unmount();
});

test("admitted waiting and reconnect/authority Thinking use a static shimmer row, not the legacy spinner", async (t) => {
	const cases = [
		{
			name: "waiting for agent",
			workingLine: {
				activity: { kind: "waiting_for_agent" },
				phase: "admitted",
				clock: false,
			},
			label: "waiting for the agent",
		},
		{
			name: "reconnect",
			workingLine: {
				activity: { kind: "thinking" },
				phase: "thought",
				clock: false,
			},
			status: "reconnecting",
			awaitingHydration: true,
			label: "Thinking",
		},
	];
	for (const { name, label, ...over } of cases) {
		await t.test(name, () => {
			const view = mount(WORKING, over);
			try {
				const slot = footSlot(view.container);
				const row = slot?.querySelector("[data-lo-working-line]");
				assert.ok(row);
				assert.equal(
					row.querySelector(".lo-intent-shimmer-base")?.textContent,
					label,
				);
				assert.equal(row.querySelectorAll("[data-shimmer-text]").length, 1);
				assert.equal(row.querySelector("svg, button, [tabindex]"), null);
				assert.equal(row.getAttribute("aria-live"), "polite");
				assert.equal(row.querySelector("[data-working-elapsed]"), null);
			} finally {
				view.unmount();
			}
		});
	}
});

test("the first expandable trace takes up the foot reserve, not a second row", (t) => {
	const before = mount(WORKING, { waiting: true });
	const after = mount([...WORKING, runningToolRecord("first:trace")], {
		waiting: true,
	});
	t.after(before.unmount);
	t.after(after.unmount);
	const line = footSlot(before.container).querySelector(
		"[data-lo-working-line]",
	);
	const trigger = after.container.querySelector(
		"[data-segment-active] button[aria-expanded]",
	);
	assert.ok(line && trigger);
	assert.ok(footSlot(before.container).classList.contains("mt-8"));
	assert.ok(
		trigger
			.closest("[data-turn-summary]")
			.parentElement.classList.contains("mt-8"),
	);
	for (const token of ["min-h-8", "py-1.5", "px-2"]) {
		assert.ok(line.classList.contains(token));
		assert.ok(trigger.classList.contains(token));
	}
	assert.ok(hasBottomPadding(before.container));
	assert.equal(footSlot(after.container).textContent, "");
	assertBarInset(after.container);
});

for (const isSmallView of [false, true]) {
	test(`a terminal tool summary keeps the same inset across cached refresh (small: ${isSmallView})`, (t) => {
		const records = [
			...WORKING,
			{ ...runningToolRecord("last:trace"), phase: "done", output: "ok" },
		];
		const held = { isSmallView, stale: true, staleIndicatorDelayMs: 500 };
		const { container, rerender, unmount } = mount(records, held);
		t.after(unmount);
		const invariantClass = footSlot(container).className;
		const check = (variant = null, active = false) => {
			assertBarInset(container);
			assert.equal(
				footSlot(container).className,
				invariantClass,
				"the bar-tail foot slot's box is invariant across hold, refresh, caption and work transitions",
			);
			const bar = container.querySelector("[data-turn-summary]");
			assert.ok(bar?.querySelector("button[aria-expanded]"));
			assert.equal(bar.hasAttribute("data-segment-active"), active);
			assert.equal(container.querySelector("[data-lo-working-line]"), null);
			const captions = container.querySelectorAll("[data-lo-stale-caption]");
			assert.equal(captions.length, variant ? 1 : 0);
			if (!variant) return;
			const status = footSlot(container).querySelector(
				"[data-lo-stale-caption] output",
			);
			assert.equal(status?.dataset.loConversationLoading, variant);
			assert.ok(status.querySelector("[data-lo-loading-pill]")?.textContent);
			const captionBox = footSlot(container).querySelector(
				"[data-lo-stale-caption]",
			);
			assert.ok(
				captionBox?.classList.contains("shrink-0"),
				"the caption wrapper cannot flex-shrink below its content height",
			);
			assert.ok(
				!captionBox.className.includes("leading-4"),
				"the caption keeps its natural text-meta leading (no forced leading-4)",
			);
		};
		check(); // First cached frame, before the hold elapses.
		rerender({ isSmallView });
		check(); // Fast refresh never shows the caption.
		rerender(held);
		check();
		rerender({ isSmallView, stale: true });
		check("revalidating");
		rerender({ isSmallView });
		check(); // Slow refresh removes the caption, not the inset.
		rerender({ ...held, remote: true, hydrationProven: false });
		check("remote");
		rerender({ isSmallView, stale: true, paintRunning: true });
		check("revalidating", true);
		rerender({ isSmallView, waiting: true });
		check(null, true);
		rerender({ isSmallView });
		check();

		// Work not claimed by the bar still needs the full working line.
		rerender({
			isSmallView,
			stale: true,
			workingLine: {
				activity: { kind: "waiting_for_agent" },
				phase: "admitted",
				clock: false,
			},
		});
		const slot = footSlot(container);
		assertFootBox(container, "mt-3");
		assert.equal(
			slot.className,
			invariantClass,
			"an unclaimed working line below a bar does not change the reserved box either",
		);
		assert.ok(slot.querySelector("[data-lo-working-line]"));
		assert.ok(slot.querySelector("[data-lo-stale-caption] output"));
		// Tailwind's max container query is strict; include the 480px pane floor.
		assert.ok(
			slot
				.querySelector("[data-lo-stale-caption]")
				.classList.contains(
					"@max-[481px]/chatcol:[&_[data-lo-loading-pill]]:sr-only",
				),
		);
	});
}

test("no conversation rows, no foot slot", () => {
	const { container, unmount } = mount([]);
	assert.equal(
		footSlot(container),
		null,
		"the reserve belongs to a conversation, not to the pane: an empty transcript reserves nothing",
	);
	unmount();
});

/*
 * THE RESERVED ROW IS ONE BOX IN EVERY STATE (UX review, 2026-11-12, R2).
 *
 * The caption, the working line and nothing-at-all are three contents of the
 * same row, and the no-shift property is exactly the equality of the box they
 * are painted into. jsdom has no layout engine, so the assertion is the class
 * list - the terms the box is built from - across the three states, which is
 * the same instrument the idle-reserve case above uses.
 *
 * WHAT THIS CANNOT PROVE (agent review C6): equal class strings are equal
 * INTENT, not equal height. A descendant could grow this box while the slot's
 * own classes stay identical. The height claim rests on rendered measurements
 * instead - design round 1 measured 17.4 px in all 48 runs at 1380 and 600 px -
 * and this case is the cheap guard that the three states keep sharing the slot's
 * own terms.
 */
test("the foot slot is the same box empty, revalidating and working", () => {
	const idle = mount(SETTLED);
	const revalidating = mount(SETTLED, {
		stale: true,
		staleIndicatorDelayMs: 0,
	});
	const working = mount(SETTLED, { stale: true, paintRunning: true });
	const boxes = [idle, revalidating, working].map(
		(entry) => footSlot(entry.container)?.className,
	);
	assert.ok(boxes[0], "the idle pane has the slot");
	assert.ok(boxes[1], "the revalidating paint has the same slot");
	assert.ok(boxes[2], "and the running turn mounts into it");
	assert.equal(
		boxes[1],
		boxes[0],
		"a revalidating paint does not change the slot's box",
	);
	assert.equal(boxes[2], boxes[0], "and neither does a running turn");
	idle.unmount();
	revalidating.unmount();
	working.unmount();
});

test("a running cached paint paints the working line, not idle chrome", () => {
	// UX review round 1's U2: a return to a RUNNING session rendered as idle for
	// the whole revalidate because the in-flight rows are dropped on write and
	// the pane had nothing to say a turn was live. The cache's `busy` flag is
	// that one bit, and this is the first painted frame with it.
	const { container, unmount } = mount(SETTLED, {
		stale: true,
		paintRunning: true,
		staleIndicatorDelayMs: 0,
	});
	const line = container.querySelector("[data-lo-working-line]");
	assert.ok(
		line,
		"the working line is painted from the cache's claim about the turn",
	);
	const status = footSlot(container).querySelector(
		"[data-lo-stale-caption] output",
	);
	assert.ok(status, "the agent working is not proof the view is current");
	assert.equal(line.parentElement, status.parentElement.parentElement);
	assert.equal(status.dataset.loConversationLoading, "revalidating");
	assert.equal(
		container.textContent?.includes("Ask anything") ?? false,
		false,
		"the transcript never paints the composer's idle sentence",
	);
	unmount();
});

test("a finished cached paint keeps its caption and paints no working line", () => {
	// The control: the same stale paint without the flag. Without this case the
	// one above would pass for a pane that paints a working line unconditionally.
	const { container, unmount } = mount(SETTLED, {
		stale: true,
		staleIndicatorDelayMs: 0,
	});
	assert.equal(container.querySelector("[data-lo-working-line]"), null);
	assert.ok(
		container.querySelector("[data-lo-stale-caption]"),
		"the revalidation is what a settled cached paint says",
	);
	unmount();
});
