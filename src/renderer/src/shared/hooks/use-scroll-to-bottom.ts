import {
	type ActivityFingerprint,
	advanceNewActivity,
	chipVisibleAt,
	followsTail,
	initialActivityState,
} from "@features/chat/canonical/new-activity";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useReducer,
	useRef,
	useSyncExternalStore,
} from "react";
import {
	browserTailScrollEnv,
	pinScrollerToTail,
	scrollToTail,
	setScrollerFlight,
} from "./scroll-to-tail";

/**
 * The jump-to-latest control's inputs.
 *
 * `contentKey` identifies the CONVERSATION, not its length. It used to be the
 * record count, which meant every arriving record re-ran the reset branch and
 * blanked the chip for a frame before the position was re-derived - a reader
 * who was scrolled up saw the control flash out under them each time an answer
 * grew. A conversation switch is the only thing that should reset it.
 *
 * `activity` is the transcript's tail fingerprint (`new-activity.ts`). A host
 * that does not pass one keeps today's behaviour: the chip shows on position
 * alone and never grows the new-activity label.
 */
export type ScrollToBottomOptions = {
	contentKey?: unknown;
	activity?: ActivityFingerprint;
};

export type ScrollToBottomSnapshot = {
	readonly isFarFromBottom: boolean;
	readonly hasNewActivity: boolean;
};

/**
 * Tiny ref-backed subscription store for the jump-to-latest button state.
 *
 * Keeps `isFarFromBottom` and `hasNewActivity` flips out of high-cost ancestor
 * components (`SessionPanel` -> `ChatContent` -> `MessageInput`): crossing the
 * 24px tail threshold notifies only the subscribed button wrapper instead of
 * re-rendering the entire page and composer tree.
 */
export type ScrollToBottomStore = {
	subscribe: (listener: () => void) => () => void;
	getSnapshot: () => ScrollToBottomSnapshot;
};

const EMPTY_SCROLL_TO_BOTTOM_SNAPSHOT: ScrollToBottomSnapshot = {
	isFarFromBottom: false,
	hasNewActivity: false,
};

const noopSubscribe = () => () => {};
const getEmptyScrollToBottomSnapshot = () => EMPTY_SCROLL_TO_BOTTOM_SNAPSHOT;

/**
 * Subscribe to a `ScrollToBottomStore` snapshot. When `store` is omitted,
 * returns a stable empty snapshot without subscribing.
 */
export const useScrollToBottomSnapshot = (
	store?: ScrollToBottomStore | null,
): ScrollToBottomSnapshot =>
	useSyncExternalStore(
		store ? store.subscribe : noopSubscribe,
		store ? store.getSnapshot : getEmptyScrollToBottomSnapshot,
		store ? store.getSnapshot : getEmptyScrollToBottomSnapshot,
	);

/**
 * Owns scroll-to-tail flights and publishes `{ isFarFromBottom, hasNewActivity }`
 * through a stable ref-backed `store` without triggering React state renders
 * in the calling component when the reader crosses the tail threshold.
 */
