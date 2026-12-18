/**
 * WHAT THE SPOKEN-SUMMARY BLOCK SAYS, derived and never stored.
 *
 * The block under a message is one element in a handful of states (the design's
 * frames 4a-13). Which state is a fact about the voice store - is voice on in
 * this conversation, was THIS message spoken by this window, is the rig playing
 * it right now, was it cut - so it is a function of those facts, pinned by
 * `scripts/spoken-summary.test.mjs`, rather than a ladder inside a component
 * that only a render could check.
 *
 * Two rules the states keep:
 *   - A block claims nothing the audio did not do. "Spoken aloud" needs the
 *     server to have spoken THIS paragraph (`source: "summary"`); a message the
 *     window never spoke, or spoke without the summary, is a plain "Spoken
 *     summary" with no control, because there is nothing it can replay.
 *   - A control is offered only where it does something, by ONE rule for every
 *     Replay in the app (`replayOffer`: the block, the strip, History, the
 *     footnote): not at all when this conversation does not hold the voice or
 *     the voice is paused; inert (drawn, `aria-disabled`, with the voice-off
 *     note) when voice is off; "Play" (unmute, then say it) while the speaker is
 *     muted; "Replay" otherwise. A press while something plays is a barge-in -
 *     it stops the one now speaking and plays the pressed one - so it is never
 *     disabled for being busy.
 */

import type { VoiceSpokenEntry, VoiceStoreState } from "./voice-store";

export type SpokenBlockTone =
	/** The paragraph is still being written and the answer will be spoken. */
	| "upcoming"
	/** The rig is playing it now. */
	| "speaking"
	| "spoken"
	/** Waiting in the read-aloud queue behind whatever plays now. */
	| "queued"
	/** Dropped before it was spoken (a typed reply, talking, pause, mute). */
	| "skipped"
	/** The person spoke over it. */
	| "stopped"
	/** The speaker was muted: nothing was heard. */
	| "muted"
	/** The summary itself was longer than the cap. */
	| "cut"
	/** The summary's own Play (via the speech store) failed to play. */
	| "error"
	/** Not spoken by this window, or voice is off: a record of what was said. */
	| "static";

export type SpokenBlockControl = "replay" | "play" | null;

export type SpokenBlockView = {
	tone: SpokenBlockTone;
	control: SpokenBlockControl;
	/**
	 * The control is drawn and keeps focus but does nothing (`aria-disabled`):
	 * voice is off in this conversation. Unmounting it would drop the focus of
	 * the person who just pressed it.
	 */
	disabled: boolean;
	/** Voice is off: the button is inert and says so (`replay_voice_off`). */
	voiceOff?: boolean;
	/** A Replay press would stop the one now speaking (`replay_stops_current`). */
	stopsCurrent?: boolean;
	/** Where in the run a queued block stands, for "Up next · n of m". */
	queue?: { pos: number; total: number };
	/**
	 * THIS CHAT DOES NOT OWN THE LANE (voice off, held by another conversation,
	 * or paused): the block carries no lane control and draws the speech-path
	 * Play instead (`summaryPlayView`), which reads the summary only through the
	 * speech store and needs no voice slot.
	 */
	speechPath?: true;
};

/** The facts every Replay entry point reads; see `replayOffer`. */
export type ReplayFacts = {
	/** This conversation holds the voice slot. */
	voiceHere: boolean;
	/** No conversation holds the voice slot: voice is off for this chat. */
	voiceOff: boolean;
	/** The page is closed: nothing could be heard. */
	paused: boolean;
	/** The speaker is muted. */
	muted: boolean;
};

/**
 * The facts of `replayOffer` for one conversation, read from the voice store.
 * Busy is deliberately NOT a fact: a press while something plays is a barge-in
 * (stop the one now speaking, play the pressed one), so no Replay is disabled
 * for being busy.
 */
export function replayFactsOf(
	state: Pick<VoiceStoreState, "active" | "rig">,
	sessionId: string | undefined,
): ReplayFacts {
	return {
		voiceHere:
			sessionId !== undefined && state.active?.session_id === sessionId,
		voiceOff: state.active === undefined || state.active === null,
		paused: state.rig?.paused === true,
		muted: state.rig?.muted === true,
	};
}

