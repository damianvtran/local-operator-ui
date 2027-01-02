/**
 * Regression & contract suite for Slice 5:
 * - Pure multi-ask stepper model (`ask-bar-model.ts`).
 * - Above-composer sequential `<AskBar>` (`ask-bar.tsx`) sharing `AskQuestionField`
 *   controls with Fleet `<AskDrawer>`:
 *   - Multi-ask FIFO flattening, `← 1/N →` navigation preserving drafts & ephemeral secrets.
 *   - Single-select `200ms` auto-advance (cancelled on quick nav/re-pick, disabled on
 *     `Other`, NEVER auto-submitting on final step).
 *   - Multi-select additive checkboxes (no auto-advance), free-text `Enter` advance/submit.
 *   - Atomic per-ask FIFO `"Submit all (K)"` / `"Submit N answered"` with partial failure
 *     retaining failed ask draft + ephemeral secret + error and jumping to failed step.
 *   - `features.ask_dismiss` gating, external `AskCommandRow`, borderless `bg-surface` / `data-glass-panel="subtle"` surface contract.
 *   - 180ms CSS Grid minimize (`grid-template-rows: 1fr` -> `0fr`) & minimized 1-line strip.
 * - `useAskOpenPolicy` auto-expand on new ask ID set + stay minimized for same set
 *   (including across remount) without stealing composer focus.
 * - Composer-safe keyboard scoping (never steals keys typed in composer `<textarea>`)
 *   and `panel.ask` shortcut routing (AskBar in active session with open asks vs Fleet Asks).
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", {
	url: "http://localhost/#/chat",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.HTMLButtonElement = dom.window.HTMLButtonElement;
globalThis.HTMLInputElement = dom.window.HTMLInputElement;
globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
globalThis.Element = dom.window.Element;
globalThis.Node = dom.window.Node;
globalThis.Event = dom.window.Event;
globalThis.KeyboardEvent = dom.window.KeyboardEvent;
globalThis.MouseEvent = dom.window.MouseEvent;
globalThis.FocusEvent = dom.window.FocusEvent;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

const { act, createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");

const storageMap = new Map();
globalThis.localStorage = {
	getItem: (key) => storageMap.get(key) ?? null,
	setItem: (key, value) => storageMap.set(key, value),
	removeItem: (key) => storageMap.delete(key),
};
Object.defineProperty(dom.window, "localStorage", {
	configurable: true,
	value: globalThis.localStorage,
});

after(() => dom.window.close());

// Keep account/network reads out of this DOM rig. Only stub the probe inputs
// to the mic, not the recorder, waveform, draft or keyboard handlers.
const SPEECH_FIXTURE =
	/^ask-speech-fixture$|^@shared\/hooks\/use-credentials$|^@features\/voice\/use-voice-status$/;
const ANY_PATH = /.*/;
const bundle = await build({
	plugins: [
		{
			name: "ask-speech",
			setup(plugin) {
				plugin.onResolve({ filter: SPEECH_FIXTURE }, ({ path, importer }) => {
					if (
						path !== "ask-speech-fixture" &&
						!importer.endsWith("ask-dictation.tsx")
					)
						return;
					return { path: "eligibility", namespace: "ask-speech" };
				});
				plugin.onLoad({ filter: ANY_PATH, namespace: "ask-speech" }, () => ({
					contents: `
					export const eligibility = { canUseRadientSpeech: true, speechBlock: "sign-in" };
					export const useRadientCredentialProbe = () => eligibility;
					export const useVoiceCapability = () => true;
				`,
				}));
			},
		},
	],
	stdin: {
		contents: `
			export {
				ASK_BAR_AUTO_ADVANCE_MS,
				COMPOSER_ASK_DIGIT_HOLD_ATTR,
				answeredStepCount,
				askBarClaimsExternalDigitKey,
				buildAskSteps,
				clampStepIndex,
				completeAsksInQueue,
				findFirstSecretStepIndex,
				findStepIndexForAsk,
				isEditableEventTarget,
				openAskIds,
				openAskSetKey,
				resolveAskBarPrimaryCta,
				stepIsAnswered,
				nextUnansweredStepIndex,
			} from "./src/renderer/src/features/chat/components/asks/ask-bar-model";
			export { AskBar } from "./src/renderer/src/features/chat/components/asks/ask-bar";
			export { isAskBrowserCanvas, openAskBrowserHandoff } from "./src/renderer/src/features/chat/ask-browser-handoff";
			export { useCanvasStore } from "@shared/store/canvas-store";
			export { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
			export { setDiscoveredBackendUrl } from "@shared/config/api-config";
			export { AskPanel } from "./src/renderer/src/features/chat/components/asks/ask-panel";
			export { TranscriptionApi } from "@shared/api/local-operator/transcription-api";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			export { useVoiceStore } from "@features/voice/voice-store";
			export { isDictationActive } from "@shared/hooks/use-speech-to-text-manager";
			export { MIN_DICTATION_CLIP_MS } from "@shared/hooks/use-draft-dictation";
			export { ASK_ANSWER_MAX_CHARS } from "./src/renderer/src/features/chat/ask-queue";
			export { eligibility } from "ask-speech-fixture";
			export { askQueueView } from "./src/renderer/src/features/chat/ask-queue";
			export { resolveSessionAskFrame } from "./src/renderer/src/features/chat/session-asks";
			export {
				askBarMinimized,
				createAskBarMinimizedMemory,
				decideAskBarAutoExpand,
			} from "./src/renderer/src/features/chat/ask-open-policy";
			export { useAskOpenPolicy } from "./src/renderer/src/features/chat/use-ask-open-policy";
			export { registerComposerFocus } from "./src/renderer/src/features/chat/composer-field";
			export { runWorkspacePanelAction } from "./src/renderer/src/shared/keymap/workspace-panel-actions";
			export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";
			export {
				clearRegisteredCatalogues,
				registerCatalogue,
				setLocale,
			} from "./src/renderer/src/shared/i18n";
		`,
		loader: "tsx",
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"react/jsx-dev-runtime",
	],
	banner: {
		js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
	},
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	loader: { ".css": "empty" },
	define: { "import.meta.env": "{}" },
	write: false,
	logLevel: "silent",
});

