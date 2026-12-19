import { cn } from "@shared/lib/utils";
import type { ReactNode } from "react";

const labelStyle = "min-w-0 flex-1 truncate font-normal text-ink-dim text-meta";

export function SidebarSectionHeading({
	label,
	action,
	disclosure,
	sticky = true,
	tone,
}: {
	label: string;
	action?: ReactNode;
	disclosure?: {
		key: string;
		open: boolean;
		toggle: () => void;
		glyph: ReactNode;
	};
	/** Stick to the top of the sidebar scroller while its section scrolls. */
	sticky?: boolean;
	/**
	 * A colour for the label (Colourful sidebar). Absent draws today's `ink-dim`: no
	 * `style` attribute is emitted, so a heading without a tone is byte-identical.
	 */
	tone?: string;
}) {
	const toneStyle = tone ? { style: { color: tone } } : {};
	return (
		<div
			data-sidebar-section-heading=""
			{...(sticky ? { "data-sidebar-sticky-heading": "" } : {})}
			{...(sticky && action ? { "data-sidebar-heading-has-action": "" } : {})}
			className={cn(
				/*
				 * `-mx-1 px-3` (with no `w-full`) extends across the scroller's 4px
				 * side gutters so scrolled rows never peek past either edge while
				 * preserving the exact 12px text lead and `@container/chatheading`
				 * content-box width. `isolate` confines the `-z-10` glass backdrop
				 * behind heading text and controls.
				 */
				sticky
					? "sticky top-0 z-20 -mx-1 flex h-6 min-w-0 items-center gap-1 px-3 isolate"
					: "flex h-6 min-w-0 items-center gap-1 px-2",
				action && "@container/chatheading",
			)}
		>
			{sticky && (
				<span
					aria-hidden="true"
					data-sidebar-sticky-backdrop=""
					className="pointer-events-none absolute inset-0 -z-10 rounded-sm"
				/>
			)}
			{disclosure ? (
				<h3 className="min-w-0 flex-1">
					<button
						type="button"
						data-chat-row
						data-chat-section={disclosure.key}
						aria-expanded={disclosure.open}
						onClick={disclosure.toggle}
						className="flex h-6 w-full min-w-0 items-center gap-1 rounded-sm text-start focus-visible:-outline-offset-2!"
					>
						<span className={labelStyle} {...toneStyle}>
							{label}
						</span>
						{disclosure.glyph}
					</button>
				</h3>
			) : (
				<h3 className={labelStyle} {...toneStyle}>
					{label}
				</h3>
			)}
			{action}
		</div>
	);
}