export const useScrollToBottomController = (
	externalContainerRef?: React.RefObject<HTMLDivElement>,
	options: ScrollToBottomOptions = {},
) => {
	const { contentKey, activity } = options;
	const internalContainerRef = useRef<HTMLDivElement | null>(null);
	/*
	 * The backing ref is written through the observed ref's setter below.
	 * `externalContainerRef` is typed `RefObject` (readonly `current`) but is the
	 * caller's live `useRef`/`createRef` object, whose `current` is writable at
	 * runtime - React writes it the same way when it attaches a host ref.
	 */
	const targetContainerRef = (externalContainerRef ||
		internalContainerRef) as React.MutableRefObject<HTMLDivElement | null>;
	/*
	 * THE SCROLL BOX ELEMENT IS PART OF THE BINDING (review rounds 1-2, M1/M2).
	 *
	 * The scroll listener and the content ResizeObserver below capture
	 * `containerRef.current` once and live for the conversation (`contentKey`).
	 * The deferred transcript mount (perf/deferred-pane-mount) replaces the scroll
	 * box: the click commit paints a placeholder scroller, and the gate - the
	 * first snapshot fold, or the ~80 ms deadline opened from the transcript's OWN
	 * state (a child-only commit; the hook's owner does not re-render) - swaps in
	 * the real pane's scroller. A binding that only reacted to `contentKey` stayed
	 * attached to the detached placeholder node: scroll events went unheard and
	 * the observer never fired on the new content, leaving `isFarFromBottom` stuck
	 * false on a cold switch.
	 *
	 * The hook therefore hands callers its OWN ref object (`containerRef` below),
	 * backed by the caller's ref: React attaches and detaches the scroll box on
	 * it, the getter/setter reads and writes through to `targetContainerRef`, and
	 * attaching a new element after mount bumps `containerEpoch`. The two binding
	 * effects depend on that epoch and re-read the current element, so they tear
	 * the old binding down and attach to the new one - driven by React's own
	 * attach/detach, which fires even when only the transcript subtree commits.
	 * The caller's ref object is never mutated or instrumented (no
	 * `Object.defineProperty`), so a sealed `React.createRef()` keeps working.
	 * The first attach happens in the mount commit before the arming layout
	 * effect runs and is not a bump: the bindings' first run reads the element
	 * directly, so mounting the placeholder costs no extra render.
	 */
	const [containerEpoch, bumpContainerEpoch] = useReducer(
		(n: number) => n + 1,
		0,
	);
	const containerArmedRef = useRef(false);
	useLayoutEffect(() => {
		containerArmedRef.current = true;
		return () => {
			containerArmedRef.current = false;
		};
	}, []);
	const observedRefHolder = useRef<{
		target: React.MutableRefObject<HTMLDivElement | null>;
		ref: React.MutableRefObject<HTMLDivElement | null>;
	} | null>(null);
	if (observedRefHolder.current?.target !== targetContainerRef) {
		const target = targetContainerRef;
		const observed: React.MutableRefObject<HTMLDivElement | null> = {
			get current(): HTMLDivElement | null {
				return target.current;
			},
			set current(node: HTMLDivElement | null) {
				if (target.current === node) return;
				target.current = node;
				if (node !== null && containerArmedRef.current) bumpContainerEpoch();
			},
		};
		observedRefHolder.current = { target, ref: observed };
	}
	const containerRef = observedRefHolder.current.ref;

	const snapshotRef = useRef<ScrollToBottomSnapshot>(
		EMPTY_SCROLL_TO_BOTTOM_SNAPSHOT,
	);
	const listenersRef = useRef(new Set<() => void>());
	const store = useMemo<ScrollToBottomStore>(
		() => ({
			subscribe: (listener) => {
				listenersRef.current.add(listener);
				return () => {
					listenersRef.current.delete(listener);
				};
			},
			getSnapshot: () => snapshotRef.current,
		}),
		[],
	);
	const publishSnapshot = useCallback(
		(nextIsFarFromBottom: boolean, nextHasNewActivity: boolean) => {
			const prev = snapshotRef.current;
			if (
				prev.isFarFromBottom === nextIsFarFromBottom &&
				prev.hasNewActivity === nextHasNewActivity
			) {
				return;
			}
			snapshotRef.current = {
				isFarFromBottom: nextIsFarFromBottom,
				hasNewActivity: nextHasNewActivity,
			};
			for (const listener of listenersRef.current) listener();
		},
		[],
	);

	const positionFrame = useRef<number | null>(null);
	const prevContentKeyRef = useRef<unknown>(contentKey);
	const registerRef = useRef(initialActivityState(activity));
	/*
	 * Read through a ref rather than closing over the value, because the same
	 * `updateScrollPosition` is called from the scroll listener, the resize
	 * observer and the timers - all installed once per conversation - and a
	 * closure would freeze the fingerprint at install time.
	 */
	const activityRef = useRef(activity);
	activityRef.current = activity;
	/*
	 * The running flight's cancel, or null. While a flight is running the
	 * reader is, by their own request, on their way to the tail: the position
	 * readings below treat them as there (see `updateScrollPosition`).
	 */
	const flightRef = useRef<(() => void) | null>(null);

	/**
	 * Recalculate whether we're far from bottom, and fold the transcript's
	 * latest tail into the new-activity register.
	 *
	 * Both readings use the same distance from the current live tail. The chip's
	 * 24px tolerance is for visibility, not authority to re-pin the reader.
	 */
	const updateScrollPosition = useCallback(
		(resetNewActivity = false) => {
			const container = containerRef.current;
			if (!container) return;

			const { scrollHeight, clientHeight } = container;
			const range = Math.max(0, scrollHeight - clientHeight);
			/*
			 * MID-FLIGHT THE DESTINATION IS THE READING. A scroll-to-tail flight
			 * passes through every offset between the reader and the tail; read
			 * literally, the chip would stay up for most of it and retire only at the
			 * landing, and the register would keep counting the reader as away while
			 * they travel toward the very rows it is counting. The reader asked for the
			 * tail, so the chip retires as the flight starts - the same tick
			 * `snapToBottom` retires it in. A gesture that cancels the flight clears
			 * the ref first, so the real offset is read again from then on.
			 */
			const scrollTop = flightRef.current ? range : container.scrollTop;
			const following = followsTail(scrollTop, scrollHeight, clientHeight);
			const nextIsFarFromBottom = chipVisibleAt(
				scrollTop,
				scrollHeight,
				clientHeight,
			);

			const next = activityRef.current;
			let nextHasNewActivity = resetNewActivity
				? false
				: snapshotRef.current.hasNewActivity;
			if (next) {
				registerRef.current = advanceNewActivity(
					registerRef.current,
					next,
					following,
				);
				nextHasNewActivity = registerRef.current.pending;
			}
			publishSnapshot(nextIsFarFromBottom, nextHasNewActivity);
		},
		[containerRef, publishSnapshot],
	);

	/**
	 * Carry the reader to the live tail (`scrollHeight - clientHeight` in normal
	 * `flex-col` layouts).
	 *
	 * A frame-driven flight whose duration grows with the distance
	 * (`scroll-to-tail.ts` holds the model and the reasons). It replaced
	 * `scrollTo({ behavior: "smooth" })`, whose browser-chosen timing could not
	 * be tuned and which a layout change mid-flight - a streaming token - could
	 * cancel, leaving the reader short of the tail. Reduced motion snaps.
	 *
	 * Used by both the send (via the composer) and the jump-to-latest chip, so
	 * the two reach the tail the same way. A second request replaces a running
	 * flight from wherever it has got to.
	 */
	const flyToBottom = useCallback(
		(origin?: () => number) => {
			const container = containerRef.current;
			if (!container) return;
			flightRef.current?.();
			let cancel: (() => void) | null = null;
			let done = false;
			cancel = scrollToTail(
				container,
				browserTailScrollEnv(),
				() => {
					done = true;
					if (flightRef.current === cancel) flightRef.current = null;
					updateScrollPosition();
				},
				origin,
			);
			// A synchronous settle (no motion, or a snap) has already run above.
			if (!done) {
				flightRef.current = cancel;
				updateScrollPosition();
			}
		},
		[containerRef, updateScrollPosition],
	);

	// The echo callback runs inside the send batch, before React commits the
	// row and the 75% answer reserve. Arm flight synchronously so child
	// `useScrollPaging` layout effects stand down before our post-commit layout
	// effect launches the animated flight from the reader's pre-send `scrollTop`.
	const pendingEcho = useRef<{
		container: HTMLDivElement;
		contentKey: unknown;
		scrollTop: number;
	} | null>(null);
	const clearPendingEcho = useCallback(() => {
		const pending = pendingEcho.current;
		if (!pending) return;
		pendingEcho.current = null;
		setScrollerFlight(pending.container, false);
	}, []);
	const scrollToBottom = useCallback(
		(source?: "echo") => {
			const container = containerRef.current;
			if (source === "echo" && container && activityRef.current?.count) {
				if (
					pendingEcho.current &&
					pendingEcho.current.container !== container
				) {
					setScrollerFlight(pendingEcho.current.container, false);
				}
				pendingEcho.current = {
					container,
					contentKey,
					scrollTop: container.scrollTop,
				};
				setScrollerFlight(container, true);
				return;
			}
			clearPendingEcho();
			flyToBottom();
		},
		[clearPendingEcho, containerRef, contentKey, flyToBottom],
	);

	// Child layout effects have sized the turn and cleared the dock. Restore
	// the pre-send top-down offset before paint and launch the flight to the
	// new tail, once only — not on streaming or receipt updates.
	useLayoutEffect(() => {
		const echo = pendingEcho.current;
		if (!echo) return;
		pendingEcho.current = null;
		const { container } = echo;
		if (container !== containerRef.current || echo.contentKey !== contentKey) {
			setScrollerFlight(container, false);
			return;
		}
		flyToBottom(() =>
			Math.min(
				Math.max(0, container.scrollHeight - container.clientHeight),
				Math.max(0, echo.scrollTop),
			),
		);
		if (!flightRef.current) setScrollerFlight(container, false);
	});

	/** Put the newest row under the reader NOW, without an animation. */
	const snapToBottom = useCallback(() => {
		const container = containerRef.current;
		if (!container) return;
		clearPendingEcho();
		flightRef.current?.();
		container.scrollTop = Math.max(
			0,
			container.scrollHeight - container.clientHeight,
		);
		pinScrollerToTail(container);
		updateScrollPosition();
	}, [clearPendingEcho, containerRef, updateScrollPosition]);

	/**
	 * Handle user-initiated scroll events.
	 * Uses requestAnimationFrame to batch updates and avoid recursion.
	 */
	const handleScroll = useCallback(() => {
		if (!containerRef.current || positionFrame.current !== null) return;
		positionFrame.current = requestAnimationFrame(() => {
			positionFrame.current = null;
			updateScrollPosition();
		});
	}, [containerRef, updateScrollPosition]);

	/**
	 * Set up the scroll listener and reset on conversation switch.
	 *
	 * The reset no longer blanks the chip: it seeds the register from the
	 * fingerprint the pane is showing and lets the synchronous position read
	 * decide. Blanking first and re-deriving on the next animation frame is what
	 * made the control flicker for a scrolled-up reader whenever the transcript
	 * changed.
	 */
	useEffect(() => {
		// Re-run when the scroll box element is replaced (see containerEpoch).
		void containerEpoch;
		const container = containerRef.current;
		if (!container) return;

		let resetNewActivity = false;
		if (prevContentKeyRef.current !== contentKey) {
			prevContentKeyRef.current = contentKey;
			// A flight belongs to the conversation it was asked in.
			clearPendingEcho();
			flightRef.current?.();
			registerRef.current = initialActivityState(activityRef.current);
			resetNewActivity = true;
		}

		container.addEventListener("scroll", handleScroll, { passive: true });

		// Re-derive from the CURRENT geometry rather than assuming "at bottom":
		// a restored deep-jump position or an already-scrolled pane is the truth.
		updateScrollPosition(resetNewActivity);

		// Re-check while layout settles around a conversation open or a restore.
		const rafId = requestAnimationFrame(() => updateScrollPosition());
		const timeoutId = window.setTimeout(() => updateScrollPosition(), 100);
		const longTimeoutId = window.setTimeout(() => updateScrollPosition(), 500);

		return () => {
			container.removeEventListener("scroll", handleScroll);
			if (positionFrame.current !== null)
				cancelAnimationFrame(positionFrame.current);
			positionFrame.current = null;
			// Never leave a flight writing a scroller that is being torn down.
			clearPendingEcho();
			flightRef.current?.();
			cancelAnimationFrame(rafId);
			clearTimeout(timeoutId);
			clearTimeout(longTimeoutId);
		};
	}, [
		clearPendingEcho,
		containerEpoch,
		containerRef,
		contentKey,
		handleScroll,
		updateScrollPosition,
	]);

	/**
	 * Fold in new tail content.
	 *
	 * Every record append and every streaming token reaches this effect through
	 * the fingerprint, which is O(1) on the last row (`activityFingerprint`).
	 * A reader who is away from the tail keeps the chip; a reader who is on it
	 * clears the register - no scroll event is required for either.
	 */
	useEffect(() => {
		if (activity) updateScrollPosition();
	}, [activity, updateScrollPosition]);

	/**
	 * Recalculate on window resize.
	 */
	useEffect(() => {
		const onResize = () => {
			updateScrollPosition();
		};
		window.addEventListener("resize", onResize, { passive: true });
		return () => {
			window.removeEventListener("resize", onResize);
		};
	}, [updateScrollPosition]);

	// Disclosures change the content extent without moving the viewport or
	// changing the activity fingerprint. The wrapper can first appear when an
	// empty conversation fills; never reinstall the observer for every token.
	const hasRows = Boolean(activity?.count);
	// biome-ignore lint/correctness/useExhaustiveDependencies: retry attachment on empty/filled, conversation changes and a replaced scroll box
	useEffect(() => {
		void containerEpoch;
		const container = containerRef.current;
		if (!container) return;
		// Share the scroll read, after the pager's resize pass has carried a
		// streaming follower. Reading mid-delivery can flash a spurious chip.
		const observer = new ResizeObserver(() => {
			if (
				container === containerRef.current &&
				contentKey === prevContentKeyRef.current
			)
				handleScroll();
		});
		observer.observe(container);
		// A child can also supply its wrapper after mount without changing the
		// parent's fingerprint. Watch direct children only until it appears.
		const attachContent = () => {
			const content = container.querySelector("[data-lo-transcript-content]");
			if (content) observer.observe(content);
			return Boolean(content);
		};
		let pending: MutationObserver | undefined;
		if (!attachContent()) {
			pending = new window.MutationObserver(() => {
				if (attachContent()) pending?.disconnect();
			});
			pending.observe(container, { childList: true });
		}
		return () => {
			pending?.disconnect();
			observer.disconnect();
		};
	}, [containerEpoch, containerRef, contentKey, hasRows, handleScroll]);

	return {
		containerRef,
		store,
		scrollToBottom,
		snapToBottom,
	};
};

export const useScrollToBottom = (
	externalContainerRef?: React.RefObject<HTMLDivElement>,
	options: ScrollToBottomOptions = {},
) => {
	const controller = useScrollToBottomController(externalContainerRef, options);
	const { isFarFromBottom, hasNewActivity } = useScrollToBottomSnapshot(
		controller.store,
	);
	return {
		containerRef: controller.containerRef,
		isFarFromBottom,
		hasNewActivity,
		scrollToBottom: controller.scrollToBottom,
		snapToBottom: controller.snapToBottom,
	};
};
