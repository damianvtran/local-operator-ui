/**
 * Quiet two-layer blended-inset Library header.
 *
 * Layer 1 (always mounted, single clean row):
 * - Start: horizontal scrollable borderless category tabs (`All`, `Images`,
 *   `Documents`, `Spreadsheets`, `Presentations`, `Code`, `Sounds`, `Video`,
 *   `Other`, plus any unknown future server category).
 * - End: compact inline search input (`w-44..w-56`), single `Filters` popover
 *   trigger with count badge, `Sort` dropdown + order toggle, borderless
 *   Grid/List segmented switch, and a whisper-quiet inline Librarian status
 *   pill (opens a compact popover for `Organize now`, `Pause`/`Resume`, `Open`).
 *
 * Layer 2 (conditional — zero height at rest!):
 * - Dismissible active-filter chips + `Clear all` (ONLY when filters/search/all-scope active).
 * - Indexing progress line (`data-library-building=""`, ONLY while `state === "building"`).
 */

import { openConversation } from "@features/chat/open-conversation";
import { PageHeader } from "@shared/components/common/page-header";
import {
	Badge,
	Button,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
	Input,
	Popover,
	PopoverContent,
	PopoverTrigger,
	Tooltip,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { showErrorToast } from "@shared/utils/toast-manager";
import {
	ArrowDownWideNarrow,
	ArrowUpDown,
	ArrowUpNarrowWide,
	Check,
	LayoutGrid,
	List,
	Pause,
	Play,
	RefreshCw,
	Search,
	Sparkles,
	X,
} from "lucide-react";
import type { FC, ReactNode, RefObject } from "react";
import { memo, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import type { DesktopLibraryList } from "../../../../../shared/desktop-control-contract";
import {
	useLibrarianControl,
	useLibrarianStatus,
} from "../hooks/use-library-queries";
import {
	LIBRARY_CATEGORIES,
	LIBRARY_SORTS,
	type LibraryListFilters,
	defaultOrder,
} from "../library-model";
import { LibraryFiltersPopover } from "./library-filters-popover";

export type LibraryActiveChip = {
	key: string;
	label: string;
	clear: () => void;
};

export type LibraryToolbarProps = {
	enabled: boolean;
	nowMs: number;
	filters: LibraryListFilters;
	onFiltersChange: (next: LibraryListFilters) => void;
	search: string;
	onSearchChange: (next: string) => void;
	searchRef: RefObject<HTMLInputElement>;
	view: "grid" | "list";
	onViewChange: (view: "grid" | "list") => void;
	counts: DesktopLibraryList["counts"] | undefined;
	tags: DesktopLibraryList["tags"];
	total: number;
	scopeTotal: number | null;
	activeChips: LibraryActiveChip[];
	onClearAllFilters: () => void;
	/** Optional building-state row rendered as a direct child of the header. */
	buildingBanner?: ReactNode;
};

/**
 * The Librarian age label, preserving the hour/day compact ladder.
 * Under an hour reads "0h ago" (localized through `hours_h_ago`).
 */
function relativeLibrarianAge(seconds: number, nowMs: number): string {
	const delta = Math.max(0, nowMs - seconds * 1000);
	const hours = Math.floor(delta / 3_600_000);
	if (hours < 24) return t("ui.library.time.hours_h_ago", { hours });
	return t("ui.library.time.days_d_ago", {
		days: Math.floor(hours / 24),
	});
}

/**
 * Whisper-quiet inline Librarian status pill + compact Popover.
 *
 * Replaces the full-width 40px Librarian banner row that previously stole a
 * whole vertical strip above every Library listing. Inside
 * `data-library-librarian-track=""` it reserves a stable compact slot while
 * loading so controls do not jump horizontally when status arrives.
 */
const LibrarianPill: FC<{ enabled: boolean; nowMs: number }> = memo(
	({ enabled, nowMs }) => {
		useI18nLocale();
		const status = useLibrarianStatus(enabled);
		const control = useLibrarianControl();
		const navigate = useNavigate();
		const librarian = status.data;

		if (!librarian) return null;

		const lastRunAt = librarian.last_run_at ?? librarian.last_run?.at ?? null;
		const unorganized =
			librarian.unorganized ?? librarian.library?.unorganized ?? null;
		const statusLabel = librarian.paused
			? t("ui.library.librarian.paused")
			: librarian.enabled
				? t("ui.library.librarian.enabled")
				: t("ui.library.librarian.disabled");
		const ageLabel = lastRunAt
			? t("ui.library.librarian.last_organized", {
					at: relativeLibrarianAge(lastRunAt, nowMs),
				})
			: t("ui.library.librarian.never_run");
		const isActive = librarian.enabled && !librarian.paused;

		const runControl = (
			action: "run" | "pause" | "resume" | "open",
			onDone?: (sessionId: string | null) => void,
		) => {
			control.mutate(action, {
				onSuccess: (next) => {
					onDone?.(next?.session_id ?? null);
				},
				onError: (error) =>
					showErrorToast(
						error instanceof Error
							? error.message
							: t("ui.library.librarian.control_failed"),
					),
			});
		};

		return (
			<Popover>
				<Tooltip content={`${t("ui.library.librarian.title")} · ${ageLabel}`}>
					<PopoverTrigger asChild>
						<Button
							variant="ghost"
							size="sm"
							data-library-librarian=""
							aria-label={`${t("ui.library.librarian.title")} — ${statusLabel}`}
							className="h-8 shrink-0 gap-1.5 rounded-md px-2 text-body-sm text-ink-muted hover:bg-row-hover hover:text-ink"
						>
							<span
								aria-hidden="true"
								className={cn(
									"size-1.5 shrink-0 rounded-full",
									isActive ? "bg-success" : "bg-ink-dim",
								)}
							/>
							<Sparkles aria-hidden="true" className="size-3.5 shrink-0" />
							{unorganized !== null && unorganized > 0 ? (
								<Badge variant="attentionQuiet" shape="pill" size="count">
									{unorganized}
								</Badge>
							) : null}
						</Button>
					</PopoverTrigger>
				</Tooltip>
				<PopoverContent
					align="end"
					sideOffset={6}
					className="w-72 p-3"
					data-library-librarian-popover=""
				>
					<div className="flex flex-col gap-3">
						<div className="flex items-start justify-between gap-2">
							<div className="flex min-w-0 flex-col gap-0.5">
								<span className="text-body-sm font-medium text-ink">
									{t("ui.library.librarian.title")}
								</span>
								<span
									data-library-librarian-age=""
									className="text-meta text-ink-muted"
								>
									{ageLabel}
								</span>
							</div>
							<Badge variant={isActive ? "success" : "neutral"}>
								{statusLabel}
							</Badge>
						</div>

						{unorganized !== null && unorganized > 0 && (
							<p className="text-meta text-ink-muted">
								{t("ui.library.librarian.unorganized", { count: unorganized })}
							</p>
						)}

						<div className="flex flex-wrap items-center gap-1.5">
							<Button
								variant="tonal"
								size="sm"
								disabled={!librarian.enabled || control.isPending}
								onClick={() => runControl("run")}
							>
								<RefreshCw aria-hidden="true" />
								{t("ui.library.librarian.organize_now")}
							</Button>
							{librarian.enabled && (
								<Button
									variant="ghost"
									size="sm"
									disabled={control.isPending}
									onClick={() =>
										runControl(librarian.paused ? "resume" : "pause")
									}
								>
									{librarian.paused ? (
										<>
											<Play aria-hidden="true" />
											{t("ui.library.librarian.resume")}
										</>
									) : (
										<>
											<Pause aria-hidden="true" />
											{t("ui.library.librarian.pause")}
										</>
									)}
								</Button>
							)}
							<Button
								variant="ghost"
								size="sm"
								disabled={!librarian.session_id || control.isPending}
								onClick={() =>
									runControl("open", (sessionId) => {
										if (sessionId) void openConversation(navigate, sessionId);
									})
								}
							>
								{t("ui.library.librarian.open")}
							</Button>
						</div>
					</div>
				</PopoverContent>
			</Popover>
		);
	},
);
LibrarianPill.displayName = "LibrarianPill";

export const LibraryToolbar: FC<LibraryToolbarProps> = memo(
	({
		enabled,
		nowMs,
		filters,
		onFiltersChange,
		search,
		onSearchChange,
		searchRef,
		view,
		onViewChange,
		counts,
		tags,
		total,
		scopeTotal,
		activeChips,
		onClearAllFilters,
		buildingBanner,
	}) => {
		useI18nLocale();

		const categoryCounts = counts?.category ?? {};
		const categoryTabs = useMemo(() => {
			const base: Array<{
				key: string | undefined;
				label: string;
				count?: number;
			}> = [
				{
					key: undefined,
					label: t("ui.library.category.all"),
					count: total > 0 ? total : undefined,
				},
			];
			for (const category of LIBRARY_CATEGORIES) {
				const count = categoryCounts[category.key] ?? 0;
				base.push({
					key: category.key,
					label: t(category.labelKey),
					count: count > 0 ? count : undefined,
				});
			}
			// Forward-compatible: unknown categories from newer backends land at the end.
			const extraKeys = Object.keys(categoryCounts)
				.filter(
					(key) => !LIBRARY_CATEGORIES.some((category) => category.key === key),
				)
				.sort();
			for (const key of extraKeys) {
				const count = categoryCounts[key] ?? 0;
				base.push({
					key,
					label: key,
					count: count > 0 ? count : undefined,
				});
			}
			return base;
		}, [categoryCounts, total]);

		const selectCategory = (key: string | undefined) => {
			onFiltersChange({
				...filters,
				category: key && filters.category === key ? undefined : key,
			});
		};
		const activeSortLabel = useMemo(() => {
			const hit = LIBRARY_SORTS.find((sort) => sort.key === filters.sort);
			return hit ? t(hit.labelKey) : t("ui.library.page.sort");
		}, [filters.sort]);

		return (
			<header
				data-library-header=""
				className="@container flex shrink-0 flex-col gap-2 px-5 pt-3 pb-1.5 sm:px-6"
			>
				<PageHeader variant="compact" title={t("ui.library.page.title")} />

				{/*
				 * Primary toolbar: single spacious row at wide widths (>= 920px container),
				 * cleanly two rows in narrow / split-dock containers (< 920px) so category
				 * tabs get 100% width and the Librarian pill never clips at 760px.
				 */}
				<div
					data-library-toolbar=""
					className="flex min-h-10 min-w-0 flex-col gap-2 @[920px]:flex-row @[920px]:items-center @[920px]:gap-3"
				>
					{/* Horizontal scrollable category tabs — no transition on scroller! */}
					<nav
						aria-label={t("ui.library.filter.categories")}
						data-library-category-tabs=""
						className="flex min-w-0 w-full items-center gap-0.5 overflow-x-auto py-0.5 pe-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [mask-image:linear-gradient(to_right,black_calc(100%-24px),transparent)] rtl:[mask-image:linear-gradient(to_left,black_calc(100%-24px),transparent)] @[920px]:w-auto @[920px]:flex-1"
					>
						{categoryTabs.map((tab) => {
							const active =
								tab.key === undefined
									? !filters.category
									: filters.category === tab.key;
							return (
								<button
									key={tab.key ?? "__all__"}
									type="button"
									aria-current={active ? "page" : undefined}
									onClick={() => selectCategory(tab.key)}
									className={cn(
										"inline-flex h-8 shrink-0 items-center gap-1.5 rounded-sm px-2 text-body-sm whitespace-nowrap transition-colors duration-fast ease-out-quart",
										active
											? "bg-surface font-medium text-ink"
											: "text-ink-muted hover:bg-row-hover hover:text-ink",
									)}
								>
									<span>{tab.label}</span>
									{tab.count !== undefined && (
										<span className="text-meta tabular-nums text-ink-dim">
											{tab.count}
										</span>
									)}
								</button>
							);
						})}
					</nav>

					{/* Right-aligned compact controls — container-responsive so nothing clips */}
					<div className="flex min-w-0 w-full shrink-0 items-center gap-1 @[920px]:ms-auto @[920px]:w-auto">
						{/* Compact inline search */}
						<div className="relative min-w-0 flex-1 @[920px]:flex-initial @[920px]:w-44 @[1140px]:w-56">
							<Search
								size={14}
								aria-hidden="true"
								className="pointer-events-none absolute top-1/2 start-2.5 -translate-y-1/2 text-ink-dim"
							/>
							<Input
								ref={searchRef}
								value={search}
								onChange={(event) => onSearchChange(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter") event.preventDefault();
								}}
								placeholder={t("ui.library.page.search")}
								aria-label={t("ui.library.page.search")}
								data-library-search=""
								className="h-8 rounded-sm border-0 bg-surface ps-8 pe-7 text-body-sm"
							/>
							{search.length > 0 && (
								<button
									type="button"
									aria-label={t("ui.library.page.clear_search")}
									onClick={() => {
										onSearchChange("");
										searchRef.current?.focus();
									}}
									className="absolute top-1/2 end-1.5 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-xs text-ink-dim hover:bg-row-hover hover:text-ink"
								>
									<X size={12} aria-hidden="true" />
								</button>
							)}
						</div>

						{/* Single Filters Popover */}
						<LibraryFiltersPopover
							filters={filters}
							onChange={onFiltersChange}
							counts={counts}
							tags={tags}
							scopeTotal={scopeTotal}
						/>

						{/* Sort + order (distinct icons at every width) */}
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									variant="ghost"
									size="sm"
									aria-label={`${t("ui.library.page.sort")}: ${activeSortLabel}`}
									className="h-8 shrink-0 gap-1.5 rounded-sm px-2 text-body-sm text-ink-muted hover:bg-row-hover hover:text-ink"
								>
									<ArrowUpDown aria-hidden="true" className="size-3.5" />
									<span className="hidden @[600px]:inline">
										{activeSortLabel}
									</span>
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="min-w-45">
								{LIBRARY_SORTS.map((sort) => (
									<DropdownMenuItem
										key={sort.key}
										onSelect={() =>
											onFiltersChange({
												...filters,
												sort: sort.key,
												order: defaultOrder(sort.key),
											})
										}
									>
										{filters.sort === sort.key ? (
											<Check aria-hidden="true" />
										) : (
											<span className="size-4" />
										)}
										<span>{t(sort.labelKey)}</span>
									</DropdownMenuItem>
								))}
							</DropdownMenuContent>
						</DropdownMenu>

						<Tooltip content={t("ui.library.page.reverse_order")}>
							<Button
								variant="ghost"
								size="icon-sm"
								className="size-8 shrink-0 text-ink-muted hover:bg-row-hover hover:text-ink"
								aria-label={t("ui.library.page.reverse_order")}
								onClick={() =>
									onFiltersChange({
										...filters,
										order: filters.order === "asc" ? "desc" : "asc",
									})
								}
							>
								{filters.order === "asc" ? (
									<ArrowUpNarrowWide aria-hidden="true" />
								) : (
									<ArrowDownWideNarrow aria-hidden="true" />
								)}
							</Button>
						</Tooltip>

						{/* Borderless subtle Grid / List segmented toggle */}
						<div
							className="flex shrink-0 items-center gap-0.5 rounded-md bg-surface p-0.5"
							data-library-view-toggle=""
						>
							<Tooltip content={t("ui.library.page.grid_view")}>
								<Button
									variant="ghost"
									size="icon-sm"
									aria-pressed={view === "grid"}
									aria-label={t("ui.library.page.grid_view")}
									onClick={() => onViewChange("grid")}
									className={cn(
										"size-7 rounded-sm",
										view === "grid"
											? "bg-elevated text-ink"
											: "text-ink-dim hover:text-ink",
									)}
								>
									<LayoutGrid aria-hidden="true" />
								</Button>
							</Tooltip>
							<Tooltip content={t("ui.library.page.list_view")}>
								<Button
									variant="ghost"
									size="icon-sm"
									aria-pressed={view === "list"}
									aria-label={t("ui.library.page.list_view")}
									onClick={() => onViewChange("list")}
									className={cn(
										"size-7 rounded-sm",
										view === "list"
											? "bg-elevated text-ink"
											: "text-ink-dim hover:text-ink",
									)}
								>
									<List aria-hidden="true" />
								</Button>
							</Tooltip>
						</div>

						{/* Quiet inline Librarian pill inside a stable reserved slot */}
						<div
							data-library-librarian-track=""
							className="flex min-w-8 shrink-0 items-center justify-end"
						>
							<LibrarianPill enabled={enabled} nowMs={nowMs} />
						</div>
					</div>
				</div>

				{/* Layer 2 (conditional): active filter chips — mounted ONLY when active */}
				{activeChips.length > 0 && (
					<div
						data-library-active-chips=""
						className="flex flex-wrap items-center gap-1.5"
					>
						{activeChips.map((chip) => (
							<span
								key={chip.key}
								className="inline-flex h-7 max-w-full items-center gap-1 rounded-md bg-surface px-2 text-meta text-ink-muted"
							>
								<span className="min-w-0 truncate">{chip.label}</span>
								<button
									type="button"
									aria-label={`${t("ui.library.filter.clear_filters")} — ${chip.label}`}
									onClick={chip.clear}
									className="inline-flex size-5 shrink-0 items-center justify-center rounded-xs text-ink-dim hover:bg-row-hover hover:text-ink"
								>
									<X size={12} aria-hidden="true" />
								</button>
							</span>
						))}
						<Button
							variant="ghost"
							size="sm"
							className="h-7 px-2 text-meta text-ink-muted hover:text-ink"
							onClick={onClearAllFilters}
						>
							{t("ui.library.page.clear_all")}
						</Button>
					</div>
				)}

				{/* Indexing progress line — direct child of header while building */}
				{buildingBanner}
			</header>
		);
	},
);
LibraryToolbar.displayName = "LibraryToolbar";
