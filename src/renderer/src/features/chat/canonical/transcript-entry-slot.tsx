import {
	type ReactNode,
	memo,
	useCallback,
	useLayoutEffect,
	useRef,
} from "react";
import type { ScrollLayoutCoordinator } from "./transcript-scroll-layout";

export type SlotExtent = {
	recordIds: readonly string[];
	height: number;
	gap: number;
	width: number;
	font: string;
	representation: string;
};

/**
 * Cache `getComputedStyle(container).font` once per container across all slot
 * `useLayoutEffect` callbacks in the same synchronous React commit, then clear
 * on the following microtask so theme/font changes are never stale.
 */
let commitFontCache: WeakMap<Element, string> | null = null;

function readContainerFont(payload: HTMLElement): string {
	const container =
		payload.closest("[data-lo-entry-key]")?.parentElement ??
		payload.parentElement ??
		payload;
	if (!commitFontCache) {
		commitFontCache = new WeakMap();
		queueMicrotask(() => {
			commitFontCache = null;
		});
	}
	const cached = commitFontCache.get(container);
	if (cached !== undefined) return cached;
	const font = window.getComputedStyle(container).font;
	commitFontCache.set(container, font);
	return font;
}

/**
 * The scalar extent, never an outgoing React tree, bridges structural swaps.
 * The gap is outside the interpolated shell; the sole new child supplies its
 * own natural target even while the shell is locked. Media always swaps once.
 */
