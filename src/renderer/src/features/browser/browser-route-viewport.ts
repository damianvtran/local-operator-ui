import type { ContentRect } from "./hooks/use-browser-chrome";

/** Signed 32-bit integer ceiling matching Electron's `WebContentsView.setBorderRadius`. */
const DIP_INT32_MAX = 2 ** 31 - 1;
const FRAME_RADIUS_FALLBACK = 10;

/**
 * Resolve the enclosing `[data-workspace-frame]` corner radius in integer DIPs,
 * or `0` when the browser host is mounted outside a workspace frame.
 *
 * Gating on actual `[data-workspace-frame]` containment rather than `isRoutePage`
 * or `glassSurface` guarantees that narrow overlay Side Canvas sheets — which
 * still mount inside `<WorkspaceFrame variant="chat">` with `glassSurface = false`
 * — clip their live `WebContentsView` corners cleanly inside the 10px frame
 * instead of protruding past the bottom-right corner.
 */
export function resolveFrameBorderRadius(element: HTMLElement | null): number {
	const frame =
		element?.closest?.<HTMLElement>("[data-workspace-frame]") ?? null;
	if (!frame) return 0;
	if (
		typeof window === "undefined" ||
		typeof window.getComputedStyle !== "function"
	) {
		return FRAME_RADIUS_FALLBACK;
	}
	const style = window.getComputedStyle(frame);
	const customVar = Number.parseFloat(
		style.getPropertyValue("--workspace-frame-radius"),
	);
	if (Number.isFinite(customVar) && customVar >= 0) {
		return Math.min(DIP_INT32_MAX, Math.round(customVar));
	}
	const corner = Number.parseFloat(style.borderTopLeftRadius);
	if (Number.isFinite(corner) && corner > 0) {
		return Math.min(DIP_INT32_MAX, Math.round(corner));
	}
	return FRAME_RADIUS_FALLBACK;
}

/** Measure the DOM host and preserve inward containment when rounding to
 * Electron's integer DIPs; withdraw the native view if no box remains.
 * Forward a positive `borderRadius` so Electron clips `WebContentsView`
 * natively to match `--workspace-frame-radius` without a DOM padding moat. */
export function measureBrowserRouteRect(
	element: HTMLElement,
	borderRadius?: number,
): ContentRect | null {
	const rect = element.getBoundingClientRect();
	const x = Math.ceil(rect.left);
	const y = Math.ceil(rect.top);
	const width = Math.floor(rect.right) - x;
	const height = Math.floor(rect.bottom) - y;
	if (width <= 0 || height <= 0) return null;
	const roundedRadius =
		typeof borderRadius === "number" &&
		Number.isFinite(borderRadius) &&
		borderRadius > 0
			? Math.min(DIP_INT32_MAX, Math.round(borderRadius))
			: 0;
	return roundedRadius > 0
		? { x, y, width, height, borderRadius: roundedRadius }
		: { x, y, width, height };
}

/** ResizeObserver cannot see a position-only change (e.g. a rail moving while
 * the content box keeps its size). Sample the mounted route once per animation
 * frame, but only send changed integer bounds or clip radius; unchanged
 * layouts do no IPC. */
export function trackBrowserRouteRect(
	read: () => ContentRect | null,
	report: (rect: ContentRect | null) => void,
): () => void {
	let last: ContentRect | null | undefined;
	const sample = () => {
		const next = read();
		if (
			last === undefined ||
			(last === null) !== (next === null) ||
			(last !== null &&
				next !== null &&
				(last.x !== next.x ||
					last.y !== next.y ||
					last.width !== next.width ||
					last.height !== next.height ||
					(last.borderRadius ?? 0) !== (next.borderRadius ?? 0)))
		) {
			last = next;
			report(next);
		}
	};
	let frame: number;
	const tick = () => {
		sample();
		frame = requestAnimationFrame(tick);
	};
	tick();
	return () => {
		cancelAnimationFrame(frame);
		// Null bypasses the transport's coalescer and cancels pending delivery.
		report(null);
	};
}
