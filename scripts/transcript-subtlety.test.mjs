import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";
import { mixOklab, ratio } from "../src/shared/theme-engine/color.mjs";
import {
	CONTRAST_PRESETS,
	applyContrast,
} from "../src/shared/theme-engine/contrast.mjs";
import { loadPalettes } from "./palette-source.mjs";

/*
 * REGRESSION SUITE: TRANSCRIPT LEADING, QUIET ACTIVITY BARS & MUTED COMMENTARY.
 *
 * Covers the behavioral and contrast contracts for:
 * 1. `AssistantRow` settled interim commentary muting (`!streaming && callsTools && !refused`):
 *    - Streaming rows carry NO `data-assistant-kind` and keep `text-ink` (zero flash).
 *    - Settled `callsTools: true` non-refused commentary carries `data-assistant-kind="commentary"`
 *      and transitions smoothly in place to `text-ink-dim` while preserving `1.6` prose leading.
 *    - Settled `callsTools: false` closing `answer` and non-closing `response` rows keep `text-ink`.
 *    - Refused (`stopReason: "refusal"`) and errored (`error: true`) rows carry `data-lo-refused="true"`
 *      and remain at full `text-ink` even when `callsTools: true`.
 * 2. Quiet activity bars (`TurnSummary`, `IntentShimmer`, `CalmReceiptDisclosure`, `TodoProgress`,
 *    `ToolRow` inline file button): `text-meta`, `--lo-activity-ink` resting text, `text-ink-disabled`
 *    chevron lifting to `text-ink-dim` on hover/focus, and preserved `min-h-8` (32px) target.
 * 3. `--lo-activity-ink` OKLab mix parsed directly from `src/renderer/src/styles/index.css`
 *    clears WCAG AA (>= 4.5:1) on `canvas`, `surface`, and `sunken` across all 59 palettes,
 *    and resets to full `var(--lo-ink-dim)` under `html[data-glass~="canvas"]`.
 */

const RE_ACTIVITY_INK_MIX =
	/--lo-activity-ink:\s*light-dark\(\s*color-mix\(in oklab,\s*var\(--lo-ink-dim\)\s*([\d.]+)%,\s*var\(--lo-canvas\)\),\s*color-mix\(in oklab,\s*var\(--lo-ink-dim\)\s*([\d.]+)%,\s*var\(--lo-canvas\)\)\s*\);/;
const RE_GLASS_ACTIVITY_INK =
	/html\[data-glass~="canvas"\]\s*\{\s*--lo-activity-ink:\s*var\(--lo-ink-dim\);\s*\}/;
const RE_MD_LINE_HEIGHT_16 = /--md-line-height:\s*1\.6/;
const RE_MIN_H_8 = /\bmin-h-8\b/;
const RE_TEXT_META = /\btext-meta\b/;
const RE_TEXT_BODY_SM = /\btext-body-sm\b/;
const RE_ACTIVITY_INK_CLASS = /text-\[var\(--lo-activity-ink\)\]/;
const RE_HOVER_INK_MUTED = /group-hover\/toolgroup:text-ink-muted/;
const RE_FOCUS_VISIBLE_INK_MUTED =
	/group-focus-visible\/toolgroup:text-ink-muted/;
const RE_TODO_HOVER_INK_MUTED = /hover:text-ink-muted/;
const RE_TODO_FOCUS_VISIBLE_INK_MUTED = /focus-visible:text-ink-muted/;
const RE_DATA_ACTIVE_TRUE = /data-active="true"/;
const RE_CHEVRON_DISABLED =
	/text-ink-disabled group-hover\/toolgroup:text-ink-dim group-focus-visible\/toolgroup:text-ink-dim/;

const dom = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = dom;

class FakeAudio {
	constructor() {
		this.src = null;
		this.played = false;
		this.paused = true;
		this.currentTime = 0;
		this.duration = 0;
		this.volume = 1;
		this.playbackRate = 1;
		this.preload = "";
		this.onended = null;
		this.onerror = null;
	}
	play() {
		this.played = true;
		this.paused = false;
		return Promise.resolve();
	}
	pause() {
		this.paused = true;
	}
	removeAttribute(name) {
		if (name === "src") this.src = null;
	}
	load() {}
}
const originalAudio = Object.getOwnPropertyDescriptor(globalThis, "Audio");
globalThis.Audio = FakeAudio;

