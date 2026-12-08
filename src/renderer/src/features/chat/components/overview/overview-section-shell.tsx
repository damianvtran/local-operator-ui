/**
 * Shared row grammar, dividers, count badges, and auto-expand hook for all
 * sections inside `<OverviewCard>`.
 *
 * Keeps every row in the card aligned to one vertical rail (`h-7 px-2 gap-2`),
 * zero borders, and automatic divider suppression on the first rendered block
 * via `group-first/sec:hidden` so memoized sections can return `null` cleanly
 * without leaving orphan separators.
 */

import { cn } from "@shared/lib/utils";
import { ChevronDown, ChevronRight } from "lucide-react";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";

/** Shared interactive row classes matching Quick-Open, Context, and list rows. */
export const OVERVIEW_ROW_CLASS = cn(
	"flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-sm px-2 text-start",
	"text-body-sm text-ink-muted transition-colors duration-fast ease-out-quart",
	"hover:bg-row-hover hover:text-ink",
);

export const OVERVIEW_ROW_ACTIVE_CLASS = cn(
	"bg-row-selected font-medium text-ink hover:bg-row-selected hover:text-ink",
);

/** Subtle right-aligned count badge inside section headers and quick-open rows. */
export const OverviewCountBadge = ({
	children,
	tone = "neutral",
	className,
}: {
	children: ReactNode;
	tone?: "neutral" | "accent" | "danger";
	className?: string;
}) => (
	<span
		className={cn(
			"inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-sm px-1.5 text-meta tabular-nums",
			tone === "accent"
				? "bg-accent-wash text-accent"
				: tone === "danger"
					? "bg-danger-wash text-danger"
					: "bg-row-hover text-ink-muted",
			className,
		)}
	>
		{children}
	</span>
);

/**
 * Wrapper around each non-empty Overview section. Automatically suppresses the
 * leading hairline divider when this section is the first rendered child in
 * the Overview body (`group-first/sec:hidden`).
 */
export const OverviewSectionShell = ({
	sectionId,
	children,
	className,
}: {
	sectionId: string;
	children: ReactNode;
	className?: string;
}) => (
	<section
		data-overview-section={sectionId}
		className={cn("group/sec flex min-w-0 flex-col", className)}
	>
		<div
			aria-hidden="true"
			className="mx-1 my-1.5 h-px bg-hairline/60 group-first/sec:hidden"
		/>
		{children}
	</section>
);

/** Compact section header with optional collapse toggle and right count pill. */
export const OverviewSectionHeader = ({
	title,
	count,
	countTone = "neutral",
	collapsible = false,
	expanded = true,
	onToggle,
	trailing,
}: {
	title: string;
	count?: ReactNode;
	countTone?: "neutral" | "accent" | "danger";
	collapsible?: boolean;
	expanded?: boolean;
	onToggle?: () => void;
	trailing?: ReactNode;
}) => {
	if (collapsible && onToggle) {
		return (
			<div className="flex h-6 min-w-0 items-center justify-between gap-1.5 px-1">
				<button
					type="button"
					aria-expanded={expanded}
					onClick={onToggle}
					className={cn(
						"flex h-6 min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-sm px-1 text-start",
						"font-medium text-ink-dim text-meta transition-colors duration-fast ease-out-quart",
						"hover:bg-row-hover hover:text-ink",
					)}
				>
					{expanded ? (
						<ChevronDown
							aria-hidden="true"
							className="size-3 shrink-0 text-ink-dim"
						/>
					) : (
						<ChevronRight
							aria-hidden="true"
							className="size-3 shrink-0 text-ink-dim rtl:-scale-x-100"
						/>
					)}
					<span className="min-w-0 truncate">{title}</span>
				</button>
				<div className="flex shrink-0 items-center gap-1">
					{trailing}
					{count !== undefined && count !== null && (
						<OverviewCountBadge tone={countTone}>{count}</OverviewCountBadge>
					)}
				</div>
			</div>
		);
	}
	return (
		<div className="flex h-6 min-w-0 items-center justify-between gap-1.5 px-2">
			<span className="min-w-0 truncate font-medium text-ink-dim text-meta">
				{title}
			</span>
			<div className="flex shrink-0 items-center gap-1">
				{trailing}
				{count !== undefined && count !== null && (
					<OverviewCountBadge tone={countTone}>{count}</OverviewCountBadge>
				)}
			</div>
		</div>
	);
};

/**
 * Quiet inline disclosure link (`"See all"` / `"Show N completed"` / `"Show less"`).
 */
export const OverviewDisclosureButton = ({
	label,
	onClick,
	ariaExpanded,
}: {
	label: string;
	onClick: () => void;
	ariaExpanded?: boolean;
}) => (
	<button
		type="button"
		aria-expanded={ariaExpanded}
		onClick={onClick}
		className={cn(
			"flex h-6 w-full cursor-pointer items-center rounded-sm px-2 text-start",
			"text-ink-dim text-meta transition-colors duration-fast ease-out-quart",
			"hover:bg-row-hover hover:text-ink",
		)}
	>
		<span className="truncate">{label}</span>
	</button>
);

/**
 * Auto-expand while active count > 0, collapse when 0 — unless the user
 * explicitly clicked the section header to override for the current session.
 */
export function useSectionAutoExpand(
	activeCount: number,
	resetKey?: string | null,
): { expanded: boolean; toggle: () => void } {
	const [override, setOverride] = useState<boolean | null>(null);
	const prevKeyRef = useRef(resetKey);

	useEffect(() => {
		if (prevKeyRef.current !== resetKey) {
			prevKeyRef.current = resetKey;
			setOverride(null);
		}
	}, [resetKey]);

	const expanded = override !== null ? override : activeCount > 0;
	const toggle = useCallback(() => {
		setOverride((current) => {
			const effective = current !== null ? current : activeCount > 0;
			return !effective;
		});
	}, [activeCount]);

	return { expanded, toggle };
}
