import { CanonicalTranscript } from "@features/chat/canonical/canonical-transcript";
import type { TranscriptRecord } from "@features/chat/canonical/transcript-reducer";
import type { TranscriptState } from "@features/chat/canonical/transcript-reducer";
import { GlobalScrollbarStyles } from "@shared/components/common/global-scrollbar-styles";
import { MessageInput } from "@shared/components/composer/message-input";
import { clipForSpeech } from "@shared/lib/speech-clip";
import {
	messageSpeechKey,
	selectionSpeechKey,
	useSpeechStore,
} from "@shared/store/speech-store";
import type { Meta, StoryObj } from "@storybook/react";
import { expect, waitFor } from "@storybook/test";
import { useLayoutEffect, useRef, useState } from "react";
import type { Message } from "../chat/types/message";
import "../chat/components/story-electron-shim";
import { useVoiceSwitchStore } from "./use-voice-switch";
import { useVoiceStore } from "./voice-store";

/*
 * THE SPOKEN SUMMARY IN THE REAL TRANSCRIPT ROW, ABOVE THE REAL COMPOSER.
 *
 * `CanonicalTranscript` renders the agent's reply and `MessageInput` renders the
 * voice band, both unmodified, so the block is seen where the operator will see
 * it: at the end of the answer, with the strip and History directly beneath. The
 * store is seeded through its own actions (`noteTake`, `setLastSpoken`,
 * `notePlayback`), the calls the controller makes, so a state is the one
 * production reaches rather than a hand-built prop.
 *
 * Frames are the design's numbers (4a, 5, 6, 7, 8, 9, 10, 11, 13). The theme is
 * the URL's (`?args=theme:localOperatorDark`), as every story.
 */

const meta = {
	title: "Voice/Spoken summary",
	parameters: { layout: "fullscreen" },
} satisfies Meta;

export default meta;
type Story = StoryObj<{ theme?: string }>;

const SESSION = "a1a1a1a1a1a1";
const MESSAGE = "a1";
const CWD = "/Users/you/Projects/invoices";
const TS = 1_760_000_000_000;
const messages: Message[] = [
	{ id: "story-voice-message", role: "system", timestamp: new Date(0) },
];

const HEARD =
	"Compare the three hook types and tell me which one reloads the memory.";

const SUMMARY =
	"Use SessionStart: it runs at the start and after every memory reset, so the record is back before the first action. PreToolUse is for blocking risky actions, and PostToolUse only adds a note afterwards.";

/*
 * The server's own pieces of that text (`segments.speak_segments` at origin/main
 * of local-operator): the first sentence alone, the rest packed to 200 characters.
 * The reading highlight follows these.
 */
const SEGMENTS_LONG = [
	"Use SessionStart: it runs at the start and after every memory reset, so the record is back before the first action. ",
	"PreToolUse is for blocking risky actions, and PostToolUse only adds a note afterwards. A fourth hook, Stop, runs when the agent finishes a turn and can ask it to continue. ",
	"A fifth, UserPromptSubmit, runs before your message reaches the model. A sixth, Notification, fires when the agent needs your attention. ",
	"None of these three reload the memory by themselves, which is why SessionStart is the one to reach for.",
];

/* Six sentences: longer than the spoken cap, so the audio stops part way. */
const SUMMARY_LONG = `${SUMMARY} A fourth hook, Stop, runs when the agent finishes a turn and can ask it to continue. A fifth, UserPromptSubmit, runs before your message reaches the model. A sixth, Notification, fires when the agent needs your attention. None of these three reload the memory by themselves, which is why SessionStart is the one to reach for.`;

