/**
 * One reading position for the rail, whether or not the DOM is windowed.
 * Use the user turn that owns the middle of the readable viewport: a prompt
 * peeking in at the bottom shouldn't take over a long answer, nor should a
 * sliver of the old answer above a new prompt keep its dot lit.
 *
 * The transcript scrolls normally (0 at the top, positive toward the tail).
 * Move the reading point toward the corresponding edge over the first/last
 * half-screen, so short turns there get a turn too. Pin the ends exactly;
 * an explicit jump identifies its target even when several jumps would all
 * clamp at the same scrollTop.
 */

import { TRANSCRIPT_TOP_FADE_PX } from "@shared/lib/transcript-fade";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { RefObject } from "react";
import type { Checkpoint } from "../../../../../shared/desktop-contract";

/**
 * How long after the last scroll event the cue re-reads the settled state.
 *
 * 160 ms: long enough for the walk's own page landings and the reader-position
 * compensation that follows a wheel into unloaded history (the live repro's
 * page had landed by +103 ms), short enough to be one gesture's tail rather
 * than a second gesture to the reader. A page landing WITHOUT a scroll does
 * not need this timer - the loaded set is the effect's dependency, so that
 * path re-reads on its own.
 */
export const ACTIVE_CUE_SETTLE_MS = 160;

/** Allow the same fractional rounding at a turn boundary as at a scroll end. */
export const ACTIVE_CUE_EDGE_EPSILON_PX = 2;

/**
 * In the interior, both sides contribute half a viewport. On a short page
 * the two ramps meet at half the available travel rather than overlapping.
 * There is no jump from the middle to the last prompt on the final pixel.
 */
function readingOffset(
	height: number,
	scrollTop: number,
	span: number,
): number {
	const reach = Math.min(height, span) / 2;
	const inset = Math.min(TRANSCRIPT_TOP_FADE_PX, height / 2);
	const progress =
		(Math.min(reach, scrollTop) + Math.max(0, reach - (span - scrollTop))) /
		(2 * reach);
	return inset + (height - 2 * inset) * progress;
}

interface Landing {
	id: string;
	tail: string;
	scrollTop: number;
	offset: number;
}

/**
 * A jump deliberately puts the reader away from the usual midpoint. Ease the
 * reading point back over the same half-screen of travel as an end (or the
 * remaining scroll range if shorter). Interpolate in document coordinates,
 * not time: scrolling up must not cross a *later* prompt, even if several fit
 * between the clicked prompt and the middle of the screen.
 */
function fromLanding(
	landing: Landing,
	line: number,
	scrollTop: number,
	height: number,
	span: number,
): number {
	const delta = scrollTop - landing.scrollTop;
	const origin = landing.offset - delta;
	const remaining = delta > 0 ? span - landing.scrollTop : landing.scrollTop;
	const fraction = Math.abs(delta) / Math.min(height / 2, remaining);
	const travel = (line - origin) * fraction;
	return origin + (delta > 0 ? Math.max(0, travel) : Math.min(0, travel));
}

/** Slots are in normal flow, but there can be spacers between pinned islands. */
function entryAt(
	region: HTMLElement,
	line: number,
	top: number,
): HTMLElement | null {
	const entries = region.querySelectorAll<HTMLElement>("[data-lo-entry-key]");
	let lo = 0;
	let hi = entries.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (entries[mid].getBoundingClientRect().bottom <= line) lo = mid + 1;
		else hi = mid;
	}
	// The start header and the reserved space below a short last answer
	// belong to their adjacent entry. A spacer or a distant pinned island
	// during a window swap, on the other hand, is not a reading position.
	const entry = entries[lo];
	if (!entry) {
		const last = entries[lo - 1];
		if (
			!last ||
			last.nextElementSibling?.hasAttribute("data-lo-transcript-spacer")
		)
			return null;
		return last.getBoundingClientRect().bottom > top ? last : null;
	}
	const start = entry.getBoundingClientRect().top;
	if (start <= line) return entry;
	return lo === 0 &&
		start < top + region.clientHeight &&
		!entry.previousElementSibling?.hasAttribute("data-lo-transcript-spacer")
		? entry
		: null;
}

