/**
 * Phase-stable left-to-right text shimmer for the unified condensed tool-group bar.
 *
 * Architecture:
 * - One persistent outer `<span>` (`lo-intent-shimmer`) containing two
 *   `grid-area: 1 / 1` stacked layers:
 *   1. `.lo-intent-shimmer-base` — accessible real text node (`text-ink` while
 *      active as the reduced-motion / forced-colors fallback;
 *      `text-[var(--lo-activity-ink)]` with hover/focus step to `text-ink-muted`
 *      once settled).
 *   2. `.lo-intent-shimmer-wave` — one full-width sweep clipped to the text
 *      and trailing mark. The generated glyphs are aria-hidden and don't
 *      duplicate the DOM text, selection, or Find-in-page matches.
 * - Global monotonic phase anchor (`--lo-shimmer-phase` initialized once from
 *   `performance.now() % 1500` on mount) keeps animation phase continuous across
 *   tool updates and even virtual remounts.
 * - 150ms minimum dwell (`PROCESS_TITLE_MINIMUM_MS`) prevents sub-150ms tool
 *   bursts from strobing, bypassed immediately when settling (`active: true -> false`).
 * - 400ms thinking-gap grace (`THINKING_GAP_GRACE_MS`) holds the previous tool
 *   intent across brief pauses between consecutive tool calls before updating
 *   in-place to `"Thinking"`.
 * - 200ms exit cross-fade (`EXIT_FADE_MS`) keeps `data-run="true"` alive while
 *   the wave fades out (`opacity: 1 -> 0`) and base ink fades in, then stops
 *   the animation completely so settled bars carry zero active animations or
 *   timers.
 */

import { cn } from "@shared/lib/utils";
import {
	type CSSProperties,
	type FC,
	type ReactNode,
	useEffect,
	useRef,
	useState,
} from "react";

/** Full sweep period matching `.lo-intent-shimmer-wave` in `styles/index.css`. */
export const SHIMMER_PERIOD_MS = 1500;

/** Minimum dwell between rapid active intent swaps so fast bursts never strobe. */
export const PROCESS_TITLE_MINIMUM_MS = 150;

/** Grace window holding the last tool intent across brief inter-tool thinking gaps. */
export const THINKING_GAP_GRACE_MS = 400;

/** Cross-fade duration when settling (`active: true -> false`) before stopping CSS sweep. */
export const EXIT_FADE_MS = 200;

export type IntentShimmerProps = {
	text: string;
	active: boolean;
	/**
	 * True when `text` is the inter-tool `"Thinking"` fallback after tools finish
	 * inside an open live segment; applies `THINKING_GAP_GRACE_MS` before swapping.
	 */
	thinkingGap?: boolean;
	/** A bare phase change is current state, not a rapid replacement tool title. */
	immediate?: boolean;
	elapsed?: string;
	/** The footer has a live region; its clock must not announce on every tick. */
	inLiveRegion?: boolean;
	chevron?: ReactNode;
	expanded?: boolean;
	suffix?: ReactNode;
	className?: string;
};

function computePhaseDelay(): string {
	const now = typeof performance !== "undefined" ? performance.now() : 0;
	const offset = Math.round(now % SHIMMER_PERIOD_MS);
	return offset === 0 ? "0ms" : `-${offset}ms`;
}

// Both presentations align their ink to the transcript measure, with the
// same 8px gutter and 6px block padding. Only the disclosure is interactive.
export const ACTIVITY_ROW_MIN_HEIGHT = "min-h-8";
export const ACTIVITY_ROW_HEIGHT = cn(ACTIVITY_ROW_MIN_HEIGHT, "py-1.5");
export const ACTIVITY_ROW_MEASURE = "-mx-2 w-[calc(100%+1rem)] px-2";

