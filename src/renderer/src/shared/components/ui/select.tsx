import { useMeasuredBrowserViewPanel } from "@shared/browser-view-policy";
import { composeRefs } from "@shared/lib/compose-refs";
import { cn } from "@shared/lib/utils";
import { type VariantProps, cva } from "class-variance-authority";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { Select as SelectPrimitive } from "radix-ui";
import {
	type ComponentPropsWithoutRef,
	type ElementRef,
	forwardRef,
	useMemo,
} from "react";

/**
 * Select.
 *
 * The trigger is deliberately identical to `Input` — same height, same
 * `border-control` edge, same `surface` fill — because a select and a text
 * field are the same kind of thing to the person filling in the form, and a
 * form where the two controls disagree about their own height is the most
 * common way a settings screen looks unfinished.
 *
 * `selectSize` mirrors `Input`'s `inputSize` step for step, and exists
 * because the four onboarding forms were each hand-writing `h-9.5 text-body`
 * onto the trigger to reach the large size. Four call sites reproducing the
 * same two utilities is the shape of a missing variant, and the moment the
 * ramp moves they all go stale silently.
 *
 * The panel matches `DropdownMenu`: `elevated`, one shadow, `accent-wash`
 * highlight. Two overlay panels that look different is a bug, not a choice.
 */

const selectTriggerVariants = cva(
	[
		"flex w-full items-center justify-between gap-2 rounded-sm",
		"border border-control bg-surface text-ink",
		"transition-colors duration-fast ease-out-quart",
		"[&>span]:truncate",
		// Scoped away from the disabled state for the same reason as the
		// checked colours in `checkbox.tsx`: Tailwind emits `data-[disabled]:*`
		// first, so an unscoped placeholder rule wins over it and a disabled
		// select keeps live placeholder ink.
		"data-[placeholder]:not-data-[disabled]:text-ink-dim",
		"aria-invalid:border-danger",
		"data-[disabled]:border-hairline data-[disabled]:bg-sunken data-[disabled]:text-ink-disabled",
	],
	{
		variants: {
			selectSize: {
				sm: "min-h-7 px-2 py-1 text-meta focus-visible:outline-offset-1!",
				md: "min-h-8 px-3 py-1 text-body-sm",
				lg: "min-h-9 px-3 py-1.5 text-body",
			},
		},
		defaultVariants: { selectSize: "md" },
	},
);

export const Select = SelectPrimitive.Root;
export const SelectGroup = SelectPrimitive.Group;
export const SelectValue = SelectPrimitive.Value;

export const SelectTrigger = forwardRef<
	ElementRef<typeof SelectPrimitive.Trigger>,
	ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger> &
		VariantProps<typeof selectTriggerVariants>
>(({ className, children, selectSize, ...props }, ref) => (
	<SelectPrimitive.Trigger
		ref={ref}
		className={cn(selectTriggerVariants({ selectSize }), className)}
		{...props}
	>
		{children}
		<SelectPrimitive.Icon asChild>
			<ChevronDown
				className="size-4 shrink-0 text-ink-dim"
				aria-hidden="true"
			/>
		</SelectPrimitive.Icon>
	</SelectPrimitive.Trigger>
));
SelectTrigger.displayName = "SelectTrigger";

/*
 * The scroll affordances keep an EXPLICIT pointer: Radix renders both as
 * aria-hidden divs (no button tag, no role), so the base layer's semantic
 * selector list cannot reach them - and the vendored shadcn class this file
 * shipped, `cursor-default`, left a hover-to-autoscroll click target reading
 * as inert. A cursor a shared rule cannot give belongs where the element is
 * built. (Dormant in today's selects: the scroll buttons only mount when a
 * select's content overflows, and the largest in-tree list is ~8 items.)
 */
const SelectScrollUpButton = forwardRef<
	ElementRef<typeof SelectPrimitive.ScrollUpButton>,
	ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollUpButton>
>(({ className, ...props }, ref) => (
	<SelectPrimitive.ScrollUpButton
		ref={ref}
		className={cn(
			"flex cursor-pointer items-center justify-center py-1 text-ink-dim",
			className,
		)}
		{...props}
	>
		<ChevronUp className="size-4" aria-hidden="true" />
	</SelectPrimitive.ScrollUpButton>
));
SelectScrollUpButton.displayName = "SelectScrollUpButton";

const SelectScrollDownButton = forwardRef<
	ElementRef<typeof SelectPrimitive.ScrollDownButton>,
	ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollDownButton>
