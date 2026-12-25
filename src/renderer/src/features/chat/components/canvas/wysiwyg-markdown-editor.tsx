import {
	htmlToMarkdown,
	markdownToHtml,
} from "@features/chat/components/canvas/wysiwyg-utils";
import type { EditDiff } from "@shared/api/local-operator/types";
import { BaseDialog } from "@shared/components/common/base-dialog";
import { FindReplaceWidget } from "@shared/components/common/find-replace-widget";
import {
	Alert,
	Button,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	Textarea,
	Tooltip,
} from "@shared/components/ui";
import { useDebounce } from "@shared/hooks/use-debounce";
import { useDebouncedValue } from "@shared/hooks/use-debounced-value";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import type { UndoManager } from "@shared/lib/undo-manager";
import { cn } from "@shared/lib/utils";
import { useUndoManagerStore } from "@shared/store/undo-manager-store";
import { showSuccessToast } from "@shared/utils/toast-manager";
import {
	Bold,
	Code,
	Ellipsis,
	FileCode,
	Image,
	Italic,
	Link,
	List,
	ListOrdered,
	Minus,
	Quote,
	Redo,
	SquareCheckBig,
	Strikethrough,
	Table,
	Undo,
} from "lucide-react";
import { type FC, memo, useId, useMemo } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CanvasDocument } from "../../types/canvas";
import { resolveCanvasHref } from "../../utils/canvas-link-target";
import type { CanvasPane } from "../../utils/canvas-pane";
import { clickDecision } from "../../utils/link-actions";
import {
	openLocalTarget,
	openUrlTarget,
	selectionTouches,
} from "../../utils/link-open";
import { openPathInCanvas, opensInCanvas } from "../../utils/open-in-canvas";
import { closeDocumentBuffer } from "./close-report";
import {
	adoptBuffer,
	bufferText,
	commitCanvasDocument,
	proposeBuffer,
	saveBuffer,
} from "./document-buffers";
import { isDocumentDirty } from "./file-freshness";
import { InlineEdit } from "./inline-edit";
import { useRightCanvasSurface } from "./right-canvas-surface-context";
import type { MarkdownEditorCodec } from "./source-preserving-markdown";
import { CanvasLinkToolbar } from "./wysiwyg/canvas-link-toolbar";
import { InsertImageDialog } from "./wysiwyg/insert-image-dialog";
import type { LinkDialogData } from "./wysiwyg/insert-link-dialog";
import { InsertLinkDialog } from "./wysiwyg/insert-link-dialog";
import { InsertTablePopover } from "./wysiwyg/insert-table-popover";
import { SelectionBubbleToolbar } from "./wysiwyg/selection-bubble-toolbar";
import {
	type SlashCommandId,
	SlashCommandMenu,
	estimateSlashMenuHeight,
	filterSlashCommands,
	getSlashCommands,
	slashOptionId,
} from "./wysiwyg/slash-command-menu";
import {
	TextStyleDropdown,
	type TextType,
} from "./wysiwyg/text-style-dropdown";

/**
 * Calculates the cursor position within the markdown content by converting HTML position to markdown position
 */
const getCursorPosition = (
	editorElement: HTMLElement,
	range: Range,
): number => {
	// Create a range from the start of the editor to the cursor position
	const preCaretRange = document.createRange();
	preCaretRange.selectNodeContents(editorElement);
	preCaretRange.setEnd(range.startContainer, range.startOffset);

	// Get the HTML content up to the cursor position
	const htmlBeforeCursor = preCaretRange.cloneContents();
	const tempDiv = document.createElement("div");
	tempDiv.appendChild(htmlBeforeCursor);

	// Convert the HTML before cursor to markdown
	const markdownBeforeCursor = htmlToMarkdown(tempDiv.innerHTML);

	// Return the length of the markdown content before cursor
	return markdownBeforeCursor.length;
};

/**
 * Formats selection with context for the edit API
 */
const formatSelectionWithContext = (
	fullContent: string,
	selectedText: string,
	cursorPosition?: number,
	editorElement?: HTMLElement | null,
	range?: Range,
): string => {
	if (editorElement && range && !range.collapsed) {
		const beforeRange = document.createRange();
		beforeRange.selectNodeContents(editorElement);
		beforeRange.setEnd(range.startContainer, range.startOffset);

		const afterRange = document.createRange();
		afterRange.selectNodeContents(editorElement);
		afterRange.setStart(range.endContainer, range.endOffset);

		const tempDiv = document.createElement("div");

		tempDiv.appendChild(range.cloneContents());
		const selectedHtml = tempDiv.innerHTML;
		tempDiv.innerHTML = "";

		tempDiv.appendChild(beforeRange.cloneContents());
		const beforeHtml = tempDiv.innerHTML;
		tempDiv.innerHTML = "";

		tempDiv.appendChild(afterRange.cloneContents());
		const afterHtml = tempDiv.innerHTML;
		tempDiv.innerHTML = "";

		const textBefore = htmlToMarkdown(beforeHtml);
		const selectedTextMd = htmlToMarkdown(selectedHtml);
		const textAfter = htmlToMarkdown(afterHtml);

		// Truncate text before and after to 120 chars max with ellipsis
		const truncatedTextBefore =
			textBefore.length > 120 ? `${textBefore.slice(-120)}` : textBefore;
		const truncatedTextAfter =
			textAfter.length > 120 ? `${textAfter.slice(0, 120)}` : textAfter;

		return `<text_before>${truncatedTextBefore}</text_before><selected_text>${selectedTextMd}</selected_text><text_after>${truncatedTextAfter}</text_after>`;
	}

	if (selectedText) {
		// Find the position of the selected text in the full content
		const selectionStart = fullContent.indexOf(selectedText);
		if (selectionStart === -1) {
			// Fallback if we can't find the selection
			return `<text_before></text_before><selected_text>${selectedText}</selected_text><text_after></text_after>`;
		}

		const textBefore = fullContent.substring(0, selectionStart);
		const textAfter = fullContent.substring(
			selectionStart + selectedText.length,
		);

		// Truncate text before and after to 120 chars max with ellipsis
		const truncatedTextBefore =
			textBefore.length > 120 ? `${textBefore.slice(-120)}` : textBefore;
		const truncatedTextAfter =
			textAfter.length > 120 ? `${textAfter.slice(0, 120)}` : textAfter;

		return `<text_before>${truncatedTextBefore}</text_before><selected_text>${selectedText}</selected_text><text_after>${truncatedTextAfter}</text_after>`;
	}

	if (cursorPosition !== undefined && cursorPosition >= 0) {
		// Empty selection at cursor position
		const textBefore = fullContent.substring(0, cursorPosition);
		const textAfter = fullContent.substring(cursorPosition);

		// Truncate text before and after to 120 chars max with ellipsis
		const truncatedTextBefore =
			textBefore.length > 120 ? `${textBefore.slice(-120)}` : textBefore;
		const truncatedTextAfter =
			textAfter.length > 120 ? `${textAfter.slice(0, 120)}` : textAfter;

		return `<text_before>${truncatedTextBefore}</text_before><selected_text></selected_text><text_after>${truncatedTextAfter}</text_after>`;
	}

	// Fallback
	return `<text_before>${fullContent}</text_before><selected_text></selected_text><text_after></text_after>`;
};

type WysiwygMarkdownEditorProps = {
	/** Explicit-save hosts own persistence; never enlist their drafts in Canvas buffers. */
	draft?: {
		onChange: (markdown: string) => void;
		onLocalDraftActiveChange?: (active: boolean) => void;
		sourceVersion?: number;
		disabled?: boolean;
		label: string;
		codec?: MarkdownEditorCodec;
		sourceLabel?: string;
		sourceStaleLabel?: string;
	};
	document: CanvasDocument;
	conversationId?: string;
	agentId?: string;
	/**
	 * Render the block-format menu open.
	 *
	 * For stories only, and it earns its place: `:hover` and a real click
	 * cannot be forced from markup, so every label inside this menu existed in
	 * no captured frame - which is how "IndentIncrease" and "IndentDecrease"
	 * reached the format list and survived a design round. The date-time
	 * picker carries the same affordance for the same reason.
	 */
	initialFormatMenuOpen?: boolean;
	/**
	 * THE LINE MEASURE, chosen by the HOST because only the host knows how much
	 * width the pane actually has.
	 *
	 * `reading` (the default and every Canvas mount) keeps the 640px column the
	 * comment on the container argues for: dragged wide, 14px body text across a
	 * 1200px panel is ~140 characters a line. `fill` is for a surface whose reader
	 * asked to use the width it was given — the Library's expanded view — where the
	 * panel IS the document and an editor floating in a third of it reads as an
	 * unfinished column. The host's wrapper must agree: a `max-w` on the wrapper
	 * would still narrow a `fill` editor (the double cap the Library had).
	 */
	measure?: "reading" | "fill";
	/**
	 * Ground surface policy. `"canvas"` (default) paints the standalone `bg-canvas`
	 * outside Right Canvas; `"transparent"` lets blended inset hosts (Library detail,
	 * Settings prompt plate) own the single continuous ground without box-in-box seams.
	 */
	surface?: "canvas" | "transparent";
	/**
	 * Top formatting bar visibility. `"toolbar"` (default) shows the slim borderless
	 * strip; `"minimal"` hides it and relies on the floating selection bubble and `/`
	 * slash menu.
	 */
	chrome?: "toolbar" | "minimal";
};

/**
 * Prose rules for the contentEditable subtree.
 *
 * These have to reach elements the component never renders: the editable
 * markup is produced by `markdownToHtml` and written straight into the DOM, so
 * there is no React node to hang a class on. Every rule here is a single
 * descendant selector, so they live on the scroll container rather than in a
 * second stylesheet that would have to be kept in sync by hand.
 */
const editorProseClasses = cn(
	// The editable surface itself.
	//
	// `outline-none` here is a deliberate exception to the rule that a
	// focusable element must show a ring or have a wrapper draw one. This
	// surface fills its entire pane, so a ring would trace the pane border and
	// say nothing about where typing goes; the caret is the focus indicator, as
	// it is in every text editor. The exception holds only because this is a
	// full-pane editing surface - it does not extend to the fields around it.
	"[&_[data-wysiwyg-editor-root]]:min-h-50 [&_[data-wysiwyg-editor-root]]:text-body [&_[data-wysiwyg-editor-root]]:leading-[1.68] [&_[data-wysiwyg-editor-root]]:text-ink [&_[data-wysiwyg-editor-root]]:outline-none",
	// Find/replace, painted through the CSS Custom Highlight API. Highlight
	// pseudo-elements inherit down the tree, so declaring them on the container
	// covers every match inside it.
	"[&::highlight(find-highlight)]:bg-accent-wash [&::highlight(find-highlight)]:text-ink",
	"[&::highlight(current-find-highlight)]:bg-accent [&::highlight(current-find-highlight)]:text-on-accent",
	// Headings: distinct 6-level editorial hierarchy with tighter tracking on top levels.
	"[&_:is(h1,h2,h3,h4,h5,h6)]:text-ink [&_:is(h1,h2,h3,h4,h5,h6):first-child]:mt-0",
	"[&_h1]:mt-7 [&_h1]:mb-2.5 [&_h1]:text-[1.5em] [&_h1]:leading-[1.25] [&_h1]:font-semibold [&_h1]:tracking-tight",
	"[&_h2]:mt-6 [&_h2]:mb-2 [&_h2]:text-[1.25em] [&_h2]:leading-[1.3] [&_h2]:font-semibold [&_h2]:tracking-tight",
	"[&_h3]:mt-5 [&_h3]:mb-1.5 [&_h3]:text-[1.15em] [&_h3]:leading-[1.35] [&_h3]:font-semibold",
	"[&_h4]:mt-4 [&_h4]:mb-1 [&_h4]:text-[1em] [&_h4]:leading-[1.4] [&_h4]:font-semibold",
	"[&_h5]:mt-3 [&_h5]:mb-1 [&_h5]:text-[0.9375em] [&_h5]:leading-[1.45] [&_h5]:font-medium",
	"[&_h6]:mt-3 [&_h6]:mb-1 [&_h6]:text-[0.875em] [&_h6]:leading-[1.45] [&_h6]:font-medium [&_h6]:text-ink-muted",
	// Paragraphs: generous editorial block rhythm.
	"[&_p]:my-2.5 [&_p]:leading-[1.68] [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
	// Lists & custom 16px task checkboxes with subtle checked fade/strikethrough.
	// Logical `ps-6` keeps markers inside the column in RTL locales.
	"[&_:is(ul,ol)]:my-2.5 [&_:is(ul,ol)]:ps-6 [&_ul_li]:list-disc [&_ol_li]:list-decimal [&_li]:my-1 [&_li.task-list-item]:list-none [&_ul:has(>li.task-list-item)]:ps-1",
	"[&_li.task-list-item>input[type='checkbox']]:me-2 [&_li.task-list-item>input[type='checkbox']]:size-4 [&_li.task-list-item>input[type='checkbox']]:cursor-pointer [&_li.task-list-item>input[type='checkbox']]:rounded-xs [&_li.task-list-item>input[type='checkbox']]:align-text-bottom [&_li.task-list-item>input[type='checkbox']]:accent-[var(--color-accent)]",
	"[&_li.task-list-item:has(>input[type='checkbox']:checked)]:text-ink-muted [&_li.task-list-item:has(>input[type='checkbox']:checked)]:line-through",
	// Quotes: crisp 2px start hairline with transparent fill so quotes blend on glass & opaque panes.
	"[&_blockquote]:my-3.5 [&_blockquote]:border-s-2 [&_blockquote]:border-ink/25 [&_blockquote]:bg-transparent [&_blockquote]:ps-3.5 [&_blockquote]:py-0.5 [&_blockquote]:text-ink-muted",
	// Code: glass-safe translucent ink wash for inline code and subtle recessed block for `<pre>`.
	"[&_code]:rounded-xs [&_code]:bg-ink/6 [&_code]:bg-none [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.875em]",
	"[&_pre]:my-3.5 [&_pre]:overflow-auto [&_pre]:rounded-md [&_pre]:border [&_pre]:border-hairline/60 [&_pre]:bg-ink/4 [&_pre]:bg-none [&_pre]:p-3.5 [&_pre]:font-mono [&_pre]:text-mono-sm",
	"[&_pre_code]:rounded-none [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-inherit",
	// Horizontal rules.
	"[&_hr]:my-6 [&_hr]:border-0 [&_hr]:border-t [&_hr]:border-hairline/70",
	// Tables: vertical-borderless editorial tables with crisp header rule and logical inline-end padding.
	// `[&_:is(th,td)]:pe-4` and `[&_:is(th,td):last-child]:pe-0` are pinned by scripts/rtl-layout.test.mjs.
	"[&_table]:my-4 [&_table]:w-full [&_table]:border-collapse",
	"[&_:is(th,td)]:border-hairline/70 [&_:is(th,td)]:border-b [&_:is(th,td)]:py-2 [&_:is(th,td)]:pe-4 [&_:is(th,td)]:text-start [&_:is(th,td):last-child]:pe-0",
	"[&_thead_th]:border-hairline [&_thead_th]:border-b [&_th]:font-semibold [&_th]:text-ink-muted",
	"[&_tbody_tr:last-child_td]:border-b-0",
	// Links: quiet dotted underline while editing so prose stays readable without loud color noise.
	"[&_a]:text-ink [&_a]:underline [&_a]:decoration-dotted [&_a]:decoration-ink-dim [&_a]:underline-offset-3 [&_a:hover]:text-accent [&_a:hover]:decoration-accent",
	"[&_img]:my-3 [&_img]:h-auto [&_img]:max-w-full [&_img]:rounded-md",
);