const REPLY = [
	"Here are the three hook types side by side:",
	"",
	"| Hook | When it runs | What it does |",
	"| --- | --- | --- |",
	"| PreToolUse | Before an action | Adds a note, or refuses the action |",
	"| SessionStart | At start or after a memory reset | Puts text at the top of the next turn |",
	"| PostToolUse | After an action | Adds a note |",
	"",
	"SessionStart is the one that reloads the memory:",
	"",
	"- The record is in context before the first action.",
	"- It is re-read after a reset.",
	"",
	"Nothing else changes: the rest of the session runs as before, and the notes stay in the transcript for the next person to read.",
].join("\n");

/**
 * The speech-store state the card's own Play reads (design D3-D5): what the
 * speech player is doing with THIS summary. Seeded through the store's own
 * state, the fields `speak` writes, so the frame is one production reaches.
 */
export type PlayState =
	| "idle"
	| "loading"
	| "playing"
	| "finished"
	| "stopped"
	| "error"
	| "gate"
	/** Signed out: the REAL gate's sign-in arm, with its "Set up speech" link. */
	| "signin";

/** The action row's speaker, seeded through the speech store's own state. */
export type SpeakerState = "playing";

export type Frame =
	| "upcoming"
	| "speaking"
	| "spoken"
	| "stopped"
	| "muted"
	| "fallback"
	| "cut"
	| "static"
	| "queued"
	| "skipped"
	| "voiceoff"
	/** Voice on for this chat but paused: the card offers the speech-path Play. */
	| "paused";

/* `full_text` as the server flattens REPLY: a row per line, cells joined by " · ". */
const FALLBACK_FULL = [
	"Here are the three hook types side by side:",
	"",
	"Hook · When it runs · What it does",
	"PreToolUse · Before an action · Adds a note, or refuses the action",
	"SessionStart · At start or after a memory reset · Puts text at the top of the next turn",
	"PostToolUse · After an action · Adds a note",
	"",
	"SessionStart is the one that reloads the memory:",
	"",
	"- The record is in context before the first action.",
	"- It is re-read after a reset.",
	"",
	"Nothing else changes: the rest of the session runs as before, and the notes stay in the transcript for the next person to read.",
].join("\n");

/* The reply of frame 16: a fenced JSON block between the prose and the summary. */
const CODE_REPLY = [
	"The hook config is one JSON object per event:",
	"",
	"```json",
	"{",
	'  "hooks": {',
	'    "SessionStart": [',
	'      { "command": "reload-memory --quiet" }',
	"    ],",
	'    "PreToolUse": [',
	'      { "matcher": "shell", "command": "deny-risky" }',
	"    ]",
	"  }",
	"}",
	"```",
	"",
	"Put it in the project settings file and restart the session.",
].join("\n");

const record = (
	frame: Frame,
	code = false,
	streaming = false,
	long = false,
): TranscriptRecord => {
	const text =
		frame === "fallback"
			? REPLY
			: `${code ? CODE_REPLY : REPLY}\n\nSpoken: ${frame === "cut" || long ? SUMMARY_LONG : frame === "upcoming" ? SUMMARY.split(" ").slice(0, 14).join(" ") : SUMMARY}`;
	return {
		kind: "assistant",
		id: MESSAGE,
		ts: TS,
		text,
		streaming: frame === "upcoming" || streaming,
		complete: frame !== "upcoming" && !streaming,
		stopReason: null,
		error: false,
	};
};

const transcriptOf = (records: TranscriptRecord[]): TranscriptState =>
	({
		records,
		index: new Map(records.map((entry, position) => [entry.id, position])),
	}) as TranscriptState;

