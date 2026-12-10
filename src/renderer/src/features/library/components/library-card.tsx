/**
 * The Library editorial masonry grid, compact list rows, and loading skeletons.
 *
 * EDITORIAL CARD GRAMMAR:
 * - Zero stacked metadata footers under grid cards.
 * - Images are headerless full-bleed with clamped natural aspect ratios,
 *   hover-revealed title scrim, and floating top-end controls.
 * - Documents/Markdown/PDF/Code/Text/DOCX use a portrait 4:5 frame;
 *   Spreadsheets/Presentations/HTML/Video use a landscape 16:9 frame. Each
 *   carries a slim 40px internal top header whose title fades smoothly under
 *   the trailing hover actions via a logical RTL-aware CSS mask (zero jump).
 * - Audio cards keep a 40px header select button beside a sibling compact
 *   `SoundPlayer` well so transport controls are never nested inside a button.
 *
 * DETERMINISTIC SHORTEST-COLUMN MASONRY:
 * Distributes items left-to-right into 1..6 columns using deterministic
 * aspect-ratio weights measured by ResizeObserver on the grid container.
 * Appending page 2 on infinite scroll never reshuffles earlier columns.
 */

import { SoundPlayer } from "@features/chat/canonical/sound-player";
import { rowCurrent } from "@features/chat/components/chat-sidebar";
import { RemoteFileMark } from "@features/chat/components/remote-file-mark";
import { Spinner } from "@shared/components/common/spinner";
import { Button, Tooltip } from "@shared/components/ui";
import { useEverInView } from "@shared/hooks/use-ever-in-view";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Heart, LoaderCircle, Star } from "lucide-react";
import type { FC } from "react";
import {
	memo,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { DesktopLibraryAsset } from "../../../../../shared/desktop-control-contract";
import {
	useLibraryBytes,
	useLibraryThumbnailUrl,
	useLibraryWaveform,
	useObjectUrl,
} from "../hooks/use-library-queries";
import {
	absoluteDate,
	assetDisplayName,
	assetSubtitle,
	formatBytes,
	libraryKindLabel,
	originGroupLabelKey,
	relativeTime,
	remoteDevice,
} from "../library-model";
import { LibraryAssetMenu } from "./library-asset-menu";
import {
	ImageCardPreview,
	LibraryCardPreview,
	cardAspectRatio,
	cardUsesThumbnail,
} from "./library-card-preview";
import { KindGlyph } from "./library-glyph";

export type LibraryCardActions = {
	onSelect: (id: string) => void;
	onAsk: (asset: DesktopLibraryAsset) => void;
	onEditMetadata: (asset: DesktopLibraryAsset) => void;
	onEditTags: (asset: DesktopLibraryAsset) => void;
	onToggleFavorite: (asset: DesktopLibraryAsset) => void;
	onOpenConversation: (sessionId: string) => void;
	onFilterSession: (sessionId: string) => void;
	/** Optional debounced hover/focus detail prefetcher owned by LibraryPage. */
	onPrefetch?: (id: string) => void;
};

/** Responsive masonry column count from measured container width. */
export function masonryColumnCount(widthPx: number): number {
	if (widthPx <= 0) return 3;
	if (widthPx < 440) return 1;
	if (widthPx < 680) return 2;
	if (widthPx < 960) return 3;
	if (widthPx < 1280) return 4;
	if (widthPx < 1560) return 5;
	return 6;
}

/**
 * Deterministic shortest-column allocator.
 *
 * Walks `assets` in order, assigning each asset to the column with the lowest
 * accumulated normalized height (`1 / aspectRatio` + header weight). Guarantees
 * chronological left-to-right reading order and zero column reshuffling when
 * subsequent infinite-scroll pages append.
 */
export function distributeMasonryColumns(
	assets: readonly DesktopLibraryAsset[],
	columnCount: number,
): DesktopLibraryAsset[][] {
	const count = Math.max(1, Math.floor(columnCount));
	const columns: DesktopLibraryAsset[][] = Array.from(
		{ length: count },
		() => [],
	);
	const heights = new Array<number>(count).fill(0);
	for (const asset of assets) {
		let target = 0;
		for (let i = 1; i < count; i += 1) {
			if (heights[i] < heights[target]) target = i;
		}
		columns[target].push(asset);
		const aspect = cardAspectRatio(asset);
		const headerExtra = asset.kind === "image" ? 0 : 0.18;
		heights[target] += 1 / aspect + headerExtra;
	}
	return columns;
}

/**
 * The asset's kind as the user reads it, subscribed at the leaf so a locale
 * change repaints mounted cards and rows without new props.
 */
const KindLabel: FC<{ kind: string }> = ({ kind }) => {
	useI18nLocale();
	return <>{libraryKindLabel(kind)}</>;
};

/** At-rest favorite heart mark (always visible when `asset.favorite` is true). */
const FavoriteMark: FC = () => (
	<span
		className="flex size-5 shrink-0 items-center justify-center rounded-full bg-elevated/90"
		title={t("ui.library.menu.favorite")}
		data-library-favorite-mark=""
	>
		<Heart size={12} aria-hidden="true" className="fill-current text-accent" />
	</span>
);

const HighlightMark: FC = () => (
	<span
		className="flex size-5 shrink-0 items-center justify-center rounded-full bg-elevated/85"
		title={t("ui.library.card.highlighted")}
	>
		<Star size={12} aria-hidden="true" className="fill-current text-ink-dim" />
	</span>
);

/** Compact 36x36 thumbnail or icon tile for `LibraryRow` list view. */
const RowThumbnail: FC<{ asset: DesktopLibraryAsset }> = memo(({ asset }) => {
	const [thumbRef, near] = useEverInView("240px");
	const wantsThumb = cardUsesThumbnail(asset) && near;
	const source = useLibraryThumbnailUrl(asset.id, wantsThumb, 160);
	return (
		<div
			ref={thumbRef}
			className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-md bg-sunken/70"
		>
			{source ? (
				<img
					src={source}
					alt=""
					loading="lazy"
					decoding="async"
					className="size-full object-cover"
				/>
			) : (
				<KindGlyph kind={asset.kind} size={16} className="text-ink-dim" />
			)}
		</div>
	);
});
RowThumbnail.displayName = "RowThumbnail";

/**
 * Slim 40px internal card header for non-image editorial cards.
 *
 * On hover/focus-within, a trailing logical CSS mask fades the title cleanly
 * under the floating action buttons without changing layout width.
 */
const CardHeaderBar: FC<{ asset: DesktopLibraryAsset }> = ({ asset }) => (
	<div
		aria-hidden="true"
		className="flex h-10 w-full shrink-0 items-center gap-2 border-b border-hairline/30 px-3"
	>
		<KindGlyph kind={asset.kind} size={14} className="shrink-0 text-ink-dim" />
		<span className="min-w-0 flex-1 truncate text-body-sm font-medium text-ink group-focus-within:[mask-image:linear-gradient(to_right,black_calc(100%-64px),transparent_calc(100%-6px))] group-hover:[mask-image:linear-gradient(to_right,black_calc(100%-64px),transparent_calc(100%-6px))] group-has-[[data-state=open]]:[mask-image:linear-gradient(to_right,black_calc(100%-64px),transparent_calc(100%-6px))] rtl:group-focus-within:[mask-image:linear-gradient(to_left,black_calc(100%-64px),transparent_calc(100%-6px))] rtl:group-hover:[mask-image:linear-gradient(to_left,black_calc(100%-64px),transparent_calc(100%-6px))] rtl:group-has-[[data-state=open]]:[mask-image:linear-gradient(to_left,black_calc(100%-64px),transparent_calc(100%-6px))]">
			{assetDisplayName(asset)}
		</span>
		{asset.remote ? <RemoteFileMark device={remoteDevice(asset)} /> : null}
		{asset.favorite ? (
			<span className="shrink-0 group-focus-within:opacity-0 group-hover:opacity-0 group-has-[[data-state=open]]:opacity-0">
				<FavoriteMark />
			</span>
		) : null}
	</div>
);

/**
 * Audio waveform card well: lazy-loaded near viewport (or click-to-play for
 * remote mesh assets, matching core §5 "no per-view mesh fetch").
 */
const CardAudioWell: FC<{ asset: DesktopLibraryAsset }> = memo(({ asset }) => {
	const [wellRef, near] = useEverInView("300px");
	const [armed, setArmed] = useState(false);
	const wantsBytes = asset.exists && (asset.remote ? armed : near);
	const content = useLibraryBytes(asset.id, "content", wantsBytes);
	const peaks = useLibraryWaveform(asset.id, wantsBytes);
	const source = useObjectUrl(
		content.bytes,
		content.mimeType || asset.ref.content_type,
	);
	return (
		<div
			ref={wellRef}
			data-library-audio-well=""
			className="relative flex aspect-[16/7] w-full shrink-0 items-center justify-center overflow-hidden bg-sunken/35 px-3"
		>
			{source ? (
				<SoundPlayer
					variant="compact"
					ownerId={`sound:library:${asset.id}`}
					src={source}
					label={assetDisplayName(asset)}
					peaks={peaks}
					durationHint={asset.duration_s}
				/>
			) : asset.remote && asset.exists && !armed ? (
				<button
					type="button"
					data-library-remote-play=""
					aria-label={t("ui.canvas.files.remotePlay", {
						device: remoteDevice(asset),
					})}
					title={t("ui.canvas.files.remotePlay", {
						device: remoteDevice(asset),
					})}
					onClick={(event) => {
						event.stopPropagation();
						setArmed(true);
					}}
					className="flex size-full items-center justify-center rounded-sm text-ink-dim hover:text-ink"
				>
					<KindGlyph kind={asset.kind} size={24} />
				</button>
			) : armed && content.loading ? (
				<Spinner
					size="sm"
					label={t("ui.canvas.files.remoteFetching", {
						device: remoteDevice(asset),
					})}
				/>
			) : (
				<KindGlyph kind={asset.kind} size={24} className="text-ink-dim" />
			)}
		</div>
	);
});
CardAudioWell.displayName = "CardAudioWell";

/**
 * Floating top-end hover actions (favorite toggle + overflow menu).
 *
 * On headerless media cards, the resting `<FavoriteMark />` anchors directly at
 * `top-2 end-2` and the action pill swaps into that exact corner on hover,
 * focus, open menu, or coarse touch — avoiding any dead horizontal offset.
 */
const CardFloatingActions: FC<{
	asset: DesktopLibraryAsset;
	actions: LibraryCardActions;
	overMedia?: boolean;
}> = ({ asset, actions, overMedia = false }) => (
	<>
		{overMedia && asset.favorite && (
			<span className="pointer-events-none absolute top-2 end-2 z-20 group-focus-within:hidden group-hover:hidden group-has-[[data-state=open]]:hidden [@media(pointer:coarse)]:hidden">
				<FavoriteMark />
			</span>
		)}
		<div className="pointer-events-auto absolute top-1.5 end-1.5 z-20 hidden items-center gap-0.5 rounded-sm bg-elevated/95 p-0.5 group-focus-within:flex group-hover:flex group-has-[[data-state=open]]:flex [@media(pointer:coarse)]:flex">
			<Tooltip
				content={
					asset.favorite
						? t("ui.library.menu.unfavorite")
						: t("ui.library.menu.favorite")
				}
			>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-pressed={asset.favorite}
					aria-label={
						asset.favorite
							? t("ui.library.menu.unfavorite")
							: t("ui.library.menu.favorite")
					}
					onClick={(event) => {
						event.stopPropagation();
						actions.onToggleFavorite(asset);
					}}
					className="size-6 rounded-xs"
				>
					<Heart
						size={14}
						aria-hidden="true"
						className={asset.favorite ? "fill-current text-accent" : undefined}
					/>
				</Button>
			</Tooltip>
			<LibraryAssetMenu
				asset={asset}
				onAsk={() => actions.onAsk(asset)}
				onEditMetadata={() => actions.onEditMetadata(asset)}
				onEditTags={() => actions.onEditTags(asset)}
				onToggleFavorite={() => actions.onToggleFavorite(asset)}
				onOpenConversation={actions.onOpenConversation}
				onFilterSession={actions.onFilterSession}
				triggerClassName="size-6 rounded-xs"
			/>
		</div>
	</>
);

/** One editorial grid card. */
export const LibraryCard: FC<
	LibraryCardActions & { asset: DesktopLibraryAsset; selected: boolean }
> = memo(({ asset, selected, ...actions }) => {
	const isImage = asset.kind === "image";
	const isAudio = asset.kind === "audio";
	const handlePrefetch = actions.onPrefetch
		? () => actions.onPrefetch?.(asset.id)
		: undefined;

	return (
		<article
			data-library-card-id={asset.id}
			data-glass-block=""
			onPointerEnter={handlePrefetch}
			className={cn(
				"group relative flex flex-col overflow-hidden rounded-md bg-surface",
				selected && rowCurrent,
			)}
		>
			{/*
			 * Primary select control is ALWAYS a direct `> button` child so card
			 * activation and keyboard navigation stay uniform across every kind.
			 * For audio, only the 40px header is the select button; the waveform
			 * well sits below as a sibling so Play/Seek never trigger selection.
			 */}
			<button
				type="button"
				onClick={() => actions.onSelect(asset.id)}
				onFocus={handlePrefetch}
				aria-pressed={selected}
				className="flex w-full flex-col text-start focus-visible:outline-offset-[-2px]"
			>
				<span className="sr-only">
					{assetDisplayName(asset)} — <KindLabel kind={asset.kind} />
				</span>
				{isImage ? (
					<div aria-hidden="true" className="relative w-full">
						<ImageCardPreview asset={asset} />
						{asset.highlighted && (
							<div className="pointer-events-none absolute top-2 start-2 z-10">
								<HighlightMark />
							</div>
						)}
						{asset.remote && (
							<div className="pointer-events-none absolute start-2 bottom-2 z-10">
								<RemoteFileMark device={remoteDevice(asset)} />
							</div>
						)}
					</div>
				) : isAudio ? (
					<CardHeaderBar asset={asset} />
				) : (
					<>
						<CardHeaderBar asset={asset} />
						<div aria-hidden="true" className="w-full">
							<LibraryCardPreview asset={asset} />
						</div>
					</>
				)}
			</button>

			{isAudio && <CardAudioWell asset={asset} />}

			{/* Soft zero-layout-shift hover veil */}
			<span
				aria-hidden="true"
				className="pointer-events-none absolute inset-0 z-10 rounded-md bg-ink/[0.025] opacity-0 transition-opacity duration-fast group-hover:opacity-100 dark:bg-ink/[0.04]"
			/>

			<CardFloatingActions
				asset={asset}
				actions={actions}
				overMedia={isImage}
			/>
		</article>
	);
});
LibraryCard.displayName = "LibraryCard";

/** One sleek compact 48px list row (`@container` responsive columns). */
export const LibraryRow: FC<
	LibraryCardActions & {
		asset: DesktopLibraryAsset;
		selected: boolean;
		nowMs?: number;
	}
> = memo(({ asset, selected, nowMs, ...actions }) => {
	const handlePrefetch = actions.onPrefetch
		? () => actions.onPrefetch?.(asset.id)
		: undefined;
	const subtitle = assetSubtitle(asset);
	const displayName = assetDisplayName(asset);
	const showSubtitle = Boolean(subtitle && subtitle !== displayName);
	const visibleTags = asset.tags.slice(0, 2);
	const dateText = nowMs
		? relativeTime(asset.last_seen_at || asset.modified_at, nowMs)
		: absoluteDate(asset.modified_at || asset.last_seen_at);

	return (
		<article
			data-library-card-id={asset.id}
			data-glass-block=""
			onPointerEnter={handlePrefetch}
			className={cn(
				"group relative flex h-12 items-center gap-3 rounded-md bg-surface px-2.5",
				selected && rowCurrent,
			)}
		>
			<button
				type="button"
				onClick={() => actions.onSelect(asset.id)}
				onFocus={handlePrefetch}
				aria-pressed={selected}
				className="flex min-w-0 flex-1 items-center gap-3 text-start focus-visible:outline-offset-1"
			>
				<RowThumbnail asset={asset} />

				{/* Name + optional muted filename — strictly aligned across every row */}
				<div className="flex min-w-0 flex-1 items-center gap-2">
					<span className="truncate text-body-sm font-medium text-ink">
						{displayName}
					</span>
					{showSubtitle && (
						<span className="hidden min-w-0 truncate text-meta text-ink-dim @[580px]:inline">
							{subtitle}
						</span>
					)}
				</div>

				{/* Fixed-width inline tags column so trailing columns stay aligned */}
				<div className="hidden w-36 shrink-0 items-center justify-end gap-1 @[680px]:flex">
					{visibleTags.map((tag) => (
						<span
							key={tag.id}
							className="max-w-20 truncate rounded-sm bg-sunken/80 px-1.5 py-0.5 text-meta text-ink-muted"
						>
							{tag.name}
						</span>
					))}
					{asset.tags.length > visibleTags.length && (
						<span className="text-meta tabular-nums text-ink-dim">
							+{asset.tags.length - visibleTags.length}
						</span>
					)}
				</div>

				{/* Kind */}
				<span className="w-24 shrink-0 truncate text-meta text-ink-muted max-sm:sr-only">
					<KindLabel kind={asset.kind} />
				</span>

				{/* Source */}
				<span className="hidden w-20 shrink-0 truncate text-meta text-ink-dim @[780px]:block">
					{t(originGroupLabelKey(asset.origin_group))}
				</span>

				{/* Date */}
				<span className="hidden w-20 shrink-0 text-end text-meta tabular-nums text-ink-dim @[900px]:block">
					{dateText}
				</span>

				{/* Size */}
				<span className="w-16 shrink-0 text-end text-meta tabular-nums text-ink-dim">
					<bdi>{formatBytes(asset.size_bytes)}</bdi>
				</span>

				{asset.remote ? <RemoteFileMark device={remoteDevice(asset)} /> : null}
				<span className="flex w-5 shrink-0 items-center justify-center">
					{asset.highlighted ? (
						<Star
							size={12}
							aria-hidden="true"
							className="fill-current text-ink-dim"
						/>
					) : null}
				</span>
				<span className="flex w-5 shrink-0 items-center justify-center">
					{asset.favorite ? <FavoriteMark /> : null}
				</span>
			</button>

			<LibraryAssetMenu
				asset={asset}
				onAsk={() => actions.onAsk(asset)}
				onEditMetadata={() => actions.onEditMetadata(asset)}
				onEditTags={() => actions.onEditTags(asset)}
				onToggleFavorite={() => actions.onToggleFavorite(asset)}
				onOpenConversation={actions.onOpenConversation}
				onFilterSession={actions.onFilterSession}
			/>
		</article>
	);
});
LibraryRow.displayName = "LibraryRow";

/** The masonry grid / compact list, pagination sentinel, and loading tail. */
export const LibraryGrid: FC<
	LibraryCardActions & {
		assets: DesktopLibraryAsset[];
		selectedId: string | null;
		view: "grid" | "list";
		nowMs?: number;
		hasMore: boolean;
		loadingMore: boolean;
		onLoadMore: () => void;
	}
> = memo(
	({
		assets,
		selectedId,
		view,
		nowMs,
		hasMore,
		loadingMore,
		onLoadMore,
		...actions
	}) => {
		const containerRef = useRef<HTMLDivElement>(null);
		const sentinel = useRef<HTMLDivElement>(null);
		const [columnCount, setColumnCount] = useState(() => masonryColumnCount(0));

		useLayoutEffect(() => {
			if (view !== "grid") return;
			const node = containerRef.current;
			if (!node) return;
			const updateWidth = (next: number) => {
				const nextCols = masonryColumnCount(next);
				setColumnCount((prev) => (prev === nextCols ? prev : nextCols));
			};
			updateWidth(node.getBoundingClientRect().width);
			const observer = new ResizeObserver((entries) => {
				const entry = entries[0];
				if (entry) updateWidth(entry.contentRect.width);
			});
			observer.observe(node);
			return () => observer.disconnect();
		}, [view]);

		const columns = useMemo(
			() =>
				view === "grid" ? distributeMasonryColumns(assets, columnCount) : [],
			[assets, columnCount, view],
		);

		// biome-ignore lint/correctness/useExhaustiveDependencies: re-arm observer when tail availability or length changes.
		useEffect(() => {
			const node = sentinel.current;
			if (!node || !hasMore) return;
			const observer = new IntersectionObserver(
				(entries) => {
					if (entries.some((entry) => entry.isIntersecting)) onLoadMore();
				},
				{ rootMargin: "600px 0px" },
			);
			observer.observe(node);
			return () => observer.disconnect();
		}, [hasMore, onLoadMore, assets.length]);

		return (
			<div ref={containerRef} className="@container flex flex-col gap-4">
				{view === "grid" ? (
					<div
						data-library-masonry=""
						data-library-columns={columnCount}
						className="flex items-start gap-3 sm:gap-4"
					>
						{columns.map((column, colIndex) => (
							<div
								// biome-ignore lint/suspicious/noArrayIndexKey: fixed column slot indices
								key={colIndex}
								className="flex min-w-0 flex-1 flex-col gap-3 sm:gap-4"
							>
								{column.map((asset) => (
									<LibraryCard
										key={asset.id}
										asset={asset}
										selected={asset.id === selectedId}
										{...actions}
									/>
								))}
							</div>
						))}
					</div>
				) : (
					<div className="flex flex-col gap-1.5">
						{assets.map((asset) => (
							<LibraryRow
								key={asset.id}
								asset={asset}
								selected={asset.id === selectedId}
								nowMs={nowMs}
								{...actions}
							/>
						))}
					</div>
				)}
				<div ref={sentinel} className="flex justify-center py-6">
					{loadingMore && (
						<span className="flex items-center gap-2 text-body-sm text-ink-muted">
							<LoaderCircle
								size={14}
								aria-hidden="true"
								className="motion-safe:animate-spin"
							/>
							{t("ui.library.grid.loading_more")}
						</span>
					)}
					{!loadingMore && hasMore && (
						<Button variant="ghost" size="sm" onClick={onLoadMore}>
							{t("ui.library.grid.load_more")}
						</Button>
					)}
				</div>
			</div>
		);
	},
);
LibraryGrid.displayName = "LibraryGrid";

const SKELETON_ASPECTS = [
	"aspect-[4/5]",
	"aspect-[16/9]",
	"aspect-[4/3]",
	"aspect-[4/5]",
	"aspect-[16/9]",
	"aspect-[3/4]",
	"aspect-[4/3]",
	"aspect-[4/5]",
	"aspect-[16/9]",
	"aspect-[4/5]",
	"aspect-[4/3]",
	"aspect-[16/9]",
] as const;

/** The first-page skeleton matching the editorial masonry & compact list rhythm. */
export const LibraryGridSkeleton: FC<{ view: "grid" | "list" }> = ({
	view,
}) => {
	if (view === "list") {
		return (
			<div
				className="flex flex-col gap-1.5"
				aria-hidden="true"
				data-library-skeleton=""
			>
				{Array.from({ length: 10 }, (_, index) => (
					<div
						// biome-ignore lint/suspicious/noArrayIndexKey: static skeleton slot
						key={index}
						className="flex h-12 items-center gap-3 rounded-md bg-surface px-2.5"
					>
						<div className="size-9 shrink-0 rounded-sm bg-sunken" />
						<div className="h-3 w-1/3 rounded-xs bg-sunken" />
						<div className="ms-auto h-3 w-16 rounded-xs bg-sunken" />
					</div>
				))}
			</div>
		);
	}
	return (
		<div
			className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] items-start gap-3 sm:gap-4"
			aria-hidden="true"
			data-library-skeleton=""
		>
			{SKELETON_ASPECTS.map((aspectClass, index) => (
				<div
					// biome-ignore lint/suspicious/noArrayIndexKey: static skeleton slot
					key={index}
					className={cn("overflow-hidden rounded-md bg-surface", aspectClass)}
				>
					<div className="h-10 border-b border-hairline/30 px-3 flex items-center gap-2">
						<div className="size-3.5 rounded-xs bg-sunken" />
						<div className="h-3 w-2/3 rounded-xs bg-sunken" />
					</div>
					<div className="flex flex-col gap-2 p-3.5">
						<div className="h-3 w-3/4 rounded-xs bg-sunken/80" />
						<div className="h-3 w-full rounded-xs bg-sunken/60" />
						<div className="h-3 w-1/2 rounded-xs bg-sunken/60" />
					</div>
				</div>
			))}
		</div>
	);
};