export const TranscriptEntrySlot = memo(function TranscriptEntrySlot({
	entryKey,
	signature,
	sessionKey,
	expanded,
	anchorHeader,
	recordIds,
	representation,
	gap,
	media,
	live,
	active = false,
	arrival,
	fromHeight,
	fromFirstHeight,
	layout,
	extents,
	onSlotElement,
	children,
}: {
	entryKey: string;
	signature: string;
	sessionKey: string;
	expanded: boolean;
	anchorHeader: boolean;
	recordIds: readonly string[];
	representation: string;
	gap: number;
	media: boolean;
	live: boolean;
	/** Whether this slot holds an actively streaming/running record. */
	active?: boolean;
	arrival: boolean;
	fromHeight: number | null;
	fromFirstHeight: number | null;
	layout: ScrollLayoutCoordinator;
	extents: Map<string, SlotExtent>;
	onSlotElement?: (key: string, element: HTMLElement | null) => void;
	children: ReactNode;
}) {
	const shellRef = useRef<HTMLDivElement>(null);
	const payloadRef = useRef<HTMLDivElement>(null);
	const recordIdsRef = useRef(recordIds);
	recordIdsRef.current = recordIds;
	const previous = useRef(representation);
	const previousExpanded = useRef(expanded);
	const previousSignature = useRef(signature);
	const previousSession = useRef(sessionKey);
	const firstMount = useRef(true);
	const deadline = useRef<number | null>(null);
	const previousLive = useRef(live);
	const runningTarget = useRef<number | null>(null);
	const entered = useRef(arrival);
	const stop = useRef<(() => void) | null>(null);
	const retarget = useRef<((nextHeight: number) => void) | null>(null);
	const slotRef = useCallback(
		(element: HTMLDivElement | null) => {
			onSlotElement?.(entryKey, element);
		},
		[entryKey, onSlotElement],
	);
	useLayoutEffect(() => {
		const shell = shellRef.current;
		const payload = payloadRef.current;
		if (!shell || !payload) return;
		const currentRecordIds = recordIdsRef.current;
		const save = () => {
			const rect = payload.getBoundingClientRect();
			extents.set(entryKey, {
				recordIds: currentRecordIds,
				height: rect.height,
				gap,
				width: rect.width,
				font: readContainerFont(payload),
				representation,
			});
		};
		if (previousSession.current !== sessionKey) {
			stop.current?.();
			previousSession.current = sessionKey;
			previous.current = representation;
			previousExpanded.current = expanded;
			entered.current = false;
			payload.classList.remove("lo-transcript-arrival");
			save();
			return;
		}
		const signatureChanged = previousSignature.current !== signature;
		previousSignature.current = signature;
		const toggled = previousExpanded.current !== expanded;
		previousExpanded.current = expanded;
		const changed = previous.current !== representation;
		previous.current = representation;
		const wasLive = previousLive.current;
		previousLive.current = live;
		if (!changed && !toggled && !stop.current) {
			if (firstMount.current) {
				save();
				firstMount.current = false;
			} else if (signatureChanged) {
				const cached = extents.get(entryKey);
				if (cached)
					extents.set(entryKey, {
						...cached,
						recordIds: currentRecordIds,
						gap,
						representation,
					});
			}
			return;
		}
		const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
		if (toggled && !media && !preference.matches) {
			stop.current?.();
			layout.begin();
			const release = layout.retainMotion();
			let done = false;
			let timer = 0;
			const finish = () => {
				if (done) return;
				done = true;
				observer.disconnect();
				clearTimeout(timer);
				preference.removeEventListener("change", finish);
				shell.dataset.loTransitionPhase = "settled";
				save();
				release();
				layout.commit();
				stop.current = null;
			};
			const observer = new ResizeObserver(() => {
				const cached = extents.get(entryKey);
				if (cached)
					extents.set(entryKey, {
						...cached,
						height: shell.getBoundingClientRect().height,
					});
				layout.commit(true);
			});
			shell.dataset.loTransitionPhase = "disclosure";
			observer.observe(payload);
			preference.addEventListener("change", finish);
			timer = window.setTimeout(finish, 240);
			stop.current = finish;
		}
		if (!changed) {
			if (stop.current) {
				if (media) {
					stop.current();
				} else if (runningTarget.current !== null) {
					const currentHeight = payload.getBoundingClientRect().height;
					if (Math.abs(currentHeight - runningTarget.current) > 0.5) {
						if (retarget.current) retarget.current(currentHeight);
						else stop.current();
					}
				}
			}
			// Plain rows do not read layout on every streaming commit. Their old
			// scalar is read on-demand BEFORE a structural swap; the window's shared
			// observer owns exact geometry while enabled. Membership is cheap state.
			if (firstMount.current) {
				save();
				firstMount.current = false;
			} else if (signatureChanged) {
				const cached = extents.get(entryKey);
				if (cached)
					extents.set(entryKey, {
						...cached,
						recordIds: currentRecordIds,
						gap,
						representation,
					});
			}
			return;
		}
		const oldHeight = shell.getBoundingClientRect().height;
		const interrupted = stop.current !== null;
		const inheritedDeadline = deadline.current;
		const cached = extents.get(entryKey);
		stop.current?.();
		const region = shell.closest<HTMLElement>("[data-lo-transcript-scroll]");
		const rect = shell.getBoundingClientRect();
		const viewport = region?.getBoundingClientRect();
		const visible =
			viewport !== undefined &&
			rect.bottom > viewport.top &&
			rect.top < viewport.bottom;
		const natural = payload.getBoundingClientRect();
		let target = natural.height;
		// Allow subpixel fractional layout drift (<= 0.5px) across DPI scales so
		// floating-point width jitter does not cancel an eligible swap animation.
		const compatibleRegime =
			cached !== undefined &&
			Math.abs(cached.width - natural.width) <= 0.5 &&
			cached.font === readContainerFont(payload) &&
			cached.gap === gap;
		const knownBefore = new Set(
			[...extents.values()].flatMap((extent) => extent.recordIds),
		);
		const knownSpan = currentRecordIds.every((id) => knownBefore.has(id));
		if (
			(!live && !wasLive && !knownSpan) ||
			media ||
			preference.matches ||
			!visible ||
			fromHeight === null ||
			!compatibleRegime
		) {
			save();
			layout.commit();
			return;
		}
		const from = interrupted
			? fromHeight - (fromFirstHeight ?? oldHeight) + oldHeight
			: fromHeight;
		deadline.current = inheritedDeadline ?? performance.now() + 240;
		const remaining = Math.max(0, deadline.current - performance.now());
		if (remaining === 0) {
			save();
			layout.commit();
			return;
		}
		layout.begin();
		const release = layout.retainMotion();
		let timer = 0;
		let done = false;
		const applyTargetHeight = (nextHeight: number) => {
			if (done) return;
			const remainingNow =
				deadline.current === null
					? 0
					: Math.max(0, Math.round(deadline.current - performance.now()));
			if (remainingNow === 0) {
				finish();
				return;
			}
			// Retarget the running height transition instead of abort-snapping when
			// payload height shifts mid-flight (e.g. a live clause wrapping) while
			// column width stays within tolerance, updating the transition duration
			// to the remaining ceiling so late retargets settle cleanly on time.
			target = nextHeight;
			runningTarget.current = nextHeight;
			shell.dataset.loTargetHeight = String(nextHeight);
			shell.style.transition = `height ${Math.min(180, Math.max(1, remainingNow))}ms var(--ease-out-quart)`;
			shell.style.height = `${nextHeight}px`;
		};
		// The shell's observer already runs before paint on every interpolated
		// height change. A parallel rAF sampler also committed the anchor with
		// stale geometry, doubling the scroll work on the animating path.
		const geometry = new ResizeObserver(() => {
			const next = payload.getBoundingClientRect();
			if (Math.abs(next.width - cached.width) > 0.5) {
				finish();
				return;
			}
			if (Math.abs(next.height - target) > 0.5) {
				applyTargetHeight(next.height);
				if (done) return;
			}
			const current = extents.get(entryKey);
			if (current)
				extents.set(entryKey, {
					...current,
					height: shell.getBoundingClientRect().height,
				});
			layout.commit(true);
		});
		geometry.observe(shell);
		geometry.observe(payload);
		runningTarget.current = target;
		const finish = () => {
			if (done) return;
			done = true;
			geometry.disconnect();
			runningTarget.current = null;
			deadline.current = null;
			retarget.current = null;
			clearTimeout(timer);
			preference.removeEventListener("change", finish);
			shell.removeEventListener("transitionend", completeShell);
			payload.removeEventListener("transitionend", completePayload);
			for (const property of ["height", "overflow", "transition"])
				shell.style.removeProperty(property);
			for (const property of ["opacity", "transition"])
				payload.style.removeProperty(property);
			shell.dataset.loTransitionPhase = "settled";
			save();
			release();
			layout.commit();
			stop.current = null;
		};
		const completeShell = (event: TransitionEvent) => {
			if (event.target === shell && event.propertyName === "height") finish();
		};
		const completePayload = (event: TransitionEvent) => {
			// When `from` and `target` match within 0.5px, CSS height will not emit
			// `transitionend`; settle on the payload's opacity completion at 180ms
			// instead of waiting for the 240ms fallback timer.
			if (
				event.target === payload &&
				event.propertyName === "opacity" &&
				Math.abs(from - target) < 0.5
			) {
				finish();
			}
		};
		shell.dataset.loTransitionPhase = "locked";
		shell.dataset.loFromHeight = String(from);
		shell.dataset.loTargetHeight = String(target);
		shell.style.overflow = "clip";
		shell.style.height = `${from}px`;
		// Start from readable 0.25 ink instead of 0 so structural swaps never
		// flash blank on the first frame.
		payload.style.opacity = "0.25";
		extents.set(entryKey, {
			recordIds: currentRecordIds,
			height: from,
			gap,
			width: natural.width,
			font: readContainerFont(payload),
			representation,
		});
		layout.commit(true);
		// Flush the scalar lock, not an old/duplicate payload. This starts the
		// real CSS transition without a two-rAF delay on background pages.
		shell.getBoundingClientRect();
		const duration = interrupted
			? `${Math.min(180, remaining)}ms`
			: "var(--duration-base)";
		shell.style.transition = `height ${duration} var(--ease-out-quart)`;
		payload.style.transition = `opacity ${duration} var(--ease-out-quart)`;
		shell.style.height = `${target}px`;
		payload.style.opacity = "1";
		shell.dataset.loTransitionPhase = "interpolating";
		timer = window.setTimeout(finish, remaining);
		preference.addEventListener("change", finish);
		shell.addEventListener("transitionend", completeShell);
		payload.addEventListener("transitionend", completePayload);
		retarget.current = applyTargetHeight;
		stop.current = finish;
	}, [
		entryKey,
		signature,
		sessionKey,
		expanded,
		representation,
		gap,
		media,
		live,
		fromHeight,
		fromFirstHeight,
		layout,
		extents,
	]);
	useLayoutEffect(() => () => stop.current?.(), []);
	return (
		<div
			ref={slotRef}
			data-lo-entry-key={entryKey}
			data-lo-entry-signature={signature}
			className="flex shrink-0 flex-col"
			style={
				active
					? { paddingTop: gap }
					: // Isolate style recalc of settled slots from streaming tail growth.
						// `layout` containment is intentionally omitted because CSS
						// Containment L1 §4.2 gives `contain: layout` an independent
						// stacking context, which paints unportaled `absolute z-20`
						// quote/link/chart toolbars overflowing `slot[N].bottom` behind
						// `slot[N+1]` and breaks hit-testing (`paint` would clip them).
						{ paddingTop: gap, contain: "style" }
			}
		>
			<div
				ref={shellRef}
				data-lo-layout-anchor={anchorHeader ? recordIds[0] : undefined}
				data-lo-transition-phase="settled"
				className="shrink-0"
			>
				<div
					ref={payloadRef}
					data-lo-slot-payload
					className={
						entered.current
							? "lo-transcript-arrival flex flex-col [&>*:first-child]:mt-0"
							: "flex flex-col [&>*:first-child]:mt-0"
					}
				>
					{children}
				</div>
			</div>
		</div>
	);
});