const originals = new Map();
const pendingRafs = new Set();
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
	requestAnimationFrame: (callback) => {
		const id = setTimeout(() => {
			pendingRafs.delete(id);
			callback(Date.now());
		}, 0);
		pendingRafs.add(id);
		return id;
	},
	cancelAnimationFrame: (id) => {
		pendingRafs.delete(id);
		clearTimeout(id);
	},
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	MutationObserver: window.MutationObserver,
	NodeFilter: window.NodeFilter,
	HTMLInputElement: window.HTMLInputElement,
	IntersectionObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
		takeRecords() {
			return [];
		}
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
window.matchMedia ??= shims.matchMedia;
window.Element.prototype.scrollIntoView = () => {};

const { createRoot } = await import("react-dom/client");
const { act } = await import("react");

after(() => {
	for (const id of pendingRafs) clearTimeout(id);
	pendingRafs.clear();
	dom.window.close();
	if (originalAudio) Object.defineProperty(globalThis, "Audio", originalAudio);
	else Reflect.deleteProperty(globalThis, "Audio");
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

const bundle = await build({
	stdin: {
		contents: `
			export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";
			export { TodoProgress } from "./src/renderer/src/features/chat/canonical/inline-todos";
			export { TurnSummary } from "./src/renderer/src/features/chat/components/trace/turn-summary";
			export { ToolRow } from "./src/renderer/src/features/chat/components/trace/tool-row";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	loader: { ".css": "empty", ".svg": "text", ".png": "dataurl" },
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
});
const bundlePath = new URL(
	`./_transcript-subtlety-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const { CanonicalTranscript, TodoProgress, TurnSummary, ToolRow } =
	await import(bundlePath.href);
await unlink(bundlePath);

const transcriptOf = (records) => ({
	records,
	index: new Map(records.map((record, position) => [record.id, position])),
	generation: 1,
	oldestId: null,
	hasMore: false,
	argsByCall: new Map(),
});

const mountTranscript = async (t, records) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	});
	const render = async (nextRecords) => {
		await act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(CanonicalTranscript, {
						frontend: null,
						transcript: transcriptOf(nextRecords),
						gate: null,
						waiting: false,
						loadingOlder: false,
						onLoadOlder: async () => true,
						containerRef: { current: container },
						isSmallView: false,
						status: "live",
						failure: null,
						awaitingHydration: false,
						onReconnect: () => {},
					}),
				),
			);
		});
	};
	await render(records);
	const turnWrapper = (id) => {
		const row = container.querySelector(`[data-record-id="${id}"]`);
		assert.ok(row, `expected rendered row for ${id}`);
		const wrapper = row.querySelector(
			"[data-assistant-kind], [data-lo-streaming]",
		);
		assert.ok(wrapper, `expected turn wrapper inside ${id}`);
		return wrapper;
	};
	return { container, render, turnWrapper };
};

const mountElement = async (t, element) => {
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	t.after(async () => {
		await act(async () => root.unmount());
		host.remove();
	});
	await act(async () => {
		root.render(element);
	});
	return host;
};

const userRow = (id, ts, text) => ({
	kind: "user",
	id,
	ts,
	text,
	images: [],
});

const assistantRow = (id, ts, text, overrides = {}) => ({
	kind: "assistant",
	id,
	ts,
	text,
	streaming: false,
	callsTools: false,
	stopReason: "stop",
	error: false,
	complete: true,
	truncated: false,
	images: [],
	...overrides,
});

const toolRow = (id, ts, toolCallId) => ({
	kind: "tool",
	id,
	ts,
	toolCallId,
	toolName: "read",
	args: { path: "README.md" },
	intent: "Reading README.md",
	result: "ok",
	isError: false,
	outcome: "success",
	running: false,
	durationS: 0.4,
});

