import { useSuppressBrowserView } from "@shared/browser-view-policy";
import { Spinner } from "@shared/components/common/spinner";
import {
	Dialog,
	DialogContent,
	DialogTitle,
} from "@shared/components/ui/dialog";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { type FC, Suspense, lazy, useLayoutEffect, useRef } from "react";
import { sectionForSettingKey } from "../promoted-setting-sections";
import {
	provideSettingKeySections,
	useSettingsDialogStore,
} from "../settings-dialog-store";
import { settingsDialogEscapeIsClaimed } from "../settings-escape";
import { SettingsCloseButton } from "./settings-close-surface";

/*
 * `?setting=` resolution: a promoted key (language, Default effort, the
 * recording shortcut...) renders outside Advanced, and only this tree knows
 * where. Provided at module load - this module is imported by `app.tsx`, so
 * the store has it before any entry point can open Settings.
 */
provideSettingKeySections((key) => sectionForSettingKey(key, "backend"));

/*
 * The body is the old Settings page (every panel, the rail, search) and is
 * the heaviest import graph in the renderer, so it stays a lazy chunk - the
 * split `app.tsx` used to make for the route, moved here. The dialog frame
 * (scrim, plate, close button) paints immediately while it loads.
 */
const SettingsBody = lazy(() =>
	import("./settings-page").then((m) => ({ default: m.SettingsPage })),
);

/**
 * Elements outside the dialog's DOM whose clicks must NOT close Settings:
 * the onboarding tour's popover (its Next/Back buttons drive panels inside
 * this dialog) and the toaster (a toast's action is not "click outside").
 */
const OUTSIDE_EXEMPT_SELECTOR =
	".shepherd-element, [data-sonner-toaster], [data-sonner-toast]";

function outsideIsExempt(target: EventTarget | null): boolean {
	const element = target as Element | null;
	return (
		typeof element?.closest === "function" &&
		element.closest(OUTSIDE_EXEMPT_SELECTOR) !== null
	);
}

/**
 * SETTINGS, AS A DIALOG OVER THE CURRENT VIEW.
 *
 * Mounted once at the app root and opened only through
 * `useSettingsDialogStore` (`openSettings`). The route underneath never
 * changes, so the view the operator was on stays mounted - its scroll, draft
 * and focus survive - which is the point of the change (operator request:
 * "it will no longer switch whatever view the user was previously on").
 *
 * ## Size
 *
 * `min(1240px, 100vw - 3rem)` wide and `min(880px, 100vh - 2·(strip + 1rem))`
 * tall, centred in the VIEWPORT with the same margin above and below: the
 * titlebar strip plus 16px, so the traffic lights / caption buttons never
 * overlap the rail's corner and at least 24px of scrim stays visible on every
 * side to click out on (the reference leaves 24 of 1024). A click on the
 * strip itself drags the window rather than closing (by design, `index.css`
 * "no-drag"), which is why the margin is guaranteed to exceed it. The first
 * cut centred the plate below the strip instead (64 top / 24 bottom at
 * 1380×900), which read as sitting low (design review round 1, D6).
 *
 * ## Grounds
 *
 * Content on `canvas`, rail on `surface`: the same pair the page used, so
 * every section's inner cards keep the grounds they were authored and
 * contrast-checked against. On the dialog default (`elevated`) they would not.
 * The floating contract is kept (`data-lo-floating`, one overlay shadow, no
 * border). The plate does NOT clip (`overflow-visible`): the search results
 * overflow from the rail into the content column, so the rail and the content
 * carry their own rounded corners instead.
 *
 * ## Exits
 *
 * The close button, Escape and an outside click all call `closeSettings`.
 * Escape is decided by `settingsDialogEscapeIsClaimed` (shortcut recorders,
 * text fields, open lists, inline confirms and the search keep their own
 * Escape); see `settings-escape.ts` for why that cannot be a
 * `defaultPrevented` check inside a Radix dialog.
 *
 * ## Focus on close
 *
 * Radix returns focus to its `DialogTrigger`, and this dialog has none: it is
 * controlled by the store, so the trigger ref is null and Radix's default
 * would drop focus to `<body>` (measured: review round 1, R-M1). The opener is
 * therefore captured here — `document.activeElement` on the render where
 * `open` flips, which runs before Radix moves focus into the plate — and
 * restored in `onCloseAutoFocus`. An opener that is gone (a palette row, a
 * menu item that unmounted with its menu, a slash command run from a
 * composer that has since re-rendered) falls back to the sidebar gear, the
 * one control that is always on screen and the route era's own landing.
 */