/** What the server would send as `text` for each frame's audio. */
function seed(frame: Frame, long = false) {
	const store = useVoiceStore.getState();
	const t0 = new Date(2026, 10, 23, 11, 7).getTime();
	if (frame === "static") return;
	store.setActive({ session_id: SESSION, enabled_at: t0 - 60_000 });
	store.setRig({
		rig: "ready",
		webui_url: null,
		clients: 1,
		paused: frame === "paused",
		muted: frame === "muted",
	});
	store.noteTake(SESSION, HEARD, t0);
	if (frame === "upcoming") {
		store.setExchange("working", SESSION);
		return;
	}
	const fallback = frame === "fallback";
	/*
	 * THE QUEUE FRAMES (seeded BEFORE the message's own record: a queued message
	 * has no spoken entry yet - `enqueue` takes none, and the real store dedupes
	 * an already-spoken id out of the queue). The message waits behind one that
	 * plays now, second of three; or was dropped before it was spoken ("Not
	 * played").
	 */
	if (frame === "queued") {
		store.setLastSpoken({
			sessionId: SESSION,
			text: SUMMARY,
			truncated: false,
			messageId: "playing-1",
			source: "summary",
			at: t0 + 8_000,
		});
		store.notePlayback("started", SESSION, t0 + 8_000);
		store.setActivity("speaking");
		store.enqueue({ sessionId: SESSION, messageId: MESSAGE });
		store.enqueue({ sessionId: SESSION, messageId: "next-3" });
		// `run.pos` counts the one playing: the first waiting item reads 2 of 3.
		useVoiceStore.setState({ run: { pos: 1, total: 3 } });
		return;
	}
	if (frame === "skipped") {
		store.enqueue({ sessionId: SESSION, messageId: MESSAGE });
		store.enqueue({ sessionId: SESSION, messageId: "next-2" });
		store.clearQueue(t0 + 9_000);
		return;
	}
	store.setLastSpoken({
		sessionId: SESSION,
		text: fallback
			? "Here are the three hook types side by side: PreToolUse Before an action Adds a note, or refuses the action SessionStart At start or after a memory reset Puts text at the top of the next turn. That's where I'll stop, the rest is on screen."
			: long
				? SUMMARY_LONG
				: frame === "cut"
					? `${SUMMARY_LONG.slice(0, 330)}. That's where I'll stop, the rest is on screen.`
					: SUMMARY,
		fullText: fallback ? FALLBACK_FULL : undefined,
		truncated: fallback || frame === "cut",
		messageId: MESSAGE,
		source: fallback ? "reply" : "summary",
		muted: frame === "muted",
		at: t0 + 8_000,
	});
	if (frame === "speaking") {
		store.notePlayback("started", SESSION, t0 + 8_000);
		store.setActivity("speaking");
	}
	if (frame === "voiceoff") {
		store.setActive(null);
	}
	if (frame === "stopped") {
		store.notePlayback("started", SESSION, t0 + 8_000);
		store.notePlayback("cancelled", SESSION, t0 + 12_000);
	}
}

function seedSpeech(play: PlayState | undefined, speaker?: SpeakerState) {
	const key = selectionSpeechKey(SESSION, clipForSpeech(SUMMARY).text);
	useSpeechStore.setState({
		loadingKey: play === "loading" ? key : null,
		// The action row's speaker plays the WHOLE reply under the message's key;
		// the card's own key and the speaker's are different utterances.
		playingKey:
			speaker === "playing"
				? messageSpeechKey(MESSAGE)
				: play === "playing"
					? key
					: null,
		keyOutcomes:
			play === "finished" || play === "stopped" || play === "error"
				? { [key]: play }
				: {},
	});
}

