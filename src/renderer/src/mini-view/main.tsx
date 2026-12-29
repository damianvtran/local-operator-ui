import {
	findCustomTheme,
	subscribeCustomThemes,
} from "@shared/themes/custom-theme-store";
import { savedPaletteOf } from "@shared/themes/use-resolved-appearance";
/**
 * The mini view's entry document (quick-send design §D.1), a fourth renderer
 * document for the console capture's own reason: a hotkey-summoned window must
 * mount the composer and NOTHING that reaches the app's shell, so a route
 * inside the app would boot the session store, the feed subscription and the
 * sidebar on every summon.
 *
 * WHAT IT DELIBERATELY DOES NOT MOUNT: `installDevDriver` (the driver is for
 * the main window; the mini scene drives over CDP directly), the PostHog
 * provider (a hotkey-summoned window must not emit a pageview per summon),
 * the feed subscription, the chat shell, the sidebar, the canvas, the
 * QueryClient provider (this surface calls `desktopResult` imperatively).
 * What it DOES mount is the theme, published from the persisted preference
 * before the first render — the store is zustand-persist and readable
 * synchronously — the mini frame (the shared composer's host), and, since the
 * restyle, the app's own toast container: the shared composer carries toast
 * paths (credential-store receipts), and a document with no container is a
 * document where those receipts silently no-op (risk R4).
 */

import { ThemedToastContainer } from "@shared/components/common";
import {
	applyGlassFacts,
	subscribeGlassPaint,
	syncGlassScheme,
} from "@shared/hooks/use-window-glass";
import { installExternalOpenRefusalToasts } from "@shared/lib/external-open-refusal";
import { installConversationInputSync } from "@shared/store/conversation-input-sync";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import type { ThemeName } from "@shared/themes";
import {
	appearanceKey,
	appearanceOf,
	applyAppearance,
	resolveAppearance,
} from "@shared/themes/appearance";
import { applyFontFamilyToDocument } from "@shared/themes/font-family";
import { applyFontScaleToDocument } from "@shared/themes/font-scale";
import React from "react";
import ReactDOM from "react-dom/client";
import "../assets/fonts/fonts.css";
import "@renderer/styles/index.css";
import { MiniComposer } from "./mini-composer";
import { adoptPreferencesWrite } from "./mini-state";

/*
 * Published BEFORE `createRoot`: the palette lives in localStorage and the
 * store hydrates synchronously at import, so this is the same value the main
 * window would paint — while deferring it to an effect would paint one frame
 * with no `data-theme` and every role utility resolving to nothing.
 *
 * The whole APPEARANCE goes in, not the name: a contrast preset or custom
 * accent is a composition the name alone does not describe. `composeTheme` is
 * pure and deterministic, so this document reaches the same `lo-<hash>` - and
 * the same injected block - as the main window from the same persisted fields.
 */
/*
 * A LIBRARY EDIT IS A REPAINT TOO. A saved theme's values live in their own
 * store, so editing the ACTIVE one changes no preference field - the mini
 * document subscribes to the same presentation function the storage listener
 * uses, and neither writes preferences.
 */
const publishAppearance = () => {
	const state = useUiPreferencesStore.getState();
	const saved = findCustomTheme(state.customThemeId);
	const savedPalette = savedPaletteOf(saved);
	const savedBase = saved?.base as ThemeName | undefined;
	applyAppearance(appearanceOf(state), document, savedPalette, savedBase, (a) =>
		resolveAppearance(a, savedPalette, savedBase),
	);
	applyFontScaleToDocument(state.fontScale);
	applyFontFamilyToDocument(state.fontFamily);
	syncGlassScheme();
};
publishAppearance();
// Register once per document, not once per adopted preferences write. On
// teardown the library must release the callback (including test remounts).
const unsubscribeCustomThemes = subscribeCustomThemes(publishAppearance);
window.addEventListener("beforeunload", unsubscribeCustomThemes, {
	once: true,
});

/*
 * THE POPOUT'S GLASS, from the same two channels the main document reads: the
 * synchronous argv fact for the FIRST frame (a window that opens opaque and then
 * turns translucent is a visible jump on every summon) and main's pushes for
 * every later state (the Settings row, the OS reduce-transparency switch). Main
 * forwards its state to this window too; before this the popout had no glass
 * wiring at all.
 */
