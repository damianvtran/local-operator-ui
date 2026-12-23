import { cn } from "@shared/lib/utils";
import { LoaderCircle } from "lucide-react";
import { type FC, useLayoutEffect, useRef } from "react";

/**
 * `LoaderCircle`, turning, for marks that stay on screen while work runs.
 *
 * THE ROTATION IS ON THE SPAN AND NOT ON THE SVG, and that is the whole reason
 * this exists. Chromium composites a transform animation on an HTML box, but
 * refuses one on an `<svg>` whenever the effective zoom is not 1 - which is every
 * Retina display (trace: `compositeFailed` 1024, "transform-related property
 * cannot be accelerated on target"). A refused animation repaints the document
 * from the main thread on every display refresh: 27 busy sidebar rows held the
 * renderer at 35% of a core, against 7% with the span turning instead.
 *
 * EVERY MARK SHARES ONE PHASE. The rotation is stepped at 60 a second
 * (`--animate-spin`), and marks started at different moments would step on
 * different refreshes and put the 120Hz panel's full frame rate back.
 *
 * Takes the props a lucide icon is given at a status mark, so it can stand in for
 * one in an icon table.
 */
export const SpinningLoader: FC<{
	className?: string;
	"aria-hidden"?: boolean | "true" | "false";
}> = ({ className, "aria-hidden": ariaHidden }) => {
	const ref = useRef<HTMLSpanElement>(null);
	useLayoutEffect(() => {
		// `getAnimations` is absent outside a browser engine (jsdom). A mark mounted
		// in a resting window is left alone: a start time would set it turning.
		for (const animation of ref.current?.getAnimations?.() ?? [])
			if (animation.playState === "running") animation.startTime = 0;
	}, []);
	return (
		<span
			ref={ref}
			aria-hidden={ariaHidden}
			className={cn(
				"inline-flex size-4 shrink-0 motion-safe:animate-spin",
				className,
			)}
		>
			<LoaderCircle className="size-full" />
		</span>
	);
};

SpinningLoader.displayName = "SpinningLoader";
