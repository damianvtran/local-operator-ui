import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

/*
 * The transcript reads its cross-session visibility through react-query
 * (`useCrossSessionHidden`), so even a server render needs a client in scope.
 * Nothing is seeded: in SSR the hooks resolve to their loading state, whose
 * fail-closed answer is "show everything".
 */
const queryClient = new QueryClient({
	defaultOptions: { queries: { retry: false } },
});

/*
 * THE TRANSCRIPT'S TOP SLOT: the action it offers and what it can say while
 * the transport is down (loader continuity and readable conversation opening).
 *
 * WHY THIS FILE EXISTS. Both claims are about what is ON SCREEN, and neither
 * had an executable check anywhere. The windowed sentence was photographed into
 * `docs/evidence/chat-older-history-slot/` and asserted by nothing, so the
 * review round found its number and its noun measuring different things in a
 * frame (D1). The transport rule was measured in a rig (`child-reader-scroll-
 * evidence.mjs`) while the WIRING that carries it — `olderTransportDown`, from
 * the pane that owns the session to the slot — was checked by nothing at all,
 * which is how a child pane went on offering a retry that could not succeed
 * (D2). The markup is what these assertions read, so a reworded sentence or a
 * dropped prop fails here rather than in the next frame set.
 *
 * The live windowed row now offers the same action as idle. Condensed rows
 * can leave the viewport unable to scroll, so a gesture cannot be the only
 * route out. It still states no count: transcript rows are not messages.
 *
 * D2: the slot drops its `Try again` while the transport is down, because a
 * retry that cannot work must not be painted beside the transcript's own
 * "Reconnecting" notice. The child reader's page is a read-only GET with no
 * stream of its own — its `status` is a static `"live"` — so the pane threads
 * the SESSION's status down instead. Both arms are asserted, so a default that
 * silently means "live" cannot come back.
 */