const outPath = new URL(
	`./_ask-bar-stepper-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(outPath, bundle.outputFiles[0].text);
let mod;
try {
	mod = await import(outPath.href);
} finally {
	await unlink(outPath).catch(() => {});
}

const {
	ASK_BAR_AUTO_ADVANCE_MS,
	AskBar,
	COMPOSER_ASK_DIGIT_HOLD_ATTR,
	askBarClaimsExternalDigitKey,
	askBarMinimized,
	askQueueView,
	buildAskSteps,
	completeAsksInQueue,
	createAskBarMinimizedMemory,
	decideAskBarAutoExpand,
	isEditableEventTarget,
	nextUnansweredStepIndex,
	openAskSetKey,
	registerCatalogue,
	registerComposerFocus,
	resolveAskBarPrimaryCta,
	runWorkspacePanelAction,
	setLocale,
	stepIsAnswered,
	useAskOpenPolicy,
	useUiPreferencesStore,
} = mod;

// Register real English catalogues used by AskBar and ask policy.
for (const file of [
	"src/i18n/catalogues/en/ui.chat.ask_bar.json",
	"src/i18n/catalogues/en/ui.chat.canonical.json",
	"src/i18n/catalogues/en/ui.canvas.json",
	"src/i18n/catalogues/en/ui.chat.composer.json",
	"src/i18n/catalogues/en/ui.chat.composer_media.json",
	"src/i18n/catalogues/en/ui.chat.ask_panel.json",
	"src/i18n/catalogues/en/ui.chat.ask_command.json",
	"src/i18n/catalogues/en/ui.chat.ask_queue.json",
	"src/i18n/catalogues/en/ui.chat.asks.json",
	"src/i18n/catalogues/en/ui.common.actions.json",
]) {
	const raw = JSON.parse(readFileSync(file, "utf8"));
	registerCatalogue("en", raw);
}
setLocale("en");

const RE_SHADOW_OVERLAY = /\bshadow-overlay\b/;
const RE_BORDER_UTILITY = /(?:^|\s)border(?:-[a-z0-9[\]-]+)?(?:\s|$)/;
const RE_ASK_DRAWER_MOUNT = /<AskDrawer\b/;
const RE_ASK_BAR_MOUNT = /<AskBar\b/;
const RE_ASK_BAR_COMPACT_WRAPPER =
	/"w-full shrink-0 pt-2 \[@media\(max-height:760px\)\]:pt-1"[\s\S]{0,120}<AskBar\b/;
const RE_BACKEND_REJECTED = /Backend rejected token/;
const RE_FIRST_QUESTION = /First question/;

function counterText(host) {
	return (
		host
			.querySelector("[data-lo-ask-bar-counter]")
			?.firstChild?.textContent?.trim() ?? ""
	);
}

const TS = 1_760_000_000_000;

function makeAsk(id, questions, extra = {}) {
	return {
		ask_id: id,
		created_at: TS,
		expires_at: TS + 600_000,
		timeout_s: 600,
		urgent: false,
		status: "open",
		delivered: false,
		questions,
		...extra,
	};
}

function makeOpenRows(asks) {
	return askQueueView({ asks, asks_open: asks.length }).rows.filter(
		(row) => row.canAnswer,
	);
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function mount(element) {
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	act(() => {
		root.render(element);
	});
	return {
		host,
		rerender(next) {
			act(() => {
				root.render(next);
			});
		},
		unmount() {
			act(() => {
				root.unmount();
			});
			host.remove();
		},
	};
}

function clickEl(el) {
	act(() => {
		el.dispatchEvent(
			new MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
}

function keyDown(el, key, extra = {}) {
	const event = new KeyboardEvent("keydown", {
		key,
		bubbles: true,
		cancelable: true,
		...extra,
	});
	act(() => {
		el.dispatchEvent(event);
	});
	return event;
}

function setInputValue(input, value) {
	const proto =
		input.tagName === "TEXTAREA"
			? HTMLTextAreaElement.prototype
			: HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
	act(() => {
		setter?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
		input.dispatchEvent(new Event("change", { bubbles: true }));
	});
}

beforeEach(() => {
	storageMap.clear();
	askBarMinimized.clear();
	useUiPreferencesStore.setState({
		isAskDrawerOpen: false,
		askDrawerScope: "fleet",
		isRightCanvasOpen: false,
		askBarModeBySession: {},
		askBarFocusIntent: null,
		rightSlotRoute: { mounted: false, session: false, sessionOpenAsks: 0 },
	});
});

/* The recorder deliberately queues stop separately from the request. A sync
 * onstop fake would miss an Enter or an ask switch in that real browser gap. */
function mountDictation(t, asks, { panel = false, allowed = true } = {}) {
	const client = new mod.QueryClient({
		defaultOptions: { queries: { gcTime: 0 } },
	});
	const props = {
		sessionId: "ask-mic-test",
		expanded: true,
		view: askQueueView({ asks, asks_open: asks.length }),
		openRows: makeOpenRows(asks),
		nowMs: TS,
		onSetExpanded: t.mock.fn(),
		onAnswer: t.mock.fn(),
		onDecline: t.mock.fn(),
	};
	function Harness() {
		const [drafts, setDrafts] = useState({});
		return createElement(
			mod.QueryClientProvider,
			{ client },
			createElement(panel ? mod.AskPanel : AskBar, {
				...props,
				drafts,
				onDraftChange: (askId, next) =>
					setDrafts((cur) => ({ ...cur, [askId]: next })),
			}),
		);
	}
	const requests = [];
	const grants = [];
	const stops = [];
	let now = performance.now();
	t.mock.method(performance, "now", () => now);
	t.mock.method(
		dom.window.HTMLCanvasElement.prototype,
		"getContext",
		() => null,
	);
	t.mock.method(
		mod.TranscriptionApi,
		"createTranscriptionWithRetry",
		(_url, { file }, { signal }) => {
			const response = Promise.withResolvers();
			requests.push({ response, signal, file });
			return response.promise;
		},
	);
	const oldMedia = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
	const oldRecorder = globalThis.MediaRecorder;
	Object.defineProperty(navigator, "mediaDevices", {
		configurable: true,
		value: {
			getUserMedia() {
				const grant = Promise.withResolvers();
				grants.push(grant);
				return grant.promise;
			},
		},
	});
	globalThis.MediaRecorder = class {
		constructor(stream) {
			this.stream = stream;
		}
		start() {
			this.state = "recording";
		}
		stop() {
			assert.equal(this.state, "recording");
			this.state = "inactive";
			const queued = this.onstop;
			stops.push(() => {
				this.ondataavailable({ data: new Blob(["spoken words"]) });
				queued?.();
			});
		}
	};
	mod.eligibility.canUseRadientSpeech = allowed;
	const voice = mod.useVoiceStore.getState();
	const view = mount(createElement(Harness));
	if (panel) view.host.setAttribute("data-lo-ask-list", "");
	t.after(() => {
		view.unmount();
		client.clear();
		mod.eligibility.canUseRadientSpeech = true;
		mod.useVoiceStore.setState(voice, true);
		if (oldMedia) Object.defineProperty(navigator, "mediaDevices", oldMedia);
		else Reflect.deleteProperty(navigator, "mediaDevices");
		if (oldRecorder) globalThis.MediaRecorder = oldRecorder;
		else Reflect.deleteProperty(globalThis, "MediaRecorder");
	});
	const find = (selector) => view.host.querySelector(selector);
	return {
		find,
		host: view.host,
		grants,
		requests,
		props,
		field: () => find("textarea[data-ask-other]"),
		mic: () => find("[data-ask-recording-start]"),
		rerender(changes) {
			Object.assign(props, changes);
			view.rerender(createElement(Harness));
		},
		async grant() {
			const track = { stop: t.mock.fn() };
			await act(async () =>
				grants.shift().resolve({ getTracks: () => [track] }),
			);
			now += mod.MIN_DICTATION_CLIP_MS + 1;
			return track.stop.mock;
		},
		flushStop: async () => {
			await act(async () => {
				stops.shift()();
				await Promise.resolve();
				await Promise.resolve();
			});
		},
		transcript: async (text) => {
			await act(async () =>
				requests.at(-1).response.resolve({ result: { text } }),
			);
		},
	};
}

const note = { id: "note", question: "What should change?" };
const other = { ...note, options: [{ label: "Nothing" }] };

test("Other: only fresh Enter after a transcript commits the editable typed + dictated answer", async (t) => {
	const rig = mountDictation(t, [makeAsk("one", [other])]);
	clickEl(rig.find("[data-ask-option-other]"));
	const field = rig.field();
	setInputValue(field, "Keep");
	clickEl(rig.mic());
	assert.equal(document.activeElement, field);
	assert.ok(rig.find("[data-preparing-lane]"));
	assert.equal(rig.find("[data-lo-ask-bar-primary]").disabled, true);
	assert.equal(keyDown(field, "Enter").defaultPrevented, true);
	const stopped = await rig.grant();
	const indicator = rig.find("[data-recording-indicator]");
	assert.ok(indicator.querySelector("canvas"));
	assert.ok(indicator.textContent.includes("inserts"));
	assert.ok(indicator.textContent.includes("cancels"));
	assert.ok(!indicator.textContent.includes("sends now"));
	keyDown(field, "Enter", { isComposing: true });
	keyDown(field, "Enter", { repeat: true });
	assert.ok(rig.find("[data-recording-indicator]"));
	keyDown(field, "Enter");
	keyDown(field, "Enter"); // stop queued, transcription has not even started
	assert.equal(rig.requests.length, 0);
	await rig.flushStop();
	assert.equal(stopped.callCount(), 1);
	assert.equal(rig.requests[0].file.type, "audio/webm");
	keyDown(field, "Enter");
	setInputValue(field, "Keep this");
	await rig.transcript("version");
	assert.equal(field.value, "Keep this version");
	assert.equal(field.selectionStart, field.value.length);
	keyDown(field, "Enter", { repeat: true });
	setInputValue(field, `${field.value}\n`);
	clickEl(rig.mic());
	await rig.grant();
	clickEl(rig.find('button[aria-label="Confirm recording"]'));
	await rig.flushStop();
	await rig.transcript("Add tests");
	assert.equal(field.value, "Keep this version\nAdd tests");
	assert.equal(document.activeElement, field);
	assert.equal(rig.props.onAnswer.mock.callCount(), 0);
	setInputValue(field, `${field.value}.`);
	await act(async () => {
		keyDown(field, "Enter");
	});
	assert.deepEqual(
		rig.props.onAnswer.mock.calls.map((call) => call.arguments),
		[["one", { note: ["Keep this version\nAdd tests."] }]],
	);
});

test("AskBar cancels preparation, live audio and pending results without collapsing or changing steps", async (t) => {
	const rig = mountDictation(t, [
		makeAsk("one", [note]),
		makeAsk("two", [note]),
	]);
	setInputValue(rig.field(), "Draft");
	clickEl(rig.mic());
	keyDown(rig.field(), "Escape");
	assert.equal(
		(await rig.grant()).callCount(),
		1,
		"grant arriving after cancellation released",
	);
	clickEl(rig.mic());
	const cancelled = await rig.grant();
	keyDown(rig.field(), "Escape");
	assert.equal(cancelled.callCount(), 1);
	await rig.flushStop();
	assert.equal(mod.isDictationActive(), false);
	assert.equal(rig.props.onSetExpanded.mock.callCount(), 0);
	assert.equal(rig.field().value, "Draft");
	clickEl(rig.mic());
	const stopped = await rig.grant();
	keyDown(rig.field(), "Enter");
	clickEl(rig.find("[data-lo-ask-bar-next]"));
	await rig.flushStop();
	assert.equal(stopped.callCount(), 1);
	assert.equal(
		rig.requests.length,
		0,
		"a discarded queued stop never transcribes",
	);
	assert.equal(rig.field().value, "");
	clickEl(rig.mic());
	await rig.grant();
	keyDown(rig.field(), "Enter");
	await rig.flushStop();
	clickEl(rig.find("[data-lo-ask-bar-prev]"));
	assert.equal(rig.requests[0].signal.aborted, true);
	await rig.transcript("Stale");
	assert.equal(rig.field().value, "Draft");
	clickEl(rig.find("[data-lo-ask-bar-next]"));
	assert.equal(rig.field().value, "");
});

test("Minimize discards the live take; Enter belongs to Expand, not the mounted draft", async (t) => {
	const rig = mountDictation(t, [makeAsk("one", [other])]);
	clickEl(rig.find("[data-ask-option-other]"));
	setInputValue(rig.field(), "Typed");
	clickEl(rig.mic());
	const stopped = await rig.grant();
	clickEl(rig.find("[data-lo-ask-bar-minimize]"));
	const [expanded] = rig.props.onSetExpanded.mock.calls[0].arguments;
	assert.equal(expanded, false);
	rig.rerender({ expanded });
	assert.equal(stopped.callCount(), 1);
	assert.equal(mod.isDictationActive(), false);
	assert.equal(rig.find("[data-ask-dictation]"), null);
	assert.equal(rig.mic().disabled, true);
	const expand = rig.find("[data-lo-ask-bar-expand]");
	expand.focus();
	assert.equal(keyDown(expand, "Enter").defaultPrevented, false);
	assert.equal(document.activeElement, expand);
	await rig.flushStop();
	assert.equal(rig.requests.length, 0);
	assert.equal(rig.props.onAnswer.mock.callCount(), 0);
	rig.rerender({ expanded: true });
	assert.equal(rig.field().value, "Typed");
	assert.equal(rig.mic().disabled, false);
});

test("Controlled collapse invalidates permission, a queued stop and a late transcript across re-expansion", async (t) => {
	const rig = mountDictation(t, [makeAsk("one", [note])]);
	setInputValue(rig.field(), "Original");
	clickEl(rig.mic());
	rig.rerender({ expanded: false });
	assert.equal(mod.isDictationActive(), false);
	rig.rerender({ expanded: true });
	clickEl(rig.mic());
	assert.equal((await rig.grant()).callCount(), 1, "stale grant released");
	const stopped = await rig.grant();
	keyDown(rig.field(), "Enter");
	rig.rerender({ expanded: false });
	assert.equal(stopped.callCount(), 1);
	rig.rerender({ expanded: true });
	await rig.flushStop();
	assert.equal(rig.requests.length, 0);
	clickEl(rig.mic());
	await rig.grant();
	keyDown(rig.field(), "Enter");
	await rig.flushStop();
	rig.rerender({ expanded: false });
	assert.equal(rig.requests[0].signal.aborted, true);
	rig.rerender({ expanded: true });
	await rig.transcript("Must not appear");
	assert.equal(rig.field().value, "Original");
	assert.equal(rig.props.onAnswer.mock.callCount(), 0);
});

test("Mounted Ask surfaces stop recording when covered or switched to Updates", async (t) => {
	const rig = mountDictation(t, [makeAsk("one", [note])], { panel: true });
	for (const attr of ["inert", "class"]) {
		clickEl(rig.mic());
		const stopped = await rig.grant();
		await act(async () =>
			rig.host.setAttribute(attr, attr === "class" ? "hidden" : ""),
		);
		assert.equal(stopped.callCount(), 1);
		assert.equal(mod.isDictationActive(), false);
		await rig.flushStop();
		rig.host.removeAttribute(attr);
	}
	assert.equal(rig.requests.length, 0);
});

test("Recording re-reveals its lane on a scrollport resize, not a draft render", async (t) => {
	const original = globalThis.ResizeObserver;
	const observers = new Map();
	globalThis.ResizeObserver = class {
		constructor(callback) {
			this.callback = callback;
		}
		observe(node) {
			observers.set(node, this.callback);
		}
		disconnect() {
			for (const [node, callback] of observers) {
				if (callback === this.callback) observers.delete(node);
			}
		}
	};
	t.after(() => {
		globalThis.ResizeObserver = original;
	});
	const rig = mountDictation(t, [makeAsk("one", [note])]);
	const body = rig.find("[data-lo-ask-bar-body]");
	clickEl(rig.mic());
	await rig.grant();
	const lane = rig.find("[data-ask-dictation]");
	lane.scrollIntoView = t.mock.fn();
	setInputValue(rig.field(), "Typing");
	assert.equal(lane.scrollIntoView.mock.callCount(), 0);
	observers.get(body)();
	assert.deepEqual(lane.scrollIntoView.mock.calls[0].arguments, [
		{ block: "nearest" },
	]);
	keyDown(rig.field(), "Escape");
	assert.equal(observers.has(body), false);
});

test("Only writable, speech-eligible, non-secret answers accept a take; losing eligibility aborts it", async (t) => {
	const rig = mountDictation(
		t,
		[makeAsk("one", [note, { id: "code", question: "Code?", secret: true }])],
		{ allowed: false },
	);
	assert.equal(rig.mic().disabled, true);
	mod.eligibility.canUseRadientSpeech = true;
	act(() => mod.useVoiceStore.setState({ active: { session_id: "other" } }));
	assert.equal(rig.mic().disabled, true);
	act(() => mod.useVoiceStore.setState({ rig: { paused: true } }));
	assert.equal(rig.mic().disabled, false);
	clickEl(rig.mic());
	await rig.grant();
	keyDown(rig.field(), "Enter");
	await rig.flushStop();
	rig.rerender({ answering: true });
	assert.equal(rig.requests[0].signal.aborted, true);
	await rig.transcript("Discarded");
	assert.equal(rig.mic().disabled, true);
	assert.equal(rig.field().value, "");
	rig.rerender({ answering: false });
	setInputValue(rig.field(), "a".repeat(mod.ASK_ANSWER_MAX_CHARS - 4));
	clickEl(rig.mic());
	await rig.grant();
	keyDown(rig.field(), "Enter");
	await rig.flushStop();
	await rig.transcript("more than fits");
	assert.equal(rig.field().value.length, mod.ASK_ANSWER_MAX_CHARS);
	assert.equal(rig.mic().disabled, true);
	keyDown(rig.field(), "Enter");
	assert.ok(rig.find("[data-ask-secret]"));
	assert.equal(rig.mic(), null);
	assert.equal(rig.props.onAnswer.mock.callCount(), 0);
});

test("Fleet cards share capture through stop, but not their Enter or Send handlers", async (t) => {
	const rig = mountDictation(
		t,
		[makeAsk("one", [note]), makeAsk("two", [note])],
		{ panel: true },
	);
	const first = rig.find('[data-lo-ask-row="one"]');
	const second = rig.find('[data-lo-ask-row="two"]');
	const mic = (card) => card.querySelector("[data-ask-recording-start]");
	const field = (card) => card.querySelector("textarea[data-ask-other]");
	setInputValue(field(second), "Independent");
	// Both clicks in one batch also exercise the synchronous start guard.
	act(() => {
		mic(first).click();
		mic(second).click();
	});
	assert.equal(rig.grants.length, 1);
	assert.equal(mic(second).disabled, true);
	const stopped = await rig.grant();
	assert.equal(mic(second).disabled, true);
	keyDown(field(second), "Enter");
	assert.equal(rig.props.onAnswer.mock.calls[0].arguments[0].ask_id, "two");
	assert.equal(stopped.callCount(), 0, "other card's Enter cannot confirm");
	keyDown(field(first), "Enter");
	assert.equal(mic(second).disabled, true, "tracks are live until stop fires");
	await rig.flushStop();
	assert.equal(stopped.callCount(), 1);
	assert.equal(mod.isDictationActive(), false);
	assert.equal(mic(second).disabled, false);
	clickEl(mic(second));
	const next = await rig.grant();
	await rig.transcript("First take");
	assert.equal(field(first).value, "First take");
	assert.equal(field(second).value, "Independent");
	assert.equal(mic(first).disabled, true);
	keyDown(field(second), "Escape");
	assert.equal(next.callCount(), 1);
	assert.equal(mic(first).disabled, false);
	assert.equal(rig.props.onAnswer.mock.callCount(), 1);
});

test("Fleet: dictating Other keeps the whole card unsent and preserves multi-select ticks", async (t) => {
	const rig = mountDictation(
		t,
		[
			makeAsk("one", [
				{ ...other, multi: true },
				{ ...note, id: "next" },
			]),
		],
		{ panel: true },
	);
	clickEl(rig.find("[data-ask-option]"));
	clickEl(rig.find("[data-ask-option-other]"));
	const next = rig.find('textarea[data-ask-other="next"]');
	setInputValue(next, "Later");
	setInputValue(rig.field(), "Something");
	clickEl(rig.mic());
	await rig.grant();
	keyDown(next, "Enter");
	await rig.flushStop();
	keyDown(next, "Enter");
	await rig.transcript("else");
	assert.equal(rig.props.onAnswer.mock.callCount(), 0);
	keyDown(rig.field(), "Enter");
	assert.deepEqual(rig.props.onAnswer.mock.calls[0].arguments[1], {
		note: ["Nothing", "Something else"],
		next: ["Later"],
	});
});

/* ----------------------------------------------------- Pure stepper model ---- */

test("buildAskSteps flattens multi-ask queue in FIFO order and ignores non-answerable asks", () => {
	const asks = [
		makeAsk("a-settled", [{ id: "s1", question: "Already answered?" }], {
			status: "answered",
		}),
		makeAsk("a-1", [
			{
				id: "q1",
				question: "Pick env?",
				options: [{ label: "Dev" }, { label: "Prod" }],
			},
			{ id: "q2", question: "API key?", secret: true },
		]),
		makeAsk("a-2", [{ id: "q3", question: "Notes?" }]),
	];
	const allRows = askQueueView({ asks, asks_open: 2 }).rows;
	const steps = buildAskSteps(allRows);

	assert.equal(steps.length, 3);
	assert.deepEqual(
		steps.map((s) => `${s.askId}:${s.question.id}`),
		["a-1:q1", "a-1:q2", "a-2:q3"],
	);
	assert.equal(steps[0].questionIndex, 0);
	assert.equal(steps[0].questionCountInAsk, 2);
	assert.equal(steps[1].questionIndex, 1);
	assert.equal(steps[2].questionCountInAsk, 1);

	const drafts = { "a-1": { q1: ["Dev"] } };
	const secrets = { "a-1": { q2: "sk-secret" } };
	assert.equal(stepIsAnswered(steps[0], drafts, secrets), true);
	assert.equal(stepIsAnswered(steps[1], drafts, secrets), true);
	assert.equal(stepIsAnswered(steps[2], drafts, secrets), false);
	assert.equal(nextUnansweredStepIndex(steps, 0, drafts, secrets), 2);

	assert.equal(
		openAskSetKey(allRows),
		openAskSetKey([...allRows].reverse()),
		"openAskSetKey is order-insensitive for the same open ask set",
	);
	const complete = completeAsksInQueue(allRows, drafts, secrets);
	assert.deepEqual(
		complete.map((row) => row.ask.ask_id),
		["a-1"],
	);
	assert.deepEqual(
		resolveAskBarPrimaryCta({
			stepsCount: 3,
			stepIndex: 2,
			openAskCount: 2,
			completeAskCount: 1,
			currentStepAnswered: false,
		}),
		{ kind: "submit_partial", count: 1, disabled: false },
	);
	assert.deepEqual(
		resolveAskBarPrimaryCta({
			stepsCount: 3,
			stepIndex: 0,
			openAskCount: 2,
			completeAskCount: 2,
			currentStepAnswered: true,
		}),
		{ kind: "submit_all", count: 2, disabled: false },
	);
});

/* ------------------------------------------- Multi-ask stepper & secrets ---- */

// Use the real queue resolution, Ask Bar, projection subscription, reservation
// path and Canvas store. Model the owner's index separately from the painted
// canonical queue: a paused session can keep the latter indefinitely.
function mountBrowserAsks(
	t,
	{ metadata = true, projected = true, cold = false } = {},
) {
	const owner = "aaaaaaaaaaa1";
	const sessions = mod.useCanonicalSessionsStore;
	const canvas = mod.useCanvasStore;
	const savedSessions = sessions.getState();
	const savedCanvas = canvas.getState().conversations;
	const savedApi = window.api;
	const savedVisibility = Object.getOwnPropertyDescriptor(
		document,
		"visibilityState",
	);
	const hasFocus = document.hasFocus;
	let foreground = true;
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		get: () => (foreground ? "visible" : "hidden"),
	});
	document.hasFocus = () => foreground;
	mod.setDiscoveredBackendUrl("http://127.0.0.1:1");
	sessions.setState({
		sessions: [{ session_id: owner, locality: "local" }],
		activeSessionId: owner,
		activeDraftKey: null,
		placementFacts: {},
	});
	canvas.setState({ conversations: {} });
	const proof = (id) => ({
		surface: `ui:${id}`,
		origin: "https://fixture.test",
		key: String(id).repeat(64),
	});
	const tab = (id) => ({
		tabId: id,
		title: "Review",
		sessionId: owner,
		browserHandoff: { origin: proof(id).origin, key: proof(id).key },
	});
	const makeRow = (id) =>
		makeAsk(
			`a-${id}`,
			[{ ...other, question: "Which review should continue? ".repeat(16) }],
			{
				created_at: TS + id,
				expires_at: undefined,
				browser_handoff: id === 9 || !metadata ? undefined : proof(id),
			},
		);
	let rows = [makeRow(7), makeRow(8), makeRow(9)];
	let painted = rows;
	let aggregate;
	const ownerRows = () =>
		aggregate ??
		rows.map((row) => ({ ...row, session_id: row.session_id ?? owner }));
	const reads = [];
	let outcomes = {};
	let chrome = {
		tabs: projected ? [tab(8), tab(7)] : [tab(8)],
		activeTabId: 8,
		handoffSelection: 1,
		handoffLayoutFence: 1,
	};
	const calls = [];
	const answers = [];
	const watchers = new Set();
	window.api = {
		desktop: {
			request: async (request) => {
				reads.push(request);
				if (request.op !== "asks.list") throw new Error(request.op);
				return {
					status: 200,
					body: { result: { asks: structuredClone(ownerRows()) } },
				};
			},
		},
		browser: {
			state: async () => chrome,
			onStateChanged: (fn) => {
				watchers.add(fn);
				return () => watchers.delete(fn);
			},
			onConsentChanged: () => () => {},
			beginHandoff: async (request) => {
				calls.push(request);
				return {
					sequence: request.sequence,
					slot: request.slot,
					nonce: "fixture",
				};
			},
			presentHandoff: async () => true,
			confirmHandoff: async () => true,
			cancelHandoff: async () => {},
		},
	};
	const ui = useUiPreferencesStore;
	ui.setState({
		rightSlotRoute: {
			mounted: true,
			session: true,
			sessionOpenAsks: rows.length,
		},
	});
	const action = {
		sessionIdOf: () => owner,
		open: (ask, automatic) =>
			mod.openAskBrowserHandoff({
				sessionId: owner,
				ask,
				automatic,
				readAsk: () => painted.find((row) => row.ask_id === ask.ask_id),
			}),
	};
	function Harness() {
		const [drafts, setDrafts] = useState({});
		const intent = ui((state) => state.askBarFocusIntent);
		const expanded = ui(
			(state) => state.askBarModeBySession[owner] !== "minimized",
		);
		const frame = mod.resolveSessionAskFrame(
			owner,
			cold ? null : { asks: rows },
			{ rows: ownerRows(), capability: "live" },
		);
		painted = frame?.asks ?? [];
		return createElement(AskBar, {
			sessionId: owner,
			openRows: makeOpenRows(painted),
			expanded,
			drafts,
			outcomes,
			browserHandoff: action,
			focusIntent: intent,
			onConsumeFocusIntent: ui.getState().clearAskBarFocusIntent,
			onSetExpanded: (next) =>
				ui.getState().setAskBarMode(owner, next ? "expanded" : "minimized"),
			onDraftChange: (id, draft) =>
				setDrafts((previous) => ({ ...previous, [id]: draft })),
			onAnswer: async (id, values) => {
				answers.push([id, values]);
				return { status: "failed" };
			},
		});
	}
	let view = mount(createElement(Harness));
	const get = (selector) => view.host.querySelector(selector);
	const press = (name) => clickEl(get(`[data-lo-ask-bar-${name}]`));
	const focus = (askId, extra) =>
		act(() =>
			ui
				.getState()
				.requestAskBarFocus({ sessionId: owner, askId, focus: true, ...extra }),
		);
	const update = (change, outcome) => {
		rows = [{ ...rows[0], ...change }, ...rows.slice(1)];
		outcomes = outcome ? { "a-7": outcome } : {};
		view.rerender(createElement(Harness));
	};
	const flush = () => act(async () => {});
	const acknowledge = async (id) => {
		await flush();
		const state = canvas.getState().conversations[owner];
		assert.equal(state?.activeTabId, `browser:${id}`);
		const staged = state.tabs.find((entry) => entry.id === state.activeTabId);
		const guard = staged.browserHandoff;
		assert.equal(guard.isEligible(), true);
		assert.deepEqual(guard.proof, proof(id));
		const ask = rows.find((row) => row.ask_id === `a-${id}`);
		assert.equal(mod.isAskBrowserCanvas(owner, ask, staged, null), true);
		await act(async () => {
			chrome = { ...chrome, activeTabId: id };
			canvas.getState().settleBrowserHandoff(owner, staged.id, guard, true);
		});
		const settled = canvas
			.getState()
			.conversations[owner].tabs.find((entry) => entry.id === staged.id);
		assert.equal(settled.browserHandoff, undefined);
		assert.equal(mod.isAskBrowserCanvas(owner, ask, settled, chrome), true);
		assert.equal(
			mod.isAskBrowserCanvas(owner, ask, settled, {
				...chrome,
				tabs: [tab(9)],
			}),
			false,
		);
		assert.equal(mod.isAskBrowserCanvas("other", ask, settled, chrome), false);
	};
	t.after(() => {
		view.unmount();
		window.api = savedApi;
		document.hasFocus = hasFocus;
		if (savedVisibility)
			Object.defineProperty(document, "visibilityState", savedVisibility);
		else Reflect.deleteProperty(document, "visibilityState");
		mod.setDiscoveredBackendUrl(null);
		sessions.setState(savedSessions);
		canvas.setState({ conversations: savedCanvas });
	});
	return {
		get,
		press,
		focus,
		calls,
		answers,
		flush,
		update,
		acknowledge,
		owner,
		proof,
		reads,
		ownerRows,
		publish: (next) => {
			aggregate = next;
			view.rerender(createElement(Harness));
		},
		remount: () => {
			view.unmount();
			view = mount(createElement(Harness));
		},
		foreground: (value) => {
			foreground = value;
			document.dispatchEvent(new Event("visibilitychange"));
		},
		project: () =>
			act(async () => {
				chrome = { ...chrome, tabs: [tab(8), tab(7)] };
				for (const fn of watchers) fn();
			}),
	};
}

test("Console confirmation resolves only the exact live local surface, never command or Other", async (t) => {
	const rig = mountBrowserAsks(t);
	const surface = "con:8:exact";
	const digest = `sha256:${createHash("sha256").update(surface).digest("hex")}`;
	const q = {
		id: "confirm",
		question: "Finished setup?",
		options: [{ label: "Done" }, { label: "Cannot finish" }],
	};
	const row = { surface, session_id: rig.owner, running: true, live: true };
	let surfaces = [{ ...row, surface: "con:8:old" }, row];
	const ui = useUiPreferencesStore;
	const saved = ui.getState();
	t.after(() => ui.setState(saved));
	window.api.console = {
		state: async (owner) => {
			assert.equal(owner, rig.owner);
			return { available: true, surfaces };
		},
	};
	const cue = () => rig.get("[data-lo-ask-console-handoff]");
	rig.update({ questions: [q], console_handoff: digest });
	assert.equal(cue(), null, "conflicting browser hint");
	rig.update({ browser_handoff: undefined, console_handoff: surface });
	assert.equal(cue(), null, "raw handle is not a fingerprint");
	for (const bad of [
		{ secret: true },
		{ multi: true },
		{ command: "echo" },
		{ options: [] },
	]) {
		rig.update({ console_handoff: digest, questions: [{ ...q, ...bad }] });
		assert.equal(rig.get("input,textarea,[data-ask-option-other]"), null);
		assert.equal(cue(), null);
	}
	rig.update({ questions: [q] });
	assert.equal(rig.get("[data-ask-option-other]"), null);
	assert.equal(rig.get("textarea"), null);
	assert.ok(cue());
	const open = () =>
		mod.openAskBrowserHandoff({
			sessionId: rig.owner,
			ask: rig.ownerRows()[0],
			readAsk: () => rig.ownerRows()[0],
		});
	for (const change of [
		{ surface: "con:8:old" },
		{ session_id: "foreign" },
		{ running: false },
		{ live: false },
	]) {
		surfaces = [{ ...row, ...change }];
		assert.equal(await open(), false);
	}
	surfaces = [{ ...row, surface: "con:8:old" }, row];
	assert.equal(await open(), true);
	assert.deepEqual(ui.getState().consoleAskTarget, {
		surface,
		sessionId: rig.owner,
		digest,
	});
	assert.equal(
		mod.useCanvasStore.getState().conversations[rig.owner].activeTabId,
		"console",
	);
	assert.equal(ui.getState().consoleCommandIntent, null);
	assert.equal(ui.getState().consoleOpenIntent, null);
	assert.deepEqual(rig.answers, []);
	assert.deepEqual(rig.calls, []);
	ui.getState().setConsoleActiveSurface("con:8:old");
	assert.equal(ui.getState().consoleAskTarget, null);
});

const BORDER_UTILITY_RE = /(^|\s)border(-|\s|$)/;
const HOVER_BG_RE = /hover:bg-/;
const OPACITY_UTILITY_RE = /opacity-/;
const TEXT_ACCENT_RE = /text-accent/;

test("pending Ask: deliberate expansion, addressed focus and stack navigation each select the exact same-title tab once", async (t) => {
	const rig = mountBrowserAsks(t);
	const { press, get, focus, calls, acknowledge } = rig;
	await rig.flush();
	rig.remount();
	rig.update({ user_messages_since: 2 });
	await rig.flush();
	assert.equal(calls.length, 0, "default expansion and refresh are passive");
	assert.deepEqual(rig.reads, [], "passive paint did not start a validation");
	press("minimize");
	press("expand");
	await acknowledge(7);
	const cue = get("[data-lo-ask-browser-handoff]");
	assert.equal(cue.tagName, "BUTTON");
	assert.equal(cue.tabIndex, 0);
	assert.equal(cue.dataset.density, "card");
	assert.doesNotMatch(cue.className, BORDER_UTILITY_RE);
	assert.doesNotMatch(cue.className, HOVER_BG_RE);
	assert.doesNotMatch(cue.className, OPACITY_UTILITY_RE);
	assert.doesNotMatch(cue.className, TEXT_ACCENT_RE);
	assert.deepEqual(
		Array.from(
			cue.querySelectorAll('bdi[dir="ltr"]'),
			(run) => run.textContent,
		),
		["fixture.test", "#7"],
	);
	assert.equal(cue.textContent, "Open in browser Review fixture.test · #7");
	assert.ok(!cue.outerHTML.includes(rig.proof(7).key));
	press("next");
	await acknowledge(8);
	keyDown(get("[data-lo-ask-bar]"), "ArrowLeft");
	await acknowledge(7);
	focus("a-8");
	await acknowledge(8);
	assert.equal(document.activeElement, get("[data-ask-option]"));
	focus("a-8");
	await acknowledge(8);
	press("prev");
	await acknowledge(7);
	assert.equal(document.activeElement, get("[data-ask-option]"));
	act(() =>
		runWorkspacePanelAction("ask", {
			sessionId: rig.owner,
			askScope: "session",
			via: "chord",
		}),
	);
	await rig.flush();
	assert.equal(
		useUiPreferencesStore.getState().askBarModeBySession[rig.owner],
		"minimized",
	);
	assert.equal(calls.length, 6, "chord minimize is passive");
	act(() =>
		runWorkspacePanelAction("ask", {
			sessionId: rig.owner,
			askScope: "session",
			via: "chord",
		}),
	);
	await acknowledge(7);
	assert.equal(
		useUiPreferencesStore.getState().askBarModeBySession[rig.owner],
		"expanded",
	);
	assert.equal(document.activeElement, get("[data-ask-option]"));
	document.activeElement.blur();
	assert.equal(document.activeElement, document.body);
	act(() =>
		runWorkspacePanelAction("ask", {
			sessionId: rig.owner,
			askScope: "session",
			via: "chord",
		}),
	);
	await acknowledge(7);
	assert.equal(document.activeElement, get("[data-ask-option]"));
	assert.deepEqual(
		calls.map((request) => request.proof.surface),
		["ui:7", "ui:8", "ui:7", "ui:8", "ui:8", "ui:7", "ui:7", "ui:7"],
	);
	assert.ok(
		calls.every((request) => request.automatic && request.slot === "canvas"),
	);
	act(() => useUiPreferencesStore.getState().setRightCanvasOpen(false));
	focus("missing");
	focus("a-7", { focus: false, secret: true });
	rig.update({ user_messages_since: 3 });
	await rig.flush();
	assert.equal(calls.length, 8);
	assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, false);
	clickEl(get("[data-lo-ask-browser-handoff]"));
	await acknowledge(7);
	assert.equal(calls.length, 9);
	assert.equal(calls.at(-1).automatic, false, "manual cue remains independent");
	assert.deepEqual(
		rig.reads,
		calls.map(() => ({ op: "asks.list" })),
	);
});

for (const source of ["Other", "free text", "checked radio", "bar"]) {
	test(`Enter from ${source} selects only the next pending Ask's exact tab`, async (t) => {
		const rig = mountBrowserAsks(t);
		if (source === "free text") rig.update({ questions: [note] });
		await rig.flush();
		let target = rig.get("[data-lo-ask-bar]");
		if (source === "Other" || source === "free text") {
			if (source === "Other") clickEl(rig.get("[data-ask-option-other]"));
			target = rig.get("textarea[data-ask-other]");
			setInputValue(target, "Please review");
		} else if (source === "checked radio") {
			clickEl(rig.get("[data-ask-option]"));
			target = rig.get('[data-ask-option][aria-checked="true"]');
		}
		assert.equal(keyDown(target, "Enter").defaultPrevented, true);
		await rig.acknowledge(8);
		assert.equal(rig.calls.length, 1);
		assert.equal(rig.calls[0].automatic, true);
		assert.deepEqual(rig.answers, []);
	});
}

