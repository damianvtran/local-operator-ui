import type { CanvasDocument } from "@features/chat/types/canvas";
import { Button, Tooltip } from "@shared/components/ui";
import { formatTime, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { formatCalendarDateTime } from "@shared/utils/date-utils";
import { RefreshCw } from "lucide-react";
import { type FC, useId } from "react";
import { useRightCanvasSurface } from "./right-canvas-surface-context";
import { useFileFreshness } from "./use-file-freshness";

/**
 * The line a document wears: when the file on disk was last changed, and the
 * control that reads it again.
 *
 * WHY IT IS HERE AND NOT IN `ViewerChrome`. `ViewerChrome` is the media
 * viewers' own bar - the name and `Open in default app` - and only the four byte
 * viewers use it; the code, markdown and spreadsheet surfaces have toolbars of
 * their own and no such bar. A timestamp that appears on a PDF but not on the
 * file you are editing is worse than one that appears nowhere, so this sits at
 * the document level, above `CanvasContent`, where every viewer gets it and
 * neither the viewers nor their toolbars have to know it exists.
 *
 * WHY A ROW RATHER THAN THE TAB STRIP OR A TOOLTIP. The strip is navigation
 * between documents and already scrolls when a conversation has many open; a
 * mtime and an action in that row would compete with the file names it exists to
 * show. A tooltip on the tab would hide the answer to "is this the version I
 * just wrote", which is the question the line is for.
 *
 * THE GROUND, and why it is chrome rather than content. `sunken` with a
 * `hairline` under it, the same treatment the 40px bar and the tab strip above
 * already wear: this is a fact about the file and a control, not part of what the
 * document says, and the canvas's own rule (see `index.tsx`) is that the
 * document is the only thing on `surface`. Reading order in the panel is
 * therefore chrome, chrome, chrome, document - one recessed block over the
 * page.
 *
 * ITS HEIGHT AND ITS RIGHT INSET ARE THE PANEL'S, NOT THIS ROW'S (design round
 * 1, D1/D2). The row is 32px - the tab strip's own height - and its control sits
 * 8px in from the pane's edge, because every other right-hand control in this
 * panel reads from an 8px chrome inset (the pane head) or the strip's 4px, and
 * the only 24px edge in sight belongs to `ViewerChrome`'s CONTENT, which is a
 * different thing. Measured before the fix: at 28px in a 27px content box, flush
 * to the pane edge, the control lost the top and right sides of its own focus
 * ring to the strip above and the dock's clip to the right, and its hover fill
 * covered the hairlines on both sides of it.
 *
 * THE NOTE KEEPS A FLOOR AND THE STAMP IS THE HALF THAT YIELDS (UX round 6's U18,
 * superseding the policy recorded here through rounds 3 and 4). Round 1 made both
 * text elements shrinkable and flex shrank them in proportion to width, so the
 * STAMP lost its meridiem before the sentence beside it; round 2 made both
 * `shrink-0` inside a scrolling region, which traded the ellipsis for a scrollbar
 * - the hold sentence needs 694px and the row offered about 320px at the default
 * pane, so the actionable clause was never on screen, the clip fell mid-glyph, and
 * the app's 8px scrollbar grew the region and jumped the row's text 4px; round 5
 * then protected the stamp absolutely, and at a real 1024x700 that alloted the
 * sentence ZERO pixels. What holds now: both halves shrink proportionally (flex's
 * own rule, not a choice either element makes), the note carries an `8ch` floor so
 * a state and its verb survive, and the stamp ellipsises past it - its figure is in
 * the tooltip, which carries the sentence too. The region scrolls only in the one
 * case neither can help, a stamp wider than the pane.
 *
 * THE FLOOR IS NOT A GUARANTEE AT THE APP'S OWN SMALLEST WINDOW (UX U20, recorded
 * rather than fixed). At 800x600 the canvas pane is 79px and the region 27px -
 * narrower than the floor itself - so the note hard-clips mid-word and the stamp
 * paints nothing. Design accepted that (D13) because the row still states what the
 * file's state is at every width a reader normally works at, and the full strings
 * remain in the tooltip and the accessible description.
 *
 * AND THE SENTENCE ITSELF IS SHORT (D10's other half): see `FACT_TEXT` in
 * `use-file-freshness.ts` for the copy that fits, with the full claim in
 * `FACT_DETAIL` for the tooltip and the accessible description.
 *
 * The timestamp is `formatCalendarDateTime`, the app's one formatter for a
 * moment in a metadata field: the platform locale, so it renders in the reader's
 * own timezone and spelling, with the seconds every "last modified" field drops.
 * It carries `tabular-nums` because it is the app's only figure that changes
 * under the reader while they watch it - every other one already does - and a
 * digit boundary would otherwise re-lay the row's own text by 5.35px (design
 * round 1, D6).
 */
export const DocumentFreshnessBar: FC<{
	document: CanvasDocument;
	conversationId?: string;
}> = ({ document, conversationId }) => {
	useI18nLocale();
	const { glassSurface } = useRightCanvasSurface();
	const {
		lastModifiedMs,
		refreshing,
		note,
		detail,
		dirty,
		diskChanged,
		refresh,
	} = useFileFreshness({
		document,
		conversationId,
	});
	const announcementId = useId();

	/*
	 * Two states, one line, and neither guesses: the file's time is known, or it
	 * is not - a document created in the panel, or one opened through the OS
	 * dialog, is exactly this for the moment before its first check answers (and
	 * a build with no local-file bridge stays here, which is true: nothing was
	 * read from a disk).
	 */
	/*
	 * THE STAMP IS TWO RUNS (design round 1, D4c). `Modified` is app copy and the
	 * date is the locale's own string; glued into one text node inside an RTL
	 * paragraph, the two swapped and the localized date's words scattered
	 * (`AM 4:07 کو 2026 اکتوبر، Modified 24`). Each run is isolated at the render
	 * site below; this string stays whole for the tooltip, which is one sentence.
	 */
	const modifiedAt = lastModifiedMs === null ? null : new Date(lastModifiedMs);
	const modifiedText =
		modifiedAt === null ? null : formatCalendarDateTime(modifiedAt);
	/*
	 * THE CLOCK IS ITS OWN RUN (design round 2, D4c). `formatCalendarDateTime`
	 * returns ONE Intl string whose date words are Urdu; inside the date's `<bdi>`
	 * the paragraph is RTL, and the neutral space before the trailing time let
	 * the two LTR runs swap (`AM 7:53`). The clock is formatted separately and
	 * rendered as its own LTR run; the date run keeps everything before it,
	 * separators included. If a locale ever puts the clock elsewhere, the split
	 * is skipped and the single run is rendered as before.
	 */
	const clock =
		modifiedAt === null
			? null
			: formatTime(modifiedAt, { hour: "numeric", minute: "2-digit" });
	const clockIsTail =
		modifiedText !== null &&
		clock !== null &&
		clock.length > 0 &&
		modifiedText.endsWith(clock);
	const dateText =
		modifiedText === null
			? null
			: clockIsTail
				? modifiedText.slice(0, -clock.length).trimEnd()
				: modifiedText;
	const stamp =
		modifiedText === null
			? t("ui.canvas.document_freshness_bar.not_read_from_disk_yet")
			: t("ui.canvas.document_freshness_bar.modified", {
					formatcalendardatetime: modifiedText,
				});

	/*
	 * THE NAME FOLLOWS THE STATE (UX round 1 U7, round 2 U1). "Re-read from disk"
	 * promises a re-read, and while the buffer is dirty the press deliberately does
	 * not perform one - it answers whether the file moved on and leaves the
	 * reader's words alone. In the `disk-changed` state the press is the reader's
	 * way OUT of the hold, and the one thing it must not do is surprise them: the
	 * file's version wins and their unsaved edits go, which is what the name says.
	 */
	const controlLabel = diskChanged
		? t(
				"ui.canvas.document_freshness_bar.load_the_file_s_version_your_unsaved_edits_are_discarded",
			)
		: dirty
			? t("ui.canvas.document_freshness_bar.check_the_file_your_edits_are_kept")
			: t("ui.canvas.document_freshness_bar.re_read_from_disk");

	return (
		<div
			/* A BAND: the document's freshness strip masks nothing, but it is a
			 * chrome row inside the pane, so it takes the field overlay rather
			 * than a second ground (styles/index.css, window glass round 3). */
			data-glass-plane={glassSurface ? "band" : undefined}
			className={cn(
				"flex h-8 shrink-0 items-center gap-2 border-hairline border-b bg-sunken px-2",
			)}
			data-tour-tag="canvas-document-freshness"
		>
			{/*
			 * THE TAB STOP AND THE TOOLTIP TRIGGER ARE THE REGION (design round 3,
			 * D11). They were on the sentence, whose box is exactly the text's height,
			 * so the focus ring was clipped to a single left-hand line by the region's
			 * own `overflow-x: auto` - and the region, which is the thing that can
			 * actually overflow, was not reachable by keyboard at all. On the region
			 * the ring paints (an element does not clip its own outline) and the
			 * keyboard reader gets the horizontal scroll too.
			 */}
			{/*
			 * THE TOOLTIP CARRIES THE STAMP TOO, AND IT IS THE STAMP THAT YIELDS (design
			 * D16/UX U17, corrected by round 7's U18/D21/D26). Round 5 made the STAMP
			 * `shrink-0` and the note the flexible half; at a real 1024x700 window that left
			 * the sentence zero pixels. Both halves shrink PROPORTIONALLY now - that is what
			 * flex does, and it is not a choice either element makes - and the note's `8ch`
			 * floor is what binds once the region drops below about 125px, after which the
			 * stamp is the half that keeps shrinking, ellipsises, and is reached here.
			 * STATED LIMIT, deferred: an `8ch` floor does not by itself guarantee the whole
			 * state-plus-verb phrase - that would need about 168px of floor, and design's
			 * reason for not gating it is that the state is legible at every width (U20's
			 * 27px region is the exception, where it hard-clips) and both full strings are
			 * in this tooltip and the accessible description. NO PREFIX ON THE FIGURE: the
			 * stamp's own string already begins "Modified", and "Last modified Modified
			 * …" stuttered in every state (design D17).
			 */}
			<Tooltip
				content={[detail, stamp].filter(Boolean).join(" · ")}
				side="bottom"
				delayDuration={1200}
			>
				<div
					// biome-ignore lint/a11y/noNoninteractiveTabindex: this is a scroll container, which is the one non-interactive role a tab stop is for - D11's keyboard reader needs it to reach the sentence when it truncates, and it carries no action.
					tabIndex={0}
					/*
					 * NO SCROLL INSIDE THE ROW (design round 4, D10; UX U15). Round 3
					 * gave this region `overflow-x-auto` to make the truncation reachable
					 * by keyboard, and traded a mid-glyph clip with no ellipsis for a
					 * scrollbar that is a LAYOUT BOX: it grew the region, jumped the row's
					 * text 4px on 3px of overflow, and still left the actionable clause off
					 * screen. The sentence truncates with an ellipsis instead, its full
					 * text is in the tooltip and the accessible description, and the `p-0.5`
					 * is the room the focus ring needs to paint all four sides (D11).
					 */
					className={cn(
						"flex min-w-0 flex-1 items-center gap-2 overflow-hidden p-0.5",
					)}
					data-tour-tag="canvas-document-freshness-region"
				>
					{/*
					 * THE NOTE HAS A FLOOR AND THE STAMP YIELDS BELOW IT (UX round 6, U18,
					 * superseding round 4's U15). Round 5 protected the stamp absolutely, and at a
					 * real 1024x700 window that left the hold sentence ZERO pixels: the 244px stamp
					 * fills the region, the note's box falls outside it, and the reader sees a
					 * timestamp while the autosave is paused. The stamp is the half that gives way
					 * now - it ellipsises, and the tooltip carries its figure as well as the
					 * sentence - while the note keeps a floor of 8ch, about a state and its verb.
					 */}
					<span
						className={cn(
							"min-w-0 truncate whitespace-nowrap text-meta text-ink-muted tabular-nums",
						)}
						data-tour-tag="canvas-document-modified"
					>
						{dateText === null ? (
							stamp
						) : (
							<>
								<bdi>{t("ui.canvas.files.modified")}</bdi> <bdi>{dateText}</bdi>
								{clockIsTail && (
									<>
										{" "}
										<bdi dir="ltr">{clock}</bdi>
									</>
								)}
							</>
						)}
					</span>
					{/*
					 * THE ANNOUNCEMENT IS A SEPARATE, ALWAYS-MOUNTED REGION (UX round 1,
					 * U6): a live region has to exist BEFORE the text it announces arrives,
					 * and this row's text appears and disappears with the file's state, so
					 * it cannot be the region itself. `output` with `aria-live` is the shape
					 * this app already uses for exactly this (`older-history-slot.tsx`).
					 */}
					<output
						id={announcementId}
						className="sr-only"
						aria-live="polite"
						data-tour-tag="canvas-document-freshness-announcement"
					>
						{note ?? ""}
					</output>
					{note ? (
						<span
							/*
							 * THE NOTE'S FLOOR (UX round 6, U18 / design D21). 8ch is about a state and
							 * its verb, and above it the note keeps its ground while the stamp shortens -
							 * which is what stops a reader seeing `C…` while the autosave is paused. Below
							 * the floor the note truncates like anything else.
							 */
							className={cn(
								"min-w-[8ch] truncate whitespace-nowrap text-meta text-ink-muted",
							)}
							data-tour-tag="canvas-document-freshness-note"
						>
							{note}
						</span>
					) : null}
				</div>
			</Tooltip>
			<div className={cn("shrink-0")}>
				<Tooltip content={controlLabel}>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label={controlLabel}
						aria-describedby={note ? announcementId : undefined}
						disabled={refreshing}
						onClick={refresh}
						data-tour-tag="canvas-refresh-file-button"
					>
						<RefreshCw aria-hidden="true" />
					</Button>
				</Tooltip>
			</div>
		</div>
	);
};
