/**
 * Comprehensive regression suite for consolidated approval cards:
 * - Pure approval card model (`approval-card-model.ts`):
 *   - All gate kinds, `person_only`/`plain_text_detail` wire flags & legacy fallbacks.
 *   - `splitApprovalBridgeNotice` (new `bridge_notice` wire field + old-core latched proposal fallback).
 *   - `resolveApprovalIndex` queue cursor stability & clamping.
 *   - `approvalCardClaimsExternalKey` complete matrix (1/2, ArrowLeft/ArrowRight,
 *     empty vs non-empty composer, digit hold, aria-expanded, overlays/modals/menus,
 *     repeat rejection, modifiers, IME, multi-pane isolation).
 *   - `askBarClaimsExternalDigitKey` yielding to an expanded live blocking approval card.
 * - Queue & store plumbing:
 *   - `pendingApprovalGates` (`ask-queue.ts`) with `pending_gates[]`, truncation,
 *     and older-core `pending_gate` fallback.
 *   - `sanitizeCachedFrontend` (`paint-cache.ts`) and `extractSnapshotFrontendFast` (`desktop-notifier.ts`).
 * - Batch answering (`answerGateBatch` in `ask-answer.ts`):
 *   - FIFO snapshot, late-arrival exclusion, single-lock race protection,
 *     422 `still_pending` stop, 409 same-epoch skip vs moved-epoch stop, transport failure stop.
 * - DOM / React tests on shipped `<QuestionDock>`:
 *   - Direct `1`/`2` keypress from empty paired composer & card (no Enter required).
 *   - `← 1 / N →` paging by click & ArrowLeft/ArrowRight (including RTL).
 *   - `Approve all (N)` / `Deny all (N)` subtle borderless controls, progress, truncation, and partial refusal.
 *   - Borderless approval card styling (no `border-*`, no `shadow-overlay`).
 *   - Collapsed strip for 1 vs N, Minimize focus landing on Expand, Escape focusing composer.
 *   - Bridge-latched proposal card showing `Review changes` + `[data-lo-ask-bridge-notice]` + `Changes:`/`Origin:` + zero Auto escape.
 *   - Plain-text person-only gates (`credential delete`, `vault share`) without Markdown reinterpretation or Auto escape.
 */

import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body><div id='root'></div></body>", {
	url: "http://localhost/#/chat",
	pretendToBeVisual: true,
});
const { window } = dom;
const originals = new Map();
const NoopObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
const shims = {
	window,
	document: window.document,
	navigator: window.navigator,
	localStorage: window.localStorage,
	sessionStorage: window.sessionStorage,
	HTMLElement: window.HTMLElement,
	HTMLInputElement: window.HTMLInputElement,
	HTMLTextAreaElement: window.HTMLTextAreaElement,
	HTMLButtonElement: window.HTMLButtonElement,
	HTMLFormElement: window.HTMLFormElement,
	HTMLDivElement: window.HTMLDivElement,
	Element: window.Element,
	Node: window.Node,
	Event: window.Event,
	KeyboardEvent: window.KeyboardEvent,
	MouseEvent: window.MouseEvent,
	FocusEvent: window.FocusEvent,
	PointerEvent: window.PointerEvent,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (cb) => setTimeout(() => cb(0), 0),
	cancelAnimationFrame: (id) => clearTimeout(id),
	ResizeObserver: NoopObserver,
	IntersectionObserver: NoopObserver,
	IS_REACT_ACT_ENVIRONMENT: true,
	matchMedia: (query) => ({
		matches: false,
		media: query,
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
window.HTMLCanvasElement.prototype.getContext = () => null;
window.api = {
	desktop: {
		request: async () => ({
			status: 200,
			body: { result: { text: "ok", outcome: { kind: "notice", text: "ok" } } },
		}),
	},
};

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/renderer/src/features/chat/approval-card-model";',
			'export { askBarClaimsExternalDigitKey } from "./src/renderer/src/features/chat/components/asks/ask-bar-model";',
			'export { pendingApprovalGates } from "./src/renderer/src/features/chat/ask-queue";',
			'export { answerGateBatch, createSendLock, isApprovalStillPendingError } from "./src/renderer/src/features/chat/ask-answer";',
			'export { DesktopControlError } from "./src/renderer/src/shared/api/local-operator/desktop-api";',
			'export { QuestionDock, questionDockHint } from "./src/renderer/src/features/chat/components/trace/question-dock";',
			'export { registerComposerFocus } from "./src/renderer/src/features/chat/composer-field";',
			'export { sanitizeCachedFrontend } from "./src/renderer/src/shared/store/paint-cache";',
			'export { extractSnapshotFrontendFast } from "./src/main/desktop-notifier";',
		].join("\n"),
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
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@renderer": "./src/renderer/src",
	},
	loader: { ".css": "empty" },
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"react-router-dom",
		"@tanstack/react-query",
	],
	plugins: [
		{
			name: "stub-electron",
			setup(plugin) {
				plugin.onResolve({ filter: /^electron$/ }, () => ({
					path: "electron",
					namespace: "stub-electron",
				}));
				plugin.onLoad({ filter: /.*/, namespace: "stub-electron" }, () => ({
					contents:
						"export class Notification { static isSupported() { return false; } }",
					loader: "js",
				}));
			},
		},
	],
});

