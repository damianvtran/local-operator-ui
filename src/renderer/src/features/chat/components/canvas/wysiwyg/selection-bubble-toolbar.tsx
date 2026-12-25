import { placeSharedStrip } from "@features/chat/canonical/quote-anchor";
import { insertQuoteIntoComposer } from "@features/chat/composer-field";
import { openUrlTarget } from "@features/chat/utils/link-open";
import { FloatingToolbar } from "@shared/components/common/floating-toolbar";
import {
	SpeakButton,
	useSpeakBinding,
	useSpeakControl,
	useSpeakDismissal,
} from "@shared/components/common/speak-control";
import { Button, Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { clipForSpeech } from "@shared/lib/speech-clip";
import { cn } from "@shared/lib/utils";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import {
	fetchSpeechFor,
	selectionSpeechKey,
	useSpeechStore,
} from "@shared/store/speech-store";
import {
	Bold,
	Code,
	Copy,
	ExternalLink,
	Italic,
	Link,
	Reply,
	Sparkles,
	Strikethrough,
} from "lucide-react";
import type { FC, RefObject } from "react";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { v4 as uuidv4 } from "uuid";
import { TextStyleDropdown, type TextType } from "./text-style-dropdown";

const URL_REGEX = /https?:\/\/[^\s]+/i;

const ACTIVE_BUBBLE_CLASS =
	"bg-accent-wash text-accent hover:bg-accent-wash hover:text-accent";

/** Only allow safe external schemes before surfacing "Open in browser". */
export function isSafeExternalUrl(raw: string): boolean {
	try {
		const parsed = new URL(raw);
		return (
			parsed.protocol === "http:" ||
			parsed.protocol === "https:" ||
			parsed.protocol === "mailto:"
		);
	} catch {
		return false;
	}
}

export type SelectionBubbleToolbarProps = {
	targetRef: RefObject<HTMLElement>;
	scrollableContainerRef?: RefObject<HTMLElement>;
	currentTextType: TextType;
	selectedFormats: readonly string[];
	onTextTypeChange: (type: TextType) => void;
	onFormatToggle: (
		format: "bold" | "italic" | "code" | "strikethrough",
	) => void;
	onInsertLink: () => void;
	/** Snapshot the active Range before a portalized menu moves focus off contentEditable. */
	onCaptureSelection?: (range: Range | null) => void;
	showEdit?: boolean;
	showRefer?: boolean;
	showSpeech?: boolean;
	showCopy?: boolean;
	agentId?: string;
	conversationId?: string;
	filePath?: string;
	onEdit?: (
		selection: string,
		rect: DOMRect,
		range: Range,
		close: () => void,
	) => void;
};

type SelectionSnapshot = {
	text: string;
	html: string;
	rect: DOMRect | null;
	range: Range | null;
};

const EMPTY_SELECTION: SelectionSnapshot = {
	text: "",
	html: "",
	rect: null,
	range: null,
};

/**
 * Unified floating formatting + AI action bubble for the Markdown WYSIWYG editor.
 *
 * Replaces raw `TextSelectionControls` inside the editor so highlighting text
 * produces ONE crisp floating toolbar (Text style, Bold, Italic, Inline code,
 * Strikethrough, Link + Ask AI, Refer, Copy, Read aloud) with zero dual-popover
 * collision and full selection preservation.
 *
 * Built directly on `FloatingToolbar`, inheriting `bg-elevated`, `shadow-overlay`,
 * `data-lo-floating=""`, and `onMouseDown={e => e.preventDefault()}` with zero
 * borders (`scripts/floating-surface-no-border.test.mjs`).
 */
export const SelectionBubbleToolbar: FC<SelectionBubbleToolbarProps> = ({
	targetRef,
	scrollableContainerRef,
	currentTextType,
	selectedFormats,
	onTextTypeChange,
	onFormatToggle,
	onInsertLink,
	onCaptureSelection,
	showEdit = false,
	showRefer = false,
	showSpeech = false,
	showCopy = true,
	agentId,
	conversationId,
	filePath,
	onEdit,
}) => {
	useI18nLocale();
	const [selection, setSelection] =
		useState<SelectionSnapshot>(EMPTY_SELECTION);
	const [styleMenuOpen, setStyleMenuOpen] = useState(false);
	const [clampedLeft, setClampedLeft] = useState<number | null>(null);
	const toolbarRef = useRef<HTMLDivElement>(null);
	const styleMenuOpenRef = useRef(false);
	styleMenuOpenRef.current = styleMenuOpen;

	const speak = useSpeechStore((s) => s.speak);
	const addAttachment = useConversationInputStore((s) => s.addAttachment);

	const speechScope = conversationId ?? agentId ?? null;
	const canSpeak = showSpeech && Boolean(speechScope);
	const speechBinding = useSpeakBinding(speechScope);
	const speechKey =
		selection.text && canSpeak && speechScope
			? selectionSpeechKey(speechScope, clipForSpeech(selection.text).text)
			: null;
	// Stop selection playback cleanly if the highlight clears, moves, or unmounts.
	useSpeakDismissal(speechKey);
	const speechControl = useSpeakControl({
		key: speechKey,
		getText: () => selection.text || null,
		play: ({ text }) => {
			if (speechScope) {
				speak(
					selectionSpeechKey(speechScope, text),
					fetchSpeechFor(speechBinding, text),
				);
			}
		},
		available: Boolean(selection.text && canSpeak),
	});

	const readSelection = useCallback(() => {
		// Keep the bubble anchored while the portalled TextStyle Select holds focus.
		if (styleMenuOpenRef.current) return;
		const target = targetRef.current;
		if (!target) {
			setSelection(EMPTY_SELECTION);
			return;
		}
		const sel = typeof window === "undefined" ? null : window.getSelection();
		if (
			sel &&
			sel.rangeCount > 0 &&
			!sel.isCollapsed &&
			sel.anchorNode &&
			target.contains(sel.anchorNode)
		) {
			const range = sel.getRangeAt(0);
			if (typeof range.getBoundingClientRect !== "function") {
				setSelection(EMPTY_SELECTION);
				return;
			}
			const rect = range.getBoundingClientRect();
			const text = sel.toString().trim();
			if (!text || (rect.width === 0 && rect.height === 0)) {
				setSelection(EMPTY_SELECTION);
				return;
			}
			const container = document.createElement("div");
			container.appendChild(range.cloneContents());
			setSelection({
				text,
				html: container.innerHTML,
				rect,
				range: range.cloneRange(),
			});
			return;
		}
		setSelection(EMPTY_SELECTION);
	}, [targetRef]);

	useEffect(() => {
		const handler = () => readSelection();
		const handleKeyUp = (event: KeyboardEvent) => {
			// Do not re-open the bubble immediately after dismissing it with Escape.
			if (event.key === "Escape") return;
			readSelection();
		};
		document.addEventListener("selectionchange", handler);
		document.addEventListener("mouseup", handler);
		document.addEventListener("keyup", handleKeyUp);
		readSelection();
		return () => {
			document.removeEventListener("selectionchange", handler);
			document.removeEventListener("mouseup", handler);
			document.removeEventListener("keyup", handleKeyUp);
		};
	}, [readSelection]);

	useEffect(() => {
		if (!selection.rect || !selection.text) return;
		const handleEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || styleMenuOpenRef.current) return;
			event.stopPropagation();
			setSelection(EMPTY_SELECTION);
		};
		document.addEventListener("keydown", handleEscape);
		return () => document.removeEventListener("keydown", handleEscape);
	}, [selection.rect, selection.text]);

	useEffect(() => {
		if (!selection.range) return;
		const handleScrollAndResize = () => {
			const sel = window.getSelection();
			const activeRange =
				sel && sel.rangeCount > 0 && !sel.isCollapsed
					? sel.getRangeAt(0)
					: selection.range;
			if (
				!activeRange ||
				typeof activeRange.getBoundingClientRect !== "function"
			)
				return;
			const rect = activeRange.getBoundingClientRect();
			setSelection((prev) => ({ ...prev, rect }));
		};

		const scrollableElement = scrollableContainerRef?.current || window;
		scrollableElement.addEventListener("scroll", handleScrollAndResize, true);
		window.addEventListener("resize", handleScrollAndResize, true);
		return () => {
			scrollableElement.removeEventListener(
				"scroll",
				handleScrollAndResize,
				true,
			);
			window.removeEventListener("resize", handleScrollAndResize, true);
		};
	}, [selection.range, scrollableContainerRef]);

	const clearSelection = useCallback(() => {
		setSelection(EMPTY_SELECTION);
	}, []);

	const handleCopy = () => {
		if (selection.html && typeof ClipboardItem !== "undefined") {
			const htmlBlob = new Blob([selection.html], { type: "text/html" });
			const textBlob = new Blob([selection.text], { type: "text/plain" });
			const item = new ClipboardItem({
				"text/html": htmlBlob,
				"text/plain": textBlob,
			});
			void navigator.clipboard.write([item]).finally(clearSelection);
		} else if (selection.text) {
			void navigator.clipboard
				.writeText(selection.text)
				.finally(clearSelection);
		}
	};

	const handleRefer = () => {
		if (selection.text && conversationId && filePath) {
			insertQuoteIntoComposer(conversationId, {
				id: uuidv4(),
				text: selection.text,
			});
			addAttachment(conversationId, {
				id: uuidv4(),
				path: filePath,
			});
			clearSelection();
		}
	};

	const handleEdit = () => {
		if (selection.text && selection.rect && selection.range && onEdit) {
			onEdit(selection.text, selection.rect, selection.range, clearSelection);
		}
	};

	const extractLinkFromSelection = useCallback(() => {
		if (!selection.range) return null;
		const container = document.createElement("div");
		container.appendChild(selection.range.cloneContents());
		const linkElement = container.querySelector("a");
		if (linkElement?.href && isSafeExternalUrl(linkElement.href)) {
			return linkElement.href;
		}

		let node: Node | null = selection.range.startContainer;
		while (node && node !== targetRef.current) {
			if (
				node.nodeType === Node.ELEMENT_NODE &&
				(node as Element).tagName === "A"
			) {
				const anchor = node as HTMLAnchorElement;
				if (anchor.href && isSafeExternalUrl(anchor.href)) {
					return anchor.href;
				}
			}
			node = node.parentNode;
		}
		const match = selection.text.match(URL_REGEX);
		return match && isSafeExternalUrl(match[0]) ? match[0] : null;
	}, [selection.range, selection.text, targetRef]);

	const linkUrl = extractLinkFromSelection();

	const handleOpenInBrowser = () => {
		if (linkUrl) {
			// ONE DOOR FOR A LINK TARGET: a local web link opens in the app's own
			// browser (`openUrlTarget`'s `localWebUrl` branch) and only a public URL
			// reaches the OS browser. `isSafeExternalUrl` above already decided the
			// scheme is one the app hands out.
			void openUrlTarget(linkUrl);
			clearSelection();
		}
	};

	const containerRect = targetRef.current?.getBoundingClientRect() ?? null;
	const scrollerRect =
		scrollableContainerRef?.current?.getBoundingClientRect() ?? containerRect;

	const placed =
		selection.rect && containerRect && scrollerRect
			? placeSharedStrip({
					selection: {
						top: selection.rect.top,
						bottom: selection.rect.bottom,
						left: selection.rect.left,
					},
					container: { top: containerRect.top, left: containerRect.left },
					scrollerTop: scrollerRect.top,
				})
			: null;

	const canEdit = showEdit && Boolean(filePath) && Boolean(onEdit);
	const canRefer = showRefer && Boolean(conversationId) && Boolean(filePath);
	const hasTrailingActions =
		canEdit || canRefer || showCopy || canSpeak || Boolean(linkUrl);

	const placedLeft = placed?.left ?? null;
	const containerLeft = containerRect?.left ?? null;
	const scrollerLeft = scrollerRect?.left ?? null;
	const scrollerRight = scrollerRect?.right ?? null;
	const scrollerMaxWidth =
		scrollerLeft !== null &&
		scrollerRight !== null &&
		scrollerRight > scrollerLeft
			? Math.max(200, Math.floor(scrollerRight - scrollerLeft - 16))
			: null;

	// Clamp horizontally inside the visible scroll viewport so the bubble never
	// clips past the edge of a narrow 400px Right Canvas or docked Library pane.
	// Observe both the toolbar (Radix SelectValue populates its label after mount,
	// growing the bubble width) and the scroller (pane drag-resizing).
	useLayoutEffect(() => {
		// Re-measure whenever optional trailing actions (e.g. Open in browser) change width.
		void hasTrailingActions;
		void linkUrl;
		const toolbarEl = toolbarRef.current;
		if (
			placedLeft === null ||
			containerLeft === null ||
			scrollerLeft === null ||
			scrollerRight === null ||
			!toolbarEl
		) {
			setClampedLeft(null);
			return;
		}
		const recompute = () => {
			const containerRectNow = targetRef.current?.getBoundingClientRect();
			const scrollerRectNow =
				scrollableContainerRef?.current?.getBoundingClientRect() ??
				containerRectNow;
			if (!containerRectNow || !scrollerRectNow) return;
			const width = toolbarEl.offsetWidth;
			const minLeft = scrollerRectNow.left - containerRectNow.left + 8;
			const maxLeft = Math.max(
				minLeft,
				scrollerRectNow.right - containerRectNow.left - width - 8,
			);
			const nextLeft = Math.min(Math.max(placedLeft, minLeft), maxLeft);
			setClampedLeft((prev) => (prev === nextLeft ? prev : nextLeft));
		};
		recompute();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(recompute);
		observer.observe(toolbarEl);
		if (scrollableContainerRef?.current) {
			observer.observe(scrollableContainerRef.current);
		}
		return () => observer.disconnect();
	}, [
		placedLeft,
		containerLeft,
		scrollerLeft,
		scrollerRight,
		hasTrailingActions,
		linkUrl,
		targetRef,
		scrollableContainerRef,
	]);

	if (!selection.rect || !selection.text || !placed) {
		return null;
	}

	const style = {
		top: placed.top,
		left: clampedLeft ?? placed.left,
		maxWidth: scrollerMaxWidth ?? undefined,
		transform:
			placed.placement === "above"
				? "translateY(calc(-100% - 8px))"
				: "translateY(8px)",
	};

	const isBold = selectedFormats.includes("bold");
	const isItalic = selectedFormats.includes("italic");
	const isCode = selectedFormats.includes("code");
	const isStrikethrough = selectedFormats.includes("strikethrough");
	const isLink = selectedFormats.includes("link");

	return (
		<FloatingToolbar
			ref={toolbarRef}
			{...{
				"data-lo-selection-toolbar": "",
				"data-lo-selection-bubble": "",
			}}
			label={t("ui.chat.transcript_copy.selection.toolbar")}
			className="absolute z-20 h-auto min-h-8 w-max flex-wrap gap-0.5 px-1 py-0.5"
			style={style}
		>
			<TextStyleDropdown
				compact
				currentTextType={currentTextType}
				onOpenChange={(open) => {
					styleMenuOpenRef.current = open;
					setStyleMenuOpen(open);
					if (open) {
						onCaptureSelection?.(selection.range);
					} else {
						window.requestAnimationFrame(() => readSelection());
					}
				}}
				onTextTypeChange={(type) => {
					onTextTypeChange(type);
					styleMenuOpenRef.current = false;
					setStyleMenuOpen(false);
					window.requestAnimationFrame(() => readSelection());
				}}
			/>

			<span
				aria-hidden="true"
				className="mx-0.5 h-4 w-px shrink-0 bg-hairline"
			/>

			<Tooltip content={t("ui.canvas.wysiwyg_markdown_editor.bold_ctrl_b")}>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={t("ui.canvas.wysiwyg_markdown_editor.bold_ctrl_b")}
					aria-pressed={isBold}
					onClick={() => onFormatToggle("bold")}
					className={cn(isBold && ACTIVE_BUBBLE_CLASS)}
				>
					<Bold aria-hidden="true" />
				</Button>
			</Tooltip>
			<Tooltip content={t("ui.canvas.wysiwyg_markdown_editor.italic_ctrl_i")}>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={t("ui.canvas.wysiwyg_markdown_editor.italic_ctrl_i")}
					aria-pressed={isItalic}
					onClick={() => onFormatToggle("italic")}
					className={cn(isItalic && ACTIVE_BUBBLE_CLASS)}
				>
					<Italic aria-hidden="true" />
				</Button>
			</Tooltip>
			<Tooltip
				content={t("ui.canvas.wysiwyg_markdown_editor.inline_code_ctrl_e")}
			>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={t("ui.canvas.wysiwyg_markdown_editor.inline_code_ctrl_e")}
					aria-pressed={isCode}
					onClick={() => onFormatToggle("code")}
					className={cn(isCode && ACTIVE_BUBBLE_CLASS)}
				>
					<Code aria-hidden="true" />
				</Button>
			</Tooltip>
			<Tooltip content={t("ui.canvas.wysiwyg_markdown_editor.strikethrough")}>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={t("ui.canvas.wysiwyg_markdown_editor.strikethrough")}
					aria-pressed={isStrikethrough}
					onClick={() => onFormatToggle("strikethrough")}
					className={cn(isStrikethrough && ACTIVE_BUBBLE_CLASS)}
				>
					<Strikethrough aria-hidden="true" />
				</Button>
			</Tooltip>
			<Tooltip content={t("ui.canvas.wysiwyg_markdown_editor.insert_link")}>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={t("ui.canvas.wysiwyg_markdown_editor.insert_link")}
					aria-pressed={isLink}
					onClick={onInsertLink}
					className={cn(isLink && ACTIVE_BUBBLE_CLASS)}
				>
					<Link aria-hidden="true" />
				</Button>
			</Tooltip>

			{hasTrailingActions && (
				<>
					<span
						aria-hidden="true"
						className="mx-0.5 h-4 w-px shrink-0 bg-hairline"
					/>
					{canEdit && (
						<Tooltip
							content={t(
								"ui.common.actions.text_selection_controls.ask_for_an_edit",
							)}
						>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t(
									"ui.common.actions.text_selection_controls.ask_for_an_edit",
								)}
								onClick={handleEdit}
							>
								<Sparkles aria-hidden="true" />
							</Button>
						</Tooltip>
					)}
					{canRefer && (
						<Tooltip
							content={t(
								"ui.common.actions.text_selection_controls.refer_to_this_from_file",
							)}
						>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t(
									"ui.common.actions.text_selection_controls.refer_to_this_from_file",
								)}
								onClick={handleRefer}
							>
								<Reply aria-hidden="true" />
							</Button>
						</Tooltip>
					)}
					{showCopy && (
						<Tooltip
							content={t("ui.common.actions.text_selection_controls.copy")}
						>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("ui.common.actions.text_selection_controls.copy")}
								onClick={handleCopy}
							>
								<Copy aria-hidden="true" />
							</Button>
						</Tooltip>
					)}
					{canSpeak && <SpeakButton control={speechControl} />}
					{linkUrl && (
						<Tooltip
							content={t(
								"ui.common.actions.text_selection_controls.open_in_browser",
							)}
						>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t(
									"ui.common.actions.text_selection_controls.open_in_browser",
								)}
								onClick={handleOpenInBrowser}
							>
								<ExternalLink aria-hidden="true" />
							</Button>
						</Tooltip>
					)}
				</>
			)}
		</FloatingToolbar>
	);
};
