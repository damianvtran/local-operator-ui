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
 * REGRESSION SUITE: TRANSCRIPT LEADING, LATEST-PROSE CONTRAST, SMOOTH DIMMING
 * TRANSITIONS & QUIET ACTIVITY BARS.
 *
 * Covers the behavioral, transition, and contrast contracts for:
 * 1. `AssistantRow` prominence and superseded-commentary muting:
 *    - Streaming rows withhold `data-assistant-kind`, carry `data-lo-assistant-prose=""`
 *      from mount, and stay full `text-ink` with smooth `--duration-slow` (240ms) /
 *      `--ease-out-quart` + `motion-reduce:transition-none` transitions.
 *    - Settled `callsTools: true` commentary stays prominent (`text-ink`, NO
 *      `data-lo-muted-commentary`) while it remains the turn's latest visible prose
 *      across following tool calls, empty tool-only assistant rows, whitespace-only
 *      streaming deltas, `collapsed_segment`, `TodoProgress`, or mid-turn steers.
 *    - Once newer visible agent prose arrives, the earlier commentary smoothly flips
 *      in place to `data-lo-muted-commentary="true"` + `text-ink-dim` on the exact
 *      same DOM node while keeping `1.6` prose leading.
 *    - Attention-bearing messages stay unmuted (`text-ink`, NO
 *      `data-lo-muted-commentary`) even when superseded by later prose in the same
 *      turn: Ask introducers (`tool:ask`, `ask_response`, `ask_timeout`, promoted
 *      `user(askReply)`), refusals, errors, aborted runs, flagged rows (`<FlagLine>`),
 *      interactive `inlineUi` widgets, truncated messages, non-tool handover
 *      responses, and the final prose of an interrupted/stopped turn.
 * 2. `projectTranscriptRows` streaming fast path yields to `buildRows` when a
 *    streaming tail transitions from whitespace-only to visible text, then
 *    preserves O(1) reuse once visible text exists.
 * 3. `styles/index.css` pre-registers `[data-lo-assistant-prose] .lo-markdown`
 *    color transitions, dims `[data-lo-muted-commentary]:not([data-lo-refused])`
 *    directly to `var(--lo-ink-dim)` (monotonic on `blockquote`/`del`), preserves
 *    link ink and pill hover lift, and disables transitions under
 *    `prefers-reduced-motion: reduce`.
 * 4. Quiet activity bars (`TurnSummary`, `IntentShimmer`, `CalmReceiptDisclosure`,
 *    `TodoProgress`, `ToolRow` inline file button) match message size (`text-body-sm`,
 *    14px) with `--lo-activity-ink` resting text, `text-ink-disabled` chevron lifting
 *    to `text-ink-dim` on hover/focus, hover/focus `text-ink-muted` parity, and
 *    preserved `min-h-8` (32px) hit area.
 * 5. `--lo-activity-ink` OKLab mix parsed directly from `src/renderer/src/styles/index.css`
 *    clears WCAG AA (>= 4.5:1) across all 59 palettes and all 5 contrast presets,
 *    and resets to full `var(--lo-ink-dim)` under `html[data-glass~="canvas"]`.
 */

const RE_ACTIVITY_INK_MIX =
	/--lo-activity-ink:\s*light-dark\(\s*color-mix\(in oklab,\s*var\(--lo-ink-dim\)\s*([\d.]+)%,\s*var\(--lo-canvas\)\),\s*color-mix\(in oklab,\s*var\(--lo-ink-dim\)\s*([\d.]+)%,\s*var\(--lo-canvas\)\)\s*\);/;
const RE_GLASS_ACTIVITY_INK =
	/html\[data-glass~="canvas"\]\s*\{\s*--lo-activity-ink:\s*var\(--lo-ink-dim\);\s*\}/;
const RE_ASSISTANT_PROSE_TRANSITION =
	/\[data-lo-assistant-prose\]\s+\.lo-markdown,\s*\[data-lo-assistant-prose\]\s+\.lo-markdown\s+:is\([\s\S]*?strong,[\s\S]*?blockquote,\s*del,[\s\S]*?h6,\s*a\.lo-code-request-pill,\s*a\.lo-session-pill[\s\S]*?\)\s*\{\s*transition:\s*color var\(--duration-slow\) var\(--ease-out-quart\);\s*\}/;
const RE_ASSISTANT_PROSE_PILL_TRANSITION =
	/\[data-lo-assistant-prose\]\s+\.lo-markdown\s+:is\(a\.lo-code-request-pill,\s*a\.lo-session-pill\)\s*\{\s*transition:\s*background-color var\(--duration-fast\) var\(--ease-out-quart\),\s*border-color var\(--duration-fast\) var\(--ease-out-quart\),\s*color\s+var\(--duration-slow\) var\(--ease-out-quart\);\s*\}/;
const RE_MUTED_COMMENTARY_DIM_COLOR =
	/\[data-lo-muted-commentary\]:not\(\[data-lo-refused\]\)\s+\.lo-markdown,\s*\[data-lo-muted-commentary\]:not\(\[data-lo-refused\]\)\s+\.lo-markdown\s+:is\([\s\S]*?strong,[\s\S]*?blockquote,\s*del,[\s\S]*?h6,\s*a\.lo-code-request-pill,\s*a\.lo-session-pill[\s\S]*?\)\s*\{\s*color:\s*var\(--lo-ink-dim\);\s*\}/;
const RE_MUTED_COMMENTARY_LINK_PRESERVE =
	/\[data-lo-muted-commentary\]:not\(\[data-lo-refused\]\)\s+\.lo-markdown\s+a:not\(\.lo-code-request-pill,\s*\.lo-session-pill\)\s+:is\(strong,\s*b,\s*em,\s*code,\s*del\)\s*\{\s*color:\s*inherit;\s*\}/;
const RE_MUTED_COMMENTARY_PILL_HOVER =
	/\[data-lo-muted-commentary\]:not\(\[data-lo-refused\]\)\s+\.lo-markdown\s+:is\(a\.lo-code-request-pill,\s*a\.lo-session-pill\):hover\s*\{\s*color:\s*var\(--lo-ink\);\s*\}/;