/**
 * The inline diff block shown while a suggested edit is under review.
 *
 * Built imperatively (it is injected into the contentEditable subtree), so the
 * classes are named here rather than set as inline styles — an inline
 * `background-color` would have to be a literal, which is how the old version
 * ended up with a red and a green that no theme could reach.
 *
 * Each half is labelled, not merely tinted. The two washes are quiet by
 * design, and simulated at deuteranopia severity 1.0 they meet at ΔE00 2.07
 * in the light palette and 2.35 in the dark — the same block printed twice,
 * on the surface where a person accepts or discards someone else's edit to
 * their own file. The label carries the distinction with no colour in it at
 * all, and it uses the wording `code-editor-diff.ts` already speaks rather
 * than a second vocabulary for the same idea.
 */
const DIFF_CONTAINER_CLASS = "my-3 overflow-hidden rounded-sm";
const DIFF_SIDE_CLASS = "flex gap-2 border-s-2 px-3 py-2";
const DIFF_REMOVED_CLASS = cn(
	DIFF_SIDE_CLASS,
	"border-danger-border bg-danger-wash",
);
const DIFF_ADDED_CLASS = cn(
	DIFF_SIDE_CLASS,
	"border-success-border bg-success-wash",
);
/*
 * A fixed gutter rather than a label-width one: reading the two halves against
 * each other is the whole job, and letting the column size itself would start
 * the old text and the new text at different left edges — "Remove" is wider
 * than "Add". `leading-relaxed` matches the prose beside it so the label sits
 * on the first line rather than above it.
 */
const DIFF_LABEL_CLASS =
	"w-16 shrink-0 select-none font-semibold text-meta leading-relaxed";

/**
 * One half of the review block: which side it is, then the markdown for it
 * rendered as prose.
 *
 * The label is real text, not an `aria-label` on a coloured box, so the same
 * words reach a screen reader and a sighted reader who cannot tell the two
 * washes apart. An empty side is skipped — a pure insertion has nothing to
 * remove, and an empty "- Remove" row would claim otherwise.
 */
const appendDiffSide = (
	container: HTMLElement,
	side: "remove" | "add",
	markdown: string,
) => {
	if (!markdown.trim()) return;
	const isRemove = side === "remove";

	const half = window.document.createElement("div");
	half.className = isRemove ? DIFF_REMOVED_CLASS : DIFF_ADDED_CLASS;

	const label = window.document.createElement("span");
	label.className = cn(
		DIFF_LABEL_CLASS,
		isRemove ? "text-danger" : "text-success",
	);
	label.textContent = isRemove
		? t("ui.canvas.wysiwyg_markdown_editor.remove")
		: t("ui.canvas.wysiwyg_markdown_editor.add");
	half.appendChild(label);

	const content = window.document.createElement("div");
	content.className = "min-w-0 flex-1";
	content.innerHTML = markdownToHtml(markdown);
	half.appendChild(content);

	container.appendChild(half);
};

/**
 * The whole review block for one proposed change.
 *
 * Named as a single group: the two halves are one proposal, and the floating
 * review toolbar already says which change of how many this is, so the block
 * needs a name rather than a visible heading repeating it.
 *
 * Exported for the `DiffReview` story, which used to re-draw this markup by
 * hand. A copy is only accurate until one of the two is edited, and the
 * evidence frames the design review is judged from come from that story.
 */
export const buildDiffContainer = (diff: EditDiff) => {
	const container = window.document.createElement("div");
	container.setAttribute("data-diff-container", "true");
	container.contentEditable = "false";
	container.className = DIFF_CONTAINER_CLASS;
	container.setAttribute("role", "group");
	container.setAttribute(
		"aria-label",
		t("ui.canvas.wysiwyg_markdown_editor.proposed_change"),
	);
	appendDiffSide(container, "remove", diff.find);
	appendDiffSide(container, "add", diff.replace);
	return container;
};

/**
 * Find-match highlighting for browsers without `CSS.highlights`. Same two roles
 * the highlight pseudo-elements above use, so the fallback is indistinguishable.
 */
const FIND_MATCH_CLASS = "bg-accent-wash text-ink";
const FIND_CURRENT_MATCH_CLASS = "bg-accent text-on-accent";

/**
 * A formatting toggle that is on. A colour step, not a raised slab — and it
 * holds that colour on hover so the state does not read as a hover artefact.
 */
const ACTIVE_TOGGLE_CLASS =
	"bg-accent-wash text-accent hover:bg-accent-wash hover:text-accent";

/**
 * The two toggle groups. Both render the same button with the same pressed
 * treatment, so they are data rather than near-identical JSX blocks.
 *
 * `TEXT_FORMATS` is split into the pair that stays on the bar and the one that
 * moves into the overflow menu. Bold and italic are the two markdown carries
 * natively and the two everyone reaches for; strikethrough is a GFM extension
 * that round-trips correctly but is rare enough not to earn a permanent 28px
 * of a panel 440px wide at its narrowest.
 *
 * Underline is gone rather than demoted. It has no markdown, and the toolbar
 * did not merely fail to save it: `execCommand` emits `<u>`, `htmlToMarkdown`
 * writes `*text*`, and reopening the file renders `<em>`. A control that
 * silently turns a user's underline into italics is worse than no control,
 * because the document that comes back is not the one they wrote.
 */
const PRIMARY_TEXT_FORMATS = () =>
	[
		{
			value: "bold",
			label: t("ui.canvas.wysiwyg_markdown_editor.bold_ctrl_b"),
			Icon: Bold,
		},
		{
			value: "italic",
			label: t("ui.canvas.wysiwyg_markdown_editor.italic_ctrl_i"),
			Icon: Italic,
		},
		{
			value: "code",
			label: t("ui.canvas.wysiwyg_markdown_editor.inline_code_ctrl_e"),
			Icon: Code,
		},
	] as const;

const OVERFLOW_TEXT_FORMATS = () =>
	[
		{
			value: "strikethrough",
			label: t("ui.canvas.wysiwyg_markdown_editor.strikethrough"),
			Icon: Strikethrough,
		},
	] as const;

/*
 * Alignment is not offered, and the machinery for it is gone with the menu.
 *
 * It used to live in the overflow menu on the argument that a setting the file
 * cannot hold does not deserve permanent toolbar space - which conceded the
 * whole point and then shipped it anyway. `wysiwyg-utils` has no `text-align`
 * handling in either direction, so an aligned paragraph round-trips as a plain
 * one, and the menu drew an accent checkmark against the current alignment as
 * though it were persisted state. Align left appeared to work only because it
 * is the default.
 */

const SLASH_TRIGGER_REGEX = /(?:^|\s)\/([^\s/]{0,24})$/;
const TRAILING_WHITESPACE_REGEX = /\s$/;
const ZERO_WIDTH_SPACE_REGEX = /\u200B/g;
const EMPTY_ZWSP_CODE_REGEX = /<code\b[^>]*>\u200B+<\/code>/gi;
const INLINE_CODE_BLOCK_SELECTOR =
	"p, div, li, ul, ol, h1, h2, h3, h4, h5, h6, td, th, table, blockquote, pre, hr";

