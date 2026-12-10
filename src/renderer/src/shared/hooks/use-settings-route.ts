import { useEffect, useRef } from "react";
import { type Location, useLocation, useNavigate } from "react-router-dom";
/**
 * The `/settings` and legacy `/plugins` URLs, kept only as a SHIM onto the dialog.
 *
 * Settings is a dialog over the current view now (`SettingsDialog`, opened
 * through `useSettingsDialogStore`), and every in-app entry point opens it
 * through the store, so the router never sees `/settings` from inside the app
 * (`scripts/settings-entry-points.test.mjs` pins that). The URL still arrives
 * from outside the app's own code: a persisted `#/settings…` hash on a cold
 * launch, a story, a capture rig (`renderer-driver.mjs`, `capture-evidence.mjs`)
 * or a call site a future change forgets to migrate. Deleting the route would
 * drop those on the `*` catch-all and Settings would never open.
 *
 * So the shell renders its routes over a BACKGROUND location:
 *
 *  - off a dialog URL, the background IS the real location;
 *  - on a dialog URL, it is the last location that was not Settings (a cold
 *    launch has none and falls back to `/chat`, the route `/` redirects to).
 *
 * and an effect turns the hit into `openSettings(parseSettingsHref(search))`
 * plus a `replace` back to the background, so the URL never stays on
 * `/settings` for more than one commit.
 *
 * WHY THE SHELL MUST ALWAYS PASS A LOCATION TO `useRoutes`. React Router adds
 * its `LocationContext.Provider` wrapper only when `useRoutes` gets a location
 * argument (`react-router/dist/index.js`, `if (locationArg && renderedMatches)`),
 * so switching between "no argument" and "an argument" changes the element
 * tree's shape and REMOUNTS the operator's current view - the exact thing this
 * change exists to prevent. `app.tsx` therefore always passes the background,
 * including when it is the real location (`settings-url-bridge.test.mjs`).
 *
 * WHY THE RESIDUAL HISTORY ENTRY IS ACCEPTED. A push to `/settings` replaced by
 * `A` leaves `[…, A, A]`, so one Back press is a no-op after a shim hit. That
 * is tolerable only because no in-app site pushes `/settings` any more;
 * `navigate(-1)` is rejected because it is wrong whenever the entry into
 * `/settings` was itself a `replace`.
 */
import { openSettings } from "../../features/settings/settings-dialog-store";
import {
	isSettingsHref,
	parseSettingsHref,
} from "../../features/settings/settings-target";

/** The old Settings route's path. */
export const SETTINGS_PATH = "/settings";

/** Where a cold `/settings` hit lands underneath the dialog. */
export const SETTINGS_CLOSE_FALLBACK = "/chat";

/** True only for exact Settings/Plugins compatibility paths. */
export function isSettingsPath(pathname: string): boolean {
	return isSettingsHref(pathname);
}

/** The cold-launch background: `/chat`, with no state. */
export const COLD_BACKGROUND: Location = {
	pathname: SETTINGS_CLOSE_FALLBACK,
	search: "",
	hash: "",
	state: null,
	key: "settings-cold",
};

/**
 * One step of the bridge, pure for `node:test`: the background to render and
 * the outside location to remember.
 */
export function nextSettingsBackground(
	lastOutside: Location | null,
	location: Location,
): { background: Location; lastOutside: Location | null } {
	if (isSettingsPath(location.pathname)) {
		return { background: lastOutside ?? COLD_BACKGROUND, lastOutside };
	}
	return { background: location, lastOutside: location };
}

/**
 * The shell's background location, and the shim that turns a `/settings` hit
 * into the dialog. Call once, in `App`, and render routes over the result.
 */
export function useSettingsUrlBridge(): Location {
	const location = useLocation();
	const navigate = useNavigate();
	const lastOutsideRef = useRef<Location | null>(null);
	const { background, lastOutside } = nextSettingsBackground(
		lastOutsideRef.current,
		location,
	);
	// Recorded during render on purpose: the background must be right in the
	// SAME commit that first sees `/settings`, before any effect has run.
	lastOutsideRef.current = lastOutside;
	const onSettings = isSettingsPath(location.pathname);
	// biome-ignore lint/correctness/useExhaustiveDependencies: one hit per history entry (`location.key`); `background` is that entry's own answer.
	useEffect(() => {
		if (!onSettings) return;
		openSettings(parseSettingsHref(`${location.pathname}${location.search}`));
		navigate(
			{
				pathname: background.pathname,
				search: background.search,
				hash: background.hash,
			},
			{ replace: true, state: background.state },
		);
	}, [onSettings, location.key]);
	return background;
}
