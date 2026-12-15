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