test("a cold aggregate-only pending Ask can still be deliberately expanded", async (t) => {
	const rig = mountBrowserAsks(t, { cold: true });
	await rig.flush();
	assert.deepEqual(rig.reads, []);
	rig.press("minimize");
	rig.press("expand");
	await rig.acknowledge(7);
	assert.deepEqual(rig.reads, [{ op: "asks.list" }]);
});

test("a retained canonical Ask cannot overrule withdrawal, replacement or a foreign aggregate row", async (t) => {
	const rig = mountBrowserAsks(t);
	const [row] = rig.ownerRows();
	for (const next of [
		[],
		[{ ...row, session_id: "other" }],
		[{ ...row, session_id: undefined }],
		[{ ...row, ask_id: "replacement" }],
		[{ ...row, created_at: row.created_at + 1 }],
		[{ ...row, browser_handoff: rig.proof(8) }],
		[{ ...row, status: "answered" }],
		[{ ...row, expires_at: 1 }],
		[row, { ...row, status: "dismissed" }],
	]) {
		rig.publish(next);
		const before = rig.reads.length;
		rig.press("minimize");
		rig.press("expand");
		await rig.flush();
		assert.deepEqual(rig.reads.slice(before), [{ op: "asks.list" }]);
		assert.ok(
			rig.get("[data-lo-ask-browser-handoff]"),
			"old row still painted",
		);
		assert.equal(rig.calls.length, 0);
		assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, false);
	}
	rig.publish([row]);
	await rig.flush();
	assert.equal(rig.calls.length, 0, "recovery does not replay a refused press");
	rig.focus(row.ask_id);
	await rig.acknowledge(7);
});

