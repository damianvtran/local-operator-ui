import { releaseTailPin } from "@shared/hooks/scroll-to-tail";

/**
 * Keep the clicked receipt and the beginning of its diff together when a
 * disclosure opens, without chasing the bottom of a wrapped (possibly enormous)
 * first line. A long path or a very short viewport can leave no room for both:
 * the caller then prioritizes the diff itself.
 */
export function revealDiffReceipt(
	scroller: HTMLElement,
	start: HTMLElement,
): boolean {
	const receipt = start.closest("[data-calm-receipt]");
	if (!receipt) return false;
	const bounds = scroller.getBoundingClientRect();
	const header = receipt.getBoundingClientRect().top;
	const lineHeight =
		Number.parseFloat(
			start.ownerDocument.defaultView?.getComputedStyle(start).lineHeight ?? "",
		) || 0;
	const first = start.getBoundingClientRect().top + lineHeight;
	if (first - header > bounds.height) return false;
	if (header < bounds.top || first > bounds.top + bounds.height)
		scroller.scrollTop += header - bounds.top;
	return true;
}

/** Existing pager settle window and loading bound; arrival re-arms the hold. */
const ANCHOR_SETTLE_MS = 500;
const ANCHOR_LOADING_MS = 10_000;

/**
 * One layout-effect correction is not enough for either inline or archived
 * diffs. The transcript's own reader hold (use-scroll-paging's correctAnchor)
 * runs AFTER the child's layout effects and again on content resize. In the
 * original pager repro it pulled the first row back up 336px. Recheck before
 * paint while the new extent settles, yielding immediately to reader input.
 */
export function holdDiffAnchor(
	root: HTMLElement | null,
	place: (scroller: HTMLElement) => void,
	{
		loading = false,
		onRelease,
	}: { loading?: boolean; onRelease?: () => void } = {},
): (() => void) | undefined {
	const scroller = root?.closest<HTMLElement>("[data-lo-canonical-transcript]");
	if (!root || !scroller) return;
	releaseTailPin(scroller);
	place(scroller);
	const until =
		performance.now() + (loading ? ANCHOR_LOADING_MS : ANCHOR_SETTLE_MS);
	const observer =
		typeof ResizeObserver === "undefined"
			? null
			: new ResizeObserver(() => {
					if (performance.now() < until) place(scroller);
				});
	observer?.observe(
		scroller.querySelector("[data-lo-transcript-content]") ?? scroller,
	);
	observer?.observe(root);
	const input = ["wheel", "pointerdown", "keydown", "touchstart"] as const;
	let frame = 0;
	const stop = () => {
		if (frame) cancelAnimationFrame(frame);
		observer?.disconnect();
		for (const type of input)
			scroller.removeEventListener(type, release, { capture: true });
	};
	const release = () => {
		onRelease?.();
		stop();
	};
	const tick = () => {
		frame = 0;
		if (performance.now() >= until) {
			// Even a late response must respect scrolling during loading.
			if (!loading) stop();
			return;
		}
		place(scroller);
		frame = requestAnimationFrame(tick);
	};
	for (const type of input)
		scroller.addEventListener(type, release, { capture: true, passive: true });
	frame = requestAnimationFrame(tick);
	return stop;
}
