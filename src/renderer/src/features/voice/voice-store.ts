/**
 * SESSION VOICE'S RENDERER STATE (the backend's docs/design/qwen-voice.md): which
 * session holds the machine-wide slot, where the rig is, and where this window's
 * one voice exchange is.
 *
 * `active` is a MIRROR, never a decision. The slot lives on the server (V3); this
 * store holds the last value the server stated - the GET, a POST's answer, or the
 * feed's `voice` frame - so the toggle, the sidebar marker and the controller all
 * draw one answer. Nothing here writes the slot except by asking the route.
 *
 * `rig` mirrors main's `voice.qwen.status`: the Qwen rig (s2s and the Gateway)
 * is main's to start and stop, and this window only shows it.
 *
 * `phase` is the exchange, hands-free now (design Q8): `off` when this session
 * does not hold the slot, `starting` while the rig loads, `unheard` while the rig
 * is ready but nothing can hear (the header says which failure), `hearing` while
 * the rig's VAD says Ben is speaking, `speaking` while the rig is playing a
 * reply, `listening` while it is ready, a page is connected and nothing is owed,
 * `working` while a take this window relayed is out or its turn runs, `error`
 * when the rig or the last step failed. `hearing` and `speaking` come from the
 * Gateway's allowlisted events (`voice.qwen.event`), because only the rig knows
 * when audio is actually moving.
 */

import { create } from "zustand";
import type { QwenVoiceStatus } from "../../../../shared/desktop-contract";
import type { DesktopVoiceActive } from "../../../../shared/desktop-control-contract";

export type VoicePhase =
	| "off"
	| "starting"
	| "unheard"
	| "mic_prompting"
	| "mic_blocked"
	| "paused"
	| "hearing"
	| "speaking"
	| "listening"
	| "working"
	| "error";

/**
 * What the server spoke: the agent's own `Spoken:` paragraph (`summary`), or the
 * reply itself, cleaned and capped (`reply`). The wire field is `spoken_source`;
 * an older server sends none, and absence reads as `reply` - today's behaviour.
 */
export type VoiceSpokenSource = "summary" | "reply";

/**
 * WHAT THE RIG WAS ASKED TO SAY FOR ONE MESSAGE, kept by message id so the
 * transcript can draw the spoken summary's block in the state the audio is in
 * (spoken, cut short, stopped early, muted) without asking the server again.
 * This window's own record: a message spoken before a reload has none, and its
 * block reads as a plain "Spoken summary".
 */
export type VoiceSpokenEntry = {
	sessionId: string;
	source: VoiceSpokenSource;
	/** The server cut what was spoken at its cap. */
	truncated: boolean;
	/** The playback was cut by the person speaking (a barge-in). */
	interrupted: boolean;
	/** The speaker was muted when it was spoken: nothing was heard. */
	muted: boolean;
	at: number;
};

/** How many messages' spoken records are kept; a window's recent turns. */
export const VOICE_SPOKEN_KEPT = 24;

/** See `VoiceStoreState.reading`. */
export type ReadingPosition = {
	sessionId: string;
	messageId: string;
	segments: readonly string[];
	index: number;
};

/** One message waiting to be read aloud, in the conversation holding the slot. */
export type VoiceQueueItem = { sessionId: string; messageId: string };

/**
 * THE RUN A QUEUE BELONGS TO (the prototype's `S.run`): `pos` is the 1-based
 * index of the message the runner has taken off the queue (it advances when an
 * item is taken, not when audio starts), `total` how many the run holds. It
 * grows on arrival and shrinks when a queued message is removed or dropped, so
 * "Up next · n of m" and the footer's "n of m" read the whole run, not the rest.
 */
export type VoiceQueueRun = { pos: number; total: number };

/** The message whose audio the rig reported started, with why it was spoken. */
export type VoicePlaying = {
	sessionId: string;
	messageId: string;
	kind: "queue" | "replay";
};

/** The live half of the exchange, as the rig reports it. */
export type VoiceActivity = "speaking" | "hearing";

/** Why one exchange failed, as the strip says it. */
export type VoiceExchangeError = "not_sent";

/**
 * THE TWO TRANSIENT WORDS, each said once and then replaced by "Listening"
 * (design D2/D3). They are store state rather than component state because the
 * EVENTS that start them - a reply that ended, a playback that was cut - arrive
 * in the controller, one window's single subscription to the rig.
 *
 * `at` is when the word went up, so the strip can retire it without guessing.
 */
export type VoiceTick =
	| { kind: "ended"; sessionId: string; at: number; text: string | null }
	| { kind: "interrupted"; sessionId: string; at: number; seconds: number };

