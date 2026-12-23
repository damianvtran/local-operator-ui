import { AttentionBadge } from "@shared/components/ui/attention-badge";
import { t } from "@shared/i18n";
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
		/**
		 * A chat section's own fold ("Fold headings"): the button then carries
		 * `data-chat-heading-fold` instead of `data-chat-section`, because the
		 * `<section>` it sits in already owns that marker and the pin and tag drags
		 * resolve a pointer to its section by it. `count` is the section's whole
		 * size (kept while folded) and `attention` the rows in it that need the
		 * reader, shown only while folded.
		 */
		fold?: { count: number; attention: number };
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
						{...(disclosure.fold
							? { "data-chat-heading-fold": disclosure.key }
							: { "data-chat-section": disclosure.key })}
						aria-expanded={disclosure.open}
						{...(disclosure.fold &&
						!disclosure.open &&
						disclosure.fold.attention > 0
							? {
									/*
									 * The badge replaces the count's text while folded, so the
									 * name would lose the section's size; it is spoken again here.
									 */
									"aria-label": `${label}, ${disclosure.fold.count}, ${t("ui.chat.sidebar.groups.attention", { count: disclosure.fold.attention })}`,
								}
							: {})}
						onClick={disclosure.toggle}
						className={
							disclosure.fold
								? /*
									 * A chat section's fold reads like a tag group's: chevron first, a
									 * row-hover wash, and the same 24px-tall target. `-mx-1 px-1`
									 * keeps the chevron on the heading's own 12px lead while moving
									 * the focus ring (inset 2px) clear of the glyph and the label.
									 */
									"-mx-1 flex h-6 w-[calc(100%+0.5rem)] min-w-0 items-center gap-1 rounded-sm px-1 text-start hover:bg-row-hover focus-visible:-outline-offset-2!"
								: "flex h-6 w-full min-w-0 items-center gap-1 rounded-sm text-start focus-visible:-outline-offset-2!"
						}
					>
						{disclosure.fold && disclosure.glyph}
						<span className={labelStyle} {...toneStyle}>
							{label}
						</span>
						{disclosure.fold &&
							(!disclosure.open && disclosure.fold.attention > 0 ? (
								<AttentionBadge
									count={disclosure.fold.attention}
									aria-hidden="true"
								/>
							) : (
								<span
									data-sidebar-heading-count=""
									className="shrink-0 text-ink-dim text-meta"
								>
									{disclosure.fold.count}
								</span>
							))}
						{!disclosure.fold && disclosure.glyph}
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