test("withdrawal while the exact browser tab is late invalidates an otherwise unchanged selection", async (t) => {
	const rig = mountBrowserAsks(t, { projected: false });
	rig.focus("a-7");
	await rig.flush();
	assert.deepEqual(rig.reads, [{ op: "asks.list" }]);
	rig.publish([]);
	await rig.project();
	await rig.flush();
	assert.deepEqual(rig.reads, [{ op: "asks.list" }, { op: "asks.list" }]);
	assert.ok(rig.get("[data-lo-ask-browser-handoff]"));
	assert.deepEqual(rig.calls, []);
	assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, false);
});

test("late Ask metadata then projection leave an edited Other focused; retry expansion does not reopen", async (t) => {
	const rig = mountBrowserAsks(t, { metadata: false, projected: false });
	rig.focus("a-7");
	clickEl(rig.get("[data-ask-option-other]"));
	const field = rig.get("textarea[data-ask-other]");
	setInputValue(field, "Review separately");
	rig.update({ browser_handoff: rig.proof(7) });
	await rig.flush();
	assert.equal(rig.calls.length, 0);
	await rig.project();
	await rig.acknowledge(7);
	assert.equal(document.activeElement, field);
	assert.equal(field.value, "Review separately");
	rig.focus("a-9");
	await act(async () => rig.get("[data-lo-ask-bar-primary]").click());
	assert.deepEqual(rig.answers, [["a-7", { note: ["Review separately"] }]]);
	assert.equal(
		rig.calls.length,
		1,
		"failed submission jumped back without a new gesture",
	);
	assert.equal(rig.get("textarea[data-ask-other]").value, "Review separately");
});

test("unavailable, hidden, superseded, dismissed or locally settled Ask gestures never spend a late hint", async (t) => {
	const rig = mountBrowserAsks(t, { metadata: false });
	const enriched = { browser_handoff: rig.proof(7) };
	for (const cancel of [
		() => rig.focus("a-9"),
		() => rig.focus("missing"),
		() => rig.press("minimize"),
		() => rig.remount(),
		() => window.dispatchEvent(new Event("blur")),
		() => {
			rig.foreground(false);
			rig.foreground(true);
		},
		() => rig.update({}, { settled: { status: "dismissed", at: TS + 100 } }),
		() => rig.update({ created_at: TS + 100 }),
		() => rig.update({ session_id: "other" }),
		() =>
			rig.update({ browser_handoff: { ...rig.proof(7), surface: "paired:7" } }),
		() =>
			act(() => {
				useUiPreferencesStore.getState().setRightCanvasOpen(true);
				useUiPreferencesStore.getState().setRightCanvasOpen(false);
			}),
	]) {
		act(() =>
			useUiPreferencesStore.getState().setAskBarMode(rig.owner, "expanded"),
		);
		rig.update({
			created_at: TS + 7,
			session_id: undefined,
			browser_handoff: undefined,
		});
		rig.focus("a-7");
		cancel();
		rig.update({ ...enriched, created_at: TS + 7, session_id: undefined });
		await rig.flush();
		assert.equal(rig.calls.length, 0);
	}
	rig.foreground(false);
	rig.focus("a-7");
	rig.foreground(true);
	await rig.flush();
	assert.equal(rig.calls.length, 0);
});

test("a timed digit pick carries focus only; the next arrow selects the tab without disturbing Other", async (t) => {
	const rig = mountBrowserAsks(t, { projected: false });
	await rig.flush();
	const press = (key) => keyDown(document.activeElement, key);
	rig.get("[data-ask-option]").focus();
	press("1");
	await act(async () => sleep(ASK_BAR_AUTO_ADVANCE_MS + 60));
	assert.equal(counterText(rig.get("[data-lo-ask-bar]")), "2 / 3");
	assert.equal(document.activeElement, rig.get("[data-ask-option]"));
	assert.deepEqual(rig.reads, [], "focus carry is not a browser gesture");
	assert.deepEqual(rig.calls, []);

	press("ArrowLeft");
	assert.equal(counterText(rig.get("[data-lo-ask-bar]")), "1 / 3");
	assert.equal(document.activeElement, rig.get("[data-ask-option]"));
	assert.equal(press("2").defaultPrevented, true);
	const field = rig.get("textarea[data-ask-other]");
	assert.equal(document.activeElement, field);
	setInputValue(field, "Review separately");
	await rig.flush();
	await rig.project();
	await rig.acknowledge(7);
	assert.equal(rig.calls.length, 1);
	assert.equal(document.activeElement, field);
	assert.equal(field.value, "Review separately");
	assert.deepEqual(rig.answers, []);
});

test("an answer-driven auto-advance and a cancelled projection wait cannot select their own tab", async (t) => {
	const rig = mountBrowserAsks(t, { projected: false });
	rig.focus("a-7");
	await rig.flush();
	clickEl(rig.get("[data-ask-option]"));
	await act(async () => sleep(ASK_BAR_AUTO_ADVANCE_MS + 60));
	assert.equal(
		rig.get("[data-lo-ask-bar-counter]").textContent.startsWith("2 / 3"),
		true,
	);
	await rig.project();
	assert.equal(rig.calls.length, 0);
});

test("AskBar navigates across 2+ asks preserving drafts and keeping secrets strictly ephemeral", () => {
	const openRows = makeOpenRows([
		makeAsk("a-1", [
			{
				id: "env",
				question: "Target environment?",
				options: [{ label: "Staging" }, { label: "Production" }],
			},
			{ id: "token", question: "Deploy token?", secret: true },
		]),
		makeAsk("a-2", [{ id: "note", question: "Release note?" }]),
	]);

	let latestDrafts = {};
	function Harness() {
		const [drafts, setDrafts] = useState({});
		latestDrafts = drafts;
		return createElement(AskBar, {
			sessionId: "sess-1",
			openRows,
			expanded: true,
			onSetExpanded: () => {},
			drafts,
			onDraftChange: (askId, next) =>
				setDrafts((cur) => ({ ...cur, [askId]: next })),
		});
	}

	const view = mount(createElement(Harness));
	try {
		const bar = view.host.querySelector("[data-lo-ask-bar]");
		assert.ok(bar, "AskBar mounts");
		assert.equal(bar.getAttribute("data-lo-ask-bar"), "expanded");
		assert.equal(bar.getAttribute("data-glass-panel"), "subtle");
		assert.equal(bar.getAttribute("data-glass-block"), null);
		assert.ok(bar.className.includes("bg-surface"), "uses bg-surface ground");
		assert.ok(bar.className.includes("rounded-md"), "uses rounded-md");
		assert.equal(
			RE_SHADOW_OVERLAY.test(bar.className),
			false,
			"in-flow AskBar never uses shadow-overlay",
		);
		assert.equal(
			RE_BORDER_UTILITY.test(bar.className),
			false,
			"in-flow AskBar carries zero border stroke",
		);

		assert.equal(counterText(view.host), "1 / 3");
		assert.equal(
			view.host.querySelector("[data-lo-ask-bar-counter]")?.getAttribute("dir"),
			"ltr",
			"step counter stays LTR so 1 / 3 never flips to 3 / 1 in RTL locales",
		);

		// Pick Staging on step 1, immediately step forward to step 2 (secret).
		const stagingBtn = view.host.querySelectorAll("button[data-ask-option]")[0];
		clickEl(stagingBtn);
		const nextBtn = view.host.querySelector("[data-lo-ask-bar-next]");
		clickEl(nextBtn);
		assert.equal(counterText(view.host), "2 / 3");

		const secretInput = view.host.querySelector(
			'input[type="password"][data-ask-secret="token"]',
		);
		assert.ok(secretInput, "renders masked password input for secret step");
		setInputValue(secretInput, "super-secret-value");

		// Step forward to ask 2 and type release note, then step back to step 2.
		clickEl(view.host.querySelector("[data-lo-ask-bar-next]"));
		assert.equal(counterText(view.host), "3 / 3");
		const noteField = view.host.querySelector(
			"[data-lo-ask-bar-body] textarea",
		);
		assert.ok(noteField, "free-text step renders open answer field");
		setInputValue(noteField, "Ship slice 5");

		// Step back to step 2: ephemeral secret survives navigation, never leaks to drafts or localStorage.
		clickEl(view.host.querySelector("[data-lo-ask-bar-prev]"));
		const restoredSecret = view.host.querySelector(
			'input[type="password"][data-ask-secret="token"]',
		);
		assert.equal(restoredSecret?.value, "super-secret-value");
		assert.equal(
			JSON.stringify(latestDrafts).includes("super-secret-value"),
			false,
			"secret never enters askDrafts",
		);
		assert.equal(
			[...storageMap.values()].some((v) =>
				String(v).includes("super-secret-value"),
			),
			false,
			"secret never enters localStorage",
		);

		// Primary CTA advertises truthful multi-ask Submit all (2).
		const primary = view.host.querySelector("[data-lo-ask-bar-primary]");
		assert.equal(primary?.textContent?.trim(), "Submit all (2)");
	} finally {
		view.unmount();
	}
});

/* ------------------------------ 200ms auto-advance & never auto-submit ---- */

