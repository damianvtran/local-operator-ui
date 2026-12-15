import {
	MIN_DICTATION_CLIP_MS,
	useDraftDictation,
} from "@shared/hooks/use-draft-dictation";
import {
	SpeechToTextPriority,
	useSpeechToTextManager,
} from "@shared/hooks/use-speech-to-text-manager";
import { useEffect, useState } from "react";

export { MIN_DICTATION_CLIP_MS };

/** The elapsed reading's cadence: a tenth of a second is finer than the eye. */
const ELAPSED_TICK_MS = 200;

export function useTeamBridgeDictation(
	args: Parameters<typeof useDraftDictation>[0],
) {
	const { id, canRecord } = args;
	const dictation = useDraftDictation(args);
	const {
		start,
		stop,
		isPreparing,
		isRecording,
		isTranscribing,
		confirm,
		cancel,
	} = dictation;
	const [elapsedMs, setElapsedMs] = useState(0);
	/*
	 * THE MANAGER'S REGISTRATION, so the push-to-talk chord resolved from the
	 * keymap registry reaches this box. The gate is the box being writable -
	 * not a turn being idle: a mid-turn message rides the steer path, and
	 * dictation is a state OF the box.
	 */
	useSpeechToTextManager(
		id,
		SpeechToTextPriority.MESSAGE_INPUT,
		{ start, stop },
		() => Boolean(canRecord && !isRecording && !isTranscribing),
	);

	/*
	 * THE ELAPSED READING, only while a take is live: a timer that kept ticking
	 * at rest would re-render the bar forever for a number nobody is showing.
	 */
	useEffect(() => {
		if (!isRecording) {
			setElapsedMs(0);
			return undefined;
		}
		const started = performance.now();
		const tick = window.setInterval(
			() => setElapsedMs(performance.now() - started),
			ELAPSED_TICK_MS,
		);
		return () => window.clearInterval(tick);
	}, [isRecording]);

	/*
	 * ESCAPE AND ENTER DURING A TAKE. Escape cancels, Enter confirms - the two
	 * doors the strip's controls already are, reachable from the keys a person's
	 * hands are already on. Claimed only while a take exists, so neither key is
	 * taken from the field in any other state.
	 */
	useEffect(() => {
		if (!isRecording && !isPreparing) return undefined;
		const onKeyDown = (event: KeyboardEvent) => {
			// An IME owns its confirmation key, even while the microphone is live.
			if (event.defaultPrevented || event.isComposing || event.keyCode === 229)
				return;
			if (isRecording && event.key === "Enter") {
				event.preventDefault();
				confirm();
				return;
			}
			if (event.key !== "Escape") return;
			event.preventDefault();
			// Preparing has no recorder to settle, so the cancel is the stop
			// contract's abandon - the same arm a push-to-talk release takes.
			if (isRecording) cancel();
			else stop("abort");
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [isRecording, isPreparing, confirm, cancel, stop]);

	return { ...dictation, elapsedMs };
}
