/**
 * Calm standalone disclosure for peer, subagent, Team Bridge, and background
 * job receipts rendered directly in the transcript outside a condensed group.
 *
 * Visual contract (matching `<TurnSummary>`):
 * - Dimmed 13px sans-serif text (`text-body-sm font-normal text-ink-dim`),
 *   no leading icon, no monospace voice, and no body snippet on the collapsed
 *   line.
 * - Full-width 32px hover/click target (`ACTIVITY_ROW_HEIGHT`,
 *   `ACTIVITY_ROW_MEASURE`, `rounded-md hover:bg-row-hover-surface`) with a
 *   trailing inline 14x14 chevron directly beside the label.
 * - Clicking expands directly into a clean indented panel (`border-s
 *   border-hairline ps-3 py-1`) in one click.
 * - Technical `<ToolLedgerRow outcome="receipt">` / `<TraceLine>` treatment
 *   applies only when rows are revealed inside an expanded group summary.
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
	title,
	children,
	defaultOpen = false,
	open,
	onOpenChange,
	className,
}) => {
	const tooltip = title ?? (typeof label === "string" ? label : undefined);

	if (children == null) {
		return (
			<div
				data-calm-receipt=""
				className={cn(
					ACTIVITY_ROW_HEIGHT,
					"flex items-center font-sans font-normal text-body-sm text-ink-dim",
					className,
				)}
				title={tooltip}
			>
				<span className="min-w-0 truncate">{label}</span>
			</div>
		);
	}

	return (
		<div data-calm-receipt="" className={cn(className)}>
			<Disclosure
				chevron="inline"
				animate
				defaultOpen={defaultOpen}
				open={open}
				onOpenChange={onOpenChange}
				triggerTitle={tooltip}
				rowClassName={ACTIVITY_ROW_HEIGHT}
				triggerClassName={cn(
					ACTIVITY_ROW_MEASURE,
					"group/toolgroup rounded-md hover:bg-row-hover-surface",
				)}
				chevronClassName={cn(
					"text-ink-dim group-hover/toolgroup:text-ink-muted group-focus-visible/toolgroup:text-ink-muted",
				)}
				summary={(mark) => (
					<span
						className={cn(
							"inline-flex min-w-0 max-w-full items-center gap-1.5 font-sans font-normal text-body-sm text-ink-dim transition-colors group-hover/toolgroup:text-ink group-focus-visible/toolgroup:text-ink",
						)}
					>
						<span className="min-w-0 truncate">{label}</span>
						{mark}
					</span>
				)}
			>
				<div
					className={cn(
						"mt-1 ms-1 flex flex-col gap-2 border-hairline border-s py-1 ps-3",
					)}
				>
					{children}
				</div>
			</Disclosure>
		</div>
	);
};
