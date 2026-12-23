/**
 * How long after a completion or status edge the list is re-read.
 *
 * The edge itself already painted its row from the feed frame; the re-read only
 * brings what the frame does not carry (order, preview, times). So a single edge
 * settles for `ACTIVITY_REFRESH_SETTLE_MS`, and a machine with many busy sessions,
 * where edges never stop, re-reads at a bounded rate instead of once per edge.
 * With nobody at the window the rate drops further; coming back runs whatever is
 * pending at once.
 */
const ACTIVITY_REFRESH_SETTLE_MS = 400;
const ACTIVITY_REFRESH_MIN_MS = 2_000;
const ACTIVITY_REFRESH_UNATTENDED_MS = 10_000;

export function activityRefreshDelay(
	sinceLastMs: number,
	attended: boolean,
): number {
	const interval = attended
		? ACTIVITY_REFRESH_MIN_MS
		: ACTIVITY_REFRESH_UNATTENDED_MS;
	return Math.max(ACTIVITY_REFRESH_SETTLE_MS, interval - sinceLastMs);
}
