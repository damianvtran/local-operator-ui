import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";

/*
 * Regression suite for tool-line motion smoothness (all 6 targeted slices):
 * 1. CSS motion contract (.lo-transcript-arrival 0.25/180ms, .lo-tool-state-fade 0.3/120ms)
 * 2. ToolRow state-transition ink/color fades + lazy-mounted animated Disclosure
 * 3. TurnSummary animated disclosure (covered in turn-collapse-behaviour.test.mjs as well)
 * 4. TranscriptEntrySlot 4 snap/flash fixes (0.25 opacity start, 0.5px width tolerance,
 *    mid-flight height retargeting, equal-height opacity transitionend completion)
 * 5. supersedes_tool_call_id DOM identity preservation & no arrival replay
 * 6. TraceFold live-clause swap & WorkingLine live entrance / activity-change fade
 */

const dom = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = dom;
const originals = new Map();
const rafQueue = [];
const reduceMotion = false;
let matchMediaSubscriptions = 0;
const resizeObservers = [];

class MockResizeObserver {
	constructor(callback) {
		this.callback = callback;
		this.targets = new Set();
		resizeObservers.push(this);
	}
	observe(target) {
		this.targets.add(target);
	}
	unobserve(target) {
		this.targets.delete(target);
	}
	disconnect() {
		this.targets.clear();
		const at = resizeObservers.indexOf(this);
		if (at !== -1) resizeObservers.splice(at, 1);
	}
	trigger() {
		this.callback([], this);
	}
}

const matchMedia = (query) => ({
	matches: query === "(prefers-reduced-motion: reduce)" && reduceMotion,
	media: query,
	onchange: null,
	addEventListener() {
		matchMediaSubscriptions += 1;
	},
	removeEventListener() {},
	addListener() {
		matchMediaSubscriptions += 1;
	},
	removeListener() {},
	dispatchEvent: () => false,
});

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
	MutationObserver: window.MutationObserver,
	NodeFilter: window.NodeFilter,
	HTMLInputElement: window.HTMLInputElement,
	ResizeObserver: MockResizeObserver,
	IntersectionObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
		takeRecords() {
			return [];
		}
	},
	requestAnimationFrame: (callback) => {
		rafQueue.push(callback);
		return rafQueue.length;
	},
	cancelAnimationFrame: () => {},
	matchMedia,
	IS_REACT_ACT_ENVIRONMENT: true,
};

