import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import type { FC } from "react";

export type TextType = "paragraph" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6";

type TextStyleDropdownProps = {
	currentTextType: TextType;
	onTextTypeChange: (type: TextType) => void;
	/** Notifies the host when the menu opens/closes so contentEditable selection can be snapshotted before focus moves to the portal. */
	onOpenChange?: (open: boolean) => void;
	/** Tighter horizontal measure for the floating selection bubble. */
	compact?: boolean;
};

const TEXT_TYPES = (): { value: TextType; label: string }[] => [
	{ value: "paragraph", label: t("ui.canvas.text_style_dropdown.paragraph") },
	{ value: "h1", label: t("ui.canvas.text_style_dropdown.heading_1") },
	{ value: "h2", label: t("ui.canvas.text_style_dropdown.heading_2") },
	{ value: "h3", label: t("ui.canvas.text_style_dropdown.heading_3") },
	{ value: "h4", label: t("ui.canvas.text_style_dropdown.heading_4") },
	{ value: "h5", label: t("ui.canvas.text_style_dropdown.heading_5") },
	{ value: "h6", label: t("ui.canvas.text_style_dropdown.heading_6") },
];

/**
 * Block-type picker for the WYSIWYG editor toolbar and selection bubble.
 *
 * Uses a borderless ghost trigger aligned to the `h-7` icon buttons so the
 * toolbar reads as one quiet editorial strip rather than a form field wedged
 * beside ghost icon buttons.
 */
export const TextStyleDropdown: FC<TextStyleDropdownProps> = ({
	currentTextType,
	onTextTypeChange,
	onOpenChange,
	compact = false,
}) => {
	useI18nLocale();
	return (
		<Select
			value={currentTextType}
			onValueChange={(value) => onTextTypeChange(value as TextType)}
			onOpenChange={onOpenChange}
		>
			<SelectTrigger
				selectSize="sm"
				aria-label={t("ui.canvas.text_style_dropdown.text_style")}
				className={cn(
					"h-7 w-auto min-w-0 shrink-0 rounded-sm border-0 bg-transparent font-medium text-ink-muted shadow-none",
					"hover:bg-row-hover hover:text-ink data-[state=open]:bg-row-hover data-[state=open]:text-ink",
					compact
						? "max-w-[96px] gap-0.5 px-1.5 text-meta [&_svg]:size-3.5"
						: "gap-1 px-2 text-body-sm",
				)}
			>
				<SelectValue />
			</SelectTrigger>
			<SelectContent onCloseAutoFocus={(event) => event.preventDefault()}>
				{TEXT_TYPES().map((textType) => (
					<SelectItem key={textType.value} value={textType.value}>
						{textType.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
};
