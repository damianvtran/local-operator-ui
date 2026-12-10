/**
 * Rich, content-aware visual previews for Library editorial cards.
 *
 * Renders live visual snapshots directly from the additive `asset.preview`
 * wire contract (`meta`, `snippet`, `has_thumbnail`) and degrades cleanly when
 * talking to older backends that omit those fields — never issuing extra 404
 * `/thumbnail` requests unless `asset.preview.has_thumbnail ?? (asset.kind === "image")`.
 *
 * Typography respects the 12px (`text-meta`) legibility floor across every
 * preview surface and uses semantic theme tokens exclusively so all 59 light,
 * dark, and Window Glass palettes stay contrast-safe.
 */

import { useEverInView } from "@shared/hooks/use-ever-in-view";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Globe, Play } from "lucide-react";
import type { FC, ReactNode } from "react";
import { memo } from "react";
import type {
	DesktopLibraryAsset,
	DesktopLibraryPreviewMeta,
} from "../../../../../shared/desktop-control-contract";
import { useLibraryThumbnailUrl } from "../hooks/use-library-queries";
import { assetDisplayName, formatDuration } from "../library-model";
import { KindGlyph } from "./library-glyph";

/** Clamped aspect ratio (width / height) used by both card geometry and masonry balancing. */
export function cardAspectRatio(asset: DesktopLibraryAsset): number {
	if (asset.kind === "image") {
		if (asset.width && asset.height && asset.width > 0 && asset.height > 0) {
			return Math.min(1.65, Math.max(0.62, asset.width / asset.height));
		}
		return 4 / 3;
	}
	if (asset.kind === "audio") return 16 / 8;
	if (
		asset.kind === "spreadsheet" ||
		asset.kind === "pptx" ||
		asset.kind === "html" ||
		asset.kind === "video"
	) {
		return 16 / 9;
	}
	// Portrait 4:5 editorial document sheet for markdown, pdf, docx, code, text, other.
	return 4 / 5;
}

/** Whether a card should request `/thumbnail` from the backend. */
export function cardUsesThumbnail(asset: DesktopLibraryAsset): boolean {
	if (!asset.exists) return false;
	return asset.preview?.has_thumbnail ?? asset.kind === "image";
}

function splitNonEmptyLines(
	text: string | null | undefined,
	max: number,
): string[] {
	if (!text) return [];
	return text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(0, max);
}

/**
 * Lightweight pure-JS code line tinting (zero heavy parser per card).
 * Uses semantic theme tokens only (`text-ink-dim`, `text-accent`, `text-success`).
 */
const CODE_KEYWORDS =
	/^(?:import|export|from|const|let|var|function|return|async|await|class|type|interface|def|if|else|elif|for|while|try|except|catch|finally|public|private|struct|impl|fn|pub|use|match|select|where)\b/;