for (const [key, value] of Object.entries(shims)) {
	originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
window.matchMedia = matchMedia;
window.ResizeObserver = MockResizeObserver;
window.requestAnimationFrame = shims.requestAnimationFrame;
window.cancelAnimationFrame = shims.cancelAnimationFrame;

const { createRoot } = await import("react-dom/client");
const { act } = await import("react");

const ARRIVAL_FROM_RE = /--lo-stream-ink-from:\s*0\.25;/;
const ARRIVAL_ANIM_RE =
	/animation:\s*lo-stream-ink var\(--duration-base\) var\(--ease-out-quart\) backwards;/;
const STATE_FADE_FROM_RE = /--lo-stream-ink-from:\s*0\.3;/;
const STATE_FADE_ANIM_RE =
	/animation:\s*lo-stream-ink var\(--duration-fast\) var\(--ease-out-quart\) backwards;/;
const TRANSFORM_RE = /transform/;
const GRID_CLOSED_RE = /grid-rows-\[0fr\]/;
const GRID_OPEN_RE = /grid-rows-\[1fr\]/;
const TRANSITION_COLORS_RE = /transition-colors duration-fast ease-out-quart/;
const TWO_RE = /2/;

const bundle = await build({
	stdin: {
		contents: [
			'export { ToolRow } from "./src/renderer/src/features/chat/components/trace/tool-row";',
			'export { WorkingLine } from "./src/renderer/src/features/chat/components/trace/working-line";',
			'export { TraceFold } from "./src/renderer/src/features/chat/components/trace/trace-fold";',
			'export { TranscriptEntrySlot } from "./src/renderer/src/features/chat/canonical/transcript-entry-slot";',
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";',
			'export { applyEvent, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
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
	write: false,
});

const bundlePath = new URL(
	`./_tool-line-smoothness-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text, "utf8");
const {
	ToolRow,
	WorkingLine,
	TranscriptEntrySlot,
	CanonicalTranscript,
	applyEvent,
	EMPTY_TRANSCRIPT,
} = await import(bundlePath.href);

after(async () => {
	await unlink(bundlePath).catch(() => {});
	dom.window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

const flushFrames = async () => {
	for (let depth = 0; depth < 4 && rafQueue.length > 0; depth += 1) {
		const batch = rafQueue.splice(0);
		await act(async () => {
			for (const cb of batch) cb(0);
		});
	}
};

const mount = async (t, element) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	const render = async (next) => {
		await act(async () => root.render(next));
	};
	await render(element);
	return { container, render };
};

const dispatchTransitionEnd = async (node, propertyName) => {
	const event = new window.Event("transitionend", { bubbles: true });
	Object.defineProperty(event, "propertyName", { value: propertyName });
	await act(async () => node.dispatchEvent(event));
};

test("1. index.css defines smooth opacity-only arrival (0.25/180ms) and tool-state fade (0.3/120ms)", () => {
	const css = readFileSync("src/renderer/src/styles/index.css", "utf8");
	const rule = (selector) => {
		const at = css.indexOf(`${selector} {`);
		assert.notEqual(at, -1, `${selector} exists`);
		return css.slice(at, css.indexOf("}", at) + 1);
	};
	const arrival = rule(".lo-transcript-arrival");
	assert.match(arrival, ARRIVAL_FROM_RE);
	assert.match(arrival, ARRIVAL_ANIM_RE);
	assert.doesNotMatch(arrival, TRANSFORM_RE);

	const stateFade = rule(".lo-tool-state-fade");
	assert.match(stateFade, STATE_FADE_FROM_RE);
	assert.match(stateFade, STATE_FADE_ANIM_RE);
	assert.doesNotMatch(stateFade, TRANSFORM_RE);
});

test("2a. closed expandable ToolRow mounts lazily with zero disclosure DOM and zero matchMedia listeners", async (t) => {
	matchMediaSubscriptions = 0;
	const { container } = await mount(
		t,
		h(ToolRow, {
			toolName: "read",
			summary: "src/index.ts",
			outcome: "success",
			durationS: 0.2,
			details: h("pre", { "data-testid": "tool-payload" }, "file body"),
		}),
	);
	assert.equal(
		container.querySelector("[data-disclosure-body]"),
		null,
		"closed ToolRow mounts zero animated disclosure wrapper DOM",
	);
	assert.equal(
		matchMediaSubscriptions,
		0,
		"closed ToolRow subscribes to zero matchMedia listeners at rest",
	);

	// Open -> mounts at 0fr/opacity-0, then transitions to 1fr/opacity-100 after rAFs.
	const trigger = container.querySelector("button[aria-expanded]");
	assert.ok(trigger);
	await act(async () => {
		trigger.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	});
	const body = container.querySelector("[data-disclosure-body]");
	assert.ok(body, "opening mounts animated disclosure body");
	assert.match(body.className, GRID_CLOSED_RE);
	await flushFrames();
	assert.match(body.className, GRID_OPEN_RE);
	assert.ok(container.querySelector('[data-testid="tool-payload"]'));

	// Close -> retains payload inert/aria-hidden until grid-template-rows transitionend.
	await act(async () => {
		trigger.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	});
	assert.ok(container.querySelector('[data-testid="tool-payload"]'));
	assert.equal(body.getAttribute("aria-hidden"), "true");
	assert.equal(body.hasAttribute("inert"), true);
	await dispatchTransitionEnd(body, "grid-template-rows");
	assert.equal(container.querySelector('[data-testid="tool-payload"]'), null);
	assert.equal(container.querySelector("[data-disclosure-body]"), null);
});

test("2b. ToolRow applies color transitions and strictly post-mount state fades (never on initial mount)", async (t) => {
	// History / settled row mounted at rest must NOT carry lo-tool-state-fade anywhere.
	const settledMount = await mount(
		t,
		h(ToolRow, {
			toolName: "edit",
			summary: "src/app.tsx",
			outcome: "error",
			added: 5,
			removed: 2,
			durationS: 0.5,
			details: h("pre", null, "err"),
		}),
	);
	assert.equal(
		settledMount.container.querySelectorAll(".lo-tool-state-fade").length,
		0,
		"history/settled mount at rest has zero lo-tool-state-fade classes",
	);

	// Live composing row (no details, copy summary, running) -> running with real args + details -> settled error with diff.
	const live = await mount(
		t,
		h(ToolRow, {
			toolName: "edit",
			summary: "Preparing arguments",
			summaryIsCopy: true,
			outcome: "running",
			durationS: null,
			startedAt: null,
		}),
	);
	const disabledOuter = live.container.firstElementChild;
	assert.match(
		disabledOuter.className,
		TRANSITION_COLORS_RE,
		"disabled outer wrapper transitions ground colors smoothly",
	);
	assert.match(
		live.container.querySelector("[data-trace-verb]").className,
		TRANSITION_COLORS_RE,
		"verb span transitions color smoothly",
	);
	assert.equal(
		live.container.querySelectorAll(".lo-tool-state-fade").length,
		0,
		"initial live mount has zero state-fade classes",
	);

	// Composing copy -> real args AND disabled -> expandable (chevron appears).
	await live.render(
		h(ToolRow, {
			toolName: "edit",
			summary: "src/app.tsx",
			summaryIsCopy: false,
			outcome: "running",
			durationS: null,
			startedAt: Date.now(),
			details: h("pre", null, "patch"),
		}),
	);
	const bdi = live.container.querySelector("bdi");
	assert.ok(
		bdi.classList.contains("lo-tool-state-fade"),
		"resolved args fade in",
	);
	const chevronWrapper = live.container.querySelector(
		"button[aria-expanded] > span",
	);
	assert.ok(
		chevronWrapper.classList.contains("lo-tool-state-fade"),
		"newly available chevron fades in when Disclosure transitions disabled -> enabled",
	);

	// Running -> settled error with diff counters.
	await live.render(
		h(ToolRow, {
			toolName: "edit",
			summary: "src/app.tsx",
			summaryIsCopy: false,
			outcome: "error",
			added: 10,
			removed: 4,
			durationS: 0.4,
			details: h("pre", null, "patch"),
		}),
	);
	const fades = [...live.container.querySelectorAll(".lo-tool-state-fade")].map(
		(el) => el.textContent,
	);
	assert.ok(
		fades.some((text) => text.includes("+10")),
		"newly appearing diff counters fade in on running -> settled",
	);
	assert.ok(
		fades.some((text) => text.toLowerCase().includes("failed")),
		"newly appearing failure word fades in on running -> settled",
	);

	// summaryHold: true -> false (pending ellipsis -> resolved summary) also fades in.
	const held = await mount(
		t,
		h(ToolRow, {
			toolName: "bash",
			summary: "",
			summaryHold: true,
			outcome: "running",
			durationS: null,
			startedAt: null,
		}),
	);
	assert.equal(
		held.container.querySelectorAll(".lo-tool-state-fade").length,
		0,
	);
	await held.render(
		h(ToolRow, {
			toolName: "bash",
			summary: "pnpm test",
			summaryHold: false,
			outcome: "running",
			durationS: null,
			startedAt: Date.now(),
		}),
	);
	assert.ok(
		held.container
			.querySelector("bdi")
			?.classList.contains("lo-tool-state-fade"),
		"releasing summaryHold fades the resolved summary in",
	);
});

test("4. TranscriptEntrySlot starts from 0.25 opacity, tolerates 0.5px width jitter, retargets height mid-flight, and settles equal-height swaps on opacity transitionend", async (t) => {
	const layout = {
		begin() {},
		retainMotion: () => () => {},
		commit() {},
	};
	const makeSlotHarness = async (initialDims) => {
		const extents = new Map();
		const region = document.createElement("div");
		region.setAttribute("data-lo-transcript-scroll", "true");
		region.getBoundingClientRect = () => ({
			top: 0,
			bottom: 600,
			left: 0,
			right: 800,
			width: 800,
			height: 600,
		});
		document.body.appendChild(region);
		const root = createRoot(region);
		t.after(async () => {
			await act(async () => root.unmount());
			region.remove();
		});
		let dims = { ...initialDims };
		const renderSlot = async (props) => {
			await act(async () => {
				root.render(
					h(
						TranscriptEntrySlot,
						{
							entryKey: "slot-1",
							signature: props.signature,
							sessionKey: "s1:0",
							expanded: false,
							anchorHeader: true,
							recordIds: ["t1", "t2", "t3"],
							representation: props.representation,
							gap: 12,
							media: false,
							live: true,
							arrival: false,
							fromHeight: props.fromHeight,
							fromFirstHeight: props.fromHeight,
							layout,
							extents,
						},
						h("div", null, props.representation),
					),
				);
			});
			const shell = region.querySelector("[data-lo-transition-phase]");
			const payload = region.querySelector("[data-lo-slot-payload]");
			shell.getBoundingClientRect = () => ({
				top: 10,
				bottom: 10 + dims.height,
				left: 0,
				right: dims.width,
				width: dims.width,
				height: dims.height,
			});
			payload.getBoundingClientRect = () => ({
				top: 10,
				bottom: 10 + dims.height,
				left: 0,
				right: dims.width,
				width: dims.width,
				height: dims.height,
			});
			return { shell, payload };
		};
		return {
			renderSlot,
			extents,
			setDims(next) {
				dims = { ...dims, ...next };
			},
		};
	};

	// (a) Blank flash eliminated (0.25 start), 0.3px width jitter tolerated, and mid-flight height retarget.
	const h1 = await makeSlotHarness({ width: 600, height: 48 });
	const first = await h1.renderSlot({
		signature: "sig-1",
		representation: "inline",
		fromHeight: null,
	});
	// Seed cached extent at exact 600px width, then introduce 0.3px subpixel width jitter on swap.
	h1.extents.set("slot-1", {
		recordIds: ["t1", "t2"],
		height: 48,
		gap: 12,
		width: 600,
		font: window.getComputedStyle(first.payload).font,
		representation: "inline",
	});
	const opacityWrites = [];
	const origSetProperty = first.payload.style;
	let observedStartOpacity = null;
	Object.defineProperty(first.payload.style, "opacity", {
		configurable: true,
		get() {
			return opacityWrites.at(-1) ?? "";
		},
		set(val) {
			opacityWrites.push(String(val));
			if (observedStartOpacity === null) observedStartOpacity = String(val);
		},
	});
	h1.setDims({ width: 600.3, height: 24 });
	const swapped = await h1.renderSlot({
		signature: "sig-2",
		representation: "fold",
		fromHeight: 48,
	});
	assert.equal(
		swapped.shell.dataset.loTransitionPhase,
		"interpolating",
		"0.3px subpixel width drift stays eligible for smooth interpolation",
	);
	assert.equal(
		observedStartOpacity,
		"0.25",
		"structural swap fades from 0.25 opacity rather than flashing blank at 0",
	);
	assert.equal(swapped.shell.dataset.loTargetHeight, "24");

	// Mid-flight payload height grows from 24 -> 40 with 0.2px width drift: retargets instead of snapping!
	h1.setDims({ width: 600.2, height: 40 });
	const activeObserver = resizeObservers.at(-1);
	assert.ok(activeObserver, "ResizeObserver is active during interpolation");
	await act(async () => activeObserver.trigger());
	assert.equal(
		swapped.shell.dataset.loTransitionPhase,
		"interpolating",
		"mid-flight height shift within deadline retargets instead of abort-snapping",
	);
	assert.equal(swapped.shell.dataset.loTargetHeight, "40");
	assert.equal(swapped.shell.style.height, "40px");

	// Width jump > 0.5px still finishes immediately.
	h1.setDims({ width: 604, height: 40 });
	await act(async () => activeObserver.trigger());
	assert.equal(swapped.shell.dataset.loTransitionPhase, "settled");

	// (b) Equal-height swap settles cleanly on payload opacity transitionend (no 240ms stall).
	const h2 = await makeSlotHarness({ width: 600, height: 24 });
	const init2 = await h2.renderSlot({
		signature: "eq-1",
		representation: "fold",
		fromHeight: null,
	});
	h2.extents.set("slot-1", {
		recordIds: ["t1", "t2", "t3"],
		height: 24,
		gap: 12,
		width: 600,
		font: window.getComputedStyle(init2.payload).font,
		representation: "fold",
	});
	const eq = await h2.renderSlot({
		signature: "eq-2",
		representation: "turn",
		fromHeight: 24,
	});
	assert.equal(eq.shell.dataset.loTransitionPhase, "interpolating");
	await dispatchTransitionEnd(eq.payload, "opacity");
	assert.equal(
		eq.shell.dataset.loTransitionPhase,
		"settled",
		"equal-height swap settles on payload opacity transitionend without waiting for timeout",
	);
	void origSetProperty;
});

test("5. supersedes_tool_call_id preserves mountKey and exact ToolRow/slot DOM identity without arrival replay", async (t) => {
	const TS = 1_760_000_000_000;
	let state = EMPTY_TRANSCRIPT;
	const userRecord = {
		kind: "user",
		id: "u-1",
		ts: TS,
		text: "Run a read tool",
		images: [],
	};
	state = {
		...state,
		records: [userRecord],
		index: new Map([["u-1", 0]]),
	};

	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const propsOf = (transcript) =>
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-rekey", cwd: "/tmp", epoch: 1 },
				transcript,
				gate: null,
				waiting: true,
				loadingOlder: false,
				onLoadOlder: async () => true,
				containerRef: { current: null },
				isSmallView: false,
				status: "live",
				failure: null,
				awaitingHydration: false,
				onReconnect: () => {},
			}),
		);

	const { container, render } = await mount(t, propsOf(state));

	// Step 1: announce placeholder compose:0 live.
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "compose:0",
			tool_name: "read",
			argument_bytes: 28,
		},
		TS + 1_000,
	);
	await render(propsOf(state));
	const rowBefore = container.querySelector('[data-record-kind="tool"]');
	const slotBefore = container.querySelector(
		'[data-lo-entry-key="tool:compose:0"]',
	);
	assert.ok(rowBefore, "composing tool row mounted");
	assert.ok(slotBefore, "entry slot keyed by compose:0");
	assert.equal(rowBefore.getAttribute("data-record-id"), "tool:compose:0");
	assert.equal(
		rowBefore.classList.contains("lo-transcript-arrival"),
		true,
		"brand new composing tool row arrives once",
	);

	// Step 2: promote compose:0 -> call_xyz via supersedes_tool_call_id.
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "call_xyz",
			supersedes_tool_call_id: "compose:0",
			tool_name: "read",
			argument_bytes: 52,
			dictation_complete: true,
		},
		TS + 1_100,
	);
	const promotedRec = state.records.find((r) => r.id === "tool:call_xyz");
	assert.equal(promotedRec?.mountKey, "tool:compose:0");
	await render(propsOf(state));
	const rowAfterPromote = container.querySelector('[data-record-kind="tool"]');
	const slotAfterPromote = container.querySelector(
		'[data-lo-entry-key="tool:compose:0"]',
	);
	assert.equal(
		rowAfterPromote,
		rowBefore,
		"exact ToolRow DOM node survives supersedes_tool_call_id promotion",
	);
	assert.equal(
		slotAfterPromote,
		slotBefore,
		"exact TranscriptEntrySlot DOM node survives promotion",
	);
	assert.equal(
		rowAfterPromote.getAttribute("data-record-id"),
		"tool:call_xyz",
		"data-record-id still tracks the promoted real call id",
	);

	// Step 3: tool_execution_start and tool_execution_end keep mountKey and same DOM node.
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "call_xyz",
			tool_name: "read",
			args: { path: "README.md" },
			started_at_epoch: (TS + 1_200) / 1000,
		},
		TS + 1_200,
	);
	assert.equal(
		state.records.find((r) => r.id === "tool:call_xyz")?.mountKey,
		"tool:compose:0",
		"mountKey persists across tool_execution_start",
	);
	await render(propsOf(state));
	assert.equal(
		container.querySelector('[data-record-kind="tool"]'),
		rowBefore,
		"exact ToolRow DOM node survives tool_execution_start",
	);

	state = applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: "call_xyz",
			tool_name: "read",
			result: { content: [{ type: "text", text: "ok" }] },
			is_error: false,
			duration_s: 0.3,
		},
		TS + 1_500,
	);
	assert.equal(
		state.records.find((r) => r.id === "tool:call_xyz")?.mountKey,
		"tool:compose:0",
		"mountKey persists across tool_execution_end",
	);
	await render(propsOf(state));
	assert.equal(
		container.querySelector('[data-record-kind="tool"]'),
		rowBefore,
		"exact ToolRow DOM node survives tool_execution_end",
	);
});

test("6. WorkingLine animates live entrance (and skips cold open) plus fades on activity changes", async (t) => {
	// Live entrance (default enter=true): gets lo-transcript-arrival; initial activity has no state fade.
	const live = await mount(
		t,
		h(WorkingLine, {
			activity: { kind: "thinking" },
			phase: "thinking",
			clock: false,
		}),
	);
	const rootEl = live.container.querySelector("[data-lo-working-line]");
	assert.ok(rootEl);
	assert.equal(rootEl.classList.contains("lo-transcript-arrival"), true);
	assert.equal(
		live.container.querySelectorAll(".lo-tool-state-fade").length,
		0,
	);

	// Activity text change after mount fades the activity span.
	await live.render(
		h(WorkingLine, {
			activity: { kind: "running_tools", count: 2 },
			phase: "running",
			clock: false,
		}),
	);
	const activitySpan = live.container.querySelector(".lo-tool-state-fade");
	assert.ok(activitySpan, "activity text change applies lo-tool-state-fade");
	assert.match(activitySpan.textContent, TWO_RE);

	// Cold open (enter=false): no lo-transcript-arrival on root.
	const cold = await mount(
		t,
		h(WorkingLine, {
			activity: { kind: "thinking" },
			phase: "thinking",
			clock: false,
			enter: false,
		}),
	);
	const coldRoot = cold.container.querySelector("[data-lo-working-line]");
	assert.equal(coldRoot.classList.contains("lo-transcript-arrival"), false);
});
