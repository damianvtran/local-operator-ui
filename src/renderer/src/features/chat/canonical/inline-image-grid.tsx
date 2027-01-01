import { ImageLightbox } from "@shared/components/common/image-lightbox";
import {
	type FileBlobState,
	previewFailureReason,
	useFileBlobUrl,
} from "@shared/hooks/use-file-blob-url";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import {
	clampGroupIndex,
	groupPositionLabel,
	wrapGroupIndex,
} from "@shared/lib/image-viewer-model";
import { cn } from "@shared/lib/utils";
import { ImageOff } from "lucide-react";
import { memo, useCallback, useEffect, useId, useRef, useState } from "react";
import { desktopRequestDeadlineMs } from "../../../../../shared/desktop-contract";
import {
	AttachmentFrame,
	AttachmentPlaceholderFill,
	BrokenAttachment,
} from "../components/message-item/attachment-frame";
import { mimeTypeForPath } from "../utils/file-kind";
import { InlineMarkdown, inlinePlainText } from "./inline-markdown";
import type {
	InlineImageGridItem,
	InlineImageGrid as InlineImageGridValue,
} from "./inline-ui-parts";

/**
 * Labeled, aspect-aligned `image_grid` figure for inline UI placements.
 *
 * WHY FIXED ASPECT WELLS. Mixed-aspect screenshots (16:9 desktop, 9:16 phone,
 * square chart) side by side must align row-by-row without cropping their
 * content: every tile reserves a 16:10 `mediaSurface` well and letterboxes the
 * decoded bytes inside it (`object-contain`), so neither decode nor aspect
 * differences ever push a neighbouring tile or caption.
 *
 * WHOSE DISK THE BYTES COME FROM. Only a confirmed local placement allows a
 * read — the same authority `MarkdownRenderer` uses for a local
 * Markdown image's `read-file-bytes` IPC read. On a peer/remote session a bare
 * path names a file on ANOTHER machine's disk, so we never read it off this
 * device (an identical local path could paint an unrelated file); those tiles
 * keep their slot and caption over a tidy unavailable well.
 *
 * NO DUPLICATED FALLBACK. The transcript replaces the sidecar's fallback
 * Markdown `span` with this one widget (`placeMarkdownInserts`), so the caption
 * title and full-width `<img>` paragraphs never render alongside the grid.
 */

type LoadStatus = "loading" | "ready" | "unavailable";

type ItemLoadState = {
	status: LoadStatus;
	url: string | null;
	reason: string | null;
};

const GRID_COLUMNS_CLASS: Record<number, string> = {
	1: "grid-cols-1",
	// Keep 2 columns on normal chat widths; collapse to 1 below ~240px only.
	2: "grid-cols-1 @[240px]:grid-cols-2",
	// Monotonic 1 -> 2 -> 3 -> 4 steps (never a 2 -> 4 jump that halves tile width).
	3: "grid-cols-1 @[240px]:grid-cols-2 @[480px]:grid-cols-3",
	4: "grid-cols-1 @[240px]:grid-cols-2 @[480px]:grid-cols-3 @[760px]:grid-cols-4",
};

const TRAILING_SLASHES_RE = /\/+$/;
const basenameOf = (src: string): string => {
	const trimmed = src.replace(TRAILING_SLASHES_RE, "");
	const slash = trimmed.lastIndexOf("/");
	const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
	return base || src;
};

const captionFor = (item: InlineImageGridItem): string =>
	item.label ?? basenameOf(item.src);

type TileViewProps = {
	item: InlineImageGridItem;
	index: number;
	state: ItemLoadState;
	onOpen: (index: number) => void;
	onDecodeFailure?: (url: string) => void;
	buttonRef: (node: HTMLButtonElement | null) => void;
};