const RE_ASSISTANT_PROSE_REDUCED_MOTION =
	/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\[data-lo-assistant-prose\]\s+\.lo-markdown,\s*\[data-lo-assistant-prose\]\s+\.lo-markdown\s+:is\([\s\S]*?strong,[\s\S]*?blockquote,\s*del,[\s\S]*?h6,\s*a\.lo-code-request-pill,\s*a\.lo-session-pill[\s\S]*?\)\s*\{\s*transition:\s*none;\s*\}\s*\}/;
const RE_LEGACY_COMMENTARY_INHERIT =
	/\[data-assistant-kind="commentary"\]:not\(\[data-lo-refused\]\)/;
const RE_MD_LINE_HEIGHT_16 = /--md-line-height:\s*1\.6/;
const RE_MIN_H_8 = /\bmin-h-8\b/;
const RE_TEXT_BODY_ONLY = /\btext-body\b(?!-sm)/;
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
const RE_LEADING_16 = /\bleading-\[1\.6\]/;
const RE_TB_BODY_LINE_HEIGHT_16 =
	/\.lo-markdown\.team-bridge-message-body\s*\{\s*--md-line-height:\s*1\.6;\s*\}/;
const RE_TB_COMPOSER_LINE_HEIGHT_16 =
	/className="[^"]*\btext-body-sm\b[^"]*\bleading-\[1\.6\]/;
const RE_TB_COMPOSER_NO_LEADING_NORMAL = /\bleading-normal\b/;
const RE_TB_EDITOR_TEXTAREA_16 =
	/className="min-h-16 resize-none text-body-sm leading-\[1\.6\]"/;
const RE_TB_EDITOR_CONFLICT_16 =
	/<blockquote className="m-0 whitespace-pre-wrap break-words text-body-sm leading-\[1\.6\] text-ink-muted">/;
const RE_ASK_ANSWER_TEXTAREA_16 = /text-body-sm leading-\[1\.6\]/;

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
	// JSDOM lacks CSS.escape; checkpoint ids here are selector-safe.
	CSS: window.CSS ?? { escape: String },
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
			export { MemoryRouter } from "react-router-dom";
			export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";
			export { applyEvent, applyHistoryPage, appendPendingUser, EMPTY_TRANSCRIPT, removeLocalRecord } from "./src/renderer/src/features/chat/canonical/transcript-reducer";
			export {
				buildRows,
				hasVisibleProse,
				prominentProseIds,
			} from "./src/renderer/src/features/chat/canonical/transcript-rows";
			export { projectTranscriptRows } from "./src/renderer/src/features/chat/canonical/transcript-row-projection";
			export {
				InlineTodoList,
				TodoProgress,
			} from "./src/renderer/src/features/chat/canonical/inline-todos";
			export { CalmReceiptDisclosure } from "./src/renderer/src/features/chat/components/trace/calm-receipt-disclosure";
			export { IntentShimmer } from "./src/renderer/src/features/chat/components/trace/intent-shimmer";
			export { TurnSummary } from "./src/renderer/src/features/chat/components/trace/turn-summary";
			export { ToolRow } from "./src/renderer/src/features/chat/components/trace/tool-row";
			export { composerTextBox } from "./src/renderer/src/features/chat/components/credential-overlay";
			export { notificationKeys } from "./src/renderer/src/features/notifications/notifications-api";
			export { desktopKeys } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";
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
const {
	MemoryRouter,
	CanonicalTranscript,
	applyEvent,
	applyHistoryPage,
	appendPendingUser,
	EMPTY_TRANSCRIPT,
	removeLocalRecord,
	buildRows,
	hasVisibleProse,
	prominentProseIds,
	projectTranscriptRows,
	InlineTodoList,
	TodoProgress,
	CalmReceiptDisclosure,
	IntentShimmer,
	TurnSummary,
	ToolRow,
	composerTextBox,
	notificationKeys,
	desktopKeys,
} = await import(bundlePath.href);
await unlink(bundlePath);

const transcriptOf = (records) => ({
	records,
	index: new Map(records.map((record, position) => [record.id, position])),
	generation: 1,
	oldestId: null,
	hasMore: false,
	argsByCall: new Map(),
});

const mountTranscript = async (t, records, options = {}) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
		},
	});
	if (options.flaggedAnchors?.length) {
		const sessionId = options.sessionId ?? "session-flag-test";
		const listPage = {
			items: options.flaggedAnchors.map((anchorId, idx) => ({
				id: `n_flag_${idx}`,
				source: "notify",
				priority: "normal",
				title: "Important follow-up",
				excerpt: "Review this flagged step.",
				created_at: 1_760_000_000_000,
				updated_at: 1_760_000_000_000,
				seq: idx + 1,
				revision: 1,
				read: false,
				read_via: null,
				dismissed: false,
				repeat_count: 1,
				anchor_id: anchorId,
				session: { id: sessionId, title: "Test session" },
			})),
			next_cursor: null,
			high_water_seq: options.flaggedAnchors.length,
			waiting_count: 0,
			unread_count: options.flaggedAnchors.length,
		};
		client.setQueryData(desktopKeys.capabilities, {
			desktop_available: true,
			features: { notifications: 1 },
		});
		client.setQueryData(notificationKeys.sessionFacts(sessionId), listPage);
		client.setQueryData(notificationKeys.session(sessionId), {
			pages: [listPage],
			pageParams: [undefined],
		});
	}
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	});
	const sessionId = options.flaggedAnchors?.length
		? (options.sessionId ?? "session-flag-test")
		: null;
	const render = async (nextRecords) => {
		const transcriptNode = h(CanonicalTranscript, {
			frontend: sessionId ? { session_id: sessionId, streaming: false } : null,
			remote: Boolean(sessionId),
			transcript: Array.isArray(nextRecords)
				? transcriptOf(nextRecords)
				: nextRecords,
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
		});
		const tree = sessionId
			? h(
					MemoryRouter,
					{
						future: {
							v7_startTransition: true,
							v7_relativeSplatPath: true,
						},
					},
					transcriptNode,
				)
			: transcriptNode;
		await act(async () => {
			root.render(h(QueryClientProvider, { client }, tree));
		});
	};
	await render(records);
	const turnWrapper = (id) => {
		const row = container.querySelector(`[data-record-id="${id}"]`);
		assert.ok(row, `expected rendered row for ${id}`);
		const wrapper = row.querySelector("[data-lo-assistant-prose]");
		assert.ok(wrapper, `expected assistant prose wrapper inside ${id}`);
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

const userRow = (id, ts, text, overrides = {}) => ({
	kind: "user",
	id,
	ts,
	text,
	images: [],
	...overrides,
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

const toolRow = (id, ts, toolCallId, overrides = {}) => ({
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
	...overrides,
});

const collapsedSegmentRow = (id, ts) => ({
	kind: "collapsed_segment",
	id,
	ts,
	segmentKey: `seg:${id}`,
	firstId: `${id}:first`,
	spanStartId: `${id}:first`,
	spanEndId: `${id}:end`,
	rowCount: 2,
	paintableCount: 2,
	sawWork: true,
	isStep: false,
	closesQuietly: false,
	quietCloseId: null,
	afterAnswer: false,
	completed: true,
	hasNarrationRows: false,
	allCrossSession: false,
	labelKind: null,
	actionCount: 2,
	failedCount: 0,
	workedSeconds: 1.2,
	partial: false,
	complete: true,
	crossSessionActionCount: 0,
	crossSessionWorkedSeconds: null,
	actionBuckets: [{ name: "read", count: 2 }],
	intents: ["Reading files"],
	receiptSender: null,
	group: null,
	internal: null,
	media: [],
	mediaCount: 0,
	stampTs: null,
	carriesTurnHead: false,
});

const terminalNoticeRow = (id, ts, text = "Stopped") => ({
	kind: "notice",
	id,
	ts,
	text,
	level: "info",
	complete: true,
});

const assertProminent = (el, label) => {
	assert.equal(
		el.hasAttribute("data-lo-assistant-prose"),
		true,
		`${label} always carries data-lo-assistant-prose`,
	);
	assert.equal(
		el.getAttribute("data-lo-muted-commentary"),
		null,
		`${label} must NOT carry data-lo-muted-commentary`,
	);
	assert.equal(
		el.classList.contains("text-ink"),
		true,
		`${label} stays at full text-ink`,
	);
	assert.equal(
		el.classList.contains("text-ink-dim"),
		false,
		`${label} is never muted to text-ink-dim`,
	);
};

const assertMutedCommentary = (el, label) => {
	assert.equal(
		el.hasAttribute("data-lo-assistant-prose"),
		true,
		`${label} carries data-lo-assistant-prose`,
	);
	assert.equal(
		el.getAttribute("data-lo-muted-commentary"),
		"true",
		`${label} carries data-lo-muted-commentary="true"`,
	);
	assert.equal(
		el.getAttribute("data-assistant-kind"),
		"commentary",
		`${label} carries data-assistant-kind="commentary"`,
	);
	assert.equal(
		el.classList.contains("text-ink-dim"),
		true,
		`${label} uses text-ink-dim`,
	);
	assert.equal(
		el.classList.contains("text-ink"),
		false,
		`${label} drops text-ink once muted`,
	);
};

const forkEntry = (id, ts) => ({
	id,
	ts,
	type: "message",
	payload: {
		kind: "message",
		role: "user",
		content: [{ type: "text", text: id }],
	},
});
const forkPage = (entries, overrides = {}) => ({
	entries,
	forked_at: 100.0002,
	cursor_missing: false,
	has_more: false,
	...overrides,
});

test("fork point belongs to the same user row through echo, delivery and replay", async (t) => {
	// Parent and child both display at 100000ms. Only the raw journal knows which side.
	const inherited = forkEntry("parent", 100.0001);
	const first = forkEntry("child", 100.0003);
	const later = forkEntry("later", 101);
	const before = applyHistoryPage(EMPTY_TRANSCRIPT, forkPage([inherited]));
	const { container, render } = await mountTranscript(t, before);
	const markers = () => [...container.querySelectorAll("[data-lo-fork-point]")];
	assert.equal(markers().length, 0);
	const echo = appendPendingUser(before, first.id, first.id, [], 100000);
	await render(echo);
	const [mark] = markers();
	assert.ok(mark);
	assert.equal(mark.parentElement.dataset.recordId, first.id);
	assert.equal(mark.querySelector("svg").getAttribute("aria-hidden"), "true");
	assert.ok(
		mark.nextElementSibling.querySelector("[data-user-bubble]") ||
			mark.nextElementSibling.matches("[data-user-bubble]"),
	);
	const live = applyEvent(
		echo,
		{ type: "message_start", message: { id: first.id, ...first.payload } },
		100001,
	);
	await render(live);
	assert.equal(markers()[0], mark);
	const page = forkPage([inherited, first, later]);
	for (const initial of [live, EMPTY_TRANSCRIPT]) {
		const state = applyHistoryPage(initial, page);
		await render(state);
		assert.deepEqual(
			markers().map((m) => m.parentElement.dataset.recordId),
			[first.id],
		);
		assert.deepEqual(
			state.records.map((r) => r.id),
			[inherited.id, first.id, later.id],
		);
	}
	await render(removeLocalRecord(echo, first.id));
	assert.equal(markers().length, 0);
});

test("fork point waits for page coverage, skips hidden metadata and uses only this fork", () => {
	const targets = (s) =>
		projectTranscriptRows(
			s.records,
			null,
			undefined,
			s.fork?.reached ? s.fork.at : undefined,
		)
			.rows.filter((row) => row.forkPoint)
			.map((row) => row.record.id);
	const first = forkEntry("child", 101);
	const later = forkEntry("later", 103);
	const entries = [first, later];
	for (const forked_at of [
		undefined,
		null,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		-1,
		0,
		"100",
	]) {
		assert.deepEqual(
			targets(
				applyHistoryPage(EMPTY_TRANSCRIPT, forkPage(entries, { forked_at })),
			),
			[],
		);
	}
	const tail = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		forkPage([later], { has_more: true }),
	);
	assert.deepEqual(targets(tail), []);
	const childOnly = applyHistoryPage(
		tail,
		forkPage([first], { has_more: true }),
		{ pagedBefore: later.id },
	);
	assert.deepEqual(targets(childOnly), []);
	const silent = {
		id: "silent",
		type: "custom",
		ts: 99,
		payload: { custom_type: "session_spend.v1" },
	};
	const older = applyHistoryPage(
		childOnly,
		forkPage([silent], { has_more: true }),
		{ pagedBefore: first.id },
	);
	assert.deepEqual(targets(older), [first.id]);
	assert.deepEqual(
		targets(applyHistoryPage(EMPTY_TRANSCRIPT, forkPage(entries))),
		[first.id],
	);
	const served = { ...forkEntry("parent", 102), ts_source: "served" };
	assert.deepEqual(
		targets(applyHistoryPage(EMPTY_TRANSCRIPT, forkPage([served]))),
		[],
	);
	assert.deepEqual(
		targets(
			applyHistoryPage(older, forkPage(entries, { forked_at: undefined }), {
				replace: true,
			}),
		),
		[],
	);
	const nested = forkPage(
		entries.map((entry, journal_seq) => ({ ...entry, journal_seq })),
		{
			forked_at: 102,
			condensed: true,
			journal_generation: "generation",
			journal_order_state: "ready",
		},
	);
	assert.deepEqual(
		targets(
			applyHistoryPage(EMPTY_TRANSCRIPT, nested, { authoritative: true }),
		),
		[later.id],
	);
});

test("latest agent prose stays full contrast across trailing tools, empty/whitespace deltas, and collapsed segments, then smoothly dims once newer visible prose arrives", async (t) => {
	const u1 = userRow("u-1", 1000, "Inspect the layout");
	const a1Streaming = assistantRow(
		"a-1",
		1001,
		"Let me check the layout first.",
		{
			streaming: true,
			callsTools: true,
			stopReason: null,
			complete: false,
		},
	);
	const mounted = await mountTranscript(t, [u1, a1Streaming]);

	// 1. A1 streams: full text-ink, data-lo-assistant-prose pre-registered, smooth 240ms transition.
	const streamingEl = mounted.turnWrapper("a-1");
	assert.equal(
		streamingEl.getAttribute("data-assistant-kind"),
		null,
		"streaming row withholds data-assistant-kind so live prose never flashes muted",
	);
	assert.equal(streamingEl.getAttribute("data-lo-streaming"), "true");
	assertProminent(streamingEl, "streaming A1");
	assert.equal(streamingEl.classList.contains("transition-colors"), true);
	assert.equal(streamingEl.classList.contains("duration-slow"), true);
	assert.equal(streamingEl.classList.contains("ease-out-quart"), true);
	assert.equal(
		streamingEl.classList.contains("motion-reduce:transition-none"),
		true,
	);

	// 2. A1 settles with callsTools: true before T1 lands -> STILL prominent (text-ink, NO data-lo-muted-commentary).
	const a1Settled = assistantRow(
		"a-1",
		1001,
		"Let me check the layout first.",
		{
			streaming: false,
			callsTools: true,
			stopReason: "tool_calls",
		},
	);
	const settledRecords = [u1, a1Settled];
	await mounted.render(settledRecords);
	const settledEl = mounted.turnWrapper("a-1");
	assert.equal(
		settledEl,
		streamingEl,
		"settling preserves the exact turn wrapper DOM node",
	);
	assert.equal(settledEl.getAttribute("data-assistant-kind"), "commentary");
	assertProminent(settledEl, "settled latest A1 before tools");

	// 3. Tools T1 & T2, empty tool-only assistant row, whitespace-only streaming delta,
	//    and collapsed_segment arrive after A1 -> A1 STILL stays full text-ink!
	const t1 = toolRow("t-1", 1002, "call-1");
	const aEmpty = assistantRow("a-empty", 1003, "", {
		streaming: false,
		callsTools: true,
		stopReason: "tool_calls",
	});
	const t2 = toolRow("t-2", 1004, "call-2");
	const seg = collapsedSegmentRow("seg-1", 1005);
	const aWs = assistantRow("a-ws", 1006, "   \n", {
		streaming: true,
		callsTools: false,
		stopReason: null,
		complete: false,
	});
	const trailingRecords = [u1, a1Settled, t1, aEmpty, t2, seg, aWs];
	await mounted.render(trailingRecords);
	const afterToolsEl = mounted.turnWrapper("a-1");
	assert.equal(afterToolsEl, streamingEl);
	assertProminent(
		afterToolsEl,
		"A1 followed by tools, empty assistant, whitespace delta, and collapsed segment",
	);

	// Verify buildRows preserves prominentProse === true across T1 and reuses A1's
	// exact Row wrapper reference across subsequent tools, empty/whitespace
	// assistant records, and collapsed segments.
	const rowsAfterSettle = buildRows(settledRecords, []);
	assert.equal(rowsAfterSettle[1].prominentProse, true);
	const rowsWithT1 = buildRows([u1, a1Settled, t1], rowsAfterSettle);
	assert.equal(rowsWithT1[1].prominentProse, true);
	const rowsWithT2 = buildRows([u1, a1Settled, t1, t2], rowsWithT1);
	assert.equal(
		rowsWithT2[1],
		rowsWithT1[1],
		"buildRows reuses A1 Row wrapper across subsequent tool arrivals so React memo avoids extra render",
	);
	const rowsWithNoise = buildRows(trailingRecords, rowsWithT2);
	assert.equal(
		rowsWithNoise[1],
		rowsWithT1[1],
		"buildRows continues reusing A1 Row wrapper across empty/whitespace assistant records and collapsed segments",
	);

	// 4. A2 arrives with visible prose -> A1 smoothly dims in place; A2 stays full text-ink
	//    both while streaming and after settling with callsTools: true + T3.
	const a2Streaming = assistantRow("a-2", 1007, "Next step: checking tests.", {
		streaming: true,
		callsTools: true,
		stopReason: null,
		complete: false,
	});
	await mounted.render([u1, a1Settled, t1, t2, a2Streaming]);
	const a1SupersededEl = mounted.turnWrapper("a-1");
	assert.equal(
		a1SupersededEl,
		streamingEl,
		"superseding preserves A1 exact DOM node so CSS color transition runs cleanly",
	);
	assertMutedCommentary(a1SupersededEl, "superseded A1");
	assert.match(
		a1SupersededEl.querySelector(".lo-markdown")?.getAttribute("style") ?? "",
		RE_MD_LINE_HEIGHT_16,
		"superseded commentary keeps 1.6 prose leading with zero layout shift",
	);
	const a2StreamingEl = mounted.turnWrapper("a-2");
	assertProminent(a2StreamingEl, "streaming A2");

	const a2Settled = assistantRow("a-2", 1007, "Next step: checking tests.", {
		streaming: false,
		callsTools: true,
		stopReason: "tool_calls",
	});
	const t3 = toolRow("t-3", 1008, "call-3");
	await mounted.render([u1, a1Settled, t1, t2, a2Settled, t3]);
	assertMutedCommentary(mounted.turnWrapper("a-1"), "superseded A1 after T3");
	const a2WithToolEl = mounted.turnWrapper("a-2");
	assert.equal(a2WithToolEl, a2StreamingEl);
	assert.equal(a2WithToolEl.getAttribute("data-assistant-kind"), "commentary");
	assertProminent(a2WithToolEl, "latest settled A2 with trailing T3");

	// 5. Final closing answer A3 arrives -> A2 smoothly dims in place; A3 stays full text-ink.
	const a3Answer = assistantRow("a-3", 1009, "Everything is aligned cleanly.", {
		streaming: false,
		callsTools: false,
		stopReason: "stop",
	});
	await mounted.render([u1, a1Settled, t1, t2, a2Settled, t3, a3Answer]);
	assertMutedCommentary(mounted.turnWrapper("a-1"), "A1 at turn close");
	const a2FinalEl = mounted.turnWrapper("a-2");
	assert.equal(
		a2FinalEl,
		a2StreamingEl,
		"superseding preserves A2 exact DOM node so CSS color transition runs cleanly",
	);
	assertMutedCommentary(a2FinalEl, "superseded A2 at turn close");
	const a3El = mounted.turnWrapper("a-3");
	assert.equal(a3El.getAttribute("data-assistant-kind"), "answer");
	assert.equal(a3El.getAttribute("data-turn-answer"), "true");
	assertProminent(a3El, "final closing answer A3");
});

test("attention-bearing prose stays full contrast even when superseded by later prose in the same turn", async (t) => {
	const inlineUiText = "Review the metrics table before continuing.";
	const records = [
		userRow("u-1", 1000, "Walk through the checks"),
		// Ordinary earlier commentary before Ask -> SHOULD mute once superseded.
		assistantRow("a-pre-ask", 1001, "Scanning workspace first.", {
			callsTools: true,
			stopReason: "tool_calls",
		}),
		toolRow("t-scan", 1002, "call-scan"),
		// Ask introducers across all four marker shapes -> ALL stay prominent!
		assistantRow("a-ask-tool", 1003, "Which target should I deploy to?", {
			callsTools: true,
			stopReason: "tool_calls",
		}),
		toolRow("t-ask", 1004, "call-ask", {
			toolName: "ask",
			args: { questions: [{ question: "Target?" }] },
		}),
		assistantRow("a-ask-resp", 1005, "Confirming staging region?", {
			callsTools: true,
			stopReason: "tool_calls",
		}),
		{
			kind: "ask_response",
			id: "ask-resp-1",
			ts: 1006,
			askId: "ask-1",
			questions: [{ id: "q1", question: "Region?" }],
			answers: { q1: "ca-central-1" },
		},
		assistantRow("a-ask-timeout", 1007, "Waiting for approval window.", {
			callsTools: true,
			stopReason: "tool_calls",
		}),
		{
			kind: "ask_timeout",
			id: "ask-to-1",
			ts: 1008,
			askId: "ask-2",
			questions: [{ id: "q2", question: "Approve?" }],
		},
		assistantRow("a-ask-reply", 1009, "Should I run the full migration?", {
			callsTools: true,
			stopReason: "tool_calls",
		}),
		userRow("u-ask-reply", 1010, "Yes, run it.", {
			askReply: { askId: "ask-3", question: "Run migration?" },
		}),
		// Non-closing settled handover response (callsTools: false).
		assistantRow("a-response", 1011, "Initial status without tool calls.", {
			callsTools: false,
			stopReason: "stop",
		}),
		// Refusal & error (even when callsTools: true).
		assistantRow("a-refused", 1012, "I cannot perform that request.", {
			callsTools: true,
			stopReason: "refusal",
		}),
		assistantRow("a-error", 1013, "Provider returned an error.", {
			callsTools: true,
			error: true,
			stopReason: "error",
		}),
		// Aborted run (even when callsTools: true).
		assistantRow("a-aborted", 1014, "Stopped midway through analysis.", {
			callsTools: true,
			stopReason: "aborted",
		}),
		// Truncated notices ("interrupted" and "prefix", even when callsTools: true).
		assistantRow("a-truncated-gap", 1015, "Partial output after receipt gap.", {
			callsTools: true,
			stopReason: "tool_calls",
			truncated: "interrupted",
		}),
		assistantRow("a-truncated-prefix", 1016, "Joined mid-stream chunk.", {
			callsTools: true,
			stopReason: "tool_calls",
			truncated: "prefix",
		}),
		// Interactive inlineUi widget (even when callsTools: true).
		assistantRow("a-inline-ui", 1017, inlineUiText, {
			callsTools: true,
			stopReason: "tool_calls",
			inlineUi: {
				text: inlineUiText,
				widgets: [
					{
						offset: inlineUiText.length,
						value: {
							type: "table",
							title: "Metrics",
							columns: ["Metric", "Value"],
							rows: [["Latency", 12]],
						},
					},
				],
			},
		}),
		// Flagged row carrying `<FlagLine>` (even when callsTools: true).
		assistantRow("a-flagged", 1018, "Flagging a critical release note.", {
			callsTools: true,
			stopReason: "tool_calls",
		}),
		// Closing answer superseding every earlier row in this turn.
		assistantRow("a-closing", 1019, "Final answer for the turn.", {
			callsTools: false,
			stopReason: "stop",
		}),
	];

	const mounted = await mountTranscript(t, records, {
		flaggedAnchors: ["a-flagged"],
	});

	// Verify prominentProseIds directly for Ask introducers + turn tail.
	const prominent = prominentProseIds(records);
	assert.equal(prominent.has("a-pre-ask"), false);
	for (const id of [
		"a-ask-tool",
		"a-ask-resp",
		"a-ask-timeout",
		"a-ask-reply",
		"a-closing",
	]) {
		assert.equal(
			prominent.has(id),
			true,
			`prominentProseIds must include ${id}`,
		);
	}

	// Superseded ordinary commentary before Ask is muted.
	assertMutedCommentary(mounted.turnWrapper("a-pre-ask"), "a-pre-ask");

	// All attention-bearing rows stay full text-ink and unmuted!
	for (const id of [
		"a-ask-tool",
		"a-ask-resp",
		"a-ask-timeout",
		"a-ask-reply",
		"a-response",
		"a-refused",
		"a-error",
		"a-aborted",
		"a-truncated-gap",
		"a-truncated-prefix",
		"a-inline-ui",
		"a-flagged",
		"a-closing",
	]) {
		assertProminent(mounted.turnWrapper(id), id);
	}

	assert.equal(
		mounted.turnWrapper("a-response").getAttribute("data-assistant-kind"),
		"response",
	);
	assert.equal(
		mounted.turnWrapper("a-refused").getAttribute("data-lo-refused"),
		"true",
	);
	assert.equal(
		mounted.turnWrapper("a-error").getAttribute("data-lo-refused"),
		"true",
	);
	assert.equal(
		mounted.turnWrapper("a-closing").getAttribute("data-assistant-kind"),
		"answer",
	);
	// Confirm `<FlagLine>` actually mounted inside the flagged assistant row.
	const flaggedRow = mounted.container.querySelector(
		'[data-record-id="a-flagged"]',
	);
	assert.ok(
		flaggedRow?.textContent?.includes("Important follow-up"),
		"flagged row mounts FlagLine from FlagLinesProvider",
	);
});

test("interrupted/stopped turn keeps its last prose bright across a new turn, and steered turn holds prior prose bright until newer prose paints", async (t) => {
	// 1. Interrupted/stopped turn ending on A2(callsTools: true) + T2 + terminal notice,
	//    followed by a new user turn U2 + A3.
	const stoppedRecords = [
		userRow("u-1", 1000, "First task"),
		assistantRow("a-1", 1001, "Step one before tool.", {
			callsTools: true,
			stopReason: "tool_calls",
		}),
		toolRow("t-1", 1002, "call-1"),
		assistantRow("a-2", 1003, "Step two right before stop.", {
			callsTools: true,
			stopReason: "tool_calls",
		}),
		toolRow("t-2", 1004, "call-2"),
		terminalNoticeRow("n-stop", 1005, "Turn stopped"),
		userRow("u-2", 1006, "Start something else"),
		assistantRow("a-3", 1007, "Sure, here is the new answer.", {
			callsTools: false,
			stopReason: "stop",
		}),
	];
	const stoppedMounted = await mountTranscript(t, stoppedRecords);
	assertMutedCommentary(stoppedMounted.turnWrapper("a-1"), "Turn 1 earlier A1");
	assertProminent(
		stoppedMounted.turnWrapper("a-2"),
		"Turn 1 last prose A2 before stop",
	);
	assertProminent(stoppedMounted.turnWrapper("a-3"), "Turn 2 answer A3");

	// 2. Steered turn: [U1, A1(tools), T1, U_steer, T2] keeps A1 bright until A2 paints.
	const u1 = userRow("u-s1", 2000, "Check the build");
	const a1 = assistantRow("a-s1", 2001, "Running the build now.", {
		callsTools: true,
		stopReason: "tool_calls",
	});
	const t1 = toolRow("t-s1", 2002, "call-s1");
	const uSteer = userRow("u-steer", 2003, "Also check the linter");
	const t2 = toolRow("t-s2", 2004, "call-s2");
	const steeredMounted = await mountTranscript(t, [u1, a1, t1, uSteer, t2]);
	const steeredA1 = steeredMounted.turnWrapper("a-s1");
	assertProminent(steeredA1, "A1 across mid-turn steer and T2");

	const a2 = assistantRow("a-s2", 2005, "Both build and linter are green.", {
		callsTools: false,
		stopReason: "stop",
	});
	await steeredMounted.render([u1, a1, t1, uSteer, t2, a2]);
	assert.equal(steeredMounted.turnWrapper("a-s1"), steeredA1);
	assertMutedCommentary(
		steeredMounted.turnWrapper("a-s1"),
		"A1 once steered turn emits A2",
	);
	assertProminent(steeredMounted.turnWrapper("a-s2"), "steered turn answer A2");
});

test("hasVisibleProse and projectTranscriptRows streaming fast path transition prominentProse on whitespace-to-text and reuse O(1) thereafter", () => {
	const u1 = userRow("u-1", 1000, "Run checks");
	const a1 = assistantRow("a-1", 1001, "Inspecting files.", {
		callsTools: true,
		stopReason: "tool_calls",
	});
	const t1 = toolRow("t-1", 1002, "call-1");
	const aEmpty = assistantRow("a-empty", 1003, "", {
		streaming: true,
		callsTools: false,
	});
	const aWs = assistantRow("a-2", 1004, "\n", {
		streaming: true,
		callsTools: false,
	});

	assert.equal(hasVisibleProse(u1), false);
	assert.equal(hasVisibleProse(t1), false);
	assert.equal(hasVisibleProse(aEmpty), false);
	assert.equal(hasVisibleProse(aWs), false);
	assert.equal(hasVisibleProse(a1), true);
	assert.equal(
		hasVisibleProse(
			assistantRow("a-widget", 1005, "  ", {
				inlineUi: { text: "  ", widgets: [] },
			}),
		),
		true,
	);

	// Tick 1: streaming tail A2 carries only "\n" -> A1 stays prominent, A2 is not prominent.
	const proj1 = projectTranscriptRows([u1, a1, t1, aWs], null);
	assert.equal(proj1.rows[1].record.id, "a-1");
	assert.equal(proj1.rows[1].prominentProse, true);
	assert.equal(proj1.rows[3].record.id, "a-2");
	assert.equal(proj1.rows[3].prominentProse, false);

	// Tick 2: streaming tail A2 receives first visible text "\nHello" -> fast path yields
	// to buildRows so A1 drops prominentProse and A2 gains prominentProse on the exact frame.
	const a2First = assistantRow("a-2", 1004, "\nHello", {
		streaming: true,
		callsTools: false,
	});
	const proj2 = projectTranscriptRows([u1, a1, t1, a2First], proj1);
	assert.notEqual(
		proj2.turnPartition,
		proj1.turnPartition,
		"whitespace-to-visible transition must yield to buildRows rather than taking the O(1) fast path",
	);
	assert.equal(proj2.rows[1].prominentProse, false);
	assert.equal(proj2.rows[3].prominentProse, true);

	// Tick 3: subsequent streaming token "\nHello world" -> takes O(1) fast path,
	// preserving turnPartition identity, A1's Row reference, and A2's prominentProse.
	const a2Next = assistantRow("a-2", 1004, "\nHello world", {
		streaming: true,
		callsTools: false,
	});
	const proj3 = projectTranscriptRows([u1, a1, t1, a2Next], proj2);
	assert.equal(
		proj3.turnPartition,
		proj2.turnPartition,
		"subsequent streaming tokens after visible text reuse O(1) fast path",
	);
	assert.equal(proj3.rows[1], proj2.rows[1]);
	assert.equal(proj3.rows[1].prominentProse, false);
	assert.equal(proj3.rows[3].prominentProse, true);
	assert.equal(proj3.rows[3].record, a2Next);
});

test("styles/index.css pre-registers smooth 240ms assistant prose transitions, explicit --lo-ink-dim muting, link preservation, pill hover lift, and reduced-motion opt-out", () => {
	const indexCss = readFileSync("src/renderer/src/styles/index.css", "utf8");
	assert.match(
		indexCss,
		RE_ASSISTANT_PROSE_TRANSITION,
		"pre-registered smooth color transition must cover .lo-markdown, blockquote, del, headings, and inline pills",
	);
	assert.match(
		indexCss,
		RE_ASSISTANT_PROSE_PILL_TRANSITION,
		"inline pills must preserve fast background/border hover transitions alongside slow color dimming",
	);
	assert.match(
		indexCss,
		RE_MUTED_COMMENTARY_DIM_COLOR,
		"muted commentary must set explicit var(--lo-ink-dim) (never inherit) so blockquote and del dim monotonically",
	);
	assert.match(
		indexCss,
		RE_MUTED_COMMENTARY_LINK_PRESERVE,
		"linkified strong/b/em/code/del inside non-pill anchors must inherit link --lo-accent inside muted commentary",
	);
	assert.match(
		indexCss,
		RE_MUTED_COMMENTARY_PILL_HOVER,
		"inline pills inside muted commentary must lift back to var(--lo-ink) on hover",
	);
	assert.match(
		indexCss,
		RE_ASSISTANT_PROSE_REDUCED_MOTION,
		"prefers-reduced-motion: reduce must disable color transitions on assistant prose",
	);
	assert.doesNotMatch(
		indexCss,
		RE_LEGACY_COMMENTARY_INHERIT,
		"legacy data-assistant-kind='commentary' inherit block must be replaced by data-lo-muted-commentary",
	);
});

test("quiet activity bars match message size (text-body-sm, 14px) with --lo-activity-ink, text-ink-disabled chevron, hover/focus parity, and 32px hit area", async (t) => {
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
	assert.match(settledSummary, RE_TEXT_BODY_SM);
	assert.match(settledSummary, RE_ACTIVITY_INK_CLASS);
	assert.match(settledSummary, RE_CHEVRON_DISABLED);
	assert.match(settledSummary, RE_HOVER_INK_MUTED);
	assert.match(settledSummary, RE_FOCUS_VISIBLE_INK_MUTED);
	assert.doesNotMatch(settledSummary, RE_TEXT_META);
	assert.doesNotMatch(settledSummary, RE_TEXT_BODY_ONLY);

	// Both `<Dot />` and the trailing media clause carry text-body-sm + hover/focus lifts.
	const dotSpan = [...settledHost.querySelectorAll("span")].find(
		(el) => el.textContent === "·" && el.getAttribute("aria-hidden") === "true",
	);
	assert.ok(dotSpan, "expected media separator Dot span");
	assert.match(dotSpan.className, RE_TEXT_BODY_SM);
	assert.match(dotSpan.className, RE_ACTIVITY_INK_CLASS);
	assert.match(dotSpan.className, RE_HOVER_INK_MUTED);
	assert.match(dotSpan.className, RE_FOCUS_VISIBLE_INK_MUTED);
	const mediaSpan = dotSpan.nextElementSibling;
	assert.ok(mediaSpan, "expected trailing mediaClause span after Dot");
	assert.match(mediaSpan.className, RE_ACTIVITY_INK_CLASS);
	assert.match(mediaSpan.className, RE_HOVER_INK_MUTED);
	assert.match(mediaSpan.className, RE_FOCUS_VISIBLE_INK_MUTED);

	// Standalone IntentShimmer uses text-body-sm.
	const shimmerHtml = (
		await mountElement(t, h(IntentShimmer, { text: "Thinking", active: true }))
	).innerHTML;
	assert.match(shimmerHtml, RE_TEXT_BODY_SM);
	assert.doesNotMatch(shimmerHtml, RE_TEXT_META);
	assert.doesNotMatch(shimmerHtml, RE_TEXT_BODY_ONLY);

	// CalmReceiptDisclosure uses text-body-sm + --lo-activity-ink + chevron lift.
	const calmHtml = (
		await mountElement(
			t,
			h(
				CalmReceiptDisclosure,
				{ label: "Message from reviewer" },
				h("div", null, "payload"),
			),
		)
	).innerHTML;
	assert.match(calmHtml, RE_MIN_H_8);
	assert.match(calmHtml, RE_TEXT_BODY_SM);
	assert.match(calmHtml, RE_ACTIVITY_INK_CLASS);
	assert.match(calmHtml, RE_CHEVRON_DISABLED);
	assert.match(calmHtml, RE_HOVER_INK_MUTED);
	assert.match(calmHtml, RE_FOCUS_VISIBLE_INK_MUTED);
	assert.doesNotMatch(calmHtml, RE_TEXT_META);
	assert.doesNotMatch(calmHtml, RE_TEXT_BODY_ONLY);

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
	assert.match(activeSummary, RE_TEXT_BODY_SM);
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
	assert.match(loadedTodo, RE_TEXT_BODY_SM);
	assert.doesNotMatch(loadedTodo, RE_TEXT_META);
	assert.doesNotMatch(loadedTodo, RE_TEXT_BODY_ONLY);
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
	assert.match(lazyTodo, RE_TEXT_BODY_SM);
	assert.doesNotMatch(lazyTodo, RE_TEXT_META);
	assert.doesNotMatch(lazyTodo, RE_TEXT_BODY_ONLY);
	assert.match(lazyTodo, RE_ACTIVITY_INK_CLASS);
	assert.match(lazyTodo, RE_TODO_HOVER_INK_MUTED);
	assert.match(lazyTodo, RE_TODO_FOCUS_VISIBLE_INK_MUTED);

	const todoListHost = await mountElement(
		t,
		h(InlineTodoList, {
			view: {
				root: { current: null },
				id: "todos-expanded-1",
				owner: "u-1",
				expanded: new Set(),
				plan: {
					totalTodos: 2,
					todos: [
						{
							name: "",
							items: [
								{ text: "Verify contrast", status: "done" },
								{ text: "Check transition", status: "pending" },
							],
						},
					],
				},
				live: false,
				open: true,
				toggle: () => {},
			},
		}),
	);
	const todoRows = [...todoListHost.querySelectorAll("[data-todo-status]")];
	assert.equal(todoRows.length, 2);
	for (const row of todoRows) {
		assert.match(row.className, RE_TEXT_BODY_SM);
		assert.doesNotMatch(row.className, RE_TEXT_BODY_ONLY);
	}

	const loadingSpanHost = await mountElement(
		t,
		h(
			TurnSummary,
			{
				recordIds: ["t-load"],
				anchorRecordId: "t-load",
				durationS: 1.2,
				actionCount: 2,
				title: null,
				proseSummary: "Explored 2 files",
				active: false,
				open: true,
				onOpenChange: () => {},
				spanExpansion: {
					loading: true,
					error: false,
					onRetry: () => {},
				},
			},
			null,
		),
	);
	const loadingStatus = loadingSpanHost.querySelector(
		"[data-condensed-span-loading]",
	);
	assert.ok(loadingStatus, "expected expanded loading status row");
	assert.match(loadingStatus.className, RE_TEXT_BODY_SM);
	assert.doesNotMatch(loadingStatus.className, RE_TEXT_META);

	const errorSpanHost = await mountElement(
		t,
		h(
			TurnSummary,
			{
				recordIds: ["t-err"],
				anchorRecordId: "t-err",
				durationS: 1.2,
				actionCount: 2,
				title: null,
				proseSummary: "Explored 2 files",
				active: false,
				open: true,
				onOpenChange: () => {},
				spanExpansion: {
					loading: false,
					error: true,
					onRetry: () => {},
				},
			},
			null,
		),
	);
	const errorLabel = errorSpanHost.querySelector(
		"[data-condensed-span-error] > span",
	);
	assert.ok(errorLabel, "expected expanded error status span");
	assert.match(errorLabel.className, RE_TEXT_BODY_SM);
	assert.doesNotMatch(errorLabel.className, RE_TEXT_META);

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
	assert.match(fileToolRow, RE_TEXT_BODY_SM);
	assert.doesNotMatch(fileToolRow, RE_TEXT_META);
	assert.doesNotMatch(fileToolRow, RE_TEXT_BODY_ONLY);
	assert.match(fileToolRow, RE_ACTIVITY_INK_CLASS);
	assert.match(fileToolRow, RE_CHEVRON_DISABLED);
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

test("chat composer, Ask input, TeamBridge messages, and TeamBridge composers/editors unify on 1.6 leading", () => {
	// Runtime check through `cn` / `tailwind-merge` so neither `text-body-sm`
	// nor `leading-[1.6]` is stripped when shared by the textarea and mirrors.
	for (const isSmallView of [false, true]) {
		const boxClasses = composerTextBox(isSmallView);
		assert.match(
			boxClasses,
			RE_TEXT_BODY_SM,
			`composerTextBox(${isSmallView}) must keep text-body-sm`,
		);
		assert.match(
			boxClasses,
			RE_LEADING_16,
			`composerTextBox(${isSmallView}) must keep leading-[1.6]`,
		);
	}

	const indexCss = readFileSync("src/renderer/src/styles/index.css", "utf8");
	assert.match(
		indexCss,
		RE_TB_BODY_LINE_HEIGHT_16,
		"TeamBridge message body must set --md-line-height: 1.6 to match chat prose",
	);

	const askField = readFileSync(
		"src/renderer/src/features/chat/components/asks/ask-answer-field.tsx",
		"utf8",
	);
	assert.match(askField, RE_ASK_ANSWER_TEXTAREA_16);

	const tbComposer = readFileSync(
		"src/renderer/src/features/team-bridge/team-bridge-composer.tsx",
		"utf8",
	);
	assert.match(tbComposer, RE_TB_COMPOSER_LINE_HEIGHT_16);
	assert.doesNotMatch(
		tbComposer,
		RE_TB_COMPOSER_NO_LEADING_NORMAL,
		"TeamBridge composer must not revert to leading-normal",
	);

	const tbThread = readFileSync(
		"src/renderer/src/features/team-bridge/team-bridge-thread-pane.tsx",
		"utf8",
	);
	assert.match(tbThread, RE_TB_COMPOSER_LINE_HEIGHT_16);

	const tbEditor = readFileSync(
		"src/renderer/src/features/team-bridge/team-bridge-message-editor.tsx",
		"utf8",
	);
	assert.match(tbEditor, RE_TB_EDITOR_TEXTAREA_16);
	assert.match(tbEditor, RE_TB_EDITOR_CONFLICT_16);
});
