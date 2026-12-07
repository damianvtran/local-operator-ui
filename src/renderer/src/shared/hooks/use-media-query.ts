import { useCallback, useSyncExternalStore } from "react";

/**
 * Subscribes to a CSS media query and re-renders when it changes.
 *
 * ## Why this exists at all
 *
 * Layout that only changes appearance belongs in a Tailwind variant, not in
 * JavaScript. This is for the narrower case where a breakpoint changes what is
 * *rendered*: a rail that drops its labels below a width has to grow tooltips
 * at the same width, and a tooltip is a portalled subtree rather than a style.
 * Rendering one and hiding it with `lg:hidden` would leave every row mounting
 * an overlay that can never be seen.
 *
 * A component using this owes the reader a comment naming the Tailwind class
 * that carries the same breakpoint, because the two have to move together and
 * nothing enforces it.
 *
 * ## Why `useSyncExternalStore`
 *
 * `MediaQueryList` is exactly an external store: it has a subscribe method and
 * a synchronously readable value. The `useState` + `useEffect` shape of this
 * hook reads the query one commit late, which paints one frame of the wrong
 * layout on mount and on every crossing.
 *
 * @param query a media query string, e.g. `"(min-width: 1024px)"`
 * @returns whether the query currently matches
 */
type CachedMediaQuery = {
	list: MediaQueryList;
	matches: boolean;
	listeners: Set<() => void>;
	onChange: () => void;
	attached: boolean;
};

// Cache one MediaQueryList and one ref-counted "change" listener per query so
// dozens of rendered rows sharing a breakpoint do not invoke `matchMedia` on
// every render or attach duplicate listeners. Reset automatically if
// `window.matchMedia` identity changes across JSDOM/unit tests.
let boundMatchMedia: typeof window.matchMedia | null = null;
const mediaQueryCache = new Map<string, CachedMediaQuery>();

function detachAllMediaQueries(): void {
	for (const entry of mediaQueryCache.values()) {
		if (entry.attached) {
			entry.list.removeEventListener("change", entry.onChange);
			entry.attached = false;
		}
		entry.listeners.clear();
	}
	mediaQueryCache.clear();
}

function getCachedMediaQuery(query: string): CachedMediaQuery {
	const currentMatchMedia = window.matchMedia;
	if (currentMatchMedia !== boundMatchMedia) {
		detachAllMediaQueries();
		boundMatchMedia = currentMatchMedia;
	}
	const existing = mediaQueryCache.get(query);
	if (existing) {
		// While unsubscribed, no "change" listener is attached to refresh `matches`.
		if (!existing.attached) {
			existing.matches = existing.list.matches;
		}
		return existing;
	}
	const list = currentMatchMedia.call(window, query);
	const entry: CachedMediaQuery = {
		list,
		matches: list.matches,
		listeners: new Set(),
		attached: false,
		onChange: () => {
			const next = entry.list.matches;
			if (next === entry.matches) return;
			entry.matches = next;
			for (const listener of entry.listeners) {
				listener();
			}
		},
	};
	mediaQueryCache.set(query, entry);
	return entry;
}

const getServerSnapshot = () => false;

export const useMediaQuery = (query: string): boolean => {
	/* Memoised on the query: `useSyncExternalStore` tears down and re-runs the
	   subscription whenever this identity changes, which without the callback
	   is every single render. */
	const subscribe = useCallback(
		(onChange: () => void) => {
			const entry = getCachedMediaQuery(query);
			entry.listeners.add(onChange);
			if (!entry.attached) {
				entry.list.addEventListener("change", entry.onChange);
				entry.attached = true;
				entry.matches = entry.list.matches;
			}
			return () => {
				entry.listeners.delete(onChange);
				if (entry.listeners.size === 0) {
					if (entry.attached) {
						entry.list.removeEventListener("change", entry.onChange);
						entry.attached = false;
					}
					// Evict unreferenced entries so sequential mounts/tests that mutate
					// a shared `window.matchMedia` mock never read a stale list.
					if (mediaQueryCache.get(query) === entry) {
						mediaQueryCache.delete(query);
					}
				}
			};
		},
		[query],
	);

	const getSnapshot = useCallback(
		() => getCachedMediaQuery(query).matches,
		[query],
	);

	return useSyncExternalStore(
		subscribe,
		getSnapshot,
		/* Server snapshot. Electron never renders this on a server, but
		   Storybook's docs pages and any future SSR would, and the hook must
		   not throw on a missing `window`. */
		getServerSnapshot,
	);
};
