import { InlineProviderLoginHostProvider } from "@features/chat/canonical/inline-provider-login-host-context";
import { LazyInlineProviderLoginHost } from "@features/chat/canonical/inline-provider-login-host-lazy";
import { UndoToasts } from "@features/chat/components/undo-toasts";
import { LazyBackdropDialog } from "@features/settings/components/backdrop-dialog-lazy";
import { BackdropEditorContext } from "@features/settings/components/backdrop-editor-context";
import {
	applyGlassFacts,
	subscribeGlassPaint,
} from "@shared/hooks/use-window-glass";
import { QueryClientProvider } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";
import posthog from "posthog-js";
import React from "react";
import ReactDOM from "react-dom/client";
import { HashRouter } from "react-router-dom";
import { ThemedToastContainer } from "./shared/components/common";
import { DesktopNavigationRouter } from "./shared/components/navigation/desktop-navigation-router";
import "@assets/fonts/fonts.css";
import "@renderer/styles/index.css";
import {
	bridgeAppVersion,
	registerAppVersion,
} from "@shared/analytics/app-version";
import { registerProductEventClient } from "@shared/analytics/product-events";
import {
	type TelemetryClient,
	bootTelemetry,
	buildPosthogOptions,
	createTelemetryController,
} from "@shared/analytics/telemetry-controller";
import { config } from "@shared/config";
import { LocaleDirectionProvider } from "@shared/i18n/locale-direction";
import { installExternalOpenRefusalToasts } from "@shared/lib/external-open-refusal";
import { installLocalWebLinkRouter } from "@shared/lib/local-web-link";
import { installNotificationSoundPlayer } from "@shared/lib/notification-sound-player";
import { installScrollbarActivity } from "@shared/lib/scrollbar-activity";
import App from "./app";
import { installDevDriver } from "./dev-driver/install";
import { RegistrationToasts } from "./mini-view/registration-toasts";
import { queryClient } from "./shared/api/query-client";
import { ErrorBoundary } from "./shared/components/common/error-boundary";
import { GlobalScrollbarStyles } from "./shared/components/common/global-scrollbar-styles";
import { restoreLastBackendLanguage } from "./shared/i18n/last-language";
import { AuthProviders } from "./shared/providers/auth";
import { FeatureFlagProvider } from "./shared/providers/feature-flags";
import { installConversationInputSync } from "./shared/store/conversation-input-sync";
import { installRightSlotMemoryFollower } from "./shared/store/right-slot-follower";
import { useUiPreferencesStore } from "./shared/store/ui-preferences-store";
import { appearanceOf, applyAppearance } from "./shared/themes/appearance";
import { applyFontFamilyToDocument } from "./shared/themes/font-family";
import { applyFontScaleToDocument } from "./shared/themes/font-scale";
import { ThemeProvider } from "./shared/themes/theme-provider";
import { isDevelopmentMode } from "./shared/utils/env-utils";

/*
 * THE ANALYTICS CLIENT IS OPT-IN AND LIVE (2026-11-24). Nothing is sent unless
 * the user opted in (Settings → Privacy) AND the launch allows it; the options
 * are the minimum needed to count active users — no session replay, no
 * autocapture, no exception capture, no page titles or in-app routes
 * (`buildPosthogOptions` in `telemetry-controller.ts` says why each is off).
 * `loaded` still stamps `app_version` on every event, before the first one.
 */
const posthogOptions = buildPosthogOptions({
	apiHost: config.VITE_PUBLIC_POSTHOG_HOST,
	loaded: (client) => registerAppVersion(client, bridgeAppVersion()),
});

/*
 * Register the dev driver's verbs, if this launch armed it.
 *
 * At module scope rather than inside the render tree: the driver must be
 * answerable before React has mounted (a scene's first call can arrive while the
 * page is still painting), and it must survive a render error — a driver that
 * exists only when a component mounted cannot report why the app did not mount.
 * A no-op in every normal launch; `docs/agent-driver.md` is the contract.
 */
installDevDriver();

