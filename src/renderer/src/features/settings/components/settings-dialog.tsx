import { useSuppressBrowserView } from "@shared/browser-view-policy";
import { Spinner } from "@shared/components/common/spinner";
import {
	Dialog,
	DialogContent,
	DialogTitle,
} from "@shared/components/ui/dialog";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { type FC, Suspense, lazy, useRef } from "react";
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
 * `min(1240px, 100vw - 3rem)` wide and `min(880px, 100vh - strip - 3rem)`
 * tall, centred BELOW the titlebar strip: at least 24px of scrim stays visible
 * on every side to click out on (the reference leaves 24 of 1024), and the
 * traffic lights / caption buttons never overlap the rail's corner. A click on
 * the strip itself drags the window rather than closing (by design,
 * `index.css` "no-drag"), which is why the backdrop is guaranteed below it.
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
 * `defaultPrevented` check inside a Radix dialog. Focus returns to the opener
 * (Radix), which replaces the route era's gear-focus rAF.
 */
export const SettingsDialog: FC = () => {
	useI18nLocale();
	const open = useSettingsDialogStore((state) => state.open);
	const closeSettings = useSettingsDialogStore((state) => state.closeSettings);
	const contentRef = useRef<HTMLDivElement>(null);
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
				className="focus-visible:outline-none top-[calc(50%+var(--chrome-strip-h)/2)] h-[min(880px,calc(100vh-var(--chrome-strip-h)-3rem))] w-[min(1240px,calc(100vw-3rem))] max-w-none flex-row gap-0 overflow-visible rounded-xl bg-canvas p-0"
				onEscapeKeyDown={(event) => {
					if (settingsDialogEscapeIsClaimed(event, contentRef.current)) {
						event.preventDefault();
					}
				}}
				onInteractOutside={(event) => {
					if (outsideIsExempt(event.target)) event.preventDefault();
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
