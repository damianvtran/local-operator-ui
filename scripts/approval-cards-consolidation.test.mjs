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

const SPEECH_FIXTURE =
	/^@shared\/hooks\/use-credentials$|^@features\/voice\/use-voice-status$/;

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/renderer/src/features/chat/approval-card-model";',
			'export { askBarClaimsExternalDigitKey } from "./src/renderer/src/features/chat/components/asks/ask-bar-model";',
			'export { AskBar } from "./src/renderer/src/features/chat/components/asks/ask-bar";',
			'export { askQueueView, pendingApprovalGates } from "./src/renderer/src/features/chat/ask-queue";',
			'export { answerForGateKey, answerGateBatch, answerGateOption, createSendLock, gateKeyOf, isApprovalStillPendingError, runApprovalBatchAnswer } from "./src/renderer/src/features/chat/ask-answer"; export { proposalIdsForGate } from "./src/renderer/src/features/chat/profile-proposal-ask";',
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
		{
			name: "stub-ask-speech",
			setup(plugin) {
				plugin.onResolve({ filter: SPEECH_FIXTURE }, ({ importer }) => {
					if (!importer.endsWith("ask-dictation.tsx")) return;
					return { path: "eligibility", namespace: "stub-ask-speech" };
				});
				plugin.onLoad({ filter: /.*/, namespace: "stub-ask-speech" }, () => ({
					contents: [
						'export const useRadientCredentialProbe = () => ({ canUseRadientSpeech: false, speechBlock: "sign-in" });',
						"export const useVoiceCapability = () => false;",
					].join("\n"),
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

		// AskBar yields while expanded blocking QuestionDock exists in same pane,
		// even when the dock's option buttons are disabled (settling or held).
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
		optBtn.disabled = true;
		assert.equal(
			M.askBarClaimsExternalDigitKey({
				event: keyEvent("1", composer),
				root: askBar,
				pairedComposer: composer,
				doc: window.document,
			}),
			false,
			"AskBar still yields when expanded blocking dock options are disabled",
		);
		optBtn.disabled = false;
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

test("proposalIdsForGate: structured ids first plus card fallback with bridge_notice stripped", () => {
	const ids = M.proposalIdsForGate({
		profile_proposal_ids: [
			"pp_1111111111111111",
			"pp_2222222222222222",
			"pp_1111111111111111",
		],
		bridge_notice: "Bridge warning line",
		detail:
			"Bridge warning line\nApply proposal pp_3333333333333333 to team 'alpha'?\nChanges: a",
	});
	assert.deepEqual(ids, [
		"pp_1111111111111111",
		"pp_2222222222222222",
		"pp_3333333333333333",
	]);
	assert.deepEqual(
		M.proposalIdsForGate({
			title: "Apply proposal pp_4444444444444444 to agent 'scout'?",
			detail: "body",
		}),
		["pp_4444444444444444"],
	);
	assert.deepEqual(M.proposalIdsForGate({ title: "bash", detail: "ls" }), []);
});

test("answerGateBatch with sendBatch: ONE batch call, verdict boolean, proposal callback; fallback on 404", async () => {
	const g1 = makeGate({
		request_id: "sb-1",
		kind: "approval",
		bridge_notice: "Team Bridge warning",
		detail:
			"Team Bridge warning\nApply proposal pp_aaaaaaaaaaaaaaaa to team 'alpha'?",
	});
	const g2 = makeGate({
		request_id: "sb-2",
		kind: "approval",
		detail: "Apply 2 proposals: pp_bbbbbbbbbbbbbbbb, pp_cccccccccccccc?",
		profile_proposal_ids: ["pp_bbbbbbbbbbbbbbbb", "pp_cccccccccccccc"],
	});
	const batchCalls = [];
	const singleCalls = [];
	const notified = [];
	const progress = [];
	const lock = M.createSendLock();
	const outcome = await M.answerGateBatch(
		{
			gates: [g1, g2, g2, makeGate({ request_id: "ask-1", kind: "ask" })],
			sessionId: "sess-1",
			epoch: "epoch-9",
			verdict: false,
			lock,
			onProgress: (done, total) => progress.push([done, total]),
			sendBatch: async (input) => {
				batchCalls.push(input);
				return {
					epoch: "epoch-9",
					answered: 2,
					results: [
						{ request_id: "sb-1", ok: true, status: 200 },
						{ request_id: "sb-2", ok: true, status: 200 },
					],
				};
			},
			onProposalsAnswered: (ids) => notified.push(ids),
		},
		async (req) => singleCalls.push(req),
	);
	assert.deepEqual(outcome, { status: "sent", done: 2, total: 2 });
	assert.equal(batchCalls.length, 1, "exactly ONE batch invocation");
	assert.deepEqual(batchCalls[0], {
		sessionId: "sess-1",
		epoch: "epoch-9",
		requestIds: ["sb-1", "sb-2"],
		verdict: false,
	});
	assert.equal(singleCalls.length, 0, "zero per-item sends when batch answers");
	assert.deepEqual(notified, [
		["pp_aaaaaaaaaaaaaaaa", "pp_bbbbbbbbbbbbbbbb", "pp_cccccccccccccc"],
	]);
	assert.deepEqual(progress, [
		[0, 2],
		[2, 2],
	]);
	assert.equal(lock.held, false);

	// 404 from batch route -> falls back to sequential loop for the snapshot.
	const fallbackSingle = [];
	let fallbackBatchCount = 0;
	const fbOutcome = await M.answerGateBatch(
		{
			gates: [g1, g2],
			sessionId: "sess-1",
			epoch: "epoch-9",
			verdict: true,
			lock: M.createSendLock(),
			sendBatch: async () => {
				fallbackBatchCount += 1;
				throw new M.DesktopControlError(404, "Not found");
			},
		},
		async (req) => {
			fallbackSingle.push(req.requestId);
		},
	);
	assert.equal(fallbackBatchCount, 1);
	assert.deepEqual(fallbackSingle, ["sb-1", "sb-2"]);
	assert.deepEqual(fbOutcome, { status: "sent", done: 2, total: 2 });
});

test("runApprovalBatchAnswer with sendBatch partial: failed gates stay interactive, answered held until SSE, partial_refusal shown", async () => {
	const g1 = makeGate({
		request_id: "p-1",
		detail: "Apply proposal pp_1111111111111111 to agent 'one'?",
	});
	const g2 = makeGate({
		request_id: "p-2",
		profile_proposal_ids: ["pp_2222222222222222"],
		detail: "Apply proposal pp_2222222222222222 to agent 'two'?",
	});
	const g3 = makeGate({
		request_id: "p-3",
		title: "bash",
		detail: "rm -rf build",
	});
	let state = null;
	const batchStatus = [];
	const selected = [];
	const notified = [];
	let singleSends = 0;
	const outcome = await M.runApprovalBatchAnswer(
		{
			gates: [g1, g2, g3],
			sessionId: "sess-p",
			epoch: "epoch-p",
			verdict: true,
			lock: M.createSendLock(),
			fallbackErrorMessage: "Request failed",
			setAnswerState: (s) => {
				state = s;
			},
			setBatchStatus: (s) => batchStatus.push(s),
			onSelectFailedGate: (c) => selected.push(c),
			sendBatch: async () => ({
				epoch: "epoch-p",
				answered: 1,
				results: [
					{ request_id: "p-1", ok: true },
					{
						request_id: "p-2",
						ok: false,
						status: 422,
						code: "approval_detail_review_required",
						detail: "Review changes before approving.",
					},
					{
						request_id: "p-3",
						ok: false,
						status: 503,
						detail: "Backend unavailable",
					},
				],
			}),
			onProposalsAnswered: (ids) => notified.push(ids),
		},
		async () => {
			singleSends += 1;
		},
	);
	assert.equal(outcome.status, "partial");
	assert.equal(outcome.done, 1);
	assert.equal(outcome.total, 3);
	assert.equal(outcome.failedRequestId, "p-2");
	assert.equal(singleSends, 0);
	assert.ok(batchStatus.some((s) => s && s.done === 0 && s.total === 3));
	assert.ok(
		batchStatus.some((s) => s && s.done === 1 && s.total === 3),
		"final progress reports okCount",
	);
	assert.equal(batchStatus.at(-1), null);
	assert.deepEqual(selected, [{ index: 1, requestId: "p-2" }]);
	assert.deepEqual(
		notified,
		[["pp_1111111111111111"]],
		"only confirmed gates optimistically drop their proposal ids",
	);

	const k1 = M.gateKeyOf(g1);
	const k2 = M.gateKeyOf(g2);
	const k3 = M.gateKeyOf(g3);
	const failedAnswer = M.answerForGateKey(state, k2);
	assert.equal(
		failedAnswer.keepInteractive,
		true,
		"failed gate stays interactive",
	);
	assert.match(failedAnswer.refused, /Review changes before approving\./);
	assert.match(
		failedAnswer.refused,
		/1 of 3/,
		"partial refusal sentence surfaces done/total",
	);
	const otherFailed = M.answerForGateKey(state, k3);
	assert.equal(
		otherFailed.keepInteractive,
		true,
		"second failed gate also interactive",
	);
	const succeededAnswer = M.answerForGateKey(state, k1);
	assert.equal(
		succeededAnswer.keepInteractive,
		false,
		"answered gate held disabled until SSE removes it",
	);
	assert.equal(succeededAnswer.refused, null);
});

test("answerGateOption proposal sync: approves and denies notify ids, failures and non-proposals do not", async () => {
	const cardGate = makeGate({
		request_id: "opt-1",
		detail: "Apply proposal pp_1234567890abcdef to agent 'scout'?",
	});
	const structuredGate = makeGate({
		request_id: "opt-2",
		profile_proposal_ids: ["pp_fedcba0987654321"],
	});
	for (const [label, gate, expectedIds] of [
		["Approve", cardGate, ["pp_1234567890abcdef"]],
		["Deny", cardGate, ["pp_1234567890abcdef"]],
		["Approve", structuredGate, ["pp_fedcba0987654321"]],
		["Deny", structuredGate, ["pp_fedcba0987654321"]],
	]) {
		const calls = [];
		const outcome = await M.answerGateOption(
			{
				gate,
				sessionId: "s",
				epoch: "e",
				label,
				lock: M.createSendLock(),
				onProposalsAnswered: (ids) => calls.push(ids),
			},
			async () => ({}),
		);
		assert.deepEqual(outcome, { status: "sent" });
		assert.deepEqual(calls, [expectedIds]);
	}
	// Failed send never notifies.
	const failCalls = [];
	await M.answerGateOption(
		{
			gate: cardGate,
			sessionId: "s",
			epoch: "e",
			label: "Approve",
			lock: M.createSendLock(),
			onProposalsAnswered: (ids) => failCalls.push(ids),
		},
		async () => {
			throw new Error("network down");
		},
	);
	assert.equal(failCalls.length, 0);
});

test("D3: multi-failure batch gives EVERY failed key non-null own refusal and keeps succeeded keys held cleanly", async () => {
	const g1 = makeGate({ request_id: "mf-ok1" });
	const g2 = makeGate({ request_id: "mf-f1" });
	const g3 = makeGate({ request_id: "mf-f2" });
	const g4 = makeGate({ request_id: "mf-ok2" });
	let state = null;
	const outcome = await M.runApprovalBatchAnswer(
		{
			gates: [g1, g2, g3, g4],
			sessionId: "sess-d3",
			epoch: "epoch-d3",
			verdict: true,
			lock: M.createSendLock(),
			fallbackErrorMessage: "Request failed",
			setAnswerState: (s) => {
				state = s;
			},
			setBatchStatus: () => {},
			onSelectFailedGate: () => {},
			sendBatch: async () => ({
				epoch: "epoch-d3",
				answered: 2,
				results: [
					{ request_id: "mf-ok1", ok: true },
					{
						request_id: "mf-f1",
						ok: false,
						status: 422,
						code: "approval_detail_review_required",
						detail: "First detail needs review.",
					},
					{
						request_id: "mf-f2",
						ok: false,
						status: 422,
						code: "approval_detail_review_required",
						detail: "Second detail differs entirely.",
					},
					{ request_id: "mf-ok2", ok: true },
				],
			}),
		},
		async () => {},
	);
	assert.equal(outcome.status, "partial");
	assert.equal(outcome.done, 2);

	const f1 = M.answerForGateKey(state, M.gateKeyOf(g2));
	const f2 = M.answerForGateKey(state, M.gateKeyOf(g3));
	assert.equal(f1?.keepInteractive, true);
	assert.equal(f1?.sending, false);
	assert.ok(f1?.refused);
	assert.equal(f2?.keepInteractive, true);
	assert.equal(f2?.sending, false);
	assert.ok(f2?.refused, "sibling failed gate also has non-null refusal");
	assert.match(f1.refused, /First detail needs review\./);
	assert.match(f2.refused, /Second detail differs entirely\./);
	assert.doesNotMatch(
		f2.refused,
		/First detail needs review\./,
		"sibling gets its OWN detail, not the first failure's",
	);

	for (const okGate of [g1, g4]) {
		const okProj = M.answerForGateKey(state, M.gateKeyOf(okGate));
		assert.deepEqual(
			{
				sending: okProj.sending,
				refused: okProj.refused,
				keepInteractive: okProj.keepInteractive,
			},
			{ sending: false, refused: null, keepInteractive: false },
			"succeeded gate stays held non-interactive with no refusal text",
		);
	}
});

test("R1-n1: proposalIdsForGate throw after lock acquisition still releases lock in finally", async () => {
	const good1 = makeGate({ request_id: "lk-1" });
	const bad = makeGate({ request_id: "lk-2", profile_proposal_ids: 42 });
	const lock = M.createSendLock();
	await assert.rejects(
		M.answerGateBatch(
			{
				gates: [good1, bad],
				sessionId: "sess-lk",
				epoch: "epoch-lk",
				verdict: true,
				lock,
				sendBatch: async () => ({
					epoch: "epoch-lk",
					answered: 0,
					results: [],
				}),
			},
			async () => {},
		),
	);
	assert.equal(
		lock.held,
		false,
		"send lock released even when proposalIdsForGate throws",
	);
	// Lock remains usable immediately for a subsequent answer.
	const outcome = await M.answerGateOption(
		{
			gate: good1,
			sessionId: "sess-lk",
			epoch: "epoch-lk",
			label: "Approve",
			lock,
		},
		async () => ({}),
	);
	assert.deepEqual(outcome, { status: "sent" });
	assert.equal(lock.held, false);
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

test("QuestionDock + AskBar DOM: AskBar does not steal 1/2 during post-2xx settle wait or held refusal", async () => {
	const sessionId = "sess-askbar-precedence";
	const composer = window.document.createElement("textarea");
	composer.setAttribute("data-composer-input", sessionId);
	composer.value = "";
	window.document.body.append(composer);
	const unregister = M.registerComposerFocus(
		() => composer.focus(),
		() => composer,
		sessionId,
	);

	const gate = makeGate({
		request_id: "prec-1",
		title: "bash",
		detail: "run: echo ok",
	});
	const ask = {
		ask_id: "ask-bg-1",
		created_at: 1_760_000_000_000,
		expires_at: 1_760_000_600_000,
		timeout_s: 600,
		urgent: false,
		status: "open",
		delivered: false,
		questions: [
			{
				id: "q1",
				question: "Pick an environment",
				options: [{ label: "Alpha" }, { label: "Beta" }],
				multi_select: false,
				allow_other: false,
				secret: false,
			},
		],
	};
	const openRows = M.askQueueView({ asks: [ask], asks_open: 1 }).rows.filter(
		(row) => row.canAnswer,
	);
	const dockAnswers = [];
	const askDraftsLog = [];

	const renderBoth = (dockAnswer) =>
		h(
			"div",
			null,
			h(M.QuestionDock, {
				gate,
				gates: [gate],
				sessionId,
				answer: dockAnswer,
				onAnswer: (label, target) =>
					dockAnswers.push([label, target?.request_id]),
			}),
			h(M.AskBar, {
				sessionId,
				openRows,
				expanded: true,
				onSetExpanded: () => {},
				drafts: {},
				onDraftChange: (askId, next) => askDraftsLog.push({ askId, next }),
				onAnswer: async () => true,
			}),
		);

	// 1. Post-2xx / pre-SSE settle wait (`sending: false, refused: null`).
	const view = await mountDock(
		renderBoth({
			sending: false,
			refused: null,
			retryable: false,
			muted: false,
		}),
	);
	try {
		assert.equal(
			view.host.querySelector("[data-lo-question-dock] button[data-ask-option]")
				.disabled,
			true,
			"dock options are disabled during post-2xx settle wait",
		);
		composer.focus();
		await act(async () => {
			composer.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "1",
					bubbles: true,
					cancelable: true,
				}),
			);
			composer.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "2",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.equal(
			askDraftsLog.length,
			0,
			"AskBar must not claim 1/2 during post-2xx settle wait",
		);
		assert.equal(dockAnswers.length, 0);
		assert.equal(
			window.document.activeElement === composer,
			true,
			"focus stays in composer during settle wait",
		);

		// 2. Held / refused approval gate (`keepInteractive: false`).
		await view.rerender(
			renderBoth({
				sending: false,
				refused: "Transport failed",
				retryable: false,
				muted: false,
				keepInteractive: false,
			}),
		);
		composer.focus();
		await act(async () => {
			composer.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "1",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.equal(
			askDraftsLog.length,
			0,
			"AskBar must not claim 1/2 while blocking approval dock is held/refused",
		);
		assert.equal(
			window.document.activeElement === composer,
			true,
			"focus stays in composer while blocking dock is held/refused",
		);

		// 3. Once the dock is minimized, AskBar reclaims external digits.
		await act(async () => {
			view.host.querySelector("[data-lo-approval-minimize]").click();
		});
		composer.focus();
		await act(async () => {
			composer.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "1",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.equal(
			askDraftsLog.length,
			1,
			"AskBar reclaims digit once blocking dock is collapsed",
		);
	} finally {
		await view.unmount();
		unregister();
		composer.remove();
	}
});

test("QuestionDock DOM: paging retains focus inside side-pane option buttons and at chevron boundaries without stealing composer focus", async () => {
	// (a) Controlled queue inside `[data-side-session]`: stepping from a focused
	// option button keeps focus on the new card's option button so subsequent
	// ArrowRight/ArrowLeft/1/Escape all keep working.
	const sideSessionId = "sess-side-focus";
	const sideHost = window.document.createElement("div");
	sideHost.setAttribute("data-side-session", sideSessionId);
	const sideComposer = window.document.createElement("textarea");
	sideComposer.setAttribute("data-composer-input", sideSessionId);
	sideComposer.value = "";
	const sideMount = window.document.createElement("div");
	sideHost.append(sideMount, sideComposer);
	window.document.body.append(sideHost);
	const unregisterSide = M.registerComposerFocus(
		() => sideComposer.focus(),
		() => sideComposer,
		sideSessionId,
	);

	const g1 = makeGate({ request_id: "f-1", title: "bash", detail: "cmd 1" });
	const g2 = makeGate({ request_id: "f-2", title: "write", detail: "cmd 2" });
	const g3 = makeGate({ request_id: "f-3", title: "edit", detail: "cmd 3" });
	const sideAnswered = [];

	const ControlledQueue = ({ gates, sessionId, onAnswer }) => {
		const [selectedId, setSelectedId] = React.useState(gates[0].request_id);
		const current =
			gates.find((item) => item.request_id === selectedId) ?? gates[0];
		return h(M.QuestionDock, {
			gate: current,
			gates,
			selectedRequestId: current.request_id,
			onSelectRequestId: setSelectedId,
			totalCount: gates.length,
			sessionId,
			onAnswer,
		});
	};

	const sideRoot = createRoot(sideMount);
	try {
		await act(async () => {
			sideRoot.render(
				h(
					QueryClientProvider,
					{ client: queryClient },
					h(
						MemoryRouter,
						null,
						h(ControlledQueue, {
							gates: [g1, g2, g3],
							sessionId: sideSessionId,
							onAnswer: (label, target) =>
								sideAnswered.push([label, target?.request_id]),
						}),
					),
				),
			);
		});

		const firstDeny = sideMount.querySelectorAll("button[data-ask-option]")[1];
		firstDeny.focus();
		assert.equal(window.document.activeElement === firstDeny, true);

		// Step 1/3 -> 2/3 via ArrowRight on the focused option button.
		await act(async () => {
			window.document.activeElement.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "ArrowRight",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.equal(
			sideMount.querySelector("[data-lo-approval-counter]")?.textContent,
			"2 / 3",
		);
		const sectionAfter1 = sideMount.querySelector("section");
		const secondOptions = sideMount.querySelectorAll("button[data-ask-option]");
		assert.equal(
			sectionAfter1.contains(window.document.activeElement),
			true,
			"focus stays inside side-pane card after ArrowRight from option button",
		);
		assert.equal(
			window.document.activeElement === secondOptions[1],
			true,
			"focus lands on matching option index on new card",
		);

		// Second ArrowRight advances 2/3 -> 3/3 (proving focus did not drop to BODY).
		await act(async () => {
			window.document.activeElement.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "ArrowRight",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.equal(
			sideMount.querySelector("[data-lo-approval-counter]")?.textContent,
			"3 / 3",
		);

		// ArrowLeft returns 3/3 -> 2/3, then "1" approves f-2, then Escape collapses.
		await act(async () => {
			window.document.activeElement.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "ArrowLeft",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.equal(
			sideMount.querySelector("[data-lo-approval-counter]")?.textContent,
			"2 / 3",
		);
		await act(async () => {
			window.document.activeElement.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "1",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.deepEqual(sideAnswered, [["Approve", "f-2"]]);

		await act(async () => {
			window.document.activeElement.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.ok(
			sideMount.querySelector('[data-lo-approval-card="collapsed"]'),
			"Escape still collapses after keyboard paging in side pane",
		);
		assert.equal(window.document.activeElement === sideComposer, true);
	} finally {
		await act(async () => sideRoot.unmount());
		unregisterSide();
		sideHost.remove();
	}

	// (b) Boundary chevron clicks move focus to the enabled sibling chevron so
	// Escape still collapses; paging from empty composer never steals focus.
	const mainSessionId = "sess-boundary-focus";
	const mainComposer = window.document.createElement("textarea");
	mainComposer.setAttribute("data-composer-input", mainSessionId);
	mainComposer.value = "";
	window.document.body.append(mainComposer);
	const unregisterMain = M.registerComposerFocus(
		() => mainComposer.focus(),
		() => mainComposer,
		mainSessionId,
	);
	const view = await mountDock(
		h(ControlledQueue, {
			gates: [g1, g2],
			sessionId: mainSessionId,
			onAnswer: () => {},
		}),
	);
	try {
		// Focus Next chevron at 1/2 and click onto boundary 2/2.
		const nextBtn = view.host.querySelector("[data-lo-approval-next]");
		const prevBtn = view.host.querySelector("[data-lo-approval-prev]");
		nextBtn.focus();
		await act(async () => nextBtn.click());
		assert.equal(
			view.host.querySelector("[data-lo-approval-counter]")?.textContent,
			"2 / 2",
		);
		assert.equal(nextBtn.disabled, true);
		assert.equal(
			window.document.activeElement === prevBtn,
			true,
			"boundary Next click shifts focus to enabled Prev chevron inside dock",
		);
		await act(async () => {
			window.document.activeElement.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.ok(
			view.host.querySelector('[data-lo-approval-card="collapsed"]'),
			"Escape collapses card after boundary Next click",
		);
		assert.equal(window.document.activeElement === mainComposer, true);

		// Re-expand (still at 2/2), focus Prev chevron and click onto boundary 1/2.
		await act(async () => {
			view.host.querySelector("[data-lo-approval-expand]").click();
		});
		const prevBtn2 = view.host.querySelector("[data-lo-approval-prev]");
		const nextBtn2 = view.host.querySelector("[data-lo-approval-next]");
		prevBtn2.focus();
		await act(async () => prevBtn2.click());
		assert.equal(
			view.host.querySelector("[data-lo-approval-counter]")?.textContent,
			"1 / 2",
		);
		assert.equal(prevBtn2.disabled, true);
		assert.equal(
			window.document.activeElement === nextBtn2,
			true,
			"boundary Prev click shifts focus to enabled Next chevron inside dock",
		);
		await act(async () => {
			window.document.activeElement.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.ok(
			view.host.querySelector('[data-lo-approval-card="collapsed"]'),
			"Escape collapses card after boundary Prev click",
		);

		// Re-expand and page from empty paired composer: zero focus theft.
		await act(async () => {
			view.host.querySelector("[data-lo-approval-expand]").click();
		});
		mainComposer.focus();
		await act(async () => {
			mainComposer.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "ArrowRight",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.equal(
			view.host.querySelector("[data-lo-approval-counter]")?.textContent,
			"2 / 2",
		);
		assert.equal(
			window.document.activeElement === mainComposer,
			true,
			"paging from composer must never steal focus",
		);
	} finally {
		await view.unmount();
		unregisterMain();
		mainComposer.remove();
	}
});

test("QuestionDock + runApprovalBatchAnswer DOM: retrying batch after 422 clears refusal on start and holds settled state on sent", async () => {
	const g1 = makeGate({ request_id: "br-1", title: "bash", detail: "step 1" });
	const g2 = makeGate({ request_id: "br-2", title: "bash", detail: "step 2" });
	const g3 = makeGate({ request_id: "br-3", title: "bash", detail: "step 3" });
	const g4 = makeGate({ request_id: "br-4", title: "bash", detail: "late 4" });
	const lock = M.createSendLock();
	let sendImpl;
	let consumedDraftCount = 0;
	let setExternalGates;

	const BatchHarness = () => {
		const [gates, setGates] = React.useState([g1, g2, g3]);
		setExternalGates = setGates;
		const [cursor, setCursor] = React.useState({
			index: 0,
			requestId: g1.request_id,
		});
		const [admitting, setAdmitting] = React.useState(false);
		const [batchStatus, setBatchStatus] = React.useState(null);
		const [answerState, setAnswerState] = React.useState(null);

		const activeIndex = M.resolveApprovalIndex(gates, cursor);
		const activeGate = gates[activeIndex] ?? gates[0];
		const activeKey = M.gateKeyOf(activeGate);

		return h(M.QuestionDock, {
			gate: activeGate,
			gates,
			selectedRequestId: activeGate.request_id,
			onSelectRequestId: (requestId) => {
				const idx = gates.findIndex((item) => item.request_id === requestId);
				setCursor({ index: idx >= 0 ? idx : 0, requestId });
			},
			totalCount: gates.length,
			answering: admitting,
			batchStatus,
			answer: M.answerForGateKey(answerState, activeKey),
			onAnswer: () => {},
			onBatchAnswer: (verdict, list) =>
				void M.runApprovalBatchAnswer(
					{
						gates: list,
						activeGateKey: activeKey,
						sessionId: "sess-batch-retry",
						epoch: "epoch-1",
						verdict,
						lock,
						fallbackErrorMessage: "Request failed.",
						onStart: () => setAdmitting(true),
						onFinish: () => setAdmitting(false),
						setAnswerState,
						setBatchStatus,
						onSelectFailedGate: setCursor,
						onSent: () => {
							consumedDraftCount += 1;
						},
					},
					(req) => sendImpl(req),
				),
		});
	};

	const view = await mountDock(h(BatchHarness));
	try {
		// 1. First batch stops on br-2 with 422 still_pending.
		sendImpl = async (req) => {
			if (req.requestId === "br-2") {
				throw new M.DesktopControlError(
					422,
					"Review changes before approving.",
					undefined,
					"approval_detail_review_required",
					undefined,
					{ still_pending: true },
				);
			}
		};
		await act(async () => {
			view.host.querySelector("[data-lo-approval-approve-all]").click();
		});
		assert.equal(
			view.host.querySelector("[data-lo-approval-counter]")?.textContent,
			"2 / 3",
		);
		assert.ok(
			view.host
				.querySelector("[data-lo-approval-refusal]")
				?.textContent.includes("Review changes before approving."),
		);
		assert.equal(
			view.host.querySelector("[data-lo-approval-approve-all]").disabled,
			false,
			"422 still_pending keeps bulk retry interactive",
		);

		// 2. Simulate SSE removing settled br-1 -> queue is [br-2, br-3], refusal still on br-2.
		await act(async () => setExternalGates([g2, g3]));
		assert.ok(
			view.host.querySelector("[data-lo-approval-refusal]"),
			"refusal still visible on br-2 before retry",
		);

		// 3. Retry Approve all (2) and suspend mid-flight: stale refusal MUST clear immediately!
		let releaseRetry;
		const retryGate = new Promise((resolve) => {
			releaseRetry = resolve;
		});
		sendImpl = async (req) => {
			if (req.requestId === "br-2") await retryGate;
		};
		await act(async () => {
			view.host.querySelector("[data-lo-approval-approve-all]").click();
		});
		assert.equal(
			view.host.querySelector("[data-lo-approval-refusal]"),
			null,
			"stale 422 refusal clears immediately on retry batch start",
		);
		assert.ok(
			view.host
				.querySelector("[data-lo-approval-status]")
				?.textContent.includes("Approving 0 of 2…"),
		);

		// 4. Complete retry batch -> sent: refusal stays cleared and settled gates hold disabled until SSE.
		await act(async () => {
			releaseRetry();
			await Promise.resolve();
		});
		assert.equal(
			view.host.querySelector("[data-lo-approval-refusal]"),
			null,
			"refusal stays cleared after retry batch succeeds",
		);
		assert.equal(consumedDraftCount, 1);
		assert.equal(
			view.host.querySelector("button[data-ask-option]").disabled,
			true,
			"settled gate holds options disabled awaiting SSE removal",
		);
		assert.equal(
			view.host.querySelector("[data-lo-approval-approve-all]").disabled,
			true,
			"bulk controls stay disabled on settled batch awaiting SSE removal",
		);

		// 5. A newly arriving gate br-4 (outside the settled batch) is immediately interactive!
		await act(async () => setExternalGates([g4]));
		assert.equal(
			view.host.querySelector("button[data-ask-option]").disabled,
			false,
			"late-arriving gate is unaffected by previous settled batch hold",
		);
	} finally {
		await view.unmount();
	}
});

test("QuestionDock DOM: held/refused gate still allows paging via chevrons and ArrowLeft/ArrowRight to answer sibling gate", async () => {
	const sessionId = "sess-held-paging";
	const composer = window.document.createElement("textarea");
	composer.setAttribute("data-composer-input", sessionId);
	composer.value = "";
	window.document.body.append(composer);
	const unregister = M.registerComposerFocus(
		() => composer.focus(),
		() => composer,
		sessionId,
	);

	const g1 = makeGate({ request_id: "h-1", title: "bash", detail: "held 1" });
	const g2 = makeGate({ request_id: "h-2", title: "write", detail: "live 2" });
	const answered = [];
	const heldState = {
		key: M.gateKeyOf(g1),
		sending: false,
		refused: "Transport failed",
		retryable: false,
		muted: false,
		keepInteractive: false,
	};

	const HeldQueueHarness = ({ answering = false }) => {
		const [selectedId, setSelectedId] = React.useState(g1.request_id);
		const gates = [g1, g2];
		const current =
			gates.find((item) => item.request_id === selectedId) ?? gates[0];
		return h(M.QuestionDock, {
			gate: current,
			gates,
			selectedRequestId: current.request_id,
			onSelectRequestId: setSelectedId,
			totalCount: 2,
			sessionId,
			answering,
			answer: M.answerForGateKey(heldState, M.gateKeyOf(current)),
			onAnswer: (label, target) => answered.push([label, target?.request_id]),
		});
	};

	const view = await mountDock(h(HeldQueueHarness));
	try {
		// On held card #1: options are disabled, refusal is shown, yet Next chevron is enabled.
		assert.equal(
			view.host.querySelector("[data-lo-approval-counter]")?.textContent,
			"1 / 2",
		);
		assert.equal(
			view.host.querySelector("button[data-ask-option]").disabled,
			true,
		);
		assert.equal(
			view.host.querySelector("[data-lo-approval-refusal]")?.textContent,
			"Transport failed",
		);
		assert.equal(
			view.host.querySelector("[data-lo-approval-next]").disabled,
			false,
			"Next chevron stays enabled on a held/refused gate",
		);

		// Digit "1" from composer does NOT answer the held card, while ArrowRight pages to #2.
		composer.focus();
		await act(async () => {
			composer.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "1",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.equal(answered.length, 0, "held card rejects digit 1");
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
			"2 / 2",
		);
		assert.equal(
			view.host.querySelector("button[data-ask-option]").disabled,
			false,
			"sibling card #2 is immediately interactive",
		);
		assert.equal(view.host.querySelector("[data-lo-approval-refusal]"), null);

		// Press "1" from composer to approve card #2.
		await act(async () => {
			composer.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "1",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.deepEqual(answered, [["Approve", "h-2"]]);

		// Click Prev back to held #1, focus section, press ArrowRight -> #2, click Deny.
		await act(async () => {
			view.host.querySelector("[data-lo-approval-prev]").click();
		});
		assert.equal(
			view.host.querySelector("[data-lo-approval-counter]")?.textContent,
			"1 / 2",
		);
		const section = view.host.querySelector("section");
		section.focus();
		await act(async () => {
			section.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "ArrowRight",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		assert.equal(
			view.host.querySelector("[data-lo-approval-counter]")?.textContent,
			"2 / 2",
		);
		await act(async () => {
			view.host.querySelectorAll("button[data-ask-option]")[1].click();
		});
		assert.deepEqual(answered, [
			["Approve", "h-2"],
			["Deny", "h-2"],
		]);

		// Negative control: while actively sending (`answering: true`), chevrons disable.
		await view.rerender(h(HeldQueueHarness, { answering: true }));
		assert.equal(
			view.host.querySelector("[data-lo-approval-prev]").disabled,
			true,
			"Prev chevron disables while sending",
		);
	} finally {
		await view.unmount();
		unregister();
		composer.remove();
	}
});