/*
 * THE COMPOSED THEME BEFORE FIRST PAINT. `themes/index.ts` publishes the
 * DEFAULT palette at import, and `ThemeProvider` publishes the user's in a
 * layout effect - before paint, but only once React has rendered the tree. A
 * non-Standard composition (contrast preset or custom accent) used to be
 * reachable only through that effect, and every module-scope paint in between
 * (the splash, the scrollbar styles, anything the main process captures as the
 * first frame) carried the built-in. The preferences store hydrates
 * synchronously from localStorage at import, so the composition is known here:
 * publish it now, the same way the mini-view and the installer publish theirs
 * at module scope. The provider's effect then re-publishes the same id (a
 * no-op write) and owns every later change.
 */
applyAppearance(appearanceOf(useUiPreferencesStore.getState()));
applyFontScaleToDocument(useUiPreferencesStore.getState().fontScale);
applyFontFamilyToDocument(useUiPreferencesStore.getState().fontFamily);

/*
 * THE CHOSEN LANGUAGE BEFORE THE SERVER ANSWERS (fr census, row 2). Until
 * capabilities answer, the locale store holds the device language, so a French
 * reader on an English OS met the offline/booting screens in English. The tag
 * the backend last confirmed is read back here, synchronously, before the first
 * render; the first capabilities answer replaces it (`./shared/i18n/last-language`).
 */
restoreLastBackendLanguage();

/*
 * THE SCROLLBAR FADE'S DOM HALF, installed once for the whole app. Its CSS half
 * is `<GlobalScrollbarStyles />` below, and the pair is deliberately split: the
 * paint keys on an attribute this module writes, so no component has to know
 * anything about activity and a theme switch never re-renders either of them.
 *
 * At module scope rather than in the render tree for the same reason as the
 * driver above: the listeners belong to the document, not to a mounted
 * component, and they must cover the first screen — a render-triggered install
 * would miss a scroll that happens before the effect runs.
 *
 * THE UNINSTALL IS KEPT ON `window` RATHER THAN DISCARDED (review round 1, Min4).
 * A hot reload that REPLACES this module re-runs the line once and the old
 * listeners belong to a document that outlives the module, so without the handle
 * the document accumulates a second set of them. The module cannot see the
 * first set; the global is the only place it can be found from. This is a
 * development-time ring, not a product decision — a launch still installs once,
 * and nothing else reads the key.
 */
declare global {
	interface Window {
		/** The outstanding install, so a hot-reloaded entry can take it back off. */
		__loSbUninstall?: () => void;
		/** The same handle for the refused-link listener below. */
		__loExtRefusalUninstall?: () => void;
		/** The same handle for the notification-sound player below. */
		__loNotificationSoundUninstall?: () => void;
		/** The same handle for the local-web-link click router below. */
		__loLocalWebLinkUninstall?: () => void;
	}
}
window.__loSbUninstall?.();
window.__loSbUninstall = installScrollbarActivity();

/*
 * The draft store's cross-document sync (risk R5): the mini view's document is
 * the second writer of `conversation-input-store`, and this listener is how the
 * two copies converge. Module scope for the same reason `installDevDriver` is:
 * it must outlive every render, and it must exist even if React fails to mount.
 */
installConversationInputSync();

/*
 * THE REFUSED-LINK TOAST'S PUSHED HALF (round-2 R-4): a click that left through
 * the main process's window-open door has no caller to answer, so main pushes
 * the refusal and this listener renders the sentence. Module scope, for the
 * reason the sync above has it - the listener must outlive every render and
 * exist even if React fails to mount - and the uninstall handle is the
 * scrollbar's (a hot reload must not stack a second listener).
 */
window.__loExtRefusalUninstall?.();
window.__loExtRefusalUninstall = installExternalOpenRefusalToasts();

/*
 * Main's notification-sound fallback (Windows/Linux, or a macOS staging
 * failure): main raised the banner silent and sends the sound here. Module
 * scope for the refused-link listener's reasons: it must work even if React
 * fails to mount, and a hot reload must not stack a second listener (which
 * would play every chime twice).
 */