/** What a Replay entry point draws: its word and whether a press does anything. */
export type ReplayOffer = {
	word: "replay" | "play";
	disabled: boolean;
	/** Voice is off: the button is inert and its note says how to turn voice on. */
	voiceOff: boolean;
};

/**
 * THE ONE AVAILABILITY RULE FOR REPLAY. `null` means not offered: paused (the
 * rig refuses a speak, and Pause stops and clears), or the slot is held by
 * another conversation (moving the slot is out of scope). Voice off keeps the
 * button visible but inert with a note; otherwise Replay (or "Play" while muted)
 * and never disabled for being busy - a press is a barge-in.
 */
export function replayOffer(facts: ReplayFacts): ReplayOffer | null {
	if (facts.paused) return null;
	if (facts.voiceHere)
		return {
			word: facts.muted ? "play" : "replay",
			disabled: false,
			voiceOff: false,
		};
	if (facts.voiceOff) return { word: "replay", disabled: true, voiceOff: true };
	return null;
}

export type SpokenBlockInput = {
	/** The message is still streaming in. */
	streaming: boolean;
	/** This conversation holds the voice slot. */
	voiceHere: boolean;
	/** A take of this window is owed an answer in this conversation. */
	answerOwed: boolean;
	/** No conversation holds the voice slot: Replay is inert with a note. */
	voiceOff: boolean;
	/** This window's record of speaking the message, if it did. */
	entry: VoiceSpokenEntry | undefined;
	/** The rig is playing THIS message's words right now. */
	playingThis: boolean;
	/** This message was asked of the rig and has not started: see `speakRequest`. */
	requested: boolean;
	/** The rig's speaker is muted right now. */
	muted: boolean;
	/** The voice is paused. */
	paused: boolean;
	/** The message is waiting in the queue; with `queuePos` reads "Up next · n of m". */
	queued: boolean;
	/** The run the queue belongs to and this message's place in it. */
	queuePos?: { pos: number; total: number };
	/** The queue dropped this message before it was spoken: "Not played". */
	skipped: boolean;
	/** A Replay press would stop the one now speaking. */
	stopsCurrent: boolean;
};

/**
 * THE FACTS ONE MESSAGE'S BLOCK READS, derived from the voice store state. The
 * hook (`useSpokenFacts`) subscribes to these fields one at a time and the state
 * table's tests call this door, so the table is never handed an input the app
 * cannot build - a queued message, for one, has NO spoken record yet.
 */
export function spokenFactsOf(
	state: VoiceStoreState,
	sessionId: string | undefined,
	messageId: string,
): Omit<SpokenBlockInput, "streaming"> {
	const voiceHere =
		sessionId !== undefined && state.active?.session_id === sessionId;
	const entry = state.spoken[messageId];
	const playingThis =
		state.activity === "speaking" &&
		state.lastSpoken?.messageId === messageId &&
		state.lastSpoken.sessionId === sessionId;
	const requested =
		state.speakRequest?.messageId === messageId &&
		state.speakRequest.sessionId === sessionId;
	const muted = state.rig?.muted === true;
	const paused = state.rig?.paused === true;
	const voiceOff = state.active === undefined || state.active === null;
	const index =
		state.run === null
			? -1
			: state.queue.findIndex((item) => item.messageId === messageId);
	const queued = state.run !== null && index >= 0;
	// "Up next · n of m" counts the WHOLE run: the one playing is `run.pos`,
	// the first waiting one is `run.pos + 1`.
	const queuePos =
		queued && state.run !== null
			? { pos: state.run.pos + index + 1, total: state.run.total }
			: undefined;
	const skipped = state.skipped[messageId] !== undefined;
	// A Replay press stops whatever is playing or asked for, unless it is this
	// message itself (a repeated press is a restart, not a barge-in elsewhere).
	const stopsCurrent =
		(state.activity === "speaking" &&
			state.lastSpoken?.messageId !== undefined &&
			state.lastSpoken.messageId !== messageId) ||
		(state.speakRequest !== null && state.speakRequest.messageId !== messageId);
	const answerOwed =
		state.exchange?.kind === "working" &&
		state.exchange.sessionId === sessionId;
	return {
		voiceHere,
		voiceOff,
		answerOwed,
		entry,
		playingThis,
		requested,
		muted,
		paused,
		queued,
		queuePos,
		skipped,
		stopsCurrent,
	};
}

