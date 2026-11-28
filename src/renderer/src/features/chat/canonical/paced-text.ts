import { useEffect, useState } from "react";

/**
 * PACED REVEAL OF STREAMED TEXT - the missing step between "the socket
 * delivered it" and "the reader sees it".
 *
 * WHY IT EXISTS. `StreamingMarkdown` already fades each committed batch of ink
 * (`streaming-ink.ts`), but it paints whatever it is handed the instant it is
 * handed it. A model stream is bursty - the replay bench
 * (`streaming-replay-bench.stories.tsx`) delivers ~8% of its chunks as 150-350
 * character bursts after a stall, the shape a proxy flushing a buffer gives -
 * so a burst became ONE span fading in together: a visible block popping in,
 * which is "chunks just appear" however good the keyframe is. This hook sits
 * between the record's text and the markdown renderer and hands the renderer a
 * PREFIX of the text that grows toward it, so a burst arrives as a short run of
 * word-aligned batches (each one a fresh ink span, so each one fades) instead of
 * one block. Timer reveals are at most one per `MIN_INTERVAL_MS`.
 *
 * THE RULES (each one has a test in `scripts/streaming-paced-reveal.test.mjs`):
 *  1. NO ADDED FIRST-TEXT LATENCY. A delta that arrives while the reveal is
 *     caught up is painted now, up to `LEAD_CHARS` (+ `WORD_LOOKAHEAD` to reach
 *     a word end); only the part of a burst beyond that is paced. Small deltas -
 *     the normal token stream - are not held while the reveal is caught up, and
 *     a row's first text is held only if it is itself a burst (more than
 *     `LEAD_CHARS + WORD_LOOKAHEAD` = 72 chars at once): its first ~50-72 chars
 *     paint in the arrival commit and the rest follows in well under a second.
 *     "Not held" is a statement about a caught-up reveal. A stream that sustains
 *     more than ~1,000 cps after a burst keeps a backlog of about `DRAIN_TAU_MS`
 *     of text (~120 ms measured in review), and every small delta then waits for
 *     the next timer tick until the stream pauses or settles; that lag is
 *     bounded and the settle flushes it.
 *     A row that MOUNTS with text already received (switching back to a live
 *     session, a late mount) is not an arrival and is never paced: it paints
 *     whole, the same "a mounted row paints static" rule `StreamingMarkdown`
 *     documents for `revealOnMount`. Only text that arrives after mount paces.
 *  2. BOUNDED LAG. The backlog drains exponentially (`DRAIN_TAU_MS`) with a
 *     floor of `MIN_CPS`, so a 350-char burst is on screen in ~0.25 s and no
 *     backlog can outlive the stream by more than a fraction of a second. The
 *     settle (`active` -> false) always paints the whole text in that commit.
 *  3. THE TEXT IS NEVER REWRITTEN. The value is always `target.slice(0, n)`; a
 *     target that is not an extension of the previous one (a correction, a
 *     replay, a resume) snaps to the whole target and replays nothing, which
 *     is the same "rewrite is static" rule the ink layer applies below.
 *  4. NO MOTION WHEN MOTION IS OFF. `prefers-reduced-motion: reduce` and a
 *     hidden document both snap: a hidden tab gets no animation frames, so a
 *     paced reveal would hold text back with nothing to release it, and a
 *     reader who asked for less motion gets the stream as it arrives.
 *  5. NO NEW ANNOUNCEMENTS. This returns a string; it adds no live region and
 *     no ARIA. The row keeps `aria-busy` while streaming and the settled
 *     message is announced by its existing owner.
 *  6. CLEAN TEARDOWN. The frame loop and the visibility listener live in one
 *     effect keyed on "is there a backlog", so an unmount, a settle or a catch
 *     up cancels both; nothing runs for an idle or unmounted row.
 *
 * It paints at word boundaries when it can (`snapToWord`) so a span rarely
 * starts mid-word - the ink layer would extend the old node there, and the
 * fade would be on a word's tail only - but never searches further than
 * `WORD_LOOKAHEAD`, so one unbroken token (a URL, a CJK run) cannot stall it.
 */

/** Characters painted immediately when a delta arrives while idle. */
export const LEAD_CHARS = 48;
/**
 * Minimum time between two TIMER reveals. ~30 Hz: well above the ~12 Hz at which
 * stepped text starts to read as typing, and it bounds the extra commits a
 * backlog costs on a 120 Hz display where per-frame commits would be 4x that.
 */
export const MIN_INTERVAL_MS = 32;
/** Backlog time constant: a burst is ~63% revealed after this long. */
export const DRAIN_TAU_MS = 140;
/** Floor drain rate so a thin backlog never crawls. */
export const MIN_CPS = 400;
/** How far past a cut to look for the end of the word it landed in. */
export const WORD_LOOKAHEAD = 24;

const isSpace = (code: number) =>
	code === 32 || code === 10 || code === 9 || code === 13;

/**
 * Move `end` forward to the end of the word it landed inside, never splitting
 * a surrogate pair, and never past `end + WORD_LOOKAHEAD` or the text itself.
 */
export function snapToWord(text: string, end: number): number {
	if (end >= text.length) return text.length;
	let cut = end;
	const last = text.charCodeAt(cut - 1);
	if (last >= 0xd800 && last <= 0xdbff) cut += 1;
	if (cut > 0 && isSpace(text.charCodeAt(cut - 1))) return cut;
	const limit = Math.min(text.length, cut + WORD_LOOKAHEAD);
	for (let i = cut; i < limit; i++) {
		if (isSpace(text.charCodeAt(i))) return i;
	}
	return cut;
}

