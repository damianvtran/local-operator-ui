import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Spinner } from "@shared/components/common/spinner";
/**
 * Presentation for images and files, including caller-commissioned Save and
 * preview policy. Owner-audit descriptors must never fall through to the
 * member byte relay; this module never chooses a byte route.
 * Image names are intentionally generic: the image contract carries no name.
 * Generic FILES (S3b `files[]`) do carry the cleaned uploader name, rendered as
 * visible text only (see `BridgeFileGroup`).
 */
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	CircleAlert,
	Clock,
	Download,
	Eye,
	FileIcon,
	FileX,
	ImageIcon,
} from "lucide-react";
import { type ReactNode, type Ref, useEffect, useId, useRef } from "react";

import {
	AttachmentKindIcon,
	attachmentSizeLabel,
	attachmentTypeLabel,
} from "../../chat/components/attachment-file-card";
import { extensionOf } from "../../chat/utils/file-kind";
import {
	ATTACHMENT_GRID_VISIBLE,
	ATTACHMENT_GROUP_MAX,
	type BridgeAttachmentDescriptor,
	type BridgeFileDescriptor,
	type BridgeFilePreviewKind,
	attachmentBox,
	attachmentFit,
	bridgeGalleryKey,
	cleanBridgeFileLabel,
	fileCardWidth,
	filePreviewKind,
	isAttachmentImage,
	isAvailableAttachment,
	isBridgeRaster,
	splitFileNameTail,
} from "./attachment-model";
import {
	BridgePdfCover,
	type BridgePdfCoverAccess,
	pdfCoverActivation,
} from "./bridge-pdf-cover";
import {
	CLUSTER_BUTTON_CLASS,
	type InlineImageBox,
	InlineImageFailure,
	InlineImageOverflow,
} from "./inline-image-tile";
import { type ReadBridgeFile, useBridgeFileSave } from "./use-bridge-file-save";

export type PreviewBridgeFile = (
	file: BridgeFileDescriptor,
	index: number,
	kind: BridgeFilePreviewKind,
	trigger: HTMLButtonElement,
) => void;
type GetFilePreview = (
	kind: BridgeFilePreviewKind,
) => PreviewBridgeFile | undefined;

/**
 * Where the group puts one picture: a reserved single box, or a grid cell
 * (`box: null`, the cell's CSS sizes it). `overflow` is the `+N` the last
 * visible grid tile carries. The caller's tile renders into this slot and
 * decides nothing about layout, so the member relay and the owner audit lay
 * a set out identically.
 */
export type BridgeImageSlot = {
	box: InlineImageBox;
	fit: "cover" | "contain";
	overflow: number;
	separateOverflow: boolean;
};

type InlineFileImage = {
	key: string;
	render: (slot: BridgeImageSlot) => ReactNode;
};
type Visual<T> =
	| { attachment: T; index: number; preview: boolean }
	| { fileImage: InlineFileImage; preview: true };
type RenderFile = (
	file: BridgeFileDescriptor,
	index: number,
	count: number,
) => ReactNode | undefined;

/*
 * GRID CELLS (SPEC §3.1 "Multiple images"). Two columns, 4px gutter, square
 * cells, the whole set clipped to one 10px corner. Three images put the first
 * across both rows (a portrait crop) and stack the other two, as Slack and
 * Discord do; four is 2×2; five or more show four and the fourth says `+N`.
 * `aspect-square` makes the reserved size a function of the column width
 * alone, so nothing moves when the bytes land.
 */
function cellClass(position: number, visible: number) {
	if (visible === 3 && position === 0) return "row-span-2";
	return "aspect-square";
}