export function spokenBlockView(input: SpokenBlockInput): SpokenBlockView {
	const { entry } = input;
	const none = (tone: SpokenBlockTone): SpokenBlockView => ({
		tone,
		control: null,
		disabled: false,
	});
	/*
	 * NOT THIS CHAT'S LANE (voice off, another conversation holds the slot, or the
	 * voice is paused): the summary text is already written, so the card keeps it
	 * and offers the speech-path Play - the summary read through the speech store,
	 * with no voice slot, no mic and no change to voice's state. The lane's inert
	 * "Voice is off. Turn it on to replay." is replaced by that working Play
	 * (design D3/D5).
	 *
	 * NO CONTROL WHILE THE REPLY IS STILL STREAMING (design review, D1): the
	 * paragraph is cut off mid-sentence, so a Play would read a fragment (and spend
	 * credit on it) under a key the finished text never has. The card draws its
	 * words without a control until the reply is complete, as the lane does.
	 */
	const speechPath = !input.voiceHere || input.paused;
	if (speechPath && input.streaming) return none("static");
	if (speechPath) {
		return { tone: "static", control: null, disabled: false, speechPath: true };
	}
	if (input.streaming && !entry)
		return none(input.answerOwed ? "upcoming" : "static");
	const offer = replayOffer(input);
	/*
	 * THE CONTROL IS DRAWN WHEREVER IT IS OFFERED: on every summary card and
	 * (in the composer) every History row and reply footnote. Voice off keeps it
	 * drawn and inert with the note - the person chose silence, and a press must
	 * not turn voice on by itself. Held by another conversation offers nothing.
	 */
	const control = (tone: SpokenBlockTone, word?: "play"): SpokenBlockView => ({
		tone,
		control: offer ? (word ?? (tone === "muted" ? "play" : offer.word)) : null,
		disabled: offer?.disabled ?? false,
		...(offer?.voiceOff ? { voiceOff: true } : {}),
		...(input.stopsCurrent ? { stopsCurrent: true } : {}),
	});
	// ASKED, NOT YET ANSWERED: the server has not said which words it will speak,
	// but the block exists only because the message carries the paragraph. "Speaking"
	// from the press closes the gap that used to read "Spoken summary"; a refusal
	// closes the request and the block goes back to what it was.
	if (!entry && input.requested)
		return control(input.muted ? "muted" : "speaking");
	// DROPPED BEFORE IT WAS SPOKEN: the card says "Not played".
	if (input.skipped) return control("skipped");
	/*
	 * WAITING BEHIND SOMETHING ELSE: "Up next · n of m", counting the whole run.
	 * CHECKED BEFORE THE RECORD: a queued message has none yet - the record is
	 * written when its own speak is issued - so reading the entry first turned
	 * every queued card into "Spoken summary" (review round 1, BLOCKER).
	 */
	if (input.queued) {
		const view = control("queued");
		return input.queuePos ? { ...view, queue: input.queuePos } : view;
	}
	// NEVER SPOKEN BY THIS WINDOW, OR SPOKEN FROM THE REPLY (no summary): a plain
	// "Spoken summary" record that still offers Replay.
	if (!entry || entry.source !== "summary") return control("static");
	if (input.playingThis || input.requested)
		return control(input.muted ? "muted" : "speaking");
	if (entry.muted) return control("muted");
	if (entry.interrupted) return control("stopped");
	if (entry.truncated) return control("cut");
	return control("spoken");
}

/**
 * The footnote under a reply the server spoke from its own text and cut at the
 * cap (frame 10): the summary block never drew, so the cut has to be said here.
 * It is true only for `source: "reply"` - a summary's own cut is the block's
 * label - and only while voice is on, the one time Replay does anything.
 */
export function replyCutNote(
	entry: VoiceSpokenEntry | undefined,
	voiceHere: boolean,
): boolean {
	return (
		voiceHere &&
		entry !== undefined &&
		entry.source === "reply" &&
		entry.truncated
	);
}

