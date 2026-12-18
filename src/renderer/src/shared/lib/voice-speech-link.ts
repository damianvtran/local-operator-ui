/**
 * THE SEAM BETWEEN THE TWO AUDIO ENGINES: voice (qwen-voice-controller and
 * voice-store) and the shared speech player (speech-store).
 *
 * They are separate stores on purpose - one is the hands-free voice slot with
 * its own server-side queue, the other is a local press-to-read synthesis
 * player - so neither imports the other. The couplings design D6 asks for
 * cross this module instead:
 *
 *   - voice starting to speak (auto-read, queue, Replay) silences whatever the
 *     speech player has loading or playing and marks its card "stopped early";
 *   - a speech-surface press (card Play, the action-row speaker icon, a
 *     selection Speak) in the conversation whose voice is speaking is a
 *     barge-in: voice playback stops and its queue clears;
 *   - the voice queue's dedupe skips a message the speech player already read.
 *
 * The speech store registers the speech-side handlers when it loads; the voice
 * controller registers the voice-side handler when it loads. A test bundle that
 * includes only one side sees a no-op for the other's half, never a missing
 * export, which is why this file imports neither store.
 */

export type VoiceSpeechLink = {
	/** Speech side: silence the player and mark its card "stopped early". */
	silenceForVoice?: () => void;
	/** Speech side: whether the player read (or is reading) this message's summary. */
	summaryPlayed?: (messageId: string) => boolean;
	/** Voice side: the person pressed a speech control in this conversation. */
	bargeInVoice?: (sessionId: string | undefined) => void;
};

let link: VoiceSpeechLink = {};

/** Register one side's handlers; a later call replaces only what it names. */
export function registerVoiceSpeechLink(patch: VoiceSpeechLink): void {
	link = { ...link, ...patch };
}

/** Voice audio is starting: stop the speech player. */
export function silenceSpeechForVoice(): void {
	link.silenceForVoice?.();
}

/** Whether the speech player already read this message's summary. */
export function speechSummaryPlayed(messageId: string): boolean {
	return link.summaryPlayed?.(messageId) === true;
}

/** A speech press in this conversation: voice yields (barge-in). */
export function bargeInVoiceFor(sessionId: string | undefined): void {
	link.bargeInVoice?.(sessionId);
}

/*
 * WHICH SPEECH-STORE KEY A MESSAGE'S SUMMARY PLAYS UNDER. The speech store keys
 * every utterance by scope + text (`selectionSpeechKey(scope, text)`), which
 * names no message id, so the card publishes this mapping as it draws and the
 * voice queue's dedupe answers "has the speech player already read m1?" by the
 * same key the store records outcomes for. Bounded; the card refreshes its
 * entry on every draw.
 */
const summaryKeyByMessage = new Map<string, string>();

export function noteSummarySpeechKey(messageId: string, key: string): void {
	summaryKeyByMessage.set(messageId, key);
	if (summaryKeyByMessage.size > 128) {
		const oldest = summaryKeyByMessage.keys().next().value;
		if (oldest !== undefined) summaryKeyByMessage.delete(oldest);
	}
}

export function summarySpeechKeyOf(messageId: string): string | undefined {
	return summaryKeyByMessage.get(messageId);
}
