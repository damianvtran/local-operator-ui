/**
 * The Settings dialog's close button, pinned to the dialog's top inline-end
 * corner.
 *
 * WHY IT IS NOT RADIX'S BUILT-IN CLOSE. `DialogContent`'s own button is a
 * generic "Close" with no shortcut hint; this one keeps the route-era tooltip
 * ("Close (Esc)") and its `aria-keyshortcuts`, and the dialog passes
 * `showClose={false}` so there is exactly one.
 *
 * WHY IT TAKES `onClose` RATHER THAN READING A HOOK. The dialog owns the one
 * close action (`closeSettings` on the store); Escape and an outside click go
 * through Radix's `onOpenChange`, which calls the same action, so the three
 * exits cannot drift apart.
 *
 * WHY IT IS ABSOLUTE. It sits over the content column's top corner and must
 * not scroll away with a long panel, so it is pinned to the dialog (the
 * `DialogContent` is `fixed`, which makes it the containing block), 16px in on
 * both axes. RTL is free: the offset is `end-4` and the X glyph is symmetric.
 * It is present in every state (loading, error, empty), so the way out never
 * moves when the config arrives (route era, round 1: D2).
 *
 * WHY THE WRAPPER CARRIES `bg-canvas`. The button floats over the content
 * scroller, so a long panel scrolled under it put the X 8px from a chip with
 * nothing between them (design review round 1, D7). The wrapper paints the
 * dialog's own ground under the glyph; the button's hover wash then layers
 * on top of that ground rather than on whatever scrolled beneath.
 */
import { BrowserSafeTooltip } from "@shared/components/ui/browser-safe-tooltip";
import { t } from "@shared/i18n";
import { X } from "lucide-react";
import type { FC } from "react";

export const SettingsCloseButton: FC<{ onClose: () => void }> = ({
	onClose,
}) => (
	<div className="pointer-events-none absolute end-4 top-4 z-10 rounded-sm bg-canvas">
		<BrowserSafeTooltip
			content={t(
				"ui.settings.navigation.settings_page.close_settings_shortcut",
			)}
			side="left"
			align="end"
		>
			<button
				type="button"
				data-settings-close=""
				onClick={onClose}
				aria-label={t("ui.settings.navigation.settings_page.close_settings")}
				aria-keyshortcuts="Escape"
				className="pointer-events-auto flex size-8 items-center justify-center rounded-sm text-ink-muted transition-colors duration-fast ease-out-quart hover:bg-row-hover hover:text-ink"
			>
				<X size={16} aria-hidden="true" />
			</button>
		</BrowserSafeTooltip>
	</div>
);