test("single-select auto-advances after 200ms, cancels on quick nav, skips Other, and never auto-submits on final step", async () => {
	const openRows = makeOpenRows([
		makeAsk("a-1", [
			{
				id: "q1",
				question: "Step one?",
				options: [{ label: "Alpha" }, { label: "Beta" }],
			},
			{
				id: "q2",
				question: "Step two?",
				options: [{ label: "One" }, { label: "Two" }],
			},
		]),
	]);

	let submitted = 0;
	function Harness() {
		const [drafts, setDrafts] = useState({});
		return createElement(AskBar, {
			sessionId: "sess-adv",
			openRows,
			expanded: true,
			onSetExpanded: () => {},
			drafts,
			onDraftChange: (askId, next) =>
				setDrafts((cur) => ({ ...cur, [askId]: next })),
			onAnswer: async () => {
				submitted += 1;
				return { status: "sent" };
			},
		});
	}

	const view = mount(createElement(Harness));
	try {
		// 1. Clicking "Other" must NOT auto-advance.
		const otherBtn = view.host.querySelector("[data-ask-option-other]");
		assert.ok(otherBtn, "Other option is offered");
		clickEl(otherBtn);
		await act(async () => {
			await sleep(ASK_BAR_AUTO_ADVANCE_MS + 60);
		});
		assert.equal(counterText(view.host), "1 / 2", "Other never auto-advances");

		// 2. Clicking a predefined option schedules 200ms auto-advance to step 2.
		clickEl(view.host.querySelectorAll("button[data-ask-option]")[0]);
		assert.equal(
			counterText(view.host),
			"1 / 2",
			"has not jumped synchronously before 200ms",
		);
		await act(async () => {
			await sleep(ASK_BAR_AUTO_ADVANCE_MS + 80);
		});
		assert.equal(
			counterText(view.host),
			"2 / 2",
			"auto-advanced to step 2 after 200ms",
		);

		// 3. Picking an option on the FINAL step must NEVER auto-submit.
		clickEl(view.host.querySelectorAll("button[data-ask-option]")[1]);
		await act(async () => {
			await sleep(ASK_BAR_AUTO_ADVANCE_MS + 80);
		});
		assert.equal(submitted, 0, "final step never auto-submits");
		assert.equal(
			view.host.querySelector("[data-lo-ask-bar-primary]")?.textContent?.trim(),
			"Submit",
		);

		// 4. Going back to step 1, picking Beta, and immediately hitting Prev/Next cancels auto-advance.
		clickEl(view.host.querySelector("[data-lo-ask-bar-prev]"));
		assert.equal(counterText(view.host), "1 / 2");
		clickEl(view.host.querySelectorAll("button[data-ask-option]")[1]);
		// Cancel by clicking the counter's next then prev inside 200ms window.
		clickEl(view.host.querySelector("[data-lo-ask-bar-next]"));
		clickEl(view.host.querySelector("[data-lo-ask-bar-prev]"));
		await act(async () => {
			await sleep(ASK_BAR_AUTO_ADVANCE_MS + 80);
		});
		assert.equal(
			counterText(view.host),
			"1 / 2",
			"manual navigation cancelled pending auto-advance timer",
		);
	} finally {
		view.unmount();
	}
});

test("multi-select options never auto-advance", async () => {
	const openRows = makeOpenRows([
		makeAsk("a-multi", [
			{
				id: "tags",
				question: "Select tags",
				multi: true,
				options: [{ label: "Web" }, { label: "API" }],
			},
			{ id: "next", question: "Second step?" },
		]),
	]);

	function Harness() {
		const [drafts, setDrafts] = useState({});
		return createElement(AskBar, {
			sessionId: "sess-multi",
			openRows,
			expanded: true,
			onSetExpanded: () => {},
			drafts,
			onDraftChange: (askId, next) =>
				setDrafts((cur) => ({ ...cur, [askId]: next })),
		});
	}

	const view = mount(createElement(Harness));
	try {
		const options = view.host.querySelectorAll("button[data-ask-option]");
		clickEl(options[0]);
		clickEl(options[1]);
		await act(async () => {
			await sleep(ASK_BAR_AUTO_ADVANCE_MS + 80);
		});
		assert.equal(
			counterText(view.host),
			"1 / 2",
			"multi-select stays on step 1",
		);
	} finally {
		view.unmount();
	}
});

/* ---------------- Atomic FIFO Submit all + partial failure recovery -------- */

test("atomic FIFO Submit all clears succeeded ask secrets, retains failed ask secret/draft/error, and jumps to failed step", async () => {
	const openRows = makeOpenRows([
		makeAsk("a-1", [{ id: "s1", question: "First token?", secret: true }]),
		makeAsk("a-2", [{ id: "s2", question: "Second token?", secret: true }]),
	]);

	const calls = [];
	let outcomesState = {};
	let expandedState = true;

	function Harness({ outcomes = {}, rows = openRows }) {
		const [drafts, setDrafts] = useState({});
		const [expanded, setExpanded] = useState(true);
		expandedState = expanded;
		return createElement(AskBar, {
			sessionId: "sess-batch",
			openRows: rows,
			expanded,
			onSetExpanded: setExpanded,
			drafts,
			onDraftChange: (askId, next) =>
				setDrafts((cur) => ({ ...cur, [askId]: next })),
			outcomes,
			onAnswer: async (askId, answers) => {
				calls.push({ askId, answers });
				if (askId === "a-1") return { status: "sent" };
				outcomesState = {
					"a-2": { sending: false, refused: "Backend rejected token" },
				};
				return { status: "failed" };
			},
		});
	}

	const view = mount(createElement(Harness, { outcomes: outcomesState }));
	try {
		// Enter secret on ask 1
		setInputValue(
			view.host.querySelector('input[data-ask-secret="s1"]'),
			"tok-one",
		);
		// Advance to ask 2 and enter secret
		clickEl(view.host.querySelector("[data-lo-ask-bar-next]"));
		setInputValue(
			view.host.querySelector('input[data-ask-secret="s2"]'),
			"tok-two",
		);
		// Step back to step 1 before hitting Submit all so we verify the jump to ask 2 on failure!
		clickEl(view.host.querySelector("[data-lo-ask-bar-prev]"));
		assert.equal(counterText(view.host), "1 / 2");

		const primary = view.host.querySelector("[data-lo-ask-bar-primary]");
		assert.equal(primary?.textContent?.trim(), "Submit all (2)");
		await act(async () => {
			primary.dispatchEvent(
				new MouseEvent("click", { bubbles: true, cancelable: true }),
			);
			await sleep(0);
		});

		// Re-render with updated outcomes (as ChatPage does when refusal lands).
		view.rerender(createElement(Harness, { outcomes: outcomesState }));

		assert.deepEqual(calls, [
			{ askId: "a-1", answers: { s1: ["tok-one"] } },
			{ askId: "a-2", answers: { s2: ["tok-two"] } },
		]);
		assert.equal(
			expandedState,
			true,
			"AskBar stays expanded after partial failure",
		);
		assert.equal(
			counterText(view.host),
			"2 / 2",
			"jumped directly to the first failed ask",
		);
		assert.equal(
			view.host.querySelector('input[data-ask-secret="s2"]')?.value,
			"tok-two",
			"failed ask keeps its ephemeral secret for retry",
		);
		assert.match(
			view.host.querySelector("[data-lo-ask-bar-error]")?.textContent ?? "",
			RE_BACKEND_REJECTED,
		);

		// Step back to ask 1 to confirm its ephemeral secret was wiped on success.
		clickEl(view.host.querySelector("[data-lo-ask-bar-prev]"));
		assert.equal(
			view.host.querySelector('input[data-ask-secret="s1"]')?.value,
			"",
			"succeeded ask wiped its ephemeral secret immediately",
		);
	} finally {
		view.unmount();
	}
});

/* ------------------ features.ask_dismiss, external command row ------------ */

test("AskBar gates dismiss menu on onDismiss and mounts AskCommandRow outside scroll body", () => {
	const openRows = makeOpenRows([
		makeAsk("a-cmd", [
			{
				id: "q1",
				question: "Run `pnpm test`?",
				options: [{ label: "Done" }],
				command: "pnpm test",
				command_target: "user",
			},
		]),
	]);

	// 1. Without onDismiss
	const view = mount(
		createElement(AskBar, {
			sessionId: "sess-cap",
			openRows,
			expanded: true,
			onSetExpanded: () => {},
			drafts: { "a-cmd": { q1: ["Done"] } },
			onDraftChange: () => {},
			onCommand: () => true,
		}),
	);
	try {
		assert.equal(
			view.host.querySelector("[data-lo-ask-bar-dismiss]"),
			null,
			"zero dismiss menu rendered when features.ask_dismiss is absent",
		);

		const body = view.host.querySelector("[data-lo-ask-bar-body]");
		const commandRow = view.host.querySelector("[data-ask-command]");
		assert.ok(body, "scroll body exists");
		assert.ok(commandRow, "suggested command row exists");
		assert.equal(
			body.contains(commandRow),
			false,
			"AskCommandRow lives outside the max-h-[28vh] scroll body so Insert/Run never clips",
		);

		// 2. Re-render with onDismiss
		view.rerender(
			createElement(AskBar, {
				sessionId: "sess-cap",
				openRows,
				expanded: true,
				onSetExpanded: () => {},
				drafts: { "a-cmd": { q1: ["Done"] } },
				onDraftChange: () => {},
				onDismiss: () => {},
				onCommand: () => true,
			}),
		);
		assert.ok(
			view.host.querySelector("[data-lo-ask-bar-dismiss]"),
			"dismiss menu trigger renders when features.ask_dismiss is advertised",
		);
	} finally {
		view.unmount();
	}
});

/* ---------------- Minimize transition, auto-open policy & remount ---------- */

test("useAskOpenPolicy auto-expands without stealing composer focus, remembers minimized set across remount, and re-expands on new ask ID", () => {
	const composer = document.createElement("textarea");
	document.body.appendChild(composer);
	composer.focus();
	assert.equal(document.activeElement, composer);

	const mem = createAskBarMinimizedMemory();
	assert.equal(
		decideAskBarAutoExpand({
			sessionId: "s-1",
			published: true,
			openAskIds: ["a-1"],
			minimized: mem,
		}).action,
		"expand",
	);
	mem.record("s-1", ["a-1"]);
	assert.equal(
		decideAskBarAutoExpand({
			sessionId: "s-1",
			published: true,
			openAskIds: ["a-1"],
			minimized: mem,
		}).action,
		"stay-minimized",
	);
	assert.equal(
		decideAskBarAutoExpand({
			sessionId: "s-1",
			published: true,
			openAskIds: ["a-1", "a-2"],
			minimized: mem,
		}).action,
		"expand",
		"new ask ID triggers re-expand",
	);

	let policyApi = null;
	function PolicyHost({ asks }) {
		const queue = askQueueView({ asks, asks_open: asks.length });
		const policy = useAskOpenPolicy({ sessionId: "s-live", view: queue });
		policyApi = policy;
		return createElement(
			"div",
			null,
			createElement("output", { "data-announce": "" }, policy.announcement),
			createElement(AskBar, {
				sessionId: "s-live",
				openRows: queue.rows.filter((r) => r.canAnswer),
				expanded: policy.mode === "expanded",
				onSetExpanded: (next) =>
					policy.setMode(next ? "expanded" : "minimized"),
				drafts: {},
				onDraftChange: () => {},
			}),
		);
	}

	const ask1 = makeAsk("a-1", [{ id: "q1", question: "First question?" }]);
	const ask2 = makeAsk("a-2", [{ id: "q2", question: "Second question?" }]);

	const view = mount(createElement(PolicyHost, { asks: [ask1] }));
	try {
		assert.equal(policyApi.mode, "expanded");
		assert.equal(
			document.activeElement,
			composer,
			"auto-expand NEVER steals focus from composer",
		);
		assert.ok(
			(view.host.querySelector("[data-announce]")?.textContent ?? "").length >
				0,
			"polite announcement emitted on policy auto-expand",
		);

		// Minimize AskBar via its minimize button.
		clickEl(view.host.querySelector("[data-lo-ask-bar-minimize]"));
		assert.equal(policyApi.mode, "minimized");
		assert.equal(
			view.host
				.querySelector("[data-lo-ask-bar]")
				?.getAttribute("data-lo-ask-bar"),
			"minimized",
		);
		const strip = view.host.querySelector("[data-lo-ask-bar-expand]");
		assert.ok(strip, "minimized 1-line strip renders");
		assert.match(strip.textContent ?? "", RE_FIRST_QUESTION);

		// Unmount & remount with SAME ask set -> stays minimized.
		view.unmount();
		const remountSame = mount(createElement(PolicyHost, { asks: [ask1] }));
		try {
			assert.equal(
				policyApi.mode,
				"minimized",
				"stays minimized across remount for identical ask set",
			);
		} finally {
			remountSame.unmount();
		}

		// Remount after a NEW ask ID arrived while away -> auto-expands!
		const remountNew = mount(createElement(PolicyHost, { asks: [ask1, ask2] }));
		try {
			assert.equal(
				policyApi.mode,
				"expanded",
				"re-expands automatically when a new ask ID arrives while minimized",
			);
			assert.equal(
				document.activeElement,
				composer,
				"re-expand still never steals composer focus",
			);
		} finally {
			remountNew.unmount();
		}
	} finally {
		composer.remove();
	}
});

/* ---------------- Composer-safe keyboard scoping & panel.ask --------------- */

const choices = {
	id: "color",
	question: "Choose color",
	options: [{ label: "Red" }, { label: "Blue" }],
};

function mountChoices(t, questions, props = {}) {
	const openRows = makeOpenRows([makeAsk("keyboard", questions)]);
	const drafts = [];
	const answers = [];
	function Harness() {
		const [draft, setDraft] = useState({});
		const [expanded, setExpanded] = useState(true);
		return createElement(AskBar, {
			openRows,
			expanded,
			onSetExpanded: setExpanded,
			drafts: { keyboard: draft },
			onDraftChange: (_, next) => {
				drafts.push(next);
				setDraft(next);
			},
			onAnswer: (_, answer) => answers.push(answer),
			...props,
		});
	}
	const view = mount(createElement(Harness));
	t.after(view.unmount);
	const bar = view.host.querySelector("[data-lo-ask-bar]");
	const press = (key, extra) => keyDown(document.activeElement, key, extra);
	return { bar, drafts, answers, press };
}

test("AskBar caps match bare keys; Other focuses without replacing a radio pick or letting its pending advance fire", async (t) => {
	const { bar, drafts, answers, press } = mountChoices(t, [choices, note]);
	const rows = [...bar.querySelectorAll('[role="radio"]')];
	assert.deepEqual(
		rows.map((row) => row.getAttribute("aria-keyshortcuts")),
		["1", "2", "3"],
	);
	for (const row of rows) {
		assert.equal(
			row.querySelector('[aria-hidden="true"] kbd')?.textContent,
			row.getAttribute("aria-keyshortcuts"),
		);
	}
	rows[0].focus();
	press("2");
	assert.deepEqual(drafts, [{ color: ["Blue"] }]);
	assert.equal(press("3").defaultPrevented, true);
	const field = bar.querySelector("textarea[data-ask-other]");
	assert.ok(field);
	assert.equal(document.activeElement, field);
	assert.equal(rows[1].getAttribute("aria-checked"), "true");
	assert.equal(rows[2].getAttribute("aria-checked"), "false");
	assert.equal(press("1").defaultPrevented, false);
	await act(async () => sleep(ASK_BAR_AUTO_ADVANCE_MS + 30));
	assert.equal(counterText(bar), "1 / 2");
	assert.deepEqual(drafts, [{ color: ["Blue"] }]);
	setInputValue(field, "Red");
	assert.equal(
		rows[0].getAttribute("aria-checked"),
		"false",
		"matching text isn't a tick",
	);
	rows[0].focus();
	press("1");
	press("3");
	const reopened = bar.querySelector("textarea[data-ask-other]");
	assert.equal(document.activeElement, reopened);
	assert.equal(reopened.value, "Red");
	assert.equal(reopened.selectionStart, 3);
	assert.equal(
		rows[0].getAttribute("aria-checked"),
		"true",
		"reopening a remembered value is focus only",
	);
	assert.equal(drafts.length, 3);
	assert.deepEqual(answers, []);
});