applyGlassFacts(window.api?.windowGlass?.facts?.() ?? null);
subscribeGlassPaint();

/*
 * THE THEME SYNC, and it is the operator's bug rather than a nicety. This
 * document hydrates the preferences store once at import; a theme chosen in the
 * main window afterwards wrote the persisted blob but never reached this store
 * or this document, so the popout painted the theme it booted with. The
 * `storage` event is the platform's own cross-document broadcast (the draft
 * store's sync uses it for the same pair of windows): REHYDRATE the store so
 * this document adopts the writer's whole blob, publish the theme, and re-derive
 * the glass alphas because `blockVeil` differs by scheme.
 *
 * NEVER A SETTER. `setTheme` is the store's persist-wrapped `set`: it would
 * write this document's hydrated snapshot - stale for every preference changed
 * in the main window since the popout loaded - back over the shared key on
 * EVERY preferences write (the blob always carries a themeName), so a sidebar
 * resize in main would revert itself on the next launch. `rehydrate` is the
 * read-only adoption the draft store's sync already uses; the mini never writes
 * preferences. The comparison happens in `themeNameFromPreferencesWrite`, so a
 * non-theme write adopts nothing at all.
 */
const preferencesStoreKey =
	useUiPreferencesStore.persist?.getOptions?.()?.name ??
	"ui-preferences-storage";
window.addEventListener("storage", (event) => {
	adoptPreferencesWrite({
		eventKey: event.key,
		storeKey: preferencesStoreKey,
		newValue: event.newValue,
		currentTheme: useUiPreferencesStore.getState().themeName,
		/* The tuple, so a contrast or accent change in the main window repaints
		   this document too - not only a theme switch. */
		currentAppearance: appearanceKey(
			appearanceOf(useUiPreferencesStore.getState()),
		),
		currentFontScale: useUiPreferencesStore.getState().fontScale,
		currentFontFamily: useUiPreferencesStore.getState().fontFamily,
		rehydrate: () => useUiPreferencesStore.persist?.rehydrate?.(),
		publish: publishAppearance,
	});
});

/*
 * The draft store's cross-document sync (risk R5). This document is the second
 * writer of `conversation-input-store` now, and the listener must outlive every
 * render — module scope, like the theme publication above.
 */
installConversationInputSync();

/*
 * The refused-link toast's pushed half (round-2 R-4): this window is guarded by
 * the same door, and it carries the app's toast container (risk R4 above), so a
 * refusal of a link it holds gets the same sentence the main window shows.
 */
installExternalOpenRefusalToasts();

/*
 * The mini view runs with backgroundThrottling disabled so summons feel instant.
 * Pause infinite ambient CSS animations (`--lo-ambient-play: paused`) whenever
 * the popout blurs or hides, and restore them on focus or summon.
 */
const syncMiniAmbientMotion = (active: boolean): void => {
	if (active) {
		delete document.documentElement.dataset.ambientMotion;
	} else {
		document.documentElement.dataset.ambientMotion = "rest";
	}
};
syncMiniAmbientMotion(!document.hidden && document.hasFocus());
const onMiniFocus = (): void => syncMiniAmbientMotion(true);
const onMiniBlur = (): void => syncMiniAmbientMotion(false);
const onMiniVisibilityChange = (): void => {
	syncMiniAmbientMotion(!document.hidden && document.hasFocus());
};
window.addEventListener("focus", onMiniFocus);
window.addEventListener("blur", onMiniBlur);
document.addEventListener("visibilitychange", onMiniVisibilityChange);
const unsubscribeSummonMotion = window.api?.miniView?.onSummoned?.(() => {
	syncMiniAmbientMotion(true);
});
window.addEventListener(
	"beforeunload",
	() => {
		window.removeEventListener("focus", onMiniFocus);
		window.removeEventListener("blur", onMiniBlur);
		document.removeEventListener("visibilitychange", onMiniVisibilityChange);
		unsubscribeSummonMotion?.();
	},
	{ once: true },
);

document.addEventListener("DOMContentLoaded", () => {
	const container = document.getElementById("mini-view");
	if (!container) return;
	ReactDOM.createRoot(container).render(
		<React.StrictMode>
			<MiniComposer />
			<ThemedToastContainer />
		</React.StrictMode>,
	);
});
