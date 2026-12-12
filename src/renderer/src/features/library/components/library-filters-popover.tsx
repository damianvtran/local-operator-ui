/**
 * Compact Filters popover replacing the retired 192px left filter rail.
 *
 * Houses Scope (Final artifacts / All inclusions), Status (Favorites,
 * Highlighted, Unorganized), Source (Generated, Created, Mentioned), and
 * grouped Tags inside a single borderless Radix Popover (`bg-elevated`,
 * `shadow-overlay` from `PopoverContent` — zero stroke, per
 * `floating-surface-no-border.test.mjs`).
 *
 * Active rows paint `bg-accent-wash text-accent` rather than `rowCurrent`
 * because `rowCurrent` is authored against `bg-surface` and must never paint
 * on `bg-elevated` (`chat-sidebar-selection.test.mjs`).
 */

import {
	Badge,
	Button,
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import type { WithoutParams } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	Check,
	CircleDashed,
	Heart,
	SlidersHorizontal,
	Star,
	Tag,
	X,
} from "lucide-react";
import type { FC, ReactNode } from "react";
import { memo, useMemo, useRef } from "react";
import type { DesktopLibraryList } from "../../../../../shared/desktop-control-contract";
import {
	type LibraryListFilters,
	type LibraryStatusFilter,
	ORIGIN_GROUPS,
	groupTagsByCategory,
	isStatusActive,
	originGroupLabelKey,
	tagCategoryLabel,
} from "../library-model";

export type LibraryFiltersPanelProps = {
	filters: LibraryListFilters;
	onChange: (filters: LibraryListFilters) => void;
	counts: DesktopLibraryList["counts"] | undefined;
	tags: DesktopLibraryList["tags"];
	/** Catalog-wide total from Librarian status for the "All inclusions" row. */
	scopeTotal: number | null;
};

const STATUS_ROWS: ReadonlyArray<{
	key: LibraryStatusFilter;
	labelKey: WithoutParams;
}> = [
	{ key: "favorite", labelKey: "ui.library.status.favorites" },
	{ key: "highlighted", labelKey: "ui.library.status.highlighted" },
	{ key: "unorganized", labelKey: "ui.library.status.unorganized" },
];

/** Count non-default filters surfaced inside the popover (drives trigger badge). */
export function countPopoverFilters(filters: LibraryListFilters): number {
	let count = 0;
	if (filters.scope === "all") count += 1;
	if (filters.originGroup) count += 1;
	if (filters.status) count += 1;
	if (filters.highlighted && filters.status !== "highlighted") count += 1;
	if (filters.tag) count += 1;
	if (filters.session) count += 1;
	return count;
}

const TagCategoryLabel: FC<{ category: string }> = ({ category }) => {
	useI18nLocale();
	return <>{tagCategoryLabel(category)}</>;
};

const FilterOptionRow: FC<{
	label: string;
	count?: number;
	active: boolean;
	onPress: () => void;
	icon?: ReactNode;
	indent?: boolean;
}> = ({ label, count, active, onPress, icon, indent = false }) => (
	<button
		type="button"
		onClick={onPress}
		aria-pressed={active}
		className={cn(
			"flex h-7 w-full items-center gap-2 rounded-sm px-2 text-start text-body-sm transition-colors duration-fast ease-out-quart",
			indent && "ps-5",
			active
				? "bg-accent-wash font-medium text-accent"
				: "text-ink-muted hover:bg-row-hover hover:text-ink",
		)}
	>
		{icon}
		<span className="min-w-0 flex-1 truncate">{label}</span>
		{count !== undefined && (
			<span className="text-meta tabular-nums text-ink-dim">{count}</span>
		)}
		{active && (
			<Check size={14} aria-hidden="true" className="shrink-0 text-accent" />
		)}
	</button>
);

const FilterSection: FC<{ label: string; children: ReactNode }> = ({
	label,
	children,
}) => (
	<section className="flex flex-col gap-1">
		<h2 className="px-2 text-meta font-medium text-ink-dim">{label}</h2>
		<div className="flex flex-col gap-0.5">{children}</div>
	</section>
);

