/**
 * THE PERSON'S VOICE VOLUME, kept on this computer.
 *
 * A whole percent (default 100, the level voice had before there was a control)
 * in the renderer's `localStorage`, the same home as the app's other per-machine
 * preferences. It is NOT a daemon setting: it is how loud this app's hidden
 * voice page plays, so it follows the computer and not the account. The
 * controller pushes it to main (`voice.qwen.volume`) on mount and on every
 * change, and main hands it to the page's gain node, so the strip, Settings and
 * the sound always agree.
 *
 * KEEP READING WHILE I TALK (default off) lives here too, for the same reason:
 * whether the person's own speech may cut a reply is how this computer's voice
 * page behaves, and it follows the computer, not the account. Off is today's
 * barge-in. On, speaking or typing in the voice-holding conversation does not
 * stop the playing reply or drop the waiting read-aloud queue.
 *
 * Speed is not here. It is the daemon's `speech.voice.pace`.
 */

import { create } from "zustand";
import { persist } from "zustand/middleware";
import { DEFAULT_VOLUME, clampVolume } from "./voice-controls-model";

type VoiceOutputState = {
	/** Whole percent, 0 to 100. */
	volume: number;
	setVolume: (percent: number) => void;
	resetVolume: () => void;
	/** Hear the reply and talk at the same time (default off). */
	keepReading: boolean;
	setKeepReading: (on: boolean) => void;
};

export const useVoiceOutputStore = create<VoiceOutputState>()(
	persist(
		(set) => ({
			volume: DEFAULT_VOLUME,
			setVolume: (percent) => set({ volume: clampVolume(percent) }),
			resetVolume: () => set({ volume: DEFAULT_VOLUME }),
			keepReading: false,
			setKeepReading: (on) => set({ keepReading: on === true }),
		}),
		{
			name: "voice-output",
			version: 1,
			// A stored value from anywhere (an older build, a hand edit) is clamped on
			// the way in: a bad one must never hold the voice silent.
			merge: (persisted, current) => ({
				...current,
				volume: clampVolume((persisted as { volume?: unknown } | null)?.volume),
				// Only a real `true` switches it on; anything else keeps today's barge-in.
				keepReading:
					(persisted as { keepReading?: unknown } | null)?.keepReading === true,
			}),
		},
	),
);
