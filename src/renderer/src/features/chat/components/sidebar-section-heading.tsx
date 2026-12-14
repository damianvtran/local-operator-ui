import { cn } from "@shared/lib/utils";
import type { ReactNode } from "react";

const labelStyle = "min-w-0 flex-1 truncate font-normal text-ink-dim text-meta";

export function SidebarSectionHeading({
	label,
	action,
	disclosure,
	count,
	countAriaLabel,
	emphasized = false,
}: {
	label: string;
	action?: ReactNode;
	disclosure?: {
		key: string;
		open: boolean;
		toggle: () => void;
		glyph: ReactNode;
	};
	/** Optional inline count beside the heading label (e.g. Needs you). */
	count?: number;
	/** Pluralized accessible heading name when an inline count is drawn. */
	countAriaLabel?: string;
	/** Stepped-up heading register (`font-medium text-ink-muted`) for Needs you. */
	emphasized?: boolean;
}) {
	return (
		<div
			data-sidebar-section-heading=""
			className={cn(
				"flex h-6 min-w-0 items-center px-2",
				count !== undefined ? "gap-1.5" : "gap-1",
				action && "@container/chatheading",
			)}
		>
			{disclosure ? (
				<h3 className="min-w-0 flex-1">
					<button
						type="button"
						data-chat-row
						data-chat-section={disclosure.key}
						aria-expanded={disclosure.open}
						onClick={disclosure.toggle}
						className="flex h-6 w-full min-w-0 items-center gap-1 rounded-sm text-start"
					>
						<span className={labelStyle}>{label}</span>
						{disclosure.glyph}
					</button>
				</h3>
			) : count !== undefined ? (
				<h3
					aria-label={countAriaLabel}
					className="flex min-w-0 flex-1 items-center gap-1.5"
				>
					<span
						aria-hidden={countAriaLabel ? true : undefined}
						className={cn(
							"min-w-0 truncate text-meta",
							emphasized
								? "font-medium text-ink-muted"
								: "font-normal text-ink-dim",
						)}
					>
						{label}
					</span>
					<span
						aria-hidden={countAriaLabel ? true : undefined}
						data-section-count=""
						className="shrink-0 font-mono font-normal text-ink-dim text-mono-sm tabular-nums"
					>
						{count}
					</span>
				</h3>
			) : (
				<h3 className={labelStyle}>{label}</h3>
			)}
			{action}
		</div>
	);
}