function GridTileView({
	item,
	index,
	state,
	onOpen,
	onDecodeFailure,
	buttonRef,
}: TileViewProps) {
	useI18nLocale();
	const caption = captionFor(item);
	/* The visible caption renders as inline markdown; alt text, the hover
	   title and the expand button's accessible name are plain text. */
	const plainCaption = inlinePlainText(caption);
	const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
	const url = state.status === "ready" ? state.url : null;
	const showImage = url !== null;
	const decoding = showImage && loadedUrl !== url;
	const reason = state.reason ?? t("ui.common.errors.file_unreadable");

	return (
		<figure
			className="flex min-w-0 flex-col gap-1.5"
			data-grid-tile={index}
			data-state={
				showImage
					? "image"
					: state.status === "loading"
						? "loading"
						: "unavailable"
			}
		>
			{!showImage && state.status !== "loading" ? (
				/*
				 * An unreadable tile opens nothing — a button here is a dead control
				 * (and a keyboard tab stop) that zooms into a misleading receipt.
				 * Match `BrokenAttachment`'s non-interactive well instead: `sunken`
				 * ground (not `mediaSurface`, where muted ink falls below 5.0:1 on
				 * light palettes), compact `py-1.5`/`gap-1` + `size-4` glyph so two
				 * clamped lines fit inside a 114x71px 16:10 well without overflow,
				 * and the same 16:10 ratio as sibling tiles so row captions align.
				 */
				<AttachmentFrame className="relative aspect-[16/10] min-h-0 w-full cursor-default rounded-sm">
					<div
						data-image-unavailable=""
						className="flex flex-col items-center justify-center gap-1 px-2 py-1.5 text-center text-meta text-ink-muted"
					>
						<ImageOff aria-hidden="true" className="size-4 shrink-0" />
						<span
							title={reason}
							className="line-clamp-2 [overflow-wrap:anywhere]"
						>
							{reason}
						</span>
					</div>
				</AttachmentFrame>
			) : (
				<button
					ref={buttonRef}
					type="button"
					disabled={!showImage}
					aria-label={t("ui.chat.attachments.expand_aria", {
						name: plainCaption,
					})}
					title={t("ui.chat.attachments.expand_title", { name: plainCaption })}
					onClick={() => onOpen(index)}
					className="group/tile relative block w-full cursor-zoom-in rounded-sm text-start focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
				>
					{/* Wells and focus rings share AttachmentFrame's rounded-sm step so the outline hugs the clipped picture corners. */}
					<AttachmentFrame
						boundary="control"
						className="relative aspect-[16/10] min-h-0 w-full rounded-sm"
					>
						{showImage ? (
							<img
								src={url}
								alt={plainCaption}
								loading="lazy"
								decoding="async"
								draggable={false}
								className="h-full w-full object-contain"
								onLoad={() => setLoadedUrl(url)}
								onError={() => onDecodeFailure?.(url)}
							/>
						) : null}
						{decoding ? <AttachmentPlaceholderFill /> : null}
						{!showImage && state.status === "loading" ? (
							<div
								aria-hidden="true"
								className="absolute inset-0 animate-pulse-visible bg-elevated"
							/>
						) : null}
					</AttachmentFrame>
				</button>
			)}
			<figcaption
				title={plainCaption}
				className="line-clamp-2 w-0 min-w-full text-body-sm text-ink-muted [overflow-wrap:anywhere]"
			>
				<InlineMarkdown text={caption} />
			</figcaption>
		</figure>
	);
}

type InnerTileProps = Omit<TileViewProps, "state"> & {
	src: string;
	onState: (src: string, state: ItemLoadState) => void;
};

const LocalGridTile = memo(function LocalGridTile({
	item,
	src,
	onState,
	...rest
}: InnerTileProps) {
	useI18nLocale();
	// A dropped IPC invocation or a URL lost before decode gets one fresh
	// read, owned by this tile. Main's answered refusals are always final.
	// Keep the first failed result pending until the hook replaces it, including
	// the render between changing the cache key and running its read effect.
	const [retried, setRetried] = useState<FileBlobState | null>(null);
	const [failedUrl, setFailedUrl] = useState<string | null>(null);
	const blob = useFileBlobUrl(src, {
		mimeType: mimeTypeForPath(src),
		heifPreview: "viewer",
		cachePolicy: retried ? "reload" : "reuse",
	});
	const failed = blob.status === "ready" && failedUrl === blob.url;
	const retryable =
		failed || (blob.status === "unavailable" && blob.interrupted);
	useEffect(() => {
		if (retried || !retryable) return;
		const frame = requestAnimationFrame(() => setRetried(blob));
		return () => cancelAnimationFrame(frame);
	}, [blob, retried, retryable]);
	const url = blob.status === "ready" && !failed ? blob.url : null;
	const status: LoadStatus = url
		? "ready"
		: blob.status === "loading" || (retryable && (!retried || retried === blob))
			? "loading"
			: "unavailable";
	const reason =
		blob.status === "unavailable"
			? (previewFailureReason(blob.code) ??
				t("ui.common.errors.file_unreadable"))
			: null;
	useEffect(() => {
		onState(src, {
			status,
			url: status === "ready" ? (url ?? null) : null,
			reason: status === "unavailable" ? reason : null,
		});
	}, [src, status, url, reason, onState]);

	return (
		<GridTileView
			{...rest}
			item={item}
			onDecodeFailure={setFailedUrl}
			state={{ status, url: url ?? null, reason }}
		/>
	);
});