export function BridgeAttachmentGroup<T extends BridgeAttachmentDescriptor>({
	attachments,
	count = attachments.length,
	renderPreview,
	compact = false,
	files = [],
	fileCount = files.length,
	readFile,
	getFilePreview,
	pdfCover,
	inlineFileImages = [],
	openOverflow,
	renderFile,
	inlineReview = false,
}: {
	attachments: readonly T[];
	count?: number;
	compact?: boolean;
	renderPreview?: (
		attachment: T,
		index: number,
		slot: BridgeImageSlot,
	) => ReactNode;
	/** S3b generic files, normally rendered after the images as cards. */
	files?: readonly BridgeFileDescriptor[];
	fileCount?: number;
	/** The caller's byte authority for a file's Save; absent offers no Save. */
	readFile?: ReadBridgeFile;
	/** Only the member renderer opts into the full image or text preview. */
	getFilePreview?: GetFilePreview;
	/** PDF covers use a separate, inert surface and an explicit caller policy. */
	pdfCover?: BridgePdfCoverAccess;
	/** An authorized member can add raster files to the same picture grid. */
	inlineFileImages?: readonly InlineFileImage[];
	/** Member gallery only. A hidden picture must not depend on a ready tile. */
	openOverflow?: (key: string, trigger: HTMLButtonElement) => void;
	/** `null` skips a file already shown in the grid; `undefined` keeps the card. */
	renderFile?: RenderFile;
	/** Approval must not count a cropped or hidden grid slot as reviewed. */
	inlineReview?: boolean;
}) {
	useI18nLocale();
	const fileGroup = (
		<BridgeFileGroup
			files={files}
			count={fileCount}
			compact={compact}
			readFile={readFile}
			getFilePreview={getFilePreview}
			pdfCover={pdfCover}
			renderFile={renderFile}
		/>
	);
	// A count-only audit response confirms presence, not descriptor authority.
	// One opaque receipt represents it; never manufacture ids or fetch targets.
	if (attachments.length === 0 && !(count > 0) && !inlineFileImages.length)
		return files.length > 0 || fileCount > 0 ? fileGroup : null;
	/*
	 * Pictures go inline; everything that cannot be a picture here goes to a
	 * chip. An image the reader may not see (refused, expired, withheld) keeps
	 * its picture-shaped box so the transcript does not change shape around
	 * it; an available image this view will not fetch (audit without a scope),
	 * a non-image descriptor and a count-only receipt are chips, because a
	 * blank picture-sized box would promise a picture that never comes.
	 */
	const visuals: Visual<T>[] = [];
	const chips: { attachment: T | null; index: number }[] = [];
	attachments.forEach((attachment, index) => {
		const available = isAvailableAttachment(attachment);
		const preview =
			available && isAttachmentImage(attachment) && Boolean(renderPreview);
		if (preview || (!available && isAttachmentImage(attachment)))
			visuals.push({ attachment, index, preview });
		else chips.push({ attachment, index });
	});
	for (const fileImage of inlineFileImages)
		visuals.push({ fileImage, preview: true });
	if (attachments.length === 0 && count > 0)
		chips.push({ attachment: null, index: 0 });
	const density = compact ? "compact" : "regular";
	const single = visuals.length === 1;
	const visible = inlineReview
		? visuals.length
		: Math.min(visuals.length, ATTACHMENT_GRID_VISIBLE);
	const overflow = visuals.length - visible;
	const firstHidden =
		openOverflow && visuals.slice(visible).find((visual) => visual.preview);
	const overflowKey = firstHidden && visualKey(firstHidden);
	function visualKey(visual: Visual<T>) {
		return "fileImage" in visual
			? visual.fileImage.key
			: bridgeGalleryKey("attachment", visual.attachment.id);
	}
	const listLabel = t("ui.teamBridge.attachmentCard.list", {
		count: (attachments.length || count) + inlineFileImages.length,
	});
	const renderVisual = (visual: Visual<T>, position: number) => {
		const attachment = "attachment" in visual ? visual.attachment : null;
		const slot: BridgeImageSlot = {
			box:
				single || inlineReview
					? attachmentBox(attachment, true, compact)
					: null,
			fit: inlineReview
				? "contain"
				: single
					? attachmentFit(attachment)
					: "cover",
			overflow: position === visible - 1 ? overflow : 0,
			separateOverflow: position === visible - 1 && Boolean(overflowKey),
		};
		const hidden = position >= visible;
		return (
			<li
				key={visualKey(visual)}
				hidden={hidden || undefined}
				data-bridge-attachment-card={visual.preview ? "preview" : "unavailable"}
				className={cn(
					"group/slot relative min-w-0",
					!inlineReview && !single && !hidden && cellClass(position, visible),
				)}
			>
				{slot.overflow > 0 && (
					<InlineImageOverflow
						count={slot.overflow}
						file={"fileImage" in visual}
						onOpen={
							openOverflow && overflowKey
								? (button) => openOverflow(overflowKey, button)
								: undefined
						}
					/>
				)}
				{/* Native tiles still publish hidden sources. A hidden generic file
				    never mounts an observer; only its gallery selection can read it. */}
				{"fileImage" in visual ? (
					!hidden && visual.fileImage.render(slot)
				) : visual.preview && renderPreview ? (
					renderPreview(visual.attachment, visual.index, slot)
				) : (
					<InlineImageFailure
						box={slot.box}
						label={t("ui.teamBridge.attachments.position", {
							index: String(visual.index + 1),
							count: String(attachments.length),
						})}
						copy={t("ui.teamBridge.attachments.unavailable")}
					/>
				)}
			</li>
		);
	};
	const imageList =
		visuals.length > 0 ? (
			<ul
				aria-label={listLabel}
				style={{ maxWidth: ATTACHMENT_GROUP_MAX[density] }}
				className={cn(
					"mt-1 min-w-0",
					inlineReview
						? "flex flex-col gap-1"
						: single
							? "flex"
							: "grid w-full grid-cols-2 gap-1 overflow-hidden rounded-md",
				)}
			>
				{visuals.map(renderVisual)}
			</ul>
		) : null;
	const chipList =
		chips.length > 0 ? (
			<ul
				aria-label={visuals.length ? undefined : listLabel}
				className="mt-1.5 flex min-w-0 flex-wrap items-start gap-2"
			>
				{chips.map(({ attachment }) => (
					<AttachmentChip
						key={attachment?.id ?? "count-only"}
						attachment={attachment}
						count={count}
						compact={compact}
					/>
				))}
			</ul>
		) : null;
	const hasFiles = files.length > 0 || fileCount > 0;
	if (!chipList && !hasFiles) return imageList;
	return (
		<>
			{imageList}
			{chipList}
			{hasFiles && fileGroup}
		</>
	);
}

