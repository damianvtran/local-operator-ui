import { CanonicalTranscript } from "@features/chat/canonical/canonical-transcript";
import type { TranscriptRecord } from "@features/chat/canonical/transcript-reducer";
import type { TranscriptState } from "@features/chat/canonical/transcript-reducer";
import { GlobalScrollbarStyles } from "@shared/components/common/global-scrollbar-styles";
import { MessageInput } from "@shared/components/composer/message-input";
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
	| "voiceoff";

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

const record = (frame: Frame, code = false): TranscriptRecord => {
	const text =
		frame === "fallback"
			? REPLY
			: `${code ? CODE_REPLY : REPLY}\n\nSpoken: ${frame === "cut" ? SUMMARY_LONG : frame === "upcoming" ? SUMMARY.split(" ").slice(0, 14).join(" ") : SUMMARY}`;
	return {
		kind: "assistant",
		id: MESSAGE,
		ts: TS,
		text,
		streaming: frame === "upcoming",
		complete: frame !== "upcoming",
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
function seed(frame: Frame) {
	const store = useVoiceStore.getState();
	const t0 = new Date(2026, 10, 23, 11, 7).getTime();
	if (frame === "static") return;
	store.setActive({ session_id: SESSION, enabled_at: t0 - 60_000 });
	store.setRig({
		rig: "ready",
		webui_url: null,
		clients: 1,
		paused: false,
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

function Scene({
	width,
	frame,
	history,
	code = false,
}: {
	width: number;
	frame: Frame;
	history: boolean;
	code?: boolean;
}) {
	const [ready, setReady] = useState(false);
	const containerRef = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const previous = window.api?.desktop?.request;
		if (window.api?.desktop) {
			window.api.desktop.request = (async (request: { op?: string }) =>
				request?.op === "capabilities"
					? {
							status: 200,
							body: {
								result: { desktop_available: true, features: { voice: 2 } },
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
		seed(frame);
		setReady(true);
		return () => {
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
			});
			useVoiceSwitchStore.setState({ enabled: false });
		};
	}, [frame]);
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
							transcript={transcriptOf([record(frame, code)])}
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
export const StaticVoiceOff: Story = {
	render: () => <Scene width={900} frame="static" history={false} />,
	// Voice off: Replay is drawn, inert, with the note that says how to replay.
	play: async ({ canvasElement }) => {
		await expectBlock(canvasElement, "static", true);
		await expect(
			canvasElement
				.querySelector('[data-spoken-control="replay"]')
				?.getAttribute("aria-disabled"),
		).toBe("true");
		await expect(
			canvasElement.textContent?.includes(
				"Voice is off. Turn it on to replay.",
			),
		).toBe(true);
	},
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
	play: async ({ canvasElement }) => {
		await expectBlock(canvasElement, "static", true);
		await expect(
			canvasElement
				.querySelector('[data-spoken-control="replay"]')
				?.getAttribute("aria-disabled"),
		).toBe("true");
		await expect(
			canvasElement.textContent?.includes(
				"Voice is off. Turn it on to replay.",
			),
		).toBe(true);
	},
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