test("AskBar multi-select digits toggle; Other refocuses at the end without toggling or rewriting the draft", (t) => {
	const { bar, drafts, press, answers } = mountChoices(t, [
		{ ...choices, multi: true },
	]);
	const otherRow = bar.querySelector("[data-ask-option-other]");
	const minimize = bar.querySelector("[data-lo-ask-bar-minimize]");
	minimize.focus();
	press("1");
	assert.equal(
		document.activeElement,
		minimize,
		"a pick from the header retains its arrow entry point",
	);
	press("ArrowDown");
	assert.equal(document.activeElement.getAttribute("data-ask-option"), "Red");
	press("2");
	press("1");
	press("3");
	assert.deepEqual(
		drafts.map((d) => d.color),
		[["Red"], ["Red", "Blue"], ["Blue"]],
	);
	const field = bar.querySelector("textarea[data-ask-other]");
	assert.ok(field);
	assert.equal(document.activeElement, field);
	setInputValue(field, "Indigo");
	field.setSelectionRange(0, 2);
	otherRow.focus();
	press("3");
	assert.equal(document.activeElement, field);
	assert.deepEqual([field.selectionStart, field.selectionEnd], [6, 6]);
	assert.deepEqual(drafts.at(-1).color, ["Blue", "Indigo"]);
	assert.equal(drafts.length, 4);
	clickEl(otherRow);
	assert.equal(
		bar.querySelector("textarea[data-ask-other]"),
		null,
		"pointer still toggles Other",
	);
	assert.deepEqual(drafts.at(-1).color, ["Blue"]);
	assert.deepEqual(answers, []);
});

test("AskBar assigns 0 only once and falls back to O for Other after ten options", (t) => {
	for (const length of [9, 10, 11]) {
		const options = Array.from({ length }, (_, i) => ({
			label: `Color ${i + 1}`,
		}));
		const { bar, drafts, press } = mountChoices(t, [{ ...choices, options }]);
		bar.focus();
		const otherRow = bar.querySelector("[data-ask-option-other]");
		assert.equal(
			otherRow.getAttribute("aria-keyshortcuts"),
			length === 9 ? "0" : "O",
		);
		assert.equal(bar.querySelectorAll("kbd").length, Math.min(length, 10) + 1);
		assert.equal(press("0").defaultPrevented, true);
		if (length >= 10) {
			assert.deepEqual(drafts, [{ color: ["Color 10"] }]);
			assert.equal(press("o").defaultPrevented, true);
		}
		assert.equal(
			document.activeElement,
			bar.querySelector("textarea[data-ask-other]"),
		);
		assert.equal(drafts.length, length === 9 ? 0 : 1);
	}
});

test("AskBar keeps keyboard focus through arrow navigation and delayed picks, but not after leaving the bar", async (t) => {
	const { bar, drafts, press } = mountChoices(t, [
		choices,
		{ ...choices, id: "second", multi: true },
	]);
	bar.querySelector("[data-ask-option]").focus();
	press("ArrowRight");
	assert.equal(counterText(bar), "2 / 2");
	press("ArrowLeft");
	assert.equal(counterText(bar), "1 / 2");
	press("2");
	await act(async () => sleep(ASK_BAR_AUTO_ADVANCE_MS + 30));
	assert.equal(counterText(bar), "2 / 2");
	press("1");
	assert.deepEqual(drafts.at(-1), { color: ["Blue"], second: ["Red"] });
	press("1");
	press("ArrowLeft");
	press("1");
	const composer = document.body.appendChild(
		document.createElement("textarea"),
	);
	t.after(() => composer.remove());
	composer.focus();
	await act(async () => sleep(ASK_BAR_AUTO_ADVANCE_MS + 30));
	assert.equal(counterText(bar), "2 / 2");
	assert.equal(document.activeElement, composer);
});

test("AskBar ignores modified, repeated, composing, editable, overlay and inactive choice presses", (t) => {
	const { bar, drafts, press } = mountChoices(t, [choices]);
	bar.focus();
	for (const flags of [
		{ altKey: true },
		{ shiftKey: true },
		{ ctrlKey: true },
		{ metaKey: true },
		{ repeat: true },
		{ isComposing: true },
		{ keyCode: 229 },
	]) {
		for (const key of ["1", "3"])
			assert.equal(press(key, flags).defaultPrevented, false);
	}
	for (const attribute of ["contenteditable", "role", "data-lo-ask-bar"]) {
		const el = document.createElement("div");
		el.setAttribute(attribute, attribute === "role" ? "dialog" : "true");
		bar.appendChild(el);
		assert.equal(keyDown(el, "1").defaultPrevented, false);
		el.remove();
	}
	assert.deepEqual(drafts, []);
	for (const props of [{ answering: true }, { expanded: false }]) {
		const inactive = mountChoices(t, [choices], props);
		assert.equal(inactive.bar.querySelector("[aria-keyshortcuts], kbd"), null);
		assert.equal(keyDown(inactive.bar, "1").defaultPrevented, false);
		assert.equal(keyDown(inactive.bar, "3").defaultPrevented, false);
		assert.deepEqual(inactive.drafts, []);
	}
});

test("empty focused paired composer lets choice digits select AskBar options while arrows/Enter/non-empty typing stay strictly in composer, and Esc minimizes back to composer", async () => {
	const openRows = makeOpenRows([
		makeAsk("a-kb", [
			{
				id: "q1",
				question: "Choose color",
				options: [{ label: "Red" }, { label: "Blue" }],
			},
			{
				id: "q2",
				question: "Choose size",
				options: [{ label: "Small" }, { label: "Large" }],
			},
		]),
	]);

	const composer = document.createElement("textarea");
	document.body.appendChild(composer);
	const unregister = registerComposerFocus(
		() => composer.focus(),
		() => composer,
		"sess-kb",
	);

	let expandedState = true;
	let latestDrafts = {};
	const submitted = [];
	function Harness() {
		const [expanded, setExpanded] = useState(true);
		const [drafts, setDrafts] = useState({});
		expandedState = expanded;
		latestDrafts = drafts;
		return createElement(AskBar, {
			sessionId: "sess-kb",
			openRows,
			expanded,
			onSetExpanded: setExpanded,
			drafts,
			onDraftChange: (askId, next) =>
				setDrafts((cur) => ({ ...cur, [askId]: next })),
			onAnswer: async (askId, answers) => {
				submitted.push({ askId, answers });
				return { status: "sent" };
			},
		});
	}

	const view = mount(createElement(Harness));
	try {
		// 1. Arrows, Enter, out-of-range digit, and letters inside empty composer NEVER touch AskBar.
		composer.focus();
		for (const key of [
			"ArrowRight",
			"ArrowLeft",
			"ArrowDown",
			"Enter",
			"9",
			"o",
			"O",
			"a",
		]) {
			const ev = keyDown(composer, key);
			assert.equal(
				ev.defaultPrevented,
				false,
				`empty composer ${key} must not be hijacked`,
			);
		}
		assert.deepEqual(latestDrafts, {});
		assert.equal(counterText(view.host), "1 / 2");
		assert.equal(document.activeElement, composer);

		// 2. Typing digits when composer ALREADY has text (sentence, single space, or select-all) NEVER steals focus or selects AskBar.
		for (const value of ["Let's pick ", " ", "hello"]) {
			composer.value = value;
			if (value === "hello") composer.setSelectionRange(0, value.length);
			composer.focus();
			const ev = keyDown(composer, "1");
			assert.equal(
				ev.defaultPrevented,
				false,
				`composer with ${JSON.stringify(value)} must keep digit 1`,
			);
			assert.equal(document.activeElement, composer);
			assert.deepEqual(latestDrafts, {});
		}
		composer.value = "";

		// 3. Empty focused paired composer + `2` selects Blue and moves focus onto option 2; composer stays empty.
		composer.focus();
		const pick2 = keyDown(composer, "2");
		assert.equal(pick2.defaultPrevented, true);
		assert.deepEqual(latestDrafts["a-kb"]?.q1, ["Blue"]);
		assert.equal(
			document.activeElement?.getAttribute("data-ask-option"),
			"Blue",
		);
		assert.equal(composer.value, "");

		// 4. Immediate Enter on already-checked step 1 option advances to 2/2 with focus on step 2.
		const nextEv = keyDown(document.activeElement, "Enter");
		assert.equal(nextEv.defaultPrevented, true);
		assert.equal(counterText(view.host), "2 / 2");
		assert.equal(
			document.activeElement?.getAttribute("data-ask-option"),
			"Small",
		);

		// 5. Escape inside [data-lo-ask-bar] minimizes, calls preventDefault, and hands caret to composer.
		const escEvent = keyDown(document.activeElement, "Escape");
		assert.equal(escEvent.defaultPrevented, true);
		assert.equal(expandedState, false);
		assert.equal(
			document.activeElement,
			composer,
			"Escape returns focus cleanly to composer",
		);
		assert.deepEqual(submitted, []);
	} finally {
		unregister();
		view.unmount();
		composer.remove();
	}
});

test("AskBar external digit selects option from empty composer or unfocused composer with draft, then Enter submits and returns focus to composer", async (t) => {
	const openRows = makeOpenRows([
		makeAsk("a-single", [
			{
				id: "q1",
				question: "Choose color",
				options: [{ label: "Red" }, { label: "Blue" }],
			},
		]),
	]);

	const mountPaired = (sessionId, opts = {}) => {
		const composer = document.createElement("textarea");
		document.body.appendChild(composer);
		const unregister = registerComposerFocus(
			() => composer.focus(),
			() => composer,
			sessionId,
		);
		const submitted = [];
		let latestDrafts = {};
		function Harness() {
			const [drafts, setDrafts] = useState({});
			const [rows, setRows] = useState(openRows);
			latestDrafts = drafts;
			return createElement(AskBar, {
				sessionId,
				openRows: rows,
				expanded: true,
				onSetExpanded: () => {},
				drafts,
				onDraftChange: (askId, next) =>
					setDrafts((cur) => ({ ...cur, [askId]: next })),
				onAnswer: async (askId, answers) => {
					submitted.push({ askId, answers });
					if (opts.unmountOnAnswer) setRows([]);
					if (opts.onAnswerHook) await opts.onAnswerHook();
					return { status: "sent" };
				},
			});
		}
		const view = mount(createElement(Harness));
		let cleaned = false;
		const cleanup = () => {
			if (cleaned) return;
			cleaned = true;
			unregister();
			view.unmount();
			composer.remove();
		};
		t.after(cleanup);
		return {
			composer,
			view,
			submitted,
			getDrafts: () => latestDrafts,
			cleanup,
		};
	};

	// Case A: empty focused composer -> `1` selects Red & focuses it -> `Enter` submits and returns focus to composer (even when AskBar unmounts on settle).
	{
		const { composer, submitted, getDrafts, cleanup } = mountPaired(
			"sess-empty-submit",
			{
				unmountOnAnswer: true,
			},
		);
		try {
			composer.focus();
			const ev1 = keyDown(composer, "1");
			assert.equal(ev1.defaultPrevented, true);
			assert.deepEqual(getDrafts()["a-single"]?.q1, ["Red"]);
			assert.equal(
				document.activeElement?.getAttribute("data-ask-option"),
				"Red",
			);
			assert.equal(composer.value, "");

			const evEnter = keyDown(document.activeElement, "Enter");
			assert.equal(evEnter.defaultPrevented, true);
			await act(async () => Promise.resolve());
			assert.deepEqual(submitted, [
				{ askId: "a-single", answers: { q1: ["Red"] } },
			]);
			assert.equal(
				document.activeElement,
				composer,
				"Enter submit returns focus cleanly to paired composer",
			);
		} finally {
			cleanup();
		}
	}

	// Case B: empty focused composer + `3` (Other) opens and focuses textarea[data-ask-other].
	{
		const { composer, view, cleanup } = mountPaired("sess-other-shortcut");
		try {
			composer.focus();
			const ev3 = keyDown(composer, "3");
			assert.equal(ev3.defaultPrevented, true);
			const otherField = view.host.querySelector("textarea[data-ask-other]");
			assert.ok(otherField, "Other textarea opens on advertised digit");
			assert.equal(document.activeElement, otherField);
			// Typing `1` inside empty Other textarea must NOT hijack back to option 1.
			const evInOther = keyDown(otherField, "1");
			assert.equal(evInOther.defaultPrevented, false);
			assert.equal(document.activeElement, otherField);
		} finally {
			cleanup();
		}
	}

	// Case C: UNFOCUSED composer WITH draft text (focus on body or transcript div) -> `1` selects option 1, preserves draft -> `Enter` submits.
	{
		const { composer, submitted, getDrafts, cleanup } =
			mountPaired("sess-unfocused");
		const transcript = document.createElement("div");
		transcript.tabIndex = -1;
		document.body.appendChild(transcript);
		try {
			composer.value = "Wait let me check";
			transcript.focus();

			const ev1 = keyDown(transcript, "1");
			assert.equal(ev1.defaultPrevented, true);
			assert.deepEqual(getDrafts()["a-single"]?.q1, ["Red"]);
			assert.equal(
				document.activeElement?.getAttribute("data-ask-option"),
				"Red",
			);
			assert.equal(
				composer.value,
				"Wait let me check",
				"composer draft text stays untouched",
			);

			const evEnter = keyDown(document.activeElement, "Enter");
			assert.equal(evEnter.defaultPrevented, true);
			await act(async () => Promise.resolve());
			assert.deepEqual(submitted, [
				{ askId: "a-single", answers: { q1: ["Red"] } },
			]);
			assert.equal(document.activeElement, composer);
			assert.equal(composer.value, "Wait let me check");
		} finally {
			transcript.remove();
			cleanup();
		}
	}

	// Case D: User clicks elsewhere while async submit is in flight -> post-submit focus restore does NOT steal focus away.
	{
		let release;
		const otherControl = document.createElement("input");
		document.body.appendChild(otherControl);
		const { composer, cleanup } = mountPaired("sess-inflight", {
			onAnswerHook: () =>
				new Promise((resolve) => {
					release = resolve;
				}),
		});
		try {
			composer.focus();
			keyDown(composer, "1");
			keyDown(document.activeElement, "Enter");
			otherControl.focus();
			await act(async () => {
				release();
				await Promise.resolve();
			});
			assert.equal(
				document.activeElement,
				otherControl,
				"submit completion never steals focus if user clicked elsewhere while in flight",
			);
		} finally {
			otherControl.remove();
			cleanup();
		}
	}
});