const WysiwygMarkdownEditorComponent: FC<WysiwygMarkdownEditorProps> = ({
	document,
	conversationId,
	agentId,
	initialFormatMenuOpen = false,
	measure = "reading",
	surface = "canvas",
	chrome = "toolbar",
	draft,
}) => {
	/*
	 * A REMOUNT MUST SHOW THE RETAINED DRAFT, not the file's bytes. The buffer
	 * owner outlives this component (dock/route switches unmount it), so the
	 * editor's first paint and its document-id effect below both hydrate from
	 * `bufferText` when a buffer exists; `document.content` is only the fallback
	 * for a document the owner has never seen.
	 */

	const locale = useI18nLocale();
	const { inRightCanvas, glassSurface } = useRightCanvasSurface();
	const [content, setContent] = useState(() =>
		draft ? document.content : (bufferText(document.id) ?? document.content),
	);
	const [hasUserChanges, setHasUserChanges] = useState(false);
	const [currentTextType, setCurrentTextType] = useState<TextType>("paragraph");
	const [selectedFormats, setSelectedFormats] = useState<string[]>([]);
	const [isLinkDialogOpen, setIsLinkDialogOpen] = useState(false);
	const [linkDialogData, setLinkDialogData] = useState<LinkDialogData>({
		url: "",
		text: "",
	});
	const [isImageDialogOpen, setIsImageDialogOpen] = useState(false);
	const [tableAnchorEl, setTableAnchorEl] = useState<HTMLElement | null>(null);
	// The overflow menu's trigger doubles as the anchor for the table-size grid
	// launched from inside that menu.
	const overflowTriggerRef = useRef<HTMLButtonElement>(null);
	const [showFindReplace, setShowFindReplace] = useState(false);
	const [findReplaceMode, setFindReplaceMode] = useState<"find" | "replace">(
		"find",
	);
	const [searchQuery, setSearchQuery] = useState("");
	const [matchRanges, setMatchRanges] = useState<Range[]>([]);
	const [currentMatchIndex, setCurrentMatchIndex] = useState(-1);
	const [inlineEdit, setInlineEdit] = useState<{
		selection: string;
		position: { top: number; left: number };
		range: Range | null;
	} | null>(null);
	const [reviewState, setReviewState] = useState<{
		diffs: EditDiff[];
		currentIndex: number;
		approvedDiffs: EditDiff[];
		originalContent: string;
	} | null>(null);
	const [insertionPosition, setInsertionPosition] = useState<{
		diff: EditDiff;
		top: number;
	} | null>(null);
	const activeDiff = reviewState?.diffs[reviewState.currentIndex];
	const insertionPositionReady =
		activeDiff?.find !== "" || insertionPosition?.diff === activeDiff;
	const selectionRef = useRef<Range | null>(null);
	/*
	 * The anchor an Edit from the canvas link strip is rewriting, or `null` for
	 * an ordinary Insert. Read by the dialog's Apply (update in place) and by its
	 * Close (hand focus and the selection back to the editor).
	 */
	const editingLinkRef = useRef<Element | null>(null);
	const editorContentRef = useRef<HTMLDivElement>(null);
	const relativeContainerRef = useRef<HTMLDivElement>(null);
	const scrollPositionRef = useRef<number | null>(null);
	const slashListboxId = useId();
	const [slashMenu, setSlashMenu] = useState<{
		query: string;
		position: { top: number; left: number; placement: "above" | "below" };
		range: Range;
	} | null>(null);
	const [slashActiveIndex, setSlashActiveIndex] = useState(0);
	const allSlashCommands = useMemo(() => {
		void locale;
		return getSlashCommands();
	}, [locale]);
	const filteredSlashCommands = useMemo(
		() =>
			slashMenu ? filterSlashCommands(allSlashCommands, slashMenu.query) : [],
		[allSlashCommands, slashMenu],
	);

	const debouncedContent = useDebouncedValue(content, 3000);
	const editorRef = useRef<HTMLDivElement>(null);
	/*
	 * The canvas pane this editor hosts, or `null` when it is not the canvas's
	 * (the Library markdown viewer and the Settings system-prompt editor pass no
	 * conversation and have no pane in reach). Every link affordance below hangs
	 * off this answer, and it is the same opener shape the transcript's anchor
	 * and link toolbar read from their context, so a press and a strip button
	 * cannot disagree about where a document opens.
	 */
	const canvasPane = useMemo<CanvasPane | null>(
		() =>
			conversationId
				? {
						openInCanvas: (path: string) =>
							openPathInCanvas(conversationId, path),
					}
				: null,
		[conversationId],
	);
	const codec = draft?.codec;
	const readCurrentMarkdown = useCallback(() => {
		const root = editorRef.current;
		if (!root) return "";
		if (codec) {
			if (!root.textContent?.includes("\u200B")) {
				return codec.read(root);
			}
			// Strip transient zero-width caret placeholders outside opaque atoms so
			// collapsed Ctrl+E toggles never leak U+200B or empty `` into Markdown.
			const clone = root.cloneNode(true) as HTMLDivElement;
			const walker = window.document.createTreeWalker(
				clone,
				NodeFilter.SHOW_TEXT,
			);
			const textNodes: Text[] = [];
			let node: Node | null = walker.nextNode();
			while (node) {
				if (!node.parentElement?.closest("[data-prompt-opaque]")) {
					textNodes.push(node as Text);
				}
				node = walker.nextNode();
			}
			for (const textNode of textNodes) {
				if (textNode.data.includes("\u200B")) {
					textNode.data = textNode.data.replace(ZERO_WIDTH_SPACE_REGEX, "");
				}
			}
			for (const codeEl of clone.querySelectorAll("code")) {
				if (!codeEl.closest("[data-prompt-opaque]") && !codeEl.textContent) {
					codeEl.remove();
				}
			}
			return codec.read(clone);
		}
		const cleanHtml = root.innerHTML
			.replace(EMPTY_ZWSP_CODE_REGEX, "")
			.replace(ZERO_WIDTH_SPACE_REGEX, "");
		return htmlToMarkdown(cleanHtml);
	}, [codec]);
	const [opaqueEdit, setOpaqueEdit] = useState<{
		id: string;
		source: string;
		expected: string;
		codec: MarkdownEditorCodec;
		sourceVersion: number | undefined;
		insertionRange?: Range;
	} | null>(null);
	const [opaqueSource, setOpaqueSource] = useState("");
	const [opaqueStale, setOpaqueStale] = useState(false);
	const opaqueIsStale =
		opaqueStale ||
		(opaqueEdit !== null && opaqueEdit.sourceVersion !== draft?.sourceVersion);
	const localDraftActiveChange = draft?.onLocalDraftActiveChange;
	const openOpaqueEditor = useCallback(
		(atom: { id: string; source: string }, insertionRange?: Range) => {
			if (!codec) return;
			// Ownership begins synchronously, before any refetch can remount the
			// pristine host. Unapplied source is deliberately NOT an onChange value.
			localDraftActiveChange?.(true);
			setOpaqueEdit({
				...atom,
				expected: readCurrentMarkdown(),
				codec,
				sourceVersion: draft?.sourceVersion,
				insertionRange,
			});
			setOpaqueSource(atom.source);
			setOpaqueStale(false);
		},
		[codec, readCurrentMarkdown, localDraftActiveChange, draft?.sourceVersion],
	);
	const closeOpaqueEditor = useCallback(() => {
		setOpaqueEdit(null);
		localDraftActiveChange?.(false);
	}, [localDraftActiveChange]);
	useEffect(
		() => () => localDraftActiveChange?.(false),
		[localDraftActiveChange],
	);
	const originalContentRef = useRef(document.content);
	const isInitialLoadRef = useRef(true);
	const [canUndo, setCanUndo] = useState(false);
	const [canRedo, setCanRedo] = useState(false);

	const { getOrCreateManager, removeManager } = useUndoManagerStore();
	const isDraft = Boolean(draft);
	const undoManagerRef = useRef<UndoManager | null>(null);

	const findHighlightRegistry = "find-highlight";
	const currentFindHighlightRegistry = "current-find-highlight";

	useEffect(() => {
		if (window.CSS && CSS.highlights) {
			if (!CSS.highlights.has(findHighlightRegistry)) {
				CSS.highlights.set(findHighlightRegistry, new Highlight());
			}
			if (!CSS.highlights.has(currentFindHighlightRegistry)) {
				CSS.highlights.set(currentFindHighlightRegistry, new Highlight());
			}
		}
	}, []);

	/*
	 * THE BUFFER OWNER OWNS THIS DOCUMENT'S TEXT (round 4). The editor registers the
	 * document, hands the owner a `commit` port for the store, and reports its text;
	 * the owner is the only writer, and it writes its own current copy.
	 */
	const latestDocumentRef = useRef(document);
	latestDocumentRef.current = document;
	useEffect(() => {
		if (draft) return;
		adoptBuffer({
			documentId: document.id,
			path: document.path,
			text: document.content,
			mtimeMs: document.readMtimeMs,
			commit: (text, mtimeMs) => {
				if (!conversationId) return;
				const current = latestDocumentRef.current;
				commitCanvasDocument(conversationId, {
					...current,
					content: text,
					readMtimeMs: mtimeMs ?? current.readMtimeMs,
					lastAgentModified: mtimeMs ?? current.lastAgentModified,
				});
			},
		});
	}, [conversationId, document, draft]);

	// Manual save function that bypasses debounce
	const handleManualSave = useCallback(() => {
		if (
			draft ||
			!document.path ||
			!hasUserChanges ||
			content === originalContentRef.current
		) {
			return;
		}

		/*
		 * A manual save is EXPLICIT: the gate never refuses it, and it owes the same
		 * baseline every other write owes (the save moves the file's mtime, so the
		 * store is told which document the gate probed after writing). The toast is
		 * honest about which version won: an explicit save over a file that had
		 * changed replaces it, and the row says so in the same breath.
		 */
		proposeBuffer(document.id, content);
		void saveBuffer(document.id, { explicit: true })
			.then((outcome) => {
				if (outcome.status !== "written") return;
				showSuccessToast(
					outcome.replaced
						? t(
								"ui.canvas.wysiwyg_markdown_editor.file_saved_replacing_the_change",
							)
						: t("ui.canvas.wysiwyg_markdown_editor.file_saved"),
				);
			})
			.catch((error) => {
				// The bytes are not on disk, so the buffer stays dirty and the next
				// save attempts it again.
				console.error("Could not save the document:", error);
			});
	}, [content, document.id, document.path, hasUserChanges, draft]);

	const updateCurrentTextType = useCallback(() => {
		const selection = window.getSelection();
		if (!selection?.rangeCount) return;

		const range = selection.getRangeAt(0);
		let element: Node | null = range.startContainer;

		if (element.nodeType === Node.TEXT_NODE && element.parentElement) {
			element = element.parentElement;
		}

		while (
			element &&
			element !== editorRef.current &&
			element instanceof Element
		) {
			const tagName = element.tagName?.toLowerCase();
			if (tagName && ["h1", "h2", "h3", "h4", "h5", "h6"].includes(tagName)) {
				setCurrentTextType(tagName as TextType);
				return;
			}
			element = element.parentElement;
		}

		setCurrentTextType("paragraph");
	}, []);

	const updateSelectedFormats = useCallback(() => {
		const formats: string[] = [];

		if (window.document.queryCommandState("bold")) formats.push("bold");
		if (window.document.queryCommandState("italic")) formats.push("italic");
		if (window.document.queryCommandState("strikeThrough"))
			formats.push("strikethrough");

		const selection = window.getSelection();
		if (selection?.rangeCount && editorRef.current) {
			const range = selection.getRangeAt(0);
			let node: Node | null = range.startContainer;
			if (node.nodeType === Node.TEXT_NODE) {
				node = node.parentElement;
			}
			let inPre = false;
			let inCode = false;
			let inTask = false;
			let listTag: "ul" | "ol" | null = null;
			let inQuote = false;
			let inLink = false;
			while (node && node !== editorRef.current && node instanceof Element) {
				const tag = node.tagName.toLowerCase();
				if (tag === "pre") inPre = true;
				else if (tag === "code") inCode = true;
				else if (tag === "blockquote") inQuote = true;
				else if (tag === "a") inLink = true;
				else if (tag === "li" && node.classList.contains("task-list-item"))
					inTask = true;
				else if ((tag === "ul" || tag === "ol") && listTag === null)
					listTag = tag;
				node = node.parentElement;
			}
			if (inCode && !inPre) formats.push("code");
			if (inPre) formats.push("pre");
			if (inQuote) formats.push("blockquote");
			if (inLink) formats.push("link");
			if (inTask) formats.push("task");
			else if (listTag === "ul") formats.push("ul");
			else if (listTag === "ol") formats.push("ol");
		}

		setSelectedFormats(formats);
	}, []);

	const handleContentChange = useCallback(() => {
		if (!editorRef.current) return;

		const markdownContent = readCurrentMarkdown();

		setContent(markdownContent);
		// The host must see this event before a subsequent Source/Save click;
		// waiting for an effect would introduce a lost-last-keystroke boundary.
		if (codec && reportedContent.current !== markdownContent) {
			reportedContent.current = markdownContent;
			draft?.onChange(markdownContent);
		}

		if (isInitialLoadRef.current) {
			isInitialLoadRef.current = false;
		}

		/*
		 * THE READER'S TEXT, reported to its owner (I1) on every change. The owner
		 * recomputes the dirty flag from it - so an undo back to the file's own bytes
		 * clears it (UX U11) - and publishes the registry the freshness check consults
		 * before replacing anything.
		 */
		if (!draft) proposeBuffer(document.id, markdownContent);
		if (markdownContent !== originalContentRef.current) {
			setHasUserChanges(true);
		}

		updateCurrentTextType();
		updateSelectedFormats();
	}, [
		document.id,
		updateCurrentTextType,
		updateSelectedFormats,
		draft,
		codec,
		readCurrentMarkdown,
	]);

	const clearHighlights = useCallback(() => {
		if (window.CSS && CSS.highlights) {
			CSS.highlights.get(findHighlightRegistry)?.clear();
			CSS.highlights.get(currentFindHighlightRegistry)?.clear();
		} else {
			// Fallback for browsers that don't support the Highlight API
			if (!editorRef.current) return;
			const highlights = editorRef.current.querySelectorAll(
				"span[data-highlight='true']",
			);
			for (const node of highlights) {
				const parent = node.parentNode;
				if (parent) {
					while (node.firstChild) {
						parent.insertBefore(node.firstChild, node);
					}
					parent.removeChild(node);
					parent.normalize();
				}
			}
		}
	}, []);

	const handleFind = useCallback(
		(query: string, startAfterRange?: Range, manageFocus = true) => {
			clearHighlights();
			setSearchQuery(query);
			if (!query || !editorRef.current) {
				setMatchRanges([]);
				setCurrentMatchIndex(-1);
				return 0;
			}

			const ranges: Range[] = [];
			const walker = window.document.createTreeWalker(
				editorRef.current,
				NodeFilter.SHOW_TEXT,
			);
			let node: Node | null = walker.nextNode();
			while (node) {
				const textNode = node as Text;
				const text = textNode.nodeValue;
				if (
					text &&
					!(codec && textNode.parentElement?.closest("[data-prompt-opaque]"))
				) {
					let fromIndex = 0;
					let matchIndex = text
						.toLowerCase()
						.indexOf(query.toLowerCase(), fromIndex);
					while (matchIndex !== -1) {
						const range = window.document.createRange();
						range.setStart(textNode, matchIndex);
						range.setEnd(textNode, matchIndex + query.length);
						ranges.push(range);
						fromIndex = matchIndex + query.length;
						matchIndex = text
							.toLowerCase()
							.indexOf(query.toLowerCase(), fromIndex);
					}
				}
				node = walker.nextNode();
			}

			setMatchRanges(ranges);
			let newIndex = -1;

			if (ranges.length > 0) {
				if (startAfterRange) {
					for (let i = 0; i < ranges.length; i++) {
						if (
							startAfterRange.compareBoundaryPoints(
								Range.END_TO_START,
								ranges[i],
							) <= 0
						) {
							newIndex = i;
							break;
						}
					}
					if (newIndex === -1) {
						newIndex = 0;
					}
				} else {
					newIndex = 0;
				}

				setCurrentMatchIndex(newIndex);

				const activeRange = ranges[newIndex];

				if (window.CSS && CSS.highlights) {
					const findHighlights = new Highlight(...ranges);
					CSS.highlights.set(findHighlightRegistry, findHighlights);

					const currentHighlight = new Highlight(activeRange);
					CSS.highlights.set(currentFindHighlightRegistry, currentHighlight);
				} else {
					// Fallback to span-based highlighting
					for (let i = 0; i < ranges.length; i++) {
						const range = ranges[i];
						const highlightSpan = window.document.createElement("span");
						highlightSpan.dataset.highlight = "true";
						const isCurrent = i === newIndex;
						highlightSpan.className = isCurrent
							? FIND_CURRENT_MATCH_CLASS
							: FIND_MATCH_CLASS;
						range.surroundContents(highlightSpan);
					}
				}

				// Scroll to the active match
				const activeElement = window.document.activeElement;
				activeRange.startContainer.parentElement?.scrollIntoView({
					behavior: "smooth",
					block: "center",
				});
				if (manageFocus) {
					if (
						activeElement instanceof HTMLElement &&
						activeElement !== window.document.body
					) {
						activeElement.focus({ preventScroll: true });
					}
				}
			} else {
				setCurrentMatchIndex(-1);
			}

			return ranges.length;
		},
		[clearHighlights, codec],
	);

	const handleNavigate = useCallback(
		(direction: "next" | "prev") => {
			if (matchRanges.length === 0) return;

			const newIndex =
				direction === "next"
					? (currentMatchIndex + 1) % matchRanges.length
					: (currentMatchIndex - 1 + matchRanges.length) % matchRanges.length;

			setCurrentMatchIndex(newIndex);
			const activeRange = matchRanges[newIndex];

			if (window.CSS && CSS.highlights) {
				const currentHighlight = CSS.highlights.get(
					currentFindHighlightRegistry,
				);
				currentHighlight?.clear();
				currentHighlight?.add(activeRange);
			} else {
				// Fallback
				const highlights = editorRef.current?.querySelectorAll(
					"span[data-highlight='true']",
				);
				if (highlights) {
					highlights.forEach((h, i) => {
						const highlight = h as HTMLElement;
						highlight.className =
							i === newIndex ? FIND_CURRENT_MATCH_CLASS : FIND_MATCH_CLASS;
					});
				}
			}

			// Scroll to the active match
			const activeElement = window.document.activeElement;
			activeRange.startContainer.parentElement?.scrollIntoView({
				behavior: "smooth",
				block: "center",
			});
			if (
				activeElement instanceof HTMLElement &&
				activeElement !== window.document.body
			) {
				activeElement.focus({ preventScroll: true });
			}
		},
		[matchRanges, currentMatchIndex],
	);

	const handleReplace = useCallback(
		(replaceText: string): Promise<void> => {
			return new Promise((resolve) => {
				if (currentMatchIndex === -1 || !matchRanges[currentMatchIndex]) {
					resolve();
					return;
				}

				const range = matchRanges[currentMatchIndex];
				const selection = window.getSelection();
				if (selection) {
					selection.removeAllRanges();
					selection.addRange(range);
					window.document.execCommand("insertText", false, replaceText);
					// After execCommand, selection is collapsed at the end of insertion.
					const caretRange = selection.getRangeAt(0);

					// Defer find to separate it from the undo stack and focus back
					setTimeout(() => {
						handleFind(searchQuery, caretRange, false);
						resolve();
					}, 0);
				} else {
					resolve();
				}
			});
		},
		[currentMatchIndex, matchRanges, handleFind, searchQuery],
	);

	const handleReplaceAll = useCallback(
		(findText: string, replaceText: string) => {
			if (!findText || !editorRef.current) return;
			clearHighlights();
			if (codec) {
				const walker = window.document.createTreeWalker(
					editorRef.current,
					NodeFilter.SHOW_TEXT,
				);
				const nodes: Text[] = [];
				let node: Node | null = walker.nextNode();
				while (node) {
					if (!node.parentElement?.closest("[data-prompt-opaque]"))
						nodes.push(node as Text);
					node = walker.nextNode();
				}
				const expression = new RegExp(
					findText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
					"gi",
				);
				for (const text of nodes)
					text.data = text.data.replace(expression, () => replaceText);
				handleContentChange();
				undoManagerRef.current?.saveCurrentState();
				return;
			}

			const originalHtml = editorRef.current.innerHTML;
			const regex = new RegExp(
				findText.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&"),
				"gi",
			);
			const newHtml = originalHtml.replace(regex, replaceText);

			if (originalHtml !== newHtml) {
				editorRef.current.focus();
				window.document.execCommand("selectAll", false);
				window.document.execCommand("insertHTML", false, newHtml);
			}

			setMatchRanges([]);
			setCurrentMatchIndex(-1);
		},
		[clearHighlights, codec, handleContentChange],
	);

	// Initialize editor content
	// biome-ignore lint/correctness/useExhaustiveDependencies: We need to run this effect only when the document is changed by the user
	useEffect(() => {
		if (editorRef.current && document.id) {
			// A retained draft wins over the file body; see the state initializer.
			const retained = draft ? null : bufferText(document.id);
			const shown = retained ?? document.content;
			const htmlContent = codec ? codec.render(shown) : markdownToHtml(shown);

			if (editorRef.current.innerHTML !== htmlContent) {
				editorRef.current.innerHTML = htmlContent;
			}

			setContent(shown);
			setHasUserChanges(retained !== null && retained !== document.content);
			originalContentRef.current = document.content;
			isInitialLoadRef.current = true;
		}
	}, [document.id]);

	// Update content when lastAgentModified changes
	// biome-ignore lint/correctness/useExhaustiveDependencies: We need to run this effect only when lastAgentModified changes
	useEffect(() => {
		if (document.lastAgentModified && editorRef.current) {
			/*
			 * The same guard as the code editor's, for the same reason (code review
			 * round 1, M3): this is the markdown surface's own route for the store's
			 * bytes to reach the screen, and a check that began before the reader typed
			 * must not take their paragraph with it. `lastAgentModified` is what a text
			 * apply always moves (`withFreshContent`), so this effect fires for exactly
			 * the applies the freshness gate could not have seen.
			 */
			if (isDocumentDirty(document.id)) return;
			const htmlContent = markdownToHtml(document.content);
			if (editorRef.current.innerHTML !== htmlContent) {
				editorRef.current.innerHTML = htmlContent;
				setContent(document.content);
				originalContentRef.current = document.content;
				setHasUserChanges(false);
				undoManagerRef.current?.saveCurrentState();
			}
		}
	}, [document.id, document.lastAgentModified]);

	/*
	 * Publish "this buffer differs from the file", which is what the canvas's
	 * freshness check consults before replacing anything - see the registry in
	 * `file-freshness.ts`. This editor is the one that made it necessary: its
	 * write is debounced by three seconds, so for three seconds after the last
	 * keystroke the store holds bytes the user has already replaced, and a
	 * check driven off the store would see no change and overwrite the typing.
	 */

	/* The unmount is one call: the owner flushes a write that should happen, hands the
	 * buffer's current words to the store's copy of this document through the port
	 * registered above, and keeps the dirty flag while the document is held (R4-1).
	 * On the close path the document has already left `files`, so the commit updates
	 * nothing - and that is the point: what it must NOT do is put the document back
	 * (see `commitCanvasDocument`), because the words are the buffer owner's and it
	 * hands them back to the screen if the file is opened again. */
	/*
	 * THE CLOSE'S REPORT (UX round 1, U1): the cleanup's own outcome is what the
	 * reader is told when a close could not write their words - see
	 * `close-report.ts`, which also decides whether this unmount was a close at all.
	 *
	 * Keyed on the document's identity FIELDS rather than on the document object:
	 * the store hands this component a new object whenever the document changes
	 * (every keystroke that reaches the store, every freshness apply), and an
	 * effect keyed on the object would run its cleanup on each of those - closing,
	 * and reporting, a document that is still open.
	 */
	const documentId = document.id;
	const documentTitle = document.title;
	useEffect(() => {
		if (draft) return;
		return () => closeDocumentBuffer({ id: documentId, title: documentTitle });
	}, [documentId, documentTitle, draft]);

	// Manage UndoManager lifecycle
	useEffect(() => {
		const onStateChange = (canUndo: boolean, canRedo: boolean) => {
			setCanUndo(canUndo);
			setCanRedo(canRedo);
		};

		if (editorRef.current && document.id) {
			// Disconnect previous manager
			if (undoManagerRef.current) {
				undoManagerRef.current.disconnect();
			}

			// Get or create a manager for the new document
			const manager = getOrCreateManager(
				document.id,
				editorRef.current,
				onStateChange,
			);
			undoManagerRef.current = manager;

			// Connect the manager and update its state
			if (!manager.isConnectedToElement()) {
				manager.connect();
			}
			setCanUndo(manager.canUndo());
			setCanRedo(manager.canRedo());
		}

		return () => {
			// Disconnect the manager on cleanup
			if (undoManagerRef.current) {
				undoManagerRef.current.disconnect();
			}
			// Settings drafts have no retained Canvas owner. Releasing their undo
			// histories avoids retaining a long prompt after each mode switch.
			if (isDraft) removeManager(document.id);
		};
	}, [document.id, getOrCreateManager, isDraft, removeManager]);

	// Controlled hosts receive all edits, including toolbar undo/redo, but never
	// a mount-time serialization of their original canonical Markdown.
	const draftChange = draft?.onChange;
	const reportedContent = useRef(content);
	useEffect(() => {
		if (content === reportedContent.current) return;
		reportedContent.current = content;
		draftChange?.(content);
	}, [content, draftChange]);

	// Save content when debounced
	useEffect(() => {
		if (
			!draft &&
			hasUserChanges &&
			!isInitialLoadRef.current &&
			debouncedContent !== originalContentRef.current &&
			document.path
		) {
			/*
			 * THE DEBOUNCE CARRIES NO TEXT (round 4): it asks the owner to save, and the
			 * owner writes its own current text. Round 3's version sent
			 * `debouncedContent` from here, which is how the reader's PRE-LOAD text
			 * reached the file ~130ms after a press had loaded the file's version.
			 */
			void saveBuffer(document.id).catch((error) => {
				console.error("Could not save the document:", error);
			});
		}
	}, [debouncedContent, document.id, document.path, hasUserChanges, draft]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: We need to run this effect when content changes to restore the scroll position.
	useEffect(() => {
		if (scrollPositionRef.current !== null && editorContentRef.current) {
			editorContentRef.current.scrollTop = scrollPositionRef.current;
			scrollPositionRef.current = null;
		}
	}, [content]);

	const handleSelectionChange = useCallback(() => {
		updateCurrentTextType();
		updateSelectedFormats();
	}, [updateCurrentTextType, updateSelectedFormats]);

	const debouncedSelectionChange = useDebounce(handleSelectionChange, 150);

	useEffect(() => {
		const handleSelection = () => {
			debouncedSelectionChange();
		};

		window.document.addEventListener("selectionchange", handleSelection);

		return () => {
			window.document.removeEventListener("selectionchange", handleSelection);
		};
	}, [debouncedSelectionChange]);

	const captureSelection = useCallback((explicitRange?: Range | null) => {
		if (explicitRange) {
			selectionRef.current = explicitRange.cloneRange();
			return;
		}
		const selection = window.getSelection();
		if (
			selection?.rangeCount &&
			editorRef.current?.contains(selection.anchorNode)
		) {
			selectionRef.current = selection.getRangeAt(0).cloneRange();
		}
	}, []);

	const restoreCapturedSelection = useCallback(() => {
		const root = editorRef.current;
		const saved = selectionRef.current;
		if (!root || !saved) return;
		if (!root.contains(saved.commonAncestorContainer)) {
			selectionRef.current = null;
			return;
		}
		root.focus();
		const selection = window.getSelection();
		if (selection) {
			selection.removeAllRanges();
			selection.addRange(saved);
		}
		selectionRef.current = null;
	}, []);

	const toggleList = useCallback(
		(type: "ordered" | "unordered" | "task") => {
			if (!editorRef.current) return;

			const selectionBefore = window.getSelection();
			const startNodeBefore = selectionBefore?.rangeCount
				? selectionBefore.getRangeAt(0).startContainer
				: null;
			const startElBefore =
				startNodeBefore?.nodeType === Node.TEXT_NODE
					? startNodeBefore.parentElement
					: (startNodeBefore as Element | null);
			const rawListItem = startElBefore?.closest("li") ?? null;
			const activeListItem =
				rawListItem && editorRef.current.contains(rawListItem)
					? rawListItem
					: null;
			const wasTaskItem = Boolean(
				activeListItem?.classList.contains("task-list-item"),
			);

			if (type === "task" && wasTaskItem && activeListItem) {
				// Toggling checklist off converts the task item back to a plain paragraph.
				undoManagerRef.current?.saveCurrentState();
				activeListItem.classList.remove("task-list-item");
				activeListItem.querySelector('input[type="checkbox"]')?.remove();
				window.document.execCommand("insertUnorderedList", false);
				handleContentChange();
				undoManagerRef.current?.saveCurrentState();
				editorRef.current.focus();
				return;
			}

			if (type === "task" && !wasTaskItem && activeListItem) {
				// Converting an existing bullet `<ul>` to a checklist upgrades its items
				// in place instead of running `insertUnorderedList` (which would strip
				// the active `<li>` out of the list).
				const parentList = activeListItem.closest("ul");
				if (parentList && editorRef.current.contains(parentList)) {
					undoManagerRef.current?.saveCurrentState();
					for (const li of parentList.querySelectorAll(":scope > li")) {
						if (!li.querySelector('input[type="checkbox"]')) {
							li.classList.add("task-list-item");
							const checkbox = window.document.createElement("input");
							checkbox.type = "checkbox";
							li.prepend(checkbox, " ");
						}
					}
					handleContentChange();
					undoManagerRef.current?.saveCurrentState();
					editorRef.current.focus();
					return;
				}
			}

			if (type === "unordered" && wasTaskItem && activeListItem) {
				// Switching from checklist to bullet list strips checkboxes without exiting the list.
				const parentList = activeListItem.closest("ul");
				if (parentList && editorRef.current.contains(parentList)) {
					undoManagerRef.current?.saveCurrentState();
					for (const li of parentList.querySelectorAll("li.task-list-item")) {
						li.classList.remove("task-list-item");
						li.querySelector('input[type="checkbox"]')?.remove();
					}
					handleContentChange();
					undoManagerRef.current?.saveCurrentState();
					editorRef.current.focus();
					return;
				}
			}

			if (type === "ordered") {
				if (wasTaskItem && activeListItem) {
					const parentList = activeListItem.closest("ul");
					if (parentList) {
						for (const li of parentList.querySelectorAll("li.task-list-item")) {
							li.classList.remove("task-list-item");
							li.querySelector('input[type="checkbox"]')?.remove();
						}
					}
				}
				window.document.execCommand("insertOrderedList", false);
			} else {
				window.document.execCommand("insertUnorderedList", false);
			}

			if (type === "task") {
				const selection = window.getSelection();
				if (!selection?.rangeCount) return;

				const range = selection.getRangeAt(0);
				const container =
					range.startContainer.nodeType === Node.TEXT_NODE
						? range.startContainer.parentElement
						: (range.startContainer as Element | null);
				const listElement = container?.closest("ul, ol") ?? null;

				if (listElement) {
					// If we're in an ordered list, convert it to an unordered one for tasks.
					if (listElement.tagName === "OL") {
						window.document.execCommand("insertUnorderedList", false);
					}

					const listItems = listElement.querySelectorAll("li");
					for (const li of listItems) {
						if (!li.querySelector('input[type="checkbox"]')) {
							li.classList.add("task-list-item");
							const checkbox = window.document.createElement("input");
							checkbox.type = "checkbox";
							li.prepend(checkbox, " ");
						}
					}
				}
			}

			handleContentChange();
			editorRef.current.focus();
		},
		[handleContentChange],
	);

	// Execute formatting command
	const executeCommand = useCallback(
		(command: string, value?: string) => {
			window.document.execCommand(command, false, value);
			handleContentChange();
			editorRef.current?.focus();
		},
		[handleContentChange],
	);

	// Handle text type change (restores selection snapshotted when the Select menu opened)
	const handleTextTypeChange = useCallback(
		(type: TextType) => {
			restoreCapturedSelection();
			if (type === "paragraph") {
				executeCommand("formatBlock", "p");
			} else {
				executeCommand("formatBlock", type);
			}
			setCurrentTextType(type);
		},
		[executeCommand, restoreCapturedSelection],
	);

	const toggleInlineCode = useCallback(() => {
		const root = editorRef.current;
		const selection = window.getSelection();
		if (!root || !selection?.rangeCount) return;
		const range = selection.getRangeAt(0);
		if (!root.contains(range.commonAncestorContainer)) return;

		const elementOf = (node: Node): Element | null =>
			node.nodeType === Node.TEXT_NODE
				? node.parentElement
				: (node as Element | null);

		const startEl = elementOf(range.startContainer);
		const endEl = elementOf(range.endContainer);

		// Never unwrap or mutate fenced `<pre><code>` blocks or opaque prompt atoms.
		if (
			startEl?.closest("pre, [data-prompt-opaque]") ||
			endEl?.closest("pre, [data-prompt-opaque]")
		) {
			return;
		}

		const nearestBlock = (el: Element | null): Element | null => {
			const block = el?.closest(INLINE_CODE_BLOCK_SELECTOR) ?? null;
			return block && block !== root && root.contains(block) ? block : null;
		};

		const inlineCodeOf = (el: Element | null): Element | null => {
			const code = el?.closest("code") ?? null;
			if (!code || !root.contains(code) || code.closest("pre")) return null;
			return code;
		};

		const clone = range.collapsed ? null : range.cloneContents();
		if (clone) {
			// Refuse cross-block ranges or selections containing block/opaque nodes so
			// inline code can never produce invalid `<code><p>...</p></code>` markup.
			if (
				nearestBlock(startEl) !== nearestBlock(endEl) ||
				clone.querySelector(
					`${INLINE_CODE_BLOCK_SELECTOR}, [data-prompt-opaque]`,
				)
			) {
				return;
			}
		}

		const unwrapCode = (codeNode: Element) => {
			const parent = codeNode.parentNode;
			if (!parent) return;
			const firstChild = codeNode.firstChild;
			const lastChild = codeNode.lastChild;
			while (codeNode.firstChild) {
				parent.insertBefore(codeNode.firstChild, codeNode);
			}
			parent.removeChild(codeNode);
			if (firstChild && lastChild) {
				const nextRange = window.document.createRange();
				nextRange.setStartBefore(firstChild);
				nextRange.setEndAfter(lastChild);
				selection.removeAllRanges();
				selection.addRange(nextRange);
			}
		};

		const startCode = inlineCodeOf(startEl);
		const endCode = inlineCodeOf(endEl);
		let existingCode: Element | null = null;
		if (range.collapsed) {
			existingCode = startCode;
		} else if (startCode && endCode && startCode === endCode) {
			existingCode = startCode;
		} else if (clone) {
			// Only unwrap a boundary-anchored selection when EVERY non-whitespace
			// node in the selection sits inside one single inline `<code>` element
			// (never unwrap on a partial overlap like "Hello `wo").
			const childNodes = [...clone.childNodes];
			const hasNonWhitespaceOutsideCode = childNodes.some((node) => {
				if (
					node.nodeType === Node.ELEMENT_NODE &&
					(node as Element).tagName.toLowerCase() === "code"
				) {
					return false;
				}
				return (node.textContent ?? "").trim().length > 0;
			});
			const directCodes = childNodes.filter(
				(node) =>
					node.nodeType === Node.ELEMENT_NODE &&
					(node as Element).tagName.toLowerCase() === "code",
			);
			if (!hasNonWhitespaceOutsideCode && directCodes.length === 1) {
				const candidate = startCode ?? endCode;
				if (candidate) {
					existingCode = candidate;
				} else {
					const containerEl = elementOf(range.commonAncestorContainer);
					const matched = containerEl
						? [...containerEl.querySelectorAll("code")].find(
								(el) => !el.closest("pre") && range.intersectsNode(el),
							)
						: null;
					if (matched && root.contains(matched)) {
						existingCode = matched;
					}
				}
			}
		}

		// Snapshot the pre-mutation DOM immediately so a quick format toggle right
		// after typing gets its own discrete undo step.
		undoManagerRef.current?.saveCurrentState();

		if (existingCode && root.contains(existingCode)) {
			if (window.document.activeElement !== root) root.focus();
			unwrapCode(existingCode);
			handleContentChange();
			undoManagerRef.current?.saveCurrentState();
			return;
		}

		if (window.document.activeElement !== root) root.focus();
		const codeEl = window.document.createElement("code");
		if (range.collapsed) {
			const placeholder = window.document.createTextNode("\u200B");
			codeEl.appendChild(placeholder);
			range.insertNode(codeEl);
			const caret = window.document.createRange();
			caret.setStart(placeholder, 1);
			caret.collapse(true);
			selection.removeAllRanges();
			selection.addRange(caret);
		} else {
			const hostBlock = nearestBlock(startEl);
			const fragment = range.extractContents();
			// Flatten nested `<code>` elements when wrapping across an existing code span.
			for (const nested of fragment.querySelectorAll("code")) {
				const nestedParent = nested.parentNode;
				if (!nestedParent) continue;
				while (nested.firstChild) {
					nestedParent.insertBefore(nested.firstChild, nested);
				}
				nestedParent.removeChild(nested);
			}
			codeEl.appendChild(fragment);
			range.insertNode(codeEl);
			// Merge adjacent sibling `<code>` spans produced when wrapping partially
			// across an existing code span so Markdown never emits `` `a`` `b` ``.
			if (
				codeEl.previousSibling instanceof Element &&
				codeEl.previousSibling.tagName.toLowerCase() === "code"
			) {
				const prevCode = codeEl.previousSibling;
				while (prevCode.lastChild) {
					codeEl.insertBefore(prevCode.lastChild, codeEl.firstChild);
				}
				prevCode.remove();
			}
			if (
				codeEl.nextSibling instanceof Element &&
				codeEl.nextSibling.tagName.toLowerCase() === "code"
			) {
				const nextCode = codeEl.nextSibling;
				while (nextCode.firstChild) {
					codeEl.appendChild(nextCode.firstChild);
				}
				nextCode.remove();
			}
			codeEl.normalize();
			if (hostBlock) {
				for (const empty of hostBlock.querySelectorAll("code")) {
					if (!empty.textContent) empty.remove();
				}
			}
			const nextRange = window.document.createRange();
			if (
				codeEl.firstChild &&
				codeEl.firstChild === codeEl.lastChild &&
				codeEl.firstChild.nodeType === Node.TEXT_NODE
			) {
				const textNode = codeEl.firstChild as Text;
				nextRange.setStart(textNode, 0);
				nextRange.setEnd(textNode, textNode.data.length);
			} else {
				nextRange.selectNodeContents(codeEl);
			}
			selection.removeAllRanges();
			selection.addRange(nextRange);
		}

		handleContentChange();
		undoManagerRef.current?.saveCurrentState();
	}, [handleContentChange]);

	const insertDivider = useCallback(() => {
		const root = editorRef.current;
		if (!root) return;
		undoManagerRef.current?.saveCurrentState();
		const selection = window.getSelection();
		const hr = window.document.createElement("hr");
		const nextParagraph = window.document.createElement("p");
		nextParagraph.innerHTML = "<br>";

		let inserted = false;
		if (selection?.rangeCount) {
			const range = selection.getRangeAt(0);
			if (root.contains(range.startContainer)) {
				let block: Node | null = range.startContainer;
				while (block && block.parentNode !== root) {
					block = block.parentNode;
				}
				if (block && block.parentNode === root) {
					const isEmptyBlock =
						block instanceof Element &&
						block.textContent?.trim() === "" &&
						!block.querySelector("img, table, input");
					if (isEmptyBlock) {
						root.insertBefore(hr, block);
						root.insertBefore(nextParagraph, block);
						root.removeChild(block);
					} else {
						const after = block.nextSibling;
						root.insertBefore(hr, after);
						root.insertBefore(nextParagraph, hr.nextSibling);
					}
					inserted = true;
				}
			}
		}
		if (!inserted) {
			root.appendChild(hr);
			root.appendChild(nextParagraph);
		}

		if (window.document.activeElement !== root) root.focus();
		const nextRange = window.document.createRange();
		nextRange.setStart(nextParagraph, 0);
		nextRange.collapse(true);
		selection?.removeAllRanges();
		selection?.addRange(nextRange);

		handleContentChange();
		undoManagerRef.current?.saveCurrentState();
	}, [handleContentChange]);

	const toggleBlockFormat = useCallback(
		(format: "blockquote" | "pre") => {
			const selection = window.getSelection();
			if (!selection?.rangeCount) return;

			let element: Node | null = selection.getRangeAt(0).startContainer;
			if (element.nodeType === Node.TEXT_NODE) {
				element = element.parentElement;
			}

			let isFormatted = false;
			while (element && element !== editorRef.current) {
				if (
					element instanceof HTMLElement &&
					element.tagName.toLowerCase() === format
				) {
					isFormatted = true;
					break;
				}
				element = element.parentElement;
			}

			if (isFormatted) {
				executeCommand("formatBlock", "p");
			} else {
				executeCommand("formatBlock", format);
			}
		},
		[executeCommand],
	);

	// Handle format toggle
	const handleFormatToggle = useCallback(
		(format: string) => {
			switch (format) {
				case "bold":
					executeCommand("bold");
					break;
				case "italic":
					executeCommand("italic");
					break;
				case "code":
					toggleInlineCode();
					break;
				case "strikethrough":
					executeCommand("strikeThrough");
					break;
			}
		},
		[executeCommand, toggleInlineCode],
	);

	// Insert link
	const insertLink = useCallback(() => {
		const selection = window.getSelection();
		if (!selection?.rangeCount) return;

		selectionRef.current = selection.getRangeAt(0).cloneRange();
		let element: Node | null = selection.anchorNode;

		while (element && element !== editorRef.current) {
			if (element.nodeName === "A") {
				const anchor = element as HTMLAnchorElement;
				/*
				 * THE RAW `href` ATTRIBUTE, never `anchor.href`: the property is
				 * resolved against the renderer's base URL, so a relative
				 * `brief.md` would open the dialog as `file:///…/brief.md` and
				 * saving the dialog would rewrite the destination with it.
				 */
				setLinkDialogData({
					url: anchor.getAttribute("href") ?? "",
					text: anchor.innerText,
				});
				setIsLinkDialogOpen(true);
				return;
			}
			element = element.parentNode;
		}

		setLinkDialogData({ url: "", text: selection.toString() });
		setIsLinkDialogOpen(true);
	}, []);

	/*
	 * EDIT LINK: the canvas strip's Edit press.
	 *
	 * A single click on a link now OPENS it, so the pointer no longer leaves the
	 * caret inside one and the Insert-link toolbar button cannot be reached that
	 * way (round-1 design D3). The press names its anchor outright: the selection
	 * is put over the anchor's own text, the anchor is remembered so the dialog's
	 * Apply updates THAT element in place, and the dialog opens on the anchor's
	 * text and its RAW `href` attribute.
	 */
	const startEditingLink = useCallback((anchor: Element) => {
		const range = window.document.createRange();
		range.selectNodeContents(anchor);
		selectionRef.current = range.cloneRange();
		const selection = window.getSelection();
		if (selection) {
			selection.removeAllRanges();
			selection.addRange(range);
		}
		editingLinkRef.current = anchor;
		setLinkDialogData({
			url: anchor.getAttribute("href") ?? "",
			text: anchor.textContent ?? "",
		});
		setIsLinkDialogOpen(true);
	}, []);

	/*
	 * Closing the link dialog: an EDIT that ends without Apply (Cancel, Escape,
	 * a click outside) leaves the document untouched and hands the reader back to
	 * the editor with the anchor's text still selected. The dialog's own focus
	 * return cannot do it - its opener was the strip's Edit button, which the
	 * press unmounted - so the restore is deferred to the next frame, after the
	 * dialog's close has run its own focus handling.
	 */
	const closeLinkDialog = useCallback(() => {
		setIsLinkDialogOpen(false);
		if (!editingLinkRef.current) return;
		editingLinkRef.current = null;
		requestAnimationFrame(() => {
			editorRef.current?.focus();
			const selection = window.getSelection();
			if (selection && selectionRef.current) {
				selection.removeAllRanges();
				selection.addRange(selectionRef.current);
			}
		});
	}, []);

	const handleInsertLink = useCallback(
		(url: string, text: string) => {
			editorRef.current?.focus();
			const selection = window.getSelection();
			const editing = editingLinkRef.current;
			editingLinkRef.current = null;
			/*
			 * AN EDIT FROM THE LINK STRIP UPDATES ITS OWN ANCHOR IN PLACE, codec or
			 * not: the reader named that link, so the press rewrites its destination
			 * and its text rather than inserting a second link beside it. The
			 * content change is reported through the same path an edit takes, so a
			 * source-preserving draft serializes the anchor as markdown too.
			 */
			if (editing && editorRef.current?.contains(editing)) {
				if (selection && selectionRef.current) {
					selection.removeAllRanges();
					selection.addRange(selectionRef.current);
				}
				editing.setAttribute("href", url);
				editing.textContent = text;
				handleContentChange();
				return;
			}
			if (!selection || !selectionRef.current) return;

			selection.removeAllRanges();
			selection.addRange(selectionRef.current);
			if (codec) {
				const source = `[${text.split("[").join("\\[").split("]").join("\\]")}](${url.split(" ").join("%20")})`;
				executeCommand("insertHTML", codec.insertSource(source));
				return;
			}

			const anchor = selection.anchorNode?.parentElement;
			if (anchor?.nodeName === "A") {
				anchor.setAttribute("href", url);
				anchor.textContent = text;
			} else {
				const linkHtml = `<a href="${url}">${text || url}</a>`;
				executeCommand("insertHTML", linkHtml);
			}

			handleContentChange();
		},
		[executeCommand, handleContentChange, codec],
	);

	// Insert image
	const insertImage = useCallback(() => {
		const selection = window.getSelection();
		if (selection?.rangeCount) {
			selectionRef.current = selection.getRangeAt(0).cloneRange();
		}
		if (codec && editorRef.current) {
			const root = editorRef.current;
			let range = selectionRef.current?.cloneRange();
			if (!range || !root.contains(range.commonAncestorContainer)) {
				range = window.document.createRange();
				range.selectNodeContents(root);
				range.collapse(false);
			}
			// Stage creation until Apply: Cancel/Close/Escape must not insert a
			// placeholder, mark the host dirty, or add an undo transaction.
			openOpaqueEditor(
				{ id: "", source: "![](<https://example.invalid/image>)" },
				range,
			);
			return;
		}
		setIsImageDialogOpen(true);
	}, [codec, openOpaqueEditor]);

	const handleInsertImage = useCallback(
		(url: string) => {
			editorRef.current?.focus();
			const selection = window.getSelection();
			if (!selection) return;

			if (selectionRef.current) {
				selection.removeAllRanges();
				selection.addRange(selectionRef.current);
			}

			if (url) {
				executeCommand("insertImage", url);
			}
			handleContentChange();
		},
		[executeCommand, handleContentChange],
	);

	// Insert table. Takes the anchor rather than an event because the control
	// that opens it is sometimes a menu item that unmounts as the menu closes,
	// and a popover anchored to a removed node has nothing to position against.
	const insertTable = useCallback((anchor: HTMLElement) => {
		const selection = window.getSelection();
		if (selection?.rangeCount) {
			selectionRef.current = selection.getRangeAt(0).cloneRange();
		}
		setTableAnchorEl(anchor);
	}, []);

	const handleInsertTable = useCallback(
		(rows: number, cols: number) => {
			if (rows > 0 && cols > 0) {
				editorRef.current?.focus();
				const selection = window.getSelection();
				if (!selection) return;

				if (selectionRef.current) {
					selection.removeAllRanges();
					selection.addRange(selectionRef.current);
				}

				const range = selection.getRangeAt(0);
				range.deleteContents();

				// Create a new paragraph for spacing
				const p1 = window.document.createElement("p");
				p1.innerHTML = "<br>";

				// Create the table element
				const table = window.document.createElement("table");
				const thead = table.createTHead();
				const tbody = table.createTBody();
				const headerRow = thead.insertRow();

				for (let j = 0; j < cols; j++) {
					const th = window.document.createElement("th");
					th.textContent = t("ui.canvas.wysiwyg_markdown_editor.header", {
						j: j + 1,
					});
					headerRow.appendChild(th);
				}

				for (let i = 0; i < rows; i++) {
					const bodyRow = tbody.insertRow();
					for (let j = 0; j < cols; j++) {
						const td = bodyRow.insertCell();
						td.textContent = t("ui.canvas.wysiwyg_markdown_editor.cell", {
							i: i + 1,
							j: j + 1,
						});
					}
				}

				// Create another paragraph for spacing
				const p2 = window.document.createElement("p");
				p2.innerHTML = "<br>";

				// Insert the elements into the document
				range.insertNode(p2);
				range.insertNode(table);
				range.insertNode(p1);

				// Move the cursor to after the table
				range.setStartAfter(p2);
				range.collapse(true);
				selection.removeAllRanges();
				selection.addRange(range);
				selectionRef.current = null;

				handleContentChange();
			}
		},
		[handleContentChange],
	);

	const detectSlashCommand = useCallback(() => {
		const root = editorRef.current;
		const container = relativeContainerRef.current;
		if (!root || !container || reviewState || draft?.disabled) {
			setSlashMenu(null);
			return;
		}
		const selection = window.getSelection();
		if (
			!selection?.rangeCount ||
			!selection.isCollapsed ||
			!root.contains(selection.anchorNode)
		) {
			setSlashMenu(null);
			return;
		}
		const range = selection.getRangeAt(0);
		if (range.startContainer.nodeType !== Node.TEXT_NODE) {
			setSlashMenu(null);
			return;
		}
		const textNode = range.startContainer as Text;
		const parentEl = textNode.parentElement;
		if (parentEl?.closest("pre, code, [data-prompt-opaque]")) {
			setSlashMenu(null);
			return;
		}
		const beforeCaret = textNode.data.slice(0, range.startOffset);
		const match = SLASH_TRIGGER_REGEX.exec(beforeCaret);
		if (!match) {
			setSlashMenu(null);
			return;
		}
		// Require `/` to sit at line start or immediately after whitespace, never mid-word (e.g. `foo/bar`).
		const slashOffset = beforeCaret.lastIndexOf("/");
		if (slashOffset === 0) {
			const prevText = textNode.previousSibling?.textContent ?? "";
			if (prevText.length > 0 && !TRAILING_WHITESPACE_REGEX.test(prevText)) {
				setSlashMenu(null);
				return;
			}
		}

		const triggerRange = window.document.createRange();
		triggerRange.setStart(textNode, slashOffset);
		triggerRange.setEnd(textNode, range.startOffset);

		const readRect = (candidate: Range | Element | null) =>
			candidate && typeof candidate.getBoundingClientRect === "function"
				? candidate.getBoundingClientRect()
				: { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };

		let rect = readRect(range);
		if (rect.width === 0 && rect.height === 0) {
			rect = readRect(triggerRange);
		}
		if (rect.width === 0 && rect.height === 0 && parentEl) {
			rect = readRect(parentEl);
		}
		const containerRect = container.getBoundingClientRect();
		const scrollerRect =
			editorContentRef.current?.getBoundingClientRect() ?? containerRect;
		const menuWidth = 224;
		const rawLeft = rect.left - containerRect.left;
		const maxLeft = Math.max(0, containerRect.width - menuWidth);
		const left = Math.min(Math.max(0, rawLeft), maxLeft);
		const query = match[1] ?? "";
		const matchedCount = filterSlashCommands(allSlashCommands, query).length;
		const estimatedHeight = estimateSlashMenuHeight(
			matchedCount,
			typeof window !== "undefined" ? window.innerHeight : 800,
		);
		const spaceBelow = scrollerRect.bottom - rect.bottom;
		const spaceAbove = rect.top - scrollerRect.top;
		const placement: "above" | "below" =
			spaceBelow < estimatedHeight && spaceAbove > spaceBelow
				? "above"
				: "below";
		const top =
			(placement === "above" ? rect.top : rect.bottom) - containerRect.top;

		setSlashMenu((prev) => {
			if (!prev || prev.query !== query) {
				setSlashActiveIndex(0);
			}
			return {
				query,
				position: { top, left, placement },
				range: triggerRange,
			};
		});
	}, [reviewState, draft?.disabled, allSlashCommands]);

	const executeSlashCommand = useCallback(
		(id: SlashCommandId) => {
			const root = editorRef.current;
			if (!root || !slashMenu) return;

			undoManagerRef.current?.saveCurrentState();
			const selection = window.getSelection();
			if (selection && root.contains(slashMenu.range.commonAncestorContainer)) {
				const range = slashMenu.range.cloneRange();
				range.deleteContents();
				range.collapse(true);
				selection.removeAllRanges();
				selection.addRange(range);
			}
			selectionRef.current = null;
			setSlashMenu(null);
			setSlashActiveIndex(0);
			// Sync host/draft state immediately after removing the `/command` token
			// so cancelling modal commands like `/image` never leaves DOM & state split.
			handleContentChange();

			switch (id) {
				case "h1":
				case "h2":
				case "h3":
					handleTextTypeChange(id);
					break;
				case "bullet":
					toggleList("unordered");
					break;
				case "ordered":
					toggleList("ordered");
					break;
				case "checklist":
					toggleList("task");
					break;
				case "quote":
					toggleBlockFormat("blockquote");
					break;
				case "code":
					toggleBlockFormat("pre");
					break;
				case "table":
					handleInsertTable(2, 3);
					break;
				case "divider":
					insertDivider();
					break;
				case "image":
					insertImage();
					break;
			}
			undoManagerRef.current?.saveCurrentState();
		},
		[
			slashMenu,
			handleContentChange,
			handleTextTypeChange,
			toggleList,
			toggleBlockFormat,
			handleInsertTable,
			insertDivider,
			insertImage,
		],
	);

	const handleEditorInput = useCallback(() => {
		// Remove transient U+200B placeholder inside `<code>` once real text arrives.
		const sel = window.getSelection();
		if (sel?.rangeCount && sel.isCollapsed) {
			const anchor = sel.anchorNode;
			if (
				anchor?.nodeType === Node.TEXT_NODE &&
				anchor.parentElement?.closest("code") &&
				!anchor.parentElement.closest("[data-prompt-opaque]")
			) {
				const textNode = anchor as Text;
				if (textNode.data.includes("\u200B") && textNode.data.length > 1) {
					const beforeCaret = textNode.data.slice(0, sel.anchorOffset);
					const removedBefore =
						beforeCaret.length -
						beforeCaret.replace(ZERO_WIDTH_SPACE_REGEX, "").length;
					textNode.data = textNode.data.replace(ZERO_WIDTH_SPACE_REGEX, "");
					const nextOffset = Math.max(
						0,
						Math.min(sel.anchorOffset - removedBefore, textNode.data.length),
					);
					const nextRange = window.document.createRange();
					nextRange.setStart(textNode, nextOffset);
					nextRange.collapse(true);
					sel.removeAllRanges();
					sel.addRange(nextRange);
				}
			}
		}
		handleContentChange();
		detectSlashCommand();
	}, [handleContentChange, detectSlashCommand]);

	/*
	 * DOUBLE-CLICK OPENS A LINK IN THE HOSTS THAT HAVE NO CANVAS PANE.
	 *
	 * The Library's markdown detail viewer renders this editor with no
	 * `conversationId` and no pane, so it has neither the click handler below nor
	 * the hover strip - this handler WAS its only way to follow an http(s) link,
	 * and `window.open` sent the link at the OS browser through the main
	 * process's own window guard (which refuses loopback/private hosts, so a
	 * local preview link simply dead-ended). It now goes through `openUrlTarget`:
	 * a local web link opens in the app's own browser, and a public URL keeps the
	 * OS door. It is scoped to those hosts (the canvas host renders no
	 * `onDoubleClick` at all): there a plain click already opens the link through
	 * the same `openUrlTarget`, and a second press of the double-click is held by
	 * the `detail` guard.
	 *
	 * `codec` hosts were already a no-op here and stay one: a source-preserving
	 * draft owns its own link handling.
	 */
	const handleExternalDoubleClick = useCallback(
		(event: React.MouseEvent) => {
			if (codec) {
				event.preventDefault();
				return;
			}
			const target = event.target as HTMLElement;

			// Check if the clicked element is a link or is within a link
			let linkElement: HTMLAnchorElement | null = null;
			if (target.tagName === "A") {
				linkElement = target as HTMLAnchorElement;
			} else {
				// Check if the target is within a link element using closest
				linkElement = target.closest?.("a") ?? null;
			}

			if (linkElement?.href) {
				event.preventDefault();
				void openUrlTarget(linkElement.href);
			}
		},
		[codec],
	);

	const handleClick = useCallback(
		(event: React.MouseEvent) => {
			const target = event.target as HTMLInputElement;
			if (codec) {
				if (target.closest("a")) event.preventDefault();
				const atom = codec.getOpaque(target);
				if (atom) {
					event.preventDefault();
					openOpaqueEditor(atom);
					return;
				}
			}
			/*
			 * A press on a markdown link opens it: the canvas's half of the link
			 * affordances the transcript already has.
			 *
			 * The RAW `href` attribute is classified, never the anchor's `.href`
			 * property: Chromium resolves that property against the renderer's base
			 * URL, so `brief.md` would arrive as an http(s) URL and every relative
			 * link in a document would be read as external. The document's own path
			 * is the root a relative destination resolves against, which is the one
			 * rule `resolveCanvasHref` adds to the shared classifier.
			 *
			 * The two traps are `clickDecision`'s: `preventDefault()` on every press
			 * the app handles (nothing else guards same-window navigation in the
			 * renderer), and a drag that ends on the link is a hold, not a press.
			 * Option/Alt+click is deliberately NOT intercepted - it leaves the caret
			 * inside the link so its text and destination stay editable through the
			 * existing link dialog - and a second press of a double-click
			 * (`detail > 1`) is not a second press of the link.
			 *
			 * Only the canvas host (`conversationId`) gets this: the Library viewer
			 * and the Settings prompt editor render the same component with no pane
			 * in reach and stay exactly as they were.
			 */
			if (canvasPane && conversationId) {
				const anchor = target.closest?.("a[href]") ?? null;
				const resolved = anchor
					? resolveCanvasHref(anchor.getAttribute("href"), document.path)
					: null;
				if (anchor && resolved && resolved.kind !== "other" && !event.altKey) {
					event.preventDefault();
					/*
					 * `detail > 1` is the second press of a double-click: the first one
					 * already acted (the old `dblclick` handler is gone). The drag guard
					 * is the transcript anchor's (`selectionTouches`) and holds for a URL
					 * too: a transcript URL anchor keeps its own browser default, but
					 * this editor has none to fall back to, so every press is the app's.
					 */
					const dragging = selectionTouches(anchor);
					if (event.detail <= 1) {
						if (resolved.kind === "url") {
							if (!dragging) void openUrlTarget(resolved.target);
						} else {
							const decision = clickDecision({
								kind: resolved.kind,
								hasHighlight: dragging,
								canOpenInCanvas: opensInCanvas(canvasPane, resolved.target),
							});
							if (decision === "canvas") {
								void openPathInCanvas(conversationId, resolved.target).then(
									(opened) =>
										opened ? undefined : openLocalTarget(resolved.target),
								);
							} else if (decision === "open") {
								void openLocalTarget(resolved.target);
							}
						}
					}
				}
			}
			if (target.tagName === "INPUT" && target.type === "checkbox") {
				// Manually update the 'checked' attribute to reflect the new state.
				// The 'checked' property gives the current state post-click.
				if (target.checked) {
					target.setAttribute("checked", "");
				} else {
					target.removeAttribute("checked");
				}

				// The checked state is already updated by the browser, so we just need to
				// trigger our content change handler to convert the new HTML to markdown
				handleContentChange();
			}
		},
		[
			canvasPane,
			conversationId,
			document.path,
			handleContentChange,
			codec,
			openOpaqueEditor,
		],
	);

	// Handle keyboard shortcuts
	const handleKeyDown = useCallback(
		(event: React.KeyboardEvent) => {
			if (slashMenu) {
				if (event.key === "Escape") {
					event.preventDefault();
					setSlashMenu(null);
					return;
				}
				if (event.key === "ArrowDown" && filteredSlashCommands.length > 0) {
					event.preventDefault();
					setSlashActiveIndex(
						(prev) => (prev + 1) % filteredSlashCommands.length,
					);
					return;
				}
				if (event.key === "ArrowUp" && filteredSlashCommands.length > 0) {
					event.preventDefault();
					setSlashActiveIndex(
						(prev) =>
							(prev - 1 + filteredSlashCommands.length) %
							filteredSlashCommands.length,
					);
					return;
				}
				if (
					(event.key === "Enter" || event.key === "Tab") &&
					filteredSlashCommands.length > 0
				) {
					event.preventDefault();
					const safeIndex = Math.min(
						slashActiveIndex,
						filteredSlashCommands.length - 1,
					);
					executeSlashCommand(filteredSlashCommands[safeIndex].id);
					return;
				}
			}
			if (
				codec &&
				["Enter", " "].includes(event.key) &&
				codec.getOpaque(event.target as Element)
			) {
				event.preventDefault();
				const atom = codec.getOpaque(event.target as Element);
				if (atom) {
					openOpaqueEditor(atom);
				}
				return;
			}
			if (event.key === "Tab") {
				/*
				 * Tab nests a list item, and does nothing anywhere else.
				 *
				 * `execCommand("indent")` on a paragraph emits a styled
				 * `<blockquote>`, which saves as `> text` - byte-identical to
				 * what Quote writes. A user pressing Tab, usually by accident,
				 * got a blockquote they did not ask for and could not tell apart
				 * from one they did. Inside a list the same command nests the
				 * item and round-trips through markdown correctly, which is the
				 * only reason this key still does anything.
				 *
				 * Outside a list this returns without `preventDefault`, so Tab
				 * moves focus out of the editor. That is deliberate and is the
				 * accessible behaviour - a contenteditable that swallows Tab is
				 * a keyboard trap (WCAG 2.1.2) and there was previously no way
				 * to leave this editor with the keyboard alone.
				 *
				 * BOTH ends of the range are tested, not the anchor. A drag from
				 * inside a list item into the paragraph after it is an ordinary
				 * selection, and testing one end let `indent` blockquote that
				 * paragraph - the exact defect this gate exists to prevent,
				 * reachable by a different route. `commonAncestorContainer` is
				 * the tempting one-liner and it is wrong: for a selection across
				 * two items it is the `<ul>`, which has no `li` ancestor, so
				 * indenting several items at once would stop working.
				 *
				 * The containers are tested directly, with no resolution of an
				 * element boundary to the child it sits at. That resolver was
				 * written and then removed: a range whose end is the `<ul>` at
				 * an offset defeats this test, but it is not reachable. Driving
				 * real input through Electron's own Chromium across seventeen
				 * gestures - triple-click on an item and on one wrapping a
				 * nested list, Shift+Down runs, Cmd+Shift+End, select-all in
				 * list-only and mixed documents, and drags in both directions
				 * across every boundary - produced an end container that was
				 * always either a text node inside an `<li>` or the `<li>` at
				 * offset 0, both of which this test accepts. The app builds no
				 * element-container ranges of its own. If one ever appears the
				 * gate closes and Tab moves focus, which is the safe direction
				 * to fail; the resolver's own failure mode was a blockquote in
				 * the user's file.
				 */
				const selection = window.getSelection();
				const range =
					selection && selection.rangeCount > 0
						? selection.getRangeAt(0)
						: null;
				const listItemFor = (node: Node | null): Element | null => {
					const element =
						node?.nodeType === Node.ELEMENT_NODE
							? (node as Element)
							: (node?.parentElement ?? null);
					return element?.closest("li") ?? null;
				};
				if (
					!range ||
					!listItemFor(range.startContainer) ||
					!listItemFor(range.endContainer)
				) {
					return;
				}
				event.preventDefault();
				executeCommand(event.shiftKey ? "outdent" : "indent");
				return;
			}

			if (event.metaKey || event.ctrlKey) {
				switch (event.key) {
					case "f": {
						event.preventDefault();
						const selection = window.getSelection()?.toString();
						if (selection) {
							setSearchQuery(selection);
						}
						setFindReplaceMode(event.altKey ? "replace" : "find");
						setShowFindReplace(true);
						break;
					}
					case "b":
						event.preventDefault();
						handleFormatToggle("bold");
						break;
					case "i":
						event.preventDefault();
						handleFormatToggle("italic");
						break;
					case "e":
						event.preventDefault();
						handleFormatToggle("code");
						break;
					/* No `case "u"`: `execCommand("underline")` emits `<u>`, which
					   the save path turns into `*text*` and reopens as italic. A
					   shortcut that silently rewrites the user's formatting as a
					   different one is worse than no shortcut. */
					case "s":
						event.preventDefault();
						handleManualSave();
						break;
					case "k": {
						event.preventDefault();
						const selection = window.getSelection();
						if (selection && selection.rangeCount > 0 && editorRef.current) {
							const range = selection.getRangeAt(0).cloneRange();
							const container = relativeContainerRef.current;
							if (!container) {
								break;
							}
							const containerRect = container.getBoundingClientRect();

							// Get cursor position for empty selections
							let cursorPosition: number | undefined;
							let rect: DOMRect;

							if (selection.isCollapsed) {
								try {
									cursorPosition = getCursorPosition(editorRef.current, range);

									// For collapsed selections, create a temporary text node to get accurate positioning
									const tempTextNode = window.document.createTextNode("\u200B"); // Zero-width space
									range.insertNode(tempTextNode);
									const tempRange = window.document.createRange();
									tempRange.selectNode(tempTextNode);
									rect = tempRange.getBoundingClientRect();

									// Clean up the temporary node
									tempTextNode.remove();

									// If the rect is still invalid, fall back to the original range
									if (rect.width === 0 && rect.height === 0) {
										rect = range.getBoundingClientRect();
									}
								} catch (error) {
									console.warn("Failed to calculate cursor position:", error);
									cursorPosition = undefined;
									rect = range.getBoundingClientRect();
								}
							} else {
								rect = range.getBoundingClientRect();
							}

							const selectedText = selection.toString();
							const formattedSelection = formatSelectionWithContext(
								content,
								selectedText,
								cursorPosition,
								editorRef.current,
								range,
							);

							setInlineEdit({
								selection: formattedSelection,
								position: {
									top: rect.top - containerRect.top,
									left: 0,
								},
								range,
							});
							selection.removeAllRanges();
						}
						break;
					}
					case "y":
						if (codec) {
							event.preventDefault();
							event.stopPropagation();
							undoManagerRef.current?.redo();
							handleContentChange();
							setCanUndo(undoManagerRef.current?.canUndo() ?? false);
							setCanRedo(undoManagerRef.current?.canRedo() ?? false);
						}
						break;
					case "z":
						// The shared manager also listens on document. This codec read owns
						// prompt history, so do not let the same chord undo a second time.
						if (codec) event.stopPropagation();
						if (event.shiftKey) {
							event.preventDefault();
							if (undoManagerRef.current?.canRedo()) {
								undoManagerRef.current.redo();
								// Update content state after redo
								if (editorRef.current) {
									handleContentChange();
									setHasUserChanges(true);
								}
								setCanUndo(undoManagerRef.current.canUndo());
								setCanRedo(undoManagerRef.current.canRedo());
							}
						} else {
							event.preventDefault();
							if (undoManagerRef.current?.canUndo()) {
								undoManagerRef.current.undo();
								// Update content state after undo
								if (editorRef.current) {
									handleContentChange();
									setHasUserChanges(true);
								}
								setCanUndo(undoManagerRef.current.canUndo());
								setCanRedo(undoManagerRef.current.canRedo());
							}
						}
						break;
				}
			}

			// Handle Enter key in lists
			if (event.key === "Enter") {
				const selection = window.getSelection();
				if (!selection?.rangeCount) return;

				const range = selection.getRangeAt(0);
				const container = range.startContainer;
				const startElement =
					container.nodeType === Node.TEXT_NODE
						? container.parentElement
						: (container as Element);
				const listItem = startElement?.closest("li");

				if (listItem) {
					// If the list item is empty, break out of the list.
					if (listItem.textContent?.trim() === "") {
						event.preventDefault();
						executeCommand("outdent");
						executeCommand("formatBlock", "p");
						return;
					}

					// Handle creating new task list items.
					if (listItem.classList.contains("task-list-item")) {
						// Defer to let the browser create the new LI, then add a checkbox.
						setTimeout(() => {
							const newSelection = window.getSelection();
							if (!newSelection?.rangeCount) return;

							const newRange = newSelection.getRangeAt(0);
							const newStartContainer = newRange.startContainer;
							const newStartElement =
								newStartContainer.nodeType === Node.TEXT_NODE
									? newStartContainer.parentElement
									: (newStartContainer as Element);
							const newListItem = newStartElement?.closest("li");

							if (
								newListItem &&
								!newListItem.querySelector('input[type="checkbox"]')
							) {
								newListItem.classList.add("task-list-item");
								const checkbox = window.document.createElement("input");
								checkbox.type = "checkbox";
								newListItem.prepend(checkbox, " ");

								// Set the cursor position after the checkbox
								newRange.setStart(newListItem, 1);
								newRange.collapse(true);
								newSelection.removeAllRanges();
								newSelection.addRange(newRange);

								handleContentChange();
							}
						}, 0);
					}
				}
			}
		},
		[
			slashMenu,
			filteredSlashCommands,
			slashActiveIndex,
			executeSlashCommand,
			handleFormatToggle,
			executeCommand,
			content,
			handleManualSave,
			handleContentChange,
			codec,
			openOpaqueEditor,
		],
	);

	const handleFinalizeChanges = (finalDiffs: EditDiff[]) => {
		if (!editorRef.current) return;

		let finalContent = reviewState?.originalContent ?? content;
		for (const diff of finalDiffs) {
			finalContent = finalContent.replace(diff.find, diff.replace);
		}

		editorRef.current.innerHTML = markdownToHtml(finalContent);
		setContent(finalContent);
		setHasUserChanges(true);
		setReviewState(null);
		setInlineEdit(null);
		selectionRef.current = null;
		undoManagerRef.current?.saveCurrentState();

		// Force save the changes immediately since they came from inline edit, and
		// through the gate: an approved inline edit is a save the READER asked for, so
		// it is explicit and is never refused.
		if (document.path && finalContent !== originalContentRef.current) {
			proposeBuffer(document.id, finalContent);
			void saveBuffer(document.id, { explicit: true }).then((outcome) => {
				// Applying the edit is visible. Only replacing an external change isn't.
				if (outcome.status === "written" && outcome.replaced)
					showSuccessToast(
						t(
							"ui.canvas.wysiwyg_markdown_editor.file_saved_replacing_the_change",
						),
					);
			});
		}
	};

	/**
	 * Highlights a diff inline by mapping markdown positions to the corresponding HTML elements
	 * and inserting a diff container showing the old and new HTML representations.
	 *
	 * @param diff - The diff containing 'find' and 'replace' markdown strings.
	 * @param markdownContent - The full markdown content currently displayed.
	 */
	const showDiffInline = useCallback<
		(diff: EditDiff, markdownContent: string) => void
	>(
		(diff, markdownContent) => {
			void locale;
			if (!editorRef.current) return;

			try {
				const normalizedMarkdown = markdownContent.replace(/\r\n/g, "\n");
				const normalizedFind = diff.find.replace(/\r\n/g, "\n");

				const startIndex = normalizedMarkdown.indexOf(normalizedFind);
				if (startIndex === -1) {
					console.error("Diff not found in markdown content", { diff });
					return;
				}

				const getLineNumber = (text: string, index: number) => {
					const lines = text.slice(0, index).split("\n");
					return lines.length;
				};

				const startLine = getLineNumber(normalizedMarkdown, startIndex);
				const endLine = getLineNumber(
					normalizedMarkdown,
					startIndex + normalizedFind.length,
				);

				// Look for elements with data-line attributes that match our line range
				const allElements =
					editorRef.current.querySelectorAll<HTMLElement>("[data-line]");
				const elementsInRange: HTMLElement[] = [];

				for (const el of allElements) {
					const lineAttr = el.getAttribute("data-line");
					if (!lineAttr) continue;

					const elementLine = Number.parseInt(lineAttr, 10);
					if (elementLine >= startLine && elementLine <= endLine) {
						elementsInRange.push(el);
					}
				}

				// If no elements found with exact line match, try to find elements containing the diff text
				if (elementsInRange.length === 0) {
					const allTextElements =
						editorRef.current.querySelectorAll<HTMLElement>(
							"p, h1, h2, h3, h4, h5, h6, li, td, th",
						);
					for (const el of allTextElements) {
						if (el.textContent?.includes(normalizedFind.trim())) {
							elementsInRange.push(el);
							break; // Take the first match
						}
					}
				}

				if (elementsInRange.length === 0) {
					console.warn("No HTML elements match diff range", {
						startLine,
						endLine,
						diff,
					});
					// Fallback: insert at the end of the editor
					const diffContainer = buildDiffContainer(diff);

					editorRef.current.appendChild(diffContainer);
					diffContainer.scrollIntoView({ behavior: "smooth", block: "center" });
					return;
				}

				const rangeObj = window.document.createRange();
				rangeObj.setStartBefore(elementsInRange[0]);
				rangeObj.setEndAfter(elementsInRange[elementsInRange.length - 1]);

				const diffContainer = buildDiffContainer(diff);

				rangeObj.deleteContents();
				rangeObj.insertNode(diffContainer);
				diffContainer.scrollIntoView({ behavior: "smooth", block: "center" });
			} catch (error) {
				console.error("Failed to show diff inline:", error, { diff });
			}
			// buildDiffContainer is raw DOM, so locale must re-arm this callback and
			// the effect below to rebuild the visible review labels.
		},
		[locale],
	);

	useEffect(() => {
		if (!reviewState || !editorRef.current) return;
		const { diffs, currentIndex, approvedDiffs, originalContent } = reviewState;
		let contentToRender = originalContent;
		for (const { find, replace } of approvedDiffs) {
			contentToRender = contentToRender.replace(find, replace);
		}
		editorRef.current.innerHTML = markdownToHtml(contentToRender);

		let active = true;
		let observer: ResizeObserver | undefined;
		// Keep the delayed DOM highlight, but cancel stale work when review
		// advances or closes. An insertion's controls must follow its actual
		// painted proposal, not the cursor anchor that would cover all its text.
		const timer = setTimeout(() => {
			const diff = diffs[currentIndex];
			showDiffInline(diff, contentToRender);
			if (diff.find !== "") return;
			const container = relativeContainerRef.current;
			const widget = editorRef.current?.querySelector<HTMLElement>(
				"[data-diff-container]",
			);
			if (!container || !widget) return;
			const measure = () => {
				if (!active || !widget.isConnected) return;
				const top =
					widget.getBoundingClientRect().bottom -
					container.getBoundingClientRect().top +
					container.scrollTop +
					8;
				setInsertionPosition((previous) =>
					previous?.diff === diff && previous.top === top
						? previous
						: { diff, top },
				);
			};
			measure();
			observer = new ResizeObserver(measure);
			observer.observe(widget);
			observer.observe(container);
		}, 0);
		return () => {
			active = false;
			clearTimeout(timer);
			observer?.disconnect();
		};
	}, [reviewState, showDiffInline]);

	const handleApplyChanges = (diffs: EditDiff[]) => {
		if (!editorRef.current) return;
		setReviewState({
			diffs,
			currentIndex: 0,
			approvedDiffs: [],
			originalContent: content,
		});
	};

	const handleEdit = (
		selection: string,
		rect: DOMRect,
		range: Range,
		close: () => void,
	) => {
		const container = relativeContainerRef.current;
		if (!container || !editorRef.current) {
			return;
		}
		const containerRect = container.getBoundingClientRect();

		// Calculate cursor position if no text is selected
		let cursorPosition: number | undefined;
		if (!selection && range.collapsed) {
			try {
				cursorPosition = getCursorPosition(editorRef.current, range);
			} catch (error) {
				console.warn(
					"Failed to calculate cursor position in handleEdit:",
					error,
				);
				cursorPosition = undefined;
			}
		}

		const formattedSelection = formatSelectionWithContext(
			content,
			selection,
			cursorPosition,
			editorRef.current,
			range,
		);

		setInlineEdit({
			selection: formattedSelection,
			position: {
				top: rect.top - containerRect.top,
				left: 0,
			},
			range,
		});
		close();
		window.getSelection()?.removeAllRanges();
	};

	const baseSurfaceBg = inRightCanvas ? "bg-transparent" : "bg-canvas";
	const surfaceBg =
		surface === "transparent" ? "bg-transparent" : baseSurfaceBg;
	const isUnorderedList = selectedFormats.includes("ul");
	const isOrderedList = selectedFormats.includes("ol");
	const isTaskList = selectedFormats.includes("task");
	const isQuote = selectedFormats.includes("blockquote");
	const isCodeBlock = selectedFormats.includes("pre");
	const isLink = selectedFormats.includes("link");

	return (
		<div
			/* A PLANE, NOT A GROUND: the pane owns the alpha; see the Files scroller's
			 * note and styles/index.css (window glass round 3). */
			data-glass-plane={glassSurface ? "clear" : undefined}
			className={cn(
				// A query container, so the toolbar can respond to how wide the
				// canvas panel has been dragged rather than to the window. A
				// viewport breakpoint is the wrong instrument inside a resizable
				// dock: it reports 1440px while the panel is 400px.
				"@container relative flex h-full w-full flex-col overflow-hidden",
				surfaceBg,
			)}
		>
			{/*
			 * Slim borderless editorial toolbar.
			 *
			 * Spacing and the scroller's `data-lo-pane-edge-cues` separate the
			 * quiet bar from the document body without a heavy full-bleed rule.
			 * `chrome="minimal"` omits the top strip when a host relies purely on
			 * the floating selection bubble and `/` slash command palette.
			 */}
			{chrome !== "minimal" && (
				<div
					/* A BAND: the document's toolbar masks nothing, so it takes the field
					 * overlay rather than a second ground. */
					data-glass-plane={glassSurface ? "band" : undefined}
					className={cn(
						"flex h-9 shrink-0 flex-nowrap items-center gap-1.5 px-3",
						surfaceBg,
					)}
				>
					<TextStyleDropdown
						currentTextType={currentTextType}
						onOpenChange={(open) => {
							if (open) captureSelection();
						}}
						onTextTypeChange={handleTextTypeChange}
					/>

					{/* Character formatting */}
					<div className={cn("flex shrink-0 items-center gap-0.5")}>
						{PRIMARY_TEXT_FORMATS().map(({ value, label, Icon }) => {
							const isActive = selectedFormats.includes(value);
							return (
								<Tooltip key={value} content={label}>
									<Button
										variant="ghost"
										size="icon-sm"
										aria-label={label}
										aria-pressed={isActive}
										onMouseDown={(event) => event.preventDefault()}
										onClick={() => handleFormatToggle(value)}
										className={cn(isActive && ACTIVE_TOGGLE_CLASS)}
									>
										<Icon />
									</Button>
								</Tooltip>
							);
						})}
					</div>

					{/*
					 * Lists. Hidden below a 540px *panel* — a container query, not a
					 * viewport one, because the canvas is a resizable dock and its
					 * width has nothing to do with the size of the window. They stay
					 * reachable in the overflow menu at every width.
					 */}
					<div
						className={cn(
							"flex shrink-0 items-center gap-0.5",
							"@max-[540px]:hidden",
						)}
					>
						<Tooltip
							content={t("ui.canvas.wysiwyg_markdown_editor.bullet_list")}
						>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("ui.canvas.wysiwyg_markdown_editor.bullet_list")}
								aria-pressed={isUnorderedList}
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => toggleList("unordered")}
								className={cn(isUnorderedList && ACTIVE_TOGGLE_CLASS)}
							>
								<List />
							</Button>
						</Tooltip>
						<Tooltip
							content={t("ui.canvas.wysiwyg_markdown_editor.numbered_list")}
						>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t(
									"ui.canvas.wysiwyg_markdown_editor.numbered_list",
								)}
								aria-pressed={isOrderedList}
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => toggleList("ordered")}
								className={cn(isOrderedList && ACTIVE_TOGGLE_CLASS)}
							>
								<ListOrdered />
							</Button>
						</Tooltip>
						<Tooltip content={t("ui.canvas.wysiwyg_markdown_editor.checklist")}>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("ui.canvas.wysiwyg_markdown_editor.checklist")}
								aria-pressed={isTaskList}
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => toggleList("task")}
								className={cn(isTaskList && ACTIVE_TOGGLE_CLASS)}
							>
								<SquareCheckBig />
							</Button>
						</Tooltip>
					</div>

					<div className={cn("flex shrink-0 items-center gap-0.5")}>
						<Tooltip
							content={t("ui.canvas.wysiwyg_markdown_editor.insert_link")}
						>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("ui.canvas.wysiwyg_markdown_editor.insert_link")}
								aria-pressed={isLink}
								onMouseDown={(event) => event.preventDefault()}
								onClick={insertLink}
								className={cn(isLink && ACTIVE_TOGGLE_CLASS)}
							>
								<Link />
							</Button>
						</Tooltip>

						{/* Everything else, grouped the way the menu reads */}
						<DropdownMenu defaultOpen={initialFormatMenuOpen}>
							<Tooltip
								content={t("ui.canvas.wysiwyg_markdown_editor.more_formatting")}
							>
								<DropdownMenuTrigger asChild>
									<Button
										ref={overflowTriggerRef}
										variant="ghost"
										size="icon-sm"
										aria-label={t(
											"ui.canvas.wysiwyg_markdown_editor.more_formatting",
										)}
									>
										<Ellipsis />
									</Button>
								</DropdownMenuTrigger>
							</Tooltip>
							<DropdownMenuContent align="start" className={cn("w-44")}>
								{OVERFLOW_TEXT_FORMATS().map(({ value, label, Icon }) => {
									const isActive = selectedFormats.includes(value);
									return (
										<DropdownMenuItem
											key={value}
											onSelect={() => handleFormatToggle(value)}
											className={cn(isActive && ACTIVE_TOGGLE_CLASS)}
										>
											<Icon aria-hidden="true" />
											{label}
										</DropdownMenuItem>
									);
								})}
								<DropdownMenuSeparator />
								<DropdownMenuItem
									onSelect={() => toggleList("unordered")}
									className={cn(isUnorderedList && ACTIVE_TOGGLE_CLASS)}
								>
									<List aria-hidden="true" />
									{t("ui.canvas.wysiwyg_markdown_editor.bullet_list")}
								</DropdownMenuItem>
								<DropdownMenuItem
									onSelect={() => toggleList("ordered")}
									className={cn(isOrderedList && ACTIVE_TOGGLE_CLASS)}
								>
									<ListOrdered aria-hidden="true" />
									{t("ui.canvas.wysiwyg_markdown_editor.numbered_list")}
								</DropdownMenuItem>
								<DropdownMenuItem
									onSelect={() => toggleList("task")}
									className={cn(isTaskList && ACTIVE_TOGGLE_CLASS)}
								>
									<SquareCheckBig aria-hidden="true" />
									{t("ui.canvas.wysiwyg_markdown_editor.checklist")}
								</DropdownMenuItem>
								<DropdownMenuSeparator />
								<DropdownMenuItem
									onSelect={() => toggleBlockFormat("blockquote")}
									className={cn(isQuote && ACTIVE_TOGGLE_CLASS)}
								>
									<Quote aria-hidden="true" />
									{t("ui.canvas.wysiwyg_markdown_editor.quote")}
								</DropdownMenuItem>
								<DropdownMenuItem
									onSelect={() => toggleBlockFormat("pre")}
									className={cn(isCodeBlock && ACTIVE_TOGGLE_CLASS)}
								>
									<FileCode aria-hidden="true" />
									{t("ui.canvas.wysiwyg_markdown_editor.code_block")}
								</DropdownMenuItem>
								<DropdownMenuItem onSelect={insertDivider}>
									<Minus aria-hidden="true" />
									{t("ui.canvas.wysiwyg_markdown_editor.divider")}
								</DropdownMenuItem>
								<DropdownMenuSeparator />
								<DropdownMenuItem onSelect={insertImage}>
									<Image aria-hidden="true" />
									{t("ui.canvas.wysiwyg_markdown_editor.insert_image")}
								</DropdownMenuItem>
								<DropdownMenuItem
									onSelect={() => {
										// The menu item is gone by the time the popover mounts,
										// so the table grid hangs off the trigger that opened
										// the menu.
										if (overflowTriggerRef.current) {
											insertTable(overflowTriggerRef.current);
										}
									}}
								>
									<Table aria-hidden="true" />
									{t("ui.canvas.wysiwyg_markdown_editor.insert_table")}
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					</div>

					{/* History: document-scoped, so it sits opposite the selection tools */}
					<div className={cn("ms-auto flex shrink-0 items-center gap-0.5")}>
						<Tooltip
							content={t("ui.canvas.wysiwyg_markdown_editor.undo_ctrl_z")}
						>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("ui.canvas.wysiwyg_markdown_editor.undo")}
								onClick={() => {
									if (undoManagerRef.current?.canUndo()) {
										undoManagerRef.current.undo();
										// Update content state after undo
										if (editorRef.current) {
											handleContentChange();
											setHasUserChanges(true);
										}
										setCanUndo(undoManagerRef.current.canUndo());
										setCanRedo(undoManagerRef.current.canRedo());
									}
								}}
								disabled={!canUndo}
							>
								<Undo />
							</Button>
						</Tooltip>
						<Tooltip
							content={t("ui.canvas.wysiwyg_markdown_editor.redo_ctrl_shift_z")}
						>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("ui.canvas.wysiwyg_markdown_editor.redo")}
								onClick={() => {
									if (undoManagerRef.current?.canRedo()) {
										undoManagerRef.current.redo();
										// Update content state after redo
										if (editorRef.current) {
											handleContentChange();
											setHasUserChanges(true);
										}
										setCanUndo(undoManagerRef.current.canUndo());
										setCanRedo(undoManagerRef.current.canRedo());
									}
								}}
								disabled={!canRedo}
							>
								<Redo />
							</Button>
						</Tooltip>
					</div>
				</div>
			)}

			<div
				ref={editorContentRef}
				/* The document body is the pane's content plane: clear on glass, so the
				 * pane's single ground shows through (styles/index.css, round 3).
				 * Scroll-driven edge cues separate the scrolling prose from the quiet
				 * borderless toolbar above. Zero transition-* or animate-* utilities
				 * belong on this scroller (scripts/scrollbar-activity.test.mjs). */
				data-glass-plane={glassSurface ? "clear" : undefined}
				data-lo-pane-edge-cues=""
				onMouseDown={(event) => {
					// Full-bleed clickable margins: clicking the horizontal gutter or below
					// the last block focuses the editor cleanly without stealing clicks from
					// text, checkboxes, links, or floating popovers.
					if (
						!reviewState &&
						!draft?.disabled &&
						(event.target === editorContentRef.current ||
							event.target === relativeContainerRef.current)
					) {
						editorRef.current?.focus();
					}
				}}
				className={cn(
					"flex-1 overflow-y-auto",
					measure === "fill"
						? "px-6 py-5 @min-[560px]:px-8 @min-[560px]:py-6"
						: "py-6 @min-[560px]:py-8 [padding-inline:max(1.5rem,calc((100%-720px)/2))]",
					surfaceBg,
					editorProseClasses,
				)}
			>
				{/*
				 * `padding-inline` on the scroller above owns the 720px reading column,
				 * keeping the scrollbar pinned to the far trailing edge and making both
				 * horizontal margins full-bleed clickable targets.
				 */}
				<div className="relative w-full" ref={relativeContainerRef}>
					<div
						ref={editorRef}
						data-wysiwyg-editor-root=""
						/*
						 * THE SCOPE MARKER. This element is what the undo manager is connected to
						 * (`getOrCreateManager(document.id, editorRef.current, …)` below), and the
						 * manager counts an attribute mutation anywhere in its subtree as a
						 * content change — so anything that writes an attribute in here has
						 * manufactured an undo step. The scrollbar fade's activity module is one
						 * such writer (it marks the scroller it is revealing), and it skips any
						 * element with this marker on the way up. The marker is `contenteditable`
						 * plus a name rather than `contenteditable` alone because this root stops
						 * being editable in review state while the manager stays connected, and
						 * because the diff bodies injected into it carry
						 * `contenteditable="false"` on purpose: a document the reader is
						 * reviewing is exactly the one whose undo stack must not move.
						 * Value and name: `UNDO_SCOPE_ATTRIBUTE` in `@shared/lib/scrollbar-activity`.
						 */
						data-undo-scope="true"
						role="textbox"
						tabIndex={draft?.disabled ? -1 : 0}
						aria-label={draft?.label}
						aria-multiline="true"
						aria-disabled={draft?.disabled}
						aria-controls={
							slashMenu && !reviewState && !draft?.disabled
								? slashListboxId
								: undefined
						}
						aria-activedescendant={(() => {
							if (!slashMenu || reviewState || draft?.disabled)
								return undefined;
							const clampedIndex = Math.min(
								slashActiveIndex,
								Math.max(0, filteredSlashCommands.length - 1),
							);
							const active = filteredSlashCommands[clampedIndex];
							return active
								? slashOptionId(slashListboxId, active.id)
								: undefined;
						})()}
						contentEditable={!reviewState && !draft?.disabled}
						onInput={handleEditorInput}
						onPaste={
							codec
								? (event) => {
										event.preventDefault();
										window.document.execCommand(
											"insertText",
											false,
											event.clipboardData.getData("text/plain"),
										);
										handleContentChange();
									}
								: undefined
						}
						onDrop={
							codec
								? (event) => {
										event.preventDefault();
										window.document.execCommand(
											"insertText",
											false,
											event.dataTransfer.getData("text/plain"),
										);
										handleContentChange();
									}
								: undefined
						}
						onKeyDown={handleKeyDown}
						onKeyUp={(event) => {
							if (
								event.key === "Escape" ||
								event.key === "ArrowUp" ||
								event.key === "ArrowDown" ||
								event.key === "Enter" ||
								event.key === "Tab"
							) {
								return;
							}
							detectSlashCommand();
						}}
						onClick={(event) => {
							handleClick(event);
							detectSlashCommand();
						}}
						/*
						 * The hosts with no canvas pane keep the old double-click to
						 * follow a link; the canvas host opens on a single click and
						 * renders no double-click handler at all (M2, round 1).
						 */
						onDoubleClick={canvasPane ? undefined : handleExternalDoubleClick}
						suppressContentEditableWarning
						onBlur={() => {
							setSlashMenu(null);
							if (codec) handleContentChange();
							if (inlineEdit) {
								selectionRef.current = inlineEdit.range;
							}
						}}
					/>
					{canvasPane && conversationId && (
						/*
						 * The link hover strip. Inside the same relative container as the
						 * editor, so its offsets share the editor's coordinate origin, and
						 * outside the undo scope: nothing here writes to the editable DOM.
						 */
						<CanvasLinkToolbar
							editorRef={editorRef}
							containerRef={relativeContainerRef}
							scrollerRef={editorContentRef}
							documentPath={document.path}
							pane={canvasPane}
							onEditLink={startEditingLink}
						/>
					)}
					{inlineEdit?.range && !reviewState && (
						<span
							aria-hidden
							className={cn(
								"pointer-events-none absolute rounded-xs bg-accent-wash",
							)}
							style={{
								left:
									inlineEdit.range.getBoundingClientRect().left -
									(relativeContainerRef.current?.getBoundingClientRect().left ??
										0),
								top:
									inlineEdit.range.getBoundingClientRect().top -
									(relativeContainerRef.current?.getBoundingClientRect().top ??
										0),
								width: inlineEdit.range.getBoundingClientRect().width,
								height: inlineEdit.range.getBoundingClientRect().height,
							}}
						/>
					)}
					{!reviewState && !draft?.disabled && (
						<SelectionBubbleToolbar
							targetRef={editorRef}
							scrollableContainerRef={editorContentRef}
							currentTextType={currentTextType}
							selectedFormats={selectedFormats}
							onCaptureSelection={captureSelection}
							onTextTypeChange={handleTextTypeChange}
							onFormatToggle={handleFormatToggle}
							onInsertLink={insertLink}
							showSpeech
							showCopy
							showEdit={Boolean(document.path)}
							showRefer={Boolean(document.path)}
							onEdit={handleEdit}
							agentId={agentId ?? undefined}
							filePath={document.path}
							conversationId={conversationId}
						/>
					)}
					{slashMenu && !reviewState && !draft?.disabled && (
						<SlashCommandMenu
							listboxId={slashListboxId}
							items={filteredSlashCommands}
							activeIndex={Math.min(
								slashActiveIndex,
								Math.max(0, filteredSlashCommands.length - 1),
							)}
							position={slashMenu.position}
							onActiveIndexChange={setSlashActiveIndex}
							onSelect={executeSlashCommand}
						/>
					)}
					{inlineEdit && document.path && insertionPositionReady && (
						<InlineEdit
							fileContent={content}
							selection={inlineEdit.selection}
							position={
								activeDiff?.find === "" &&
								insertionPosition?.diff === activeDiff
									? { ...inlineEdit.position, top: insertionPosition.top }
									: inlineEdit.position
							}
							filePath={document.path}
							onClose={() => {
								setInlineEdit(null);
								selectionRef.current = null;
								if (reviewState) {
									handleFinalizeChanges(reviewState.approvedDiffs);
								}
							}}
							onApplyChanges={handleApplyChanges}
							agentId={agentId}
							reviewState={reviewState}
							onApplyAll={() => {
								if (!reviewState) return;
								handleFinalizeChanges(reviewState.diffs);
							}}
							onRejectAll={() => {
								if (!reviewState) return;
								handleFinalizeChanges([]);
							}}
							onAcceptDiff={() => {
								if (!reviewState) return;
								const currentDiff = reviewState.diffs[reviewState.currentIndex];
								const newApprovedDiffs = [
									...reviewState.approvedDiffs,
									currentDiff,
								];
								if (reviewState.currentIndex >= reviewState.diffs.length - 1) {
									handleFinalizeChanges(newApprovedDiffs);
								} else {
									setReviewState({
										...reviewState,
										approvedDiffs: newApprovedDiffs,
										currentIndex: reviewState.currentIndex + 1,
									});
								}
							}}
							onRejectDiff={() => {
								if (!reviewState) return;
								if (reviewState.currentIndex >= reviewState.diffs.length - 1) {
									handleFinalizeChanges(reviewState.approvedDiffs);
								} else {
									setReviewState({
										...reviewState,
										currentIndex: reviewState.currentIndex + 1,
									});
								}
							}}
							onNavigateDiff={(direction) => {
								if (!reviewState) return;
								const newIndex =
									direction === "next"
										? reviewState.currentIndex + 1
										: reviewState.currentIndex - 1;
								if (newIndex >= 0 && newIndex < reviewState.diffs.length) {
									setReviewState({ ...reviewState, currentIndex: newIndex });
								}
							}}
						/>
					)}
				</div>
			</div>
			<FindReplaceWidget
				show={showFindReplace}
				initialMode={findReplaceMode}
				onClose={() => {
					setShowFindReplace(false);
					clearHighlights();
					editorRef.current?.focus();
				}}
				onFind={handleFind}
				onNavigate={handleNavigate}
				onReplace={handleReplace}
				onReplaceAll={handleReplaceAll}
				matchCount={matchRanges.length}
				currentMatch={currentMatchIndex + 1}
				containerClassName="top-14 right-4"
				findValue={searchQuery}
				onFindValueChange={setSearchQuery}
			/>

			{codec && (
				<BaseDialog
					open={opaqueEdit !== null}
					onClose={closeOpaqueEditor}
					title={draft?.sourceLabel ?? draft?.label ?? ""}
					maxWidth="md"
					fullWidth
					actions={
						<>
							<Button onClick={closeOpaqueEditor}>
								{t("ui.canvas.insert_link_dialog.cancel")}
							</Button>
							<Button
								variant="primary"
								disabled={draft?.disabled || opaqueIsStale}
								onClick={() => {
									if (!opaqueEdit || !editorRef.current || draft?.disabled)
										return;
									if (
										opaqueEdit.codec !== codec ||
										opaqueIsStale ||
										readCurrentMarkdown() !== opaqueEdit.expected
									) {
										setOpaqueStale(true);
										return;
									}
									undoManagerRef.current?.saveCurrentState();
									if (opaqueEdit.insertionRange) {
										if (
											!editorRef.current.contains(
												opaqueEdit.insertionRange.commonAncestorContainer,
											)
										) {
											setOpaqueStale(true);
											return;
										}
										const selection = window.getSelection();
										selection?.removeAllRanges();
										selection?.addRange(opaqueEdit.insertionRange);
										executeCommand(
											"insertHTML",
											codec.insertSource(opaqueSource),
										);
									} else if (
										codec.replaceOpaque(
											editorRef.current,
											opaqueEdit.id,
											opaqueEdit.expected,
											opaqueSource,
										) === null
									) {
										setOpaqueStale(true);
										return;
									}
									handleContentChange();
									undoManagerRef.current?.saveCurrentState();
									closeOpaqueEditor();
								}}
							>
								{t("ui.chat.pickers.picker_host.apply")}
							</Button>
						</>
					}
				>
					{opaqueIsStale && (
						<Alert variant="warning" role="alert">
							{draft?.sourceStaleLabel}
						</Alert>
					)}
					<Textarea
						autoFocus
						aria-label={draft?.sourceLabel}
						value={opaqueSource}
						onChange={(event) => setOpaqueSource(event.target.value)}
						className="min-h-48 max-h-[60vh] font-mono"
						disabled={draft?.disabled}
					/>
				</BaseDialog>
			)}

			<InsertLinkDialog
				open={isLinkDialogOpen}
				onClose={closeLinkDialog}
				onInsert={handleInsertLink}
				initialData={linkDialogData}
			/>
			<InsertImageDialog
				open={isImageDialogOpen}
				onClose={() => setIsImageDialogOpen(false)}
				onInsert={handleInsertImage}
			/>
			<InsertTablePopover
				anchorEl={tableAnchorEl}
				onClose={() => setTableAnchorEl(null)}
				onInsert={handleInsertTable}
			/>
		</div>
	);
};

