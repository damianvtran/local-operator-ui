/**
 * The Library route: full-width blended-inset gallery, quiet top toolbar,
 * editorial masonry/list results, and split dock or standalone preview.
 *
 * BLENDED-INSET ARCHITECTURE:
 * - No permanent 192px left filter rail and no empty 448px right placeholder
 *   dock: the gallery uses 100% of the inset width until an asset is selected.
 * - Filters (Scope, Status, Source, Tags) live inside the toolbar's single
 *   `Filters` popover, while Categories sit inline as horizontal tabs.
 * - Selecting an asset on a measured workspace >= 960px opens the resizable
 *   right preview dock; narrow workspaces and `?full=1` render standalone.
 * - Scroll offset and search text persist in module memory across route
 *   switches so returning from `/chat` resumes at the exact scroll position.
 */

import { openConversation } from "@features/chat/open-conversation";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { PageHeader } from "@shared/components/common/page-header";
import { ResizableDivider } from "@shared/components/common/resizable-divider";
import { Spinner } from "@shared/components/common/spinner";
import { Alert, Button } from "@shared/components/ui";
import { useDebouncedValue } from "@shared/hooks/use-debounced-value";
import { useOptionalQueryClient } from "@shared/hooks/use-optional-query-client";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { showErrorToast } from "@shared/utils/toast-manager";
import { ChevronLeft, LibraryBig, RefreshCw } from "lucide-react";
import type { FC } from "react";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import type { DesktopLibraryAsset } from "../../../../../shared/desktop-control-contract";
import {
	LIBRARY_FILTER_STORAGE_KEY,
	prefetchLibraryAsset,
	readPersistedLibraryFilters,
	useLibrarianStatus,
	useLibraryAsset,
	useLibraryAssets,
	useUpdateLibraryAsset,
} from "../hooks/use-library-queries";
import {
	LIBRARY_CATEGORIES,
	type LibraryListFilters,
	NO_LIBRARY_FILTERS,
	hasActiveFilters,
	originGroupLabelKey,
} from "../library-model";
import {
	type LibraryCardActions,
	LibraryGrid,
	LibraryGridSkeleton,
} from "./library-card";
import { LibraryPreview, type LibraryPreviewFocus } from "./library-preview";
import { type LibraryActiveChip, LibraryToolbar } from "./library-toolbar";

const VIEW_STORAGE_KEY = "library-view";
const DOCK_WIDTH_STORAGE_KEY = "library-details-width";

/** Minimum workspace width to show the split preview dock beside the gallery. */
const DOCK_MIN_WORKSPACE_PX = 960;
const DOCK_DEFAULT_WIDTH_PX = 448;
const DOCK_MIN_WIDTH_PX = 320;
const DOCK_MAX_WIDTH_PX = 720;
/* Resizing may spend the surplus, never the results column's reading measure. */
const DOCK_MIN_RESULTS_PX = 320;
/** Hover debounce before prefetching an asset's detail record. */
const DETAIL_HOVER_PREFETCH_MS = 75;

type LibraryView = "grid" | "list";

/** Module-level view memory preserved across `/library` <-> `/chat` route switches. */
const libraryViewMemory: {
	scrollTop: number;
	/** `null` until edited in-session so an explicit clear (`""`) beats stale storage. */
	search: string | null;
} = {
	scrollTop: 0,
	search: null,
};

/** Reset in-memory scroll/search persistence (for isolated unit tests). */
export function resetLibraryViewMemory(): void {
	libraryViewMemory.scrollTop = 0;
	libraryViewMemory.search = null;
}

function readView(): LibraryView {
	try {
		return localStorage.getItem(VIEW_STORAGE_KEY) === "list" ? "list" : "grid";
	} catch {
		return "grid";
	}
}

function readDockWidth(): number {
	try {
		const raw = localStorage.getItem(DOCK_WIDTH_STORAGE_KEY);
		if (!raw) return DOCK_DEFAULT_WIDTH_PX;
		const parsed = Number(raw);
		return Number.isFinite(parsed)
			? Math.min(
					DOCK_MAX_WIDTH_PX,
					Math.max(DOCK_MIN_WIDTH_PX, Math.round(parsed)),
				)
			: DOCK_DEFAULT_WIDTH_PX;
	} catch {
		return DOCK_DEFAULT_WIDTH_PX;
	}
}

function writeDockWidth(width: number) {
	try {
		localStorage.setItem(DOCK_WIDTH_STORAGE_KEY, String(width));
	} catch {
		/* a storage refusal must not disable resizing */
	}
}