const bundle = await build({
	stdin: {
		contents: `export { OlderHistorySlot, OlderHistorySlotReserve } from "./src/renderer/src/features/chat/canonical/older-history-slot";
export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";
export { EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	// The app's config loader reads `import.meta.env` at import time; an empty
	// object is the established stand-in (`backend-error-surfaces.test.mjs`).
	// This bundle needs it because its `stdin` entry re-exports
	// `CanonicalTranscript`, whose import graph reaches `@shared/config` through
	// the answer action row; the sibling bundles that stop short of that module
	// do not need it. Without the define this file dies at import, before a
	// single assertion runs, with `Cannot read properties of undefined`.
	define: { "import.meta.env": "{}" },
	jsx: "automatic",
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
		"react-dom/server",
		"react/jsx-runtime",
		/* One copy with the provider below; the hook inside the bundle must find
		 * the client the renders provide. */
		"@tanstack/react-query",
	],
});
const bundlePath = new URL("./_older-history-slot.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
let OlderHistorySlot;
let OlderHistorySlotReserve;
let CanonicalTranscript;
let EMPTY_TRANSCRIPT;
try {
	({
		OlderHistorySlot,
		OlderHistorySlotReserve,
		CanonicalTranscript,
		EMPTY_TRANSCRIPT,
	} = await import(bundlePath.href));
} finally {
	await unlink(bundlePath);
}

/** The rendered words, with the tags — and so the class names — taken out. */
const textOf = (html) => html.replace(/<[^>]*>/g, "").replaceAll("&#x27;", "'");

/*
 * The sentences these renders are about, hoisted to the top level: biome's
 * `useTopLevelRegex` is a gate here, and a named pattern is what makes an
 * assertion readable. Each one is a CLAIM, so two states sharing a pattern is
 * the difference between "the count is gone" and "the count moved".
 */
const SLOT_CLASS_ATTRIBUTE = /^<div\b[^>]* class="([^"]*)"/;
const LOAD_EARLIER_CONTROL = /<button\b[^>]*>Load earlier messages<\/button>/;
const WINDOWED_STATEMENT = /Earlier history above/;
const WINDOWED_TITLE = /title="Earlier history above"/;
/** The recoverable fault, and the action that must sit beside it. */
const FAILED_RECOVERABLE = /Could not load earlier messages/;
const RETRY_CONTROL = />Try again</;
/** The quiet one, which must carry no action. */
const FAILED_QUIET = /Earlier messages did not load/;
/** The end of history — the copy that may only be stated once PROVEN. */
const START_OF_CONVERSATION = /Start of conversation/;
/** The unproven end: the fact, in both spellings, and the action beside it. */
const UNPROVEN_FULL = /Earlier history not loaded/;
/*
 * The short spelling KEEPS ITS SUBJECT (design review round 1, D3): the
 * transport-down fault line renders "Not loaded" one row up, and the two rows'
 * remedies differ - wait for the connection versus press the retry - so the
 * dim pair must not read as one sentence at the narrow widths where this
 * spelling is the visible one.
 */
const UNPROVEN_SHORT = /Earlier not loaded/;

/** The slot on its own, in one state, with the transport the caller claims. */
const slot = ({
	state,
	transportDown = false,
	onRetryHydration,
	loadingVariant,
}) =>
	renderToStaticMarkup(
		h(OlderHistorySlot, {
			state,
			loadingVariant,
			transportDown,
			onLoadOlder: () => {},
			onRetryHydration,
		}),
	);

/**
 * One record, from the shape the reducer builds for a durable custom row.
 *
 * Any record that paints will do: what these renders are about is the SLOT
 * above the rows, and the row only has to exist for the slot to be mounted
 * (`transcript.records.length > 0`).
 */
const RECORD = {
	kind: "custom",
	id: "job-regression",
	ts: 1_760_000_000_000,
	customType: "job_result",
	level: "info",
	category: null,
	provider: null,
	headline: "background job 'slot-fixture' completed",
	text: "background job 'slot-fixture' completed: the row exists so the slot above it mounts.",
	attribution: "system",
	detail: null,
};

/**
 * The slot inside the REAL transcript, which is where the wiring lives.
 *
 * `hiddenRows` is zero for this transcript (one record, a sixty-row window), so
 * `olderFailed` alone decides the slot's state — which is what makes the two
 * arms below differ in exactly one thing, the transport.
 */
const transcriptRender = ({ status = "live", ...overrides } = {}) =>
	renderToStaticMarkup(
		h(
			QueryClientProvider,
			{ client: queryClient },
			h(CanonicalTranscript, {
				transcript: { ...EMPTY_TRANSCRIPT, records: [RECORD] },
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => true,
				containerRef: { current: null },
				isSmallView: false,
				status,
				failure: null,
				awaitingHydration: false,
				onReconnect: () => {},
				olderFailed: true,
				...overrides,
			}),
		),
	);

test("cached and retry slots share the 44px border box with 16px internal clearance", () => {
	// The renderer reset forces border-box. The declared height must include
	// the gap or the 28px Retry will straddle the top of the reserve.
	const classesOf = (html) => html.match(SLOT_CLASS_ATTRIBUTE)?.[1].split(" ");
	const cached = classesOf(renderToStaticMarkup(h(OlderHistorySlotReserve)));
	for (const utility of ["box-border", "h-11", "pb-4"]) {
		assert.ok(cached?.includes(utility), `cached reserve requires ${utility}`);
	}
	for (const state of ["failed", "unproven"]) {
		const html = slot({ state, onRetryHydration: () => {} });
		assert.match(html, RETRY_CONTROL);
		assert.deepEqual(classesOf(html), cached, `${state} uses the same box`);
	}
});

test("the live windowed row offers the same real history button as idle", () => {
	const html = slot({ state: "windowed" });
	assert.match(html, LOAD_EARLIER_CONTROL);
	assert.equal(html, slot({ state: "idle" }), "same fixed slot and action");
});

test("the windowed row keeps the statement and offers no action while reconnecting", () => {
	const html = slot({ state: "windowed", transportDown: true });
	assert.match(textOf(html), WINDOWED_STATEMENT);
	assert.match(html, WINDOWED_TITLE, "full text survives truncation");
	assert.equal(html.includes("<button"), false);
});

test("the history action keeps focus through retry and only hands off focus it owned", (t) => {
	const dom = new JSDOM(
		'<!doctype html><button id="other">Other</button><div id="transcript" tabindex="0"></div>',
	);
	const { window } = dom;
	const { document } = window;
	const globals = { window, document, IS_REACT_ACT_ENVIRONMENT: true };
	const previous = Object.fromEntries(
		Object.keys(globals).map((name) => [
			name,
			Object.getOwnPropertyDescriptor(globalThis, name),
		]),
	);
	Object.assign(globalThis, globals);
	const transcript = document.getElementById("transcript");
	const other = document.getElementById("other");
	const focusReturnRef = { current: transcript };
	const focus = t.mock.method(transcript, "focus");
	const root = createRoot(transcript);
	let presses = 0;
	const render = (
		state,
		{ transportDown = false, key = "conversation" } = {},
	) =>
		act(() =>
			root.render(
				h(OlderHistorySlot, {
					key,
					state,
					transportDown,
					focusReturnRef,
					onLoadOlder: () => {
						presses++;
					},
				}),
			),
		);
	try {
		render("loading");
		render("exhausted");
		assert.equal(document.activeElement, document.body, "automatic fill");

		render("windowed");
		const action = transcript.querySelector("button");
		const assertFocusedAction = (message) => {
			assert.equal(transcript.querySelector("button"), action, message);
			assert.equal(document.activeElement, action, message);
		};
		action.focus();
		assertFocusedAction("the reader focused the load action");
		act(() => action.click()); // A native button's keyboard activation arrives as click.
		render("loading");
		assertFocusedAction("the busy button is the same node");
		assert.equal(action.getAttribute("aria-disabled"), "true");
		act(() => action.click());
		assert.equal(presses, 1, "a busy button is not operable again yet");

		render("failed");
		assertFocusedAction("a live failure keeps the focused action");
		assert.equal(action.textContent, "Try again");
		assert.equal(action.getAttribute("aria-disabled"), null);
		assert.equal(presses, 1, "no retry before an explicit press");

		act(() => action.click());
		assert.equal(presses, 2, "Try again requests one page");
		render("loading");
		assertFocusedAction("retry keeps the original action while busy");
		assert.equal(action.getAttribute("aria-disabled"), "true");
		act(() => action.click());
		assert.equal(presses, 2, "a busy retry cannot request another page");

		render("idle");
		assertFocusedAction("settling with more history keeps the focused action");
		assert.equal(action.textContent, "Load earlier messages");
		assert.equal(action.getAttribute("aria-disabled"), null);
		assert.equal(presses, 2, "settling does not request another page");

		act(() => action.click());
		render("loading");
		render("exhausted");
		assert.equal(transcript.querySelector("button"), null);
		assert.equal(document.activeElement, transcript);

		render("windowed");
		transcript.querySelector("button").focus();
		render("windowed", { transportDown: true });
		assert.equal(transcript.querySelector("button"), null);
		assert.equal(document.activeElement, transcript);
		assert.deepEqual(
			focus.mock.calls.map(({ arguments: args }) => args),
			[[{ preventScroll: true }], [{ preventScroll: true }]],
		);

		render("windowed");
		transcript.querySelector("button").focus();
		render("loading");
		other.focus();
		render("exhausted");
		assert.equal(document.activeElement, other, "the reader moved focus away");

		render("windowed");
		transcript.querySelector("button").focus();
		render("exhausted", { key: "different-conversation" });
		assert.equal(
			document.activeElement,
			document.body,
			"the new slot did not own focus",
		);
		assert.equal(focus.mock.callCount(), 2);
	} finally {
		act(() => root.unmount());
		window.close();
		for (const [name, descriptor] of Object.entries(previous)) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		}
	}
});

test("a failed page ask keeps the fault and the action, when the transport is up", () => {
	const html = slot({ state: "failed" });
	assert.match(textOf(html), FAILED_RECOVERABLE);
	assert.match(html, RETRY_CONTROL);
});

test("the same failure goes quiet and action-free while the transport is down", () => {
	const html = slot({ state: "failed", transportDown: true });
	assert.match(textOf(html), FAILED_QUIET);
	assert.equal(
		html.includes("Try again"),
		false,
		"a retry that cannot succeed must not be painted beside the transcript's own notice",
	);
});

test("the pane's transport reaches the slot, and the parent's status still does when it is not given", () => {
	/*
	 * The child reader's own shape: a static `"live"` status, from a page with no
	 * stream of its own, and the pane's transport threaded as `olderTransportDown`.
	 */
	const child = transcriptRender({ olderTransportDown: true });
	assert.match(textOf(child), FAILED_QUIET);
	assert.equal(
		child.includes("Try again"),
		false,
		"olderTransportDown must reach the slot: this is the child's failed row",
	);
	// The same failure with the pane's transport up: the recoverable composition,
	// which is the arm a default of "live" would have painted in both cases.
	const up = transcriptRender({});
	assert.match(textOf(up), FAILED_RECOVERABLE);
	assert.match(up, RETRY_CONTROL);
	// And the parent's own derivation is unchanged where nothing is threaded.
	const reconnecting = transcriptRender({ status: "reconnecting" });
	assert.match(textOf(reconnecting), FAILED_QUIET);
	assert.equal(reconnecting.includes("Try again"), false);
});

/*
 * THE HONEST END (remote-load-hydration). The slot's `unproven` arm exists so
 * that `has_more: false` from a read that never saw the conversation (a COLD
 * read's empty page; see the proof rule in `use-canonical-session.ts`'s walk)
 * can never render as "Start of conversation". These cases hold the two
 * directions apart at the rendered words — the transcript's own composition,
 * not a re-statement of the rule: unproven gets the fact and the retry, proven
 * does not need the retry; the proven start itself waits for a reader's scroll.
 */
test("an unproven end states not-loaded and offers the read again — never the end copy", () => {
	const html = transcriptRender({
		olderFailed: false,
		hydrationProven: false,
		onRetryHydration: () => {},
	});
	const text = textOf(html);
	assert.match(text, UNPROVEN_FULL);
	assert.match(text, UNPROVEN_SHORT);
	assert.match(html, RETRY_CONTROL, "the retry control must be operable");
	assert.equal(
		START_OF_CONVERSATION.test(text),
		false,
		`unproven hydration painted the end copy: ${JSON.stringify(text)}`,
	);
});

test("a proven short transcript opens without a start marker or retry", () => {
	const html = transcriptRender({ olderFailed: false, hydrationProven: true });
	const text = textOf(html);
	assert.doesNotMatch(text, START_OF_CONVERSATION);
	assert.equal(
		UNPROVEN_FULL.test(text),
		false,
		`a proven end must not paint the not-loaded copy: ${JSON.stringify(text)}`,
	);
});

test("the unproven row drops its retry while the transport is down", () => {
	const html = transcriptRender({
		olderFailed: false,
		hydrationProven: false,
		olderTransportDown: true,
		onRetryHydration: () => {},
	});
	assert.match(textOf(html), UNPROVEN_FULL);
	assert.equal(
		html.includes("Try again"),
		false,
		"a retry that cannot succeed must not be painted beside the transcript's own notice",
	);
});

/*
 * THE BUSY ARM IS THE SHARED CONVERSATION-LOADING INDICATOR (operator
 * 2026-11-11: one consistent, clearly visible indicator for every
 * conversation-loading case). It replaces the slot's own spinner, keeps the
 * `aria-disabled` Button that holds the reader's focus, and nests no second
 * live region inside that Button: the slot's sr-only announcer already says it.
 */
const BUSY_BUTTON =
	/<button[^>]*aria-disabled="true"[^>]*>([\s\S]*?)<\/button>/;

test("a loading page renders the shared indicator inside the focus-keeping button", () => {
	const html = slot({ state: "loading" });
	const inner = html.match(BUSY_BUTTON)?.[1] ?? "";
	assert.match(inner, /data-lo-conversation-loading="older"/);
	assert.match(inner, /data-lo-loading-mark="true"/, "the spinner mark");
	assert.match(inner, /data-lo-loading-pill="true"/, "the label's pill");
	assert.match(inner, /Loading earlier messages…/, "the visible label");
	assert.equal(
		inner.includes("<output"),
		false,
		"no live region nested in the button",
	);
	// One spinner in the whole slot: the shared indicator's mark. The slot's own
	// spinner idiom is gone; the indicator brought the app's one spinner back as
	// its mark (design review round 1, D-M1).
	assert.equal(html.match(/animate-spin/g)?.length, 1, "exactly one spinner");
	assert.match(
		inner,
		/data-lo-loading-mark="true"[^>]*><span aria-hidden="true" class="[^"]*animate-spin/,
		"and it is the indicator's mark",
	);
});

const DUPLICATE_KEY_WARNING = /same key/i;

test("mounted CanonicalTranscript keeps one OlderHistorySlot across re-renders with no duplicate-key warning", (t) => {
	const dom = new JSDOM('<!doctype html><div id="host"></div>', {
		url: "http://localhost/",
		pretendToBeVisual: true,
	});
	const { window } = dom;
	const { document } = window;
	const matchMedia = (query) => ({
		matches: false,
		media: query,
		onchange: null,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
		dispatchEvent: () => false,
	});
	class ResizeObserverStub {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	const shims = {
		window,
		document,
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
		ResizeObserver: ResizeObserverStub,
		matchMedia,
		CSS: { escape: (value) => String(value).replaceAll('"', '\\"') },
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const previous = new Map();
	for (const [name, value] of Object.entries(shims)) {
		previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			writable: true,
			value,
		});
	}
	window.matchMedia ??= matchMedia;
	window.ResizeObserver ??= ResizeObserverStub;
	window.CSS ??= shims.CSS;
	window.Element.prototype.scrollIntoView ??= () => {};

	const consoleErrors = [];
	t.mock.method(console, "error", (...args) => {
		consoleErrors.push(args.map(String).join(" "));
	});

	const host = document.getElementById("host");
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const containerRef = { current: null };
	const renderTranscript = ({
		transcript = { ...EMPTY_TRANSCRIPT, records: [RECORD], hasMore: true },
		loadingOlder = false,
		olderFailed = false,
		waiting = false,
		starting = false,
		pagingSessionId,
		frontend = null,
	} = {}) =>
		act(() => {
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(CanonicalTranscript, {
						transcript,
						frontend,
						pagingSessionId,
						gate: null,
						waiting,
						starting,
						loadingOlder,
						olderFailed,
						onLoadOlder: async () => true,
						containerRef,
						isSmallView: false,
						status: "live",
						failure: null,
						awaitingHydration: false,
						onReconnect: () => {},
					}),
				),
			);
		});

	const slotCount = () =>
		host.querySelectorAll('[class*="@container/olderhistory"]').length;

	try {
		// Unkeyed/null session shape (matches the stories where foldKey and
		// pagingSessionKey both resolved to null:undefined).
		renderTranscript({
			transcript: { ...EMPTY_TRANSCRIPT, records: [RECORD], hasMore: true },
		});
		assert.equal(slotCount(), 1, "initial mount renders one slot");

		renderTranscript({
			transcript: { ...EMPTY_TRANSCRIPT, records: [RECORD], hasMore: true },
			loadingOlder: true,
		});
		assert.equal(slotCount(), 1, "loading transition keeps one slot");

		renderTranscript({
			transcript: { ...EMPTY_TRANSCRIPT, records: [RECORD], hasMore: true },
			olderFailed: true,
		});
		assert.equal(slotCount(), 1, "failed transition keeps one slot");

		renderTranscript({
			transcript: { ...EMPTY_TRANSCRIPT, records: [RECORD], hasMore: false },
			olderFailed: false,
		});
		assert.equal(slotCount(), 1, "exhausted transition keeps one slot");

		// Named session with matching pagingSessionId and foldKey (production shape:
		// "<id>:<viewEpoch>"), re-rendered across state and viewEpoch changes.
		const namedFrontend = {
			session_id: "session-synthetic-1",
			running: false,
			phase: "idle",
		};
		renderTranscript({
			frontend: namedFrontend,
			pagingSessionId: "session-synthetic-1",
			transcript: {
				...EMPTY_TRANSCRIPT,
				records: [RECORD],
				hasMore: true,
				viewEpoch: 1,
			},
		});
		assert.equal(slotCount(), 1, "named session mount renders one slot");

		renderTranscript({
			frontend: namedFrontend,
			pagingSessionId: "session-synthetic-1",
			transcript: {
				...EMPTY_TRANSCRIPT,
				records: [RECORD],
				hasMore: true,
				viewEpoch: 1,
			},
			loadingOlder: true,
			waiting: true,
		});
		assert.equal(slotCount(), 1, "named session loading keeps one slot");

		renderTranscript({
			frontend: namedFrontend,
			pagingSessionId: "session-synthetic-1",
			transcript: {
				...EMPTY_TRANSCRIPT,
				records: [RECORD],
				hasMore: false,
				viewEpoch: 2,
			},
		});
		assert.equal(slotCount(), 1, "viewEpoch change keeps one slot");

		const scroller = containerRef.current;
		const box = scroller.querySelector("[data-lo-older-history-slot]");
		Object.defineProperties(scroller, {
			clientHeight: { value: 600 },
			scrollHeight: { value: 900 },
		});
		Object.defineProperty(box, "offsetHeight", { value: 44 });
		scroller.scrollTop = 300;
		assert.doesNotMatch(scroller.textContent, START_OF_CONVERSATION);
		const reachTop = () => {
			act(() => {
				scroller.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -80 }));
				scroller.scrollTop = 0;
				scroller.dispatchEvent(new window.Event("scroll"));
			});
			assert.match(scroller.textContent, START_OF_CONVERSATION);
			assert.equal(scroller.querySelector("[data-lo-older-history-slot]"), box);
			assert.equal(scroller.scrollTop, 0);
		};
		reachTop();
		act(() => {
			scroller.scrollTop = 20;
			scroller.dispatchEvent(new window.Event("scroll"));
		});
		assert.doesNotMatch(scroller.textContent, START_OF_CONVERSATION);
		assert.equal(scroller.querySelector("[data-lo-older-history-slot]"), box);
		assert.equal(scroller.scrollTop, 20);
		reachTop();
		renderTranscript({
			frontend: namedFrontend,
			pagingSessionId: "session-synthetic-1",
			transcript: {
				...EMPTY_TRANSCRIPT,
				records: [RECORD],
				hasMore: false,
				viewEpoch: 2,
			},
			starting: true,
		});
		assert.doesNotMatch(scroller.textContent, START_OF_CONVERSATION);
		assert.equal(scroller.querySelector("[data-lo-older-history-slot]"), box);
		assert.equal(scroller.scrollTop, 0, "marker dismissal must not scroll");

		const duplicateKeyErrors = consoleErrors.filter((line) =>
			DUPLICATE_KEY_WARNING.test(line),
		);
		assert.deepEqual(
			duplicateKeyErrors,
			[],
			`expected zero React duplicate-key warnings, got:\n${duplicateKeyErrors.join("\n")}`,
		);
	} finally {
		act(() => root.unmount());
		client.clear();
		window.close();
		for (const [name, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		}
	}
});

test("a peer's unproven history says it is syncing, a proven one loads earlier messages", () => {
	const remote = transcriptRender({
		olderFailed: false,
		hydrationProven: false,
		historyReadPending: true,
		remote: true,
	});
	assert.match(remote, /data-lo-conversation-loading="remote"/);
	assert.match(textOf(remote), /Syncing from your other device…/);
	const local = transcriptRender({
		olderFailed: false,
		hydrationProven: false,
		historyReadPending: true,
	});
	assert.match(local, /data-lo-conversation-loading="older"/);
	assert.match(textOf(local), /Loading earlier messages…/);
	// Proven history: an earlier page is an ordinary older-page load even for a
	// peer's conversation.
	const provenRemote = transcriptRender({
		olderFailed: false,
		hydrationProven: true,
		loadingOlder: true,
		remote: true,
	});
	assert.match(provenRemote, /data-lo-conversation-loading="older"/);
});
