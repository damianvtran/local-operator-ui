import { cn } from "@shared/lib/utils";
import { HoverCard as HoverCardPrimitive } from "radix-ui";
import {
	type ComponentPropsWithoutRef,
	type ElementRef,
	forwardRef,
} from "react";

/**
 * HoverCard.
 *
 * Non-modal floating preview card anchored to an inline trigger (such as an
 * inline PR/MR pill). Follows the shared floating-panel contract
 * (`docs/branding.md` § 2): `bg-elevated` plus the one `shadow-overlay`, no
 * perimeter border, no arrow, and no entrance/exit animation (see the note at
 * the top of `tooltip.tsx` on why opacity-0 keyframes can strand an overlay
 * invisible).
 *
 * Deliberately does NOT call `useMeasuredBrowserViewPanel`: per
 * `browser-view-policy.ts`, `"hover-card"` is `"never"` — a transient inline
 * preview must never hide or resize an embedded browser view.
 */

export type HoverCardProps = ComponentPropsWithoutRef<
	typeof HoverCardPrimitive.Root
>;

export const HoverCard = ({
	openDelay = 250,
	closeDelay = 180,
	...props
}: HoverCardProps) => (
	<HoverCardPrimitive.Root
		openDelay={openDelay}
		closeDelay={closeDelay}
		{...props}
	/>
);
HoverCard.displayName = "HoverCard";

export const HoverCardTrigger = HoverCardPrimitive.Trigger;
export const HoverCardPortal = HoverCardPrimitive.Portal;

export type HoverCardContentProps = ComponentPropsWithoutRef<
	typeof HoverCardPrimitive.Content
>;

export const HoverCardContent = forwardRef<
	ElementRef<typeof HoverCardPrimitive.Content>,
	HoverCardContentProps
>(
	(
		{
			className,
			side = "top",
			align = "start",
			sideOffset = 6,
			collisionPadding = 12,
			avoidCollisions = true,
			...props
		},
		ref,
	) => (
		<HoverCardPrimitive.Portal>
			<HoverCardPrimitive.Content
				ref={ref}
				/*
				 * Not a drag surface; a hover card anchored near the top of the window
				 * paints over the titlebar strip and its link/copy controls must stay
				 * clickable there (`overlay-drag-zones.test.mjs`).
				 */
				data-titlebar-no-drag=""
				data-glass-overlay=""
				data-lo-floating=""
				side={side}
				align={align}
				sideOffset={sideOffset}
				collisionPadding={collisionPadding}
				avoidCollisions={avoidCollisions}
				className={cn(
					"z-50 w-[23rem] max-w-[min(24rem,calc(100vw-2rem))] rounded-md bg-elevated p-3",
					// No border and no entrance animation: floating panels separate by
					// `elevated` ground + `shadow-overlay` (`docs/branding.md` § 2).
					"text-body-sm text-ink shadow-overlay outline-none",
					className,
				)}
				{...props}
			/>
		</HoverCardPrimitive.Portal>
	),
);
HoverCardContent.displayName = "HoverCardContent";
