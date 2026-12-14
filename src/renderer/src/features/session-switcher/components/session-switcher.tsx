/**
 * The Ctrl+Tab recent-session switcher's overlay.
 *
 * WHY IT TAKES NO FOCUS. The gesture commits on Control's keyUp, so the caret
 * must stay exactly where the reader left it - in the composer, on the sidebar
 * row, in the strip - and the keyUp has to land on the document. A Radix
 * `Dialog` (which the command palette uses) would move focus onto this surface
 * and hand the caret back somewhere chosen by the dialog on close, so this is a
 * plain portal: the panel paints over the app, the keyboard never enters it, and
 * a pointer press on a row commits that row.
 *
 * It is also why nothing here animates in: the panel appears on a held chord and
 * has to be gone the instant the chord is released, and a transition would leave
 * a ghost after the commit. `docs/branding.md` reserves the one shadow for things
 * that leave the flow, which this does.
 *
 * THE ONE THING THAT IS ALWAYS MOUNTED IS THE ANNOUNCEMENT (`output` below). A
 * live region announces a CHANGE, so a node that arrives with its text already in
 * it says nothing in most screen readers: kept mounted and empty while closed,
 * the region speaks the first row when the panel paints and the next row on every
 * step. Focus still never enters the panel - the region is off-screen and takes
 * no focus.
 */

import {
	ChatAsksOutstanding,
	ChatSessionStatus,
	withQueuedAskStatus,
} from "@features/chat/components/chat-session-status";
import { fleetAsksBySession, useFleetAsks } from "@features/chat/fleet-asks";
import { useSuppressBrowserView } from "@shared/browser-view-policy";
import { cn } from "@shared/lib/utils";
import { useMemo } from "react";
import { createPortal } from "react-dom";
import { t } from "../../../../../i18n/messages";
import type { SwitcherRow } from "../session-switcher-model";
import { useSessionSwitcherKeys } from "../use-session-switcher-keys";

export function SessionSwitcher() {
	const { visible, rows, cursor, commitAt, hoverAt } = useSessionSwitcherKeys();
	/*
	 * THE ROW'S STATUS MARK, derived from the queued-ask count like the sidebar's
	 * (`withQueuedAskStatus`): a conversation whose wire code is `answer` because
	 * an ask is QUEUED is not a blocking gate, so this surface must not draw the
	 * amber "Answer needed" bubble for it. The count is the same fleet aggregate
	 * the sidebar reads (`FLEET_ASKS_QUERY_KEY` is one cache entry, so this adds
	 * no poll).
	 *
	 * AND THE ASK MARK THE SIDEBAR DRAWS FOLLOWS THE STATUS MARK (design round 1,
	 * D1). Deriving the status alone left a conversation holding a question as a
	 * bare ring, pixel-identical to one that was not - the switcher is the
	 * "where do I go" surface, so the one fact that makes a row worth opening
	 * cannot live in a tooltip. One glyph per row in every state: `approval`
	 * yields inside the mark itself, which is why the count has to ride the same
	 * read here rather than a second one.
	 */
	const fleetAsks = useFleetAsks();
	const asksBySession = useMemo(
		() => (fleetAsks.rows === null ? null : fleetAsksBySession(fleetAsks.rows)),
		[fleetAsks.rows],
	);
	/* The native browser view paints above ALL DOM, so an overlay that does not
	 * register is invisible wherever a browser pane is on screen. Same funnel as
	 * every dialog (`useSuppressBrowserView`), one id of its own. */
	useSuppressBrowserView(visible, "session-switcher");

	const selected = cursor !== null && visible ? (rows[cursor] ?? null) : null;
	const open = visible && rows.length >= 2;

	return (
		<>
			{/*
			 * THE SELECTION, SPOKEN. Focus stays where the reader is working, so a
			 * screen reader has nothing to follow unless this says it: the row's name and
			 * its place in the list, on the opening press and on every step. `output` with
			 * `aria-live="polite"` is this app's idiom for exactly this
			 * (`older-history-slot.tsx`), and `sr-only` keeps it out of the layout.
			 *
			 * The position is a NUMERAL pair (`2 / 5`), not "2 of 5": prose here would be
			 * a new translated key, and adding one to this surface's namespace would stale
			 * the audit hashes of every locale in it. Digits and a solidus read the same in
			 * all eight shipped locales - the pager in `table-pager.tsx` writes its
			 * position exactly this way.
			 */}
			<output
				aria-live="polite"
				className="sr-only"
				data-session-switcher-announcement=""
			>
				{selected !== null && cursor !== null ? (
					<>
						{titleOf(selected)}, {cursor + 1} / {rows.length}
					</>
				) : null}
			</output>
			{open
				? createPortal(
						<div className="pointer-events-none fixed inset-0 z-50 flex items-start justify-center pt-[18vh]">
							{/* biome-ignore lint/a11y/useSemanticElements: a modal `dialog` element would move focus and trap it, which is the one thing this surface must not do - the chord commits on Control's keyUp. */}
							<div
								role="dialog"
								aria-modal="false"
								aria-label={t("ui.command_palette.palette_search.recents")}
								/* The palette's own list width (`command-palette.tsx`: `w-160`) and
								   its 8 px list inset, so two long titles that share a prefix stay
								   distinguishable here exactly as they are there. `max-w-[90vw]` is
								   the same guard the palette keeps for a narrow window. */
								data-lo-floating=""
								className="pointer-events-auto w-160 max-w-[90vw] rounded-lg bg-elevated p-2 shadow-overlay"
								/* The floating layer's marker (`index.css`, "WINDOW GLASS, ROUND 3"):
								   portalled like the palette, so on glass it takes the panel's
								   fill and the dim-ink rebind instead of staying opaque. */
								data-glass-overlay=""
							>
								{rows.map((row, index) => (
									<SwitcherRowButton
										key={row.sessionId}
										row={
											row.row === null
												? row
												: {
														...row,
														row: withQueuedAskStatus(
															row.row,
															asksBySession?.get(row.sessionId),
														),
													}
										}
										/* The SAME READ, handed to the mark the way the sidebar hands it: the
										   catalogue route never fills `asks_open` (see `ChatAsksOutstanding`),
										   and the derivation above only writes the count into a row on the
										   codes it rewrites - so a row that keeps its own code would draw
										   nothing from the row alone. */
										open={asksBySession?.get(row.sessionId)}
										active={index === cursor}
										onCommit={() => commitAt(index)}
										onHover={() => hoverAt(index)}
									/>
								))}
							</div>
						</div>,
						document.body,
					)
				: null}
		</>
	);
}