function writeFilters(filters: LibraryListFilters) {
	try {
		sessionStorage.setItem(LIBRARY_FILTER_STORAGE_KEY, JSON.stringify(filters));
	} catch {
		/* storage is not what this page is about */
	}
}

/** The library page's own width: the page root excludes the app sidebar. */
function useWorkspaceWidth() {
	const [node, setNode] = useState<HTMLDivElement | null>(null);
	const [width, setWidth] = useState(0);
	useLayoutEffect(() => {
		if (!node) return;
		setWidth(node.getBoundingClientRect().width);
		const observer = new ResizeObserver((entries) => {
			const entry = entries[0];
			if (entry) setWidth(entry.contentRect.width);
		});
		observer.observe(node);
		return () => observer.disconnect();
	}, [node]);
	return { ref: setNode, width };
}

/** A stale id: the route exists, the row does not. */
const UnavailableAsset: FC<{ onBack: () => void }> = ({ onBack }) => (
	<div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
		<LibraryBig size={24} aria-hidden="true" className="text-ink-dim" />
		<p className="text-body text-ink">{t("ui.library.preview.unavailable")}</p>
		<p className="max-w-90 text-body-sm text-ink-muted">
			{t("ui.library.preview.unavailable_detail")}
		</p>
		<Button variant="secondary" size="sm" onClick={onBack}>
			<ChevronLeft aria-hidden="true" />
			{t("ui.library.page.back")}
		</Button>
	</div>
);

