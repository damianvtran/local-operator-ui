/**
 * Duration-based hold and cooldown state machine for `web_search` / `web_fetch`
 * favicons in the active tool-group header. Pure and clock-injected (zero React
 * imports) so every timing rule is unit-testable in plain Node with a fake clock.
 *
 * WHY DURATION, NOT TOOL COUNT: a `web_fetch` can run 35s and interleave with
 * `read` (`spill://...`), `bash`, and thinking gaps. Row-count windows flip the
 * icon on rapid batches yet keep it pinned forever during one long `bash`.
 * Instead: `webActive` (a live web call) holds the icon open indefinitely, and
 * once web activity stops a 12s cooldown holds the last site across short
 * interleaved steps before smoothly fading it away.
 */

import { originOfHttpUrl } from "../../../../../../shared/site-favicon";

/** Hold last site icon this long after the last web activity, then fade out. */
export const SITE_ICON_COOLDOWN_MS = 12_000;
/** Minimum time a chosen origin stays before switching to a DIFFERENT origin. */
export const SITE_ICON_MIN_DWELL_MS = 4_000;
/** Time a new challenger origin must lead continuously before switching. */
export const SITE_ICON_SWITCH_SETTLE_MS = 600;

export interface SiteIconHoldState {
	/** Currently chosen canonical origin, or null when nothing is held. */
	origin: string | null;
	/** When the current `origin` started showing (ms epoch). */
	shownAtMs: number;
	/** Latest web activity timestamp observed (ms epoch, monotonic per state). */
	lastActivityMs: number;
	/** Candidate challenger origin awaiting settle window, if any. */
	challenger: string | null;
	/** When `challenger` first became leading candidate (ms epoch). */
	challengerSinceMs: number;
}

export interface SiteIconHoldInput {
	nowMs: number;
	/** Whether the enclosing tool group is active (`active` prop). */
	active: boolean;
	/** Candidate target URLs in priority order. */
	targetUrls: readonly string[];
	/** Model-reported last web activity timestamp (ms epoch). */
	activityAtMs: number | null;
	/** True while a web query/fetch tool is in flight (`webActive`). */
	webActive: boolean;
}

export interface SiteIconHoldResult {
	state: SiteIconHoldState;
	visibleOrigin: string | null;
	nextTimerAtMs: number | null;
}

export const INITIAL_SITE_ICON_HOLD_STATE: SiteIconHoldState = {
	origin: null,
	shownAtMs: 0,
	lastActivityMs: 0,
	challenger: null,
	challengerSinceMs: 0,
};

export function siteIconHoldStateEqual(
	a: SiteIconHoldState,
	b: SiteIconHoldState,
): boolean {
	return (
		a.origin === b.origin &&
		a.shownAtMs === b.shownAtMs &&
		a.lastActivityMs === b.lastActivityMs &&
		a.challenger === b.challenger &&
		a.challengerSinceMs === b.challengerSinceMs
	);
}

/** Ordered unique canonical http(s) origins (drops `spill:`, `file:`, etc.). */
export function canonicalTargetOrigins(
	targetUrls: readonly string[],
): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of targetUrls) {
		const origin = originOfHttpUrl(raw);
		if (origin === null || seen.has(origin)) continue;
		seen.add(origin);
		out.push(origin);
	}
	return out;
}

export function stepSiteIconHold(
	prev: SiteIconHoldState,
	input: SiteIconHoldInput,
): SiteIconHoldResult {
	if (!input.active) {
		return {
			state: INITIAL_SITE_ICON_HOLD_STATE,
			visibleOrigin: null,
			nextTimerAtMs: null,
		};
	}

	const { nowMs } = input;
	const targetOrigins = canonicalTargetOrigins(input.targetUrls);
	const leadingOrigin = targetOrigins[0] ?? null;
	const lastActivityMs = Math.max(
		prev.lastActivityMs,
		input.activityAtMs ?? 0,
		input.webActive ? nowMs : 0,
	);
	// A live web call refreshes activity every step so a 35s `web_fetch` or a
	// 60s `web_search` holds its icon for its entire duration. Once no web call
	// is live, `nowMs - lastActivityMs` is honest wall time since last activity.
	const cooldownExpired =
		!input.webActive &&
		(lastActivityMs <= 0 || nowMs - lastActivityMs >= SITE_ICON_COOLDOWN_MS);
	const cooldownAtMs = lastActivityMs + SITE_ICON_COOLDOWN_MS;
	const cooldownTimer = input.webActive ? null : cooldownAtMs;

	if (cooldownExpired) {
		// Clear `origin` so a later new target enters fresh; the component keeps
		// the outgoing <img> mounted for EXIT_FADE_MS for its exit crossfade.
		return {
			state: {
				origin: null,
				shownAtMs: 0,
				lastActivityMs,
				challenger: null,
				challengerSinceMs: 0,
			},
			visibleOrigin: null,
			nextTimerAtMs: null,
		};
	}

	if (prev.origin === null) {
		if (leadingOrigin === null) {
			return {
				state: { ...prev, lastActivityMs },
				visibleOrigin: null,
				nextTimerAtMs: null,
			};
		}
		return {
			state: {
				origin: leadingOrigin,
				shownAtMs: nowMs,
				lastActivityMs,
				challenger: null,
				challengerSinceMs: 0,
			},
			visibleOrigin: leadingOrigin,
			nextTimerAtMs: cooldownTimer,
		};
	}

	// Anti-flap: keep the current origin whenever it is still among candidate
	// origins (e.g. parallel web_fetch calls finishing out of order).
	if (
		leadingOrigin === null ||
		leadingOrigin === prev.origin ||
		targetOrigins.includes(prev.origin)
	) {
		return {
			state: {
				...prev,
				lastActivityMs,
				challenger: null,
				challengerSinceMs: 0,
			},
			visibleOrigin: prev.origin,
			nextTimerAtMs: cooldownTimer,
		};
	}

	// A different origin leads now: enforce minimum dwell before even starting
	// the challenger settle clock, so rapid parallel fetches don't thrash.
	if (nowMs - prev.shownAtMs < SITE_ICON_MIN_DWELL_MS) {
		return {
			state: {
				...prev,
				lastActivityMs,
				challenger: null,
				challengerSinceMs: 0,
			},
			visibleOrigin: prev.origin,
			nextTimerAtMs: Math.min(
				prev.shownAtMs + SITE_ICON_MIN_DWELL_MS,
				cooldownAtMs,
			),
		};
	}

	if (prev.challenger !== leadingOrigin) {
		return {
			state: {
				...prev,
				lastActivityMs,
				challenger: leadingOrigin,
				challengerSinceMs: nowMs,
			},
			visibleOrigin: prev.origin,
			nextTimerAtMs: Math.min(nowMs + SITE_ICON_SWITCH_SETTLE_MS, cooldownAtMs),
		};
	}

	if (nowMs - prev.challengerSinceMs < SITE_ICON_SWITCH_SETTLE_MS) {
		return {
			state: { ...prev, lastActivityMs },
			visibleOrigin: prev.origin,
			nextTimerAtMs: Math.min(
				prev.challengerSinceMs + SITE_ICON_SWITCH_SETTLE_MS,
				cooldownAtMs,
			),
		};
	}

	return {
		state: {
			origin: leadingOrigin,
			shownAtMs: nowMs,
			lastActivityMs,
			challenger: null,
			challengerSinceMs: 0,
		},
		visibleOrigin: leadingOrigin,
		nextTimerAtMs: cooldownTimer,
	};
}