>(({ className, ...props }, ref) => (
	<SelectPrimitive.ScrollDownButton
		ref={ref}
		className={cn(
			"flex cursor-pointer items-center justify-center py-1 text-ink-dim",
			className,
		)}
		{...props}
	>
		<ChevronDown className="size-4" aria-hidden="true" />
	</SelectPrimitive.ScrollDownButton>
));
SelectScrollDownButton.displayName = "SelectScrollDownButton";

export const SelectContent = forwardRef<
	ElementRef<typeof SelectPrimitive.Content>,
	ComponentPropsWithoutRef<typeof SelectPrimitive.Content>
>(({ className, children, position = "popper", ...props }, ref) => {
	// A select's list is a measured pause: it is a DOM panel over the content area,
	// so the native view must yield only where the list actually reaches it.
	const panelRef = useMeasuredBrowserViewPanel<HTMLDivElement>("select");
	const composedRef = useMemo(
		() => composeRefs(ref, panelRef),
		[ref, panelRef],
	);
	return (
		<SelectPrimitive.Portal>
			<SelectPrimitive.Content
				ref={composedRef}
				/*
				 * Not a drag surface; see the marker's note in `dialog.tsx` and the rule it is
				 * read by in `styles/index.css`. A select opened near the top of the window
				 * can flip its list over the chrome strip, and every row in it is a control.
				 */
				data-titlebar-no-drag=""
				data-glass-overlay=""
				data-lo-floating=""
				position={position}
				className={cn(
					"relative z-50 max-h-96 min-w-32 overflow-hidden rounded-md",
					// No entrance animation; see the note at the top of `tooltip.tsx`.
					"bg-elevated shadow-overlay",
					position === "popper" &&
						"data-[side=bottom]:mt-1.5 data-[side=top]:mb-1.5",
					className,
				)}
				{...props}
			>
				<SelectScrollUpButton />
				<SelectPrimitive.Viewport
					className={cn(
						"p-1",
						// Match the trigger's width so the panel does not jump narrower
						// than the control that opened it. Height is left to content.
						position === "popper" &&
							"w-full min-w-(--radix-select-trigger-width)",
					)}
				>
					{children}
				</SelectPrimitive.Viewport>
				<SelectScrollDownButton />
			</SelectPrimitive.Content>
		</SelectPrimitive.Portal>
	);
});
SelectContent.displayName = "SelectContent";

export const SelectLabel = forwardRef<
	ElementRef<typeof SelectPrimitive.Label>,
	ComponentPropsWithoutRef<typeof SelectPrimitive.Label>
>(({ className, ...props }, ref) => (
	<SelectPrimitive.Label
		ref={ref}
		className={cn("px-2 py-1.5 ps-8 text-meta text-ink-dim", className)}
		{...props}
	/>
));
SelectLabel.displayName = "SelectLabel";

export const SelectItem = forwardRef<
	ElementRef<typeof SelectPrimitive.Item>,
	ComponentPropsWithoutRef<typeof SelectPrimitive.Item>
>(({ className, children, ...props }, ref) => (
	<SelectPrimitive.Item
		ref={ref}
		className={cn(
			"relative flex w-full select-none items-center gap-2 rounded-sm py-1.5 pe-2 ps-8",
			"text-body-sm text-ink transition-colors duration-fast",
			"data-[highlighted]:bg-accent-wash",
			"data-[disabled]:pointer-events-none data-[disabled]:text-ink-disabled",
			className,
		)}
		{...props}
	>
		<span className="absolute start-2 flex size-4 items-center justify-center">
			<SelectPrimitive.ItemIndicator>
				<Check className="size-4 text-accent" aria-hidden="true" />
			</SelectPrimitive.ItemIndicator>
		</span>
		<SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
	</SelectPrimitive.Item>
));
SelectItem.displayName = "SelectItem";

export const SelectSeparator = forwardRef<
	ElementRef<typeof SelectPrimitive.Separator>,
	ComponentPropsWithoutRef<typeof SelectPrimitive.Separator>
>(({ className, ...props }, ref) => (
	<SelectPrimitive.Separator
		ref={ref}
		/*
		 * INSET, NOT FULL-BLEED (2026-11-06). Same change, same reason as
		 * `DropdownMenuSeparator`: `-mx-1` overshot the panel's `p-1` content box and ran
		 * the rule to the panel's edge, which built a box with the stroke the panel no
		 * longer has. `mx-2` lands it 12px in, aligned with the item labels, and the
		 * colour is the same `divider-inset` so the two rules cannot drift apart.
		 */
		className={cn("mx-2 my-1 h-px divider-inset", className)}
		{...props}
	/>
));
SelectSeparator.displayName = "SelectSeparator";

export { SelectScrollUpButton, SelectScrollDownButton };