/** The image types this client previews; anything else is never echoed. */
const IMAGE_TYPE = new Map([
	["image/png", "PNG"],
	["image/jpeg", "JPEG"],
]);

/*
 * THE CHIP (SPEC §3.1 "Non-image files", Slack-style): a 48px row, a kind
 * tile, a name and a `TYPE · size` line. Borderless; the fill is the extent.
 *
 * FILL IS `mediaSurface`, NOT THE SPEC'S `surface`. The spec measured the chip
 * on the channel pane once that pane moves to `canvas` (§3.2, a separate PR);
 * today the pane, and the thread pane permanently, paint `surface`, where a
 * `surface` chip would be the ground itself and vanish. Round 1 shipped
 * `elevated`, which merged into a HOVERED row (ΔE00 0.00 arcade, 1.14 gruvbox,
 * 1.21 obsidian, 1.90 everforest; agent review round 1, minor 1).
 * `mediaSurface` is the borderless-tile role the Team Bridge avatar plates
 * already rest on, held to ΔE00 3.0 off canvas, surface, elevated and rowHover
 * by `PERCEPTIBLE`'s "team bridge borderless person and agent plates" row
 * (fleet minima 4.00 / 5.96 / 7.89 / 3.70), so the chip keeps its extent on
 * every ground a message row takes. The kind tile steps the other way, to
 * `elevated` (7.89 minimum off the chip). `scripts/contrast-contract.mjs`
 * carries the ink rows and the ground-step row.
 *
 * NO HOVER STEP: a hover colour step is this app's promise that the thing under
 * the pointer is pressable, and the chip itself never is. An image's metadata
 * chip offers nothing to do; a file card's one action (Save, decision a-fdf0)
 * is its own button with its own hover, so the card's ground stays still.
 *
 * THE BORDER IS THE BOUNDARY, NOT THE FILL STEP. The fill step alone is
 * 1.10–1.12:1 against the pane, so on a dim or low-quality panel the chip stops
 * reading as a card and becomes text with a tint (design D6). `control` is the
 * composer chip's own edge token (3.43:1 light / 4.15:1 dark), the nearest
 * card boundary this app already draws, so no new token enters the palette. It
 * is one class on BOTH chip kinds: the image chip and the file chip stay the
 * same object (§4), and an image's metadata chip has the same 1.1:1 fill step
 * on the same ground.
 */