function Scene({
	width,
	frame,
	history,
	code = false,
	play,
	streaming = false,
	speaker,
	reading,
}: {
	width: number;
	frame: Frame;
	history: boolean;
	code?: boolean;
	play?: PlayState;
	/**
	 * The long summary spoken in the server's pieces, with the page having
	 * reported piece `reading` as started: the reading highlight (-1: none yet).
	 */
	reading?: number;
	/** The reply is still being written (D1: no Play until it is complete). */
	streaming?: boolean;
	speaker?: SpeakerState;
}) {
	const [ready, setReady] = useState(false);
	const containerRef = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const previous = window.api?.desktop?.request;
		if (window.api?.desktop) {
			window.api.desktop.request = (async (request: { op?: string }) =>
				// The card's speech gate reads the credential list: a Radient key
				// opens it. The "gate" frame leaves it unanswered, so the REAL gate
				// shows its own reason line (no stub of the sentence).
				// The sign-in arm answers the account read "no credential" (409), so the
				// REAL gate classifies `sign-in` and offers its link.
				request?.op === "radient.request" && play === "signin"
					? {
							status: 409,
							body: {
								detail: "Sign in to Radient to access your account",
								code: "radient_no_credential",
							},
						}
					: request?.op === "credentials.list" && play === "signin"
						? { status: 200, body: { result: { keys: [] } } }
						: request?.op === "credentials.list" && play !== "gate"
							? {
									status: 200,
									body: { result: { keys: ["RADIENT_API_KEY"] } },
								}
							: request?.op === "capabilities"
								? {
										status: 200,
										body: {
											result: {
												desktop_available: true,
												features: { voice: 2, radient: 1 },
											},
										},
									}
								: previous
									? previous(request as never)
									: { status: 200, body: { result: {} } }) as never;
		}
		useVoiceSwitchStore.setState({ enabled: true });
		useVoiceStore.setState({
			story: [],
			spoken: {},
			lastSpoken: null,
			lastTake: null,
			active: undefined,
			exchange: null,
			activity: null,
			speakRequest: null,
			queue: [],
			run: null,
			playing: null,
			skipped: {},
		});
		useVoiceStore.setState({ reading: null });
		seed(frame, reading !== undefined);
		if (reading !== undefined) {
			useVoiceStore.getState().setReading({
				sessionId: SESSION,
				messageId: MESSAGE,
				segments: SEGMENTS_LONG,
				index: reading,
			});
		}
		seedSpeech(play, speaker);
		setReady(true);
		return () => {
			seedSpeech(undefined);
			if (window.api?.desktop && previous)
				window.api.desktop.request = previous;
			useVoiceStore.setState({
				active: undefined,
				rig: undefined,
				exchange: null,
				activity: null,
				speakRequest: null,
				story: [],
				spoken: {},
				lastSpoken: null,
				lastTake: null,
				queue: [],
				run: null,
				playing: null,
				skipped: {},
				reading: null,
			});
			useVoiceSwitchStore.setState({ enabled: false });
		};
	}, [frame, play, speaker, reading]);
	return (
		<div className="flex items-start bg-canvas p-6" data-story-ready={ready}>
			{/*
			 * THE APP'S OWN 8 PX SCROLLBAR SHEET, which `main.tsx` mounts for every
			 * window (precedent: the agents stories' frame). Storybook's default bar is
			 * 15 px, so a story without this sheet measures a layout the app never draws:
			 * at the 393 px dock the History's content box is 7 px narrower than the
			 * app's 317 px, and `vi`'s row then reads 316 against 310 — an overflow a
			 * 15 px bar manufactures and the operator cannot see. The play measures the
			 * app's regime, not the rig's.
			 */}
			<GlobalScrollbarStyles />
			<div className="@container/chatcol min-w-0" style={{ width }}>
				<div
					className="flex flex-col"
					style={{ height: width < 550 ? 560 : 520 }}
				>
					{ready && (
						<CanonicalTranscript
							transcript={transcriptOf([
								record(frame, code, streaming, reading !== undefined),
							])}
							frontend={null}
							gate={null}
							waiting={false}
							starting={false}
							loadingOlder={false}
							onLoadOlder={async () => true}
							containerRef={containerRef}
							isSmallView={width < 550}
							status="live"
							failure={null}
							awaitingHydration={false}
							onReconnect={() => {}}
							conversationId={SESSION}
						/>
					)}
				</div>
				<div className="mt-3">
					{ready && (
						<MessageInput
							isLoading={false}
							isSmallView={width < 550}
							messages={messages}
							conversationId={SESSION}
							cwd={CWD}
							recordingProbe={{
								canUseRadientSpeech: true,
								speechBlock: "checking",
							}}
							onSendMessage={async () => false}
						/>
					)}
				</div>
			</div>
			<HistoryDriver open={history} />
		</div>
	);
}

