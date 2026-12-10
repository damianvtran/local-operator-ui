import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	Code,
	Heading1,
	Heading2,
	Heading3,
	Image,
	List,
	ListOrdered,
	type LucideIcon,
	Minus,
	Quote,
	SquareCheckBig,
	Table,
} from "lucide-react";
import type { FC } from "react";
import { useEffect, useRef } from "react";

export type SlashCommandId =
	| "h1"
	| "h2"
	| "h3"
	| "bullet"
	| "ordered"
	| "checklist"
	| "quote"
	| "code"
	| "table"
	| "divider"
	| "image";

export type SlashCommandItem = {
	id: SlashCommandId;
	label: string;
	/** Non-localized markdown syntax cue shown at the trailing edge of each row. */
	hint: string;
	Icon: LucideIcon;
};

export function getSlashCommands(): SlashCommandItem[] {
	return [
		{
			id: "h1",
			label: t("ui.canvas.text_style_dropdown.heading_1"),
			hint: "#", // i18n: ignore Markdown syntax token
			Icon: Heading1,
		},
		{
			id: "h2",
			label: t("ui.canvas.text_style_dropdown.heading_2"),
			hint: "##", // i18n: ignore Markdown syntax token
			Icon: Heading2,
		},
		{
			id: "h3",
			label: t("ui.canvas.text_style_dropdown.heading_3"),
			hint: "###", // i18n: ignore Markdown syntax token
			Icon: Heading3,
		},
		{
			id: "bullet",
			label: t("ui.canvas.wysiwyg_markdown_editor.bullet_list"),
			hint: "-", // i18n: ignore Markdown syntax token
			Icon: List,
		},
		{
			id: "ordered",
			label: t("ui.canvas.wysiwyg_markdown_editor.numbered_list"),
			hint: "1.", // i18n: ignore Markdown syntax token
			Icon: ListOrdered,
		},
		{
			id: "checklist",
			label: t("ui.canvas.wysiwyg_markdown_editor.checklist"),
			hint: "[]", // i18n: ignore Markdown syntax token
			Icon: SquareCheckBig,
		},
		{
			id: "quote",
			label: t("ui.canvas.wysiwyg_markdown_editor.quote"),
			hint: ">", // i18n: ignore Markdown syntax token
			Icon: Quote,
		},
		{
			id: "code",
			label: t("ui.canvas.wysiwyg_markdown_editor.code_block"),
			hint: "```", // i18n: ignore Markdown syntax token
			Icon: Code,
		},
		{
			id: "table",
			label: t("ui.canvas.wysiwyg_markdown_editor.insert_table"),
			hint: "|", // i18n: ignore Markdown syntax token
			Icon: Table,
		},
		{
			id: "divider",
			label: t("ui.canvas.wysiwyg_markdown_editor.divider"),
			hint: "---", // i18n: ignore Markdown syntax token
			Icon: Minus,
		},
		{
			id: "image",
			label: t("ui.canvas.wysiwyg_markdown_editor.insert_image"),
			hint: "![]", // i18n: ignore Markdown syntax token
			Icon: Image,
		},
	];
}

export function filterSlashCommands(
	commands: readonly SlashCommandItem[],
	query: string,
): SlashCommandItem[] {
	const needle = query.trim().toLowerCase();
	if (!needle) return [...commands];
	return commands.filter(
		(item) =>
			item.label.toLowerCase().includes(needle) ||
			item.id.includes(needle) ||
			item.hint.includes(needle),
	);
}

export const SLASH_MENU_MAX_HEIGHT_PX = 368;
const SLASH_MENU_ROW_HEIGHT_PX = 32;
const SLASH_MENU_CHROME_PADDING_PX = 12;

/**
 * Predicts the menu's rendered height for above/below placement so flip
 * thresholds stay aligned with the real listbox box across filtered queries.
 */
export function estimateSlashMenuHeight(
	itemCount: number,
	viewportHeight = 800,
): number {
	const raw =
		itemCount > 0
			? itemCount * SLASH_MENU_ROW_HEIGHT_PX + SLASH_MENU_CHROME_PADDING_PX
			: 48;
	const viewportCap =
		viewportHeight > 0
			? Math.max(160, Math.floor(viewportHeight * 0.5))
			: SLASH_MENU_MAX_HEIGHT_PX;
	return Math.min(raw, SLASH_MENU_MAX_HEIGHT_PX, viewportCap);
}