/**
 * ONE ROW OF THE COMPOSER'S HISTORY: an exchange (what was heard and what was
 * said back), or an event that belongs in the same list because the spoken half
 * never happened (an interruption, a take the card refused).
 *
 * The rows are this window's own record - the rig keeps no history the renderer
 * can read - and they are bounded by `VOICE_STORY_LIMIT`; "last 5" is the panel's
 * whole claim.
 */
export type VoiceStoryRow =
	| {
			kind: "exchange";
			at: number;
			sessionId: string;
			heard: string;
			spoken: string | null;
			/**
			 * The reply as DISPLAYED: the server's uncapped `full_text`, or the spoken
			 * text when the server has none. `spoken` is capped for the voice, so a
			 * long reply read from it ends mid-thought; History reads this instead.
			 */
			full: string | null;
			/**
			 * `full` is the server's own `full_text`, not the spoken text standing in
			 * for it. An older server sends none, and a cut reply's `full` is then
			 * itself capped, so a row must not describe itself as the whole reply.
			 */
			hasFullText: boolean;
			/** The AUDIO was cut at the server's cap; `full` is never cut. */
			truncated: boolean;
			/**
			 * What was spoken, and for which message. `summary` means the Voice line
			 * is the agent's spoken paragraph with a link to the full reply, not the
			 * reply itself; `reply` is History as the full-text change drew it.
			 */
			source: VoiceSpokenSource;
			messageId: string | null;
	  }
	| { kind: "interrupted"; at: number; sessionId: string; seconds: number }
	| { kind: "not_sent"; at: number; sessionId: string; heard: string };

/** How many rows the history panel keeps; "last 5" is its stated bound. */
export const VOICE_STORY_LIMIT = 5;

export type VoiceStoreState = {
	/** The slot as the server last stated it, or `undefined` before any read. */
	active: DesktopVoiceActive | undefined;
	/** Main's rig status, or `undefined` outside Electron (browser development). */
	rig: QwenVoiceStatus | undefined;
	/**
	 * What the rig is doing with audio right now (`voice.qwen.event`), or null.
	 * Cleared by its own stop/end events, so a lost event leaves "Listening"
	 * rather than a stuck "Speaking".
	 */
	activity: VoiceActivity | null;
	/**
	 * The last text this window had spoken, with the server's cut flag (§8). The
	 * TEXT is kept because the strip's caption and the history row both quote it;
	 * it is the server's own words for the answer, never a renderer-composed line.
	 */
	lastSpoken: {
		sessionId: string;
		text: string;
		truncated: boolean;
		/** Which message was spoken and what the server picked (`summary`/`reply`). */
		messageId?: string;
		source: VoiceSpokenSource;
		/** Automatic read-aloud, or a person's Replay press (the footer's words). */
		kind?: "queue" | "replay";
		/** When the words went out, so the cut chip can retire on the next take. */
		at: number;
	} | null;
	/** Per-message spoken records (see `VoiceSpokenEntry`), bounded, by message id. */
	spoken: Record<string, VoiceSpokenEntry>;
	/**
	 * A request from the History panel to show one message in the transcript
	 * ("Full reply in chat"). A nonce so asking twice for the same message scrolls
	 * twice; the transcript settles it, the way the notification drawer's does.
	 */
	reveal: { sessionId: string; messageId: string; nonce: number } | null;
	/**
	 * A message this window has asked the rig to speak and has not yet heard start
	 * (voice.text out, or the rig's answer in but no `playback.started` yet). The
	 * block says "Speaking" from the press, not "Spoken aloud" from a record that
	 * the audio may never back; Replay is unavailable while one is open, so a
	 * second press cannot restart the take. Cleared by the playback events, a
	 * refusal, a slot move, a rig that is gone, or the controller's own timeout.
	 */
	speakRequest: { sessionId: string; messageId: string; at: number } | null;
	/**
	 * WHERE THE READ-ALOUD IS, for the reading highlight: the message now being
	 * spoken, the server's pieces of its spoken text, and the piece the page
	 * reported started (-1 before the first). Only the BYOK page reports pieces;
	 * with no report `index` stays -1 and nothing is highlighted. The card draws
	 * from it only while the rig says that message is playing, so a stale value
	 * left after the audio ended draws nothing.
	 */
	reading: ReadingPosition | null;
	/**
	 * Messages waiting to be read aloud, oldest first. A summary read in series
	 * is queued behind the one playing instead of replacing it; every clear
	 * (typed reply, the person talking, pause, mute, a slot move, rig loss) drops
	 * the waiting ones and their blocks read "Not played".
	 */
	queue: VoiceQueueItem[];
	/** The run the queue is part of, or null when nothing is owed; see `run`. */
	run: VoiceQueueRun | null;
	/** The message the rig reported started (the cancelled mark's own target). */
	playing: VoicePlaying | null;
	/**
	 * Messages whose waiting place in `queue` was DROPPED before it was spoken
	 * (a typed reply, the person talking, pause, mute, a slot move, rig loss):
	 * their cards and rows read "Not played". A message id stays until it is
	 * queued or spoken again.
	 */
	skipped: Record<string, { sessionId: string; at: number }>;
	/**
	 * The last take this window relayed, so the strip can say "You said …" while
	 * the answer is being worked out. The take's text is the rig's transcript of
	 * what was heard - there is no partial transcript to show, so this is the
	 * first and only text of a take the renderer ever sees.
	 */
	lastTake: { sessionId: string; text: string; at: number } | null;
	/**
	 * The last take a card REFUSED, so the strip can say why in place (UX round 1,
	 * U1). The history keeps its own `not_sent` row; this is the same fact in the
	 * band's own words, because a refusal that only lands in the collapsed panel
	 * reads as a take that vanished.
	 */
	lastRefused: { sessionId: string; text: string; at: number } | null;
	/**
	 * When this window SAW the reply start playing, or null. The strip's
	 * interruption clock is this window's, not the Gateway's log time (design D9:
	 * the log's two records can share a second, so "Stopped at 0:00" was every
	 * interruption).
	 */
	playbackStartedAt: number | null;
	/**
	 * When the rig last became `ready`, for the short page-connect window (design
	 * D2 / U8): a ready rig with no page for a moment is a start, not a failure,
	 * and only after the grace does "Voice page not connected" mean it.
	 */
	readyAt: number | null;
	/** The transient word in the strip, or null when there is none. */
	tick: VoiceTick | null;
	/** The composer history panel's rows, oldest first, at most VOICE_STORY_LIMIT. */
	story: VoiceStoryRow[];
	/**
	 * When a take was DROPPED for length (BRIEF-1), on the Gateway's clock, or
	 * null. The VAD discards a segment over `--max_speech_ms`, so the strip owes
	 * the person a line instead of silence.
	 */
	droppedTakeAt: number | null;
	/** `working` (a take owed an answer) or `error` for one session; else null. */
	exchange: {
		kind: "working" | "error";
		sessionId: string;
		reason?: VoiceExchangeError;
	} | null;
	/** A control call (enable/disable) is in flight; the toggle shows it. */
	pending: boolean;
	/** The session that just LOST the slot to a switch, for its notice. */
	replaced: string | null;
	/**
	 * Sessions whose stream says a card is pending - an approval or a blocking
	 * ask - mirrored from the turn fold so the header can say so.
	 */
	cardPending: Record<string, true>;
};