export const LibraryPage: FC<{ nowMs?: number }> = ({ nowMs }) => {
	useI18nLocale();
	const navigate = useNavigate();
	const location = useLocation();
	const params = useParams<{ assetId?: string }>();
	const queryClient = useOptionalQueryClient();
	const capabilities = useDesktopCapabilities();
	const enabled = desktopFeatureEnabled(capabilities.data, "library", 1);
	const librarianStatus = useLibrarianStatus(enabled);
	// Stable clock (ticks every 60s) so React.memo on children holds across keystrokes.
	const [liveClock, setLiveClock] = useState(() => Date.now());
	useEffect(() => {
		if (nowMs !== undefined) return;
		const id = window.setInterval(() => setLiveClock(Date.now()), 60_000);
		return () => window.clearInterval(id);
	}, [nowMs]);
	const clock = nowMs ?? liveClock;
	const { ref: workspaceRef, width: workspaceWidth } = useWorkspaceWidth();

	const fullView = new URLSearchParams(location.search).get("full") === "1";

	const [initialState] = useState(() => {
		const persisted = readPersistedLibraryFilters();
		const q = libraryViewMemory.search ?? persisted.q;
		return {
			search: q,
			filters: persisted.q === q ? persisted : { ...persisted, q },
		};
	});
	const [filters, setFilters] = useState<LibraryListFilters>(
		() => initialState.filters,
	);
	const [search, setSearch] = useState(() => initialState.search);
	const debouncedSearch = useDebouncedValue(search, 200);
	const [view, setView] = useState<LibraryView>(readView);
	const [dockWidthPreference, setDockWidthPreference] = useState(readDockWidth);
	const updateDockWidth = useCallback((width: number) => {
		setDockWidthPreference(width);
		writeDockWidth(width);
	}, []);
	const [composerFocusSignal, setComposerFocusSignal] = useState(0);
	const [focusRequest, setFocusRequest] = useState<{
		field: LibraryPreviewFocus;
		signal: number;
	} | null>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const resultsRef = useRef<HTMLElement>(null);
	const prefetchTimerRef = useRef<number | null>(null);
	const selectedId = params.assetId ?? null;

	const dockEligible =
		workspaceWidth >= DOCK_MIN_WORKSPACE_PX && Boolean(selectedId) && !fullView;
	const maxDockWidth = Math.max(
		DOCK_MIN_WIDTH_PX,
		Math.min(DOCK_MAX_WIDTH_PX, workspaceWidth - DOCK_MIN_RESULTS_PX),
	);
	const dockWidth = Math.min(dockWidthPreference, maxDockWidth);

	useEffect(() => {
		libraryViewMemory.search = search;
	}, [search]);

	useEffect(() => {
		setFilters((current) =>
			current.q === debouncedSearch
				? current
				: { ...current, q: debouncedSearch },
		);
	}, [debouncedSearch]);

	useEffect(() => writeFilters(filters), [filters]);
	useEffect(() => {
		try {
			localStorage.setItem(VIEW_STORAGE_KEY, view);
		} catch {
			/* storage is not what this page is about */
		}
	}, [view]);

	useEffect(
		() => () => {
			if (prefetchTimerRef.current !== null) {
				window.clearTimeout(prefetchTimerRef.current);
				prefetchTimerRef.current = null;
			}
		},
		[],
	);

	const listing = useLibraryAssets(filters, enabled);
	const update = useUpdateLibraryAsset();
	const detail = useLibraryAsset(selectedId, enabled);

	const rows = useMemo(() => {
		const pages = listing.data?.pages ?? [];
		const reset = pages.length > 1 && pages.at(-1)?.cursor_reset;
		const source = reset ? [pages.at(-1)] : pages;
		const seen = new Set<string>();
		const flat: DesktopLibraryAsset[] = [];
		for (const page of source) {
			for (const row of page?.rows ?? []) {
				if (seen.has(row.id)) continue;
				seen.add(row.id);
				flat.push(row);
			}
		}
		return flat;
	}, [listing.data]);

	const standalone = Boolean(selectedId) && !dockEligible;

	// Restore scroll offset when returning from `/chat` or `?full=1` standalone preview.
	const restoredScrollRef = useRef(false);
	useLayoutEffect(() => {
		if (standalone) {
			restoredScrollRef.current = false;
			return;
		}
		if (restoredScrollRef.current) return;
		const scroller = resultsRef.current;
		if (!scroller || rows.length === 0) return;
		restoredScrollRef.current = true;
		if (libraryViewMemory.scrollTop > 0) {
			scroller.scrollTop = libraryViewMemory.scrollTop;
		}
	}, [rows.length, standalone]);

	const lastPage = listing.data?.pages.at(-1);
	const total = lastPage?.total ?? 0;
	const mediaSiblings = useMemo(
		() => rows.filter((row) => row.kind === "image" || row.kind === "video"),
		[rows],
	);
	const selectedFromList = useMemo(
		() => rows.find((row) => row.id === selectedId) ?? null,
		[rows, selectedId],
	);
	const selected = detail.data ?? selectedFromList;

	/*
	 * Stable loadMore callback so LibraryGrid's pagination IntersectionObserver
	 * is not torn down and re-armed on unrelated re-renders.
	 */
	const fetchNextPage = listing.fetchNextPage;
	const loadMore = useCallback(() => {
		void fetchNextPage();
	}, [fetchNextPage]);

	const selectedMissing = Boolean(
		selectedId && !selected && !detail.isLoading && detail.isError,
	);

	const goToAsset = useCallback(
		(id: string) => {
			navigate(`/library/assets/${id}${location.search}`, {
				state: location.state,
			});
		},
		[navigate, location.search, location.state],
	);
	const goBack = useCallback(() => {
		const nextParams = new URLSearchParams(location.search);
		nextParams.delete("full");
		const suffix = nextParams.toString();
		navigate(`/library${suffix ? `?${suffix}` : ""}`);
	}, [navigate, location.search]);

	const openFullView = useCallback(() => {
		if (!selectedId) return;
		const nextParams = new URLSearchParams(location.search);
		nextParams.set("full", "1");
		navigate(`/library/assets/${selectedId}?${nextParams.toString()}`);
	}, [navigate, selectedId, location.search]);

	const askAsset = useCallback(
		(asset: DesktopLibraryAsset) => {
			goToAsset(asset.id);
			setComposerFocusSignal((value) => value + 1);
		},
		[goToAsset],
	);

	const editMetadata = useCallback(
		(asset: DesktopLibraryAsset) => {
			goToAsset(asset.id);
			setFocusRequest({ field: "metadata", signal: Date.now() });
		},
		[goToAsset],
	);

	const editTags = useCallback(
		(asset: DesktopLibraryAsset) => {
			goToAsset(asset.id);
			setFocusRequest({ field: "tags", signal: Date.now() });
		},
		[goToAsset],
	);

	const favoriteWrites = useRef(new Set<string>());
	const toggleFavorite = useCallback(
		(asset: DesktopLibraryAsset) => {
			if (favoriteWrites.current.has(asset.id)) return;
			favoriteWrites.current.add(asset.id);
			update.mutate(
				{ id: asset.id, fields: { favorite: !asset.favorite } },
				{
					onSettled: () => {
						favoriteWrites.current.delete(asset.id);
					},
					onError: (error) => {
						showErrorToast(
							error instanceof Error && error.message
								? error.message
								: t("ui.library.preview.not_saved"),
						);
					},
				},
			);
		},
		[update],
	);

	const openConversationFor = useCallback(
		(sessionId: string) => void openConversation(navigate, sessionId),
		[navigate],
	);

	const filterSession = useCallback(
		(sessionId: string) => {
			setFilters((current) => ({ ...current, session: sessionId }));
			navigate("/library");
		},
		[navigate],
	);

	const prefetchAsset = useCallback(
		(id: string) => {
			if (!queryClient.provided || !enabled) return;
			if (prefetchTimerRef.current !== null) {
				window.clearTimeout(prefetchTimerRef.current);
			}
			prefetchTimerRef.current = window.setTimeout(() => {
				prefetchTimerRef.current = null;
				void prefetchLibraryAsset(queryClient.client, id);
			}, DETAIL_HOVER_PREFETCH_MS);
		},
		[enabled, queryClient],
	);

	const actions = useMemo<LibraryCardActions>(
		() => ({
			onSelect: goToAsset,
			onAsk: askAsset,
			onEditMetadata: editMetadata,
			onEditTags: editTags,
			onToggleFavorite: toggleFavorite,
			onOpenConversation: openConversationFor,
			onFilterSession: filterSession,
			onPrefetch: prefetchAsset,
		}),
		[
			askAsset,
			editMetadata,
			editTags,
			filterSession,
			goToAsset,
			openConversationFor,
			prefetchAsset,
			toggleFavorite,
		],
	);

	const clearAllFilters = useCallback(() => {
		setFilters((current) => ({
			...NO_LIBRARY_FILTERS,
			sort: current.sort,
			order: current.order,
		}));
		setSearch("");
	}, []);

	const handleFiltersChange = useCallback((next: LibraryListFilters) => {
		setFilters(next);
		setSearch(next.q);
	}, []);

	const handleAskSelected = useCallback(() => {
		setComposerFocusSignal((value) => value + 1);
	}, []);

	const handleToggleSelectedFavorite = useCallback(() => {
		if (selected) toggleFavorite(selected);
	}, [selected, toggleFavorite]);

	/*
	 * KEYBOARD: `/` and Cmd/Ctrl+F search, j/k move, Esc close preview, g view toggle.
	 */
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			const target = event.target instanceof HTMLElement ? event.target : null;
			if (target?.closest('[role="dialog"], [role="menu"]')) return;
			const typing =
				target?.tagName === "INPUT" ||
				target?.tagName === "TEXTAREA" ||
				target?.isContentEditable;
			if (
				(event.key === "f" && (event.metaKey || event.ctrlKey)) ||
				(event.key === "/" && !typing)
			) {
				event.preventDefault();
				searchRef.current?.focus();
				return;
			}
			if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
			if (event.key === "Escape") {
				if (selectedId || selected) goBack();
				return;
			}
			if (event.key.toLowerCase() === "g") {
				event.preventDefault();
				setView((current) => (current === "grid" ? "list" : "grid"));
				return;
			}
			if (event.key.toLowerCase() === "j" || event.key.toLowerCase() === "k") {
				if (standalone || rows.length === 0) return;
				event.preventDefault();
				const index = selectedId
					? rows.findIndex((row) => row.id === selectedId)
					: -1;
				const delta = event.key.toLowerCase() === "j" ? 1 : -1;
				const next = Math.min(
					Math.max(
						index === -1 ? (delta === 1 ? 0 : rows.length - 1) : index + delta,
						0,
					),
					rows.length - 1,
				);
				goToAsset(rows[next].id);
			}
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [goBack, goToAsset, rows, selected, selectedId, standalone]);

	const activeChips = useMemo<LibraryActiveChip[]>(() => {
		const chips: LibraryActiveChip[] = [];
		if (search.trim()) {
			chips.push({
				key: "search",
				label: `${t("ui.library.page.search")}: ${search.trim()}`,
				clear: () => setSearch(""),
			});
		}
		if (filters.category) {
			const known = LIBRARY_CATEGORIES.find(
				(category) => category.key === filters.category,
			);
			chips.push({
				key: "category",
				label: known ? t(known.labelKey) : filters.category,
				clear: () =>
					setFilters((current) => ({ ...current, category: undefined })),
			});
		}
		if (filters.originGroup) {
			chips.push({
				key: "origin",
				label: t(originGroupLabelKey(filters.originGroup)),
				clear: () =>
					setFilters((current) => ({ ...current, originGroup: undefined })),
			});
		}
		if (filters.status) {
			const statusKey =
				filters.status === "highlighted"
					? "ui.library.status.highlighted"
					: filters.status === "unorganized"
						? "ui.library.status.unorganized"
						: "ui.library.status.favorites";
			chips.push({
				key: "status",
				label: t(statusKey),
				clear: () =>
					setFilters((current) => ({ ...current, status: undefined })),
			});
		}
		if (filters.highlighted && filters.status !== "highlighted") {
			chips.push({
				key: "highlighted",
				label: t("ui.library.status.highlighted"),
				clear: () =>
					setFilters((current) => ({ ...current, highlighted: false })),
			});
		}
		if (filters.tag) {
			chips.push({
				key: "tag",
				label: `${t("ui.library.filter.tags")}: ${filters.tag}`,
				clear: () => setFilters((current) => ({ ...current, tag: undefined })),
			});
		}
		if (filters.session) {
			chips.push({
				key: "session",
				label: t("ui.library.filter.one_conversation"),
				clear: () =>
					setFilters((current) => ({ ...current, session: undefined })),
			});
		}
		if (filters.scope !== "final") {
			chips.push({
				key: "scope",
				label: `${t("ui.library.filter.scope")}: ${t("ui.library.filter.scope_all")}`,
				clear: () => setFilters((current) => ({ ...current, scope: "final" })),
			});
		}
		return chips;
	}, [
		filters.category,
		filters.highlighted,
		filters.originGroup,
		filters.scope,
		filters.session,
		filters.status,
		filters.tag,
		search,
	]);

	if (!enabled) {
		return (
			<div className="flex h-full flex-col gap-8 p-6">
				<PageHeader variant="compact" title={t("ui.library.page.title")} />
				{capabilities.isLoading ? (
					<div className="flex justify-center py-16">
						<Spinner label={t("ui.library.page.checking")} />
					</div>
				) : (
					<Alert variant="warning">{t("ui.library.page.unavailable")}</Alert>
				)}
			</div>
		);
	}

	const allScopeTotal = librarianStatus.data?.library?.total ?? null;
	const empty = rows.length === 0 && !listing.isLoading;
	const matching =
		hasActiveFilters(filters) ||
		filters.scope !== "final" ||
		Boolean(search.trim());
	const listingErrorText =
		listing.error instanceof Error && listing.error.message
			? listing.error.message
			: t("ui.library.page.load_failed");

	const buildingBanner =
		lastPage?.state === "building" ? (
			<div
				data-library-building=""
				className="flex h-4 items-center gap-2 text-meta text-ink-muted"
				aria-live="polite"
			>
				<span>
					{t("ui.library.page.building", {
						scanned: String(lastPage.scan.sessions_scanned),
						total: String(lastPage.scan.sessions_total),
					})}
				</span>
			</div>
		) : null;

	return (
		<div
			ref={workspaceRef}
			data-library-page=""
			data-glass-region="canvas"
			className="flex min-h-0 flex-1 overflow-hidden bg-canvas"
		>
			{!standalone && (
				<div className="flex min-w-0 flex-1 flex-col">
					<LibraryToolbar
						enabled={enabled}
						nowMs={clock}
						filters={filters}
						onFiltersChange={handleFiltersChange}
						search={search}
						onSearchChange={setSearch}
						searchRef={searchRef}
						view={view}
						onViewChange={setView}
						counts={lastPage?.counts}
						tags={lastPage?.tags ?? []}
						total={total}
						scopeTotal={allScopeTotal}
						activeChips={activeChips}
						onClearAllFilters={clearAllFilters}
						buildingBanner={buildingBanner}
					/>

					<div className="flex min-h-0 flex-1">
						<section
							ref={resultsRef}
							data-library-results=""
							data-lo-pane-edge-cues=""
							aria-label={t("ui.library.page.results")}
							aria-busy={listing.isLoading || listing.isFetching}
							onScroll={(event) => {
								libraryViewMemory.scrollTop = event.currentTarget.scrollTop;
							}}
							className="min-w-0 flex-1 overflow-y-auto px-5 py-3 sm:px-6 [scrollbar-gutter:stable]"
						>
							{listing.isLoading ? (
								<LibraryGridSkeleton view={view} />
							) : listing.isError && rows.length === 0 ? (
								<div className="flex flex-col items-start gap-3 py-10">
									<Alert variant="warning">{listingErrorText}</Alert>
									<Button
										variant="secondary"
										size="sm"
										onClick={() => void listing.refetch()}
									>
										<RefreshCw aria-hidden="true" />
										{t("ui.library.page.retry")}
									</Button>
								</div>
							) : empty ? (
								<div className="flex flex-col items-center gap-3 py-16 text-center">
									<LibraryBig
										size={24}
										aria-hidden="true"
										className="text-ink-dim"
									/>
									<p className="text-body text-ink">
										{matching
											? `${t("ui.library.page.no_matches")}: ${activeChips
													.map((chip) => chip.label)
													.join(" + ")}`
											: t("ui.library.page.empty_title")}
									</p>
									<p className="max-w-90 text-body-sm text-ink-muted">
										{matching
											? t("ui.library.page.no_matches_detail")
											: t("ui.library.page.empty_detail")}
									</p>
									{matching && (
										<Button
											variant="secondary"
											size="sm"
											onClick={clearAllFilters}
										>
											{t("ui.library.page.clear_all")}
										</Button>
									)}
								</div>
							) : (
								<>
									{listing.isRefetchError && (
										<Alert
											variant="warning"
											role="alert"
											data-library-partial-error=""
											className="mb-3 items-center gap-2 py-2"
										>
											<div
												data-library-partial-row=""
												className="flex w-full min-w-0 items-center gap-2"
											>
												<span className="min-w-0 flex-1">
													{listingErrorText}
												</span>
												<Button
													variant="secondary"
													size="sm"
													className="shrink-0"
													onClick={() => void listing.refetch()}
												>
													<RefreshCw aria-hidden="true" />
													{t("ui.library.page.retry")}
												</Button>
											</div>
										</Alert>
									)}
									<LibraryGrid
										assets={rows}
										selectedId={selectedId}
										view={view}
										nowMs={clock}
										hasMore={Boolean(listing.hasNextPage)}
										loadingMore={listing.isFetchingNextPage}
										onLoadMore={loadMore}
										{...actions}
									/>
									{listing.isFetchNextPageError && (
										<div className="flex items-center gap-2 py-3 text-meta text-ink-muted">
											<span>{t("ui.library.page.load_more_failed")}</span>
											<Button variant="ghost" size="sm" onClick={loadMore}>
												{t("ui.library.page.retry")}
											</Button>
										</div>
									)}
								</>
							)}
						</section>
					</div>
				</div>
			)}

			{dockEligible && selected && (
				<>
					<ResizableDivider
						sidebarWidth={dockWidth}
						onSidebarWidthChange={updateDockWidth}
						minWidth={DOCK_MIN_WIDTH_PX}
						maxWidth={maxDockWidth}
						side="left"
						homeEnd="value"
						onDoubleClick={() => updateDockWidth(DOCK_DEFAULT_WIDTH_PX)}
						label={t("ui.library.page.resize_preview")}
					/>
					<aside
						data-library-dock=""
						data-glass-region="pane"
						style={{ width: dockWidth }}
						className="flex h-full shrink-0 bg-surface"
						aria-label={t("ui.library.page.preview")}
					>
						<LibraryPreview
							asset={selected}
							nowMs={clock}
							onClose={goBack}
							onOpenConversation={openConversationFor}
							onFilterSession={filterSession}
							onAsk={handleAskSelected}
							onToggleFavorite={handleToggleSelectedFavorite}
							composerFocusSignal={composerFocusSignal}
							focusRequest={focusRequest}
							onExpand={openFullView}
							mediaSiblings={mediaSiblings}
						/>
					</aside>
				</>
			)}

			{standalone && (
				<div
					data-glass-region="pane"
					className="min-w-0 flex-1 bg-canvas"
					aria-label={t("ui.library.page.preview")}
				>
					{selectedMissing ? (
						<UnavailableAsset onBack={goBack} />
					) : selected ? (
						<LibraryPreview
							asset={selected}
							nowMs={clock}
							onClose={goBack}
							onOpenConversation={openConversationFor}
							onFilterSession={filterSession}
							onAsk={handleAskSelected}
							onToggleFavorite={handleToggleSelectedFavorite}
							composerFocusSignal={composerFocusSignal}
							focusRequest={focusRequest}
							mediaSiblings={mediaSiblings}
							standalone
						/>
					) : (
						<div className="flex h-full items-center justify-center">
							<Spinner label={t("ui.library.preview.loading")} />
						</div>
					)}
				</div>
			)}
		</div>
	);
};
