/**
 * @file settings-dialog-store.ts
 * @description
 * THE ONE DOOR TO SETTINGS. Settings is a dialog mounted once at the app root
 * (`<SettingsDialog />`), and every entry point opens it through this store.
 *
 * ## Why a store rather than a route
 *
 * As a route, opening Settings unmounted whatever the operator was doing (a
 * chat with a half-typed draft, a scrolled transcript, the browser) and
 * closing it navigated back and rebuilt that view from scratch. The operator's
 * request was that Settings "no longer switch whatever view the user was
 * previously on". A store-driven dialog never touches the router, so the view
 * underneath stays mounted with its scroll, draft and focus intact - the same
 * reasoning `language-dialog-store.ts` and `connect-provider-store.ts` record.
 *
 * ## The request nonce
 *
 * `request` is a focus INTENT (reveal this setting, open this provider, apply
 * this filter) that the open dialog consumes. Its `nonce` increments on every
 * open so asking for the same target twice lands twice (a second click on
 * "Open provider settings" re-selects the provider even though nothing about
 * the target changed). A rail click clears it: switching panels by hand is not
 * a request to re-focus anything.
 */

import { clearProviderLoginIntent } from "@features/chat/canonical/inline-provider-login-intent";
import type { NavigateFunction, NavigateOptions } from "react-router-dom";
import { create } from "zustand";
import {
	DEFAULT_SETTINGS_PANEL,
	type SettingsPanelId,
	type SettingsTarget,
	isSettingsHref,
	parseSettingsHref,
	resolveSettingsPanel,
} from "./settings-target";

export type SettingsRequest = SettingsTarget & { nonce: number };

type SettingsDialogState = {
	open: boolean;
	/** The panel on show. Remembered in memory across closes. */
	panel: SettingsPanelId;
	/** The pending focus intent, consumed by the panels; `null` for none. */
	request: SettingsRequest | null;
	/**
	 * Which panels this build shows. Written by the dialog body once it knows
	 * (agent messages and privacy are conditional); until then every panel is
	 * assumed visible and the body falls back itself.
	 */
	isPanelVisible: (id: SettingsPanelId) => boolean;
	openSettings: (target?: SettingsTarget) => void;
	showPanel: (id: SettingsPanelId) => void;
	closeSettings: () => void;
	setPanelVisibility: (visible: (id: SettingsPanelId) => boolean) => void;
};

let nonce = 0;

/*
 * Which legacy section a registry key renders in, PROVIDED by
 * `settings-dialog.tsx` (mounted at the app root, so it is loaded before any
 * entry point can run) rather than imported here: see the note at the top of
 * `settings-target.ts` for why this store's import graph stays this small.
 * Until it is provided, an unpromoted key's answer (`backend`) is used.
 */
let sectionForKey: ((key: string) => string) | undefined;

/** Install the registry-key -> section lookup `?setting=` targets resolve with. */
export function provideSettingKeySections(lookup: (key: string) => string) {
	sectionForKey = lookup;
}

export const useSettingsDialogStore = create<SettingsDialogState>()(
	(set, get) => ({
		open: false,
		panel: DEFAULT_SETTINGS_PANEL,
		request: null,
		isPanelVisible: () => true,
		openSettings: (target) => {
			// Clear any prior staged provider-login intent synchronously so closing
			// or re-opening Settings can never replay a stale handoff (B1).
			clearProviderLoginIntent();
			const { panel: previous, isPanelVisible } = get();
			const panel = resolveSettingsPanel(
				target,
				previous,
				isPanelVisible,
				sectionForKey,
			);
			nonce += 1;
			set({
				open: true,
				panel,
				// An empty target carries no intent; keep `request` null so a plain
				// reopen does not re-run any panel's focus effect.
				request:
					target && Object.values(target).some(Boolean)
						? { ...target, nonce }
						: null,
			});
		},
		showPanel: (id) => {
			clearProviderLoginIntent();
			set({ panel: id, request: null });
		},
		closeSettings: () => {
			clearProviderLoginIntent();
			set({ open: false, request: null });
		},
		setPanelVisibility: (visible) => {
			set({ isPanelVisible: visible });
			const { panel } = get();
			// The panel on show disappeared (the server withdrew agent messages
			// while the dialog was open): fall back rather than show nothing.
			if (!visible(panel)) set({ panel: DEFAULT_SETTINGS_PANEL });
		},
	}),
);

/** Open Settings from anywhere, including non-React modules (voice, inline UI cards). */
export const openSettings = (target?: SettingsTarget): void =>
	useSettingsDialogStore.getState().openSettings(target);

/** Switch the open dialog's panel. */
export const showSettingsPanel = (id: SettingsPanelId): void =>
	useSettingsDialogStore.getState().showPanel(id);

export const closeSettingsDialog = (): void =>
	useSettingsDialogStore.getState().closeSettings();

/**
 * The executor for GENERIC path targets (palette rows, slash pickers, voice
 * routes): a `/settings…` path opens the dialog instead of navigating, and
 * anything else navigates as before. The builders keep emitting strings, so
 * their tests and the URL shim share one vocabulary.
 */
export function navigateOrOpenSettings(
	navigate: NavigateFunction,
	path: string,
	options?: NavigateOptions,
): void {
	if (isSettingsHref(path)) {
		openSettings(parseSettingsHref(path));
		return;
	}
	navigate(path, options);
}