type VoiceStoreActions = {
	setActive: (active: DesktopVoiceActive) => void;
	setRig: (rig: QwenVoiceStatus) => void;
	setExchange: (
		kind: "working" | "error" | null,
		sessionId: string | null,
		reason?: VoiceExchangeError,
	) => void;
	setActivity: (activity: VoiceActivity | null) => void;
	setLastSpoken: (spoken: SpokenInput) => void;
	/** Start (or clear) the reading position for the message about to be spoken. */
	setReading: (reading: ReadingPosition | null) => void;
	/** The page started piece `index` of the reply it is playing for `sessionId`. */
	setReadingIndex: (sessionId: string, index: number) => void;
	/** Open or close the in-flight speak request; see `speakRequest`. */
	setSpeakRequest: (
		request: { sessionId: string; messageId: string; at: number } | null,
	) => void;
	/**
	 * Queue one message to be read aloud, deduped against what this window
	 * already knows about it: a spoken record, a waiting place, the message in
	 * flight or the one playing.
	 */
	enqueue: (item: VoiceQueueItem) => void;
	/** Take the next message off the queue (advancing `run.pos`), or undefined. */
	shiftQueue: () => VoiceQueueItem | undefined;
	/** Remove one waiting message (a Replay press plays it now instead). */
	removeQueued: (messageId: string) => void;
	/** Drop every waiting message, marking each "Not played", and end the run. */
	clearQueue: (at?: number) => void;
	/**
	 * Mark ONE message "Not played" after it already left the queue unspoken (an
	 * automatic item whose ask a Replay press superseded), shrinking the run so
	 * the cards still waiting count what will actually play.
	 */
	markSkipped: (item: VoiceQueueItem) => void;
	/** Mark one message's own record interrupted (a barge-in from a Replay press). */
	markInterrupted: (messageId: string) => void;
	/** Mark the message the rig reported started (or none) for `notePlayback`. */
	setPlaying: (playing: VoicePlaying | null) => void;
	/**
	 * Undo a `setLastSpoken` the rig then refused (`{spoken:false}`): the strip's
	 * words and the message's record go back to what they were, so a refusal
	 * claims nothing. Does nothing when a newer take has already replaced it.
	 */
	restoreSpoken: (restore: SpokenRestore) => void;
	/** Ask the transcript to show one message; see `reveal`. */
	requestReveal: (sessionId: string, messageId: string) => void;
	settleReveal: (nonce: number) => void;
	setDroppedTake: (at: number | null) => void;
	/** A take was relayed: the strip's subject and the history's `You:` half. */
	noteTake: (sessionId: string, text: string, at: number) => void;
	/** A take was refused because a card is on screen: an event row, no words. */
	noteNotSent: (sessionId: string, heard: string, at: number) => void;
	/**
	 * Empty the history panel: its rows and the refused-take quote that repeats
	 * them. Nothing else moves - not the slot, the rig, the exchange or the strip's
	 * last spoken reply - so it is safe mid-conversation.
	 */
	clearStory: () => void;
	/**
	 * The rig's audio moved. `started` arms the interruption clock; `ended` says
	 * "Reply ended" for 1.5 s; `cancelled` says "Interrupted at m:ss" for 3 s and
	 * never plays the end cue (design D2/D3).
	 */
	notePlayback: (
		kind: "started" | "ended" | "cancelled",
		sessionId: string,
		at: number,
	) => void;
	/** Retire a transient word (the strip's own timer calls this). */
	clearTick: () => void;
	setPending: (pending: boolean) => void;
	setReplaced: (sessionId: string | null) => void;
	setCardPending: (sessionId: string, pending: boolean) => void;
};

