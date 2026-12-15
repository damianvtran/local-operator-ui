import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Tooltip } from "@shared/components/ui/tooltip";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Bell, Quote, X } from "lucide-react";
import {
	type CSSProperties,
	type DragEvent,
	type FC,
	type MouseEvent,
	useMemo,
} from "react";
import { notificationReplyDisplay } from "../utils/notification-reply";

/**
 * The inline quote chip's visual surface role: identical material to
 * `CREDENTIAL_CHIP_ROLE` (raised `.lo-chip-surface` with no border/outline at
 * rest, no hover lift, and no `bg-*` utility that would override the per-scheme
 * surface fill).
 */
export const QUOTE_CHIP_ROLE = cn(
	"rounded-[3px] lo-chip-surface box-decoration-clone",
);

/** Machine-identity selector for a composer quote chip's remove button. */
export const QUOTE_CHIP_REMOVE_SELECTOR = "[data-quote-chip-remove]";

export type QuoteChipProps = {
	/** Short single-line snippet displayed on the chip face. */
	snippet: string;
	/** Full reply, including the structured snapshot for a notification. */
	fullText: string;
	/**
	 * `"composer"` paints inside the composer's measured overlay plane;
	 * `"inline"` paints in-flow inside a sent user message or aside question;
	 * `"preview"` is a passive excerpt in a non-interactive tooltip.
	 */
	mode: "composer" | "inline" | "preview";
	/**
	 * Host surface tone. `"sunken"` lifts the light-mode chip fill to
	 * `elevated` (via `.lo-chip-surface-on-sunken`) so chips mounted inside
	 * `bg-sunken` hosts such as `/btw`'s `AsideQuestion` keep >= 6.07 ΔE00
	 * step off their ground across every light palette.
	 */
	surface?: "default" | "sunken";
	/** Matches the compact composer/aside type step (`text-body-sm`). */
	small?: boolean;
	/** True in composer mode when the textarea selection spans this chip. */
	selected?: boolean;
	/** Remove callback (composer only; absent on transcript/disabled chips). */
	onClear?: (() => void) | null;
	draggable?: boolean;
	onDragStart?: (event: DragEvent<HTMLSpanElement>) => void;
	onDragEnd?: (event: DragEvent<HTMLSpanElement>) => void;
	onClick?: (event: MouseEvent<HTMLSpanElement>) => void;
	onDoubleClick?: (event: MouseEvent<HTMLSpanElement>) => void;
	className?: string;
	style?: CSSProperties;
};

/**
 * Shared inline quote chip rendered on both the composer overlay and sent
 * transcript messages so quoted text keeps one consistent visual idiom before
 * and after sending.
 */
export const QuoteChip: FC<QuoteChipProps> = ({
	snippet,
	fullText,
	mode,
	surface = "default",
	small = false,
	selected = false,
	onClear,
	draggable,
	onDragStart,
	onDragEnd,
	onClick,
	onDoubleClick,
	className,
	style,
}) => {
	useI18nLocale();
	const notification = useMemo(
		() => notificationReplyDisplay(fullText, mode === "preview"),
		[fullText, mode],
	);
	const Icon = notification ? Bell : Quote;
	const chip = (
		// biome-ignore lint/a11y/useKeyWithClickEvents: keyboard navigation and atomic selection are owned by the underlying composer <textarea> (Arrow/Shift+Arrow/Backspace/Delete); pointer clicks here simply place the textarea caret beside the chip.
		<span
			data-lo-quote-chip={mode}
			data-lo-notification-chip={notification ? mode : undefined}
			draggable={draggable}
			onDragStart={onDragStart}
			onDragEnd={onDragEnd}
			onClick={onClick}
			onDoubleClick={onDoubleClick}
			// Replay masks text, not attributes. A pointer-inert preview has no
			// use for a native tooltip and must not copy a quote into its title.
			title={mode === "preview" || notification ? undefined : fullText}
			style={style}
			className={cn(
				"inline-flex max-w-full items-center gap-1.5 px-2 text-ink",
				QUOTE_CHIP_ROLE,
				notification && USER_CONTENT_CLASS,
				surface === "sunken" && "lo-chip-surface-on-sunken",
				small ? "text-body-sm" : "text-body",
				// 14px * 1.3 = 18.2px inside the 21.7px `text-body` line box yields
				// 3.5px vertical clearance between consecutive wrapped inline chips,
				// and `align-baseline` paired with `self-baseline` on the snippet
				// span aligns the chip's text baseline cleanly with sibling prose.
				mode === "inline" && "align-baseline leading-[1.3]",
				mode === "composer" &&
					selected &&
					"outline-2 outline-accent -outline-offset-1",
				className,
			)}
		>
			<Icon aria-hidden="true" className="size-3.5 shrink-0 text-accent" />
			<span
				dir="auto"
				aria-hidden={mode !== "composer" ? true : undefined}
				className={cn(
					"min-w-0 flex-1 truncate",
					mode === "inline" && "self-baseline",
				)}
			>
				{snippet}
			</span>
			{onClear && (
				<button
					type="button"
					draggable={false}
					data-quote-chip-remove=""
					aria-label={
						notification
							? undefined
							: t("ui.chat.reply.remove_quote", { snippet })
					}
					onMouseDown={(event) => {
						// Keep clear-button clicks isolated from chip drag/click handlers.
						event.stopPropagation();
					}}
					onClick={(event) => {
						event.stopPropagation();
						onClear();
					}}
					className="pointer-events-auto -me-1 flex shrink-0 cursor-pointer items-center rounded-xs p-0.5 text-ink-muted hover:bg-elevated hover:text-ink focus-visible:outline-offset-1! active:bg-surface"
				>
					{notification && (
						<span className="sr-only">
							{t("ui.chat.reply.remove_notification", { snippet })}
						</span>
					)}
					<X aria-hidden="true" className="size-3" />
				</button>
			)}
			{mode !== "composer" && (
				<span className="sr-only select-none">
					{notification
						? t("ui.chat.reply.notification_text", {
								text: mode === "preview" ? snippet : notification.detail,
							})
						: t("ui.chat.reply.quoted_text", {
								text: mode === "preview" ? snippet : fullText,
							})}
				</span>
			)}
		</span>
	);
	if (!notification || mode === "preview") return chip;
	// Replay masks text nodes, not attributes. Never put the report or its
	// links into a native title, and keep the preview bounded for long reports.
	return (
		<Tooltip
			disableHoverableContent
			collisionPadding={8}
			className="max-w-[min(24rem,90vw)]"
			content={
				<span
					dir="auto"
					className={cn(
						"line-clamp-8 whitespace-pre-line [overflow-wrap:anywhere]",
						USER_CONTENT_CLASS,
					)}
				>
					{notification.detail}
				</span>
			}
		>
			{chip}
		</Tooltip>
	);
};