export const IntentShimmer: FC<IntentShimmerProps> = ({
	text,
	active,
	thinkingGap = false,
	immediate = false,
	elapsed,
	inLiveRegion,
	chevron,
	expanded,
	suffix,
	className,
}) => {
	// Anchored once on mount to the monotonic clock so virtual remounts join the
	// same sweep phase and in-place updates never restart the keyframe.
	const [phaseDelay] = useState<string>(computePhaseDelay);
	const [displayedText, setDisplayedText] = useState<string>(text);
	const [running, setRunning] = useState<boolean>(active);
	const [prevActive, setPrevActive] = useState<boolean>(active);
	const prevActiveRef = useRef<boolean>(active);
	const displayedAtRef = useRef<number>(
		typeof performance !== "undefined" ? performance.now() : 0,
	);

	// Synchronize immediate render-time transitions without a 1-frame stale paint:
	// - Entering active (`false -> true`) starts the sweep and swaps immediately
	//   to the active phrase (bypassing the 150ms inter-tool dwell so stale
	//   settled text never shimmers on re-entry).
	// - Settling (`!active`) bypasses dwell/grace immediately so settled text and
	//   locale switches never flash a stale phrase.
	const enteredActive = active && !prevActive;
	if (prevActive !== active) {
		setPrevActive(active);
	}
	if (active && !running) {
		setRunning(true);
	}
	if ((!active || enteredActive || immediate) && displayedText !== text) {
		setDisplayedText(text);
	}

	// Keep `data-run="true"` alive for 200ms after `active: true -> false` so the
	// wave smoothly cross-fades out instead of snapping mid-sweep, then unmount
	// the CSS animation completely for zero settled compositor cost.
	useEffect(() => {
		if (active || !running) return;
		const timer = setTimeout(() => {
			setRunning(false);
		}, EXIT_FADE_MS);
		return () => clearTimeout(timer);
	}, [active, running]);

	// Dwell rapid active tool-to-tool intent swaps (150ms) and hold across brief
	// inter-tool thinking gaps (400ms) so consecutive tool calls feel calm.
	useEffect(() => {
		const now = typeof performance !== "undefined" ? performance.now() : 0;
		const wasActive = prevActiveRef.current;
		prevActiveRef.current = active;
		if (!active) {
			displayedAtRef.current = now;
			return;
		}
		if (!wasActive) {
			displayedAtRef.current = now;
			if (text !== displayedText) {
				setDisplayedText(text);
			}
			return;
		}
		if (text === displayedText) return;
		const delay =
			thinkingGap && displayedText.length > 0
				? THINKING_GAP_GRACE_MS
				: Math.max(
						0,
						PROCESS_TITLE_MINIMUM_MS - (now - displayedAtRef.current),
					);
		if (delay === 0) {
			setDisplayedText(text);
			displayedAtRef.current = now;
			return;
		}
		const timer = setTimeout(() => {
			setDisplayedText(text);
			displayedAtRef.current =
				typeof performance !== "undefined" ? performance.now() : 0;
		}, delay);
		return () => clearTimeout(timer);
	}, [text, active, thinkingGap, displayedText]);

	const style = {
		"--lo-shimmer-phase": phaseDelay,
	} as CSSProperties;

	return (
		<span
			className={cn(
				"lo-intent-shimmer font-sans font-normal text-body-sm",
				className,
			)}
			data-active={active ? "true" : undefined}
			data-clock={elapsed ? "true" : undefined}
			style={style}
		>
			<span className="lo-intent-shimmer-layout">
				<span className="lo-intent-shimmer-labels">
					<span
						className={cn(
							"lo-intent-shimmer-base min-w-0 truncate",
							active
								? "text-ink"
								: "text-[var(--lo-activity-ink)] group-hover/toolgroup:text-ink-muted group-focus-visible/toolgroup:text-ink-muted",
						)}
					>
						{displayedText}
					</span>
					{elapsed && (
						<>
							{" "}
							<span
								className="lo-intent-shimmer-base shrink-0 text-[var(--lo-activity-ink)] tabular-nums transition-colors duration-fast group-hover/toolgroup:text-ink-muted group-focus-visible/toolgroup:text-ink-muted"
								aria-hidden={inLiveRegion || undefined}
								data-working-elapsed={inLiveRegion ? "" : undefined}
								data-segment-elapsed={inLiveRegion ? undefined : ""}
							>
								{elapsed}
							</span>
						</>
					)}
					{suffix}
				</span>
				{chevron && (
					<span className="lo-intent-shimmer-base shrink-0">{chevron}</span>
				)}
			</span>
			<span
				aria-hidden={true}
				className="lo-intent-shimmer-wave lo-intent-shimmer-layout"
				data-run={running ? "true" : undefined}
				data-shimmer-text={running ? displayedText : undefined}
				data-chevron={chevron ? (expanded ? "down" : "forward") : undefined}
			>
				{running && (
					<>
						<span className="lo-intent-shimmer-labels">
							<span
								className="lo-intent-shimmer-text min-w-0 truncate"
								data-text={displayedText}
							/>
							{elapsed && (
								<span
									className="lo-intent-shimmer-text shrink-0 tabular-nums"
									data-text={elapsed}
								/>
							)}
						</span>
						{chevron && <span className="size-3.5 shrink-0" />}
					</>
				)}
			</span>
		</span>
	);
};
