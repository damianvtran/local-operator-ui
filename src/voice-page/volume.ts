/**
 * The voice page's output level: a whole percent from 0 to 100 on the wire, a
 * gain from 0 to 1 on the page. Pure, so the clamp is tested without a window.
 * A value that is not a finite number reads as full volume, the level voice had
 * before the control existed: a bad message must never silence the voice.
 */
export function volumeLevel(percent: unknown): number {
	if (typeof percent !== "number" || !Number.isFinite(percent)) return 1;
	return Math.min(100, Math.max(0, Math.round(percent))) / 100;
}
