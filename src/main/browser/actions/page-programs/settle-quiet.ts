/**
 * The page half of the post-action settle (`actions/action-settle.ts`): resolve
 * once the top document's DOM has gone `quietMs` without a mutation, or
 * `budgetMs` after the call, whichever comes first.
 *
 * WHY IN THE PAGE AND NOT POLLED FROM THE HOST: quiet is a property of time
 * between mutations, and a host that samples a counter over IPC measures its own
 * round trips instead (one isolated-world evaluation took 200-350 ms on a page
 * that was still hydrating, measured on react.dev). One awaited call, timed by
 * the page's own clock, costs a single round trip and wakes the host exactly
 * when the answer exists.
 *
 * WHAT IT SEES. The top document's light DOM: child lists, attributes and text.
 * It runs in the host's isolated world, so the page cannot reach the observer or
 * its timers. It does NOT see inside shadow roots or child frames; the host's
 * request and navigation signals cover what those miss, and the host's own cap
 * bounds the rest.
 *
 * THE HOST'S OWN OVERLAY IS NOT PAGE ACTIVITY. The agent pointer
 * (`presence.ts`) lives in a closed shadow root, so its click burst is invisible
 * here by construction; the one thing that does reach the light DOM is its empty
 * host node being attached to (or put back on) `<html>`. Those records are
 * skipped, or a watched tab would never be quiet while the pointer arrives.
 *
 * IT ALWAYS ENDS. The budget timer disconnects the observer even when the host
 * stopped listening (a navigation ended its wait first), so nothing outlives the
 * command by more than `budgetMs`.
 *
 * Travels as source for the bytecode reason `select-page.ts` gives; the constant
 * is `SETTLE_QUIET_PAGE_SOURCE` in `page-programs.gen.ts`.
 */
export function settleQuietPage(
	quietMs: number,
	budgetMs: number,
): Promise<{ quiet: boolean; mutations: number }> {
	return new Promise((resolve) => {
		let mutations = 0;
		let quietTimer: ReturnType<typeof setTimeout> | null = null;
		/** The agent pointer's host node: an empty, `aria-hidden` manual popover
		 * that is (or was) a child of `<html>`. */
		const overlay = (node: Node): boolean =>
			node.nodeType === 1 &&
			(node as Element).getAttribute("aria-hidden") === "true" &&
			(node as Element).getAttribute("popover") === "manual" &&
			node.childNodes.length === 0;
		const own = (record: MutationRecord): boolean => {
			if (record.type === "attributes") return overlay(record.target);
			if (record.type !== "childList") return false;
			if (record.target !== document.documentElement) return false;
			for (const node of Array.from(record.addedNodes))
				if (!overlay(node)) return false;
			for (const node of Array.from(record.removedNodes))
				if (!overlay(node)) return false;
			return true;
		};
		const finish = (quiet: boolean): void => {
			observer.disconnect();
			if (quietTimer !== null) clearTimeout(quietTimer);
			clearTimeout(budgetTimer);
			resolve({ quiet, mutations });
		};
		const rearm = (): void => {
			if (quietTimer !== null) clearTimeout(quietTimer);
			quietTimer = setTimeout(() => finish(true), quietMs);
		};
		const observer = new MutationObserver((records) => {
			let page = 0;
			for (const record of records) if (!own(record)) page += 1;
			if (page === 0) return;
			mutations += page;
			rearm();
		});
		const budgetTimer = setTimeout(() => finish(false), budgetMs);
		observer.observe(document, {
			subtree: true,
			childList: true,
			attributes: true,
			characterData: true,
		});
		rearm();
	});
}