type SpokenInput = {
	sessionId: string;
	text: string;
	/** The uncapped display text; absent from an older server, then `text`. */
	fullText?: string;
	truncated: boolean;
	/** The message spoken; absent for a gate announcement. */
	messageId?: string;
	source: VoiceSpokenSource;
	/** The speaker was muted when this went out. */
	muted?: boolean;
	/**
	 * An explicit second take of a message already spoken (Replay): it refreshes
	 * the strip and the message's record but completes no History row, because no
	 * take is waiting on it.
	 */
	replay?: boolean;
	at: number;
};

/** What `restoreSpoken` puts back: the state a refused speak overwrote. */
export type SpokenRestore = {
	messageId: string;
	/** The `at` the refused write carried: only that write is undone. */
	at: number;
	lastSpoken: VoiceStoreState["lastSpoken"];
	entry: VoiceSpokenEntry | undefined;
};

/** Oldest rows fall off the front, so the panel's "last 5" is the whole bound. */
function capStory(story: VoiceStoryRow[]): VoiceStoryRow[] {
	return story.length > VOICE_STORY_LIMIT
		? story.slice(story.length - VOICE_STORY_LIMIT)
		: story;
}

/** Fill the newest unanswered exchange for a session, or add nothing. */
function completeStoryRow(
	story: VoiceStoryRow[],
	spoken: SpokenInput,
): VoiceStoryRow[] {
	for (let index = story.length - 1; index >= 0; index--) {
		const row = story[index];
		if (
			row.kind !== "exchange" ||
			row.sessionId !== spoken.sessionId ||
			row.spoken !== null
		)
			continue;
		const next = [...story];
		// An empty or whitespace-only `full_text` is no display text either: the
		// spoken words still say something, a blank row would not.
		const fullText = spoken.fullText?.trim();
		next[index] = {
			...row,
			spoken: spoken.text,
			full: fullText || spoken.text,
			hasFullText: Boolean(fullText),
			truncated: spoken.truncated,
			source: spoken.source,
			messageId: spoken.messageId ?? null,
		};
		return next;
	}
	return story;
}

/** Record one message's spoken state, newest last, oldest dropped past the bound. */
function keepSpoken(
	spoken: Record<string, VoiceSpokenEntry>,
	messageId: string,
	entry: VoiceSpokenEntry,
): Record<string, VoiceSpokenEntry> {
	const next = { ...spoken };
	// Re-insert so a replayed message is the newest key, not the next to go.
	delete next[messageId];
	next[messageId] = entry;
	const keys = Object.keys(next);
	for (const key of keys.slice(0, Math.max(0, keys.length - VOICE_SPOKEN_KEPT)))
		delete next[key];
	return next;
}

/** The waiting messages, marked "Not played" (bounded like `spoken`). */
function dropToSkipped(
	queue: VoiceQueueItem[],
	skipped: VoiceStoreState["skipped"],
	at: number = Date.now(),
): VoiceStoreState["skipped"] {
	if (queue.length === 0) return skipped;
	const next = { ...skipped };
	for (const item of queue)
		next[item.messageId] = { sessionId: item.sessionId, at };
	const keys = Object.keys(next);
	for (const key of keys.slice(0, Math.max(0, keys.length - VOICE_SPOKEN_KEPT)))
		delete next[key];
	return next;
}

