import {
	MIN_DICTATION_CLIP_MS,
	useDraftDictation,
} from "@shared/hooks/use-draft-dictation";
import {
	SpeechToTextPriority,
	useSpeechToTextManager,
} from "@shared/hooks/use-speech-to-text-manager";
import {
	type FocusEvent,
	type PointerEvent as ReactPointerEvent,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { create } from "zustand";

export { MIN_DICTATION_CLIP_MS };

/** The elapsed reading's cadence: a tenth of a second is finer than the eye. */
const ELAPSED_TICK_MS = 200;

// The channel and its thread can both be mounted. Reserve only capture, not
// the draft or the subsequent transcription. The synchronous claim closes the
// gap before React can disable the other button (as on the ask surfaces).
const useBridgeMicBusy = create<boolean>(() => false);
function claimBridgeMicrophone() {
	if (useBridgeMicBusy.getState()) return null;
	useBridgeMicBusy.setState(true);
	return () => useBridgeMicBusy.setState(false);
}

export function useTeamBridgeDictation(
	args: Parameters<typeof useDraftDictation>[0] & {
		fieldRef: RefObject<HTMLTextAreaElement | null>;
		thread?: boolean;
	},
) {
	const { id, canRecord, fieldRef, thread } = args;
	const micBusy = useBridgeMicBusy();
	const dictation = useDraftDictation({
		...args,
		claimMicrophone: claimBridgeMicrophone,
	});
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
	const busy = isPreparing || isRecording || isTranscribing;
	const isFocused = () =>
		Boolean(
			fieldRef.current
				?.closest("[data-bridge-composer]")
				?.contains(document.activeElement),
		);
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
		() => {
			if (!canRecord || busy || micBusy) return false;
			// The narrow thread dock hides (but doesn't unmount) the channel.
			const field = fieldRef.current;
			if (!field || window.getComputedStyle(field).visibility === "hidden")
				return false;
			// Never fall through to the other draft if this field is blocked, or
			// steal a shortcut from a scheduling dialog. With neither field focused,
			// preserve the channel's existing window-level shortcut.
			const active = document.activeElement;
			if (active?.closest('[role="dialog"]')) return false;
			return thread || active?.closest("[data-bridge-composer]")
				? isFocused()
				: true;
		},
		isFocused,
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

	// A focused mic, strip action or Retry can disappear at the next commit.
	// Only repair focus lost with that control, never a deliberate handoff
	// while permission or transcription was pending.
	const focusedAction = useRef<HTMLButtonElement | null>(null);
	const onActionFocus = (event: FocusEvent<HTMLButtonElement>) => {
		focusedAction.current = event.currentTarget;
	};
	useLayoutEffect(() => {
		const button = focusedAction.current;
		if (!button) return;
		if (!button.isConnected && document.activeElement === document.body)
			fieldRef.current?.focus({ preventScroll: true });
		if (document.activeElement !== button) focusedAction.current = null;
	});

	// The mic button is replaced by the strip on press. Its pointerup would
	// be lost on unmount; the window and this hook outlive both controls.
	const press = useRef<{ id: number; at: number } | null>(null);
	const onMicPress = (event: ReactPointerEvent<HTMLButtonElement>) => {
		if (event.button !== 0 || micBusy || !canRecord) return;
		// A press can retire the button before the browser even focuses it.
		event.preventDefault();
		fieldRef.current?.focus({ preventScroll: true });
		press.current = { id: event.pointerId, at: performance.now() };
		void start();
	};
	useEffect(() => {
		if (!isRecording && !isPreparing) {
			press.current = null;
			return;
		}
		const release = (event: PointerEvent) => {
			const held = press.current;
			if (!held || event.pointerId !== held.id) return;
			press.current = null;
			if (event.type === "pointercancel") stop("abort");
			else if (performance.now() - held.at >= MIN_DICTATION_CLIP_MS)
				stop("release");
		};
		window.addEventListener("pointerup", release, true);
		window.addEventListener("pointercancel", release, true);
		return () => {
			window.removeEventListener("pointerup", release, true);
			window.removeEventListener("pointercancel", release, true);
		};
	}, [isRecording, isPreparing, stop]);

	/*
	 * ESCAPE AND ENTER DURING A TAKE. Escape cancels, Enter confirms - the two
	 * doors the strip's controls already are, reachable from the keys a person's
	 * hands are already on. One physical press belongs to the take through
	 * keyup: a short clip or fast transcript can finish before auto-repeat.
	 */
	const claimed = useRef(new Set<string>());
	useEffect(() => {
		const onKeyUp = (event: KeyboardEvent) => {
			claimed.current.delete(event.key);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			// An IME owns its confirmation key, even while the microphone is live.
			if (event.isComposing || event.keyCode === 229) return;
			if (event.key !== "Enter" && event.key !== "Escape") return;
			if (event.repeat && claimed.current.has(event.key)) {
				event.preventDefault();
				event.stopPropagation();
				return;
			}
			// Also recover a release outside the window on the next fresh press.
			if (!event.repeat) claimed.current.delete(event.key);
			if (!busy) return;
			// The hold manager cancels on Escape ahead of this listener. It
			// already consumed the first keydown, not the rest of the press.
			if (event.defaultPrevented) {
				if (event.key === "Escape" && (isRecording || isPreparing))
					claimed.current.add(event.key);
				return;
			}
			const target = event.target;
			// A tap removes the focused mic (focus can land on body). Do not
			// consume a sibling editor's keys or override a focused Cancel button.
			if (target instanceof Element && target !== document.body) {
				if (
					!fieldRef.current?.closest("[data-bridge-composer]")?.contains(target)
				)
					return;
				if (event.key === "Enter" && target.closest("button")) {
					claimed.current.add(event.key);
					return;
				}
			} else if (isTranscribing && useBridgeMicBusy.getState()) {
				// An untargeted key belongs to the live recorder, regardless of
				// which composer's listener was registered first.
				return;
			}
			claimed.current.add(event.key);
			event.preventDefault();
			event.stopPropagation();
			if (event.repeat || isTranscribing) return;
			if (event.key === "Enter") {
				if (isRecording) confirm();
				return;
			}
			// Preparing has no recorder to settle, so the cancel is the stop
			// contract's abandon - the same arm a push-to-talk release takes.
			if (isRecording) cancel();
			else stop("abort");
		};
		// Capture before the thread reader's native Escape-to-close listener.
		window.addEventListener("keydown", onKeyDown, true);
		window.addEventListener("keyup", onKeyUp, true);
		return () => {
			window.removeEventListener("keydown", onKeyDown, true);
			window.removeEventListener("keyup", onKeyUp, true);
		};
	}, [
		busy,
		isPreparing,
		isRecording,
		isTranscribing,
		fieldRef,
		confirm,
		cancel,
		stop,
	]);

	return { ...dictation, elapsedMs, busy, micBusy, onMicPress, onActionFocus };
}