/** The one field the cue needs from a transcript row. */
export interface ActiveCueRow {
	record: { id: string };
}

/**
 * DEV INSTRUMENTATION (UI perf audit A2): how many times the cue's scan runs.
 *
 * A scan is the expensive half - a region rect plus a `querySelector` and a rect
 * per loaded checkpoint - so the bench reads it to show the per-flush cost the
 * ref-split listener removed. Same shape as C1's `messageInputRenderCount`.
 */
export const dbgActiveCueScans = { count: 0 };

/**
 * The cue for a region, over the rows and manifest a caller holds. Returns
 * both halves the rail consumes, so the store's id set has one derivation.
 */
export const useActiveCheckpoint = (
	regionRef: RefObject<HTMLElement | null>,
	rows: readonly ActiveCueRow[],
	checkpoints: readonly Checkpoint[],
	virtualModel?: RefObject<{
		enabled: boolean;
		entryIds: ReadonlyMap<string, readonly string[]>;
		order?: ReadonlyMap<string, number>;
		slotElements?: ReadonlyMap<string, HTMLElement>;
	} | null>,
): { activeId: string | null; loadedIds: ReadonlySet<string> } => {
	const [activeCheckpointId, setActiveCheckpointId] = useState<string | null>(
		null,
	);
	/*
	 * THE LOADED SET'S IDENTITY COMES FROM ITS CONTENT, NOT FROM `rows` (UI
	 * perf audit A2). `rows` is a fresh array on every streaming flush, so a memo
	 * keyed on it rebuilt the Set — and the filtered checkpoint list, the scan
	 * callback and the effect that attaches the scroll listener downstream of it
	 * — on every frame even when no id had moved. The two ends and count cover
	 * ordinary page loads. A batched rollback and send can also replace a user
	 * INSIDE that window without moving either end. The navigation list changes
	 * then, but (like the signature) stays stable across streaming deltas.
	 */
	const loadedIdSignature = useMemo(
		() =>
			`${rows.length}\u0000${rows[0]?.record.id ?? ""}\u0000${
				rows[rows.length - 1]?.record.id ?? ""
			}`,
		[rows],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: use the window and navigation identities above, not the per-token `rows` array.
	const loadedCheckpointIds = useMemo(
		() => new Set(rows.map((row) => row.record.id)),
		[loadedIdSignature, checkpoints],
	);
	const modelRows = useRef(rows);
	modelRows.current = rows;
	// The rail can jump to every loaded record, but the reader sees only a
	// suffix. Descriptors cover that suffix in order, even outside overscan.
	// Key the read on its first record, not the per-token descriptor map.
	const head = virtualModel?.current?.entryIds.values().next().value?.[0];
	const readingCheckpoints = useMemo(() => {
		const loaded = checkpoints.filter((checkpoint) =>
			loadedCheckpointIds.has(checkpoint.id),
		);
		if (head === undefined || head === loaded[0]?.id) return loaded;
		const order =
			virtualModel?.current?.order ??
			new Map(modelRows.current.map((row, i) => [row.record.id, i]));
		const start = order.get(head);
		if (start === undefined) return loaded;
		// Keep the owner of a leading answer, even when its prompt is hidden.
		// Nothing before that turn can own the header or first slot's padding.
		for (let i = loaded.length - 1; i > 0; i -= 1) {
			const position = order.get(loaded[i].id);
			if (position !== undefined && position <= start) return loaded.slice(i);
		}
		return loaded;
	}, [checkpoints, loadedCheckpointIds, head, virtualModel]);
	const current = useRef<string | null>(null);
	const landing = useRef<Landing | null>(null);
	const syncActiveCheckpoint = useCallback(
		(jump?: HTMLElement) => {
			const region = regionRef.current;
			if (region === null) return;
			const publish = (id: string | null) => {
				if (id === current.current) return;
				current.current = id;
				setActiveCheckpointId(id);
			};
			if (readingCheckpoints.length === 0) {
				landing.current = null;
				publish(null);
				return;
			}
			dbgActiveCueScans.count += 1;
			const { scrollTop, clientHeight } = region;
			const first = readingCheckpoints[0].id;
			const last = readingCheckpoints[readingCheckpoints.length - 1].id;
			const isReadable = (id: string) =>
				readingCheckpoints.some((user) => user.id === id);
			if (clientHeight === 0) {
				// A first send is unambiguous before layout. A hidden pane with
				// several turns can keep its selection, but not a jump's geometry.
				landing.current = null;
				if (readingCheckpoints.length === 1) return publish(first);
				const previous = current.current;
				return publish(previous && isReadable(previous) ? previous : null);
			}
			const span = Math.max(0, region.scrollHeight - clientHeight);
			const epsilon = ACTIVE_CUE_EDGE_EPSILON_PX;
			if (jump) {
				const id = jump.dataset.recordId;
				landing.current = null;
				if (id && isReadable(id)) {
					const top = region.getBoundingClientRect().top + region.clientTop;
					const rect = jump.getBoundingClientRect();
					// Use the centre of the visible part, including tall prompts.
					const offset =
						(Math.max(0, rect.top - top) +
							Math.min(clientHeight, rect.bottom - top)) /
						2;
					landing.current = { id, tail: last, scrollTop, offset };
				}
			}
			const target = landing.current;
			if (target) {
				const moved = Math.abs(scrollTop - target.scrollTop);
				if (
					(target.tail !== last && span - scrollTop <= epsilon) ||
					!isReadable(target.id)
				)
					landing.current = null;
				else if (moved <= epsilon) return publish(target.id);
				else if (
					moved >= clientHeight / 2 ||
					span - scrollTop <= epsilon ||
					scrollTop <= epsilon
				)
					landing.current = null;
			}
			// A screen that fits is the live tail. No row rect reads at either end.
			if (span - scrollTop <= epsilon) return publish(last);
			if (scrollTop <= epsilon) return publish(first);

			const top = region.getBoundingClientRect().top + region.clientTop;
			const offset = readingOffset(clientHeight, scrollTop, span);
			const line =
				top +
				(landing.current
					? fromLanding(landing.current, offset, scrollTop, clientHeight, span)
					: offset);
			// Only the incumbent wins ties. A fractional correction either side of
			// a boundary cannot oscillate the dot, but a real crossing is live.
			const crossed = (id: string, y: number) =>
				y <= line + (id === current.current ? epsilon : -epsilon);
			const virtual = virtualModel?.current;
			let best: string | null = null;
			if (virtual?.enabled) {
				const entry = entryAt(region, line + epsilon, top);
				if (entry) {
					// A slot starts at its padding, not its message. Inside that gap
					// the preceding turn still owns the line. For a collapsed slot
					// without individual rows use its first model record instead.
					const ordered =
						virtual.order ??
						new Map(modelRows.current.map((row, i) => [row.record.id, i]));
					const firstId = virtual.entryIds.get(
						entry.dataset.loEntryKey ?? "",
					)?.[0];
					let index = firstId === undefined ? undefined : ordered.get(firstId);
					for (const record of entry.querySelectorAll<HTMLElement>(
						"[data-record-id]",
					)) {
						const id = record.dataset.recordId;
						if (!id) continue;
						const position = ordered.get(id);
						if (position === undefined) continue;
						if (!crossed(id, record.getBoundingClientRect().top)) {
							index = position - 1;
							break;
						}
						index = position;
					}
					if (index !== undefined) {
						// Resolve in the full model: the user owning an answer can be
						// many screens outside the mounted window.
						let predecessor = -1;
						for (const checkpoint of readingCheckpoints) {
							const position = ordered.get(checkpoint.id);
							if (
								position !== undefined &&
								position <= index &&
								position > predecessor
							) {
								best = checkpoint.id;
								predecessor = position;
							}
						}
						best ??= first;
					}
				}
			} else {
				// The navigation list is chronological. Stop at the newest crossed
				// user, without measuring the rest of the transcript behind it.
				for (let i = readingCheckpoints.length - 1; i >= 0; i -= 1) {
					const { id } = readingCheckpoints[i];
					const slot = virtual?.slotElements?.get(id);
					const selector = `[data-record-id="${CSS.escape(id)}"]`;
					const element =
						(slot?.isConnected && slot.querySelector(selector)) ||
						region.querySelector(selector);
					if (!element) continue;
					if (crossed(id, element.getBoundingClientRect().top)) {
						best = id;
						break;
					}
					// No prompt crossed yet: the head may itself be an answer
					// whose user has no element in this window.
					best = first;
				}
			}
			// A window swap may temporarily expose only spacers; do not publish a
			// blank frame or carry an outgoing session's mark into a different list.
			const previous = current.current;
			publish(best ?? (previous && isReadable(previous) ? previous : first));
		},
		[regionRef, readingCheckpoints, virtualModel],
	);
	/*
	 * The scroll listener reads the scan through a ref (UI perf audit A2): the
	 * listener must be attached ONCE per region, but the scan it calls changes
	 * whenever the loaded set does. Reading the latest scan from a ref is what
	 * lets the two effects below have stable dependencies — the alternative, the
	 * single effect keyed on `syncActiveCheckpoint`, is what detached and
	 * re-attached the listener on every flush. The ref write is during render,
	 * as `rowsRef`/`widenInputs` in `canonical-transcript.tsx` do, so the listener
	 * always sees the scan of the last committed render.
	 */
	const syncRef = useRef(syncActiveCheckpoint);
	syncRef.current = syncActiveCheckpoint;
	/*
	 * The listener, attached once per region. Its rAF leading read and its 160ms
	 * trailing read are unchanged (the N1 measurement); only the
	 * attachment cadence moved.
	 */
	useEffect(() => {
		const region = regionRef.current;
		if (region === null) return;
		let frame = 0;
		let settle = 0;
		let settleArmedAt = 0;
		let settleDelay = 0;
		let settleLastEventAt = 0;
		const onSettle = () => {
			settle = 0;
			const effectiveNow = Math.max(Date.now(), settleArmedAt + settleDelay);
			const remaining = settleLastEventAt + ACTIVE_CUE_SETTLE_MS - effectiveNow;
			if (remaining >= 1) {
				settleArmedAt = effectiveNow;
				settleDelay = Math.ceil(remaining);
				settle = window.setTimeout(onSettle, settleDelay);
				return;
			}
			syncRef.current();
		};
		const onScroll = () => {
			if (frame === 0) {
				frame = window.requestAnimationFrame(() => {
					frame = 0;
					syncRef.current();
				});
			}
			/*
			 * The trailing read: extends the deadline on every event without
			 * clearing/re-arming a timer per scroll tick, so it fires once the
			 * stream goes idle. See ACTIVE_CUE_SETTLE_MS for the measurement.
			 */
			const now = Date.now();
			settleLastEventAt = now;
			if (settle === 0) {
				settleArmedAt = now;
				settleDelay = ACTIVE_CUE_SETTLE_MS;
				settle = window.setTimeout(onSettle, settleDelay);
			}
		};
		region.addEventListener("scroll", onScroll, { passive: true });
		// The jump owns its actual landing, including a clamped or unchanged
		// scrollTop. Resume normal reading by distance, never by timeout.
		const onJump = (event: Event) =>
			syncRef.current((event as CustomEvent<HTMLElement>).detail);
		region.addEventListener("lo:transcript-jump", onJump);
		const onLayout = () => syncRef.current();
		region.addEventListener("lo:transcript-layout", onLayout);
		// The composer can resize the scrollport without scrolling or changing
		// any rows. Observe the port, not every streamed token in its content.
		const resize =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(onLayout);
		resize?.observe(region);
		// Re-read once after parent layout effects (e.g. initial tail-pin snap)
		// finish so child-hosted rails reflect the landed scroll position.
		syncRef.current();
		return () => {
			resize?.disconnect();
			region.removeEventListener("scroll", onScroll);
			region.removeEventListener("lo:transcript-layout", onLayout);
			region.removeEventListener("lo:transcript-jump", onJump);
			if (frame !== 0) window.cancelAnimationFrame(frame);
			if (settle !== 0) window.clearTimeout(settle);
		};
	}, [regionRef]);
	/*
	 * A page load or a wider presented window can land without a scroll.
	 * Re-read on either change without reattaching the listener.
	 */
	useLayoutEffect(() => {
		syncActiveCheckpoint();
	}, [syncActiveCheckpoint]);
	return { activeId: activeCheckpointId, loadedIds: loadedCheckpointIds };
};
