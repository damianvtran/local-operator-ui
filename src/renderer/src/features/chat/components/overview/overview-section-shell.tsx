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
import { ChevronRight } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useState } from "react";

/** Linger duration before a just-closed section chevron fades back to idle. */
export const OVERVIEW_CHEVRON_CLOSE_LINGER_MS = 450;

/** Shared interactive row classes matching Quick-Open, Context, and list rows. */
export const OVERVIEW_ROW_CLASS = cn(
	"group flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-sm px-2 text-start",
	"text-body-sm text-ink-muted transition-colors duration-fast ease-out-quart",
	"hover:bg-row-hover hover:text-ink",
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
					: "bg-row-hover text-ink-dim",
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
			className="mx-1 my-1 h-px bg-hairline/60 group-first/sec:hidden"
		/>
		{children}
	</section>
);

/**
 * Unified section header with left title + count cluster and an optional
 * hover-only right chevron for collapsible sections.
 *
 * Collapsible headers render as a single full-width `<button>` with NO leading
 * chevron; the right chevron stays hidden while closed & idle, reveals on
 * hover/focus (or stays visible while open), and lingers for
 * `OVERVIEW_CHEVRON_CLOSE_LINGER_MS` after a `true -> false` collapse so the
 * rotation completes before fading out. Non-collapsible headers render as a
 * `<div>` so interactive `trailing` buttons (e.g. Loop Stop/Dismiss) never
 * nest inside a `<button>`.
 */
export const OverviewSectionHeader = ({
	title,
	count,
	countTone = "neutral",
	collapsible = false,
	expanded = true,
	resetKey,
	onToggle,
	action,
	trailing,
	"data-overview-mcp-summary": mcpSummary,
}: {
	title: ReactNode;
	count?: ReactNode;
	countTone?: "neutral" | "accent" | "danger";
	collapsible?: boolean;
	expanded?: boolean;
	/** Reset chevron transition tracking when switching sessions so an automatic
	 * `true -> false` collapse on navigation never triggers the 450ms close-linger animation. */
	resetKey?: string | null;
	onToggle?: () => void;
	/** A separate control before the chevron. Return null when hidden to
	 * keep the same toggle mounted while expanding and settling a write. */
	action?: (titleId: string) => ReactNode;
	trailing?: ReactNode;
	"data-overview-mcp-summary"?: "";
}) => {
	const titleId = useId();
	const isCollapsible = Boolean(collapsible && onToggle);
	const [prevResetKey, setPrevResetKey] = useState(resetKey);
	const [prevExpanded, setPrevExpanded] = useState(expanded);
	const [justClosed, setJustClosed] = useState(false);

	if (prevResetKey !== resetKey) {
		setPrevResetKey(resetKey);
		setPrevExpanded(expanded);
		setJustClosed(false);
	} else if (prevExpanded !== expanded) {
		setPrevExpanded(expanded);
		setJustClosed(isCollapsible && prevExpanded && !expanded);
	}

	useEffect(() => {
		if (!justClosed) return;
		const timer = setTimeout(() => {
			setJustClosed(false);
		}, OVERVIEW_CHEVRON_CLOSE_LINGER_MS);
		return () => clearTimeout(timer);
	}, [justClosed]);

	if (isCollapsible && onToggle) {
		const chevronState = expanded ? "open" : justClosed ? "closing" : "idle";
		const withAction = action !== undefined;
		const control = expanded ? action?.(titleId) : null;
		const label = (
			<>
				<span
					id={withAction ? titleId : undefined}
					className="min-w-0 truncate font-medium text-ink-dim text-meta transition-colors duration-fast ease-out-quart group-hover/sechdr:text-ink-muted"
				>
					{title}
				</span>
				{count !== undefined && count !== null && (
					<OverviewCountBadge tone={countTone}>{count}</OverviewCountBadge>
				)}
			</>
		);
		const toggle = (
			<button
				type="button"
				aria-expanded={expanded}
				data-overview-mcp-summary={mcpSummary}
				onClick={onToggle}
				className={cn(
					"group/sechdr flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-sm px-2 text-start",
					"transition-colors duration-fast ease-out-quart hover:bg-row-hover",
					withAction &&
						"col-span-full row-start-1 grid grid-cols-subgrid gap-0",
				)}
			>
				{withAction ? (
					<span className="flex min-w-0 items-center gap-1.5">{label}</span>
				) : (
					label
				)}
				<span
					className={cn(
						"ms-auto flex shrink-0 items-center gap-1",
						withAction && "col-start-3",
					)}
				>
					{trailing}
					<ChevronRight
						aria-hidden="true"
						data-overview-section-chevron={chevronState}
						className={cn(
							"size-3 shrink-0 text-ink-dim transition-[opacity,transform,rotate] duration-fast ease-out-quart motion-reduce:transition-none rtl:-scale-x-100",
							expanded
								? "rotate-90 opacity-100 rtl:-rotate-90"
								: justClosed
									? "opacity-100"
									: "opacity-0 group-hover/sechdr:opacity-100 group-focus-visible/sechdr:opacity-100 [@media(hover:none)]:opacity-70",
						)}
					/>
				</span>
			</button>
		);
		if (!withAction) return toggle;
		// The full-width toggle owns the end chevron in both states. Layer only
		// the independent action above it; the middle track reserves its width.
		return (
			<div className="grid grid-cols-[minmax(0,1fr)_auto_1.75rem] items-center">
				{toggle}
				{control && <div className="col-start-2 row-start-1">{control}</div>}
			</div>
		);
	}
	return (
		<div
			data-overview-mcp-summary={mcpSummary}
			className="flex h-7 min-w-0 items-center gap-1.5 px-2"
		>
			<span className="min-w-0 truncate font-medium text-ink-dim text-meta">
				{title}
			</span>
			{count !== undefined && count !== null && (
				<OverviewCountBadge tone={countTone}>{count}</OverviewCountBadge>
			)}
			{trailing ? (
				<div className="ms-auto flex shrink-0 items-center gap-1">
					{trailing}
				</div>
			) : null}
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
	const [prevKey, setPrevKey] = useState(resetKey);

	if (prevKey !== resetKey) {
		setPrevKey(resetKey);
		setOverride(null);
	}

	const expanded = override !== null ? override : activeCount > 0;
	const toggle = useCallback(() => {
		setOverride((current) => {
			const effective = current !== null ? current : activeCount > 0;
			return !effective;
		});
	}, [activeCount]);

	return { expanded, toggle };
}

/**
 * Start collapsed by default and reset to collapsed whenever `resetKey`
 * (typically `sessionId`) changes; user clicks expand/collapse locally.
 */
export function useSectionCollapsedByDefault(resetKey?: string | null): {
	expanded: boolean;
	toggle: () => void;
} {
	return useSectionAutoExpand(0, resetKey);
}