const CODE_COMMENT = /^(?:\/\/|#|\/\*|\*|--)/;

function renderCodeLine(line: string): ReactNode {
	const trimmed = line.trimStart();
	if (CODE_COMMENT.test(trimmed)) {
		return <span className="text-ink-dim">{line}</span>;
	}
	const leading = line.slice(0, line.length - trimmed.length);
	const kwMatch = CODE_KEYWORDS.exec(trimmed);
	if (kwMatch) {
		const keyword = kwMatch[0];
		const rest = trimmed.slice(keyword.length);
		return (
			<>
				{leading}
				<span className="font-medium text-accent">{keyword}</span>
				<span className="text-ink-muted">{rest}</span>
			</>
		);
	}
	return <span className="text-ink-muted">{line}</span>;
}

/** Image card: headerless full-bleed photo with clamped natural aspect ratio. */
export const ImageCardPreview: FC<{ asset: DesktopLibraryAsset }> = memo(
	({ asset }) => {
		const [pictureRef, near] = useEverInView("300px");
		const wantsThumb = cardUsesThumbnail(asset) && near;
		const source = useLibraryThumbnailUrl(asset.id, wantsThumb);
		const aspect = cardAspectRatio(asset);
		const extremeAspect =
			asset.width && asset.height
				? asset.width / asset.height > 2.6 || asset.width / asset.height < 0.35
				: false;

		return (
			<div
				ref={pictureRef}
				data-library-card-preview="image"
				style={{ aspectRatio: String(aspect) }}
				className="relative flex w-full items-center justify-center overflow-hidden bg-sunken/50"
			>
				{source ? (
					<img
						src={source}
						alt=""
						loading="lazy"
						decoding="async"
						className={cn(
							"size-full",
							extremeAspect ? "object-contain p-2" : "object-cover",
						)}
					/>
				) : (
					<KindGlyph kind="image" size={28} className="text-ink-dim" />
				)}
				{/* Hover-revealed title scrim on full-bleed images (zero resting clutter). */}
				<div
					aria-hidden="true"
					className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/65 via-black/30 to-transparent px-3 pt-7 pb-2.5 opacity-0 transition-opacity duration-fast group-focus-within:opacity-100 group-hover:opacity-100"
				>
					<span className="block truncate text-body-sm font-medium text-white">
						{assetDisplayName(asset)}
					</span>
				</div>
			</div>
		);
	},
);
ImageCardPreview.displayName = "ImageCardPreview";

/** Cached raster preview for PPTX/DOCX with embedded `docProps/thumbnail.*`. */
const EmbeddedThumbnailPreview: FC<{
	asset: DesktopLibraryAsset;
	fallback: ReactNode;
	aspectClass: string;
	fit?: "cover" | "contain";
}> = ({ asset, fallback, aspectClass, fit = "cover" }) => {
	const [thumbRef, near] = useEverInView("300px");
	const wantsThumb = Boolean(
		asset.preview?.has_thumbnail && asset.exists && near,
	);
	const source = useLibraryThumbnailUrl(asset.id, wantsThumb);

	return (
		<div
			ref={thumbRef}
			className={cn("relative w-full overflow-hidden", aspectClass)}
		>
			{source ? (
				<img
					src={source}
					alt=""
					loading="lazy"
					decoding="async"
					className={cn(
						"size-full",
						fit === "contain"
							? "object-contain bg-sunken/40 p-2"
							: "object-cover",
					)}
				/>
			) : (
				fallback
			)}
		</div>
	);
};

/** Subtle editorial fallback sheet when older backends provide no snippet/meta. */
const MinimalDocumentFallback: FC<{
	asset: DesktopLibraryAsset;
	description?: string;
}> = ({ asset, description }) => (
	<div className="flex h-full w-full flex-col justify-between px-3.5 pt-2 pb-3.5">
		{description ? (
			<p className="line-clamp-6 text-meta leading-[1.55] text-ink-muted">
				{description}
			</p>
		) : (
			<div className="flex flex-1 flex-col items-center justify-center gap-3 py-4">
				<KindGlyph kind={asset.kind} size={26} className="text-ink-dim/70" />
				<div aria-hidden="true" className="flex w-3/4 flex-col gap-1.5">
					<span className="h-1.5 w-3/4 rounded-full bg-ink/[0.08]" />
					<span className="h-1.5 w-full rounded-full bg-ink/[0.06]" />
					<span className="h-1.5 w-2/3 rounded-full bg-ink/[0.06]" />
				</div>
			</div>
		)}
	</div>
);

/** Markdown editorial sheet (4:5 portrait). */
const MarkdownCardBody: FC<{
	asset: DesktopLibraryAsset;
	meta?: Extract<DesktopLibraryPreviewMeta, { format: "markdown" }>;
}> = ({ asset, meta }) => {
	const heading = meta?.headings?.[0]?.trim() || "";
	const lines =
		meta?.lines && meta.lines.length > 0
			? meta.lines.slice(0, 9)
			: splitNonEmptyLines(asset.preview?.snippet || asset.description, 8);
	const hasContent = Boolean(heading || lines.length > 0);

	if (!hasContent) {
		return <MinimalDocumentFallback asset={asset} />;
	}

	return (
		<div
			data-library-card-preview="markdown"
			className="flex h-full w-full flex-col gap-1.5 overflow-hidden px-3.5 pt-2 pb-3 [mask-image:linear-gradient(to_bottom,black_76%,transparent_100%)]"
		>
			{heading && (
				<p className="line-clamp-2 text-body-sm font-semibold leading-snug text-ink">
					{heading}
				</p>
			)}
			<div className="flex flex-col gap-1">
				{lines.map((line, index) => (
					<p
						// biome-ignore lint/suspicious/noArrayIndexKey: static preview excerpt lines
						key={index}
						className="line-clamp-2 text-meta leading-[1.48] text-ink-muted"
					>
						{line}
					</p>
				))}
			</div>
		</div>
	);
};

/** Code sheet (4:5 portrait) with line numbers and quiet language pill. */
const CodeCardBody: FC<{
	asset: DesktopLibraryAsset;
	meta?: Extract<DesktopLibraryPreviewMeta, { format: "code" }>;
}> = ({ asset, meta }) => {
	useI18nLocale();
	const lines =
		meta?.lines && meta.lines.length > 0
			? meta.lines.slice(0, 12)
			: (asset.preview?.snippet ?? "").split(/\r?\n/).slice(0, 12);
	const hasCode = lines.some((line) => line.trim().length > 0);
	const language = meta?.language?.trim() || "";
	const lineCount = meta?.line_count;

	if (!hasCode) {
		return (
			<MinimalDocumentFallback
				asset={asset}
				description={asset.description || undefined}
			/>
		);
	}

	return (
		<div
			data-library-card-preview="code"
			className="relative flex h-full w-full flex-col overflow-hidden bg-sunken/55 px-2.5 pt-2 pb-2.5"
		>
			{(language || (lineCount && lineCount > 0)) && (
				<div className="mb-1.5 flex items-center justify-between gap-2 px-1 text-meta font-mono text-ink-dim">
					<span className="truncate">{language}</span>
					{lineCount && lineCount > 0 ? (
						<span className="shrink-0 tabular-nums">
							{t("ui.library.card.lines", { count: lineCount })}
						</span>
					) : null}
				</div>
			)}
			<div
				dir="ltr"
				className="flex-1 overflow-hidden font-mono text-meta leading-[1.45] [mask-image:linear-gradient(to_bottom,black_78%,transparent_100%)]"
			>
				{lines.map((line, index) => (
					<div
						// biome-ignore lint/suspicious/noArrayIndexKey: sequential preview line numbers
						key={index}
						className="flex gap-2 whitespace-pre"
					>
						<span
							aria-hidden="true"
							className="w-4 shrink-0 select-none text-end tabular-nums text-ink-dim/60"
						>
							{index + 1}
						</span>
						<span className="min-w-0 truncate">{renderCodeLine(line)}</span>
					</div>
				))}
			</div>
		</div>
	);
};

function fallbackSnippetExcludingTitle(
	snippet: string | null | undefined,
	title: string | undefined,
): string {
	const cleaned = snippet?.trim() ?? "";
	if (!cleaned) return "";
	if (title && cleaned === title.trim()) return "";
	return cleaned;
}

/** PDF / DOCX / Plain-text document sheet (4:5 portrait). */
const DocumentSheetBody: FC<{
	asset: DesktopLibraryAsset;
	title?: string;
	excerpt?: string;
	lines?: string[];
	pageCount?: number | null;
	previewType: "pdf" | "docx" | "text";
}> = ({ asset, title, excerpt, lines, pageCount, previewType }) => {
	useI18nLocale();
	const bodyLines =
		lines && lines.length > 0
			? lines.slice(0, 9)
			: splitNonEmptyLines(
					excerpt ||
						fallbackSnippetExcludingTitle(asset.preview?.snippet, title) ||
						asset.description,
					8,
				);
	const hasContent = Boolean(title || bodyLines.length > 0);

	return (
		<div
			data-library-card-preview={previewType}
			className="relative flex h-full w-full flex-col overflow-hidden"
		>
			{hasContent ? (
				<div className="flex flex-1 flex-col gap-1.5 overflow-hidden px-3.5 pt-2 pb-4 [mask-image:linear-gradient(to_bottom,black_74%,transparent_100%)]">
					{title && (
						<p className="line-clamp-2 text-body-sm font-semibold leading-snug text-ink">
							{title}
						</p>
					)}
					<div className="flex flex-col gap-1">
						{bodyLines.map((line, index) => (
							<p
								// biome-ignore lint/suspicious/noArrayIndexKey: static preview excerpt lines
								key={index}
								className="line-clamp-2 text-meta leading-[1.48] text-ink-muted"
							>
								{line}
							</p>
						))}
					</div>
				</div>
			) : (
				<MinimalDocumentFallback asset={asset} />
			)}
			{pageCount && pageCount > 0 ? (
				<span className="pointer-events-none absolute end-2.5 bottom-2.5 rounded-sm bg-elevated/95 px-1.5 py-0.5 text-meta tabular-nums text-ink-muted">
					{t("ui.library.card.pages", { count: pageCount })}
				</span>
			) : null}
		</div>
	);
};

/** Spreadsheet mini table grid (16:9 landscape). */
const SpreadsheetCardBody: FC<{
	meta?: Extract<DesktopLibraryPreviewMeta, { format: "spreadsheet" }>;
}> = ({ meta }) => {
	useI18nLocale();
	const headers = (meta?.headers ?? []).slice(0, 4);
	const rows = (meta?.rows ?? []).slice(0, 4);
	const hasTable = headers.length > 0 || rows.length > 0;
	const sheetCount = meta?.sheet_count ?? 1;

	if (!hasTable) {
		return (
			<div
				data-library-card-preview="spreadsheet"
				className="flex h-full w-full flex-col items-center justify-center gap-2 px-3 pb-3"
			>
				<KindGlyph kind="spreadsheet" size={24} className="text-ink-dim/75" />
				<div
					aria-hidden="true"
					className="grid w-4/5 grid-cols-3 gap-1 opacity-70"
				>
					{Array.from({ length: 6 }, (_, index) => (
						<span
							// biome-ignore lint/suspicious/noArrayIndexKey: decorative fallback cells
							key={index}
							className="h-2.5 rounded-xs bg-ink/[0.07]"
						/>
					))}
				</div>
			</div>
		);
	}

	const colCount = Math.max(headers.length, rows[0]?.length ?? 0, 1);
	const visibleRows = sheetCount > 1 ? rows.slice(0, 3) : rows.slice(0, 4);
	return (
		<div
			data-library-card-preview="spreadsheet"
			className="relative flex h-full w-full flex-col overflow-hidden px-2.5 pt-1 pb-2.5"
		>
			<div className="flex flex-1 flex-col overflow-hidden rounded-md border border-hairline/50 bg-canvas/50">
				{headers.length > 0 && (
					<div
						className="grid shrink-0 border-b border-hairline/50 bg-sunken/70 px-1.5 py-1 text-meta font-medium text-ink-muted"
						style={{
							gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))`,
						}}
					>
						{headers.map((header, index) => (
							<span
								// biome-ignore lint/suspicious/noArrayIndexKey: fixed preview columns
								key={index}
								className="truncate pe-1.5"
							>
								{header}
							</span>
						))}
					</div>
				)}
				<div className="flex min-h-0 flex-1 flex-col divide-y divide-hairline/40 overflow-hidden">
					{visibleRows.map((row, rowIndex) => (
						<div
							// biome-ignore lint/suspicious/noArrayIndexKey: fixed preview rows
							key={rowIndex}
							className="grid px-1.5 py-0.5 text-meta tabular-nums text-ink-muted"
							style={{
								gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))`,
							}}
						>
							{Array.from({ length: colCount }, (_, colIndex) => (
								<span
									// biome-ignore lint/suspicious/noArrayIndexKey: fixed preview cells
									key={colIndex}
									className="truncate pe-1.5"
								>
									{row[colIndex] ?? ""}
								</span>
							))}
						</div>
					))}
				</div>
				{sheetCount > 1 && (
					<div className="flex shrink-0 items-center justify-end border-t border-hairline/40 bg-sunken/40 px-2 py-0.5 text-meta tabular-nums text-ink-dim">
						{t("ui.library.card.sheets", { count: sheetCount })}
					</div>
				)}
			</div>
		</div>
	);
};