/**
 * The row's name: the catalogue's title, or the placeholder for a row that has
 * none yet. One expression for the visible copy and the spoken one, so the two
 * cannot name the same row differently.
 */
function titleOf(row: SwitcherRow): string {
	return row.title ?? t("ui.command_palette.palette_search.untitled_chat");
}

/*
 * THE MENU A CTRL+CLICK RAISES, CAUGHT BEFORE IT LANDS. The row commits on
 * `pointerdown` and the panel unmounts inside that same event, but Chromium
 * raises `contextmenu` AFTER it and hit-tests it against whatever the panel was
 * covering - so the row's own `onContextMenu` cannot run on the commit path, and
 * on macOS the transcript's Copy menu would open over the conversation the press
 * just switched to (agent review round 2, R2-1).
 *
 * A capture-phase listener on `window` is the one place that still sees the
 * event: capture on the window runs before the element under the pointer, so
 * preventing it there keeps the browser's own menu shut - and stopping it
 * there keeps every handler underneath from seeing it at all. Preventing is
 * not enough on its own: Radix's composed trigger skips a prevented event, but
 * a plain `onContextMenu` opens its own menu without checking (agent review
 * round 3, R3-1).
 *
 * ARMED FOR ONE PRESS, NEVER LONGER: it disarms on the first `contextmenu` it
 * swallows, on the next `pointerup`, or at the bound below. A guard that outlived
 * its press would swallow a genuine right-click in the pane the reader has just
 * switched to, which is a worse trade than one unguarded menu.
 */
const PRESS_CONTEXT_MENU_GUARD_MS = 1000;

function guardNextContextMenu(): void {
	let bound = 0;
	function disarm(): void {
		window.clearTimeout(bound);
		window.removeEventListener("contextmenu", onContextMenu, true);
		window.removeEventListener("pointerup", disarm, true);
	}
	function onContextMenu(event: MouseEvent): void {
		event.preventDefault();
		/* So the page's own handlers never run: this listener is capture on the
		   window, the outermost target, and stopping here ends the path before
		   React's root listener or any element handler sees the event. */
		event.stopPropagation();
		disarm();
	}
	bound = window.setTimeout(disarm, PRESS_CONTEXT_MENU_GUARD_MS);
	window.addEventListener("contextmenu", onContextMenu, true);
	window.addEventListener("pointerup", disarm, true);
}