test("AskBar multi-select and multi-step keyboard flows work end-to-end from empty composer", async (t) => {
	// 1. Multi-select (`multi: true`): `1` checks option 1 & focuses it, `2` checks option 2 & focuses it, `Enter` submits (never unchecks option 2).
	{
		const openRows = makeOpenRows([
			makeAsk("a-multi", [
				{
					id: "sections",
					question: "Include sections",
					multi: true,
					options: [{ label: "Progress" }, { label: "Risks" }],
				},
			]),
		]);
		const composer = document.createElement("textarea");
		document.body.appendChild(composer);
		const unregister = registerComposerFocus(
			() => composer.focus(),
			() => composer,
			"sess-multi",
		);
		const submitted = [];
		function Harness() {
			const [drafts, setDrafts] = useState({});
			return createElement(AskBar, {
				sessionId: "sess-multi",
				openRows,
				expanded: true,
				onSetExpanded: () => {},
				drafts,
				onDraftChange: (askId, next) =>
					setDrafts((cur) => ({ ...cur, [askId]: next })),
				onAnswer: async (askId, answers) => {
					submitted.push({ askId, answers });
					return { status: "sent" };
				},
			});
		}
		const view = mount(createElement(Harness));
		try {
			composer.focus();
			assert.equal(keyDown(composer, "1").defaultPrevented, true);
			assert.equal(
				document.activeElement?.getAttribute("data-ask-option"),
				"Progress",
			);
			assert.equal(
				document.activeElement?.getAttribute("aria-pressed"),
				"true",
			);

			assert.equal(keyDown(document.activeElement, "2").defaultPrevented, true);
			assert.equal(
				document.activeElement?.getAttribute("data-ask-option"),
				"Risks",
			);
			assert.equal(
				document.activeElement?.getAttribute("aria-pressed"),
				"true",
			);

			assert.equal(
				keyDown(document.activeElement, "Enter").defaultPrevented,
				true,
			);
			await act(async () => Promise.resolve());
			assert.deepEqual(submitted, [
				{ askId: "a-multi", answers: { sections: ["Progress", "Risks"] } },
			]);
			assert.equal(document.activeElement, composer);
		} finally {
			unregister();
			view.unmount();
			composer.remove();
		}
	}

	// 2. Multi-step (`1 / 2` -> `2 / 2`): from empty composer, `1` selects step 1 -> 200ms auto-advance moves focus to step 2 -> `2` selects step 2 -> `Enter` submits both.
	{
		const openRows = makeOpenRows([
			makeAsk("a-two-step", [
				{
					id: "q1",
					question: "Color",
					options: [{ label: "Red" }, { label: "Blue" }],
				},
				{
					id: "q2",
					question: "Size",
					options: [{ label: "Small" }, { label: "Large" }],
				},
			]),
		]);
		const composer = document.createElement("textarea");
		document.body.appendChild(composer);
		const unregister = registerComposerFocus(
			() => composer.focus(),
			() => composer,
			"sess-two-step",
		);
		const submitted = [];
		function Harness() {
			const [drafts, setDrafts] = useState({});
			return createElement(AskBar, {
				sessionId: "sess-two-step",
				openRows,
				expanded: true,
				onSetExpanded: () => {},
				drafts,
				onDraftChange: (askId, next) =>
					setDrafts((cur) => ({ ...cur, [askId]: next })),
				onAnswer: async (askId, answers) => {
					submitted.push({ askId, answers });
					return { status: "sent" };
				},
			});
		}
		const view = mount(createElement(Harness));
		t.after(() => {
			unregister();
			view.unmount();
			composer.remove();
		});

		composer.focus();
		assert.equal(keyDown(composer, "1").defaultPrevented, true);
		assert.equal(
			document.activeElement?.getAttribute("data-ask-option"),
			"Red",
		);
		await act(async () => sleep(ASK_BAR_AUTO_ADVANCE_MS + 30));
		assert.equal(counterText(view.host), "2 / 2");
		assert.equal(
			document.activeElement?.getAttribute("data-ask-option"),
			"Small",
		);

		assert.equal(keyDown(document.activeElement, "2").defaultPrevented, true);
		assert.equal(
			document.activeElement?.getAttribute("data-ask-option"),
			"Large",
		);
		assert.equal(
			keyDown(document.activeElement, "Enter").defaultPrevented,
			true,
		);
		await act(async () => Promise.resolve());
		assert.deepEqual(submitted, [
			{
				askId: "a-two-step",
				answers: { q1: ["Red"], q2: ["Large"] },
			},
		]);
		assert.equal(document.activeElement, composer);
	}
});

test("AskBar external digits stand down for composer holds, IME/modifiers/repeat, other editable inputs, overlays, inactive bars, and already-claimed events", (t) => {
	const openRows = makeOpenRows([
		makeAsk("a-guards", [
			{
				id: "q1",
				question: "Choose",
				options: [{ label: "Alpha" }, { label: "Beta" }],
			},
		]),
	]);
	const composer = document.createElement("textarea");
	document.body.appendChild(composer);
	const unregister = registerComposerFocus(
		() => composer.focus(),
		() => composer,
		"sess-guards",
	);
	let latestDrafts = {};
	function Harness({ expanded = true, answering = false }) {
		const [drafts, setDrafts] = useState({});
		latestDrafts = drafts;
		return createElement(AskBar, {
			sessionId: "sess-guards",
			openRows,
			expanded,
			answering,
			onSetExpanded: () => {},
			drafts,
			onDraftChange: (askId, next) =>
				setDrafts((cur) => ({ ...cur, [askId]: next })),
		});
	}
	const view = mount(createElement(Harness, {}));
	t.after(() => {
		unregister();
		view.unmount();
		composer.remove();
	});

	// 1. Composer hold attribute & aria-expanded="true" (even when empty).
	composer.focus();
	composer.setAttribute(COMPOSER_ASK_DIGIT_HOLD_ATTR, "");
	assert.equal(keyDown(composer, "1").defaultPrevented, false);
	composer.removeAttribute(COMPOSER_ASK_DIGIT_HOLD_ATTR);

	composer.setAttribute("aria-expanded", "true");
	assert.equal(keyDown(composer, "1").defaultPrevented, false);
	composer.removeAttribute("aria-expanded");

	// 2. IME, modifiers, repeat.
	for (const extra of [
		{ isComposing: true },
		{ keyCode: 229 },
		{ metaKey: true },
		{ ctrlKey: true },
		{ altKey: true },
		{ shiftKey: true },
		{ repeat: true },
	]) {
		assert.equal(keyDown(composer, "1", extra).defaultPrevented, false);
	}

	// 3. Other editable inputs (even when empty): search input, contenteditable child, ARIA textbox/combobox/searchbox/spinbutton, iframe, secret input.
	const sidebarSearch = document.createElement("input");
	const richHost = document.createElement("div");
	richHost.setAttribute("contenteditable", "true");
	const richChild = document.createElement("span");
	richHost.appendChild(richChild);
	const ariaTextbox = document.createElement("div");
	ariaTextbox.setAttribute("role", "textbox");
	const ariaTextboxChild = document.createElement("span");
	ariaTextbox.appendChild(ariaTextboxChild);
	const ariaCombobox = document.createElement("div");
	ariaCombobox.setAttribute("role", "combobox");
	const ariaSearchbox = document.createElement("div");
	ariaSearchbox.setAttribute("role", "searchbox");
	const ariaSpinbutton = document.createElement("div");
	ariaSpinbutton.setAttribute("role", "spinbutton");
	const iframe = document.createElement("iframe");
	const secretInput = document.createElement("input");
	secretInput.type = "password";
	secretInput.setAttribute("data-ask-secret", "s1");

	const editables = [
		sidebarSearch,
		richHost,
		richChild,
		ariaTextbox,
		ariaTextboxChild,
		ariaCombobox,
		ariaSearchbox,
		ariaSpinbutton,
		iframe,
		secretInput,
	];
	for (const el of [
		sidebarSearch,
		richHost,
		ariaTextbox,
		ariaCombobox,
		ariaSearchbox,
		ariaSpinbutton,
		iframe,
		secretInput,
	]) {
		document.body.appendChild(el);
	}
	t.after(() => {
		for (const el of [
			sidebarSearch,
			richHost,
			ariaTextbox,
			ariaCombobox,
			ariaSearchbox,
			ariaSpinbutton,
			iframe,
			secretInput,
		]) {
			el.remove();
		}
	});
	for (const el of editables) {
		assert.equal(
			isEditableEventTarget(el),
			true,
			`${el.tagName}[role=${el.getAttribute("role")}] is editable`,
		);
		assert.equal(keyDown(el, "1").defaultPrevented, false);
	}
	// Verify `contenteditable="false"` island inside a contenteditable host is NOT misclassified.
	const nonEditableIsland = document.createElement("button");
	nonEditableIsland.setAttribute("contenteditable", "false");
	richHost.appendChild(nonEditableIsland);
	assert.equal(isEditableEventTarget(nonEditableIsland), false);
	nonEditableIsland.remove();

	// 4. Open modal, command palette, open menu, and Radix popper content wrapper.
	const modal = document.createElement("div");
	modal.setAttribute("role", "dialog");
	modal.setAttribute("data-state", "open");
	document.body.appendChild(modal);
	assert.equal(keyDown(composer, "1").defaultPrevented, false);
	assert.equal(keyDown(document.body, "1").defaultPrevented, false);
	modal.remove();

	const palette = document.createElement("div");
	palette.setAttribute("data-command-palette", "");
	document.body.appendChild(palette);
	assert.equal(keyDown(composer, "1").defaultPrevented, false);
	palette.remove();

	const menu = document.createElement("div");
	menu.setAttribute("role", "menu");
	menu.setAttribute("data-state", "open");
	document.body.appendChild(menu);
	assert.equal(keyDown(composer, "1").defaultPrevented, false);
	menu.remove();

	const popper = document.createElement("div");
	popper.setAttribute("data-radix-popper-content-wrapper", "");
	const popperBtn = document.createElement("button");
	popper.appendChild(popperBtn);
	document.body.appendChild(popper);
	assert.equal(keyDown(popperBtn, "1").defaultPrevented, false);
	popper.remove();

	// 5. Already defaultPrevented (e.g. inline choice card claimed the digit first in bubble phase).
	const transcriptHost = document.createElement("div");
	const inlineCardClaimer = (e) => e.preventDefault();
	transcriptHost.addEventListener("keydown", inlineCardClaimer);
	document.body.appendChild(transcriptHost);
	t.after(() => {
		transcriptHost.removeEventListener("keydown", inlineCardClaimer);
		transcriptHost.remove();
	});
	const claimedEv = keyDown(transcriptHost, "1");
	assert.equal(claimedEv.defaultPrevented, true);
	assert.deepEqual(
		latestDrafts,
		{},
		"already-claimed inline choice press must not also select AskBar option",
	);

	// 6. Minimized AskBar (`expanded: false`) and busy AskBar (`answering: true`) ignore external `1`.
	view.rerender(createElement(Harness, { expanded: false }));
	assert.equal(keyDown(composer, "1").defaultPrevented, false);
	assert.equal(keyDown(document.body, "1").defaultPrevented, false);

	view.rerender(createElement(Harness, { expanded: true, answering: true }));
	assert.equal(keyDown(composer, "1").defaultPrevented, false);
	assert.equal(keyDown(document.body, "1").defaultPrevented, false);
	assert.deepEqual(latestDrafts, {});
});

