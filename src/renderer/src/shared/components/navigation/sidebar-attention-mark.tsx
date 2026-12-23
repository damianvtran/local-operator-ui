import {
	type SidebarBadgeStyle,
	sidebarBadgeMark,
} from "@features/chat/sidebar-appearance";
import { AttentionBadge } from "@shared/components/ui";
import { cn } from "@shared/lib/utils";
import type { FC } from "react";

type SidebarAttentionMarkProps = {
	count: number;
	/** Whether any of the count waits on the user to act (see `sidebarBadgeMark`). */
	needsYou: boolean;
	style: SidebarBadgeStyle;
	placement?: "inline" | "corner";
	"data-tour-tag"?: string;
};

/**
 * THE ONE PLACE A SIDEBAR DESTINATION'S COUNT BECOMES A MARK.
 *
 * `count` (the default) is the shared `AttentionBadge` with the props the sidebar
 * always passed it, so the markup is byte-for-byte what shipped. `dot` and the
 * needs-you dot of `off` are a bare accent dot: the same `accent` role the pill is
 * filled with, so every palette's rail-ground contrast for the pill carries over.
 * The dot is decorative; the control's own accessible name (`rowName`) still states
 * the number, and the tour handle stays on the mark so `nav-*-badge` still finds it.
 */
export const SidebarAttentionMark: FC<SidebarAttentionMarkProps> = ({
	count,
	needsYou,
	style,
	placement,
	"data-tour-tag": tourTag,
}) => {
	const mark = sidebarBadgeMark(style, count, needsYou);
	if (mark === null) return null;
	if (mark === "dot") {
		return (
			<span
				aria-hidden="true"
				data-attention-dot=""
				data-tour-tag={tourTag}
				className={cn(
					"inline-block shrink-0 rounded-full bg-accent",
					placement === "corner" ? "size-2.5" : "size-2",
				)}
			/>
		);
	}
	return (
		<AttentionBadge
			count={count}
			placement={placement}
			data-tour-tag={tourTag}
		/>
	);
};
