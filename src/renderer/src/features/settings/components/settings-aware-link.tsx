import { forwardRef } from "react";
import { Link, type LinkProps } from "react-router-dom";
import { openSettings } from "../settings-dialog-store";
import { isSettingsHref, parseSettingsHref } from "../settings-target";

/**
 * A drop-in `Link` that opens the settings dialog for a `/settings…` target.
 *
 * WHY. Several surfaces render settings links as router `Link`s whose `to`
 * comes from shared builders (provider-error guidance, the Radient account
 * route, the hub sign-in href) - and their tests pin those strings. Settings
 * is a dialog now, so following such a link would push `/settings` and leave
 * the URL shim to undo it (one dead Back press). This component keeps the
 * string and the markup (it still renders a real `<a href>` for the hash, so
 * it reads and focuses as a link) but intercepts a plain activation and calls
 * `openSettings` instead. Any other target behaves exactly as `Link`.
 *
 * Modified clicks (Cmd/Ctrl/Shift/Alt, middle button) are left to `Link`: the
 * app has no second window to open a route in, and `Link` ignores them too.
 */
export const SettingsAwareLink = forwardRef<HTMLAnchorElement, LinkProps>(
	({ to, onClick, ...props }, ref) => (
		<Link
			ref={ref}
			to={to}
			onClick={(event) => {
				onClick?.(event);
				if (event.defaultPrevented) return;
				if (typeof to !== "string" || !isSettingsHref(to)) return;
				if (
					event.button !== 0 ||
					event.metaKey ||
					event.ctrlKey ||
					event.shiftKey ||
					event.altKey
				) {
					return;
				}
				event.preventDefault();
				openSettings(parseSettingsHref(to));
			}}
			{...props}
		/>
	),
);
SettingsAwareLink.displayName = "SettingsAwareLink";
