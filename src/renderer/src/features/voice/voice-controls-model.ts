/**
 * THE VOICE CONTROLS' PURE RULES: which speeds the strip offers, how a saved
 * pace reads, and what level the slider may hold. Nothing here touches the
 * store, the bridge or the daemon, so the rules are tested without a window.
 *
 * SPEED IS THE DAEMON'S `speech.voice.pace`, not a second setting. The strip
 * writes the same key Settings > Speech > Pace does (range 0.5 to 2.0, 1.0 is
 * normal), so a change made here is the saved default everywhere and the two
 * surfaces cannot disagree. It is applied by the server per request, which is
 * why a change is heard from the next sentence rather than mid-word.
 *
 * VOLUME IS THIS APP'S, not the daemon's: a whole percent applied to the
 * hidden voice page's gain, kept on this computer (`voice-output-store.ts`).
 */

/** The speeds the strip offers, in order. All lie inside the setting's 0.5 to 2.0. */
export const VOICE_PACES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;

/** The setting's own key; the one write funnel is `settings.edit`. */
export const PACE_SETTING_KEY = "speech.voice.pace";
/** The speech provider key, read to say when a provider narrows the range. */
export const PROVIDER_SETTING_KEY = "speech.provider";

/** Normal speed, the setting's default. */
export const DEFAULT_PACE = 1;
/** Full volume, the level voice had before this control existed. */
export const DEFAULT_VOLUME = 100;
/** One arrow press on the slider, and one PageUp / PageDown. */
export const VOLUME_STEP = 5;
export const VOLUME_PAGE_STEP = 10;

/**
 * ElevenLabs narrows what the setting can do: the daemon clamps pace to 0.7 to
 * 1.2 for it (`tts/adapters.py`). Every other provider takes the full range.
 */
export const ELEVENLABS_PACE_RANGE = { min: 0.7, max: 1.2 } as const;

/** The pace a registry row holds, or null when it is absent or not a number. */
export function paceOf(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Whether `pace` is one of the offered speeds (a value set elsewhere may not be). */
export function isOfferedPace(pace: number | null): pace is number {
	return pace !== null && VOICE_PACES.some((p) => Math.abs(p - pace) < 1e-9);
}

/** The range a provider narrows pace to, or null for the full range. */
export function paceRangeFor(
	provider: unknown,
): { min: number; max: number } | null {
	return provider === "elevenlabs" ? ELEVENLABS_PACE_RANGE : null;
}

/** A whole percent from 0 to 100; anything that is not a number reads as full. */
export function clampVolume(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value))
		return DEFAULT_VOLUME;
	return Math.min(100, Math.max(0, Math.round(value)));
}
