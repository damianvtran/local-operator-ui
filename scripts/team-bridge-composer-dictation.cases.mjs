import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Module from "node:module";
import { afterEach, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * Team Bridge's composer, as a DICTATION surface: the microphone, the recording
 * strip in the control row, and the take that becomes text.
 *
 * WHAT IS MOCKED, stated so nobody reads more into a green run: the microphone
 * and the recorder are `team-bridge-dictation.fixtures.ts`' scripted take, and
 * the transcription relay is that fixture's `desktop.media`. JSDOM has no
 * layout, so this file asserts STRUCTURE - which row the strip lives in, and
 * that the bar holds the same two children in every state - never a height.
 * The heights are measured from the live DOM in the story captures and quoted
 * in the PR body; a JSDOM number here would be an invented one.
 */
const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
globalThis.window = dom.window;
/*
 * The preload surface, inert but present: the speech manager registers a
 * keyboard listener through it on mount. The same stand-in the sibling
 * Team Bridge suites state.
 */
dom.window.electron = {
	ipcRenderer: {
		on: () => () => {},
		removeListener: () => {},
		send: () => {},
		invoke: async () => ({}),
	},
};
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
for (const name of [
	"HTMLElement",
	"Element",
	"Node",
	"NodeFilter",
	"MutationObserver",
	"DocumentFragment",
	"CustomEvent",
	"HTMLInputElement",
	"HTMLButtonElement",
	"HTMLTextAreaElement",
	"MouseEvent",
	"KeyboardEvent",
	"FocusEvent",
	"FileReader",
	"Blob",
	"File",
	"Event",
])
	globalThis[name] = dom.window[name];
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
globalThis.getComputedStyle = dom.window.getComputedStyle;
// JSDOM ships no canvas backend; default `getContext` to null so non-canvas
// dictation cases do not emit "Not implemented: HTMLCanvasElement.prototype.getContext"
// on stderr. Canvas-metering tests override and restore this per test.
dom.window.HTMLCanvasElement.prototype.getContext = () => null;
globalThis.requestAnimationFrame = (callback) =>
	setTimeout(() => callback(0), 0);
globalThis.cancelAnimationFrame = clearTimeout;
/*
 * JSDOM'S `File` HAS NO `arrayBuffer`, which the transcription client calls
 * before handing bytes to the relay. A shim is honest here: the fixture's relay
 * reads no bytes, so what is under test is the CALL, not the encoding.
 */
class FileShim {
	constructor(parts, name, options = {}) {
		this.name = name;
		this.type = options.type ?? "";
		// Keep the source Blob identity so Retry can prove it reused the take.
		this.take = parts[0];
		const blob = new dom.window.Blob(parts, options);
		this.size = blob.size;
	}
	async arrayBuffer() {
		return new ArrayBuffer(0);
	}
}
globalThis.File = FileShim;

/*
 * THE RELAY THE FIXTURE REPLACES HAS TO EXIST FIRST: `installDictationFixture`
 * patches `window.api.desktop.media`, and a renderer with no `api` at all
 * would silently take the fixture's other arm and post to a dev proxy that
 * JSDOM does not have.
 */
dom.window.api = { desktop: {} };

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");

const sidebarRole = readFileSync(
	"src/renderer/src/features/chat/components/chat-sidebar.tsx",
	"utf8",
).match(/export const rowCurrent =\s*("[^"]+")/)?.[1];
assert.ok(sidebarRole);
const bundle = await build({
	stdin: {
		contents: `export {TeamBridgeComposer} from "./src/renderer/src/features/team-bridge/team-bridge-composer";
 export {TeamBridgeThreadPaneView} from "./src/renderer/src/features/team-bridge/team-bridge-thread-pane";
 export {AudioRecordingIndicator} from "./src/renderer/src/features/chat/components/audio-recording-indicator";
 export {installDictationFixture} from "./src/renderer/src/features/team-bridge/team-bridge-dictation.fixtures";
 export {TranscriptionApi} from "./src/renderer/src/shared/api/local-operator/transcription-api";
 export {MIN_DICTATION_CLIP_MS} from "./src/renderer/src/shared/hooks/use-draft-dictation";
 export {useConversationInputStore} from "./src/renderer/src/shared/store/conversation-input-store";
 export {MentionSourceContext} from "./src/renderer/src/features/team-bridge/mentions/mention-context";
 export {QueryClient, QueryClientProvider} from "@tanstack/react-query";
 export {setLocale} from "./src/i18n";
 export {resolvePushToTalkBinding} from "./src/renderer/src/shared/hooks/use-speech-to-text-manager";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "cjs",
	platform: "node",
	external: ["@tanstack/react-query", "react", "react-dom"],
	define: { "import.meta.env": "__viteEnv" },
	banner: { js: "const __viteEnv = {};" },
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
		".ttf": "empty",
		".woff": "empty",
		".woff2": "empty",
		".eot": "empty",
	},
	plugins: [
		{
			name: "chat-sidebar-stub",
			setup(plugin) {
				plugin.onResolve({ filter: /chat\/components\/chat-sidebar$/ }, () => ({
					path: "sidebar-role",
					namespace: "stub",
				}));
				plugin.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
					contents: `export const rowCurrent = ${sidebarRole};`,
					loader: "js",
				}));
			},
		},
	],
	tsconfig: "tsconfig.app.json",
	write: false,
});
const compiledPath = `${process.cwd()}/scripts/team-bridge-composer-dictation-runtime.cjs`;
const compiled = new Module(compiledPath);
compiled.filename = compiledPath;
compiled.paths = Module._nodeModulePaths(process.cwd());
compiled._compile(bundle.outputFiles[0].text, compiled.filename);
const m = compiled.exports;
m.setLocale("en");

const CONVERSATION = "dictation-test-row";

let service;
let container;
let root;
let restore = () => {};

const mount = async (outcome, onSendMessage = () => true, thread = null) => {
	restore = m.installDictationFixture(outcome);
	service = new m.QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root.render(
			React.createElement(
				m.QueryClientProvider,
				{ client: service },
				React.createElement(m.TeamBridgeComposer, {
					conversationId: CONVERSATION,
					placeholder: "Message",
					canAttach: true,
					recordingProbe: {
						canUseRadientSpeech: true,
						speechBlock: "checking",
					},
					onSendMessage,
				}),
				thread,
			),
		);
	});
};

const mic = () =>
	container.querySelector('button[aria-label="Start recording"]');

const controls = () => container.querySelector("[data-composer-controls]");
const strip = () => container.querySelector("[data-dictation-strip]");
const waveform = () => container.querySelector("[data-dictation-waveform]");
const bar = () => container.querySelector("[data-composer-bar]");

/*
 * JSDOM HAS NO PointerEvent, and React's `onPointerDown`/`onPointerUp` are plain
 * listeners on those event names - so a MouseEvent carrying `pointerId` is the
 * same dispatch the browser makes, without an engine jsdom does not ship.
 */
const pointer = (type) => {
	const event = new dom.window.MouseEvent(type, { bubbles: true, button: 0 });
	Object.defineProperty(event, "pointerId", { value: 1 });
	return event;
};

/** A press a reader makes: a tap, so the take stays live. */
const pressMic = async (button = mic()) => {
	await act(async () => {
		button.dispatchEvent(pointer("pointerdown"));
		button.dispatchEvent(pointer("pointerup"));
	});
};

const click = async (element) => {
	await act(async () => {
		element.dispatchEvent(
			new dom.window.MouseEvent("click", { bubbles: true }),
		);
	});
};

beforeEach(() => {
	m.useConversationInputStore.setState({ inputByConversation: {} });
});

afterEach(async () => {
	if (root) await act(async () => root.unmount());
	container?.remove();
	service?.clear();
	restore();
	root = undefined;
	container = undefined;
});

async function mountedPair(
	t,
	outcome = { kind: "text", text: "spoken reply" },
) {
	const sent = [];
	let closes = 0;
	m.useConversationInputStore
		.getState()
		.setComposerText(CONVERSATION, "channel draft");
	await mount(
		outcome,
		(text) => sent.push(text),
		React.createElement(m.TeamBridgeThreadPaneView, {
			root: {
				id: "bcmsg_root0001",
				conversation_id: CONVERSATION,
				seq: 1,
				sender: { account_id: "acct_a", kind: "human", display_label: "Ada" },
				body: "Question",
				origin: "human",
				created_at: "2026-10-21T10:00:00Z",
			},
			conversationId: CONVERSATION,
			tenantId: "tenant_a",
			accountId: "acct_captured",
			state: "ready",
			replies: [],
			labelFor: (sender) => sender.display_label,
			onClose: () => closes++,
			onRetry() {},
			onSend: async (text) => sent.push(text),
			recordingProbe: { canUseRadientSpeech: true, speechBlock: "checking" },
		}),
	);
	const thread = container.querySelector('[data-bridge-composer="thread"]');
	const reply = thread.querySelector("textarea");
	const channel = bar().querySelector("textarea");
	const threadMic = () =>
		thread.querySelector('button[aria-label="Start recording"]');
	let now = performance.now();
	t.mock.method(performance, "now", () => now);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const key = async (key, type = "keydown", repeat = false, target = reply) => {
		await act(async () => {
			target.dispatchEvent(
				new KeyboardEvent(type, {
					key,
					bubbles: true,
					cancelable: true,
					repeat,
				}),
			);
		});
	};
	return {
		sent,
		closed: () => closes,
		reply,
		channel,
		threadMic,
		thread,
		key,
		advance: () => {
			now += m.MIN_DICTATION_CLIP_MS + 1;
		},
	};
}

test("a dictation keypress belongs to the take until release, not to the newly idle thread", async (t) => {
	const { reply, channel, threadMic, thread, sent, closed, key, advance } =
		await mountedPair(t);
	await act(async () => {
		reply.focus();
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		).set.call(reply, "typed");
		reply.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await pressMic(threadMic());
	assert.ok(thread.querySelector("[data-dictation-strip]"));
	assert.equal(bar().querySelector("[data-dictation-strip]"), null);
	assert.equal(
		mic().disabled,
		true,
		"the channel cannot start a competing capture",
	);
	advance();
	await key("Escape");
	await act(async () => t.mock.timers.runAll());
	await key("Escape", "keydown", true);
	assert.equal(closed(), 0, "a held cancel cannot close the pane");
	await key("Escape", "keyup");
	assert.equal(strip(), null);
	assert.equal(reply.value, "typed");
	assert.equal(mic().disabled, false);
	// Even without a transcript (too short), a repeat must not post typed text.
	await pressMic(threadMic());
	await key("Enter");
	await key("Enter", "keydown", true);
	await key("Enter", "keyup");
	assert.deepEqual(sent, []);
	assert.equal(reply.value, "typed");
	await pressMic(threadMic());
	advance();
	await key("Enter");
	await act(async () => t.mock.timers.runAll());
	assert.equal(reply.value, "typed spoken reply");
	await key("Enter", "keydown", true);
	await key("Enter", "keyup");
	assert.equal(channel.value, "channel draft");
	assert.deepEqual(sent, [], "confirm inserts text, not a message");
	await key("Enter");
	assert.deepEqual(sent, ["typed spoken reply"]);
	await key("Escape");
	assert.equal(closed(), 1, "the idle pane still owns Escape");
});

test("retiring thread buttons return the shortcut to the reply, not to a hidden or deliberately unfocused channel", async (t) => {
	const {
		reply,
		channel,
		threadMic,
		thread,
		advance,
		sent,
		key: pressKey,
		closed,
	} = await mountedPair(t);
	const { code, key } = m.resolvePushToTalkBinding();
	const chord = async (type) =>
		act(async () => {
			window.dispatchEvent(
				new KeyboardEvent(type, { bubbles: true, code, key }),
			);
		});
	const finish = async (action) => {
		const button = thread.querySelector(
			`button[aria-label="${action} recording"]`,
		);
		button.focus();
		await click(button);
		assert.ok(
			document.activeElement === reply,
			`focus: ${document.activeElement.tagName}`,
		);
	};
	const button = threadMic();
	button.focus();
	await click(button);
	assert.ok(
		document.activeElement === reply,
		`focus: ${document.activeElement.tagName}`,
	);
	await finish("Cancel");
	await chord("keydown");
	await pressKey("Escape");
	await pressKey("Escape", "keydown", true);
	await pressKey("Escape", "keyup");
	await chord("keyup");
	assert.equal(closed(), 0, "hold cancel repeats cannot close the thread");
	await act(async () => t.mock.timers.tick(m.MIN_DICTATION_CLIP_MS));
	await chord("keydown");
	advance();
	await finish("Confirm");
	channel.focus();
	await act(async () => t.mock.timers.tick(m.MIN_DICTATION_CLIP_MS));
	assert.ok(
		document.activeElement === channel,
		"late transcript must not steal focus",
	);
	assert.equal(reply.value, "spoken reply");
	await chord("keyup");
	await chord("keydown");
	assert.ok(
		bar().querySelector("[data-dictation-strip]"),
		"explicit channel handoff",
	);
	await chord("keyup");
	await act(async () => t.mock.timers.tick(m.MIN_DICTATION_CLIP_MS));
	await pressMic(threadMic());
	advance();
	await finish("Confirm");
	await act(async () => t.mock.timers.tick(m.MIN_DICTATION_CLIP_MS));
	await chord("keydown");
	assert.ok(
		thread.querySelector("[data-dictation-strip]"),
		"the follow-up is still a reply",
	);
	await chord("keyup");
	await act(async () => t.mock.timers.tick(m.MIN_DICTATION_CLIP_MS));
	reply.blur();
	bar().style.visibility = "hidden";
	await chord("keydown");
	assert.ok(!strip(), "no hidden channel fallback");
	await chord("keyup");
	assert.equal(channel.value, "channel draft");
	assert.deepEqual(sent, []);
});

for (const active of ["thread", "channel"]) {
	test(`a processing sibling yields body keys to the live ${active} mic`, async (t) => {
		const { threadMic, thread, advance, key, sent } = await mountedPair(t, {
			kind: "pending",
		});
		const channelMic = () =>
			bar().querySelector('button[aria-label="Start recording"]');
		const [first, second] =
			active === "thread" ? [channelMic, threadMic] : [threadMic, channelMic];
		const firstBox = active === "thread" ? bar() : thread;
		const live = active === "thread" ? thread : bar();
		await pressMic(first());
		advance();
		await click(
			firstBox.querySelector('button[aria-label="Confirm recording"]'),
		);
		await act(async () => t.mock.timers.runAll());
		assert.ok(!first());
		for (const name of ["Escape", "Enter"]) {
			await pressMic(second());
			assert.ok(live.querySelector("[data-dictation-strip]"));
			document.activeElement.blur();
			assert.ok(document.activeElement === document.body);
			await key(name, "keydown", false, document.body);
			await act(async () => t.mock.timers.runAll());
			assert.ok(!live.querySelector("[data-dictation-strip]"), name);
			await key(name, "keyup", false, document.body);
		}
		assert.deepEqual(sent, []);
	});
}

test("the idle bar carries a microphone and NO recording strip", async () => {
	await mount({ kind: "text", text: "" });
	assert.ok(mic(), "the idle bar offers a microphone");
	assert.equal(
		strip(),
		null,
		"no strip stands in the bar while nothing is recording",
	);
	/*
	 * THE BAR IS TWO CHILDREN AT REST - the field and the control row. The bar
	 * must not grow a third: that reserved row under the composer is the dead
	 * strip the operator reported, and it is invisible at rest by construction.
	 */
	assert.deepEqual(
		[...bar().children].map((child) => child.tagName.toLowerCase()),
		["textarea", "div"],
	);
});

test("a press puts the strip INSIDE the control row, not under the bar", async () => {
	await mount({ kind: "pending" });
	await pressMic();
	const live = strip();
	assert.ok(live, "the recording strip is up");
	assert.equal(
		live.parentElement,
		controls(),
		"the strip occupies the control row; it is not a row of its own",
	);
	assert.match(live.textContent ?? "", /Recording/);
	assert.match(
		live.textContent ?? "",
		/\d:\d\d/,
		"the strip carries the elapsed reading",
	);
	assert.ok(
		container.querySelector('button[aria-label="Confirm recording"]'),
		"the strip offers Confirm",
	);
	assert.ok(
		container.querySelector('button[aria-label="Cancel recording"]'),
		"the strip offers Cancel",
	);
	// The bar still holds exactly the field and the control row.
	assert.equal(bar().children.length, 2);
});

test("cancel discards the take: no transcription, no text, strip gone", async () => {
	let requests = 0;
	await mount({ kind: "text", text: "should never arrive" });
	const bridge = globalThis.window;
	const original = bridge.api?.desktop?.media;
	if (bridge.api?.desktop)
		bridge.api.desktop.media = async (...args) => {
			requests += 1;
			return original(...args);
		};
	await pressMic();
	await click(container.querySelector('button[aria-label="Cancel recording"]'));
	assert.equal(strip(), null, "the strip is gone");
	assert.equal(requests, 0, "a cancelled take is never sent");
});

test("Retry keeps the failed take through both a cancelled and a too-short replacement", async (t) => {
	const outcome = { kind: "transient-failure" };
	await mount(outcome);
	const sent = [];
	const transcribe = m.TranscriptionApi.createTranscriptionWithRetry;
	t.mock.method(
		m.TranscriptionApi,
		"createTranscriptionWithRetry",
		(url, params, options) => {
			sent.push(params.file.take);
			// Exercise the actual 503 retry policy without its backoff delays.
			return transcribe(url, params, { ...options, sleep: async () => {} });
		},
	);
	let now = performance.now();
	t.mock.method(performance, "now", () => now);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const endTake = async (action) => {
		await click(
			container.querySelector(`button[aria-label="${action} recording"]`),
		);
		// Deliver the fixture recorder's queued final data and stop events.
		await act(async () => t.mock.timers.runAll());
	};
	const retry = () =>
		container.querySelector("[data-dictation-failure] button");
	await pressMic();
	now += m.MIN_DICTATION_CLIP_MS + 1;
	await endTake("Confirm");
	assert.ok(retry(), "503 offers the original take");
	assert.ok(sent[0].size > 0);
	await pressMic();
	now += m.MIN_DICTATION_CLIP_MS + 1;
	await endTake("Cancel");
	assert.ok(retry(), "cancel restores Retry");
	await pressMic();
	await endTake("Confirm");
	assert.ok(retry(), "a short clip restores Retry");
	assert.equal(sent.length, 1);
	Object.assign(outcome, { kind: "text", text: "Recovered" });
	await click(retry());
	assert.equal(sent.length, 2);
	assert.equal(sent[1], sent[0], "the exact original Blob was resent");
	assert.equal(container.querySelector("textarea").value, "Recovered");
	assert.equal(retry(), null);
});

test("confirm transcribes the take and fills the field", async () => {
	await mount({ kind: "text", text: "Ship it after the review." });
	await pressMic();
	/*
	 * THE CLIP FLOOR IS REAL TIME, not a story convenience: a take shorter than
	 * 250 ms is the tail of a press that was never speech.
	 */
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 300));
	});
	await click(
		container.querySelector('button[aria-label="Confirm recording"]'),
	);
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 120));
	});
	const field = container.querySelector("textarea");
	assert.equal(field.value, "Ship it after the review.");
	assert.equal(strip(), null, "the strip retires with the take");
});

/*
 * PUSH-TO-TALK, through the chord and not the button. The operator asked for
 * the mic, the strip AND push-to-talk; the cases above press the button only,
 * so a composer that dropped its `useSpeechToTextManager` registration would
 * still pass them. This one dispatches the RESOLVED binding (whatever the
 * keymap registry answers, the platform default here) on the window the way
 * the manager's capture-phase listener receives it: keydown starts a take and
 * puts the strip in the control row, keyup ends it.
 */
test("the push-to-talk chord starts a take in the control row and its release ends it", async () => {
	await mount({ kind: "text", text: "Held and spoken." });
	const { code, key } = m.resolvePushToTalkBinding();
	const press = async (type) => {
		await act(async () => {
			window.dispatchEvent(
				new dom.window.KeyboardEvent(type, { bubbles: true, code, key }),
			);
		});
	};
	await press("keydown");
	const live = strip();
	assert.ok(live, "the chord opens the recording strip");
	assert.equal(live.parentElement, controls(), "in the control row");
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 300));
	});
	await press("keyup");
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 120));
	});
	assert.equal(strip(), null, "the release retires the strip");
	assert.equal(
		container.querySelector("textarea").value,
		"Held and spoken.",
		"the held take is transcribed into the field",
	);
});

// A live microphone take owns Enter even when the user left a typed draft in
// the focused field. Otherwise useMessageInput sends before the window-level
// dictation handler sees the already-prevented event (review R1).
for (const draft of ["", "typed draft"]) {
	test(`Enter confirms microphone dictation without sending (${draft || "empty draft"})`, async () => {
		const sent = [];
		m.useConversationInputStore.getState().setComposerText(CONVERSATION, draft);
		await mount({ kind: "text", text: "spoken words" }, (text) => {
			sent.push(text);
			return true;
		});
		await pressMic();
		const field = container.querySelector("textarea");
		field.focus();
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 300));
		});
		await act(async () => {
			field.dispatchEvent(
				new dom.window.KeyboardEvent("keydown", {
					key: "Enter",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 120));
		});
		assert.deepEqual(
			sent,
			[],
			"dictation Enter must never submit the typed draft",
		);
		assert.equal(strip(), null, "the confirmed take is no longer recording");
		assert.match(
			field.value,
			/spoken words/,
			"the confirmed transcript reaches the draft",
		);
		if (draft)
			assert.ok(
				field.value.includes(draft),
				"the typed draft survives confirmation",
			);
	});
}

test("idle Enter still submits while Shift+Enter remains a newline", async () => {
	const sent = [];
	m.useConversationInputStore
		.getState()
		.setComposerText(CONVERSATION, "ordinary draft");
	await mount({ kind: "text", text: "" }, (text) => {
		sent.push(text);
		return true;
	});
	const field = container.querySelector("textarea");
	field.focus();
	const newline = new dom.window.KeyboardEvent("keydown", {
		key: "Enter",
		shiftKey: true,
		bubbles: true,
		cancelable: true,
	});
	await act(async () => {
		field.dispatchEvent(newline);
	});
	assert.equal(
		newline.defaultPrevented,
		false,
		"the browser may insert a newline (JSDOM has no editing default)",
	);
	assert.deepEqual(sent, []);
	await act(async () => {
		field.dispatchEvent(
			new dom.window.KeyboardEvent("keydown", {
				key: "Enter",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	assert.deepEqual(sent, ["ordinary draft"]);
});

test("IME Enter does not confirm a microphone take or submit its draft", async () => {
	const sent = [];
	m.useConversationInputStore
		.getState()
		.setComposerText(CONVERSATION, "IME draft");
	await mount({ kind: "text", text: "spoken words" }, (text) => {
		sent.push(text);
		return true;
	});
	await pressMic();
	const field = container.querySelector("textarea");
	field.focus();
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 300));
	});
	await act(async () => {
		field.dispatchEvent(
			new dom.window.KeyboardEvent("keydown", {
				key: "Enter",
				bubbles: true,
				cancelable: true,
				isComposing: true,
			}),
		);
	});
	assert.ok(strip(), "IME confirmation leaves recording active");
	assert.deepEqual(sent, [], "IME confirmation sends nothing");
	await click(container.querySelector('button[aria-label="Cancel recording"]'));
});

// JSDOM has no layout: this checks the resize-trigger contract against
// synthetic scrollHeight, not rendered wrapping. QA's real frames prove pixels.
test("width-only resize remeasures, widens back, caps, and disconnects on unmount", async () => {
	const originalObserver = globalThis.ResizeObserver;
	const proto = dom.window.HTMLTextAreaElement.prototype;
	const originalHeight = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
	const originalRect = proto.getBoundingClientRect;
	let width = 1248;
	let disconnected = false;
	let observedNode;
	let callback;
	let measures = 0;
	const rect = () => ({ width });
	proto.getBoundingClientRect = rect;
	Object.defineProperty(proto, "scrollHeight", {
		configurable: true,
		get() {
			measures++;
			return width < 400 ? 156 : 56;
		},
	});
	globalThis.ResizeObserver = class {
		constructor(fn) {
			callback = fn;
		}
		observe(node) {
			observedNode = node;
		}
		disconnect() {
			disconnected = true;
		}
	};
	try {
		m.useConversationInputStore
			.getState()
			.setComposerText(CONVERSATION, "unchanged wrapping draft");
		await mount({ kind: "text", text: "" });
		const field = container.querySelector("textarea");
		assert.ok(
			observedNode === field,
			"observe the mounted textarea, not its container",
		);
		assert.equal(field.style.height, "56px");
		assert.equal(
			typeof callback,
			"function",
			"the actual textarea width must be observed",
		);
		width = 328;
		await act(async () => {
			callback([]);
		});
		assert.equal(field.style.height, "151px");
		assert.equal(field.style.overflowY, "auto");
		const count = measures;
		await act(async () => {
			callback([]);
		});
		assert.equal(
			measures,
			count,
			"height-only observer notification must not feed back into measurement",
		);
		width = 1248;
		await act(async () => {
			callback([]);
		});
		assert.equal(field.style.height, "56px");
		assert.equal(field.style.overflowY, "hidden");
		assert.equal(
			field.value,
			"unchanged wrapping draft",
			"no input event needed",
		);
		await act(async () => {
			root.unmount();
		});
		root = undefined;
		assert.equal(disconnected, true);
		const finalCount = measures;
		width = 328;
		callback([]);
		assert.equal(
			measures,
			finalCount,
			"queued stale callbacks cannot measure after cleanup",
		);
	} finally {
		globalThis.ResizeObserver = originalObserver;
		proto.getBoundingClientRect = originalRect;
		if (originalHeight)
			Object.defineProperty(proto, "scrollHeight", originalHeight);
		else Reflect.deleteProperty(proto, "scrollHeight");
	}
});

/*
 * PR #2516 review round 1, M1. `MentionField` renders a bare fragment while
 * mentions are inert and a wrapping `<div>` once a source arrives, so the
 * `<textarea>` REMOUNTS with no keystroke - the page composer renders before its
 * destination resolves. The one autogrow observer must follow the live node; a
 * narrowed pane must re-measure it without waiting for the next keystroke. Same
 * synthetic-layout contract as the test above: no rendered pixels are claimed.
 */
test("a field remounted by a mention source arriving stays observed: width-only resize remeasures with no keystroke", async () => {
	const originalObserver = globalThis.ResizeObserver;
	const proto = dom.window.HTMLTextAreaElement.prototype;
	const originalHeight = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
	const originalRect = proto.getBoundingClientRect;
	let width = 1248;
	let rectReads = 0;
	const observed = new Set();
	const observers = [];
	proto.getBoundingClientRect = () => {
		rectReads++;
		return { width };
	};
	Object.defineProperty(proto, "scrollHeight", {
		configurable: true,
		get() {
			return width < 400 ? 156 : 56;
		},
	});
	globalThis.ResizeObserver = class {
		constructor(fn) {
			this.fn = fn;
			observers.push(this);
		}
		observe(node) {
			observed.add(node);
		}
		unobserve(node) {
			observed.delete(node);
		}
		disconnect() {
			observed.clear();
		}
	};
	const source = {
		conversationId: CONVERSATION,
		draftOwner: { accountId: "acct_self", tenantId: "tenant_a" },
		candidates: [],
		conversationKind: "channel",
		sendMentions: true,
		self: { accountId: "acct_self", label: "Self" },
	};
	const renderWith = (mentionSource) =>
		root.render(
			React.createElement(
				m.QueryClientProvider,
				{ client: service },
				React.createElement(
					m.MentionSourceContext.Provider,
					{ value: mentionSource },
					React.createElement(m.TeamBridgeComposer, {
						conversationId: CONVERSATION,
						placeholder: "Message",
						canAttach: true,
						recordingProbe: {
							canUseRadientSpeech: true,
							speechBlock: "checking",
						},
						onSendMessage: () => true,
					}),
				),
			),
		);
	try {
		m.useConversationInputStore
			.getState()
			.setComposerText(CONVERSATION, "unchanged wrapping draft");
		restore = m.installDictationFixture({ kind: "text", text: "" });
		service = new m.QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		await act(async () => renderWith(null));
		const inert = container.querySelector("textarea");
		assert.deepEqual([...observed], [inert], "the inert field is observed");

		await act(async () => renderWith(source));
		const live = container.querySelector("textarea");
		assert.notEqual(
			live,
			inert,
			"precondition: the mention wrapper remounts the field",
		);
		assert.equal(inert.isConnected, false);
		assert.deepEqual(
			[...observed],
			[live],
			"the observer follows the live field and drops the detached one",
		);
		assert.equal(observers.length, 1, "one observer for the composer's life");
		assert.equal(live.style.height, "56px", "the remounted field is measured");

		// Narrow the pane: no keystroke, only the observer's delivery.
		width = 328;
		await act(async () => {
			observers[0].fn([]);
		});
		assert.equal(live.style.height, "151px");
		assert.equal(live.style.overflowY, "auto");

		// Ordinary keystrokes neither rebuild the observer nor read the rect.
		const reads = rectReads;
		await act(async () => {
			live.focus();
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			).set.call(live, "unchanged wrapping draft!");
			live.dispatchEvent(new Event("input", { bubbles: true }));
		});
		assert.equal(live.value, "unchanged wrapping draft!");
		assert.equal(observers.length, 1, "typing does not recreate the observer");
		assert.equal(rectReads, reads, "typing does not read the field's rect");
		assert.deepEqual([...observed], [live]);

		await act(async () => {
			root.unmount();
		});
		root = undefined;
		assert.equal(observed.size, 0, "disconnected on unmount");
	} finally {
		globalThis.ResizeObserver = originalObserver;
		proto.getBoundingClientRect = originalRect;
		if (originalHeight)
			Object.defineProperty(proto, "scrollHeight", originalHeight);
		else Reflect.deleteProperty(proto, "scrollHeight");
	}
});

test("live waveform mounts only while recording (absent in idle, preparing, and transcribing)", async () => {
	await mount({ kind: "pending" });
	assert.equal(waveform(), null, "idle bar mounts no waveform");

	// Hold `getUserMedia` pending so the preparing state is observed before handover.
	let resolveStream;
	const pendingStream = new Promise((resolve) => {
		resolveStream = resolve;
	});
	const originalMediaDevices = navigator.mediaDevices;
	Object.defineProperty(navigator, "mediaDevices", {
		configurable: true,
		value: { getUserMedia: () => pendingStream },
	});
	try {
		await pressMic();
		const preparingStrip = strip();
		assert.ok(preparingStrip, "preparing strip is mounted while acquiring mic");
		assert.equal(preparingStrip.tagName.toLowerCase(), "div");
		assert.ok(
			(preparingStrip.textContent ?? "").includes("Starting recording"),
			"preparing strip shows starting copy",
		);
		assert.equal(
			waveform(),
			null,
			"preparing state must not mount the live waveform canvas before a stream exists",
		);
		assert.equal(bar().children.length, 2);

		// Hand over to live recording.
		await act(async () => {
			resolveStream({ getTracks: () => [{ stop: () => {} }] });
			await pendingStream;
		});
		const liveStrip = strip();
		const liveWaveform = waveform();
		assert.ok(liveStrip, "recording strip stays mounted");
		assert.equal(liveStrip.tagName.toLowerCase(), "div");
		assert.equal(liveStrip.parentElement, controls());
		assert.ok(liveWaveform, "recording mounts [data-dictation-waveform]");
		assert.equal(liveWaveform.parentElement, liveStrip);
		assert.equal(liveWaveform.getAttribute("aria-hidden"), "true");
		assert.ok(
			liveWaveform.querySelector("canvas"),
			"[data-dictation-waveform] renders a canvas",
		);
		assert.equal(
			bar().children.length,
			2,
			"[data-composer-bar] retains its 2-child invariant while recording",
		);

		// Confirm -> transcribing retires the waveform while keeping the 2-child bar.
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 300));
		});
		await click(
			container.querySelector('button[aria-label="Confirm recording"]'),
		);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 60));
		});
		assert.ok(
			container.querySelector("[data-dictation-transcribing]"),
			"transcribing state is active",
		);
		assert.equal(
			waveform(),
			null,
			"transcribing must not keep the live waveform mounted",
		);
		assert.equal(bar().children.length, 2);
	} finally {
		Object.defineProperty(navigator, "mediaDevices", {
			configurable: true,
			value: originalMediaDevices,
		});
	}
});

const tallest = (bars) => bars.reduce((a, b) => (a.h > b.h ? a : b));

// At Retina 120Hz the chat lane travels exactly one device pixel per
// refresh. Exercise every possible onset phase, not just a happy tick.
const checkChatPan = async (stream, frame) => {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root.render(
			React.createElement(m.AudioRecordingIndicator, {
				isRecording: true,
				stream,
			}),
		);
	});
	const idle = frame(0, 0);
	assert.ok(idle.every((bar) => bar.h === 2));
	assert.equal(frame(1000 / 120, 0), idle, "no idle refresh churn");
	assert.deepEqual(frame(77, 0), idle, "silent ticks leave the grid still");
	for (let phase = 0; phase < 8; phase++) {
		// Expire the previous burst between trials without replaying ticks.
		const start = (phase + 1) * 30_000;
		let onset;
		for (let i = phase; i <= phase + 16; i++) {
			const bars = frame(start + (1000 * i) / 120, i === phase ? 0.35 : 0);
			const peak = tallest(bars);
			onset ??= peak;
			assert.ok(peak.h > 8 && !peak.ink.includes("30%"), "immediate attack");
			assert.equal(peak.h, onset.h, "a committed peak never morphs");
			assert.equal(peak.ink, onset.ink);
			assert.equal(peak.x, 896 - i / 2, "no repeated step or jump on handoff");
			assert.equal(bars.filter((bar) => bar.h === peak.h).length, 1, "no echo");
			assert.ok(
				bars[0].x <= 3 && bars.at(-1).x >= 895,
				"neither edge has a missing slot",
			);
			assert.ok(
				bars.every((bar, j) => bar.w === 2 && bar.x === bars[0].x + 4 * j),
				"one shared phase across the 898px lane",
			);
		}
	}
};

// Cover three refresh rates on the same mounts that own stream teardown.
for (const [exitPath, hz] of [
	["cancel", 30],
	["confirm", 60],
	["unmount", 120],
	["chat", 120],
]) {
	const chat = exitPath === "chat";
	const name = chat
		? "chat waveform pans a rigid 898px strip at 120 Hz"
		: `waveform borrows the recorder's single stream, reacts to speech RMS at ${hz} Hz, and cleans up on ${exitPath}`;
	test(name, async () => {
		const canvasProto = dom.window.HTMLCanvasElement.prototype;
		const originalGetContext = canvasProto.getContext;
		const originalGetRect = canvasProto.getBoundingClientRect;
		const originalAudioContext = dom.window.AudioContext;
		const originalDpr = dom.window.devicePixelRatio;
		const originalMatchMedia = dom.window.matchMedia;
		const motion = { matches: false };
		dom.window.matchMedia = () => motion;
		const originalRaf = globalThis.requestAnimationFrame;
		const originalCancelRaf = globalThis.cancelAnimationFrame;

		const stopped = [];
		const stream = {
			getTracks: () => [
				{
					stop() {
						stopped.push("track");
					},
				},
			],
		};
		let getUserMediaCalls = 0;
		let meteredStream;
		let audioContextCloses = 0;
		let sampleAmplitude = 0;
		const drawnFrames = [];
		let currentFrame = null;

		let width = chat ? 898 : 320;
		dom.window.devicePixelRatio = hz === 120 ? 2 : 1;
		canvasProto.getBoundingClientRect = () => ({
			width,
			height: chat ? 36 : 24,
		});
		canvasProto.getContext = () => {
			let segments;
			let fromX;
			let fromY;
			const ctx = {
				scale() {},
				clearRect() {
					currentFrame = [];
					drawnFrames.push(currentFrame);
				},
				beginPath() {
					segments = [];
				},
				moveTo(x, y) {
					fromX = x;
					fromY = y;
				},
				lineTo(x, y) {
					segments.push({ x: (fromX + x) / 2, dx: x - fromX, dy: y - fromY });
				},
				stroke() {
					// Round caps extend half a line width past each endpoint.
					assert.equal(ctx.lineCap, "round");
					for (const { x, dx, dy } of segments) {
						currentFrame.push({
							x,
							w: dx + ctx.lineWidth,
							h: dy + ctx.lineWidth,
							ink: ctx.strokeStyle,
						});
					}
				},
			};
			return ctx;
		};
		dom.window.AudioContext = class {
			state = "running";
			createAnalyser() {
				return {
					fftSize: 0,
					getFloatTimeDomainData(target) {
						target.fill(sampleAmplitude);
					},
				};
			}
			createMediaStreamSource(input) {
				meteredStream = input;
				return { connect() {} };
			}
			async close() {
				audioContextCloses += 1;
				this.state = "closed";
			}
		};

		let nextRafId = 1;
		const pendingRafs = new Map();
		globalThis.requestAnimationFrame = (cb) => {
			const id = nextRafId++;
			pendingRafs.set(id, cb);
			return id;
		};
		globalThis.cancelAnimationFrame = (id) => {
			pendingRafs.delete(id);
		};
		const frame = (time, amplitude = sampleAmplitude) => {
			sampleAmplitude = amplitude;
			const callbacks = [...pendingRafs.values()];
			pendingRafs.clear();
			for (const cb of callbacks) cb(time);
			return drawnFrames.at(-1);
		};

		try {
			if (chat) {
				await checkChatPan(stream, frame);
				width = 1201;
				dom.window.devicePixelRatio = 1.25;
				const anchor = tallest(frame(300_000, 0.35));
				// A fractional pitch and zoom mustn't change a peak's pixel
				// coverage. Even faster displays still get a paint every refresh.
				const count = drawnFrames.length;
				for (let i = 1; i <= 144; i++) {
					const peak = tallest(frame(300_000 + (1000 * i) / 144, 0));
					assert.equal(peak.h, anchor.h);
					const pixels = (anchor.x - peak.x) * 1.25;
					assert.ok(
						Math.abs(pixels - Math.round(pixels)) < 1e-9,
						"whole-pixel translation",
					);
					const expected = (i * 15 * width * 1.25) / (144 * 300);
					assert.ok(Math.abs(pixels - expected) <= 1, "no drift past capacity");
				}
				assert.equal(drawnFrames.length - count, 144);
				await act(async () => root.unmount());
				root = undefined;
				assert.equal(pendingRafs.size, 0);
				assert.equal(audioContextCloses, 1);
				assert.deepEqual(
					stopped,
					[],
					"a meter never stops the borrowed stream",
				);
				return;
			}
			await mount({ kind: "text", text: "Live waveform verified." });
			Object.defineProperty(navigator, "mediaDevices", {
				configurable: true,
				value: {
					getUserMedia: async () => {
						getUserMediaCalls += 1;
						return stream;
					},
				},
			});

			await pressMic();
			// Let acquireAudioMeterStream's async microtask wire the analyser and paint frame 0.
			await act(async () => {
				await new Promise((resolve) => setImmediate(resolve));
			});

			assert.equal(getUserMediaCalls, 1, "microphone acquired exactly once");
			assert.equal(
				meteredStream,
				stream,
				"waveform meters the recorder's exact stream",
			);
			assert.deepEqual(stopped, [], "nothing stops the stream while live");
			assert.ok(
				drawnFrames.length >= 1,
				"baseline frame paints immediately on analyser attach",
			);
			const baselineFrame = drawnFrames[0];
			// 320px / 5px pitch = 64 visible bars.
			assert.equal(baselineFrame.length, 64);
			assert.ok(
				baselineFrame.every((barItem) => barItem.h === 2 && barItem.w === 3),
				"frame-0 baseline paints every bar at minBarHeight (2px)",
			);
			assert.ok(
				baselineFrame.every((barItem) => barItem.ink.includes("30%")),
				"frame-0 silence bars use the muted 30% accent tint",
			);

			// Feed silence ticks: bars stay at floor.
			sampleAmplitude = 0;
			const silenceFrame = frame(0);
			assert.ok(
				silenceFrame.every((barItem) => barItem.h === 2),
				"silence keeps every bar at floor height",
			);

			// A single analyser window between history ticks must appear on that
			// very frame, then survive silence long enough to enter the history.
			sampleAmplitude = 0.35;
			const speechFrame = frame(1000 / hz);
			const newestBar = tallest(speechFrame);
			assert.ok(
				newestBar.x + newestBar.w / 2 <= width && newestBar.x >= width - 7.5,
				"live attack is inside the right edge",
			);
			assert.ok(
				newestBar.h > 8 && newestBar.h <= 22 && newestBar.w === 3,
				`speech RMS must raise the newest bar visibly within [2, 22], got ${newestBar.h}`,
			);
			assert.ok(
				!newestBar.ink.includes("30%"),
				"active speech bar uses full accent fill rather than muted floor tint",
			);
			assert.equal(
				speechFrame[0].h,
				2,
				"older silence stays on the left while speech enters on the right",
			);
			sampleAmplitude = 0;
			assert.equal(tallest(frame(50)).h, newestBar.h, "peak held in its slot");
			const first = tallest(frame(200 / 3));
			let previous = first;
			const dpr = dom.window.devicePixelRatio;
			for (let i = 1; i <= hz; i++) {
				const jitter = i < hz && i % 4 === 2 ? -0.5 : 0;
				const elapsed = (1000 * i) / hz + jitter;
				const count = drawnFrames.length;
				const bars = frame(200 / 3 + elapsed);
				assert.equal(
					drawnFrames.length,
					count + 1,
					"one paint per moving refresh",
				);
				const peak = tallest(bars);
				assert.equal(
					peak.h,
					newestBar.h,
					"committed peak must not morph in transit",
				);
				assert.equal(peak.ink, newestBar.ink);
				assert.ok(peak.x < previous.x, "peak advances even across a tick");
				const expected = first.x - (15 * 5 * elapsed) / 1000;
				assert.ok(
					Math.abs(peak.x - expected) * dpr <= 0.5 + Number.EPSILON * width,
					"motion follows elapsed time to the nearest device pixel",
				);
				previous = peak;
			}
			assert.equal(first.x - previous.x, 15 * 5, "15 slots per second");

			// After a stall only the older history is active. A pane can hide
			// that history without expiring it from the rolling buffer.
			const resumed = tallest(frame(3200));
			assert.equal(resumed.h, newestBar.h);
			assert.ok(tallest(frame(3220)).x < resumed.x, "pan through a pause");
			width = 150;
			const quiet = frame(3300);
			assert.ok(quiet.every((bar) => bar.h === 2));
			assert.equal(
				frame(3310),
				quiet,
				"no sub-tick paints for an invisible tail",
			);
			assert.deepEqual(
				frame(3350),
				quiet,
				"no shimmer on silent history ticks",
			);
			width = 320;
			assert.equal(
				tallest(frame(3400)).h,
				newestBar.h,
				"resize restores history",
			);

			const draws = drawnFrames.length;
			assert.ok(
				frame(60_000).every((bar) => bar.h === 2),
				"stale history expires",
			);
			assert.equal(drawnFrames.length - draws, 1, "no catch-up burst");

			motion.matches = true;
			width = 150;
			dom.window.devicePixelRatio = 2;
			sampleAmplitude = 0.35;
			const resized = frame(60_010);
			assert.equal(resized.length, 30);
			assert.equal(container.querySelector("canvas").width, 300);
			assert.equal(resized.at(-1).h, newestBar.h);
			sampleAmplitude = 0;
			assert.equal(
				frame(60_050),
				resized,
				"no sub-tick travel under reduced motion",
			);
			assert.equal(
				frame(60_100).at(-2).h,
				newestBar.h,
				"reduced motion snaps instead of tweening",
			);

			if (exitPath === "cancel") {
				await click(
					container.querySelector('button[aria-label="Cancel recording"]'),
				);
			} else if (exitPath === "confirm") {
				await act(async () => {
					await new Promise((resolve) => setTimeout(resolve, 300));
				});
				await click(
					container.querySelector('button[aria-label="Confirm recording"]'),
				);
			} else {
				await act(async () => {
					root.unmount();
				});
				root = undefined;
			}

			// Wait for FixtureMediaRecorder's async onstop to stop the recorder's tracks.
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 60));
			});
			assert.equal(
				audioContextCloses,
				1,
				`AudioContext closes once on ${exitPath}`,
			);
			assert.deepEqual(
				stopped,
				["track"],
				`only the recorder stops the stream tracks on ${exitPath}`,
			);
			assert.equal(
				pendingRafs.size,
				0,
				`animation frame loop cancels cleanly on ${exitPath}`,
			);
		} finally {
			canvasProto.getContext = originalGetContext;
			canvasProto.getBoundingClientRect = originalGetRect;
			dom.window.AudioContext = originalAudioContext;
			dom.window.devicePixelRatio = originalDpr;
			dom.window.matchMedia = originalMatchMedia;
			globalThis.requestAnimationFrame = originalRaf;
			globalThis.cancelAnimationFrame = originalCancelRaf;
		}
	});
}