/**
 * How much of `target` to show on a timer tick, `elapsedMs` after the last
 * reveal. Pure: the hook and the tests share it.
 */
export function nextReveal(
	target: string,
	shown: number,
	elapsedMs: number,
): number {
	const backlog = target.length - shown;
	if (backlog <= 0) return target.length;
	const step = Math.max(
		Math.ceil((backlog * elapsedMs) / DRAIN_TAU_MS),
		Math.ceil((MIN_CPS * elapsedMs) / 1000),
		1,
	);
	// A tail too short to be worth a further tick is shown whole.
	if (backlog <= step + WORD_LOOKAHEAD) return target.length;
	return snapToWord(target, shown + step);
}

/**
 * How a delta is admitted when it arrives. `caught` is whether everything
 * received before this delta was already on screen. Caught up: a small delta is
 * painted whole, right now (this is the whole token stream, and the row's first
 * text), a burst gets its word-aligned head now and the rest is paced. Not
 * caught up: a backlog already owns the pace, so the delta joins it and the
 * timer releases it.
 *
 * Small deltas are NOT held to MIN_INTERVAL_MS. That was the first design (cap
 * commits at ~30 Hz) and the bench measured it WORSE: the record-level commit
 * for the arrival happens regardless (the transcript state sits above this
 * hook), so holding the text only added a second, timer-driven commit per delta
 * (607 -> 1032 commits). Only a backlog costs extra commits, and only a burst
 * makes one.
 */
export function admit(target: string, shown: number, caught: boolean): number {
	if (!caught) return shown;
	return Math.max(shown, leadEnd(target, shown));
}

/** The leading-edge reveal: all of a small delta, a word-aligned head of a burst. */
function leadEnd(target: string, shown: number): number {
	if (target.length - shown <= LEAD_CHARS + WORD_LOOKAHEAD)
		return target.length;
	return snapToWord(target, shown + LEAD_CHARS);
}

type Pace = {
	/** The text this state was derived for (compared by value). */
	target: string;
	/** UTF-16 length of the prefix on screen. */
	shown: number;
	/** `performance.now()` of the last reveal. */
	at: number;
};

const now = () => performance.now();

/** Whether motion should be skipped entirely (reduced motion, hidden tab). */
function motionOff(): boolean {
	if (typeof document !== "undefined" && document.hidden) return true;
	return (
		typeof window !== "undefined" &&
		typeof window.matchMedia === "function" &&
		window.matchMedia("(prefers-reduced-motion: reduce)").matches
	);
}

/**
 * The prefix of `target` to render. `active` is "this row is a live stream
 * that animates"; inactive returns `target` itself, unchanged.
 */
export function usePacedText(
	target: string,
	active: boolean,
	/**
	 * Whether this mount is a genuine arrival (the row's first delta, `enter` in
	 * the transcript). Only then is text present at mount paced; any other mount
	 * already HAS its text on screen elsewhere (a hydrated live session, a pane
	 * remount), so hiding it to re-grow it would retract text the reader had and
	 * shift the row's height under the scroll anchor. Default false: the safe
	 * answer is to show everything.
	 */
	paceOnMount = false,
): string {
	const [state, setState] = useState<Pace>(() => {
		const t = now();
		return {
			target,
			shown:
				active && paceOnMount && !motionOff()
					? admit(target, 0, true)
					: target.length,
			at: t,
		};
	});
	let current = state;
	if (state.target !== target) {
		// Derive during render (React re-renders this component at once, before
		// paint) so a delta never paints one frame of stale text.
		const t = now();
		const extends_ = target.startsWith(state.target);
		let shown: number;
		if (!active || !extends_ || motionOff()) shown = target.length;
		else shown = admit(target, state.shown, state.shown >= state.target.length);
		current = { target, shown, at: shown !== state.shown ? t : state.at };
		setState(current);
	} else if (!active && state.shown < state.target.length) {
		// A row that stops being active (`paneGap` / `awaitingHydration` flip,
		// truncation) paints the whole target while inactive, but the stored
		// `shown` would stay stale. Re-activating with the same target would then
		// slice back to it - a visible retraction (860 -> 56 chars measured). Snap
		// the stored state with what was painted so reactivation never shrinks it.
		current = { ...state, shown: state.target.length };
		setState(current);
	}
	const pending = active && current.shown < target.length;
	useEffect(() => {
		if (!pending) return;
		let frame = 0;
		const tick = () => {
			setState((cur) => {
				const t = now();
				if (t - cur.at < MIN_INTERVAL_MS) return cur;
				const shown = nextReveal(cur.target, cur.shown, t - cur.at);
				return shown === cur.shown ? cur : { ...cur, shown, at: t };
			});
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
		// A hidden document gets no frames: release everything it was holding.
		const release = () => {
			if (document.hidden)
				setState((cur) => ({ ...cur, shown: cur.target.length }));
		};
		document.addEventListener("visibilitychange", release);
		return () => {
			cancelAnimationFrame(frame);
			document.removeEventListener("visibilitychange", release);
		};
	}, [pending]);
	if (!active) return target;
	return current.shown >= target.length
		? target
		: target.slice(0, current.shown);
}