const CHIP_CLASS =
	"flex h-12 min-w-0 max-w-full items-center gap-2.5 rounded-md border border-control bg-media-surface px-2.5";
const CHIP_TILE_CLASS =
	"flex size-8 shrink-0 items-center justify-center rounded-sm bg-elevated";

/**
 * A descriptor that will not be drawn inline: an available image this view
 * does not fetch, a non-image descriptor, or a count-only receipt. The name is
 * generic on purpose (the image contract carries no name), and the meta line
 * names only a type this client knows plus a human size - never the raw mime,
 * never "N bytes".
 */
function AttachmentChip({
	attachment,
	count,
	compact,
}: {
	attachment: BridgeAttachmentDescriptor | null;
	count: number;
	compact: boolean;
}) {
	const available = attachment !== null && isAvailableAttachment(attachment);
	const type = attachment ? IMAGE_TYPE.get(attachment.mime) : undefined;
	const size =
		available && attachment && Number.isSafeInteger(attachment.size)
			? attachmentSizeLabel(attachment.size > 0 ? attachment.size : null)
			: null;
	const name =
		attachment === null
			? t("ui.teamBridge.attachmentCard.list", { count })
			: type
				? t("ui.chat.canonical.image_label")
				: t("ui.teamBridge.attachmentCard.file");
	const meta = !available
		? attachment === null
			? null
			: t("ui.teamBridge.attachmentCard.unavailable")
		: type && size
			? t("ui.chat.attachments.file_meta", { type, size })
			: (size ?? type ?? null);
	const Icon =
		attachment === null || type ? ImageIcon : available ? FileIcon : FileX;
	return (
		<li
			/* The file chips' own width, so both chip kinds line up in a column. */
			style={{ width: fileCardWidth(compact) }}
			data-bridge-attachment-card={
				attachment === null || available ? "metadata" : "unavailable"
			}
			/* The view cannot show the picture; say so to a pointer reader too. */
			title={
				available && type
					? t("ui.teamBridge.attachmentCard.metadata_only")
					: undefined
			}
			className={CHIP_CLASS}
		>
			<span className={CHIP_TILE_CLASS}>
				<Icon size={16} aria-hidden="true" className="text-ink-muted" />
			</span>
			<span className="min-w-0 flex-1">
				<span className="block truncate font-medium text-body-sm text-ink">
					{name}
				</span>
				{meta && (
					<span dir="auto" className="block truncate text-ink-dim text-meta-sm">
						{meta}
					</span>
				)}
			</span>
		</li>
	);
}

/* The class is a server LABEL, mapped onto the chat card's icon vocabulary so a
 * PDF reads the same glyph here as in an agent chat; never a content type that
 * is served or trusted. */