window.__loNotificationSoundUninstall?.();
window.__loNotificationSoundUninstall = installNotificationSoundPlayer();

/*
 * LOCAL WEB LINKS OPEN IN THE APP'S OWN BROWSER (operator report): the OS door
 * keeps refusing loopback/private hosts, so a click on a local preview link is
 * routed here into a user tab in the in-app browser, side by side with chat.
 * ONE document-level listener covers every renderer (transcript anchors, project
 * markdown, team-bridge markdown) without editing each one. Module scope for the
 * refused-link listener's reasons - the listener must outlive every render and
 * exist even if React fails to mount - and the uninstall handle is the
 * scrollbar's (a hot reload must not stack a second router).
 */
window.__loLocalWebLinkUninstall?.();
window.__loLocalWebLinkUninstall = installLocalWebLinkRouter();

/*
 * THE RIGHT SLOT'S MEMORY IS PROJECTED BEFORE THE FIRST RENDER (issue #894).
 *
 * Installed here rather than in a component, on the same argument as the sync
 * above: the bind must be a subscriber that outlives every render, and it must be
 * in place BEFORE the first one. `localStorage` hydrates synchronously, so
 * `installRightSlotMemoryFollower` reads the restored memory and writes the four
 * flags during this line - which is what makes frame one the active
 * conversation's own panel rather than an empty slot that fills in a frame later.
 * `right-slot-follower.ts` carries the rest.
 */
installRightSlotMemoryFollower();