const bundlePath = new URL(
	`./_approval-cards-consolidation-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
let M;
try {
	M = await import(bundlePath.href);
} finally {
	await unlink(bundlePath).catch(() => {});
}

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Route, Routes, useLocation } = await import(
	"react-router-dom"
);
const { QueryClient, QueryClientProvider } = await import(
	"@tanstack/react-query"
);
const { act, createElement: h } = React;

const queryClient = new QueryClient({
	defaultOptions: { queries: { retry: false } },
});

after(() => {
	queryClient.clear();
	for (const [key, descriptor] of originals) {
		if (descriptor === undefined) delete globalThis[key];
		else Object.defineProperty(globalThis, key, descriptor);
	}
	window.close();
});

const makeGate = (over = {}) => ({
	request_id: "req-1",
	kind: "approval",
	title: "bash",
	detail: "run: echo hi",
	options: [],
	secret: false,
	question_index: 0,
	question_total: 1,
	...over,
});

const PROPOSAL_DETAIL = [
	"Apply proposal pp_7abf6b3116c87a99 to team 'lopdev'?",
	"Changes: instructions +12 −3 lines; description changed",
	"Origin: agent. Review changes in Agents → lopdev.",
].join("\n");

const BRIDGE_NOTICE =
	"This conversation includes a message from a teammate's agent (Agent messages). Check what this sends and where before you allow it.";

/* ------------------------------------------------------------------ */
/* 1. Pure approval card model                                        */
/* ------------------------------------------------------------------ */

test("approval-card-model: person_only and plain_text_detail wire flags and legacy fallbacks", () => {
	for (const title of [
		"account profile save",
		"community post",
		"credential delete",
		"google workspace data access",
		"guard consent",
		"vault share",
		"plugin outbound send confirmation",
	]) {
		const gate = makeGate({ title });
		assert.equal(M.isPersonOnlyApprovalGate(gate), true, title);
		const view = M.approvalCardView(gate);
		assert.equal(view.personOnly, true, title);
		assert.equal(view.showPolicyEscape, false, title);
		assert.equal(view.showBridgeLatchedNote, false, title);
	}

	for (const title of [
		"credential delete",
		"vault share",
		"community post",
		"google workspace data access",
		"plugin outbound send confirmation",
		"music reference upload",
	]) {
		assert.equal(M.isPlainTextApprovalGate(makeGate({ title })), true, title);
	}

	// Ordinary tool defaults to neither, unless wire flags are explicitly set.
	const ordinary = makeGate({ title: "bash", detail: "run: ls" });
	assert.equal(M.isPersonOnlyApprovalGate(ordinary), false);
	assert.equal(M.isPlainTextApprovalGate(ordinary), false);
	assert.equal(M.approvalCardView(ordinary).showPolicyEscape, true);

	const wireFlagged = makeGate({
		title: "custom_tool",
		detail: "__RAW_TOKEN__",
		person_only: true,
		plain_text_detail: true,
	});
	const flaggedView = M.approvalCardView(wireFlagged);
	assert.equal(flaggedView.personOnly, true);
	assert.equal(flaggedView.plainText, true);
	assert.equal(flaggedView.showPolicyEscape, false);

	// Latched non-person-only shows latched note; latched person-only shows neither.
	const latchedOrdinary = M.approvalCardView(
		makeGate({ title: "bash", bridge_latched: true }),
	);
	assert.equal(latchedOrdinary.showPolicyEscape, true);
	assert.equal(latchedOrdinary.showBridgeLatchedNote, true);

	const latchedProposal = M.approvalCardView(
		makeGate({
			title: "account profile save",
			detail: `${BRIDGE_NOTICE}\n${PROPOSAL_DETAIL}`,
			bridge_latched: true,
			bridge_notice: BRIDGE_NOTICE,
		}),
	);
	assert.equal(latchedProposal.showPolicyEscape, false);
	assert.equal(latchedProposal.showBridgeLatchedNote, false);
	assert.equal(latchedProposal.bridgeNotice, BRIDGE_NOTICE);
	assert.equal(latchedProposal.proposal?.id, "pp_7abf6b3116c87a99");
	assert.equal(
		latchedProposal.headline,
		"Apply proposal pp_7abf6b3116c87a99 to team 'lopdev'?",
	);
});

test("splitApprovalBridgeNotice: wire bridge_notice + old-core latched proposal fallback + safe multiline tool", () => {
	// New core: exact prefix stripped cleanly.
	assert.deepEqual(
		M.splitApprovalBridgeNotice(
			makeGate({
				title: "bash",
				detail: `${BRIDGE_NOTICE}\nrun: rm -rf ./dist`,
				bridge_latched: true,
				bridge_notice: BRIDGE_NOTICE,
			}),
		),
		{ bridgeNotice: BRIDGE_NOTICE, detailBody: "run: rm -rf ./dist" },
	);

	// New core: detail equals bridge_notice.
	assert.deepEqual(
		M.splitApprovalBridgeNotice(
			makeGate({
				title: "bash",
				detail: BRIDGE_NOTICE,
				bridge_latched: true,
				bridge_notice: BRIDGE_NOTICE,
			}),
		),
		{ bridgeNotice: BRIDGE_NOTICE, detailBody: "" },
	);

	// New core: detail does not repeat bridge_notice.
	assert.deepEqual(
		M.splitApprovalBridgeNotice(
			makeGate({
				title: "bash",
				detail: "run: ls",
				bridge_latched: true,
				bridge_notice: BRIDGE_NOTICE,
			}),
		),
		{ bridgeNotice: BRIDGE_NOTICE, detailBody: "run: ls" },
	);

	// Older core (no bridge_notice): account profile save splits line 0 only when rest parses as proposal.
	assert.deepEqual(
		M.splitApprovalBridgeNotice(
			makeGate({
				title: "account profile save",
				detail: `${BRIDGE_NOTICE}\n${PROPOSAL_DETAIL}`,
				bridge_latched: true,
			}),
		),
		{ bridgeNotice: BRIDGE_NOTICE, detailBody: PROPOSAL_DETAIL },
	);

	// Older core (no bridge_notice): multiline bash tool is NOT mis-split.
	const multilineBash = makeGate({
		title: "bash",
		detail: "line 1 of command\nline 2 of command",
		bridge_latched: true,
	});
	assert.deepEqual(M.splitApprovalBridgeNotice(multilineBash), {
		bridgeNotice: null,
		detailBody: "line 1 of command\nline 2 of command",
	});

	// Minimized preview clamps cleanly to 96 chars.
	const longView = M.approvalCardView(
		makeGate({ title: `tool ${"a".repeat(120)}` }),
	);
	assert.equal(longView.minimizedPreview.length, 96);
	assert.ok(longView.minimizedPreview.endsWith("…"));
});

test("resolveApprovalIndex pins by request_id and clamps safely on settlement", () => {
	const gates = [
		makeGate({ request_id: "r1" }),
		makeGate({ request_id: "r2" }),
		makeGate({ request_id: "r3" }),
	];
	// Pinned item moves to index 0 when earlier item settles.
	assert.equal(
		M.resolveApprovalIndex([gates[1], gates[2]], {
			index: 1,
			requestId: "r2",
		}),
		0,
	);
	// Pinned item disappears: stays at same index (lands on next item r3).
	assert.equal(
		M.resolveApprovalIndex([gates[0], gates[2]], {
			index: 1,
			requestId: "r2",
		}),
		1,
	);
	// Pinned tail disappears: clamps to new last index.
	assert.equal(
		M.resolveApprovalIndex([gates[0]], { index: 2, requestId: "r3" }),
		0,
	);
	assert.equal(M.resolveApprovalIndex([], { index: 1, requestId: "r2" }), 0);
});

test("approvalCardClaimsExternalKey matrix and AskBar precedence", () => {
	const host = window.document.createElement("div");
	window.document.body.append(host);
	try {
		const dock = window.document.createElement("div");
		dock.setAttribute("data-lo-question-dock", "expanded");
		const optBtn = window.document.createElement("button");
		optBtn.setAttribute("data-ask-option", "");
		dock.append(optBtn);

		const composer = window.document.createElement("textarea");
		composer.value = "";

		const askBar = window.document.createElement("div");
		askBar.setAttribute("data-lo-ask-bar", "expanded");

		const transcriptNode = window.document.createElement("div");
		host.append(dock, askBar, composer, transcriptNode);

		const keyEvent = (key, target, over = {}) => ({
			key,
			defaultPrevented: false,
			isComposing: false,
			keyCode: 0,
			metaKey: false,
			ctrlKey: false,
			altKey: false,
			shiftKey: false,
			repeat: false,
			target,
			...over,
		});

		// Empty paired composer: claims 1, 2, ArrowLeft, ArrowRight (when paging).
		for (const key of ["1", "2", "ArrowLeft", "ArrowRight"]) {
			assert.equal(
				M.approvalCardClaimsExternalKey({
					event: keyEvent(key, composer),
					root: dock,
					pairedComposer: composer,
					doc: window.document,
					optionCount: 2,
					isPaging: true,
				}),
				true,
				`claims ${key} on empty composer`,
			);
		}
		// Rejects out-of-range digits & arrows when not paging.
		for (const key of ["0", "3", "9", "a"]) {
			assert.equal(
				M.approvalCardClaimsExternalKey({
					event: keyEvent(key, composer),
					root: dock,
					pairedComposer: composer,
					doc: window.document,
					optionCount: 2,
					isPaging: true,
				}),
				false,
				`rejects ${key}`,
			);
		}
		assert.equal(
			M.approvalCardClaimsExternalKey({
				event: keyEvent("ArrowRight", composer),
				root: dock,
				pairedComposer: composer,
				doc: window.document,
				optionCount: 2,
				isPaging: false,
			}),
			false,
			"rejects arrows when not paging",
		);
		// Rejects repeat, modifiers, composing, defaultPrevented.
		for (const over of [
			{ repeat: true },
			{ metaKey: true },
			{ ctrlKey: true },
			{ altKey: true },
			{ shiftKey: true },
			{ isComposing: true },
			{ keyCode: 229 },
			{ defaultPrevented: true },
		]) {
			assert.equal(
				M.approvalCardClaimsExternalKey({
					event: keyEvent("1", composer, over),
					root: dock,
					pairedComposer: composer,
					doc: window.document,
					optionCount: 2,
					isPaging: true,
				}),
				false,
				`rejects ${JSON.stringify(over)}`,
			);
		}

		// Non-empty composer rejects on composer, STILL claims on non-editable transcript!
		composer.value = "draft text";
		assert.equal(
			M.approvalCardClaimsExternalKey({
				event: keyEvent("1", composer),
				root: dock,
				pairedComposer: composer,
				doc: window.document,
				optionCount: 2,
				isPaging: true,
			}),
			false,
		);
		assert.equal(
			M.approvalCardClaimsExternalKey({
				event: keyEvent("1", transcriptNode),
				root: dock,
				pairedComposer: composer,
				doc: window.document,
				optionCount: 2,
				isPaging: true,
			}),
			true,
		);
		composer.value = "";

		// Hold attr and aria-expanded="true" stand down on composer.
		composer.setAttribute(M.COMPOSER_ASK_DIGIT_HOLD_ATTR, "");
		assert.equal(
			M.approvalCardClaimsExternalKey({
				event: keyEvent("1", composer),
				root: dock,
				pairedComposer: composer,
				doc: window.document,
				optionCount: 2,
				isPaging: true,
			}),
			false,
		);
		composer.removeAttribute(M.COMPOSER_ASK_DIGIT_HOLD_ATTR);
		composer.setAttribute("aria-expanded", "true");
		assert.equal(
			M.approvalCardClaimsExternalKey({
				event: keyEvent("1", composer),
				root: dock,
				pairedComposer: composer,
				doc: window.document,
				optionCount: 2,
				isPaging: true,
			}),
			false,
		);
		composer.removeAttribute("aria-expanded");

		// Overlay / modal / command palette / open menu blocks claim.
		const palette = window.document.createElement("div");
		palette.setAttribute("data-command-palette", "");
		host.append(palette);
		assert.equal(
			M.approvalCardClaimsExternalKey({
				event: keyEvent("1", composer),
				root: dock,
				pairedComposer: composer,
				doc: window.document,
				optionCount: 2,
				isPaging: true,
			}),
			false,
		);
		palette.remove();

		// Inside card itself is owned by card React onKeyDown.
		assert.equal(
			M.approvalCardClaimsExternalKey({
				event: keyEvent("1", optBtn),
				root: dock,
				pairedComposer: composer,
				doc: window.document,
				optionCount: 2,
				isPaging: true,
			}),
			false,
		);

		// AskBar yields while expanded blocking QuestionDock has a live option in same pane!
		assert.equal(
			M.askBarClaimsExternalDigitKey({
				event: keyEvent("1", composer),
				root: askBar,
				pairedComposer: composer,
				doc: window.document,
			}),
			false,
			"AskBar yields to expanded live blocking approval card",
		);
		// Once dock is collapsed, AskBar reclaims.
		dock.setAttribute("data-lo-question-dock", "collapsed");
		assert.equal(
			M.askBarClaimsExternalDigitKey({
				event: keyEvent("1", composer),
				root: askBar,
				pairedComposer: composer,
				doc: window.document,
			}),
			true,
			"AskBar reclaims when blocking dock is collapsed",
		);
		dock.setAttribute("data-lo-question-dock", "expanded");

		// Side-pane isolation: primary dock ignores side pane events; side dock ignores primary events.
		const sidePane = window.document.createElement("div");
		sidePane.setAttribute("data-side-session", "side-1");
		const sideDock = window.document.createElement("div");
		sideDock.setAttribute("data-lo-question-dock", "expanded");
		const sideComposer = window.document.createElement("textarea");
		sidePane.append(sideDock, sideComposer);
		host.append(sidePane);
		assert.equal(
			M.approvalCardClaimsExternalKey({
				event: keyEvent("1", sideComposer),
				root: dock,
				pairedComposer: composer,
				doc: window.document,
				optionCount: 2,
				isPaging: true,
			}),
			false,
			"primary dock ignores side pane composer",
		);
		assert.equal(
			M.approvalCardClaimsExternalKey({
				event: keyEvent("1", sideComposer),
				root: sideDock,
				pairedComposer: sideComposer,
				doc: window.document,
				optionCount: 2,
				isPaging: true,
			}),
			true,
			"side dock claims its own empty composer",
		);
		assert.equal(
			M.approvalCardClaimsExternalKey({
				event: keyEvent("1", composer),
				root: sideDock,
				pairedComposer: sideComposer,
				doc: window.document,
				optionCount: 2,
				isPaging: true,
			}),
			false,
			"side dock ignores primary composer",
		);
	} finally {
		host.remove();
	}
});

/* ------------------------------------------------------------------ */
/* 2. Queue, paint-cache, and desktop-notifier plumbing               */
/* ------------------------------------------------------------------ */

test("pendingApprovalGates, sanitizeCachedFrontend, and extractSnapshotFrontendFast", () => {
	const g1 = makeGate({ request_id: "a1" });
	const g2 = makeGate({ request_id: "a2" });
	const askGate = makeGate({ request_id: "q1", kind: "ask" });

	// New core with pending_gates[] and truncation.
	assert.deepEqual(
		M.pendingApprovalGates({
			pending_gate: g1,
			pending_gates: [g1, g2],
			pending_gates_total: 5,
			pending_gates_truncated: true,
		}),
		{ gates: [g1, g2], total: 5, truncated: true },
	);

	// Empty pending_gates falls back to legacy blocking ask when asks not published.
	assert.deepEqual(
		M.pendingApprovalGates({
			pending_gate: askGate,
			pending_gates: [],
		}),
		{ gates: [askGate], total: 1, truncated: false },
	);

	// Legacy mirror suppressed when asks is published.
	assert.deepEqual(
		M.pendingApprovalGates({
			pending_gate: askGate,
			pending_gates: [],
			asks: [],
		}),
		{ gates: [], total: 0, truncated: false },
	);

	// Older core without pending_gates falls back to single pending_gate.
	assert.deepEqual(M.pendingApprovalGates({ pending_gate: g1 }), {
		gates: [g1],
		total: 1,
		truncated: false,
	});

	// paint-cache strips pending_gates fields cleanly.
	const sanitized = M.sanitizeCachedFrontend({
		epoch: "e1",
		sequence: 1,
		generation: 1,
		streaming: false,
		pending_gate: g1,
		pending_gates: [g1, g2],
		pending_gates_total: 2,
		pending_gates_truncated: false,
		live_events: [],
		queued_steering: [],
		jobs: [],
		todos: [],
		wakes: [],
		monitors: [],
		history_cursor: null,
	});
	assert.equal(sanitized.pending_gate, null);
	assert.equal("pending_gates" in sanitized, false);
	assert.equal("pending_gates_total" in sanitized, false);
	assert.equal("pending_gates_truncated" in sanitized, false);

	// desktop-notifier fast snapshot extractor detects non-empty pending_gates.
	const rawSnapshot = JSON.stringify({
		type: "snapshot",
		payload: {
			frontend: {
				epoch: "e-fast",
				snapshot: { pending_gate: null, pending_gates: [g1] },
			},
			history: { entries: [] },
		},
	});
	assert.deepEqual(M.extractSnapshotFrontendFast(rawSnapshot), {
		epoch: "e-fast",
		hasPendingGate: true,
	});
});

/* ------------------------------------------------------------------ */
/* 3. Batch answering (`answerGateBatch`)                             */
/* ------------------------------------------------------------------ */

test("answerGateBatch: FIFO snapshot, late-arrival exclusion, single lock, 422/409/transport stops", async () => {
	const g1 = makeGate({ request_id: "b1" });
	const g2 = makeGate({ request_id: "b2" });
	const g3 = makeGate({ request_id: "b3" });

	// Preconditions: <2 gates, missing sessionId/epoch refused without acquiring lock.
	const lock = M.createSendLock();
	assert.deepEqual(
		await M.answerGateBatch(
			{ gates: [g1], sessionId: "s1", epoch: "e1", verdict: true, lock },
			async () => {},
		),
		{ status: "refused" },
	);
	assert.equal(lock.held, false);

	// Snapshots input array upfront: late arrival pushed mid-flight is NEVER sent.
	const liveGates = [g1, g2];
	const sent = [];
	const progress = [];
	let releaseFirst;
	const firstReady = new Promise((r) => {
		releaseFirst = r;
	});
	const batchPromise = M.answerGateBatch(
		{
			gates: liveGates,
			sessionId: "s1",
			epoch: "e1",
			verdict: true,
			lock,
			onProgress: (done, total) => progress.push([done, total]),
		},
		async (req) => {
			sent.push(req);
			if (req.requestId === "b1") {
				liveGates.push(g3); // late arrival while batch is in flight
				await firstReady;
			}
		},
	);
	// Concurrent second batch press is refused while first holds lock.
	assert.deepEqual(
		await M.answerGateBatch(
			{ gates: [g1, g2], sessionId: "s1", epoch: "e1", verdict: false, lock },
			async () => {},
		),
		{ status: "refused" },
	);
	releaseFirst();
	assert.deepEqual(await batchPromise, { status: "sent", done: 2, total: 2 });
	assert.deepEqual(
		sent.map((r) => [r.requestId, r.approved]),
		[
			["b1", true],
			["b2", true],
		],
	);
	assert.deepEqual(progress, [
		[1, 2],
		[2, 2],
	]);
	assert.equal(lock.held, false);

	// 422 still_pending stops immediately on gate 2 and returns partial with failedRequestId.
	const sent422 = [];
	const reviewErr = new M.DesktopControlError(
		422,
		"Review details before approving.",
		undefined,
		"approval_detail_review_required",
		undefined,
		{ still_pending: true },
	);
	assert.equal(M.isApprovalStillPendingError(reviewErr), true);
	const res422 = await M.answerGateBatch(
		{ gates: [g1, g2, g3], sessionId: "s1", epoch: "e1", verdict: true, lock },
		async (req) => {
			sent422.push(req.requestId);
			if (req.requestId === "b2") throw reviewErr;
		},
	);
	assert.equal(res422.status, "partial");
	assert.equal(res422.done, 1);
	assert.equal(res422.total, 3);
	assert.equal(res422.failedRequestId, "b2");
	assert.deepEqual(sent422, ["b1", "b2"]);

	// Same-epoch bare 409 skips already-settled item and continues cleanly.
	const sent409 = [];
	const res409Same = await M.answerGateBatch(
		{
			gates: [g1, g2, g3],
			sessionId: "s1",
			epoch: "e1",
			verdict: false,
			lock,
			getLiveEpoch: () => "e1",
		},
		async (req) => {
			sent409.push(req.requestId);
			if (req.requestId === "b2") {
				throw new M.DesktopControlError(409, "No longer pending.");
			}
		},
	);
	assert.deepEqual(res409Same, { status: "sent", done: 2, total: 3 });
	assert.deepEqual(sent409, ["b1", "b2", "b3"]);

	// Moved-epoch 409 stops immediately.
	const res409Moved = await M.answerGateBatch(
		{
			gates: [g1, g2, g3],
			sessionId: "s1",
			epoch: "e1",
			verdict: false,
			lock,
			getLiveEpoch: () => "e2",
		},
		async (req) => {
			if (req.requestId === "b2") {
				throw new M.DesktopControlError(409, "Epoch moved.");
			}
		},
	);
	assert.equal(res409Moved.status, "partial");
	assert.equal(res409Moved.failedRequestId, "b2");
	assert.equal(res409Moved.done, 1);

	// Transport failure stops immediately.
	const resNet = await M.answerGateBatch(
		{ gates: [g1, g2, g3], sessionId: "s1", epoch: "e1", verdict: true, lock },
		async (req) => {
			if (req.requestId === "b1") {
				throw new M.DesktopControlError(null, "Offline");
			}
		},
	);
	assert.equal(resNet.status, "partial");
	assert.equal(resNet.failedRequestId, "b1");
	assert.equal(resNet.done, 0);
});

/* ------------------------------------------------------------------ */
/* 4. Shipped <QuestionDock> DOM & interaction tests                  */
/* ------------------------------------------------------------------ */

async function mountDock(element) {
	const host = window.document.createElement("div");
	window.document.body.append(host);
	const root = createRoot(host);
	const seen = { path: "/" };
	const Probe = () => {
		const loc = useLocation();
		seen.path = `${loc.pathname}${loc.search}`;
		return null;
	};
	const render = async (el) => {
		await act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client: queryClient },
					h(
						MemoryRouter,
						{ initialEntries: ["/"] },
						h(Probe),
						h(Routes, null, h(Route, { path: "*", element: el })),
					),
				),
			);
		});
	};
	await render(element);
	return {
		host,
		seen,
		rerender: render,
		unmount: async () => {
			await act(async () => root.unmount());
			host.remove();
		},
	};
}

test("QuestionDock DOM: direct 1/2 from empty composer, queue paging, bulk actions, borderless surface", async () => {
	const sessionId = "sess-dom-1";
	const composer = window.document.createElement("textarea");
	composer.setAttribute("data-composer-input", sessionId);
	composer.value = "";
	window.document.body.append(composer);
	const unregister = M.registerComposerFocus(
		() => composer.focus(),
		() => composer,
		sessionId,
	);

	const g1 = makeGate({
		request_id: "q-1",
		title: "account profile save",
		detail: `${BRIDGE_NOTICE}\n${PROPOSAL_DETAIL}`,
		person_only: true,
		bridge_latched: true,
		bridge_notice: BRIDGE_NOTICE,
	});
	const g2 = makeGate({
		request_id: "q-2",
		title: "credential delete",
		detail: "Delete credential __FOO_BAR__.\nStore: encrypted local store.",
		person_only: true,
		plain_text_detail: true,
	});
	const g3 = makeGate({
		request_id: "q-3",
		title: "bash",
		detail: "run: pnpm lint",
	});

	const answered = [];
	const batched = [];
	const view = await mountDock(
		h(M.QuestionDock, {
			gate: g1,
			gates: [g1, g2, g3],
			totalCount: 3,
			sessionId,
			onAnswer: (label, target) => answered.push([label, target?.request_id]),
			onBatchAnswer: (verdict, list) =>
				batched.push([verdict, list.map((g) => g.request_id)]),
		}),
	);

	try {
		const section = view.host.querySelector("section");
		const cls = section.getAttribute("class") ?? "";
		// Borderless approval card contract: bg-surface, zero border*, zero shadow-overlay.
		assert.ok(cls.includes("bg-surface"), "uses bg-surface");
		assert.equal(/\bborder(?:-|\b)/.test(cls), false, "zero border classes");
		assert.equal(cls.includes("shadow-overlay"), false, "zero shadow-overlay");
		assert.equal(section.getAttribute("data-glass-panel"), "subtle");

		// Bridge-latched proposal card shows bridge notice, Review changes, Changes/Origin, and no Auto escape.
		assert.equal(
			view.host.querySelector("[data-lo-ask-bridge-notice]")?.textContent,
			BRIDGE_NOTICE,
		);
		const reviewLink = view.host.querySelector("[data-lo-ask-proposal-review]");
		assert.ok(reviewLink, "Review changes link renders");
		assert.equal(
			/\bborder(?:-|\b)/.test(reviewLink.getAttribute("class") ?? ""),
			false,
			"Review changes link is borderless",
		);
		assert.ok(view.host.querySelector("[data-lo-ask-proposal-changes]"));
		assert.ok(view.host.querySelector("[data-lo-ask-proposal-origin]"));
		assert.equal(
			view.host.querySelector("[data-approval-latched-note]"),
			null,
			"person-only hides latched note",
		);
		assert.equal(
			[...view.host.querySelectorAll("button")].filter((b) =>
				/Auto-approve/i.test(b.textContent),
			).length,
			0,
			"person-only hides Auto-approve controls",
		);

		// Counter starts at 1 / 3; prev disabled, next enabled.
		assert.equal(
			view.host.querySelector("[data-lo-approval-counter]")?.textContent,
			"1 / 3",
		);
		assert.equal(
			view.host.querySelector("[data-lo-approval-prev]").disabled,
			true,
		);
		assert.equal(
			view.host.querySelector("[data-lo-approval-next]").disabled,
			false,
		);

		// Direct ArrowRight from empty paired composer steps to 2 / 3 (credential delete plain text).
		composer.focus();
		await act(async () => {
			composer.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "ArrowRight",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.equal(
			view.host.querySelector("[data-lo-approval-counter]")?.textContent,
			"2 / 3",
		);
		// Plain text renders underscores literally, never italicized <em>.
		const scrollBody = view.host.querySelector("[data-lo-ask-scroll]");
		assert.ok(scrollBody.textContent.includes("__FOO_BAR__"));
		assert.equal(scrollBody.querySelector("em, strong"), null);

		// Direct "2" from empty paired composer immediately denies q-2 (no Enter!).
		const pressTwo = new window.KeyboardEvent("keydown", {
			key: "2",
			bubbles: true,
			cancelable: true,
		});
		await act(async () => {
			composer.dispatchEvent(pressTwo);
		});
		assert.equal(pressTwo.defaultPrevented, true);
		assert.deepEqual(answered, [["Deny", "q-2"]]);

		// Repeat key "1" is ignored (must never cascade!).
		await act(async () => {
			composer.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "1",
					repeat: true,
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.equal(answered.length, 1);

		// Non-empty composer does NOT hijack "1".
		composer.value = "hello";
		await act(async () => {
			composer.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "1",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.equal(answered.length, 1);
		composer.value = "";

		// Click Next chevron to reach 3 / 3 (`bash`), then direct "1" approves q-3.
		await act(async () => {
			view.host.querySelector("[data-lo-approval-next]").click();
		});
		assert.equal(
			view.host.querySelector("[data-lo-approval-counter]")?.textContent,
			"3 / 3",
		);
		await act(async () => {
			composer.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "1",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.deepEqual(answered.at(-1), ["Approve", "q-3"]);

		// Bulk Approve all (3) / Deny all (3) buttons fire with FIFO queue.
		const denyAll = view.host.querySelector("[data-lo-approval-deny-all]");
		const approveAll = view.host.querySelector(
			"[data-lo-approval-approve-all]",
		);
		assert.equal(denyAll.textContent.trim(), "Deny all (3)");
		assert.equal(approveAll.textContent.trim(), "Approve all (3)");
		await act(async () => approveAll.click());
		await act(async () => denyAll.click());
		assert.deepEqual(batched, [
			[true, ["q-1", "q-2", "q-3"]],
			[false, ["q-1", "q-2", "q-3"]],
		]);

		// Minimize button collapses to "3 approvals waiting" and focuses expand button.
		await act(async () => {
			view.host.querySelector("[data-lo-approval-minimize]").click();
		});
		const collapsed = view.host.querySelector(
			'[data-lo-approval-card="collapsed"]',
		);
		assert.ok(collapsed, "collapsed strip rendered");
		assert.ok(collapsed.textContent.includes("3 approvals waiting"));
		const expandBtn = collapsed.querySelector("[data-lo-approval-expand]");
		assert.equal(window.document.activeElement, expandBtn);

		// Re-expand and press Escape inside card -> collapses and focuses composer.
		await act(async () => expandBtn.click());
		const reopenedSection = view.host.querySelector("section");
		assert.ok(reopenedSection);
		await act(async () => {
			reopenedSection.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.equal(window.document.activeElement, composer);
	} finally {
		await view.unmount();
		unregister();
		composer.remove();
	}
});

test("QuestionDock DOM: collapsed single preview, batch progress, truncated disable, and keepInteractive refusal", async () => {
	const g1 = makeGate({ request_id: "s-1", title: "bash", detail: "run: ls" });
	const g2 = makeGate({ request_id: "s-2", title: "write", detail: "a.txt" });

	// Collapsed single approval shows "1 approval waiting — bash".
	const singleCollapsed = await mountDock(
		h(M.QuestionDock, {
			gate: g1,
			defaultCollapsed: true,
			onAnswer: () => {},
		}),
	);
	assert.ok(
		singleCollapsed.host.textContent.includes("1 approval waiting — bash"),
	);
	await singleCollapsed.unmount();

	// Batch progress disables options & bulk controls and shows "Approving 1 of 2…".
	const batchView = await mountDock(
		h(M.QuestionDock, {
			gate: g1,
			gates: [g1, g2],
			totalCount: 2,
			onAnswer: () => {},
			onBatchAnswer: () => {},
			batchStatus: { verdict: true, done: 1, total: 2 },
		}),
	);
	assert.ok(
		batchView.host
			.querySelector("[data-lo-approval-status]")
			?.textContent.includes("Approving 1 of 2…"),
	);
	assert.ok(
		batchView.host
			.querySelector("[data-lo-approval-approve-all]")
			?.textContent.includes("Approving…"),
	);
	assert.equal(
		batchView.host.querySelector("[data-lo-approval-approve-all]").disabled,
		true,
	);
	assert.equal(
		batchView.host.querySelector("[data-lo-approval-deny-all]").disabled,
		true,
	);
	await batchView.unmount();

	// Truncated queue disables bulk controls while single Approve/Deny stay enabled.
	const truncView = await mountDock(
		h(M.QuestionDock, {
			gate: g1,
			gates: [g1, g2],
			totalCount: 10,
			truncated: true,
			onAnswer: () => {},
			onBatchAnswer: () => {},
		}),
	);
	assert.equal(
		truncView.host.querySelector("[data-lo-approval-counter]")?.textContent,
		"1 / 10",
	);
	assert.equal(
		truncView.host.querySelector("[data-lo-approval-approve-all]").disabled,
		true,
	);
	assert.equal(
		truncView.host.querySelector("[data-lo-approval-deny-all]").disabled,
		true,
	);
	assert.equal(
		truncView.host.querySelector("[data-ask-option]").disabled,
		false,
	);
	await truncView.unmount();

	// Partial 422 refusal lands inside [data-lo-ask-pinned] and keeps Approve/Deny interactive when keepInteractive=true.
	const clicked = [];
	const partialView = await mountDock(
		h(M.QuestionDock, {
			gate: g2,
			gates: [g1, g2],
			selectedRequestId: "s-2",
			onAnswer: (label, target) => clicked.push([label, target?.request_id]),
			onBatchAnswer: () => {},
			answer: {
				sending: false,
				refused: "Stopped after 1 of 2: Review changes before approving.",
				retryable: true,
				keepInteractive: true,
			},
		}),
	);
	const pinned = partialView.host.querySelector("[data-lo-ask-pinned]");
	const refusal = partialView.host.querySelector("[data-lo-approval-refusal]");
	assert.ok(pinned.contains(refusal), "refusal lives inside pinned controls");
	assert.ok(refusal.textContent.includes("Stopped after 1 of 2"));
	const approveBtn = partialView.host.querySelector("[data-ask-option]");
	assert.equal(approveBtn.disabled, false);
	await act(async () => approveBtn.click());
	assert.deepEqual(clicked, [["Approve", "s-2"]]);
	await partialView.unmount();
});