/** Presentation slide card (16:9 landscape), using cached docProps/thumbnail when available. */
const PresentationCardBody: FC<{
	asset: DesktopLibraryAsset;
	meta?: Extract<DesktopLibraryPreviewMeta, { format: "pptx" }>;
}> = ({ asset, meta }) => {
	useI18nLocale();
	const slideCount = meta?.slide_count ?? asset.preview?.pages ?? null;
	const slideTitle = meta?.title?.trim() || assetDisplayName(asset);
	const slideExcerpt =
		meta?.excerpt?.trim() ||
		fallbackSnippetExcludingTitle(asset.preview?.snippet, meta?.title) ||
		asset.description;

	const fallback = (
		<div
			data-library-card-preview="pptx"
			className="relative flex h-full w-full flex-col justify-center overflow-hidden px-3 pb-3"
		>
			<div className="flex h-full w-full flex-col justify-center gap-1.5 rounded-lg border border-hairline/50 bg-sunken/45 px-4 py-3">
				<p className="line-clamp-2 text-body-sm font-semibold leading-snug text-ink">
					{slideTitle}
				</p>
				{slideExcerpt ? (
					<p className="line-clamp-2 text-meta leading-[1.45] text-ink-muted">
						{slideExcerpt}
					</p>
				) : (
					<div aria-hidden="true" className="mt-1 flex w-2/3 flex-col gap-1">
						<span className="h-1.5 w-full rounded-full bg-ink/[0.08]" />
						<span className="h-1.5 w-3/4 rounded-full bg-ink/[0.06]" />
					</div>
				)}
			</div>
			{slideCount && slideCount > 0 ? (
				<span className="pointer-events-none absolute end-4 bottom-4 rounded-sm bg-elevated/95 px-1.5 py-0.5 text-meta tabular-nums text-ink-muted">
					{t("ui.library.card.slides", { count: slideCount })}
				</span>
			) : null}
		</div>
	);

	if (asset.preview?.has_thumbnail) {
		return (
			<div className="relative h-full w-full">
				<EmbeddedThumbnailPreview
					asset={asset}
					fallback={fallback}
					aspectClass="h-full"
					fit="cover"
				/>
				{slideCount && slideCount > 0 ? (
					<span className="pointer-events-none absolute end-2.5 bottom-2.5 rounded-sm bg-elevated/95 px-1.5 py-0.5 text-meta tabular-nums text-ink-muted">
						{t("ui.library.card.slides", { count: slideCount })}
					</span>
				) : null}
			</div>
		);
	}

	return fallback;
};