document.addEventListener("DOMContentLoaded", () => {
	/*
	 * THE CHROME FACTS LAND ON THE DOCUMENT ELEMENT HERE, BEFORE THE FIRST RENDER.
	 *
	 * `data-chrome-platform` decides whether every column's first row starts 32px
	 * lower (the macOS lane) and `data-chrome-mode` decides whether the app reserves
	 * the OS controls' corners at all, so a value that arrived after the first paint
	 * would be a visible jump on EVERY launch - which is why it is read
	 * synchronously from the preload rather than over an IPC round trip, and why it
	 * is written here rather than by a hook inside `App`.
	 *
	 * It replaces #477's `data-titlebar-platform`, which `App` computed from
	 * `navigator.platform`. That source cannot express the native fallback (it knows
	 * the OS, not the mode), it cannot know where the OS put its controls (a Linux
	 * WM may put them leading), and it only exists after React mounts.
	 *
	 * `data-chrome-fullscreen` starts at "false" and is kept up to date by
	 * `useWindowChrome`, which subscribes to main's state pushes - full screen is not
	 * something the renderer can observe, and it is what collapses the lane to 0.
	 */
	const chromeFacts = window.api?.windowChrome?.facts?.();
	if (chromeFacts) {
		const root = document.documentElement;
		root.dataset.chromePlatform = chromeFacts.platform;
		root.dataset.chromeMode = chromeFacts.mode;
		root.dataset.chromeFullscreen = "false";
	}
	/*
	 * THE WINDOW GLASS, painted before the first render for the chrome's reason: a
	 * window whose OS ground is already transparent must not first paint an opaque
	 * app and then clear it. `null` (the default, and every launch that did not opt
	 * in) leaves the document exactly as it was.
	 */
	applyGlassFacts(window.api?.windowGlass?.facts?.() ?? null);
	subscribeGlassPaint();

	const root = ReactDOM.createRoot(
		document.getElementById("app") as HTMLElement,
	);
	/*
	 * THE ANALYTICS CLIENT IS DRIVEN BY THE TELEMETRY CONTROLLER, not by a mount
	 * (2026-11-24). Importing `posthog-js` constructs a client but sends nothing;
	 * only `init` does, and `init` runs solely from the controller's `start()`,
	 * i.e. after main reports the user opted in AND the launch allows it (see
	 * `bootTelemetry` below). The feature-flag provider and the product-event
	 * sink both read the controller's live state (`telemetry-state.ts`), so
	 * nothing here can initialise a client on its own.
	 *
	 * The product-event sink gets its client from here rather than importing
	 * `posthog-js` itself (see `product-events.ts`). Registering it is inert:
	 * the sink checks the live state and `__loaded` per capture, and `__loaded`
	 * turns true only once the controller has run `init`.
	 */
	registerProductEventClient(posthog);
	const appTree = (
		<QueryClientProvider client={queryClient}>
			<FeatureFlagProvider>
				<AuthProviders>
					<ThemeProvider>
						<GlobalScrollbarStyles />
						<ErrorBoundary>
							<HashRouter>
								{/*
								 * THE TRUSTED PROVIDER-LOGIN HOST IS SUPPLIED FROM HERE, and lazily.
								 * The transcript renders the card but must not import its adapter
								 * (plugin shelf, integrations, brand artwork): the shell hands it
								 * over, and the chunk loads when the first card renders. Windows
								 * that do not mount this provider (the mini view, the installer)
								 * get the Settings destination instead of an adapter.
								 *
								 * Kept outside `<LocaleDirectionProvider>` so the direction
								 * provider stays directly around `<DesktopNavigationRouter>` /
								 * `<App />` (guarded by `scripts/rtl-layout.test.mjs`).
								 */}
								<InlineProviderLoginHostProvider
									value={LazyInlineProviderLoginHost}
								>
									{/*
									 * Radix reads direction from this context, not from `<html dir>`:
									 * its content portals leave the DOM subtree that inherits the root
									 * attribute. Mounted here so every route's menus inherit the locale
									 * direction (see the provider's own note).
									 */}
									<BackdropEditorContext.Provider value={LazyBackdropDialog}>
										<LocaleDirectionProvider>
											<DesktopNavigationRouter>
												<App />
											</DesktopNavigationRouter>
										</LocaleDirectionProvider>
									</BackdropEditorContext.Provider>
								</InlineProviderLoginHostProvider>
							</HashRouter>
						</ErrorBoundary>
						<ThemedToastContainer />
						{/*
						 * THE UNDO OFFERS AND THE ARCHIVE REFUSAL ARE RAISED FROM HERE (2026-09-27).
						 * They used to be drawn by the chat sidebar, into a lane of its own; the
						 * sidebar collapses to a 56px strip (unmounting the panel) while the acts
						 * that raise the messages stay reachable from the chat pane, the composer and
						 * the slash command - so a surface that lives for the app's whole life owns
						 * them now, and this is that surface. It renders nothing: the messages land in
						 * the ONE global container above, where every other toast goes.
						 */}
						<UndoToasts />
						{/*
						 * THE QUICK-SEND REGISTRATION TOASTS (design §G.3; UX round 1, U1),
						 * mounted here for the same reason `UndoToasts` is: this surface
						 * lives for the app's whole life, and what it raises lands in the ONE
						 * global container above rather than in a lane of its own. A
						 * registration failure is otherwise visible only to a reader already
						 * on Settings → Hotkeys.
						 */}
						<RegistrationToasts />
						{/* React Query DevTools - only in development (positioned at bottom left) */}
						{isDevelopmentMode() && (
							<ReactQueryDevtools
								initialIsOpen={false}
								position="left"
								buttonPosition="top-left"
							/>
						)}
					</ThemeProvider>
				</AuthProviders>
			</FeatureFlagProvider>
		</QueryClientProvider>
	);

	root.render(<React.StrictMode>{appTree}</React.StrictMode>);
	/*
	 * Boot from main's LIVE consent (`telemetryConsent.get()`), off until it
	 * answers, then follow main's broadcasts — so opting in or out in Settings,
	 * in this window or another, starts or stops sending immediately, and a
	 * reload keeps the current choice instead of the window-creation argv
	 * (review round 1, R1; `bootTelemetry` says why).
	 */
	const telemetry = createTelemetryController({
		client: posthog as unknown as TelemetryClient,
		projectKey: config.VITE_PUBLIC_POSTHOG_KEY,
		options: posthogOptions as unknown as Record<string, unknown>,
	});
	bootTelemetry(telemetry, window.api?.telemetryConsent);
});