/**
 * Custom comparison function for memoization that only checks properties
 * that actually affect the rendering of the editor component.
 * This prevents unnecessary re-renders when metadata like lastModified changes
 * but the actual document content and title remain the same.
 */
const arePropsEqual = (
	prevProps: WysiwygMarkdownEditorProps,
	nextProps: WysiwygMarkdownEditorProps,
): boolean => {
	// Check if conversationId or agentId changed
	if (
		prevProps.conversationId !== nextProps.conversationId ||
		prevProps.agentId !== nextProps.agentId ||
		prevProps.measure !== nextProps.measure ||
		prevProps.surface !== nextProps.surface ||
		prevProps.chrome !== nextProps.chrome ||
		prevProps.initialFormatMenuOpen !== nextProps.initialFormatMenuOpen
	) {
		return false;
	}

	// Check document properties that affect rendering
	if (prevProps.draft !== nextProps.draft) return false;
	const prevDoc = prevProps.document;
	const nextDoc = nextProps.document;

	// These are the only document properties that affect the editor rendering
	return (
		prevDoc.id === nextDoc.id &&
		prevDoc.title === nextDoc.title &&
		prevDoc.content === nextDoc.content &&
		prevDoc.path === nextDoc.path &&
		prevDoc.type === nextDoc.type &&
		prevDoc.lastAgentModified === nextDoc.lastAgentModified
	);
};

export const WysiwygMarkdownEditor = memo(
	WysiwygMarkdownEditorComponent,
	arePropsEqual,
);