const GEAR_SELECTOR = '[data-tour-tag="nav-item-settings"]';
export const SettingsDialog: FC = () => {
	useI18nLocale();
	const open = useSettingsDialogStore((state) => state.open);
	const closeSettings = useSettingsDialogStore((state) => state.closeSettings);
	const contentRef = useRef<HTMLDivElement>(null);
	/*
	 * The element that had focus when the dialog was asked to open. A LAYOUT
	 * effect keyed on `open`: Radix's `FocusScope` moves focus into the plate
	 * from a passive `useEffect` on the same commit, and React runs every layout
	 * effect of a commit before any passive one, so `activeElement` here is
	 * still the opener (the gear, a menu item, the composer) and never the
	 * plate. `<body>` is recorded as "no opener" so the close falls back to the
	 * gear rather than to nowhere.
	 */
	const openerRef = useRef<HTMLElement | null>(null);
	useLayoutEffect(() => {
		if (!open) return;
		const active = document.activeElement;
		openerRef.current =
			active instanceof HTMLElement && active !== document.body ? active : null;
	}, [open]);
	/*
	 * A native `WebContentsView` paints above all DOM, so on `/browser` the
	 * dialog would be invisible unless the view is paused while it is up.
	 */
	useSuppressBrowserView(open, "dialog", "settings");
	return (
		<Dialog open={open} onOpenChange={(next) => !next && closeSettings()}>
			<DialogContent
				ref={contentRef}
				data-settings-dialog=""
				showClose={false}
				aria-describedby={undefined}
				/*
				 * `focus-visible:outline-none`: the plate takes focus on open (see
				 * `onOpenAutoFocus`) only so the first Tab lands inside it; it is not
				 * a control. After any key press the browser treats that programmatic
				 * focus as keyboard focus, and the global focus ring then outlined
				 * the WHOLE dialog in accent (measured in the built app when opened
				 * through the `/settings?filter=` shim).
				 */
				className="focus-visible:outline-none h-[min(880px,calc(100vh-(var(--chrome-strip-h)+1rem)*2))] w-[min(1240px,calc(100vw-3rem))] max-w-none flex-row gap-0 overflow-visible rounded-xl bg-canvas p-0"
				onEscapeKeyDown={(event) => {
					if (settingsDialogEscapeIsClaimed(event, contentRef.current)) {
						event.preventDefault();
					}
				}}
				onInteractOutside={(event) => {
					if (outsideIsExempt(event.target)) event.preventDefault();
				}}
				/*
				 * Put focus back where it came from (see "Focus on close" above).
				 * `preventDefault` stops Radix's own restore, which would land on
				 * `<body>` for want of a trigger. `preventScroll`: the gear sits in
				 * the sidebar foot and must not scroll the rail to show itself.
				 */
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					const opener = openerRef.current;
					openerRef.current = null;
					const target = opener?.isConnected
						? opener
						: document.querySelector<HTMLElement>(GEAR_SELECTOR);
					target?.focus({ preventScroll: true });
				}}
				/*
				 * Focus the plate, not its first control: Radix would otherwise
				 * focus the search field or the close button, and the close
				 * button's tooltip opening on focus would take the reader's first
				 * Escape (a tooltip is a dismissable layer of its own).
				 */
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					contentRef.current?.focus({ preventScroll: true });
				}}
			>
				<DialogTitle className="sr-only">
					{t("ui.settings.page.title")}
				</DialogTitle>
				<Suspense
					fallback={
						<div className="flex min-h-0 flex-1">
							<div className="w-52 shrink-0 rounded-s-xl bg-surface" />
							<div className="relative flex min-w-0 flex-1 items-center justify-center">
								<SettingsCloseButton onClose={closeSettings} />
								<Spinner
									size="lg"
									label={t(
										"ui.settings.navigation.settings_page.loading_settings",
									)}
								/>
							</div>
						</div>
					}
				>
					<SettingsBody />
				</Suspense>
			</DialogContent>
		</Dialog>
	);
};