const CLASS_MIME = new Map<string, string>([
	["pdf", "application/pdf"],
	["text", "text/plain"],
	["container", "application/zip"],
]);
/**
 * One file name as a flex row: the head shrinks and carries the single ellipsis,
 * the tail (its extension or ending, see `splitFileNameTail`) never shrinks, so
 * the extension stays whole at any card width.
 *
 * WHY NO CHARACTER BUDGET (design D2): pre-truncating with
 * `middleTruncateFileName` and then letting `text-overflow` clip the head put
 * TWO ellipses on one 240px card (`Customer onboa…list….docx`) and detached the
 * extension from the name it belonged to. The head holds the whole name now and
 * CSS is the only truncator: one ellipsis, measured against the width the card
 * actually gets instead of an estimated code-point count.
 *
 * BIDI: the row takes its direction from the whole name (`dir="auto"` reads the
 * first strong character of its descendants), so an Arabic name lays its parts
 * out right to left. Isolation alone does NOT hold a `.` in place: the full stop
 * is a neutral, and inside an RTL run it takes that run's direction, so `.csv`
 * painted as `csv.` (design D3). A tail that IS an extension therefore declares
 * `dir="ltr"` — an extension is Latin-ordered data, not a word — which pins the
 * dot to the left of the letters, while the isolate keeps the tail whole and out
 * of its neighbours' ordering. A tail that is instead the last few characters of
 * an extension-less name keeps the row's direction: those are letters of the
 * name's own script, and pinning them LTR would print the fragment reversed.
 * D9: the name is text only. A useId-generated reference may point at it,
 * but replay collects the literal value of title/aria-label/data attributes.
 */
export function FileNameLabel({
	id,
	label,
	available,
}: {
	id?: string;
	label: string;
	available: boolean;
}) {
	const name =
		cleanBridgeFileLabel(label) || t("ui.teamBridge.attachmentCard.file");
	const { head, tail } = splitFileNameTail(name);
	return (
		<span
			dir="auto"
			className={cn(
				"flex min-w-0 font-medium",
				USER_CONTENT_CLASS,
				available ? "text-ink" : "text-ink-muted",
			)}
		>
			{/* Flex separates the head and suffix in the accessible name. An
			    unsplit, also masked text node reads the original name as one. */}
			{id && (
				<span id={id} className="sr-only">
					{name}
				</span>
			)}
			<span
				aria-hidden={id ? true : undefined}
				data-file-name-part="head"
				className="min-w-0 truncate"
				style={{ unicodeBidi: "isolate" }}
			>
				{head}
			</span>
			{tail && (
				<span
					aria-hidden={id ? true : undefined}
					data-file-name-part="tail"
					/* Only an extension is direction-free data; see the note above. */
					dir={tail.startsWith(".") ? "ltr" : undefined}
					className="shrink-0 whitespace-pre"
					style={{ unicodeBidi: "isolate" }}
				>
					{tail}
				</span>
			)}
		</span>
	);
}

export function bridgeFileFacts(
	file: BridgeFileDescriptor,
	available: boolean,
) {
	const name = file.displayName;
	const extension = name ? extensionOf(name) : null;
	const kind = CLASS_MIME.has(file.fileClass) ? file.fileClass : "other";
	/* Use the chat card's `PDF · 2.4 MB` vocabulary, or the server class when
	 * no extension is known. Don't repeat the title of a nameless File. */
	const size =
		available && Number.isSafeInteger(file.size) && file.size > 0
			? attachmentSizeLabel(file.size)
			: null;
	if (!name && kind === "other") return size;
	const type =
		name && extension
			? attachmentTypeLabel(name)
			: t("ui.teamBridge.fileCard.kind", { kind });
	return size ? t("ui.chat.attachments.file_meta", { type, size }) : type;
}