// History may precede the sessions list. Reserve the same wells without
// mounting a file reader. A catalogue that never answers must not leave a
// perpetual shimmer; a later placement still replaces this state immediately.
function useUnplacedState(localImages: boolean | null): ItemLoadState {
	const [expired, setExpired] = useState(false);
	useEffect(() => {
		if (localImages !== null) {
			setExpired(false);
			return;
		}
		const timer = setTimeout(
			() => setExpired(true),
			desktopRequestDeadlineMs("sessions.list"),
		);
		return () => clearTimeout(timer);
	}, [localImages]);
	if (localImages === null && !expired)
		return { status: "loading", url: null, reason: null };
	return {
		status: "unavailable",
		url: null,
		reason:
			localImages === null
				? t("ui.teamBridge.attachments.unavailable")
				: t("ui.common.errors.file_unreadable"),
	};
}

export const InlineImageGrid = memo(function InlineImageGrid({
	value,
	localImages = true,
}: {
	value: InlineImageGridValue;
	/** True for local, false for remote, null until placement arrives. */
	localImages?: boolean | null;
}) {
	useI18nLocale();
	const titleId = useId();
	const unplaced = useUnplacedState(localImages);
	const [states, setStates] = useState<Readonly<Record<string, ItemLoadState>>>(
		{},
	);
	const [open, setOpen] = useState(false);
	// Mount the Radix overlay on first press, then keep it mounted while closed
	// so close transitions and onCloseAutoFocus (focus return) still run.
	const [hasOpened, setHasOpened] = useState(false);
	const [selected, setSelected] = useState(0);
	const lastTriggerRef = useRef<HTMLElement | null>(null);
	const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);
	const stripRef = useRef<HTMLUListElement | null>(null);
	const layerRef = useRef<HTMLDivElement>(null);

	const images = value.images;
	const count = images.length;
	const safeIndex = clampGroupIndex(selected, count);
	const selectedItem = images[safeIndex] ?? images[0];
	const selectedLabel = selectedItem ? captionFor(selectedItem) : value.title;
	/* The lightbox is a shared dialog whose title (and accessible name) is
	   plain text, so it receives the visible text rather than markdown. */
	const selectedPlain = inlinePlainText(selectedLabel);
	const selectedState = selectedItem ? states[selectedItem.src] : undefined;
	const selectedUrl =
		selectedState?.status === "ready" ? selectedState.url : null;
	// Losing local authority unmounts all readers, including the viewer. A
	// later local placement must not reopen it on a now-revoked object URL.
	useEffect(() => {
		if (!localImages && open) setOpen(false);
	}, [localImages, open]);
	const selectedPending =
		!selectedUrl && selectedState?.status !== "unavailable";

	const handleState = useCallback((src: string, next: ItemLoadState) => {
		setStates((prev) => {
			const current = prev[src];
			if (
				current &&
				current.status === next.status &&
				current.url === next.url &&
				current.reason === next.reason
			) {
				return prev;
			}
			return { ...prev, [src]: next };
		});
	}, []);

	const handleOpen = useCallback((index: number) => {
		lastTriggerRef.current = buttonRefs.current[index] ?? null;
		setSelected(index);
		setHasOpened(true);
		setOpen(true);
	}, []);

	const walk = useCallback(
		(delta: number) => {
			const next = wrapGroupIndex(safeIndex, count, delta);
			const fromStrip =
				stripRef.current?.contains(document.activeElement) ?? false;
			setSelected(next);
			if (fromStrip) {
				const target = stripRef.current?.querySelector<HTMLButtonElement>(
					`[data-image-slot="${next + 1}"] button`,
				);
				(target ?? layerRef.current)?.focus();
			}
		},
		[safeIndex, count],
	);

	const onPrev = useCallback(() => walk(-1), [walk]);
	const onNext = useCallback(() => walk(1), [walk]);

	useEffect(() => {
		if (!open) return;
		const slot = stripRef.current?.querySelector(
			`[data-image-slot="${safeIndex + 1}"]`,
		);
		slot?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
	}, [open, safeIndex]);

	const columnsClass =
		GRID_COLUMNS_CLASS[value.columns] ?? GRID_COLUMNS_CLASS[2];

	return (
		<section
			aria-labelledby={titleId}
			className="group/inline relative min-w-0"
			data-lo-inline-ui={value.type}
			data-columns={value.columns}
		>
			<div id={titleId} className="mb-3 wrap-anywhere font-semibold text-ink">
				<InlineMarkdown text={value.title} />
			</div>
			<div className="@container min-w-0">
				<div
					className={cn("grid items-start gap-3", columnsClass)}
					data-grid-columns={value.columns}
				>
					{images.map((item, index) =>
						localImages ? (
							<LocalGridTile
								key={`${index}:${item.src}`}
								item={item}
								index={index}
								src={item.src}
								onState={handleState}
								onOpen={handleOpen}
								buttonRef={(node) => {
									buttonRefs.current[index] = node;
								}}
							/>
						) : (
							<GridTileView
								key={`${index}:${item.src}`}
								item={item}
								index={index}
								state={unplaced}
								onOpen={handleOpen}
								buttonRef={(node) => {
									buttonRefs.current[index] = node;
								}}
							/>
						),
					)}
				</div>
			</div>
			{localImages && hasOpened ? (
				<ImageLightbox
					open={open}
					onOpenChange={setOpen}
					src={selectedUrl ?? undefined}
					pending={selectedPending}
					label={selectedPlain}
					restoreFocusTo={lastTriggerRef}
					layerRef={layerRef}
					layerAttributes={{ "data-image-grid-lightbox": "" }}
					/*
					 * Only a genuine decode race after open or carousel paging onto an
					 * unavailable slide reaches this fallback. `kind="moved"` would
					 * claim "moved, renamed, or deleted" even for `too-large` or a
					 * decode error, so state the neutral unreadable fact and pair it
					 * with the slide's own localized reason on a `sunken` ground (copy
					 * on the bare scrim would not hold contrast in light themes).
					 */
					fallback={
						<div className="flex max-w-md flex-col items-center gap-2">
							<BrokenAttachment name={selectedPlain} kind="unavailable" />
							<p className="max-w-md rounded-md border border-hairline bg-sunken px-3 py-1.5 text-center text-body-sm text-ink-muted">
								{selectedState?.reason ?? t("ui.common.errors.file_unreadable")}
							</p>
						</div>
					}
					/*
					 * A single picture already gets its name in `DialogTitle` and `alt`
					 * and is never a carousel, so no "Image 1 of 1" card at all. For a
					 * set, one compact ~30px row (position + truncated label) stays
					 * inside the 104px top lane even at 1.35x font scale instead of a
					 * two-line card crowding or covering the picture.
					 */
					slideControls={
						count > 1 ? (
							<div
								data-lightbox-caption=""
								className="flex max-w-full items-center gap-2 rounded-md bg-surface/85 px-2 py-1 text-body-sm"
							>
								<span className="shrink-0 text-ink-muted tabular-nums">
									{groupPositionLabel(safeIndex, count)}
								</span>
								<InlineMarkdown
									className="min-w-0 flex-1 truncate font-medium text-ink"
									text={selectedLabel}
									title={selectedPlain}
								/>
							</div>
						) : undefined
					}
					group={{
						index: safeIndex,
						count,
						onPrev,
						onNext,
						filmstrip:
							count > 1 ? (
								<ul
									/*
									 * `role="list"` on a `ul` is redundant in HTML and load-bearing in WebKit,
									 * which drops list semantics where the markers are suppressed - and
									 * Tailwind's preflight sets `list-style: none` on every `ul` in this app.
									 */
									/* biome-ignore lint/a11y/noRedundantRoles: WebKit drops the implicit list role when `list-style: none` is set, so the explicit one is what carries the count to VoiceOver. */
									/* biome-ignore lint/a11y/useSemanticElements: the element already IS the one the rule suggests - the explicit role is the WebKit fix above, not a substitute for `ul`. */
									role="list"
									ref={stripRef}
									aria-label={t("ui.chat.canonical.lightbox.filmstrip_aria", {
										count,
										count_display: String(count),
									})}
									className="flex max-w-full items-center gap-1.5 overflow-x-auto rounded-md bg-surface/85 p-1.5"
								>
									{images.map((item, index) => {
										const itemUrl =
											states[item.src]?.status === "ready"
												? states[item.src]?.url
												: null;
										return (
											<li
												key={`${index}:${item.src}`}
												data-image-slot={index + 1}
												className="shrink-0"
											>
												<button
													type="button"
													aria-label={t(
														"ui.chat.canonical.lightbox.show_image",
														{
															index: index + 1,
															count,
														},
													)}
													aria-current={
														index === safeIndex ? "true" : undefined
													}
													onClick={() => setSelected(index)}
													className={cn(
														"flex h-12 w-16 items-center justify-center overflow-hidden rounded-sm border",
														index === safeIndex
															? "border-accent bg-accent-wash"
															: "border-transparent bg-media-surface hover:border-control",
													)}
												>
													{itemUrl ? (
														<img
															src={itemUrl}
															alt={inlinePlainText(captionFor(item))}
															draggable={false}
															className="h-full w-full object-contain"
														/>
													) : (
														<ImageOff
															aria-hidden="true"
															className="size-4 text-ink-dim"
														/>
													)}
												</button>
											</li>
										);
									})}
								</ul>
							) : undefined,
					}}
				/>
			) : null}
		</section>
	);
});