/** Reusable panel body (mounted inside the popover and directly in i18n unit tests). */
export const LibraryFiltersPanel: FC<LibraryFiltersPanelProps> = memo(
	({ filters, onChange, counts, tags, scopeTotal }) => {
		useI18nLocale();
		const tagGroups = useMemo(() => groupTagsByCategory(tags), [tags]);
		const patch = (next: Partial<LibraryListFilters>) =>
			onChange({ ...filters, ...next });
		const visibleOriginGroups = ORIGIN_GROUPS.filter(
			(group) =>
				filters.originGroup === group ||
				filters.scope === "all" ||
				(counts?.origin_group?.[group] ?? 0) > 0,
		);
		const hasNarrowing = Boolean(
			filters.scope !== "final" ||
				filters.originGroup ||
				filters.status ||
				filters.tag ||
				filters.session ||
				filters.highlighted,
		);

		return (
			<div
				data-library-filters-panel=""
				tabIndex={-1}
				className="flex max-h-[70vh] flex-col gap-4 overflow-y-auto p-3 focus:outline-none"
			>
				{hasNarrowing && (
					<div className="flex items-center justify-between gap-2 px-1">
						<span className="text-body-sm font-medium text-ink">
							{t("ui.library.page.filters")}
						</span>
						<Button
							variant="ghost"
							size="sm"
							onClick={() =>
								onChange({
									...filters,
									scope: "final",
									originGroup: undefined,
									status: undefined,
									tag: undefined,
									session: undefined,
									highlighted: false,
								})
							}
						>
							<X aria-hidden="true" />
							{t("ui.library.filter.clear_filters")}
						</Button>
					</div>
				)}

				{filters.session && (
					<div className="flex items-center gap-2 rounded-sm bg-sunken px-2 py-1.5 text-meta text-ink-muted">
						<span className="min-w-0 flex-1 truncate">
							{t("ui.library.filter.one_conversation")}
						</span>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={t("ui.library.filter.clear_conversation")}
							onClick={() => patch({ session: undefined })}
						>
							<X aria-hidden="true" />
						</Button>
					</div>
				)}

				{/* Scope is the population the other filters count over. */}
				<FilterSection label={t("ui.library.filter.scope")}>
					<FilterOptionRow
						label={t("ui.library.filter.scope_final")}
						active={filters.scope === "final"}
						onPress={() => patch({ scope: "final" })}
					/>
					<FilterOptionRow
						label={t("ui.library.filter.scope_all")}
						count={scopeTotal ?? undefined}
						active={filters.scope === "all"}
						onPress={() => patch({ scope: "all" })}
					/>
				</FilterSection>

				<FilterSection label={t("ui.library.filter.status")}>
					{STATUS_ROWS.map((row) => (
						<FilterOptionRow
							key={row.key}
							label={t(row.labelKey)}
							active={isStatusActive(filters, row.key)}
							onPress={() =>
								patch({
									status: isStatusActive(filters, row.key)
										? undefined
										: row.key,
								})
							}
							icon={
								row.key === "favorite" ? (
									<Heart size={14} aria-hidden="true" className="shrink-0" />
								) : row.key === "highlighted" ? (
									<Star size={14} aria-hidden="true" className="shrink-0" />
								) : (
									<CircleDashed
										size={14}
										aria-hidden="true"
										className="shrink-0"
									/>
								)
							}
						/>
					))}
				</FilterSection>

				{visibleOriginGroups.length > 0 && (
					<FilterSection label={t("ui.library.filter.source")}>
						{/*
						 * Zero-count origins stay hidden under `final` unless currently
						 * active (preserving visibility when switching All -> Final).
						 */}
						{visibleOriginGroups.map((group) => (
							<FilterOptionRow
								key={group}
								label={t(originGroupLabelKey(group))}
								count={counts?.origin_group?.[group] ?? 0}
								active={filters.originGroup === group}
								onPress={() =>
									patch({
										originGroup:
											filters.originGroup === group ? undefined : group,
									})
								}
							/>
						))}
					</FilterSection>
				)}

				{tagGroups.length > 0 && (
					<FilterSection label={t("ui.library.filter.tags")}>
						{tagGroups.map((group) => (
							<div key={group.category} className="flex flex-col gap-0.5">
								<span
									data-library-tag-category=""
									className="px-2 pt-1 text-meta text-ink-dim"
								>
									<TagCategoryLabel category={group.category} />
								</span>
								{group.tags.map((tag) => (
									<FilterOptionRow
										key={tag.id}
										label={tag.name}
										count={tag.count ?? 0}
										active={filters.tag === tag.id}
										onPress={() =>
											patch({
												tag: filters.tag === tag.id ? undefined : tag.id,
											})
										}
										icon={
											<Tag
												size={12}
												aria-hidden="true"
												className="shrink-0 text-ink-dim"
											/>
										}
										indent
									/>
								))}
							</div>
						))}
					</FilterSection>
				)}

				{filters.tag && (
					<Badge variant="neutral">
						{t("ui.library.filter.tag_mode", {
							mode: filters.tagMode.toUpperCase(),
						})}
					</Badge>
				)}
			</div>
		);
	},
);
LibraryFiltersPanel.displayName = "LibraryFiltersPanel";

export type LibraryFiltersPopoverProps = LibraryFiltersPanelProps & {
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
};

export const LibraryFiltersPopover: FC<LibraryFiltersPopoverProps> = memo(
	({ open, onOpenChange, ...panelProps }) => {
		useI18nLocale();
		const activeCount = countPopoverFilters(panelProps.filters);
		const contentRef = useRef<HTMLDivElement>(null);

		return (
			<Popover open={open} onOpenChange={onOpenChange}>
				<PopoverTrigger asChild>
					<Button
						variant="ghost"
						size="sm"
						data-library-filters-trigger=""
						aria-label={t("ui.library.page.filters")}
						className={cn(
							"h-8 shrink-0 gap-1.5 rounded-sm px-2 text-body-sm",
							activeCount > 0
								? "bg-accent-wash text-accent hover:bg-accent-wash"
								: "text-ink-muted hover:bg-row-hover hover:text-ink",
						)}
					>
						<SlidersHorizontal aria-hidden="true" className="size-3.5" />
						<span className="hidden @[520px]:inline">
							{t("ui.library.page.filters")}
						</span>
						{activeCount > 0 && (
							<Badge
								variant="emphasis"
								shape="pill"
								size="count"
								data-library-filters-count=""
							>
								{activeCount}
							</Badge>
						)}
					</Button>
				</PopoverTrigger>
				<PopoverContent
					ref={contentRef}
					align="end"
					sideOffset={6}
					className="w-72 p-0"
					data-library-filters-popover=""
					onOpenAutoFocus={(event) => {
						/*
						 * Focus the scrollable panel container instead of the first button
						 * so pointer-opening never flashes a focus ring on "Final artifacts"
						 * while keyboard Tab still lands directly on it.
						 */
						event.preventDefault();
						const panel = contentRef.current?.querySelector<HTMLElement>(
							"[data-library-filters-panel]",
						);
						panel?.focus();
					}}
				>
					<LibraryFiltersPanel {...panelProps} />
				</PopoverContent>
			</Popover>
		);
	},
);
LibraryFiltersPopover.displayName = "LibraryFiltersPopover";
