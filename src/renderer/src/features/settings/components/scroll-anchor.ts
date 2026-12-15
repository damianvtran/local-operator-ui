/**
 * Scroll-anchoring helpers for Appearance controls that mutate global
 * typography (`FontSizeSetting`, `FontFamilySetting`).
 *
 * Pinning the interacted element's viewport `top` across a reflow prevents
 * content above the control from pushing the active slider or radio card away
 * from the pointer when text metrics change.
 */

export type ScrollAnchorSnapshot = {
	element: HTMLElement;
	scroller: HTMLElement;
	beforeTop: number;
	startScrollTop: number;
};

/**
 * Find the nearest vertically scrollable ancestor so live typography changes
 * can compensate `scrollTop` and pin the active control under the pointer.
 */
export function findScrollableAncestor(
	element: HTMLElement | null,
): HTMLElement | null {
	let node = element?.parentElement ?? null;
	while (node) {
		if (typeof getComputedStyle === "function") {
			const overflowY = getComputedStyle(node).overflowY;
			if (
				overflowY === "auto" ||
				overflowY === "scroll" ||
				overflowY === "overlay"
			) {
				return node;
			}
		}
		node = node.parentElement;
	}
	return null;
}

/**
 * Capture an element's current viewport top inside its nearest scroll container
 * prior to a typography mutation.
 */
export function captureScrollAnchor(
	element: HTMLElement | null,
): ScrollAnchorSnapshot | null {
	if (!element) return null;
	const scroller = findScrollableAncestor(element);
	if (!scroller) return null;
	return {
		element,
		scroller,
		beforeTop: element.getBoundingClientRect().top,
		startScrollTop: scroller.scrollTop,
	};
}

/**
 * Compensate the captured scroll container so the anchored element stays at the
 * same viewport `top`. Returns `true` when a non-zero shift was compensated.
 *
 * Checks overflow at restore time so the non-overflowing -> overflowing
 * transition (e.g. scaling up or switching to a taller face) is anchored too.
 */
export function restoreScrollAnchor(
	snapshot: ScrollAnchorSnapshot | null,
): boolean {
	if (!snapshot) return false;
	const { element, scroller, beforeTop, startScrollTop } = snapshot;
	if (!element.isConnected || !scroller.isConnected) return false;
	if (scroller.scrollTop !== startScrollTop) return false;
	if (scroller.scrollHeight <= scroller.clientHeight) return false;
	const afterTop = element.getBoundingClientRect().top;
	const delta = afterTop - beforeTop;
	if (delta === 0) return false;
	scroller.scrollTop += delta;
	return true;
}

export type ScrollAnchorFonts = {
	readonly ready?: Promise<unknown>;
};

export type ScheduleScrollAnchorOptions = {
	/** Optional override for `document.fonts` (used in unit tests). */
	fonts?: ScrollAnchorFonts | null;
	/** Return `true` when a newer selection or unmount supersedes this pass. */
	isStale?: () => boolean;
};

/**
 * Restore `snapshot` across both synchronous/microtask layout and an async
 * bundled webfont decode (`document.fonts.ready`).
 *
 * Cold `.woff2` faces finish decoding after the initial `queueMicrotask` flush
 * and can shift text above the picker by a few pixels. A guarded second pass
 * compensates that late drift while cancelling immediately if the user scrolls
 * manually, another selection supersedes this one, or the caller unmounts.
 *
 * Returns an idempotent cancel function that tears down the `scroll` listener.
 */
export function scheduleScrollAnchorRestore(
	snapshot: ScrollAnchorSnapshot | null,
	options?: ScheduleScrollAnchorOptions,
): () => void {
	if (!snapshot) return () => {};
	const { element, scroller, beforeTop } = snapshot;
	let cancelled = false;
	let expectedScrollTop = snapshot.startScrollTop;

	const cancel = () => {
		if (cancelled) return;
		cancelled = true;
		scroller.removeEventListener?.("scroll", onScroll);
	};

	const isActive = () =>
		!cancelled &&
		!options?.isStale?.() &&
		element.isConnected &&
		scroller.isConnected &&
		scroller.scrollTop === expectedScrollTop;

	const onScroll = () => {
		if (scroller.scrollTop !== expectedScrollTop) {
			cancel();
		}
	};

	const applyRestore = (): boolean => {
		if (!isActive()) {
			cancel();
			return false;
		}
		if (scroller.scrollHeight <= scroller.clientHeight) return false;
		const afterTop = element.getBoundingClientRect().top;
		const delta = afterTop - beforeTop;
		if (delta === 0) return false;
		scroller.scrollTop += delta;
		// Read back the clamped/rounded position the browser applied so the async
		// `scroll` event caused by our own write never cancels the font-ready pass.
		expectedScrollTop = scroller.scrollTop;
		return true;
	};

	scroller.addEventListener?.("scroll", onScroll, { passive: true });
	const restoredSync = applyRestore();

	queueMicrotask(() => {
		if (!isActive()) {
			cancel();
			return;
		}
		if (!restoredSync) {
			applyRestore();
		}
		// Read `fonts.ready` AFTER layout has observed the updated `--font-sans`
		// so Chromium hands back the pending promise for any cold WOFF2 decode.
		const fonts =
			options?.fonts !== undefined
				? options.fonts
				: typeof document !== "undefined"
					? document.fonts
					: null;
		const ready = fonts?.ready;
		if (!ready) {
			cancel();
			return;
		}
		void ready.then(
			() => {
				if (isActive()) {
					applyRestore();
				}
				cancel();
			},
			() => {
				cancel();
			},
		);
	});

	return cancel;
}

/**
 * Run `mutate` while pinning `element`'s vertical viewport offset inside its
 * nearest scrollable ancestor. Returns `true` if a shift was compensated
 * synchronously.
 */
export function anchorElementInScroller(
	element: HTMLElement | null,
	mutate: () => void,
): boolean {
	const snapshot = captureScrollAnchor(element);
	mutate();
	return restoreScrollAnchor(snapshot);
}