export const useVoiceStore = create<VoiceStoreState & VoiceStoreActions>(
	(set, get) => ({
		active: undefined,
		rig: undefined,
		activity: null,
		lastSpoken: null,
		spoken: {},
		reveal: null,
		speakRequest: null,
		reading: null,
		queue: [],
		run: null,
		playing: null,
		skipped: {},
		lastTake: null,
		lastRefused: null,
		playbackStartedAt: null,
		readyAt: null,
		tick: null,
		story: [],
		droppedTakeAt: null,
		exchange: null,
		pending: false,
		replaced: null,
		cardPending: {},
		setActive: (active) => {
			const { exchange } = get();
			/*
			 * THE SLOT MOVING ENDS AN EXCHANGE FOR THE SESSION THAT LOST IT. A turn
			 * already admitted keeps running in that session - voice does not cancel
			 * agent work - but its answer is no longer spoken.
			 *
			 * It also clears the live activity: the rig cancels on a move, but a
			 * lost cancel must not leave the new holder's header saying "Speaking".
			 */
			const lost =
				exchange !== null && active?.session_id !== exchange.sessionId;
			const moved = get().active?.session_id !== active?.session_id;
			set({
				active,
				...(lost ? { exchange: null } : {}),
				// A "Full reply in chat" press for a conversation that no longer holds
				// the voice would sit here until that conversation is opened, then
				// scroll it unprompted; and a speak request for the old slot is moot.
				// The wait queue belongs to the old slot too: its waiting messages
				// read "Not played" and the run ends with it.
				...(moved
					? {
							reveal: null,
							speakRequest: null,
							playing: null,
							run: null,
							queue: [],
							skipped: dropToSkipped(get().queue, get().skipped),
						}
					: {}),
				/*
				 * A TRANSIENT WORD DOES NOT SURVIVE A MOVE: "Interrupted at 0:24"
				 * belongs to the session that lost the slot, and the new holder's strip
				 * must not open with a sentence about audio it never played. The
				 * playback clock goes with them, so a tail event from the old session
				 * cannot say "Reply ended" here (UX round 1, U3).
				 */
				...(moved
					? {
							activity: null,
							tick: null,
							lastRefused: null,
							playbackStartedAt: null,
						}
					: {}),
			});
		},
		/*
		 * A RIG THAT IS NOT READY, OR A PAGE THAT IS GONE, HAS NO LIVE ACTIVITY
		 * (review M1): a lost `playback.ended` must not leave "Speaking" up after
		 * the rig stopped or the page dropped, so the mirror clears whenever the
		 * status could no longer support the claim.
		 */
		setRig: (rig) => {
			const usable = rig.rig === "ready" && (rig.clients ?? 0) > 0;
			set((state) => ({
				rig,
				activity: usable ? state.activity : null,
				// The same condition: a rig that cannot play has no start to wait for,
				// nothing playing, and no queue it could read: the waiting ones read
				// "Not played".
				speakRequest: usable ? state.speakRequest : null,
				...(usable
					? {}
					: {
							playing: null,
							run: null,
							queue: [],
							skipped: dropToSkipped(state.queue, state.skipped),
						}),
				/*
				 * THE PAGE-CONNECT WINDOW (design D2 / U8) opens on the ready
				 * transition AND again whenever a connected page drops while the rig
				 * stays ready - which is what a move does when main recreates the page
				 * to stop the old session's audio (U3). A later drop deserves the same
				 * neutral "Connecting voice" beat a startup gets; only the window's END
				 * turns into the "not connected" failure.
				 */
				readyAt:
					rig.rig !== "ready"
						? null
						: (rig.clients ?? 0) > 0
							? null
							: state.rig?.rig === "ready" && (state.rig.clients ?? 0) > 0
								? Date.now()
								: (state.readyAt ?? Date.now()),
			}));
		},
		setActivity: (activity) => set({ activity }),
		setLastSpoken: (input) => {
			set((state) => {
				const skipped = { ...state.skipped };
				if (input.messageId) delete skipped[input.messageId];
				return {
					lastSpoken: {
						sessionId: input.sessionId,
						text: input.text,
						truncated: input.truncated,
						messageId: input.messageId,
						source: input.source,
						kind: input.replay ? "replay" : "queue",
						at: input.at,
					},
					spoken: input.messageId
						? keepSpoken(state.spoken, input.messageId, {
								sessionId: input.sessionId,
								source: input.source,
								truncated: input.truncated,
								interrupted: false,
								muted: input.muted === true,
								at: input.at,
							})
						: state.spoken,
					skipped,
					/*
					 * The history's `Voice:` half lands on the row its take opened: the take is
					 * relayed first and the reply is spoken afterwards, so the newest row for
					 * this session that nothing has answered yet is that take's own row. A
					 * spoken line with no such row (a gate announcement, or a reply spoken
					 * after the window was reloaded) has no exchange to complete and adds
					 * none - a row with no question would say nothing true. A REPLAY has none
					 * either, and must not hand a message's summary to a take still in flight.
					 */
					story: input.replay
						? state.story
						: completeStoryRow(state.story, input),
				};
			});
		},
		setSpeakRequest: (speakRequest) => set({ speakRequest }),
		setReading: (reading) => set({ reading }),
		setReadingIndex: (sessionId, index) =>
			set((state) => {
				const reading = state.reading;
				if (reading?.sessionId !== sessionId) return {};
				// The pieces play in order, so a reply's first report is piece 0 and
				// every later one is further on: a late report from the reply this
				// one replaced (a higher index while ours has not started) is ignored.
				const next = reading.index < 0 ? index === 0 : index > reading.index;
				return next ? { reading: { ...reading, index } } : {};
			}),
		setPlaying: (playing) => set({ playing }),
		enqueue: (item) =>
			set((state) => {
				const entry = state.spoken[item.messageId];
				// DEDUPE BY ID: a spoken message (not dropped), one already waiting,
				// the one in flight and the one playing are never queued twice.
				if (entry && state.skipped[item.messageId] === undefined) return {};
				if (state.queue.some((queued) => queued.messageId === item.messageId))
					return {};
				if (state.speakRequest?.messageId === item.messageId) return {};
				if (state.playing?.messageId === item.messageId) return {};
				const skipped = { ...state.skipped };
				delete skipped[item.messageId];
				const run = state.run ?? { pos: 0, total: 0 };
				return {
					queue: [...state.queue, item],
					run: { pos: run.pos, total: run.total + 1 },
					skipped,
				};
			}),
		shiftQueue: () => {
			const state = get();
			if (state.queue.length === 0) {
				if (state.run !== null) set({ run: null });
				return undefined;
			}
			const [item, ...rest] = state.queue;
			const run = state.run ?? { pos: 0, total: state.queue.length };
			set({ queue: rest, run: { pos: run.pos + 1, total: run.total } });
			return item;
		},
		removeQueued: (messageId) =>
			set((state) => {
				if (!state.queue.some((queued) => queued.messageId === messageId))
					return {};
				const queue = state.queue.filter(
					(queued) => queued.messageId !== messageId,
				);
				// A run that has not taken anything yet has no playing card to count.
				const run = state.run
					? { pos: state.run.pos, total: Math.max(0, state.run.total - 1) }
					: null;
				return { queue, run: run && run.total > 0 ? run : null };
			}),
		clearQueue: (at = Date.now()) =>
			set((state) => {
				if (state.queue.length === 0 && state.run === null) return {};
				return {
					queue: [],
					run: null,
					skipped: dropToSkipped(state.queue, state.skipped, at),
				};
			}),
		markSkipped: (item) =>
			set((state) => {
				const skipped = dropToSkipped([item], state.skipped);
				if (state.run === null) return { skipped };
				// The item was already taken off the queue (its `pos` step counts it),
				// so both sides shrink: the run names only what will play.
				const total = Math.max(0, state.run.total - 1);
				const pos = Math.max(0, state.run.pos - 1);
				return {
					skipped,
					run: total > 0 ? { pos, total } : null,
				};
			}),
		markInterrupted: (messageId) =>
			set((state) => {
				const entry = state.spoken[messageId];
				if (!entry || entry.interrupted) return {};
				return {
					spoken: {
						...state.spoken,
						[messageId]: { ...entry, interrupted: true },
					},
				};
			}),
		restoreSpoken: (restore) =>
			set((state) => {
				// A newer speak (or a take that replaced the words) owns the record now.
				if (state.lastSpoken?.at !== restore.at) return {};
				const spoken = { ...state.spoken };
				if (restore.entry) spoken[restore.messageId] = restore.entry;
				else delete spoken[restore.messageId];
				return { lastSpoken: restore.lastSpoken, spoken };
			}),
		requestReveal: (sessionId, messageId) =>
			set((state) =>
				// Only the conversation that holds the voice has a History to ask from;
				// a request for any other is dropped rather than left to fire later.
				state.active?.session_id !== sessionId
					? {}
					: {
							reveal: {
								sessionId,
								messageId,
								nonce: (state.reveal?.nonce ?? 0) + 1,
							},
						},
			),
		settleReveal: (nonce) =>
			set((state) => (state.reveal?.nonce === nonce ? { reveal: null } : {})),
		setDroppedTake: (droppedTakeAt) => set({ droppedTakeAt }),
		noteTake: (sessionId, text, at) =>
			set((state) => ({
				lastTake: { sessionId, text, at },
				lastRefused: null,
				story: capStory([
					...state.story,
					{
						kind: "exchange",
						at,
						sessionId,
						heard: text,
						spoken: null,
						full: null,
						hasFullText: false,
						truncated: false,
						source: "reply",
						messageId: null,
					},
				]),
			})),
		clearStory: () => set({ story: [], lastRefused: null }),
		noteNotSent: (sessionId, heard, at) =>
			set((state) => ({
				lastRefused: { sessionId, text: heard, at },
				story: capStory([
					...state.story,
					{ kind: "not_sent", at, sessionId, heard },
				]),
			})),
		notePlayback: (kind, sessionId, at) => {
			const state = get();
			/*
			 * A PLAYBACK EVENT SETTLES THE WAIT FOR ITS OWN MESSAGE, NOT FOR A NEW ONE
			 * (barge-in): while a replacement is starting its speak request is open
			 * under a different message id, and the OLD playback's cancel or end (BYOK
			 * emits the cancel inside `speak()`) must not close it. An event naming
			 * the request's own message, or with no request open, still closes it.
			 */
			const request = state.speakRequest;
			if (
				request &&
				(state.playing?.messageId === request.messageId ||
					state.playing === null)
			)
				set({ speakRequest: null });
			if (kind === "started") {
				set({
					playbackStartedAt: at,
					playing: state.lastSpoken?.messageId
						? {
								sessionId,
								messageId: state.lastSpoken.messageId,
								kind: state.lastSpoken.kind ?? "queue",
							}
						: null,
				});
				return;
			}
			// The playback is over (finished or cut): nothing is playing now.
			if (state.playing) set({ playing: null });
			if (kind === "ended") {
				/*
				 * AN END WE DID NOT SEE START IS NOT A WORD (UX round 1, U3): after a
				 * slot move the old session's tail can still arrive, attributed here.
				 * Without a start on record there is nothing this strip can honestly
				 * say it finished.
				 */
				if (state.playbackStartedAt === null) {
					set({ activity: null });
					return;
				}
				set({
					playbackStartedAt: null,
					playing: null,
					tick: {
						kind: "ended",
						sessionId,
						at,
						text: state.lastSpoken?.text ?? null,
					},
				});
				return;
			}
			/*
			 * A CANCELLED PLAYBACK IS AN INTERRUPTION, and how far into the reply it
			 * happened is the one number that separates a real barge-in from a
			 * phantom cut (design D3). With no start time on record the words would
			 * have to be invented, so the strip says nothing instead.
			 */
			const startedAt = state.playbackStartedAt;
			if (startedAt === null) {
				set({ activity: null });
				return;
			}
			const seconds = Math.max(0, Math.round((at - startedAt) / 1000));
			/*
			 * A CANCEL INSIDE THE FIRST SECOND IS A PHANTOM (UX round 1, D6/U9): the
			 * rig cancels the response it is replacing as the next take starts, and
			 * that cancel used to add a second "Stopped at 0:00" row for the same
			 * interruption. Nothing audible was played, so there is nothing to say.
			 */
			if (seconds === 0) {
				set({ playbackStartedAt: null, activity: null });
				return;
			}
			/* One row per interruption, however many cancels name it. */
			const last = state.story.at(-1);
			if (
				last?.kind === "interrupted" &&
				last.sessionId === sessionId &&
				last.at === at
			) {
				set({ playbackStartedAt: null });
				return;
			}
			/*
			 * THE CARD MARKED "STOPPED EARLY" IS THE ONE WHOSE AUDIO WAS CUT: the
			 * message the rig reported started (`playing`), never `lastSpoken` - on a
			 * barge-in the replacement is already in `lastSpoken`, and marking it
			 * would put "stopped early" on the card that is about to play.
			 */
			const spokenId =
				state.playing && state.playing.sessionId === sessionId
					? state.playing.messageId
					: undefined;
			const spokenEntry = spokenId ? state.spoken[spokenId] : undefined;
			set({
				playbackStartedAt: null,
				playing: null,
				// The block under the message says "stopped early" for as long as the
				// message is on screen; the strip's own word retires in three seconds.
				...(spokenId && spokenEntry && spokenEntry.sessionId === sessionId
					? {
							spoken: {
								...state.spoken,
								[spokenId]: { ...spokenEntry, interrupted: true },
							},
						}
					: {}),
				tick: { kind: "interrupted", sessionId, at, seconds },
				story: capStory([
					...state.story,
					{ kind: "interrupted", at, sessionId, seconds },
				]),
			});
		},
		clearTick: () => set({ tick: null }),
		setExchange: (kind, sessionId, reason) =>
			set({
				exchange:
					kind && sessionId
						? reason
							? { kind, sessionId, reason }
							: { kind, sessionId }
						: null,
			}),
		setPending: (pending) => set({ pending }),
		setReplaced: (replaced) => set({ replaced }),
		setCardPending: (sessionId, pending) => {
			const current = get().cardPending;
			if (Boolean(current[sessionId]) === pending) return;
			const next = { ...current };
			if (pending) next[sessionId] = true;
			else delete next[sessionId];
			set({ cardPending: next });
		},
	}),
);

