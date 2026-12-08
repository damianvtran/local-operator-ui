/**
 * Pure, DOM-light helpers for the unified `RightCanvasTabStrip` (`redesign-spec.md` §4.3).
 *
 * Kept separate from the React strip component so unit tests can import and
 * exercise pointer-close width locking and browser-tab id extraction without
 * bundling React, Radix, or the full i18n catalogues.
 */

import type { RightCanvasTab } from "@shared/store/canvas-store";

/**
 * Snapshot current rendered tab widths (`px`) keyed by tab id for pointer-close
 * width locking so rapid consecutive closes keep `×` stationary under the cursor.
 */
export function captureTabWidthLock(
	elements: ReadonlyMap<string, Pick<HTMLElement, "getBoundingClientRect">>,
): Record<string, number> {
	const locked: Record<string, number> = {};
	for (const [id, el] of elements) {
		const width = Math.round(el.getBoundingClientRect().width);
		if (width > 0) {
			locked[id] = width;
		}
	}
	return locked;
}

/** Collect numeric live browser tab ids from any set of unified canvas tabs. */
export function browserTabIdsFromCanvasTabs(
	tabs: readonly RightCanvasTab[],
): number[] {
	const ids: number[] = [];
	for (const tab of tabs) {
		if (tab.kind !== "browser" || tab.browserTabId === null) continue;
		const parsed = Number(tab.browserTabId);
		if (Number.isSafeInteger(parsed) && parsed > 0) {
			ids.push(parsed);
		}
	}
	return ids;
}
