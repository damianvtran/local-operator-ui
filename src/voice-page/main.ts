import type { VoicePageBridge } from "./bridge";
import { ReplyInbox, reportPlaybackFailure } from "./reply-inbox";
import { SegmentScheduler } from "./scheduler";
import { VadController } from "./vad";
import { createVad } from "./vad-factory";
import { volumeLevel } from "./volume";

/**
 * The voice page's entry (plan D2): listening and playback, in a hidden
 * app-owned document. Pure rules live in the sibling modules; this file only
 * wires them to Web Audio and the preload's bridge.
 */
const bridge = (window as unknown as { voicePage: VoicePageBridge }).voicePage;
const context = new AudioContext();
const gain = context.createGain();
gain.connect(context.destination);

const inbox = new ReplyInbox();

const scheduler = new SegmentScheduler({
	audio: {
		get currentTime() {
			return context.currentTime;
		},
		async decode(bytes) {
			// decodeAudioData detaches its input, so give it a copy.
			const buffer = await context.decodeAudioData(bytes.slice().buffer);
			return { duration: buffer.duration, buffer };
		},
		start(buffer, when) {
			const source = context.createBufferSource();
			source.buffer = buffer as AudioBuffer;
			source.connect(gain);
			source.start(when);
			return { stop: () => source.stop() };
		},
		waitUntil(time, signal) {
			return new Promise((resolve, reject) => {
				const ms = Math.max(0, (time - context.currentTime) * 1000);
				const timer = setTimeout(resolve, ms);
				signal.addEventListener("abort", () => {
					clearTimeout(timer);
					reject(new Error("stopped"));
				});
			});
		},
	},
	// Main pushes segments as it fetches them (one ahead); the scheduler pulls.
	// Both signals name the reply, so a late one from a retired reply is main's to
	// ignore; the id is read BEFORE `drained()` retires it.
	onSegmentStart: (index) => {
		const replyId = inbox.current;
		if (replyId) bridge.sendProgress({ kind: "segment_start", replyId, index });
	},
	onDrained: () => {
		const replyId = inbox.current;
		inbox.drained();
		if (replyId) bridge.sendProgress({ kind: "drained", replyId });
	},
	fetchSegment: (index, signal) => inbox.pull(index, signal),
	// The scheduler has already stopped itself; without this main would wait for
	// a segment_start that never comes and the person would hear nothing, told nothing.
	onError: (error) => {
		console.error("voice page: playback failed", error);
		reportPlaybackFailure(inbox, (message) => bridge.sendProgress(message));
	},
});

bridge.onPlay((message) => {
	const { accepted, fresh } = inbox.push(message);
	if (!accepted) return;
	// A new reply restarts the scheduler (play() stops the old one first).
	if (fresh || !scheduler.playing) void scheduler.play();
});
bridge.onStop(() => {
	inbox.stop();
	scheduler.stop();
});
/*
 * ONE GAIN, TWO INPUTS: the person's mute and their level. Muting keeps the
 * level, so un-muting returns to where it was rather than to full.
 */
let muted = false;
let level = 1;
const applyGain = () => {
	gain.gain.value = muted ? 0 : level;
};
bridge.onMute((value) => {
	muted = value;
	applyGain();
});
bridge.onVolume((percent) => {
	level = volumeLevel(percent);
	applyGain();
});

/*
 * KEEP READING WHILE I TALK: main pushes the person's switch; the detector reads
 * it at each speech start. Off by default, and a recreated page is re-told by main.
 */
let keepReading = false;
bridge.onKeepReading((on) => {
	keepReading = on;
});

const vad = new VadController({
	createVad,
	sendTake: (wav) => bridge.sendTake(wav),
	sendVad: (kind) => bridge.sendVad(kind),
	isPlaying: () => scheduler.playing,
	keepReading: () => keepReading,
	stopPlayback: () => {
		inbox.stop();
		scheduler.stop();
	},
});
// A failed start (no model, or the microphone refused) is already reported to
// main by the controller (`failed`); this only keeps it from being an unhandled
// rejection and logs for the app's console capture.
vad.start().catch((error: unknown) => {
	console.error("voice page: listening did not start", error);
});
window.addEventListener("pagehide", () => void vad.close());
