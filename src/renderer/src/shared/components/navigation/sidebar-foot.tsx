import { useGuardWaitingCount } from "@features/guard/guard-hooks";
import { guardSettingsRoute } from "@features/guard/guard-prompt-model";
import { PhoneAccessOffer } from "@features/providers/phone-access-offer";
import { UpdateFootIcon } from "@shared/components/common/update-foot-icon";
import { SIDEBAR_INSET } from "@shared/components/navigation/sidebar-inset";
import { UserProfileSidebar } from "@shared/components/navigation/user-profile-sidebar";
import { AttentionBadge } from "@shared/components/ui/attention-badge";
import { BrowserSafeTooltip } from "@shared/components/ui/browser-safe-tooltip";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { Settings } from "lucide-react";
import type { FC } from "react";
import {
	openSettings,
	useSettingsDialogStore,
} from "../../../features/settings/settings-dialog-store";
import { parseSettingsHref } from "../../../features/settings/settings-target";

/*
 * The docked sidebar's foot, in its own module so a route that takes over the
 * left column (Team Bridge) can draw the same foot without importing the whole
 * navigation - see `left-sidebar-host.tsx`.
 */

/*
 * The two affordances Settings keeps, and the reason it left the destination
 * group: it is a dialog the user opens over their work and then closes, so a
 * permanent row spent a destination's width on it while the account row in
 * the same foot already opens onto the same place. The gear is the one press;
 * the account menu is the one that also carries Sign out. The tour's
 * `navigate-settings` step attaches to this button, which is why it carries
 * the tag rather than the menu item.
 *
 * A COMPONENT RATHER THAN A LOCAL ELEMENT so the route-owned column (Team
 * Bridge, `team-bridge-route-column.tsx`) draws the same foot: the swap reads as
 * "the same column showing other content" only if the account row and the gear
 * are the same controls in the same place, and a second copy would drift.
 */
export const SettingsGear: FC = () => {
	/*
	 * The gear OPENS the settings dialog over the current view; it never closes
	 * it, because while the dialog is up the gear sits under the modal scrim and
	 * cannot be pressed (the route era's "press again to close" and its
	 * `aria-current` reading are gone with the route). `aria-expanded` reports
	 * the dialog it controls.
	 */
	const isOpen = useSettingsDialogStore((state) => state.open);
	const guardWaiting = useGuardWaitingCount();
	const settingsTarget = guardSettingsRoute(guardWaiting);
	return (
		<BrowserSafeTooltip
			content={t("ui.shell.sidebar_navigation.settings")}
			side="top"
		>
			<button
				type="button"
				data-tour-tag="nav-item-settings"
				onClick={() => openSettings(parseSettingsHref(settingsTarget))}
				aria-haspopup="dialog"
				aria-expanded={isOpen}
				aria-label={t("ui.shell.sidebar_navigation.settings")}
				className={cn(
					"flex size-8 shrink-0 items-center justify-center rounded-sm text-ink-muted",
					"transition-colors duration-fast ease-out-quart",
					"hover:bg-row-hover hover:text-ink",
					"relative",
					isOpen && "text-ink",
				)}
			>
				<Settings size={16} aria-hidden="true" />
				{guardWaiting > 0 ? (
					<>
						<span className="pointer-events-none absolute -top-1 -end-1.5 flex">
							<AttentionBadge
								count={guardWaiting}
								placement="corner"
								aria-hidden="true"
								data-testid="guard-gear-mark"
							/>
						</span>
						<span className="sr-only">
							{t("ui.guard.badge_waiting_aria", { count: guardWaiting })}
						</span>
					</>
				) : null}
			</button>
		</BrowserSafeTooltip>
	);
};

export const SidebarFoot: FC = () => (
	<>
		{/*
		 * The first-sign-in phone access offer (spec v2 §4.1): above the account
		 * row it is about, in-app and non-modal. Renders nothing unless the
		 * backend, the account and this machine's setup state all say to offer.
		 */}
		<PhoneAccessOffer />
		<SidebarFootRow />
	</>
);

const SidebarFootRow: FC = () => (
	<div
		className={cn(
			"flex min-h-10 shrink-0 items-center justify-between gap-1 pb-2",
			SIDEBAR_INSET,
		)}
	>
		<UserProfileSidebar expanded />
		{/*
		 * THE CLUSTER, AND WHY IT IS ONE CHILD (design consult §3.1): three
		 * children under `justify-between` would spread the row - the icon
		 * would float to the middle - so the icon and the gear are wrapped in
		 * one `flex items-center gap-1` div and the row keeps its two-child
		 * shape. The icon sits immediately left of the gear at the row's own
		 * 4px step (the measured slot), and the gear stays the row's last stop.
		 */}
		<div className="flex items-center gap-1">
			<UpdateFootIcon />
			<SettingsGear />
		</div>
	</div>
);