test("AssistantRow withholds data-assistant-kind while streaming and transitions smoothly to muted commentary on settle", async (t) => {
	const recordsStreaming = [
		userRow("u-1", 1000, "Inspect the layout"),
		assistantRow("a-commentary", 1001, "Let me check the layout first.", {
			streaming: true,
			callsTools: true,
			stopReason: null,
			complete: false,
		}),
	];
	const mounted = await mountTranscript(t, recordsStreaming);
	const streamingEl = mounted.turnWrapper("a-commentary");
	assert.equal(
		streamingEl.getAttribute("data-assistant-kind"),
		null,
		"streaming row withholds data-assistant-kind so live prose never flashes muted",
	);
	assert.equal(streamingEl.getAttribute("data-lo-streaming"), "true");
	assert.equal(streamingEl.classList.contains("text-ink"), true);
	assert.equal(streamingEl.classList.contains("text-ink-dim"), false);
	assert.equal(streamingEl.classList.contains("transition-colors"), true);
	assert.equal(streamingEl.classList.contains("duration-base"), true);
	assert.equal(streamingEl.classList.contains("ease-out-quart"), true);

	// Pre-tool-row frame: `message_end` settles (`streaming: false, callsTools: true`)
	// BEFORE `tool_execution_start` arrives. Even though `closesTurn` can momentarily
	// be `true` here, `data-assistant-kind` MUST already be `"commentary"` in lockstep
	// with `text-ink-dim` so `.lo-markdown` transitions smoothly without snapping later.
	const recordsPreTool = [
		userRow("u-1", 1000, "Inspect the layout"),
		assistantRow("a-commentary", 1001, "Let me check the layout first.", {
			streaming: false,
			callsTools: true,
			stopReason: "tool_calls",
		}),
	];
	await mounted.render(recordsPreTool);

	const preToolEl = mounted.turnWrapper("a-commentary");
	assert.equal(
		preToolEl,
		streamingEl,
		"settling before tool rows arrive preserves the exact turn wrapper DOM node",
	);
	assert.equal(
		preToolEl.getAttribute("data-assistant-kind"),
		"commentary",
		"pre-tool settled callsTools row emits commentary (never answer) even when closesTurn is true",
	);
	assert.equal(preToolEl.getAttribute("data-lo-refused"), null);
	assert.equal(preToolEl.classList.contains("text-ink-dim"), true);
	assert.equal(preToolEl.classList.contains("text-ink"), false);

	// Settle the full turn once the tool call and closing final answer land.
	const recordsSettled = [
		userRow("u-1", 1000, "Inspect the layout"),
		assistantRow("a-commentary", 1001, "Let me check the layout first.", {
			streaming: false,
			callsTools: true,
			stopReason: "tool_calls",
		}),
		toolRow("t-1", 1002, "call-1"),
		assistantRow("a-answer", 1003, "Everything is aligned cleanly.", {
			streaming: false,
			callsTools: false,
			stopReason: "stop",
		}),
	];
	await mounted.render(recordsSettled);

	const commentaryEl = mounted.turnWrapper("a-commentary");
	assert.equal(
		commentaryEl,
		streamingEl,
		"settling preserves the exact turn wrapper DOM node so color transitions cleanly",
	);
	assert.equal(commentaryEl.getAttribute("data-assistant-kind"), "commentary");
	assert.equal(commentaryEl.getAttribute("data-lo-refused"), null);
	assert.equal(commentaryEl.classList.contains("text-ink-dim"), true);
	assert.equal(commentaryEl.classList.contains("text-ink"), false);
	assert.match(
		commentaryEl.querySelector(".lo-markdown")?.getAttribute("style") ?? "",
		RE_MD_LINE_HEIGHT_16,
		"settled commentary keeps 1.6 prose leading with zero layout shift",
	);

	const answerEl = mounted.turnWrapper("a-answer");
	assert.equal(answerEl.getAttribute("data-assistant-kind"), "answer");
	assert.equal(answerEl.getAttribute("data-turn-answer"), "true");
	assert.equal(answerEl.classList.contains("text-ink"), true);
	assert.equal(answerEl.classList.contains("text-ink-dim"), false);
});

test("AssistantRow keeps non-closing settled response and refused/error rows at full text-ink", async (t) => {
	const records = [
		userRow("u-1", 1000, "First question"),
		// Non-closing final response (callsTools: false) followed by a later answer
		// in the same turn (e.g. proactive handover before a follow-up closing answer).
		assistantRow("a-response", 1001, "Initial status without tool calls.", {
			callsTools: false,
			stopReason: "stop",
		}),
		// Refusal even when callsTools is true must carry data-lo-refused and stay text-ink.
		assistantRow("a-refused", 1002, "I cannot perform that request.", {
			callsTools: true,
			stopReason: "refusal",
		}),
		// Errored assistant message even when callsTools is true must carry data-lo-refused and stay text-ink.
		assistantRow("a-error", 1003, "Provider returned an error.", {
			callsTools: true,
			error: true,
			stopReason: "error",
		}),
		assistantRow("a-closing", 1004, "Final answer for the turn.", {
			callsTools: false,
			stopReason: "stop",
		}),
	];
	const mounted = await mountTranscript(t, records);

	const responseEl = mounted.turnWrapper("a-response");
	assert.equal(responseEl.getAttribute("data-assistant-kind"), "response");
	assert.equal(responseEl.getAttribute("data-turn-answer"), null);
	assert.equal(responseEl.classList.contains("text-ink"), true);
	assert.equal(responseEl.classList.contains("text-ink-dim"), false);

	for (const id of ["a-refused", "a-error"]) {
		const el = mounted.turnWrapper(id);
		assert.equal(
			el.getAttribute("data-lo-refused"),
			"true",
			`${id} carries data-lo-refused="true"`,
		);
		assert.equal(
			el.classList.contains("text-ink"),
			true,
			`${id} stays at full text-ink`,
		);
		assert.equal(
			el.classList.contains("text-ink-dim"),
			false,
			`${id} is never muted to text-ink-dim`,
		);
	}

	const closingEl = mounted.turnWrapper("a-closing");
	assert.equal(closingEl.getAttribute("data-assistant-kind"), "answer");
	assert.equal(closingEl.classList.contains("text-ink"), true);
	assert.equal(closingEl.classList.contains("text-ink-dim"), false);
});