/** Deterministic DOM id for `aria-activedescendant` wiring on the editor root. */
export function slashOptionId(listboxId: string, id: SlashCommandId): string {
	return `${listboxId}-${id}`;
}

type SlashCommandMenuProps = {
	listboxId: string;
	items: readonly SlashCommandItem[];
	activeIndex: number;
	position: { top: number; left: number; placement: "above" | "below" };
	onActiveIndexChange: (index: number) => void;
	onSelect: (id: SlashCommandId) => void;
};

/**
 * Floating `/` command palette for inserting markdown blocks without leaving
 * the keyboard.
 *
 * Mounted outside `[data-undo-scope="true"]` so opening, filtering, and arrowing
 * through items never registers DOM mutations on the editor's undo stack.
 * Follows the borderless floating surface and Window Glass overlay contracts
 * (`bg-elevated shadow-overlay` with `data-lo-floating=""`,
 * `data-glass-overlay=""`, and `data-titlebar-no-drag=""`).
 */
export const SlashCommandMenu: FC<SlashCommandMenuProps> = ({
	listboxId,
	items,
	activeIndex,
	position,
	onActiveIndexChange,
	onSelect,
}) => {
	useI18nLocale();
	const listRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const activeEl = listRef.current?.querySelector<HTMLElement>(
			`[data-slash-index="${activeIndex}"]`,
		);
		if (typeof activeEl?.scrollIntoView === "function") {
			activeEl.scrollIntoView({ block: "nearest" });
		}
	}, [activeIndex]);

	return (
		/* biome-ignore lint/a11y/useFocusableInteractive: focus stays in the editor textbox; the listbox is announced through aria-activedescendant. */
		<div
			id={listboxId}
			data-lo-floating=""
			data-glass-overlay=""
			data-titlebar-no-drag=""
			data-lo-slash-menu=""
			// biome-ignore lint/a11y/useSemanticElements: floating `/` command palette cannot use a native <select>.
			role="listbox"
			aria-label={t("ui.chat.pickers.slash.region_label")}
			onMouseDown={(event) => event.preventDefault()}
			className={cn(
				"absolute z-30 w-56 rounded-md bg-elevated p-1 shadow-overlay",
			)}
			style={{
				top: position.top,
				left: position.left,
				transform:
					position.placement === "above"
						? "translateY(calc(-100% - 6px))"
						: "translateY(6px)",
			}}
		>
			<div
				ref={listRef}
				data-lo-pane-edge-cues=""
				className="max-h-[min(23rem,50vh)] overflow-y-auto"
			>
				{items.length === 0 ? (
					<p className="px-2.5 py-2 text-body-sm text-ink-dim">
						{t("ui.common.forms.searchable_select.no_matches")}
					</p>
				) : (
					items.map((item, index) => {
						const active = index === activeIndex;
						const Icon = item.Icon;
						return (
							<button
								key={item.id}
								id={slashOptionId(listboxId, item.id)}
								type="button"
								// biome-ignore lint/a11y/useSemanticElements: custom command option with icon and hint cannot use native <option>.
								role="option"
								tabIndex={-1}
								aria-selected={active}
								data-slash-index={index}
								data-slash-command={item.id}
								onMouseEnter={() => onActiveIndexChange(index)}
								onClick={() => onSelect(item.id)}
								className={cn(
									"flex w-full items-center gap-2.5 rounded-sm px-2.5 py-1.5 text-start text-body-sm transition-colors duration-fast",
									active
										? "bg-accent-wash text-ink"
										: "text-ink-muted hover:bg-row-hover hover:text-ink",
								)}
							>
								<Icon
									aria-hidden
									className={cn(
										"size-4 shrink-0",
										active ? "text-accent" : "text-ink-dim",
									)}
								/>
								<span className="min-w-0 flex-1 truncate">{item.label}</span>
								<span
									aria-hidden="true"
									className="shrink-0 font-mono text-meta text-ink-dim"
								>
									{item.hint}
								</span>
							</button>
						);
					})
				)}
			</div>
		</div>
	);
};