/** The main card action and Save are siblings; neither activates the other. */
function BridgeFileCard({
	file,
	index,
	count,
	width,
	readFile,
	getFilePreview,
	pdfCover,
}: {
	file: BridgeFileDescriptor;
	index: number;
	count: number;
	width: number;
	readFile?: ReadBridgeFile;
	getFilePreview?: GetFilePreview;
	pdfCover?: BridgePdfCoverAccess;
}) {
	const card = useRef<HTMLLIElement>(null);
	const button = useRef<HTMLButtonElement>(null);
	const refocus = useRef(false);
	const saveState = useBridgeFileSave(file, index, readFile, () => {
		refocus.current = document.activeElement === button.current;
	});
	const { offersSave } = saveState;
	// Only the default card admits PDF covers. The playable fallback shares
	// the card layout, but must not start a cover read of its own.
	const activation =
		pdfCover && readFile && offersSave
			? pdfCoverActivation(file, pdfCover.activation)
			: null;
	const cover =
		activation && pdfCover && readFile ? (
			<BridgePdfCover
				key={JSON.stringify([
					pdfCover.scopeKey,
					activation,
					file.id,
					file.size,
					file.expiresAt,
				])}
				file={file}
				readFile={readFile}
				activation={activation}
			/>
		) : null;
	/*
	 * FOCUS STAYS ON THE CARD. A refusal or a too-large answer removes the Save
	 * button the reader just pressed; without a hand-off, focus would fall to the
	 * document and a keyboard reader would lose their place in the transcript.
	 * The card takes it (`tabIndex=-1`: reachable by script, never a tab stop)
	 * and its status line, a polite live region, says what happened.
	 */
	useEffect(() => {
		if (offersSave || !refocus.current) return;
		refocus.current = false;
		card.current?.focus({ preventScroll: true });
	}, [offersSave]);
	return (
		<BridgeFileCardView
			file={file}
			index={index}
			count={count}
			width={width}
			cardRef={card}
			saveRef={button}
			saveState={saveState}
			hasReader={Boolean(readFile)}
			getFilePreview={getFilePreview}
			cover={cover}
		/>
	);
}

/** A failed inline player uses the same card without starting a new Save
 * lifecycle; a Save already in flight is still owned by that player. */