function HistoryDriver({ open }: { open: boolean }) {
	useLayoutEffect(() => {
		let tries = 0;
		const timer = window.setInterval(() => {
			const toggle = document.querySelector<HTMLButtonElement>(
				"[data-voice-history-toggle]",
			);
			tries += 1;
			if (!toggle && tries < 100) return;
			window.clearInterval(timer);
			if (toggle && (toggle.getAttribute("aria-expanded") === "true") !== open)
				toggle.click();
		}, 50);
		return () => window.clearInterval(timer);
	}, [open]);
	return null;
}

/** The block exists in the transcript and says what the audio did. */
async function expectBlock(
	canvasElement: HTMLElement,
	tone: string,
	replay: boolean,
) {
	await waitFor(() => {
		const block = canvasElement.querySelector(
			`[data-spoken-summary="${tone}"]`,
		);
		if (!block) throw new Error(`no ${tone} block`);
	});
	const block = canvasElement.querySelector("[data-spoken-summary]");
	await expect(
		Boolean(block?.querySelector('[data-spoken-control="replay"]')),
	).toBe(replay);
	// The raw label never reaches the screen as prose.
	await expect(canvasElement.textContent?.includes("Spoken: ")).toBe(false);
}

export const Upcoming: Story = {
	render: () => <Scene width={900} frame="upcoming" history={false} />,
	play: ({ canvasElement }) => expectBlock(canvasElement, "upcoming", false),
};
export const Speaking: Story = {
	render: () => <Scene width={900} frame="speaking" history={false} />,
	// Replay stays pressable while speaking: a press is a barge-in, not a wait.
	play: async ({ canvasElement }) => {
		await expectBlock(canvasElement, "speaking", true);
		await expect(
			canvasElement
				.querySelector('[data-spoken-control="replay"]')
				?.getAttribute("aria-disabled"),
		).toBeNull();
	},
};
/*
 * THE READING HIGHLIGHT (`read-along.ts`): a long summary, spoken in the
 * server's four pieces, with the page having started piece 1 ("PreToolUse is
 * for blocking ..."): the first piece dimmed, the second washed and a touch
 * heavier, the rest plain. The text is the paragraph's own and does not move.
 */