test("AskBar external digits enforce multi-pane isolation between primary chat, right-slot panes, and side conversations", (t) => {
	const primaryRows = makeOpenRows([
		makeAsk("a-primary", [
			{
				id: "q1",
				question: "Primary",
				options: [{ label: "P1" }, { label: "P2" }],
			},
		]),
	]);
	const sideRows = makeOpenRows([
		makeAsk("a-side", [
			{
				id: "q1",
				question: "Side",
				options: [{ label: "S1" }, { label: "S2" }],
			},
		]),
	]);

	const primaryComposer = document.createElement("textarea");
	document.body.appendChild(primaryComposer);
	const unregPrimary = registerComposerFocus(
		() => primaryComposer.focus(),
		() => primaryComposer,
		"sess-primary",
	);

	const sidePane = document.createElement("div");
	sidePane.setAttribute("data-side-session", "sess-side");
	const sideTranscript = document.createElement("div");
	sideTranscript.tabIndex = -1;
	const sideComposer = document.createElement("textarea");
	const sideBarHost = document.createElement("div");
	sidePane.append(sideTranscript, sideBarHost, sideComposer);
	document.body.appendChild(sidePane);
	const unregSide = registerComposerFocus(
		() => sideComposer.focus(),
		() => sideComposer,
		"sess-side",
	);

	const canvasPane = document.createElement("div");
	canvasPane.setAttribute("data-canvas-shortcuts", "");
	const canvasChild = document.createElement("div");
	canvasPane.appendChild(canvasChild);
	document.body.appendChild(canvasPane);

	const askDrawer = document.createElement("div");
	askDrawer.setAttribute("data-ask-drawer", "fleet");
	const askDrawerChild = document.createElement("button");
	askDrawer.appendChild(askDrawerChild);
	document.body.appendChild(askDrawer);

	const canvasDock = document.createElement("div");
	canvasDock.setAttribute("data-tour-tag", "canvas-dock");
	const canvasDockChild = document.createElement("div");
	canvasDock.appendChild(canvasDockChild);
	document.body.appendChild(canvasDock);

	let primaryDrafts = {};
	let sideDrafts = {};
	function PrimaryHarness() {
		const [drafts, setDrafts] = useState({});
		primaryDrafts = drafts;
		return createElement(AskBar, {
			sessionId: "sess-primary",
			openRows: primaryRows,
			expanded: true,
			onSetExpanded: () => {},
			drafts,
			onDraftChange: (askId, next) =>
				setDrafts((cur) => ({ ...cur, [askId]: next })),
		});
	}
	function SideHarness() {
		const [drafts, setDrafts] = useState({});
		sideDrafts = drafts;
		return createElement(AskBar, {
			sessionId: "sess-side",
			openRows: sideRows,
			expanded: true,
			onSetExpanded: () => {},
			drafts,
			onDraftChange: (askId, next) =>
				setDrafts((cur) => ({ ...cur, [askId]: next })),
		});
	}

	const primaryView = mount(createElement(PrimaryHarness));
	const sideRoot = createRoot(sideBarHost);
	act(() => {
		sideRoot.render(createElement(SideHarness));
	});
	t.after(() => {
		act(() => sideRoot.unmount());
		primaryView.unmount();
		unregPrimary();
		unregSide();
		primaryComposer.remove();
		sidePane.remove();
		canvasPane.remove();
		askDrawer.remove();
		canvasDock.remove();
	});

	// 1. Primary AskBar ignores right-slot panes: canvas, fleet ask drawer, canvas-dock.
	for (const el of [canvasChild, askDrawerChild, canvasDockChild]) {
		assert.equal(keyDown(el, "1").defaultPrevented, false);
	}
	assert.deepEqual(primaryDrafts, {});
	assert.deepEqual(sideDrafts, {});

	// 2. Side pane empty composer `1` selects ONLY side AskBar (not primary).
	sideComposer.focus();
	assert.equal(keyDown(sideComposer, "1").defaultPrevented, true);
	assert.deepEqual(sideDrafts["a-side"]?.q1, ["S1"]);
	assert.deepEqual(primaryDrafts, {});

	// 3. Side pane non-editable transcript `2` updates ONLY side AskBar.
	sideTranscript.focus();
	assert.equal(keyDown(sideTranscript, "2").defaultPrevented, true);
	assert.deepEqual(sideDrafts["a-side"]?.q1, ["S2"]);
	assert.deepEqual(primaryDrafts, {});

	// 4. Primary empty composer `1` selects ONLY primary AskBar (not side).
	primaryComposer.focus();
	assert.equal(keyDown(primaryComposer, "1").defaultPrevented, true);
	assert.deepEqual(primaryDrafts["a-primary"]?.q1, ["P1"]);
	assert.deepEqual(sideDrafts["a-side"]?.q1, ["S2"]);

	// 5. `document.body` `2` selects ONLY primary AskBar; side AskBar ignores `document.body`.
	assert.equal(
		askBarClaimsExternalDigitKey({
			event: new KeyboardEvent("keydown", { key: "2" }),
			root: sideBarHost.querySelector("[data-lo-ask-bar]"),
			pairedComposer: sideComposer,
		}),
		false,
	);
	assert.equal(keyDown(document.body, "2").defaultPrevented, true);
	assert.deepEqual(primaryDrafts["a-primary"]?.q1, ["P2"]);
	assert.deepEqual(sideDrafts["a-side"]?.q1, ["S2"]);
});

test("panel.ask focuses/toggles AskBar in an active session with open asks and toggles Fleet Asks otherwise", () => {
	// 1. Active session with open asks -> expands & requests focus on AskBar.
	useUiPreferencesStore.setState({
		rightSlotRoute: { mounted: true, session: true, sessionOpenAsks: 2 },
		askBarModeBySession: { "sess-a": "minimized" },
	});
	assert.equal(
		runWorkspacePanelAction("ask", {
			sessionId: "sess-a",
			askScope: "session",
			via: "chord",
		}),
		true,
	);
	assert.equal(
		useUiPreferencesStore.getState().askBarModeBySession["sess-a"],
		"expanded",
	);
	assert.equal(
		useUiPreferencesStore.getState().askBarFocusIntent?.sessionId,
		"sess-a",
	);
	assert.equal(
		useUiPreferencesStore.getState().isAskDrawerOpen,
		false,
		"session panel.ask does not open right-slot Fleet AskDrawer",
	);

	// 2. Active session with 0 open asks -> toggles Fleet Asks drawer.
	useUiPreferencesStore.setState({
		rightSlotRoute: { mounted: true, session: true, sessionOpenAsks: 0 },
		isAskDrawerOpen: false,
	});
	assert.equal(
		runWorkspacePanelAction("ask", {
			sessionId: "sess-a",
			askScope: "session",
			via: "chord",
		}),
		true,
	);
	assert.equal(useUiPreferencesStore.getState().isAskDrawerOpen, true);
	assert.equal(useUiPreferencesStore.getState().askDrawerScope, "fleet");

	// 3. Draft (no session) -> toggles Fleet Asks drawer closed.
	assert.equal(
		runWorkspacePanelAction("ask", {
			sessionId: undefined,
			askScope: "fleet",
			via: "chord",
		}),
		true,
	);
	assert.equal(useUiPreferencesStore.getState().isAskDrawerOpen, false);
});

test("chat-content.tsx mounts AskBar and no longer mounts session AskDrawer", () => {
	const content = readFileSync(
		"src/renderer/src/features/chat/components/chat-content.tsx",
		"utf8",
	);
	assert.equal(
		RE_ASK_DRAWER_MOUNT.test(content),
		false,
		"session AskDrawer mount retired from chat-content.tsx",
	);
	assert.equal(
		RE_ASK_BAR_MOUNT.test(content),
		true,
		"AskBar mounted in chat-content.tsx",
	);
});

test("AskBrowserHandoffButton renders sanitized PNG favicon with TabMark fallback, deduplicates non-distinct titles, and keeps same-title tab indices distinct", async (t) => {
	const rig = mountBrowserAsks(t);
	await rig.flush();
	const validPng =
		"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";

	const pushTabs = async (tabs) => {
		// Override the browser projection read and trigger onStateChanged subscribers.
		const currentState = await window.api.browser.state();
		window.api.browser.state = async () => ({ ...currentState, tabs });
		await rig.project();
	};

	// Two tabs with identical titles show distinct #7 vs #8 indices.
	const cue7 = rig.get("[data-lo-ask-browser-handoff]");
	assert.equal(cue7.textContent, "Open in browser Review fixture.test · #7");
	assert.ok(
		cue7.querySelector('[data-tour-tag="browser-tab-mark"]'),
		"absent favicon renders TabMark fallback",
	);
	assert.equal(cue7.querySelector("[data-lo-ask-browser-favicon]"), null);

	rig.press("next");
	await rig.acknowledge(8);
	const cue8 = rig.get("[data-lo-ask-browser-handoff]");
	assert.equal(cue8.textContent, "Open in browser Review fixture.test · #8");
	rig.press("prev");
	await rig.acknowledge(7);

	const baseTab = {
		tabId: 7,
		title: "Review",
		url: "https://fixture.test/private/path?secret=1",
		sessionId: rig.owner,
		owner: "agent",
		active: false,
		restored: false,
		handedOver: false,
		failed: false,
		loading: false,
		audible: false,
		muted: false,
		browserHandoff: { origin: rig.proof(7).origin, key: rig.proof(7).key },
	};

	// Valid PNG data URL renders favicon img; error falls back to TabMark.
	await pushTabs([{ ...baseTab, favicon: validPng }]);
	const img = rig.get(
		"[data-lo-ask-browser-handoff] [data-lo-ask-browser-favicon]",
	);
	assert.equal(img?.tagName, "IMG");
	assert.equal(img.getAttribute("src"), validPng);
	assert.equal(img.getAttribute("alt"), "");
	assert.ok(
		!rig.get("[data-lo-ask-browser-handoff]").outerHTML.includes(baseTab.url),
	);
	await act(async () => {
		img.dispatchEvent(new window.Event("error"));
	});
	assert.equal(
		rig.get("[data-lo-ask-browser-handoff] [data-lo-ask-browser-favicon]"),
		null,
		"broken favicon falls back to TabMark",
	);
	assert.ok(
		rig.get('[data-lo-ask-browser-handoff] [data-tour-tag="browser-tab-mark"]'),
	);

	// Valid lo-favicon://<32-hex>/ URL renders favicon img too.
	const validProtocolFavicon = `lo-favicon://${"a1b2c3d4".repeat(4)}/`;
	await pushTabs([{ ...baseTab, favicon: validProtocolFavicon }]);
	const protoImg = rig.get(
		"[data-lo-ask-browser-handoff] [data-lo-ask-browser-favicon]",
	);
	assert.equal(protoImg?.tagName, "IMG");
	assert.equal(protoImg.getAttribute("src"), validProtocolFavicon);
	assert.equal(protoImg.getAttribute("alt"), "");

	// Non-allowlisted favicons (remote URL, SVG data URL, or malformed lo-favicon://) are rejected defensively.
	for (const badFavicon of [
		"https://fixture.test/favicon.png",
		"data:image/svg+xml;base64,PHN2Zy8+",
		"lo-favicon://bad/",
		`lo-favicon://${"a1b2c3d4".repeat(4)}/?q=1`,
		`lo-favicon://${"A1B2C3D4".repeat(4)}/`,
	]) {
		await pushTabs([{ ...baseTab, favicon: badFavicon }]);
		assert.equal(
			rig.get("[data-lo-ask-browser-handoff] [data-lo-ask-browser-favicon]"),
			null,
			`must reject non-allowlisted favicon ${badFavicon}`,
		);
		assert.ok(
			rig.get(
				'[data-lo-ask-browser-handoff] [data-tour-tag="browser-tab-mark"]',
			),
		);
	}

	// Empty, generic "New tab", host-equal, url-equal, and Chromium scheme-stripped
	// URL titles fall back to host without duplicating host or leaking path/query.
	for (const title of [
		"",
		"   ",
		"New tab",
		"fixture.test",
		baseTab.url,
		"fixture.test/oauth/callback?code=secret123",
		"fixture.test/",
		"https://fixture.test/sign-in?token=abc",
		"fixture.test?code=secret123",
		"fixture.test#frag",
	]) {
		await pushTabs([{ ...baseTab, title, favicon: validPng }]);
		const cue = rig.get("[data-lo-ask-browser-handoff]");
		assert.equal(cue.textContent, "Open in browser fixture.test #7");
		assert.deepEqual(
			Array.from(
				cue.querySelectorAll('bdi[dir="ltr"]'),
				(run) => run.textContent,
			),
			["fixture.test", "#7"],
		);
		for (const leaked of [
			baseTab.url,
			"/oauth/callback",
			"secret123",
			"fixture.test/",
			"/sign-in",
			"token=abc",
			"?code=",
			"#frag",
		]) {
			assert.ok(
				!cue.outerHTML.includes(leaked),
				`cue outerHTML must not leak ${leaked} for title ${JSON.stringify(title)}`,
			);
		}
	}

	// Trailing-slash mismatch against a scheme-stripped tab.url is also rejected.
	await pushTabs([
		{
			...baseTab,
			url: "https://fixture.test/oauth/callback?code=secret123/",
			title: "fixture.test/oauth/callback?code=secret123",
			favicon: validPng,
		},
	]);
	const slashCue = rig.get("[data-lo-ask-browser-handoff]");
	assert.equal(slashCue.textContent, "Open in browser fixture.test #7");
	assert.ok(!slashCue.outerHTML.includes("/oauth/callback"));
	assert.ok(!slashCue.outerHTML.includes("secret123"));
	assert.ok(
		slashCue.classList.contains("relative"),
		"handoff button anchors .sr-only children via position: relative",
	);
	assert.ok(
		slashCue.innerHTML.includes("@[22rem]/handoff:not-sr-only"),
		"card density reveals 'Open in browser' only at >= 22rem",
	);
});

test("AskBar and card-density AskBrowserHandoffButton apply compact-height (<= 760px) spacing budget", async (t) => {
	const rig = mountBrowserAsks(t);
	await rig.flush();
	const bar = rig.get("[data-lo-ask-bar]");
	const cue = rig.get("[data-lo-ask-browser-handoff]");
	const body = rig.get("[data-lo-ask-bar-body]");
	const header = rig.get("[data-lo-ask-bar-counter]")?.parentElement
		?.parentElement;
	const footer = rig.get("[data-lo-ask-bar-status]")?.parentElement
		?.parentElement;

	assert.ok(bar.contains(header), "header belongs to AskBar");
	assert.ok(bar.contains(footer), "footer belongs to AskBar");
	assert.equal(
		cue.classList.contains("my-1"),
		false,
		"card-density handoff button drops redundant outer my-1",
	);
	assert.equal(
		cue.classList.contains("[@media(max-height:760px)]:py-1"),
		true,
		"card-density handoff button tightens vertical padding at <= 760px",
	);
	assert.equal(
		header?.classList.contains("[@media(max-height:760px)]:h-8"),
		true,
		"AskBar header row compacts from h-9 to h-8 at <= 760px",
	);
	assert.equal(
		body.classList.contains("[@media(max-height:760px)]:pb-1"),
		true,
		"AskBar scroll body compacts bottom padding at <= 760px",
	);
	assert.equal(
		footer?.classList.contains("[@media(max-height:760px)]:py-1"),
		true,
		"AskBar footer row compacts vertical padding at <= 760px",
	);

	const chatContent = readFileSync(
		"src/renderer/src/features/chat/components/chat-content.tsx",
		"utf8",
	);
	assert.equal(
		RE_ASK_BAR_COMPACT_WRAPPER.test(chatContent),
		true,
		"chat-content.tsx AskBar outer wrapper compacts top padding at <= 760px",
	);
});