export function BridgeFileCardView({
	file,
	index,
	count,
	width,
	cardRef,
	saveRef,
	saveState: { phase, view, offersSave, save },
	hasReader,
	getFilePreview,
	previewIssue,
	cover,
}: {
	file: BridgeFileDescriptor;
	index: number;
	count: number;
	width: number;
	cardRef: Ref<HTMLLIElement>;
	saveRef: Ref<HTMLButtonElement>;
	saveState: ReturnType<typeof useBridgeFileSave>;
	hasReader: boolean;
	getFilePreview?: GetFilePreview;
	previewIssue?: string;
	cover?: ReactNode;
}) {
	const nameId = useId();
	const actionId = useId();
	const available = view === "available";
	const previewKind =
		offersSave && getFilePreview ? filePreviewKind(file) : null;
	const onPreviewFile = previewKind ? getFilePreview?.(previewKind) : undefined;
	const name = file.displayName;
	const facts = bridgeFileFacts(file, available);
	/* The status line says the one thing that is true now, always in the card's
	 * status ink. An expired, refused or over-ceiling file is a fact about the
	 * file: `too_large` can never succeed and offers no control, so it takes no
	 * alarm at all (design round 1, D4). */
	const status =
		view === "expired"
			? t("ui.teamBridge.fileCard.expired")
			: view === "unavailable"
				? t("ui.teamBridge.fileCard.unavailable")
				: phase === "saving"
					? t("ui.teamBridge.fileCard.saving")
					: phase === "failed"
						? t("ui.teamBridge.fileCard.save_failed")
						: phase === "too_large"
							? t("ui.teamBridge.fileCard.too_large")
							: (previewIssue ?? facts);
	/*
	 * A RETRYABLE failure is marked by its GLYPH, not its words (design round 1,
	 * D3). `danger` as 11px text on this card's `mediaSurface` fill measured
	 * 4.17-4.44:1 in ten light palettes, under the 4.5:1 text floor, and
	 * re-authoring `danger` would move every danger surface in the app. So the
	 * words stay in the status ink and a `danger` alert glyph replaces the kind
	 * glyph in the tile (the composer's dictation-failure pattern), on the
	 * tile's `elevated` fill - a pairing the contract asserts at the text floor
	 * ("team bridge file card failure glyph"). Without colour it still reads as
	 * a failure: a distinct glyph and "Couldn't save. Try again."
	 */
	const failed = available && phase === "failed";
	const body = (
		<span className="min-w-0 flex-1 text-body-sm">
			{name ? (
				<FileNameLabel
					id={previewIssue ? nameId : undefined}
					label={name}
					available={available}
				/>
			) : (
				<span
					dir="auto"
					className={cn(
						"block truncate font-medium",
						available ? "text-ink" : "text-ink-muted",
					)}
				>
					{t("ui.teamBridge.attachmentCard.file")}
				</span>
			)}
			{previewIssue && facts && (
				<span className="block truncate text-meta-sm text-ink-dim">
					{facts}
				</span>
			)}
			{status && (
				<span
					aria-live="polite"
					/* Two lines keep both halves of a translated Save failure reachable. */
					className="line-clamp-2 break-words text-meta-sm text-ink-dim"
				>
					{status}
				</span>
			)}
		</span>
	);
	return (
		<li
			ref={cardRef}
			tabIndex={-1}
			style={{ width }}
			data-bridge-file-card={view}
			data-bridge-playback={previewIssue ? "unavailable" : undefined}
			data-file-save={available && hasReader ? phase : undefined}
			/*
			 * GROWS, NEVER CLIPS (design round 1, D1). The shared chip is a fixed
			 * 48px; a file card's status can need two lines (`ru`, and `ur` in the
			 * compact 240px card, cut "try again" mid-word). So this card is a
			 * 48px MINIMUM with the chip's own 6px vertical breathing room: one-line
			 * cards measure exactly as before, and a long locale adds a line.
			 */
			className={cn(
				CHIP_CLASS,
				"h-auto min-h-12 gap-2.5 py-1.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus",
				cover && "flex-wrap",
			)}
		>
			<span className={cn(CHIP_TILE_CLASS, "text-ink-muted")}>
				{failed ? (
					<CircleAlert
						size={16}
						aria-hidden="true"
						data-file-save-failed=""
						className="text-danger"
					/>
				) : available ? (
					<AttachmentKindIcon
						name={name ?? ""}
						mimeType={
							previewKind && isBridgeRaster(previewKind)
								? previewKind
								: CLASS_MIME.get(file.fileClass)
						}
						className="size-4"
					/>
				) : view === "expired" ? (
					<Clock size={16} aria-hidden="true" />
				) : (
					<FileX size={16} aria-hidden="true" />
				)}
			</span>
			{previewKind && onPreviewFile ? (
				<button
					type="button"
					data-bridge-file-preview=""
					aria-haspopup={isBridgeRaster(previewKind) ? "dialog" : undefined}
					className={cn(
						"flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-xs px-1 text-start text-ink-muted hover:bg-row-hover hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus",
					)}
					onClick={(event) =>
						onPreviewFile(file, index, previewKind, event.currentTarget)
					}
				>
					<span className="sr-only">{t("ui.common.file_actions.preview")}</span>
					{body}
					<Eye size={16} aria-hidden="true" className="shrink-0" />
				</button>
			) : (
				body
			)}
			{offersSave && (
				<button
					type="button"
					ref={saveRef}
					/* The image tile's Save, exactly (design round 1, D2). */
					className={cn(CLUSTER_BUTTON_CLASS, "shrink-0")}
					/* D9: a position, never the name. The tooltip is the image tile's
					   own plain "Save as…", the same action through the same dialog. */
					aria-labelledby={
						previewIssue && name ? `${actionId} ${nameId}` : undefined
					}
					aria-label={
						previewIssue && name
							? undefined
							: t("ui.teamBridge.fileCard.save", {
									index: String(index + 1),
									count: String(count),
								})
					}
					title={t("ui.chat.image_actions.save_as")}
					/* Busy, not disabled: a disabled button drops the focus the reader
					   pressed it with. The press is refused in `save` instead. */
					aria-busy={phase === "saving" || undefined}
					aria-disabled={phase === "saving" || undefined}
					onClick={() => void save()}
				>
					{previewIssue && name && (
						<span id={actionId} className="sr-only">
							{t("ui.chat.image_actions.save_as")}
						</span>
					)}
					{phase === "saving" ? (
						<Spinner size="sm" />
					) : (
						<Download size={16} aria-hidden="true" />
					)}
				</button>
			)}
			{cover}
		</li>
	);
}

