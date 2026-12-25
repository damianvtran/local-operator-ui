/**
 * The subtle export cluster every inline data visual carries in its top-right
 * corner: revealed on hover and focus-within (and always on touch, where hover
 * does not exist), never shifting layout and never lifting — hover is a
 * colour step per the design contract.
 *
 * WHY SHARED. Charts (PNG image + Markdown data) and tables (Markdown, CSV,
 * JSON) expose the same affordance and the same feedback convention as the
 * shared `CopyButton`: the icon steps to a check for two seconds on success,
 * and a failure raises the app's error toast instead of silently copying
 * nothing.
 */
import { Button, Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { showErrorToast } from "@shared/utils/toast-manager";
import { Check, type LucideIcon } from "lucide-react";
import { type CSSProperties, type Ref, useEffect, useState } from "react";

export type InlineVisualAction = {
	id: string;
	/** Accessible name and tooltip text (already localized). */
	label: string;
	icon: LucideIcon;
	run: () => Promise<void> | void;
	/** Toast text when `run` rejects; falls back to the shared copy failure. */
	failureMessage?: string;
	/** "none" skips the success check (for state-changing controls, not copies). */
	feedback?: "check" | "none";
};

/** A stateful toolbar control (e.g. the table search toggle), not a copy action. */
export type InlineVisualToggle = {
	id: string;
	label: string;
	icon: LucideIcon;
	pressed: boolean;
	onToggle: () => void;
	/** Optional handle for callers that restore focus to the toggle (r1). */
	buttonRef?: Ref<HTMLButtonElement>;
};

/* `icon-sm` buttons are 28px square; the strip adds 2px padding and a 2px gap
   between controls. Captions reserve this width so a long title never sits
   under the hover toolbar (design review D6). */
const TOOLBAR_CONTROL = 28;
const TOOLBAR_GAP = 2;
const TOOLBAR_PADDING = 2;
/** The strip's own height: one 28px control row inside 2px of padding. */
export const TOOLBAR_HEIGHT = TOOLBAR_CONTROL + TOOLBAR_PADDING * 2;

/** Width in px the toolbar strip covers for `count` controls (0 when empty). */
export function inlineToolbarWidth(count: number): number {
	if (count <= 0) return 0;
	return (
		count * TOOLBAR_CONTROL + (count - 1) * TOOLBAR_GAP + TOOLBAR_PADDING * 2
	);
}

/**
 * Narrowest caption text column (px) that still reads as a title beside the
 * hover toolbar. Below it the caption leaves the toolbar's top line instead:
 * in the 172px Compact view a 122px caption reserved all 122px for the strip,
 * rendered its title one glyph per line and still sat under the controls
 * (design re-check D6).
 */
export const CAPTION_MIN_TEXT = 128;

/**
 * How a figure caption clears the hover toolbar that shares its top line.
 *
 * A caption wide enough for both reserves the strip's real width inline-end,
 * so no glyph ever sits under the controls. When that reserve would leave
 * less than `CAPTION_MIN_TEXT` for the title, the inline reserve is dropped
 * and the caption starts below `TOOLBAR_HEIGHT` instead: the title keeps the
 * caption's full width and the strip keeps its own band. A caption not yet
 * measured (`captionWidth` 0: server render, first paint) keeps the inline
 * reserve, the layout every figure starts from.
 */
export function captionClearance(
	reserve: number,
	captionWidth: number,
): CSSProperties {
	if (reserve <= 0) return {};
	if (captionWidth > 0 && captionWidth - reserve < CAPTION_MIN_TEXT)
		return { paddingBlockStart: TOOLBAR_HEIGHT };
	return { paddingInlineEnd: reserve };
}

export function InlineVisualToolbar({
	actions,
	toggles = [],
	className,
}: {
	actions: readonly InlineVisualAction[];
	toggles?: readonly InlineVisualToggle[];
	className?: string;
}) {
	useI18nLocale();
	const [copied, setCopied] = useState<string | null>(null);
	useEffect(() => {
		if (!copied) return undefined;
		const timer = setTimeout(() => setCopied(null), 2000);
		return () => clearTimeout(timer);
	}, [copied]);
	return (
		<div
			data-lo-visual-toolbar=""
			className={cn(
				"pointer-events-none absolute end-0 top-0 z-10 flex items-center gap-0.5 rounded-sm bg-canvas/90 p-0.5 opacity-0 transition-opacity duration-[120ms] motion-reduce:transition-none",
				"focus-within:pointer-events-auto focus-within:opacity-100 group-hover/inline:pointer-events-auto group-hover/inline:opacity-100 group-focus-within/inline:pointer-events-auto group-focus-within/inline:opacity-100",
				"[@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
				className,
			)}
		>
			{toggles.map((toggle) => {
				const Icon = toggle.icon;
				/* Pressed takes the SAME measured mix as the session voice toggle
				   (`MIXED_FILLS` "voice toggle (pressed)"): a plain accent-wash fill
				   measured 1.06:1 (dark) / 1.01:1 (light) against the canvas and is
				   also the ghost variant's hover, so pressed and hovered-off looked
				   alike (design review D4). The accent glyph on the mix holds the 3:1
				   non-text floor in every palette; the hovered-pressed rung steps
				   further toward accent with `ink`. */
				return (
					<Tooltip key={toggle.id} content={toggle.label}>
						<Button
							ref={toggle.buttonRef}
							type="button"
							variant="ghost"
							size="icon-sm"
							data-lo-visual-toggle={toggle.id}
							aria-label={toggle.label}
							aria-pressed={toggle.pressed}
							className={cn(
								"aria-pressed:bg-[color-mix(in_oklab,var(--color-accent-wash)_80%,var(--color-accent))] aria-pressed:text-accent",
								"aria-pressed:hover:bg-[color-mix(in_oklab,var(--color-accent-wash)_70%,var(--color-accent))] aria-pressed:hover:text-ink",
							)}
							onClick={toggle.onToggle}
						>
							<Icon aria-hidden="true" />
						</Button>
					</Tooltip>
				);
			})}
			{actions.map((action) => {
				const Icon = action.icon;
				const isCopied = copied === action.id;
				return (
					<Tooltip
						key={action.id}
						content={isCopied ? t("ui.common.actions.copied") : action.label}
					>
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							data-lo-visual-action={action.id}
							aria-label={
								isCopied ? t("ui.common.actions.copied") : action.label
							}
							onClick={async () => {
								try {
									await action.run();
									if (action.feedback !== "none") setCopied(action.id);
								} catch {
									showErrorToast(
										action.failureMessage ?? t("ui.common.actions.copy_failed"),
									);
								}
							}}
						>
							{isCopied ? (
								<Check aria-hidden="true" />
							) : (
								<Icon aria-hidden="true" />
							)}
						</Button>
					</Tooltip>
				);
			})}
		</div>
	);
}