const expectReading = async (canvasElement: HTMLElement, states: string[]) => {
	await waitFor(() =>
		expect(
			[...canvasElement.querySelectorAll(".lo-read-part")].map((el) =>
				el.getAttribute("data-read"),
			),
		).toEqual(states),
	);
};
export const ReadingSecondPart: Story = {
	render: () => (
		<Scene width={900} frame="speaking" history={false} reading={1} />
	),
	play: ({ canvasElement }) =>
		expectReading(canvasElement, ["done", "now", "next", "next"]),
};
export const ReadingFirstPart: Story = {
	render: () => (
		<Scene width={900} frame="speaking" history={false} reading={0} />
	),
	play: ({ canvasElement }) =>
		expectReading(canvasElement, ["now", "next", "next", "next"]),
};
export const ReadingLastPart: Story = {
	render: () => (
		<Scene width={900} frame="speaking" history={false} reading={3} />
	),
	play: ({ canvasElement }) =>
		expectReading(canvasElement, ["done", "done", "done", "now"]),
};
export const NarrowReadingSecondPart: Story = {
	render: () => (
		<Scene width={393} frame="speaking" history={false} reading={1} />
	),
	play: ({ canvasElement }) =>
		expectReading(canvasElement, ["done", "now", "next", "next"]),
};
/* Before the page reports a piece the card is the plain text (the "Before" frame). */
export const SpeakingLongBeforeFirstPart: Story = {
	render: () => (
		<Scene width={900} frame="speaking" history={false} reading={-1} />
	),
	play: ({ canvasElement }) => expectReading(canvasElement, []),
};
export const Spoken: Story = {
	render: () => <Scene width={900} frame="spoken" history={false} />,
	play: ({ canvasElement }) => expectBlock(canvasElement, "spoken", true),
};
export const SpokenHistoryOpen: Story = {
	render: () => <Scene width={900} frame="spoken" history />,
	play: ({ canvasElement }) => expectBlock(canvasElement, "spoken", true),
};
export const Stopped: Story = {
	render: () => <Scene width={900} frame="stopped" history={false} />,
	play: ({ canvasElement }) => expectBlock(canvasElement, "stopped", true),
};
export const Muted: Story = {
	render: () => <Scene width={900} frame="muted" history={false} />,
	play: async ({ canvasElement }) => {
		await waitFor(() => {
			if (!canvasElement.querySelector('[data-spoken-summary="muted"]'))
				throw new Error("no muted block");
		});
		await expect(
			canvasElement.querySelector('[data-spoken-control="play"]'),
		).not.toBeNull();
	},
};
export const FallbackHistoryOpen: Story = {
	render: () => <Scene width={900} frame="fallback" history />,
	play: async ({ canvasElement }) => {
		await waitFor(() => {
			if (!canvasElement.querySelector("[data-spoken-reply-note]"))
				throw new Error("no fallback note");
		});
		await expect(
			canvasElement.querySelector("[data-spoken-summary]"),
		).toBeNull();
	},
};
export const CutHistoryOpen: Story = {
	render: () => <Scene width={900} frame="cut" history />,
	play: ({ canvasElement }) => expectBlock(canvasElement, "cut", true),
};
/** The card's own Play: which control it draws, and whether the gate holds it. */
async function expectPlay(
	canvasElement: HTMLElement,
	control: string,
	gated: boolean,
) {
	await waitFor(() => {
		if (!canvasElement.querySelector("[data-spoken-speech-play]"))
			throw new Error("no speech-path card");
	});
	// The gate's probe answers a beat after mount, so the disabled state is
	// waited for rather than read once.
	await waitFor(() => {
		const button = canvasElement.querySelector("[data-spoken-control]");
		if (button?.getAttribute("data-spoken-control") !== control)
			throw new Error(`control is not ${control}`);
		if ((button.getAttribute("aria-disabled") === "true") !== gated)
			throw new Error(`gate is not ${gated ? "closed" : "open"}`);
	});
	// The card's own text: the composer below it has its own voice copy.
	await expect(
		canvasElement
			.querySelector("[data-spoken-speech-play]")
			?.textContent?.includes("Voice is off"),
	).toBe(false);
	await expect(canvasElement.textContent?.includes("Spoken: ")).toBe(false);
}

export const StaticVoiceOff: Story = {
	render: () => <Scene width={900} frame="static" history={false} />,
	// Voice off: the card's own Play (speech path) replaces the lane's inert
	// Replay, and the "Voice is off" note is gone.
	play: ({ canvasElement }) => expectPlay(canvasElement, "play", false),
};

/** Frame 16: the block under a reply that ends in a code block. */
export const QueuedBehindOne: Story = {
	render: () => <Scene width={900} frame="queued" history={false} />,
	// Second of three, waiting behind the one playing: "Up next · 2 of 3".
	play: async ({ canvasElement }) => {
		await expectBlock(canvasElement, "queued", true);
		// Scope to the queued block: the transcript has other empty <output> live
		// regions earlier in the DOM (the loading indicator and file cards).
		await expect(
			canvasElement
				.querySelector('[data-spoken-summary="queued"] output')
				?.textContent?.includes("Up next · 2 of 3"),
		).toBe(true);
	},
};

export const NotPlayed: Story = {
	render: () => <Scene width={900} frame="skipped" history={false} />,
	// Dropped before it was spoken (the person typed or spoke): "Not played".
	play: async ({ canvasElement }) => {
		await expectBlock(canvasElement, "skipped", true);
		// Same scoping as QueuedBehindOne: the block's own <output>, not the first
		// empty one the transcript draws.
		await expect(
			canvasElement
				.querySelector('[data-spoken-summary="skipped"] output')
				?.textContent?.includes("Not played"),
		).toBe(true);
	},
};