/** HTML miniature page preview (16:9 landscape). */
const HtmlCardBody: FC<{
	asset: DesktopLibraryAsset;
	meta?: Extract<DesktopLibraryPreviewMeta, { format: "html" }>;
}> = ({ asset, meta }) => {
	const pageTitle =
		meta?.title?.trim() || asset.derived_name || assetDisplayName(asset);
	const excerpt =
		meta?.excerpt?.trim() ||
		fallbackSnippetExcludingTitle(asset.preview?.snippet, meta?.title) ||
		asset.description;

	return (
		<div
			data-library-card-preview="html"
			className="flex h-full w-full flex-col overflow-hidden px-2.5 pt-0.5 pb-2.5"
		>
			<div className="flex h-full w-full flex-col overflow-hidden rounded-lg border border-hairline/50 bg-canvas/60">
				<div className="flex shrink-0 items-center gap-1.5 border-b border-hairline/40 bg-sunken/60 px-2.5 py-1">
					<Globe
						size={11}
						aria-hidden="true"
						className="shrink-0 text-ink-dim"
					/>
					<span className="truncate text-meta text-ink-dim">{pageTitle}</span>
				</div>
				<div className="flex-1 overflow-hidden px-3 py-2 [mask-image:linear-gradient(to_bottom,black_70%,transparent_100%)]">
					{excerpt ? (
						<p className="line-clamp-4 text-meta leading-[1.48] text-ink-muted">
							{excerpt}
						</p>
					) : (
						<div aria-hidden="true" className="flex flex-col gap-1.5 pt-1">
							<span className="h-2 w-1/2 rounded-full bg-ink/[0.09]" />
							<span className="h-1.5 w-full rounded-full bg-ink/[0.06]" />
							<span className="h-1.5 w-4/5 rounded-full bg-ink/[0.06]" />
						</div>
					)}
				</div>
			</div>
		</div>
	);
};