/**
 * Generic files (S3b) as cards: a class glyph, the cleaned name, `TYPE · size`,
 * and Save when the caller provides a byte reader. PDF covers are opt-in per
 * caller: eager for small visible member files, otherwise only on a press.
 *
 * AUTHORITY STAYS WITH THE CALLER. `readFile` is the member relay in a thread
 * and the owner-audit relay in the audit; this module never picks a route. With
 * no `readFile` (an audit row without a captured owner, a thread whose tenant is
 * unknown) a card offers nothing and says nothing it cannot do. Save appears
 * only on a `bound` file whose deadline has not passed.
 *
 * D9: the name is visible text inside `dir="auto"` (an Arabic or Hebrew name
 * lays out by its own direction inside any UI locale). It never appears in an
 * aria-label, id, data attribute, title or log; Save is named by position and
 * the list by a count. A list with no descriptors but a positive `count` is one
 * count-only receipt.
 */
export function BridgeFileGroup({
	files,
	count = files.length,
	compact = false,
	readFile,
	getFilePreview,
	pdfCover,
	renderFile,
}: {
	files: readonly BridgeFileDescriptor[];
	count?: number;
	compact?: boolean;
	readFile?: ReadBridgeFile;
	getFilePreview?: GetFilePreview;
	pdfCover?: BridgePdfCoverAccess;
	renderFile?: RenderFile;
}) {
	useI18nLocale();
	const width = fileCardWidth(compact);
	const cards = files.flatMap((file, index) => {
		const alternate = renderFile?.(file, index, files.length);
		if (alternate === null) return [];
		return [
			alternate ?? (
				<BridgeFileCard
					key={file.id}
					file={file}
					index={index}
					count={files.length}
					width={width}
					readFile={readFile}
					getFilePreview={getFilePreview}
					pdfCover={pdfCover}
				/>
			),
		];
	});
	const unseen = count - files.length;
	if (!cards.length && unseen <= 0) return null;
	return (
		<ul
			aria-label={t("ui.teamBridge.fileCard.list", {
				count: cards.length || unseen,
			})}
			className="mt-1.5 flex min-w-0 flex-wrap items-start gap-2 has-[[data-bridge-playback]]:flex-col has-[[data-bridge-playback]]:flex-nowrap"
		>
			{cards.length ? (
				cards
			) : (
				<li
					style={{ width }}
					data-bridge-file-card="count-only"
					className={cn(CHIP_CLASS, "gap-2.5")}
				>
					<span className={cn(CHIP_TILE_CLASS, "text-ink-muted")}>
						<FileIcon size={16} aria-hidden="true" />
					</span>
					<span className="min-w-0 flex-1 text-body-sm">
						<span dir="auto" className="block truncate font-medium text-ink">
							{t("ui.teamBridge.fileCard.list", { count: unseen })}
						</span>
					</span>
				</li>
			)}
		</ul>
	);
}