test("quiet activity bars use text-meta, --lo-activity-ink, text-ink-disabled chevron, hover/focus parity, and 32px hit area", async (t) => {
	const settledHost = await mountElement(
		t,
		h(
			TurnSummary,
			{
				recordIds: ["t-1"],
				anchorRecordId: "t-1",
				durationS: 4.2,
				actionCount: 2,
				title: null,
				proseSummary: "Explored 2 files",
				mediaCount: 1,
				active: false,
				open: false,
				onOpenChange: () => {},
			},
			h("div", null, "detail"),
		),
	);
	const settledSummary = settledHost.innerHTML;
	assert.match(settledSummary, RE_MIN_H_8);
	assert.match(settledSummary, RE_TEXT_META);
	assert.match(settledSummary, RE_ACTIVITY_INK_CLASS);
	assert.match(settledSummary, RE_CHEVRON_DISABLED);
	assert.match(settledSummary, RE_HOVER_INK_MUTED);
	assert.match(settledSummary, RE_FOCUS_VISIBLE_INK_MUTED);
	assert.doesNotMatch(settledSummary, RE_TEXT_BODY_SM);

	// Both `<Dot />` and the trailing media clause carry hover and focus-visible lifts.
	const dotSpan = [...settledHost.querySelectorAll("span")].find(
		(el) => el.textContent === "·" && el.getAttribute("aria-hidden") === "true",
	);
	assert.ok(dotSpan, "expected media separator Dot span");
	assert.match(dotSpan.className, RE_ACTIVITY_INK_CLASS);
	assert.match(dotSpan.className, RE_HOVER_INK_MUTED);
	assert.match(dotSpan.className, RE_FOCUS_VISIBLE_INK_MUTED);
	const mediaSpan = dotSpan.nextElementSibling;
	assert.ok(mediaSpan, "expected trailing mediaClause span after Dot");
	assert.match(mediaSpan.className, RE_ACTIVITY_INK_CLASS);
	assert.match(mediaSpan.className, RE_HOVER_INK_MUTED);
	assert.match(mediaSpan.className, RE_FOCUS_VISIBLE_INK_MUTED);

	// Active bar past ACTIVE_ELAPSED_REVEAL_S renders elapsed span with hover/focus lift.
	const activeHost = await mountElement(
		t,
		h(
			TurnSummary,
			{
				recordIds: ["t-1"],
				anchorRecordId: "t-1",
				durationS: null,
				actionCount: 1,
				title: null,
				active: true,
				activeStartedAtMs: Date.now() - 15_000,
				activePhaseLabel: "Reading files",
				open: false,
				onOpenChange: () => {},
			},
			h("div", null, "detail"),
		),
	);
	const activeSummary = activeHost.innerHTML;
	assert.match(activeSummary, RE_MIN_H_8);
	assert.match(activeSummary, RE_TEXT_META);
	assert.match(activeSummary, RE_DATA_ACTIVE_TRUE);
	const elapsedSpan = activeHost.querySelector("[data-segment-elapsed]");
	assert.ok(elapsedSpan, "expected elapsed clock span past reveal threshold");
	assert.match(elapsedSpan.className, RE_ACTIVITY_INK_CLASS);
	assert.match(elapsedSpan.className, RE_HOVER_INK_MUTED);
	assert.match(elapsedSpan.className, RE_FOCUS_VISIBLE_INK_MUTED);

	const loadedTodo = (
		await mountElement(
			t,
			h(TodoProgress, {
				view: {
					root: { current: null },
					id: "todos-1",
					owner: "u-1",
					expanded: new Set(),
					plan: {
						totalTodos: 3,
						todos: [
							{
								name: "",
								items: [
									{ text: "One", status: "done" },
									{ text: "Two", status: "pending" },
									{ text: "Three", status: "pending" },
								],
							},
						],
					},
					live: false,
					open: false,
					toggle: () => {},
				},
			}),
		)
	).innerHTML;
	assert.match(loadedTodo, RE_TEXT_META);
	assert.match(loadedTodo, RE_ACTIVITY_INK_CLASS);
	assert.match(loadedTodo, RE_TODO_HOVER_INK_MUTED);
	assert.match(loadedTodo, RE_TODO_FOCUS_VISIBLE_INK_MUTED);

	const lazyTodo = (
		await mountElement(
			t,
			h(TodoProgress, {
				view: {
					live: false,
					open: false,
					load: "idle",
					toggle: () => {},
				},
			}),
		)
	).innerHTML;
	assert.match(lazyTodo, RE_TEXT_META);
	assert.match(lazyTodo, RE_ACTIVITY_INK_CLASS);
	assert.match(lazyTodo, RE_TODO_HOVER_INK_MUTED);
	assert.match(lazyTodo, RE_TODO_FOCUS_VISIBLE_INK_MUTED);

	const fileToolRow = (
		await mountElement(
			t,
			h(ToolRow, {
				toolName: "read",
				filePath: "src/index.ts",
				outcome: "success",
				onOpenFile: () => {},
				details: h("pre", null, "body"),
			}),
		)
	).innerHTML;
	assert.match(fileToolRow, RE_TEXT_META);
	assert.match(fileToolRow, RE_ACTIVITY_INK_CLASS);
	assert.match(fileToolRow, RE_CHEVRON_DISABLED);
	assert.doesNotMatch(fileToolRow, RE_TEXT_BODY_SM);
});