export const VoiceOff: Story = {
	render: () => <Scene width={900} frame="voiceoff" history={false} />,
	play: ({ canvasElement }) => expectPlay(canvasElement, "play", false),
};

/*
 * THE CARD'S OWN PLAY (design D3-D6): a chat without the voice slot reads the
 * summary through the speech player. One story per state of its table.
 */
export const SummaryPlayIdle: Story = {
	render: () => (
		<Scene width={900} frame="static" history={false} play="idle" />
	),
	play: ({ canvasElement }) => expectPlay(canvasElement, "play", false),
};
export const SummaryPlayLoading: Story = {
	render: () => (
		<Scene width={900} frame="static" history={false} play="loading" />
	),
	play: ({ canvasElement }) => expectPlay(canvasElement, "stop", false),
};
export const SummaryPlayPlaying: Story = {
	render: () => (
		<Scene width={900} frame="static" history={false} play="playing" />
	),
	play: ({ canvasElement }) => expectPlay(canvasElement, "stop", false),
};
export const SummaryPlayFinished: Story = {
	render: () => (
		<Scene width={900} frame="static" history={false} play="finished" />
	),
	play: ({ canvasElement }) => expectPlay(canvasElement, "replay", false),
};
export const SummaryPlayStopped: Story = {
	render: () => (
		<Scene width={900} frame="static" history={false} play="stopped" />
	),
	play: ({ canvasElement }) => expectPlay(canvasElement, "replay", false),
};
export const SummaryPlayError: Story = {
	render: () => (
		<Scene width={900} frame="static" history={false} play="error" />
	),
	play: ({ canvasElement }) => expectPlay(canvasElement, "replay", false),
};
export const SummaryPlayGate: Story = {
	render: () => (
		<Scene width={900} frame="static" history={false} play="gate" />
	),
	play: ({ canvasElement }) => expectPlay(canvasElement, "play", true),
};
export const NarrowSummaryPlayIdle: Story = {
	render: () => (
		<Scene width={393} frame="static" history={false} play="idle" />
	),
};
export const NarrowSummaryPlayPlaying: Story = {
	render: () => (
		<Scene width={393} frame="static" history={false} play="playing" />
	),
};
export const NarrowSummaryPlayError: Story = {
	render: () => (
		<Scene width={393} frame="static" history={false} play="error" />
	),
};
export const NarrowSummaryPlayGate: Story = {
	render: () => (
		<Scene width={393} frame="static" history={false} play="gate" />
	),
};

/* The keyboard focus ring on the card's control: script focus after the composer's
   own autofocus keeps `:focus-visible`, so the frame shows the real ring. */