/** Video poster/stage well (16:9 landscape). */
const VideoCardBody: FC<{ asset: DesktopLibraryAsset }> = ({ asset }) => (
	<div
		data-library-card-preview="video"
		className="relative flex h-full w-full items-center justify-center overflow-hidden bg-sunken/70"
	>
		<span className="flex size-10 items-center justify-center rounded-full bg-elevated/90 text-ink">
			<Play size={16} aria-hidden="true" className="fill-current" />
		</span>
		{asset.duration_s ? (
			<span className="pointer-events-none absolute end-2.5 bottom-2.5 rounded-sm bg-elevated/95 px-1.5 py-0.5 text-meta tabular-nums text-ink">
				{formatDuration(asset.duration_s)}
			</span>
		) : null}
	</div>
);

/**
 * Per-kind rich body rendered below the slim 40px header on non-image,
 * non-audio cards. Enforces the portrait (4:5) or landscape (16:9) aspect well
 * so masonry heights stay deterministic with zero layout shift.
 */
export const LibraryCardPreview: FC<{ asset: DesktopLibraryAsset }> = memo(
	({ asset }) => {
		const meta = asset.preview?.meta ?? null;

		if (asset.kind === "spreadsheet") {
			return (
				<div className="aspect-[16/9] w-full overflow-hidden">
					<SpreadsheetCardBody
						meta={meta?.format === "spreadsheet" ? meta : undefined}
					/>
				</div>
			);
		}
		if (asset.kind === "pptx") {
			return (
				<div className="aspect-[16/9] w-full overflow-hidden">
					<PresentationCardBody
						asset={asset}
						meta={meta?.format === "pptx" ? meta : undefined}
					/>
				</div>
			);
		}
		if (asset.kind === "html") {
			return (
				<div className="aspect-[16/9] w-full overflow-hidden">
					<HtmlCardBody
						asset={asset}
						meta={meta?.format === "html" ? meta : undefined}
					/>
				</div>
			);
		}
		if (asset.kind === "video") {
			return (
				<div className="aspect-[16/9] w-full overflow-hidden">
					<VideoCardBody asset={asset} />
				</div>
			);
		}
		if (asset.kind === "code") {
			return (
				<div className="aspect-[4/5] w-full overflow-hidden">
					<CodeCardBody
						asset={asset}
						meta={meta?.format === "code" ? meta : undefined}
					/>
				</div>
			);
		}
		if (asset.kind === "markdown") {
			return (
				<div className="aspect-[4/5] w-full overflow-hidden">
					<MarkdownCardBody
						asset={asset}
						meta={meta?.format === "markdown" ? meta : undefined}
					/>
				</div>
			);
		}
		if (asset.kind === "pdf") {
			const pdfMeta = meta?.format === "pdf" ? meta : undefined;
			return (
				<div className="aspect-[4/5] w-full overflow-hidden">
					<DocumentSheetBody
						asset={asset}
						title={pdfMeta?.title}
						excerpt={pdfMeta?.excerpt}
						pageCount={pdfMeta?.pages ?? asset.preview?.pages}
						previewType="pdf"
					/>
				</div>
			);
		}
		if (asset.kind === "docx") {
			const docxMeta = meta?.format === "docx" ? meta : undefined;
			const sheet = (
				<DocumentSheetBody
					asset={asset}
					title={docxMeta?.headings?.[0]}
					excerpt={docxMeta?.excerpt}
					previewType="docx"
				/>
			);
			return asset.preview?.has_thumbnail ? (
				<EmbeddedThumbnailPreview
					asset={asset}
					fallback={sheet}
					aspectClass="aspect-[4/5]"
					fit="cover"
				/>
			) : (
				<div className="aspect-[4/5] w-full overflow-hidden">{sheet}</div>
			);
		}
		if (asset.kind === "text") {
			const textMeta = meta?.format === "text" ? meta : undefined;
			return (
				<div className="aspect-[4/5] w-full overflow-hidden">
					<DocumentSheetBody
						asset={asset}
						lines={textMeta?.lines}
						previewType="text"
					/>
				</div>
			);
		}
		return (
			<div className="aspect-[4/5] w-full overflow-hidden">
				<MinimalDocumentFallback
					asset={asset}
					description={asset.preview?.snippet || asset.description || undefined}
				/>
			</div>
		);
	},
);
LibraryCardPreview.displayName = "LibraryCardPreview";