/**
 * HOW MANY CHARACTERS OF THE REPLAYED WORDS AN ACCESSIBLE NAME QUOTES (the
 * approved prototype's `short(text, 48)`).
 */
const REPLAY_WHAT_CHARS = 48;
/** One line, one space between words: an accessible name is a single string. */
const REPLAY_WHAT_SPACE = /\s+/g;
/** Closing full stops (and spaces) dropped so the name's ". " join never doubles. */
const REPLAY_WHAT_TRAIL = /[\.\s]+$/;

/**
 * THE WORDS A REPLAY CONTROL QUOTES IN ITS ACCESSIBLE NAME: the spoken text on
 * one line, cut to ~48 characters with an ellipsis, and with its closing full
 * stops dropped so the name's own ". " between notes never reads as a double
 * period ("...afterwards.. Stops the one now speaking").
 */
export function replayWhat(text: string | undefined): string {
	const flat = (text ?? "").replace(REPLAY_WHAT_SPACE, " ").trim();
	if (flat.length <= REPLAY_WHAT_CHARS)
		return flat.replace(REPLAY_WHAT_TRAIL, "");
	const cut = flat
		.slice(0, REPLAY_WHAT_CHARS - 1)
		.trimEnd()
		.replace(REPLAY_WHAT_TRAIL, "");
	return `${cut}…`;
}

/**
 * WHETHER THE FALLBACK FOOTNOTE SHOWS AT ALL: any reply the server spoke from
 * its own text has no summary card to carry Replay, so its footnote does -
 * whatever this conversation's voice state, because voice off shows the inert
 * button and a held or paused conversation offers none. `cut` picks the
 * existing cut wording; otherwise the plain spoken note.
 */
export function replyNote(
	entry: VoiceSpokenEntry | undefined,
): { cut: boolean } | null {
	if (entry === undefined || entry.source !== "reply") return null;
	return { cut: entry.truncated };
}

/* -------------------------------------------------------------------------- */
/* THE SUMMARY'S OWN PLAY (speech store; no voice slot)                        */
/* -------------------------------------------------------------------------- */

/** How one card's last speech-store play ended; see `SpeechKeyOutcome`. */
export type SummaryPlayOutcome = "finished" | "stopped" | "error";

/** What the card reads from the speech store and the credential gate. */
export type SummaryPlayFacts = {
	/** The key's synthesis request is out ("Preparing audio…"). */
	loading: boolean;
	/** The key is playing now. */
	playing: boolean;
	/** How the key's last press ended, when one has. */
	outcome: SummaryPlayOutcome | undefined;
	/** The speech gate refuses an idle press (the one the speaker icon reads). */
	gateBlocked: boolean;
};

export type SummaryPlayView = {
	/** The card's tone (data-spoken-summary), reusing the lane's vocabulary. */
	tone: SpokenBlockTone;
	/** The button's word: Play, Stop, Replay or Try again. */
	control: "play" | "stop" | "replay" | "retry";
	/** The button is drawn and focusable but inert (`aria-disabled`). */
	disabled: boolean;
	/** The card's label is the failure sentence in danger ink. */
	error: boolean;
};

/**
 * THE ONE STATE TABLE for the card's Play (design D3/D4). Playing and loading
 * answer first, then the last outcome, and the gate only ever blocks a press
 * that would START audio: Stop is always pressable.
 */
export function summaryPlayView(facts: SummaryPlayFacts): SummaryPlayView {
	if (facts.playing)
		return { tone: "speaking", control: "stop", disabled: false, error: false };
	if (facts.loading)
		return { tone: "speaking", control: "stop", disabled: false, error: false };
	if (facts.outcome === "error")
		return {
			tone: "error",
			control: "retry",
			disabled: facts.gateBlocked,
			error: true,
		};
	if (facts.outcome === "stopped")
		return {
			tone: "stopped",
			control: "replay",
			disabled: facts.gateBlocked,
			error: false,
		};
	if (facts.outcome === "finished")
		return {
			tone: "spoken",
			control: "replay",
			disabled: facts.gateBlocked,
			error: false,
		};
	return {
		tone: "static",
		control: "play",
		disabled: facts.gateBlocked,
		error: false,
	};
}
