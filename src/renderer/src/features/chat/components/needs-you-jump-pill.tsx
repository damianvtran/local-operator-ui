import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { ArrowUp } from "lucide-react";
import type { MouseEvent as ReactMouseEvent } from "react";

export interface NeedsYouFoldGeometry {
	needsYouShown: boolean;
	needsYouCount: number;
	scrollTop: number;
	scrollerTop: number;
	sectionBottom: number;
	stickyHeaderHeight: number;
}

/**
 * Whether the `Needs you` section has scrolled completely above the sidebar's
 * sticky header band so the scroll-up jump indicator should appear.
 *
 * Returns `false` when `Needs you` is hidden or empty, while the scroller is at
 * rest (`scrollTop <= 0`), or while any part of the section remains visible
 * below the sticky header band (including when `Needs you` sits below the fold).
 */
export function isNeedsYouAboveFold({
	needsYouShown,
	needsYouCount,
	scrollTop,
	scrollerTop,
	sectionBottom,
	stickyHeaderHeight,
}: NeedsYouFoldGeometry): boolean {
	if (!needsYouShown || needsYouCount <= 0) return false;
	if (
		!Number.isFinite(scrollTop) ||
		!Number.isFinite(scrollerTop) ||
		!Number.isFinite(sectionBottom) ||
		!Number.isFinite(stickyHeaderHeight)
	) {
		return false;
	}
	if (!(scrollTop > 0)) return false;
	return sectionBottom <= scrollerTop + stickyHeaderHeight;
}

/**
 * Subtle accent-tinted floating scroll-up pill shown only while `Needs you`
 * has actionable items scrolled above the sidebar sticky header band.
 *
 * Lives in its own module so `data-lo-floating=""` stays cleanly isolated from
 * unrelated controls inside `chat-sidebar.tsx` (`floating-surface-no-border`
 * O-8 / O-9b). Unmounted when not above the fold so it adds zero footprint,
 * tab stop, or pointer interception at rest.
 */
export function NeedsYouJumpPill({
	count,
	onClick,
}: {
	count: number;
	onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}) {
	useI18nLocale();
	return (
		<div className="pointer-events-none absolute inset-x-2 top-7 z-30 flex justify-center">
			<button
				type="button"
				data-sidebar-needs-you-jump=""
				data-lo-floating=""
				className="lo-needs-you-jump pointer-events-auto inline-flex h-7 max-w-full cursor-pointer items-center gap-1 rounded-full px-2.5 font-medium text-meta shadow-overlay transition-colors duration-fast ease-out-quart focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
				aria-label={t("ui.chat.sidebar.needs_you_jump", { count })}
				onClick={onClick}
			>
				<ArrowUp aria-hidden="true" className="size-3 shrink-0 text-accent" />
				<span className="truncate">
					{t("ui.chat.sidebar_view.section.needs_you")}
				</span>
			</button>
		</div>
	);
}
