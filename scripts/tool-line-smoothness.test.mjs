import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";

/*
 * Regression suite for tool-line motion smoothness:
 * 1. CSS motion contract (.lo-transcript-arrival 0.25/180ms, .lo-tool-state-fade 0.3/120ms,
 *    no .lo-tool-state-fade-alt / lo-stream-ink-alt)
 * 2. ToolRow steady in-place summaries/ticking clocks + newly-appearing settle marks & lazy Disclosure
 * 3. TurnSummary animated disclosure (covered in turn-collapse-behaviour.test.mjs as well)
 * 4. TranscriptEntrySlot 4 snap/flash fixes (0.25 opacity start, 0.5px width tolerance,
 *    mid-flight height retargeting, equal-height opacity transitionend completion)
 * 5. supersedes_tool_call_id DOM identity preservation (both inline ToolRow and TraceFold leading-tool promotion)
 * 6. WorkingLine live entrance (skip cold open) + steady full-opacity intent/count/phase updates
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
const BLEED_WIDTH_RE = /w-\[calc\(100%\+1rem\)\]/;
const RETARGET_TRANSITION_RE = /^height \d+ms var\(--ease-out-quart\)$/;
const TOOL_MOUNT_RE = /^tool-mount:\d+$/;
const TWO_RE = /2/;
const THREE_RE = /3/;
const COMPOSING_RE = /composing/i;
const QUEUED_RE = /queued|waiting/i;
const READING_FOO_RE = /Reading foo\.ts/;
const EDITING_BAR_RE = /Editing bar\.ts/;
const RESPONDING_RE = /responding/i;

const bundle = await build({
	stdin: {
		contents: [
			'export { Disclosure } from "./src/renderer/src/shared/components/ui/disclosure";',
			'export { ToolRow } from "./src/renderer/src/features/chat/components/trace/tool-row";',
			'export { TraceLine } from "./src/renderer/src/features/chat/components/trace/trace-line";',
			'export { WorkingLine } from "./src/renderer/src/features/chat/components/trace/working-line";',
			'export { TraceFold } from "./src/renderer/src/features/chat/components/trace/trace-fold";',
			'export { TranscriptEntrySlot } from "./src/renderer/src/features/chat/canonical/transcript-entry-slot";',
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";',
			'export { applyEvent, applyHistoryPage, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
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
	Disclosure,
	ToolRow,
	TraceLine,
	WorkingLine,
	TranscriptEntrySlot,
	CanonicalTranscript,
	applyEvent,
	applyHistoryPage,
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

test("1. index.css defines smooth opacity-only arrival (0.25/180ms) and tool-state fade (0.3/120ms) with no alternating flicker keyframes", () => {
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

	assert.equal(
		css.includes(".lo-tool-state-fade-alt"),
		false,
		"alternating flicker class .lo-tool-state-fade-alt is removed",
	);
	assert.equal(
		css.includes("lo-stream-ink-alt"),
		false,
		"alternating flicker keyframe lo-stream-ink-alt is removed",
	);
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

	const initialBdi = live.container.querySelector("bdi");
	const initialBdiWrapper = initialBdi?.parentElement;
	assert.ok(initialBdi, "initial bdi mounted");
	assert.ok(initialBdiWrapper, "initial bdi fade wrapper mounted");

	// Step A: Composing copy -> real args while staying disabled: wrapper and <bdi> stay exact same DOM nodes
	// at steady full opacity (zero lo-tool-state-fade / lo-tool-state-fade-alt on summary cell).
	await live.render(
		h(ToolRow, {
			toolName: "edit",
			summary: "src/app.tsx",
			summaryIsCopy: false,
			outcome: "running",
			durationS: null,
			startedAt: Date.now(),
		}),
	);
	const bdi = live.container.querySelector("bdi");
	const bdiWrapper = bdi?.parentElement;
	assert.equal(
		bdi === initialBdi,
		true,
		"resolved args keep the exact same <bdi> DOM node (zero key remount)",
	);
	assert.equal(
		bdiWrapper === initialBdiWrapper,
		true,
		"resolved args stay on the exact same persistent summary wrapper node",
	);
	assert.equal(
		bdiWrapper?.classList.contains("lo-tool-state-fade") ||
			bdiWrapper?.classList.contains("lo-tool-state-fade-alt"),
		false,
		"already-visible summary updating from copy to resolved args stays steady at full opacity",
	);

	// Step B: Details arrive (disabled -> expandable): chevron fades in, outer wrapper survives,
	// interactive button uses symmetrical w-[calc(100%+1rem)] bleed (D1).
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
	const interactiveOuter = live.container.firstElementChild;
	assert.equal(
		interactiveOuter === disabledOuter,
		true,
		"outer wrapper survives disabled -> interactive transition",
	);
	assert.match(
		interactiveOuter.className,
		TRANSITION_COLORS_RE,
		"interactive outer wrapper keeps transition-colors for smooth disabled->settled ground fade",
	);
	const interactiveButton = live.container.querySelector(
		"button[aria-expanded]",
	);
	assert.match(
		interactiveButton.className,
		BLEED_WIDTH_RE,
		"interactive ToolRow button uses w-[calc(100%+1rem)] symmetrical bleed matching disabled wrapper",
	);
	const chevronWrapper = live.container.querySelector(
		"button[aria-expanded] .lucide-chevron-right",
	);
	assert.ok(
		chevronWrapper.parentElement.classList.contains("lo-tool-state-fade"),
		"newly available chevron fades in when Disclosure transitions disabled -> enabled",
	);

	// A successful mutation fades in its newly reported counts; an error with
	// the same fields must never announce that those changes happened.
	const mutation = await mount(
		t,
		h(ToolRow, {
			toolName: "edit",
			summary: "src/app.tsx",
			outcome: "running",
			durationS: null,
		}),
	);
	await mutation.render(
		h(ToolRow, {
			toolName: "edit",
			summary: "src/app.tsx",
			outcome: "success",
			durationS: 0.4,
			added: 10,
			removed: 4,
			details: h("pre", null, "patch"),
		}),
	);
	assert.ok(
		mutation.container.querySelector(".lo-tool-state-fade .text-success")
			?.textContent === "+10",
	);
	// Running -> error: only the failure fades in; the existing duration stays steady.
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
	assert.doesNotMatch(live.container.textContent, /\+10|-4/);
	assert.ok(
		fades.some((text) => text.toLowerCase().includes("failed")),
		"newly appearing failure word fades in on running -> settled",
	);
	assert.equal(
		fades.some((text) => text.includes("0.4s")),
		false,
		"settled duration stays steady at full opacity when the running row already showed a ticking clock",
	);

	// After the 180ms settle window, settledFresh clears so container-query resizes never replay fades (U3).
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 220));
	});
	const fadesAfterSettle = [
		...live.container.querySelectorAll(".lo-tool-state-fade"),
	].map((el) => el.textContent);
	assert.equal(
		fadesAfterSettle.some(
			(text) =>
				text.includes("+10") ||
				text.toLowerCase().includes("failed") ||
				text.includes("0.4s"),
		),
		false,
		"settledFresh clears lo-tool-state-fade from diff counters and failure word after settle window",
	);

	// Direct (running, startedAt === null, no-details) -> (settled, with-details, duration):
	// duration is appearing from an empty slot so it DOES fade in, and outer wrapper keeps transition-colors (D1).
	const directSettle = await mount(
		t,
		h(ToolRow, {
			toolName: "read",
			summary: "Preparing arguments",
			summaryIsCopy: true,
			outcome: "running",
			durationS: null,
			startedAt: null,
		}),
	);
	const directOuter = directSettle.container.firstElementChild;
	assert.match(directOuter.className, TRANSITION_COLORS_RE);
	await directSettle.render(
		h(ToolRow, {
			toolName: "read",
			summary: "README.md",
			summaryIsCopy: false,
			outcome: "partial",
			deliveryState: "mailbox",
			durationS: 0.2,
			details: h("pre", null, "hello"),
		}),
	);
	assert.equal(directSettle.container.firstElementChild === directOuter, true);
	assert.match(directOuter.className, TRANSITION_COLORS_RE);
	assert.match(
		directSettle.container.querySelector("button[aria-expanded]").className,
		BLEED_WIDTH_RE,
	);
	const directFades = [
		...directSettle.container.querySelectorAll(".lo-tool-state-fade"),
	];
	assert.ok(
		directFades.some((el) => el.textContent?.includes("0.2s")),
		"settled duration fades in when appearing from an empty slot (startedAt === null)",
	);
	assert.ok(
		directFades.some((el) => el.querySelector("svg") !== null),
		"newly appearing partial outcome Glyph fades in on settle",
	);
	assert.equal(
		directSettle.container
			.querySelector("bdi")
			?.parentElement?.classList.contains("lo-tool-state-fade"),
		false,
		"resolved summary cell stays steady at full opacity during direct settle",
	);
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 220));
	});
	assert.equal(
		[...directSettle.container.querySelectorAll(".lo-tool-state-fade")].some(
			(el) => el.textContent?.includes("0.2s"),
		),
		false,
		"settledDurationFresh clears after the settle window",
	);

	// summaryHold: true -> false (pending ellipsis -> resolved summary) stays steady at full opacity (zero fade).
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
	assert.equal(
		held.container
			.querySelector("bdi")
			?.parentElement?.classList.contains("lo-tool-state-fade"),
		false,
		"releasing summaryHold keeps summary cell steady at full opacity with zero fade",
	);
	assert.equal(
		held.container.querySelectorAll(
			".lo-tool-state-fade, .lo-tool-state-fade-alt",
		).length,
		0,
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
	assert.match(
		swapped.shell.style.transition,
		RETARGET_TRANSITION_RE,
		"mid-flight retarget updates shell transition duration to remaining deadline ceiling (R1-4)",
	);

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

test("5. supersedes_tool_call_id preserves unique monotonic mountKey across repeating compose:0 turns and durable history merge", async (t) => {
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

	const consoleErrors = [];
	const origConsoleError = console.error;
	console.error = (...args) => {
		consoleErrors.push(args.map(String).join(" "));
		origConsoleError(...args);
	};
	t.after(() => {
		console.error = origConsoleError;
	});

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
	const firstComposeMountKey = state.records.find(
		(r) => r.id === "tool:compose:0",
	)?.mountKey;
	assert.match(
		firstComposeMountKey ?? "",
		TOOL_MOUNT_RE,
		"live compose row mints a unique monotonic mountKey",
	);
	await render(propsOf(state));
	const barBefore = container.querySelector("[data-turn-summary]");
	assert.ok(barBefore, "composing tool condenses immediately into TurnSummary");
	assert.equal(
		container.querySelector("[data-fold-ids]"),
		null,
		"TraceFold is retired from transcript flow",
	);
	assert.equal(
		barBefore.getAttribute("data-segment-active"),
		"true",
		"active bar shimmers while composing",
	);
	const barTrigger = barBefore.querySelector("button[aria-expanded]");
	assert.ok(barTrigger, "bar trigger mounted");
	await act(async () => {
		barTrigger.click();
	});
	const rowBefore = container.querySelector('[data-record-kind="tool"]');
	const slotBefore = container.querySelector(
		`[data-lo-entry-key="${firstComposeMountKey}"]`,
	);
	assert.ok(rowBefore, "expanded composing tool row mounted");
	assert.ok(slotBefore, "entry slot keyed by monotonic mountKey");
	assert.equal(rowBefore.getAttribute("data-record-id"), "tool:compose:0");

	// Step 2: promote compose:0 -> call_1 via supersedes_tool_call_id.
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "call_1",
			supersedes_tool_call_id: "compose:0",
			tool_name: "read",
			argument_bytes: 52,
			dictation_complete: true,
		},
		TS + 1_100,
	);
	const promotedRec = state.records.find((r) => r.id === "tool:call_1");
	assert.equal(promotedRec?.mountKey, firstComposeMountKey);
	await render(propsOf(state));
	assert.equal(
		container.querySelector("[data-turn-summary]") === barBefore,
		true,
		"exact TurnSummary DOM node survives supersedes_tool_call_id promotion",
	);
	assert.equal(
		barTrigger.getAttribute("aria-expanded"),
		"true",
		"expanded bar stays open across compose:0 -> call_1 promotion",
	);
	const rowAfterPromote = container.querySelector(
		'[data-record-kind="tool"][data-record-id="tool:call_1"]',
	);
	const slotAfterPromote = container.querySelector(
		`[data-lo-entry-key="${firstComposeMountKey}"]`,
	);
	assert.equal(
		rowAfterPromote === rowBefore,
		true,
		"exact ToolRow DOM node survives supersedes_tool_call_id promotion",
	);
	assert.equal(
		slotAfterPromote === slotBefore,
		true,
		"exact TranscriptEntrySlot DOM node survives promotion",
	);

	// Step 3: tool_execution_start and tool_execution_end keep mountKey and same DOM node.
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "call_1",
			tool_name: "read",
			args: { path: "README.md" },
			started_at_epoch: (TS + 1_200) / 1000,
		},
		TS + 1_200,
	);
	assert.equal(
		state.records.find((r) => r.id === "tool:call_1")?.mountKey,
		firstComposeMountKey,
		"mountKey persists across tool_execution_start",
	);
	await render(propsOf(state));
	assert.equal(
		container.querySelector(
			'[data-record-kind="tool"][data-record-id="tool:call_1"]',
		) === rowBefore,
		true,
		"exact ToolRow DOM node survives tool_execution_start",
	);

	state = applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: "call_1",
			tool_name: "read",
			result: { content: [{ type: "text", text: "ok" }] },
			is_error: false,
			duration_s: 0.3,
		},
		TS + 1_500,
	);
	assert.equal(
		state.records.find((r) => r.id === "tool:call_1")?.mountKey,
		firstComposeMountKey,
		"mountKey persists across tool_execution_end",
	);
	await render(propsOf(state));
	assert.equal(
		container.querySelector(
			'[data-record-kind="tool"][data-record-id="tool:call_1"]',
		) === rowBefore,
		true,
		"exact ToolRow DOM node survives tool_execution_end",
	);

	// Step 4 (R1-2 / R2-1): durable history page lands over promoted call_1; durable merge runs and preserves mountKey and DOM nodes.
	state = applyHistoryPage(state, {
		entries: [
			{
				type: "message",
				id: "hist-tool-1",
				ts: (TS + 1_500) / 1000,
				payload: {
					role: "tool",
					tool_call_id: "call_1",
					tool_name: "read",
					content: [{ type: "text", text: "durable-ok" }],
					is_error: false,
					provider_payload: { duration_s: 0.3 },
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	});
	const mergedCall1 = state.records.find((r) => r.id === "tool:call_1");
	assert.equal(
		mergedCall1?.output,
		"durable-ok",
		"durable applyHistoryPage genuinely merged the durable tool payload (R2-1)",
	);
	assert.equal(
		mergedCall1?.mountKey,
		firstComposeMountKey,
		"durable applyHistoryPage preserves promoted live tool mountKey (R1-2)",
	);
	await render(propsOf(state));
	assert.equal(
		container.querySelector(
			'[data-record-kind="tool"][data-record-id="tool:call_1"]',
		) === rowBefore,
		true,
		"ToolRow DOM node survives durable history merge without remount (R1-2)",
	);
	assert.equal(
		container.querySelector(`[data-lo-entry-key="${firstComposeMountKey}"]`) ===
			slotBefore,
		true,
		"TranscriptEntrySlot DOM node survives durable history merge without remount (R1-2)",
	);

	// Step 5 (R1-1): same-turn step 2 reuses placeholder compose:0 -> call_2 with a distinct mountKey,
	// zero React duplicate-key warnings, and preserves the expanded TurnSummary + flat ToolRows.
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "compose:0",
			tool_name: "bash",
			argument_bytes: 19,
		},
		TS + 2_000,
	);
	const secondComposeMountKey = state.records.find(
		(r) => r.id === "tool:compose:0",
	)?.mountKey;
	assert.match(secondComposeMountKey ?? "", TOOL_MOUNT_RE);
	assert.notEqual(
		secondComposeMountKey,
		firstComposeMountKey,
		"repeating compose:0 mints a distinct mountKey on step 2 (R1-1)",
	);
	await render(propsOf(state));
	const row2Before = container.querySelector(
		'[data-record-kind="tool"][data-record-id="tool:compose:0"]',
	);
	assert.ok(row2Before, "step 2 compose:0 mounted inside expanded bar");

	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "call_2",
			supersedes_tool_call_id: "compose:0",
			tool_name: "bash",
			argument_bytes: 40,
			dictation_complete: true,
		},
		TS + 2_100,
	);
	await render(propsOf(state));
	assert.equal(
		container.querySelector(
			'[data-record-kind="tool"][data-record-id="tool:call_2"]',
		) === row2Before,
		true,
		"step 2 ToolRow survives compose:0 -> call_2 promotion",
	);
	assert.equal(
		container.querySelector(
			'[data-record-kind="tool"][data-record-id="tool:call_1"]',
		) === rowBefore,
		true,
		"step 1 ToolRow stays mounted and untouched when step 2 promotes",
	);

	// Step 6 (R1-1): turn 2 after an assistant/user boundary also starts with compose:0 -> call_3,
	// getting its own distinct bar + expanded entry slot + distinct mountKey.
	const turn2User = {
		kind: "user",
		id: "u-2",
		ts: TS + 3_000,
		text: "Now run a second turn",
		images: [],
	};
	const turn2Records = [...state.records, turn2User];
	state = {
		...state,
		records: turn2Records,
		index: new Map(turn2Records.map((r, i) => [r.id, i])),
	};
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "compose:0",
			tool_name: "grep",
			argument_bytes: 16,
		},
		TS + 3_100,
	);
	const thirdComposeMountKey = state.records.find(
		(r) => r.id === "tool:compose:0",
	)?.mountKey;
	assert.match(thirdComposeMountKey ?? "", TOOL_MOUNT_RE);
	assert.notEqual(thirdComposeMountKey, firstComposeMountKey);
	assert.notEqual(thirdComposeMountKey, secondComposeMountKey);
	await render(propsOf(state));
	const allBars = container.querySelectorAll("[data-turn-summary]");
	assert.equal(
		allBars.length,
		2,
		"turn 2 renders its own distinct TurnSummary",
	);
	const turn2Trigger = allBars[1].querySelector("button[aria-expanded]");
	await act(async () => {
		turn2Trigger.click();
	});
	const row3Before = container.querySelector(
		'[data-record-kind="tool"][data-record-id="tool:compose:0"]',
	);
	const slot3Before = container.querySelector(
		`[data-lo-entry-key="${thirdComposeMountKey}"]`,
	);
	assert.ok(row3Before, "turn 2 compose:0 mounted inside turn 2 bar");
	assert.ok(slot3Before, "turn 2 gets its own distinct entry slot");
	assert.equal(slot3Before !== slotBefore, true);
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "call_3",
			supersedes_tool_call_id: "compose:0",
			tool_name: "grep",
			argument_bytes: 36,
			dictation_complete: true,
		},
		TS + 3_200,
	);
	await render(propsOf(state));
	assert.equal(
		container.querySelector(
			'[data-record-kind="tool"][data-record-id="tool:call_3"]',
		) === row3Before,
		true,
		"turn 2 ToolRow survives compose:0 -> call_3 promotion",
	);
	assert.equal(
		consoleErrors.some((msg) => msg.includes("same key")),
		false,
		"zero React duplicate-key warnings across repeating compose:0 promotions",
	);
});

test("5b. Unified TurnSummary preserves DOM identity when its leading tool promotes via supersedes_tool_call_id with zero TraceFolds", async (t) => {
	const TS = 1_760_000_000_000;
	const userRecord = {
		kind: "user",
		id: "u-fold-promote",
		ts: TS,
		text: "Run parallel tools",
		images: [],
	};
	let state = {
		...EMPTY_TRANSCRIPT,
		records: [userRecord],
		index: new Map([["u-fold-promote", 0]]),
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const propsOf = (transcript) =>
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-fold-promote", cwd: "/tmp", epoch: 1 },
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

	// Three tools composing in parallel condense into one unified active TurnSummary led by compose:0.
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "compose:0",
			tool_name: "bash",
			argument_bytes: 12,
		},
		TS + 100,
	);
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "compose:1",
			tool_name: "bash",
			argument_bytes: 14,
		},
		TS + 200,
	);
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "compose:2",
			tool_name: "bash",
			argument_bytes: 16,
		},
		TS + 300,
	);
	await render(propsOf(state));

	const barBefore = container.querySelector("[data-turn-summary]");
	const barButtonBefore = barBefore?.querySelector("button[aria-expanded]");
	assert.ok(barBefore, "3-tool unified TurnSummary mounted");
	assert.ok(barButtonBefore, "TurnSummary trigger button mounted");
	assert.equal(
		container.querySelector("[data-fold-ids]"),
		null,
		"zero TraceFolds mount in unified flow",
	);
	assert.equal(
		barBefore.getAttribute("data-segment-ids"),
		"tool:compose:0 tool:compose:1 tool:compose:2",
	);
	assert.equal(barBefore.getAttribute("data-segment-active"), "true");

	// Leading tool promotes compose:0 -> call_lead via supersedes_tool_call_id.
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "call_lead",
			supersedes_tool_call_id: "compose:0",
			tool_name: "bash",
			argument_bytes: 28,
			dictation_complete: true,
		},
		TS + 400,
	);
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "call_lead",
			tool_name: "bash",
			args: { command: "echo first" },
			started_at_epoch: (TS + 450) / 1000,
		},
		TS + 450,
	);
	await render(propsOf(state));

	const barAfterPromote = container.querySelector("[data-turn-summary]");
	const barButtonAfterPromote = barAfterPromote?.querySelector(
		"button[aria-expanded]",
	);
	assert.equal(
		barAfterPromote === barBefore,
		true,
		"TurnSummary root DOM node survives leading-tool supersedes_tool_call_id promotion without remounting",
	);
	assert.equal(
		barButtonAfterPromote === barButtonBefore,
		true,
		"TurnSummary trigger button survives leading-tool promotion without remounting",
	);
	assert.equal(
		barAfterPromote.getAttribute("data-segment-ids"),
		"tool:call_lead tool:compose:1 tool:compose:2",
		"data-segment-ids reflects the promoted leading tool id",
	);
	assert.equal(
		barAfterPromote.querySelectorAll(
			".lo-tool-state-fade, .lo-tool-state-fade-alt",
		).length,
		0,
		"leading-tool promotion inside TraceFold applies zero flicker fade classes",
	);

	// 4th and 5th tools update the run count (3 -> 4 -> 5) and swap live tool with zero flicker fades.
	state = applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: "call_lead",
			tool_name: "bash",
			result: { content: [{ type: "text", text: "first" }] },
			is_error: false,
			duration_s: 0.2,
		},
		TS + 500,
	);
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "call_4",
			tool_name: "bash",
			args: { command: "echo fourth" },
			started_at_epoch: (TS + 550) / 1000,
		},
		TS + 550,
	);
	await render(propsOf(state));
	assert.equal(
		container.querySelector("[data-turn-summary]") === barBefore,
		true,
	);
	assert.equal(
		barBefore.querySelectorAll(".lo-tool-state-fade, .lo-tool-state-fade-alt")
			.length,
		0,
		"4th tool count increment + live clause update keeps zero fade classes on TurnSummary",
	);

	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "call_5",
			tool_name: "bash",
			args: { command: "echo fifth" },
			started_at_epoch: (TS + 600) / 1000,
		},
		TS + 600,
	);
	await render(propsOf(state));
	assert.equal(
		container.querySelector("[data-turn-summary]") === barBefore,
		true,
	);
	assert.equal(
		barBefore.querySelectorAll(".lo-tool-state-fade, .lo-tool-state-fade-alt")
			.length,
		0,
		"5th tool count increment keeps zero fade classes on TurnSummary",
	);
});

test("6. WorkingLine animates live entrance (and skips cold open) while keeping intent, count, and phase updates steady with zero fade classes and zero childList churn", async (t) => {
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
		live.container.querySelectorAll(
			".lo-tool-state-fade, .lo-tool-state-fade-alt",
		).length,
		0,
	);
	const initialActivitySpan = rootEl.querySelector(".lo-intent-shimmer-base");
	assert.ok(initialActivitySpan);

	let childListMutations = 0;
	const observer = new window.MutationObserver((records) => {
		for (const record of records) {
			if (record.type === "childList") childListMutations += 1;
		}
	});
	observer.observe(rootEl, { childList: true, subtree: true });
	t.after(() => observer.disconnect());

	const assertSteadyUpdate = async (activity, phase, expectedRe, label) => {
		await live.render(
			h(WorkingLine, {
				activity,
				phase,
				clock: false,
			}),
		);
		assert.equal(
			rootEl.querySelector(".lo-intent-shimmer-base") === initialActivitySpan,
			true,
			`${label}: keeps exact same <span> DOM node`,
		);
		assert.equal(
			initialActivitySpan.classList.contains("lo-tool-state-fade") ||
				initialActivitySpan.classList.contains("lo-tool-state-fade-alt"),
			false,
			`${label}: stays steady at full opacity with zero fade classes`,
		);
		assert.equal(
			live.container.querySelectorAll(
				".lo-tool-state-fade, .lo-tool-state-fade-alt",
			).length,
			0,
			`${label}: zero flicker fade classes anywhere in WorkingLine`,
		);
		assert.match(initialActivitySpan.textContent, expectedRe);
	};

	// Intent-to-intent updates stay steady with zero flicker.
	await assertSteadyUpdate(
		{ kind: "text", text: "Reading foo.ts" },
		"running",
		READING_FOO_RE,
		"thinking -> intent",
	);
	await assertSteadyUpdate(
		{ kind: "text", text: "Editing bar.ts" },
		"running",
		EDITING_BAR_RE,
		"intent -> intent",
	);

	// Tool count updates: running 2 -> 3, composing 1 -> 2, queued 2 -> 1.
	await assertSteadyUpdate(
		{ kind: "running_tools", count: 2 },
		"running",
		TWO_RE,
		"running 2 tools",
	);
	await assertSteadyUpdate(
		{ kind: "running_tools", count: 3 },
		"running",
		THREE_RE,
		"running 3 tools",
	);
	await assertSteadyUpdate(
		{ kind: "composing", count: 1 },
		"composing",
		COMPOSING_RE,
		"composing 1",
	);
	await assertSteadyUpdate(
		{ kind: "composing", count: 2 },
		"composing",
		TWO_RE,
		"composing 2",
	);
	await assertSteadyUpdate(
		{ kind: "queued", count: 2 },
		"queued",
		TWO_RE,
		"queued 2",
	);
	await assertSteadyUpdate(
		{ kind: "queued", count: 1 },
		"queued",
		QUEUED_RE,
		"queued 1",
	);

	// Phase transition to responding stays steady.
	await assertSteadyUpdate(
		{ kind: "responding" },
		"responding",
		RESPONDING_RE,
		"responding phase",
	);

	assert.equal(
		childListMutations,
		0,
		"zero childList add/remove inside aria-live=polite across all activity/count/phase changes",
	);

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

test("7. Disclosure clears bodyMotion.exiting if disabled or children become null mid-close (R1-3 / Q1)", async (t) => {
	const { container, render } = await mount(
		t,
		h(
			Disclosure,
			{
				animate: true,
				open: true,
				summary: h("span", null, "Row"),
			},
			h("pre", { "data-testid": "disc-body" }, "payload"),
		),
	);
	assert.ok(container.querySelector("[data-disclosure-body]"));

	// Start animated close (exiting = true, body retained pending transitionend).
	await render(
		h(
			Disclosure,
			{
				animate: true,
				open: false,
				summary: h("span", null, "Row"),
			},
			h("pre", { "data-testid": "disc-body" }, "payload"),
		),
	);
	assert.ok(
		container.querySelector("[data-disclosure-body]"),
		"closing retains animated body until transitionend",
	);

	// Flip disabled=true mid-close: unmounts exit immediately and clears exiting flag.
	await render(
		h(
			Disclosure,
			{
				animate: true,
				open: false,
				disabled: true,
				summary: h("span", null, "Row"),
			},
			h("pre", { "data-testid": "disc-body" }, "payload"),
		),
	);
	assert.equal(container.querySelector("[data-disclosure-body]"), null);

	// Re-enable while still closed: no phantom exiting body remounts!
	await render(
		h(
			Disclosure,
			{
				animate: true,
				open: false,
				disabled: false,
				summary: h("span", null, "Row"),
			},
			h("pre", { "data-testid": "disc-body" }, "payload"),
		),
	);
	assert.equal(
		container.querySelector("[data-disclosure-body]"),
		null,
		"re-enabling after mid-close disable never remounts a phantom exiting body",
	);

	// Same guard when children becomes null mid-close and later returns while closed.
	await render(
		h(
			Disclosure,
			{
				animate: true,
				open: true,
				summary: h("span", null, "Row"),
			},
			h("pre", { "data-testid": "disc-body" }, "payload"),
		),
	);
	await render(
		h(
			Disclosure,
			{
				animate: true,
				open: false,
				summary: h("span", null, "Row"),
			},
			h("pre", { "data-testid": "disc-body" }, "payload"),
		),
	);
	await render(
		h(Disclosure, {
			animate: true,
			open: false,
			summary: h("span", null, "Row"),
		}),
	);
	await render(
		h(
			Disclosure,
			{
				animate: true,
				open: false,
				summary: h("span", null, "Row"),
			},
			h("pre", { "data-testid": "disc-body" }, "payload"),
		),
	);
	assert.equal(
		container.querySelector("[data-disclosure-body]"),
		null,
		"restoring children after mid-close unmount never remounts a phantom exiting body",
	);
});

test("8. TraceLine uses lazy-mounted animated Disclosure parity with ToolRow (D4)", async (t) => {
	const { container } = await mount(
		t,
		h(TraceLine, {
			action: "READ",
			filePath: "docs/branding.md",
			details: h("pre", { "data-testid": "trace-line-details" }, "details"),
		}),
	);
	assert.equal(container.querySelector("[data-disclosure-body]"), null);
	const trigger = container.querySelector("button[aria-expanded]");
	assert.ok(trigger);
	await act(async () => {
		trigger.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	});
	const body = container.querySelector("[data-disclosure-body]");
	assert.ok(body, "expandable TraceLine mounts animated disclosure body");
	assert.match(body.className, GRID_CLOSED_RE);
	await flushFrames();
	assert.match(body.className, GRID_OPEN_RE);
	await act(async () => {
		trigger.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	});
	assert.equal(body.getAttribute("aria-hidden"), "true");
	await dispatchTransitionEnd(body, "grid-template-rows");
	assert.equal(container.querySelector("[data-disclosure-body]"), null);
});
