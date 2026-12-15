/**
 * Shared activity row for tool calls, receipts and notices, including rows
 * revealed inside a group. Only details use machine typography.
 *
 * Visual contract (matching `<TurnSummary>`):
 * - Quiet 14px sans-serif text (`text-body-sm font-normal text-[var(--lo-activity-ink)]`,
 *   matching user and agent message prose size), no leading icon, no monospace
 *   voice, and no body snippet on the collapsed line.
 * - Full-width 32px hover/click target (`ACTIVITY_ROW_HEIGHT`,
 *   `ACTIVITY_ROW_MEASURE`, `rounded-md hover:bg-row-hover-surface`) with a
 *   trailing inline 14x14 chevron directly beside the label.
 * - Clicking expands directly into a clean indented panel (`border-s
 *   border-hairline ps-3 py-1`) in one click.
 * - Localized labels inherit the UI locale's `dir` rather than setting
 *   `dir="auto"`, so Latin sender names inside RTL locales (e.g. Urdu) never
 *   flip the surrounding localized sentence direction.
 */

import { Disclosure } from "@shared/components/ui/disclosure";
import { cn } from "@shared/lib/utils";
import type { FC, ReactNode } from "react";
import { ACTIVITY_ROW_HEIGHT, ACTIVITY_ROW_MEASURE } from "./intent-shimmer";

export type CalmReceiptDisclosureProps = {
	/** Localized dimmed single-line label (e.g. "Message from reviewer"). */
	label: ReactNode;
	/** The verdict stays readable even when the activity label truncates. */
	status?: ReactNode;
	/** An independent action on the same line, before the verdict and chevron. */
	inlineAction?: ReactNode;
	/** Large, self-anchoring details must mount at their real height. */
	animate?: boolean;
	/** Instructions and errors must wrap rather than lose their actionable tail. */
	wrap?: boolean;
	/** Native tooltip on the full-width trigger button; defaults to `label` when string. */
	title?: string;
	/** Disclosed detail body; when omitted/nullish, renders a static dimmed line. */
	children?: ReactNode;
	/** Initial open state when uncontrolled. */
	defaultOpen?: boolean;
	/** Controlled open state. */
	open?: boolean;
	/** Open-state change callback. */
	onOpenChange?: (open: boolean) => void;
	/** Optional extra classes on the outer wrapper. */
	className?: string;
};

export const CalmReceiptDisclosure: FC<CalmReceiptDisclosureProps> = ({
	label,
	status,
	inlineAction,
	animate = true,
	wrap = false,
	title,
	children,
	defaultOpen = false,
	open,
	onOpenChange,
	className,
}) => {
	const tooltip = title ?? (typeof label === "string" ? label : undefined);

	// Keep the same Disclosure mounted while a running tool gains its result:
	// the disabled branch has no button and reveals the chevron only on arrival.
	const hasDetail = children != null && children !== false && children !== "";
	// A flex sibling sits beside the whole paragraph, not its final word.
	// Keep the mark in the same inline formatting context for wrapping notices.
	const inlineMark = wrap && !status;
	const split = hasDetail && !!inlineAction;
	return (
		<div
			data-calm-receipt=""
			className={cn(
				"min-w-0 transition-colors duration-fast ease-out-quart",
				className,
			)}
		>
			<Disclosure
				disabled={!hasDetail}
				chevron="inline"
				animate={animate}
				defaultOpen={defaultOpen}
				open={open}
				onOpenChange={onOpenChange}
				triggerTitle={tooltip}
				// A sibling filename contributes no text to the disclosure's name.
				triggerLabel={split ? tooltip : undefined}
				inlineAction={
					split ? (
						<>
							{inlineAction}
							{status}
						</>
					) : undefined
				}
				// The 24px filename target leaves 4px per side in the 32px row.
				rowClassName={cn(ACTIVITY_ROW_HEIGHT, inlineAction && "py-1")}
				triggerClassName={cn(
					ACTIVITY_ROW_MEASURE,
					"group/toolgroup rounded-md hover:bg-row-hover-surface",
					// A group's animated panel clips at the content edge. Pull back the
					// trailing 8px bleed there and draw the ring inside the hit area.
					"[[data-turn-summary]_&]:me-0 [[data-turn-summary]_&]:w-[calc(100%+0.5rem)] focus-visible:-outline-offset-2!",
				)}
				chevronClassName={cn(
					"text-ink-disabled group-hover/toolgroup:text-ink-dim group-focus-visible/toolgroup:text-ink-dim",
					inlineMark && "ms-1.5 inline-flex align-middle",
				)}
				summary={(mark) => (
					<span
						className={cn(
							"inline-flex min-w-0 max-w-full items-center gap-1.5 font-sans font-normal text-[var(--lo-activity-ink)] text-body-sm transition-colors group-hover/toolgroup:text-ink-muted group-focus-visible/toolgroup:text-ink-muted",
						)}
					>
						<span
							className={cn(
								wrap
									? "min-w-0 whitespace-pre-wrap break-words"
									: "min-w-0 truncate",
							)}
							title={hasDetail ? undefined : tooltip}
						>
							{label}
							{inlineMark ? mark : null}
						</span>
						{!split && inlineAction}
						{!split && status}
						{inlineMark ? null : mark}
					</span>
				)}
			>
				{hasDetail ? (
					<div
						className={cn(
							"mt-1 ms-1 flex flex-col gap-2 border-hairline border-s py-1 ps-3",
						)}
					>
						{children}
					</div>
				) : null}
			</Disclosure>
		</div>
	);
};