export const SummaryPlayFocused: Story = {
	render: () => (
		<Scene width={900} frame="static" history={false} play="idle" />
	),
	play: async ({ canvasElement }) => {
		await expectPlay(canvasElement, "play", false);
		canvasElement
			.querySelector<HTMLButtonElement>("[data-spoken-speech-play] button")
			?.focus();
		await waitFor(() => {
			if (
				!canvasElement.querySelector(
					"[data-spoken-speech-play] button:focus-visible",
				)
			)
				throw new Error("the card's control is not focused");
		});
	},
};
export const SummaryPlaySignIn: Story = {
	render: () => (
		<Scene width={900} frame="static" history={false} play="signin" />
	),
	play: async ({ canvasElement }) => {
		await expectPlay(canvasElement, "play", true);
		await waitFor(() => {
			if (!canvasElement.querySelector("[data-spoken-reason] button"))
				throw new Error("no Set up speech link");
		});
	},
};
export const NarrowSummaryPlaySignIn: Story = {
	render: () => (
		<Scene width={393} frame="static" history={false} play="signin" />
	),
};
/* D1: the reply is still streaming - the card's words, and no Play yet. */
export const SummaryPlayStreaming: Story = {
	render: () => (
		<Scene width={900} frame="static" history={false} play="idle" streaming />
	),
	play: async ({ canvasElement }) => {
		await waitFor(() => {
			if (!canvasElement.querySelector("[data-spoken-summary]"))
				throw new Error("no card");
		});
		await expect(canvasElement.querySelector("[data-spoken-control]")).toBe(
			null,
		);
	},
};
export const NarrowSummaryPlayStreaming: Story = {
	render: () => (
		<Scene width={393} frame="static" history={false} play="idle" streaming />
	),
};
/* A paused voice: the card is the speech-path card, not the lane's. */
export const SummaryPlayPaused: Story = {
	render: () => (
		<Scene width={900} frame="paused" history={false} play="idle" />
	),
	play: ({ canvasElement }) => expectPlay(canvasElement, "play", false),
};
/* The two audio engines side by side: speaker playing (Stop) while the card reads
   "stopped early" (voice/another player took the floor), and the reverse. */
export const SpeakerPlayingCardStopped: Story = {
	render: () => (
		<Scene
			width={900}
			frame="static"
			history={false}
			play="stopped"
			speaker="playing"
		/>
	),
};
export const CardPlayingSpeakerResting: Story = {
	render: () => (
		<Scene width={900} frame="static" history={false} play="playing" />
	),
};
export const NarrowSummaryPlayLoading: Story = {
	render: () => (
		<Scene width={393} frame="static" history={false} play="loading" />
	),
};
export const NarrowSummaryPlayStopped: Story = {
	render: () => (
		<Scene width={393} frame="static" history={false} play="stopped" />
	),
};

export const SpokenAfterCodeBlock: Story = {
	render: () => <Scene width={900} frame="spoken" history={false} code />,
	play: ({ canvasElement }) => expectBlock(canvasElement, "spoken", true),
};

export const NarrowUpcoming: Story = {
	render: () => <Scene width={393} frame="upcoming" history={false} />,
};
export const NarrowSpoken: Story = {
	render: () => <Scene width={393} frame="spoken" history={false} />,
	play: ({ canvasElement }) => expectBlock(canvasElement, "spoken", true),
};
/**
 * QA r2 Q-5: at 393px the summary row's link and Replay must fit the History's
 * own width in every locale (vi's link is the widest, fr's next); the row wraps
 * rather than scrolling sideways. Measured in the real layout, so it runs in the
 * locale the URL pins: `...&args=theme:localOperatorLight;locale:vi`.
 */
async function expectNoHistoryOverflow(canvasElement: HTMLElement) {
	await waitFor(() => {
		if (!canvasElement.querySelector("[data-voice-story-replay]"))
			throw new Error("History row not drawn yet");
	});
	const history = canvasElement.querySelector<HTMLElement>(
		"[data-voice-history]",
	);
	const edge = history?.getBoundingClientRect().right ?? 0;
	await expect(
		history ? history.scrollWidth <= history.clientWidth : false,
	).toBe(true);
	for (const control of canvasElement.querySelectorAll(
		"[data-voice-story-link], [data-voice-story-replay]",
	))
		await expect(control.getBoundingClientRect().right <= edge + 0.5).toBe(
			true,
		);
}

export const NarrowSpokenHistoryOpen: Story = {
	render: () => <Scene width={393} frame="spoken" history />,
	play: ({ canvasElement }) => expectNoHistoryOverflow(canvasElement),
};
export const NarrowFallbackHistoryOpen: Story = {
	render: () => <Scene width={393} frame="fallback" history />,
};
export const NarrowCutHistoryOpen: Story = {
	render: () => <Scene width={393} frame="cut" history />,
};
export const NarrowStatic: Story = {
	render: () => <Scene width={393} frame="static" history={false} />,
};
