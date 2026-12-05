import { type RefObject, useLayoutEffect, useRef, useState } from "react";

export function useIsSmallChatView(
	container: RefObject<HTMLDivElement | null>,
	initialIsSmallView = false,
) {
	const [isSmallView, setIsSmallView] = useState(initialIsSmallView);
	const isSmallViewRef = useRef(initialIsSmallView);
	isSmallViewRef.current = isSmallView;

	// The shelf and transcript share this mode. Waiting for the first resize
	// delivery would let a freshly switched, narrow chat paint in regular mode.
	useLayoutEffect(() => {
		const element = container.current;
		if (!element) return;

		const update = (width: number) => {
			if (width <= 0) return;
			const next = width < 550;
			if (next === isSmallViewRef.current) return;
			isSmallViewRef.current = next;
			setIsSmallView(next);
		};
		const width = element.getBoundingClientRect().width;
		if (width > 0) {
			// The column is borderless and overflow-hidden. Remove its optional
			// docking inset to match the observer's fractional content-box width.
			const { paddingLeft, paddingRight } = window.getComputedStyle(element);
			update(
				width -
					(Number.parseFloat(paddingLeft) || 0) -
					(Number.parseFloat(paddingRight) || 0),
			);
		}

		const observer = new ResizeObserver(([entry]) => {
			if (entry) update(entry.contentRect.width);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [container]);

	return isSmallView;
}