test("dictation fixture synthesizes a silent-to-speakers speech stream and closes its AudioContext on stop and restore", async () => {
	const originalAudioContext = dom.window.AudioContext;
	const created = [];
	class FakeWebAudioContext {
		sampleRate = 8000;
		state = "running";
		destination = { kind: "speakers" };
		closed = 0;
		connectedTargets = [];
		sourceStopped = 0;
		channelData = null;

		constructor() {
			created.push(this);
		}
		createBuffer(_channels, length) {
			const data = new Float32Array(length);
			this.channelData = data;
			return { getChannelData: () => data };
		}
		createBufferSource() {
			return {
				buffer: null,
				loop: false,
				connect: (target) => {
					this.connectedTargets.push(target);
				},
				start: () => {},
				stop: () => {
					this.sourceStopped += 1;
				},
				disconnect: () => {},
			};
		}
		createMediaStreamDestination() {
			const track = {
				stopCalls: 0,
				stop() {
					this.stopCalls += 1;
				},
			};
			this.track = track;
			return {
				kind: "media-stream-destination",
				stream: { getTracks: () => [track] },
			};
		}
		async close() {
			this.closed += 1;
			this.state = "closed";
		}
	}
	dom.window.AudioContext = FakeWebAudioContext;
	try {
		const fixtureRestore = m.installDictationFixture({ kind: "pending" });
		const firstStream = await navigator.mediaDevices.getUserMedia({
			audio: true,
		});
		assert.equal(created.length, 1);
		const firstCtx = created[0];
		assert.ok(
			firstCtx.connectedTargets.every(
				(target) => target !== firstCtx.destination,
			),
			"synthetic speech source must never connect to speakers",
		);
		assert.ok(
			firstCtx.channelData.some((sample) => Math.abs(sample) > 0.2),
			"synthetic buffer carries active speech amplitude",
		);
		// Stopping the returned stream's track closes the synthetic AudioContext once.
		firstStream.getTracks()[0].stop();
		assert.equal(firstCtx.closed, 1);
		assert.equal(firstCtx.sourceStopped, 1);

		// A second stream left running is still closed cleanly when fixture restore runs.
		await navigator.mediaDevices.getUserMedia({ audio: true });
		assert.equal(created.length, 2);
		assert.equal(created[1].closed, 0);
		fixtureRestore();
		assert.equal(
			created[0].closed,
			1,
			"already-disposed context is not closed twice",
		);
		assert.equal(
			created[1].closed,
			1,
			"restore closes any active synthetic context",
		);
	} finally {
		dom.window.AudioContext = originalAudioContext;
	}
});
