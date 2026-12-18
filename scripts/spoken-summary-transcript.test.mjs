/**
 * THE SPOKEN SUMMARY IN THE REAL TRANSCRIPT ROW.
 *
 * WHAT IS REAL: the whole `CanonicalTranscript` rendering a reduced history page
 * (a voiced user turn, then an assistant answer ending in a `Spoken:` paragraph)
 * and the shipped voice store the block reads. Pinned: the paragraph is drawn as
 * a labelled block and never as prose; the block claims "Spoken aloud" with Replay
 * only for a message this window spoke from the summary; a streaming paragraph is
 * a block from its label on and a half-written label is held back; and a reply
 * with no paragraph draws nothing - the block is never invented. Layout and
 * colour are the Storybook frames' (`docs/pr-evidence/voice-spoken-summary`).
 * The harness is `agent-turn-head-dom.test.mjs`'s.
 */
import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";

const bootstrapDOM = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = bootstrapDOM;
const originals = new Map();
const rafQueue = [];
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
		rafQueue.push(callback);
		return rafQueue.length;
	},
	cancelAnimationFrame: () => {},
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
window.requestAnimationFrame = shims.requestAnimationFrame;
window.cancelAnimationFrame = shims.cancelAnimationFrame;
window.Element.prototype.scrollIntoView = function scrollIntoView() {};
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
after(() => {
	bootstrapDOM.window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

const bundle = await build({
	stdin: {
		contents: [
			'export { applyHistoryPage, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";',
			'export { useVoiceStore } from "./src/renderer/src/features/voice/voice-store";',
			'export { useSpeechStore, selectionSpeechKey } from "./src/renderer/src/shared/store/speech-store";',
			'export { clipForSpeech } from "./src/renderer/src/shared/lib/speech-clip";',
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
	plugins: [
		{
			/*
			 * THE GATE IS PINNED, NOT PROBED. The real probe reads the local server's
			 * connectivity, the account and the capabilities negotiation, so the
			 * reason the dimmed Play gives depended on which of those resolved first:
			 * a runner with no server answered "offline" where a dev machine answered
			 * "sign-in". The card's behaviour under test (one live region, the
			 * re-announce nudge, the aria-disabled Play) is about a KNOWN reason
			 * sentence, so the probe is the signed-out account, the way
			 * `speech-controls.test.mjs` pins it.
			 */
			name: "pinned-speech-gate",
			setup(builder) {
				builder.onResolve(
					{ filter: /@shared\/hooks\/use-credentials$/ },
					() => ({
						path: "probe",
						namespace: "pinned-gate",
					}),
				);
				builder.onResolve(
					{ filter: /@features\/voice\/use-voice-status$/ },
					() => ({ path: "voice-status", namespace: "pinned-gate" }),
				);
				builder.onLoad({ filter: /.*/, namespace: "pinned-gate" }, (args) => ({
					loader: "js",
					contents:
						args.path === "probe"
							? `export const useRadientCredentialProbe = () => ({
									canUseRadientSpeech: false,
									speechBlock: "sign-in",
								});`
							: `export const useElevenLabsSpeakReady = () => false;
								export const useElevenLabsSpeakPinned = () => false;`,
				}));
			},
		},
	],
});
const bundlePath = new URL(
	`./_spoken-summary-transcript-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	applyHistoryPage,
	EMPTY_TRANSCRIPT,
	CanonicalTranscript,
	useVoiceStore,
	useSpeechStore,
	selectionSpeechKey,
	clipForSpeech,
} = await import(bundlePath.href);
await unlink(bundlePath);

/* ------------------------------- fixtures ------------------------------- */

const TS = 1_792_000_000;
let sequence = 0;
const entry = (payload) => {
	sequence += 1;
	return {
		id: `entry-${sequence}`,
		ts: TS + sequence,
		type: "message",
		payload,
	};
};
const SESSION = "a1a1a1a1a1a1";
const REPLY = "Here are the hooks:\n\n- PreToolUse\n- SessionStart";
const SUMMARY = "Use SessionStart; it runs after every reset.";

const recordsFor = (assistantText, streaming = false) => {
	const list = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			entry({
				kind: "message",
				role: "user",
				content: [{ text: "Which hook reloads the memory?" }],
			}),
			entry({
				kind: "message",
				role: "assistant",
				content: [{ text: assistantText }],
				stop_reason: "stop",
			}),
		],
		has_more: false,
		cursor_missing: false,
	}).records;
	return streaming
		? list.map((record) =>
				record.kind === "assistant" ? { ...record, streaming: true } : record,
			)
		: list;
};

const mount = async (t, list) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	let root;
	t.after(async () => {
		await act(async () => root?.unmount());
		container.remove();
		// In act: a test that mounted twice still has its first root's block
		// subscribed when the second cleanup runs, and the write re-renders it.
		await act(async () => {
			useVoiceStore.setState({
				active: undefined,
				rig: undefined,
				spoken: {},
				exchange: null,
				activity: null,
				lastSpoken: null,
				speakRequest: null,
				reading: null,
			});
		});
	});
	await act(async () => {
		root = createRoot(container);
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(CanonicalTranscript, {
					frontend: null,
					attachmentScope: undefined,
					transcript: {
						records: list,
						index: new Map(
							list.map((record, position) => [record.id, position]),
						),
						generation: 1,
						oldestId: null,
						hasMore: false,
						argsByCall: new Map(),
					},
					openFrame: undefined,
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
					conversationId: SESSION,
				}),
			),
		);
	});
	for (let depth = 0; depth < 4 && rafQueue.length > 0; depth += 1) {
		const queued = rafQueue.splice(0);
		await act(async () => {
			for (const callback of queued) callback(0);
		});
	}
	return container;
};

const voiceOn = async () => {
	await act(async () => {
		const store = useVoiceStore.getState();
		store.setActive({ session_id: SESSION, enabled_at: 1 });
		store.setRig({ rig: "ready", webui_url: null, clients: 1 });
	});
};

test("a settled reply's Spoken: paragraph is a block at the end, and the label is not prose", async (t) => {
	const list = recordsFor(`${REPLY}\n\nSpoken: ${SUMMARY}`);
	const container = await mount(t, list);
	const block = container.querySelector("[data-spoken-summary]");
	assert.ok(block, "the block drew");
	assert.equal(block.getAttribute("data-spoken-summary"), "static");
	assert.match(block.textContent, /Spoken summary/);
	assert.match(block.textContent, new RegExp(SUMMARY));
	// Voice is off here: the card's own Play (the speech path, no voice slot)
	// is drawn; with no speech binding in this harness the gate reads it
	// aria-disabled and says why instead of the lane's "Voice is off" note.
	assert.equal(
		block.querySelector("[data-spoken-control]").getAttribute("aria-disabled"),
		"true",
	);
	assert.doesNotMatch(block.textContent, /Voice is off/);
	assert.match(
		block.textContent,
		/Sign in to Radient in Settings to enable speaking aloud/,
	);
	assert.doesNotMatch(container.textContent, /Spoken: /, "no raw label");
	assert.match(
		container.textContent,
		/PreToolUse/,
		"the reply above is untouched",
	);
	// At the END: nothing of the reply follows the block inside the answer.
	const reply = [...container.querySelectorAll("li")].at(-1);
	assert.ok(
		reply.compareDocumentPosition(block) &
			window.Node.DOCUMENT_POSITION_FOLLOWING,
	);
});

test("no paragraph, no block: it is never invented", async (t) => {
	const container = await mount(t, recordsFor(REPLY));
	assert.equal(
		Boolean(container.querySelector("[data-spoken-summary]")),
		false,
	);
	assert.equal(
		Boolean(container.querySelector("[data-spoken-reply-note]")),
		false,
	);
	assert.match(container.textContent, /SessionStart/);
});

test("a marker quoted in a code fence is code, not a block", async (t) => {
	const container = await mount(
		t,
		recordsFor("Example of the protocol:\n\n```\nSpoken: not a block\n```"),
	);
	assert.equal(
		Boolean(container.querySelector("[data-spoken-summary]")),
		false,
	);
	assert.match(container.textContent, /Spoken: not a block/);
});

test("a message this window spoke from the summary reads Spoken aloud, with Replay", async (t) => {
	const list = recordsFor(`${REPLY}\n\nSpoken: ${SUMMARY}`);
	const messageId = list.find((record) => record.kind === "assistant").id;
	await voiceOn();
	await act(async () => {
		useVoiceStore.getState().setLastSpoken({
			sessionId: SESSION,
			text: SUMMARY,
			truncated: false,
			messageId,
			source: "summary",
			at: Date.now(),
		});
	});
	const container = await mount(t, list);
	const block = container.querySelector("[data-spoken-summary]");
	assert.equal(block.getAttribute("data-spoken-summary"), "spoken");
	assert.ok(block.querySelector('[data-spoken-control="replay"]'));
});

test("voice off swaps the lane's Replay for the card's own Play, even for a message that was spoken", async (t) => {
	const list = recordsFor(`${REPLY}\n\nSpoken: ${SUMMARY}`);
	const messageId = list.find((record) => record.kind === "assistant").id;
	await act(async () => {
		useVoiceStore.getState().setLastSpoken({
			sessionId: SESSION,
			text: SUMMARY,
			truncated: false,
			messageId,
			source: "summary",
			at: Date.now(),
		});
	});
	const container = await mount(t, list);
	const block = container.querySelector("[data-spoken-summary]");
	assert.equal(block.getAttribute("data-spoken-summary"), "static");
	// Voice off: the lane's Replay is gone; the card's own Play replaces it (it
	// reads the summary through the speech player, never the voice slot).
	assert.equal(
		block
			.querySelector("[data-spoken-control]")
			.getAttribute("data-spoken-control"),
		"play",
	);
});

test("a message spoken from the reply (an older server, or no paragraph) draws no block, and a cut says so in a footnote", async (t) => {
	const list = recordsFor(REPLY);
	const messageId = list.find((record) => record.kind === "assistant").id;
	await voiceOn();
	await act(async () => {
		useVoiceStore.getState().setLastSpoken({
			sessionId: SESSION,
			text: "Here are the hooks.",
			truncated: true,
			messageId,
			source: "reply",
			at: Date.now(),
		});
	});
	const container = await mount(t, list);
	assert.equal(
		Boolean(container.querySelector("[data-spoken-summary]")),
		false,
	);
	const note = container.querySelector("[data-spoken-reply-note]");
	assert.match(note.textContent, /Spoken aloud: first part only/);
	assert.ok(note.querySelector('[data-spoken-control="replay"]'));
});

test("streaming: a block draws from the whole label on, and a half-written label never shows", async (t) => {
	await voiceOn();
	await act(async () =>
		useVoiceStore.getState().setExchange("working", SESSION),
	);
	// `Spoke` is the start of the label: hidden from the prose, and no block yet.
	const partial = await mount(t, recordsFor(`${REPLY}\n\nSpoke`, true));
	assert.equal(Boolean(partial.querySelector("[data-spoken-summary]")), false);
	assert.doesNotMatch(partial.textContent, /Spoke/);

	// An ordinary paragraph that merely starts like it is prose, not a block.
	const prose = await mount(t, recordsFor(`${REPLY}\n\nSpotify is one`, true));
	assert.equal(Boolean(prose.querySelector("[data-spoken-summary]")), false);
	assert.match(prose.textContent, /Spotify is one/);
	const short = await mount(t, recordsFor(`${REPLY}\n\nSpo`, true));
	assert.equal(Boolean(short.querySelector("[data-spoken-summary]")), false);
	assert.match(short.textContent, /Spo/);

	// The whole label (its colon) is the block, "To be spoken", no raw label.
	const labelled = await mount(t, recordsFor(`${REPLY}\n\nSpoken:`, true));
	assert.equal(
		labelled
			.querySelector("[data-spoken-summary]")
			?.getAttribute("data-spoken-summary"),
		"upcoming",
	);
	assert.match(labelled.textContent, /To be spoken/);
	assert.doesNotMatch(labelled.textContent, /Spoken:/);

	const words = await mount(
		t,
		recordsFor(`${REPLY}\n\nSpoken: Use Session`, true),
	);
	const blocks = words.querySelectorAll("[data-spoken-summary]");
	assert.equal(blocks.length, 1);
	assert.match(blocks[0].textContent, /Use Session/);
	assert.doesNotMatch(words.textContent, /Spoken: /);
});

test("the block sits under a reply that ends in a code block, as the last thing", async (t) => {
	const list = recordsFor(
		`${REPLY}\n\n\`\`\`json\n{"hook": "SessionStart"}\n\`\`\`\n\nSpoken: ${SUMMARY}`,
	);
	const container = await mount(t, list);
	const block = container.querySelector("[data-spoken-summary]");
	assert.ok(block);
	assert.ok(container.querySelector("pre, code"));
	assert.doesNotMatch(container.textContent, /Spoken: /);
});

/* ------------------- the card's own Play (review remediation) ------------------ */

const cardKey = () => selectionSpeechKey(SESSION, clipForSpeech(SUMMARY).text);
const resetSpeech = async () =>
	act(async () => {
		useSpeechStore.setState({
			loadingKey: null,
			playingKey: null,
			keyOutcomes: {},
		});
	});
const press = async (el) =>
	act(async () => {
		el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	});

test("M1: no backstop - a summary longer than the body above it keeps its card and its words", async (t) => {
	const container = await mount(
		t,
		recordsFor(
			`Done.\n\nSpoken: ${SUMMARY} And a second sentence that makes it longer.`,
		),
	);
	const block = container.querySelector("[data-spoken-summary]");
	assert.ok(block, "the card drew although the summary is longer than 'Done.'");
	assert.match(block.textContent, /second sentence/);
});

test("M1: a reply that is only the Spoken: paragraph still draws its card, for a voice holder too", async (t) => {
	const only = await mount(t, recordsFor(`Spoken: ${SUMMARY}`));
	assert.match(
		only.querySelector("[data-spoken-summary]").textContent,
		/SessionStart/,
	);
	await voiceOn();
	const holder = await mount(t, recordsFor(`Spoken: ${SUMMARY}`));
	const block = holder.querySelector("[data-spoken-summary]");
	assert.ok(block, "a holder keeps the card exactly as on main");
	assert.match(block.textContent, /SessionStart/);
});

test("D1: while the reply streams, the voice-off card shows its words and no control", async (t) => {
	const streaming = await mount(
		t,
		recordsFor(`${REPLY}\n\nSpoken: ${SUMMARY}`, true),
	);
	const block = streaming.querySelector("[data-spoken-summary]");
	assert.match(block.textContent, /SessionStart/);
	assert.equal(block.querySelector("[data-spoken-control]"), null);
	const settled = await mount(t, recordsFor(`${REPLY}\n\nSpoken: ${SUMMARY}`));
	assert.ok(settled.querySelector("[data-spoken-control='play']"));
});

test("D2/D7: one live region; a dimmed press re-announces the reason", async (t) => {
	await resetSpeech();
	const container = await mount(
		t,
		recordsFor(`${REPLY}\n\nSpoken: ${SUMMARY}`),
	);
	const block = container.querySelector("[data-spoken-summary]");
	assert.equal(block.querySelectorAll("output").length, 1, "one live region");
	assert.equal(
		block.querySelector("output").className.includes("sr-only"),
		true,
	);
	const live = block.querySelector("output");
	assert.equal(live.textContent.trim(), "");
	const play = block.querySelector("[data-spoken-control]");
	await press(play);
	const first = live.textContent;
	assert.match(
		first,
		/^Sign in to Radient in Settings to enable speaking aloud/,
	);
	await press(play);
	assert.notEqual(
		live.textContent,
		first,
		"a second press changes the text so it is announced again",
	);
	assert.equal(live.textContent.trim(), first.trim());
});

test("D6: loading shows a spinner and 'Preparing audio'; playing pulses the icon only when motion is allowed", async (t) => {
	await resetSpeech();
	const container = await mount(
		t,
		recordsFor(`${REPLY}\n\nSpoken: ${SUMMARY}`),
	);
	await act(async () => useSpeechStore.setState({ loadingKey: cardKey() }));
	const block = container.querySelector("[data-spoken-summary]");
	assert.match(block.textContent, /Preparing audio/);
	assert.equal(
		block.querySelector("svg.lucide-volume-2"),
		null,
		"the speaker is swapped for the spinner",
	);
	assert.ok(block.querySelector("[data-spoken-control='stop']"));
	await act(async () =>
		useSpeechStore.setState({ loadingKey: null, playingKey: cardKey() }),
	);
	const icon = block.querySelector("svg.lucide-volume-2");
	assert.ok(icon.getAttribute("class").includes("motion-safe:animate-pulse"));
	assert.equal(
		icon.getAttribute("class").includes(" animate-pulse"),
		false,
		"never an unguarded animation",
	);
	await resetSpeech();
});

test("Esc on the focused Stop stops it, and the card says stopped early", async (t) => {
	await resetSpeech();
	const container = await mount(
		t,
		recordsFor(`${REPLY}\n\nSpoken: ${SUMMARY}`),
	);
	await act(async () => useSpeechStore.setState({ playingKey: cardKey() }));
	const stop = container.querySelector("[data-spoken-control='stop']");
	await act(async () => {
		stop.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	assert.equal(useSpeechStore.getState().playingKey, null);
	assert.equal(useSpeechStore.getState().keyOutcomes[cardKey()], "stopped");
	assert.match(
		container.querySelector("[data-spoken-summary]").textContent,
		/stopped early/,
	);
	// Esc on a resting control does nothing.
	const replay = container.querySelector("[data-spoken-control='replay']");
	await act(async () => {
		replay.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
	});
	assert.equal(useSpeechStore.getState().keyOutcomes[cardKey()], "stopped");
	await resetSpeech();
});

test("a card going away takes its audio with it (no audio outliving its only Stop)", async (t) => {
	await resetSpeech();
	const container = await mount(
		t,
		recordsFor(`${REPLY}\n\nSpoken: ${SUMMARY}`),
	);
	await act(async () => useSpeechStore.setState({ playingKey: cardKey() }));
	assert.ok(container.querySelector("[data-spoken-control='stop']"));
	// Voice takes the lane: the speech-path card is replaced by the lane's card.
	await voiceOn();
	assert.equal(useSpeechStore.getState().playingKey, null);
	await resetSpeech();
});

test("a failed playback reads 'Couldn't play the summary' with Try again", async (t) => {
	await resetSpeech();
	const container = await mount(
		t,
		recordsFor(`${REPLY}\n\nSpoken: ${SUMMARY}`),
	);
	await act(async () =>
		useSpeechStore.setState({ keyOutcomes: { [cardKey()]: "error" } }),
	);
	const block = container.querySelector("[data-spoken-summary]");
	assert.equal(block.getAttribute("data-spoken-summary"), "error");
	assert.match(block.textContent, /Couldn't play the summary/);
	assert.match(
		block.querySelector("[data-spoken-control]").textContent,
		/Try again/,
	);
	await resetSpeech();
});

/* ---------------------------- the reading highlight ---------------------------- */

// The server's own pieces of this summary (segments.speak_segments at
// origin/main of local-operator): the first is one sentence, the rest pack.
const LONG = {
	display:
		"Use SessionStart: it runs at the start and after every memory reset, so the record is back before the first action. PreToolUse is for blocking risky actions, and PostToolUse only adds a note afterwards. A fourth hook, Stop, runs when the agent finishes a turn and can ask it to continue. A fifth, UserPromptSubmit, runs before your message reaches the model. A sixth, Notification, fires when the agent needs your attention. None of these three reload the memory by themselves, which is why SessionStart is the one to reach for.",
	segments: [
		"Use SessionStart: it runs at the start and after every memory reset, so the record is back before the first action. ",
		"PreToolUse is for blocking risky actions, and PostToolUse only adds a note afterwards. A fourth hook, Stop, runs when the agent finishes a turn and can ask it to continue. ",
		"A fifth, UserPromptSubmit, runs before your message reaches the model. A sixth, Notification, fires when the agent needs your attention. ",
		"None of these three reload the memory by themselves, which is why SessionStart is the one to reach for.",
	],
};
const speakingNow = async (messageId, index, segments = LONG.segments) => {
	await voiceOn();
	await act(async () => {
		const store = useVoiceStore.getState();
		store.setLastSpoken({
			sessionId: SESSION,
			text: LONG.segments.join(""),
			truncated: false,
			messageId,
			source: "summary",
			at: Date.now(),
		});
		store.setActivity("speaking");
		store.setReading({ sessionId: SESSION, messageId, segments, index });
	});
};
const readStates = (container) =>
	[...container.querySelectorAll(".lo-read-part")].map((el) =>
		el.getAttribute("data-read"),
	);

test("reading: while the card is spoken, the current part is now, earlier ones done, later ones next", async (t) => {
	const list = recordsFor(`${REPLY}\n\nSpoken: ${LONG.display}`);
	const messageId = list.find((record) => record.kind === "assistant").id;
	await speakingNow(messageId, 1);
	const container = await mount(t, list);
	const block = container.querySelector("[data-spoken-summary]");
	assert.equal(block.getAttribute("data-spoken-summary"), "speaking");
	assert.deepEqual(readStates(container), ["done", "now", "next", "next"]);
	// The words are the paragraph's own, unchanged and unbroken.
	assert.equal(
		block.querySelector("[data-spoken-reading]").textContent,
		LONG.display,
	);
	// One part is current for a person browsing; nothing is announced as it moves.
	assert.equal(container.querySelectorAll('[aria-current="true"]').length, 1);
	assert.ok(
		container
			.querySelector('[aria-current="true"]')
			.textContent.startsWith("PreToolUse is for blocking"),
	);
	assert.equal(block.querySelectorAll("output").length, 1);
	await act(async () => useVoiceStore.getState().setReadingIndex(SESSION, 3));
	assert.deepEqual(readStates(container), ["done", "done", "done", "now"]);
	assert.equal(
		block.querySelector("[data-spoken-reading]").textContent,
		LONG.display,
	);
});

test("reading: before the page reports a piece the text is plain, and the highlight goes when the voice does", async (t) => {
	const list = recordsFor(`${REPLY}\n\nSpoken: ${LONG.display}`);
	const messageId = list.find((record) => record.kind === "assistant").id;
	await speakingNow(messageId, -1);
	const container = await mount(t, list);
	assert.deepEqual(readStates(container), []);
	await act(async () => useVoiceStore.getState().setReadingIndex(SESSION, 0));
	assert.deepEqual(readStates(container), ["now", "next", "next", "next"]);
	// Playback ends: the card is a record again, with no marks left on it.
	await act(async () => useVoiceStore.getState().setActivity(null));
	assert.equal(
		container
			.querySelector("[data-spoken-summary]")
			.getAttribute("data-spoken-summary"),
		"spoken",
	);
	assert.deepEqual(readStates(container), []);
	assert.equal(container.querySelector("[data-spoken-reading]"), null);
});

test("reading: another message's position, one piece, or an older server's reply with no pieces draws nothing", async (t) => {
	const list = recordsFor(`${REPLY}\n\nSpoken: ${LONG.display}`);
	const messageId = list.find((record) => record.kind === "assistant").id;
	await speakingNow(messageId, 1);
	const container = await mount(t, list);
	assert.equal(readStates(container).length, 4);
	await act(async () =>
		useVoiceStore.getState().setReading({
			sessionId: SESSION,
			messageId: "some-other-message",
			segments: LONG.segments,
			index: 1,
		}),
	);
	assert.deepEqual(readStates(container), []);
	await act(async () =>
		useVoiceStore.getState().setReading({
			sessionId: SESSION,
			messageId,
			segments: [LONG.display],
			index: 0,
		}),
	);
	assert.deepEqual(readStates(container), []);
	await act(async () =>
		useVoiceStore
			.getState()
			.setReading({ sessionId: SESSION, messageId, segments: [], index: 0 }),
	);
	assert.deepEqual(readStates(container), []);
	assert.equal(
		container
			.querySelector("[data-spoken-summary]")
			.textContent.includes(LONG.display),
		true,
	);
});

test("reading: a report from another conversation does not move this card", async (t) => {
	const list = recordsFor(`${REPLY}\n\nSpoken: ${LONG.display}`);
	const messageId = list.find((record) => record.kind === "assistant").id;
	await speakingNow(messageId, 0);
	const container = await mount(t, list);
	await act(async () =>
		useVoiceStore.getState().setReadingIndex("b2b2b2b2b2b2", 3),
	);
	assert.deepEqual(readStates(container), ["now", "next", "next", "next"]);
});