function SwitcherRowButton({
	row,
	open,
	active,
	onCommit,
	onHover,
}: {
	row: SwitcherRow;
	/** The conversation's outstanding ask count, from the fleet aggregate - the
	 * same one the status derivation above used. */
	open?: number | null;
	active: boolean;
	onCommit: () => void;
	onHover: () => void;
}) {
	return (
		<button
			type="button"
			/* Out of the tab order and never focused: this surface is driven by a held
			   chord, and focus belongs to wherever the reader is working. */
			tabIndex={-1}
			aria-current={active ? "true" : undefined}
			/* The row's stable hook for the rigs and for the driver: the id it would
			   open, which the copy above cannot carry. The pointer's own handlers
			   below read it too, to tell a press on a row from a press elsewhere. */
			data-session-id={row.sessionId}
			/* COMMIT ON THE PRESS, not on `click`. On macOS every press here is a
			   Ctrl+click (the overlay only exists while Control is held), Chromium
			   turns that into `contextmenu` and fires NO `click` at all - so the click
			   handler this replaces could never run on the operator's platform. */
			onPointerDown={(event) => {
				if (event.button !== 0) return;
				event.preventDefault();
				/* Before the commit, because the commit is what unmounts this row: the
				   menu Chromium raises next lands on whatever was underneath it. */
				guardNextContextMenu();
				onCommit();
			}}
			/* The pointer must not take the caret either - the panel is up for as long
			   as Control is held, and a button that stole focus would leave it on a node
			   that unmounts the moment the row is committed. */
			onMouseDown={(event) => event.preventDefault()}
			/* A MENU WHILE THIS ROW IS STILL MOUNTED - a press that does not commit
			   (button 2, or a right-click that leaves the panel up). The Ctrl+click that
			   DOES commit unmounts the row inside `pointerdown`, so its `contextmenu`
			   never reaches here; the window guard armed there holds it
			   (`guardNextContextMenu`). */
			onContextMenu={(event) => event.preventDefault()}
			/* THE POINTER MOVES THE SELECTION ONLY WHEN IT ACTUALLY MOVES, the palette's
			   own spelling (`onMouseMove`, `command-palette.tsx`): Chromium raises
			   `pointerover`/`pointerenter` on an element inserted under a STATIONARY
			   cursor, so an enter handler would replace the opening selection before the
			   reader touched anything - and here the release IS the commit, so a resting
			   pointer would open a row nobody chose (design round 2, D6). A real move
			   still selects, which is what shows the row a press would commit. */
			onMouseMove={onHover}
			className={cn(
				"flex h-9 w-full items-center gap-3 rounded-sm px-2 text-left",
				/* The active row is a ground step with its own edge, the palette's own
				   selection pair (`command-palette.tsx`), so the two lists mark the same
				   gesture the same way. */
				active
					? "bg-sunken outline-solid outline-1 -outline-offset-1 outline-control"
					: "bg-transparent",
			)}
		>
			{row.row === null ? (
				/* A conversation with no catalogue row yet (just created, catalogue read
				   still in flight). The slot keeps the title's left edge aligned with
				   every other row rather than inventing a mark for "unknown". */
				<span aria-hidden="true" className="size-4 shrink-0" />
			) : (
				<ChatSessionStatus row={row.row} variant="badge" separateAsks />
			)}
			{/*
			 * THE ONE ASK MARK, in the slot the sidebar gives it: beside the status mark
			 * and before the title (design round 1, D1). It draws nothing at zero and
			 * nothing on an approval row (the status cell's amber bubble already spends
			 * the glyph), so a row without a question keeps today's title edge and the
			 * status slot stays the first column on every row. Its `aria-label` is what
			 * puts the count in this button's accessible name - the row has no name of
			 * its own - so a screen reader hears "1 ask" where it used to hear nothing.
			 */}
			{row.row !== null && <ChatAsksOutstanding row={row.row} open={open} />}
			{/* A placeholder reads quieter than a name: this row's title is missing, not
			   called "Untitled chat". `text-ink-muted` still clears the 4.5:1 text floor
			   on this panel in both themes. */}
			<span
				className={cn(
					"min-w-0 flex-1 truncate text-body-sm",
					row.title === null ? "text-ink-muted" : "text-ink",
				)}
			>
				{titleOf(row)}
			</span>
		</button>
	);
}