test("--lo-activity-ink OKLab mix clears WCAG AA (>= 4.5:1) across all 59 palettes and all 5 contrast presets", () => {
	const indexCss = readFileSync("src/renderer/src/styles/index.css", "utf8");
	const mixMatch = RE_ACTIVITY_INK_MIX.exec(indexCss);
	assert.ok(
		mixMatch,
		"styles/index.css must declare --lo-activity-ink with light-dark(color-mix(in oklab, ...))",
	);
	assert.match(
		indexCss,
		RE_GLASS_ACTIVITY_INK,
		"Window Glass canvas must restore full --lo-ink-dim for --lo-activity-ink",
	);

	const lightWeight = Number(mixMatch[1]) / 100;
	const darkWeight = Number(mixMatch[2]) / 100;
	assert.equal(lightWeight, 0.95);
	assert.equal(darkWeight, 0.85);

	const palettes = loadPalettes();
	assert.equal(palettes.length, 59, "expected all 59 shipped palettes");

	const presets = Object.entries(CONTRAST_PRESETS).sort(
		([, a], [, b]) => a - b,
	);
	assert.equal(
		presets.length,
		5,
		"expected all 5 contrast presets (-100..+100)",
	);

	const failures = [];
	for (const [presetName, contrastValue] of presets) {
		// Standard/Strong/High (0, +50, +100) clear WCAG AA on canvas, surface, and sunken;
		// Soft/Gentle (-100, -50) clear WCAG AA on canvas and sunken (interactive surface rows
		// lift to text-ink-muted on hover/focus-visible).
		const grounds =
			contrastValue >= 0
				? ["canvas", "surface", "sunken"]
				: ["canvas", "sunken"];
		for (const { id, palette } of palettes) {
			const effective =
				contrastValue === 0
					? palette
					: applyContrast(palette, contrastValue, { id }).palette;
			const weight = effective.mode === "light" ? lightWeight : darkWeight;
			const activityInk = mixOklab(effective.inkDim, effective.canvas, weight);
			for (const ground of grounds) {
				const cr = ratio(activityInk, effective[ground]);
				if (cr < 4.5) {
					failures.push(
						`${presetName}(${contrastValue}) ${id} (${effective.mode}) on ${ground}: ${cr.toFixed(2)}:1 (${activityInk} on ${effective[ground]})`,
					);
				}
			}
		}
	}
	assert.deepEqual(
		failures,
		[],
		`--lo-activity-ink must clear WCAG AA (4.5:1) across all 59 palettes and preset grounds; failures:\n${failures.join("\n")}`,
	);
});