/**
 * What one Gateway event does to the activity: a new activity, `"idle"` to
 * clear it, or null when the event says nothing about audio (a response
 * finishing, a task moving). `playback.ended` and `playback.cancelled` both
 * clear; the cancelled one never plays the end earcon, which the caller owns.
 */
export function activityOfEvent(type: string): VoiceActivity | "idle" | null {
	switch (type) {
		case "realtime.playback.started":
			return "speaking";
		case "realtime.provider.speech_started":
			return "hearing";
		case "realtime.playback.ended":
		case "realtime.playback.cancelled":
		case "realtime.provider.speech_stopped":
			return "idle";
		default:
			return null;
	}
}

/** The session holding the slot, or null when voice is off everywhere. */
export const voiceSessionOf = (
	active: DesktopVoiceActive | undefined,
): string | null => active?.session_id ?? null;

/**
 * The phase one session's header shows: derived, never stored, so the slot, the
 * rig and the exchange cannot disagree about it.
 */
export function voicePhaseOf(
	state: Pick<VoiceStoreState, "active" | "rig" | "exchange" | "activity">,
	sessionId: string | undefined,
): VoicePhase {
	const holder = Boolean(sessionId) && state.active?.session_id === sessionId;
	/*
	 * THE MICROPHONE IS APP-GLOBAL, NOT THE SLOT'S (QA round 3, Q-1): there is one
	 * hidden page and one OS dialog for the whole app, and during a start the slot
	 * has not moved yet - so gating these on the slot resolved to "off" and drew
	 * "Start voice" over a live prompt on the conversation the person had just
	 * clicked. Prompting and blocked surface on whichever conversation is being
	 * viewed. The rig's own error still wins on the session that holds the slot.
	 */
	if (!holder) {
		if (state.rig?.mic === "denied") return "mic_blocked";
		if (state.rig?.mic === "prompting") return "mic_prompting";
		return "off";
	}
	// `holder` is only true for a defined session; this is the type's narrowing.
	if (sessionId === undefined) return "off";
	const rig = state.rig?.rig;
	// A RIG error wins over this window's exchange (UX round 2, U9): a stale
	// "not sent" would hide the rig's reason and its "Try again".
	if (rig === "error") return "error";
	// A failed take is the state the person must act on, even while they talk.
	if (
		state.exchange?.sessionId === sessionId &&
		state.exchange.kind === "error"
	)
		return "error";
	/*
	 * THE MICROPHONE OUTRANKS THE READY/STOPPED WORDS (review M3): a pending
	 * prompt is what is happening right now, and a denial is the thing to fix.
	 * Without these a stopped rig would offer "Start voice" over a blocked mic,
	 * and a start waiting on the OS dialog would read "Starting voice" forever.
	 */
	/*
	 * PAUSE OUTRANKS THE MICROPHONE AND THE READY WORDS: while paused the page is
	 * closed, so there is nothing hearing, nothing to speak through and no
	 * microphone to be blocked - the mic's verdict is about a page that is not
	 * there. The rig's ERROR above it still wins: dead models are news.
	 */
	if (state.rig?.paused) return "paused";
	if (state.rig?.mic === "denied") return "mic_blocked";
	if (state.rig?.mic === "prompting") return "mic_prompting";
	if (rig === "starting") return "starting";
	// `stopped` while the slot is held (an app relaunch) is `off` with the
	// "Start voice" action; the indicator reads `rig` for that.
	if (rig === "stopped") return "off";
	// Outside Electron there is no rig to ask (browser development): as before.
	if (state.rig === undefined) return "listening";
	/*
	 * AUDIO MOVING BEATS "WORKING": the moment the rig plays a reply the turn is
	 * no longer what the person is waiting on, and while they speak, "Hearing
	 * you" is the honest word even if a turn is out.
	 */
	if (state.activity) return state.activity;
	if (state.exchange?.sessionId === sessionId) return state.exchange.kind;
	return (state.rig.clients ?? 0) > 0 ? "listening" : "unheard";
}
