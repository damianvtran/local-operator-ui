import type { AskScope } from "@features/chat/ask-queue";
import { AsksScopeIcon } from "@features/chat/components/asks/asks-scope-icon";
import type {
	McpServerRow,
	RunDetails,
} from "@features/chat/components/run-details/run-detail-model";
import { RunDetailsTrigger } from "@features/chat/components/run-details/run-details-trigger";
import { Badge, countLabel } from "@shared/components/ui";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { displayChord } from "@shared/keymap/keymap-chord";
import type { ActionId } from "@shared/keymap/keymap-registry";
import { cn } from "@shared/lib/utils";
import { useCanvasStore } from "@shared/store/canvas-store";
import {
	resolveDrawnRightSlotPane,
	useUiPreferencesStore,
} from "@shared/store/ui-preferences-store";
import {
	FileText,
	FolderKanban,
	GitPullRequest,
	Globe,
	SquareTerminal,
} from "lucide-react";
import {
	type FC,
	type KeyboardEvent as ReactKeyboardEvent,
	memo,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { t } from "../../../../../i18n/messages";
import { rendererPlatform } from "../../../mini-view/renderer-platform";
import {
	type PanelRailActionContext,
	togglePanelRailItem,
} from "./panel-rail-actions";
import { PanelRailItem, PanelRailRovingContext } from "./panel-rail-item";
import {
	PANEL_RAIL_ORDER,
	askRailLabels,
	browserRailLabels,
	canvasRailLabels,
	codeRailLabels,
	consoleRailLabels,
	projectsRailLabels,
} from "./panel-rail-model";

export type PanelRailProps = {
	/** The conversation, or null on a draft (the asks door's scope reads it). */
	sessionId: string | null;
	/**
	 * WHICH CONSOLE THE CONSOLE ITEM OPENS, from the page's `consoleOwnerForView`
	 * — the same rule the pane it opens is scoped by. It stops agreeing with
	 * `sessionId` between a draft's create and its accepted first send, which is
	 * exactly when a request filed against the transcript would be ignored by
	 * the mounted pane (agent review round 2, R2a).
	 *
	 * Absent means “derive it from `sessionId`”, the legacy reading for callers
	 * with no draft view (the stories and fixtures).
	 */
	consoleOwner?: string | null;
	/**
	 * The session's run view model, or null before the frame is read or on a draft.
	 * The Run details item is present either way; null only bares its label.
	 */
	runDetails: RunDetails | null;
	/** The MCP rows the run panel renders: the trigger's second acknowledgement ledger. */
	mcpServers: readonly McpServerRow[];
	/** Whether the run panel is showing its list (the dot's acknowledgement rule). */
	listOnScreen: boolean;
	/** The child whose reader the run panel has open, or null. */
	readerChildId: string | null;
	/** Approvals THIS conversation's agent waits on (the browser item's badge). */
	browserAttentionCount: number;
	/**
	 * The outstanding asks the item's scope carries - what the BADGE counts.
	 *
	 * THE OUTSTANDING SET, decided rather than inherited (design round 1, D3, moved
	 * here with the mark in #896): the ANSWERABLE rows are the user's to act on, so
	 * the mark is an attention mark; a settled or lapsed ask offers nothing (D10) and
	 * its number belongs to the drawer's filter, not a door. The number is the drawer's
	 * own view (`askAttentionCount` / `fleetAsks.outstanding`), not a second tally.
	 */
	askCount: number;
	/**
	 * This conversation's unread notification updates (decisions D9): added to
	 * the badge and named separately in the accessible name. 0 when the backend
	 * does not serve the reel, which leaves the door exactly as it was.
	 */
	askUpdates?: number;
	/**
	 * Which queue the item's press opens - this conversation's or the fleet's -
	 * riding the same `setAskDrawerOpen(open, scope)` seam the drawer reads.
	 */
	askScope: AskScope;
	/** Console completions not yet looked at, and whether they still pulse. */
	consoleUnseenCount: number;
	consoleUnseenPulsing: boolean;
	/**
	 * Running console surfaces in THIS conversation, as the pane published them.
	 *
	 * THE ACTIVE TREATMENT FOLLOWS LIVENESS, not the pane's flag (operator report,
	 * 2026-10-21: "0 live" still painted the console item as the active one). The
	 * item is lit only when the slot holds the console AND a process is running; an
	 * open pane showing restored history is a reader, not an active terminal, and
	 * pressing the unlit item asks for a live one (`togglePanelRailItem`).
	 */
	consoleLiveCount: number;
	/** Files the conversation has been seen to mention (the canvas item's dot). */
	fileCount: number;
	/** Rows in the ledger's Opened group (the name and tooltip clauses, §8). */
	codeOpened: number;
	/** Rows in the ledger's Mentioned group. */
	codeMentioned: number;
	/** Optional total ledger count for compact `summary_only` payloads lacking an opened/mentioned split. */
	codeTotal?: number;
	/**
	 * Any opened row with findings open or checks failing - the rail's attention
	 * dot, §G.2 - as the CAUSE string (`checks failing` / `findings open` /
	 * both) so the tooltip and the announced name say what is actually wrong
	 * (design round 1, D5 / UX round 1, U6). Null when nothing needs attention.
	 */
	codeAttention: string | null;
	/**
	 * The canvas store's key for this conversation (the chat's `agentId`), or
	 * null where there is no canvas (a story without one). The projects door
	 * reads the canvas's view through it; see `PanelRailActionContext`.
	 */
	canvasConversationId?: string | null;
	/**
	 * How many projects this conversation is linked to (0 on a draft, before
	 * the read, or on a backend without `projects_by_session`). A TOTAL, so it
	 * rides the names and a quiet dot, never the accent count badge
	 * (AGENTS.md: attention counts use the badge, totals use the subtle mark).
	 */
	linkedProjectCount?: number;
};

const ROW_KEYS = new Set(["ArrowUp", "ArrowDown", "Home", "End"]);

/**
 * THE PANEL RAIL (#872, #896, #927): the seven doors to the window's right slot, as one
 * vertical column at the window's trailing edge.
 *
 * WHAT IT REPLACES. The Run details, Browser, Console and Canvas triggers lived in
 * the chat header's action cluster and followed two different open-state contracts
 * (the browser stayed and flipped its label; the console and canvas hid while their
 * pane was open), shed in a ladder as the header narrowed, and so answered "which
 * panel is this" nowhere. A rail is permanent: it never sheds, every item is always
 * where it was, and the lit item IS the answer. The header keeps its `...` menu,
 * which now carries ALL FIVE panel entries for keyboard users and narrow windows
 * (#896 gave it the asks row when the asks trigger - the last door still in the
 * header - moved onto the rail with its four siblings).
 *
 * LIT MEANS "THIS IS WHAT IS DRAWN IN THE SLOT", not "this flag is up". The store's
 * flags are preferences that outlive the route that can draw them; the selector
 * (`resolveDrawnRightSlotPane`) answers from the claim AND the route facts, so a
 * claimed-but-undrawable pane lights nothing. While the Asks drawer holds the slot
 * the answer is `"ask"` and the ASK ITEM is the lit one (#896): the drawer is what
 * is drawn, so the item that opened it says so - before the move this state lit
 * nothing on the rail and the only sign of what was open lived in the header. A
 * press on any OTHER item is a swap (`claimRightSlot` clears the ask flag and
 * forfeits the borrow); a press on the ask item itself is the same door in both
 * directions - it closes its own drawer, or replaces the other scope's open - and,
 * being a close the user asked for, it leaves the SLOT EMPTY rather than handing a
 * borrowed pane back (#1079, the one sibling item that used to swap instead of
 * close).
 *
 * ALL SEVEN DOORS ARE ALWAYS PRESENT, AND A PANE THAT CANNOT ACT SAYS WHY (the
 * always-visible rail, D1; it retires #872/#896/#927's "absent, not disabled"). A
 * door that came and went with the conversation's state flickered on every
 * conversation switch and every reconnect gap, and a user could not learn where
 * anything was. So the rail never changes shape: Run details on a draft or before
 * the frame is read, Console on a draft, Code review on a draft or a backend
 * without `features.code_requests`, and an asks queue the runtime does not serve
 * each open their pane, and the pane says why it has nothing to show. Not
 * disabled either: a disabled glyph cannot say why it is disabled. Only the lit
 * state and the marks vary.
 *
 * ONE TAB STOP. It is a vertical `toolbar`: the roving item carries `tabIndex=0`,
 * ArrowUp/ArrowDown walk the items, Home/End take the ends, and focus entering the
 * rail by any route (Tab, a click) makes that item the roving one. Bounded rather
 * than wrapping, the checkpoint rail's precedent (`checkpoint-rail.tsx`). It is NOT
 * an F6 region (`CHAT_REGIONS`): the header's `...` menu is the in-region door, and
 * adding a region is the UX round's call, not an accident of this component.
 *
 * THE PRINTED CHORDS ARE THE REGISTRY'S (issue #928). Each item's tooltip and
 * accessible name print its BOUND chord — the user's override when one exists,
 * the registry default otherwise — through the same lookup the dispatcher reads,
 * so what an item promises and what runs cannot drift. The canvas's shipped
 * `Cmd+Shift+C` is now `panel.canvas`'s default rather than a hand-kept
 * constant; the chord's listener moved out of the header into the one router
 * (`useKeymapShortcuts`) the same change mounted.
 */
export const PanelRail: FC<PanelRailProps> = memo(
	({
		sessionId,
		consoleOwner,
		runDetails,
		mcpServers,
		listOnScreen,
		readerChildId,
		browserAttentionCount,
		askCount,
		askUpdates = 0,
		askScope,
		consoleUnseenCount,
		consoleUnseenPulsing,
		consoleLiveCount,
		fileCount,
		codeOpened,
		codeMentioned,
		codeTotal,
		codeAttention,
		canvasConversationId = null,
		linkedProjectCount = 0,
	}) => {
		useI18nLocale();
		const drawn = useUiPreferencesStore(resolveDrawnRightSlotPane);
		/*
		 * THE CANVAS SLOT HAS TWO DOORS since the projects item (operator,
		 * 2026-11-15), and exactly one is lit: Projects while the canvas is drawn on
		 * its Projects view, Canvas for every other view. Read here because "which
		 * view" is the canvas store's fact, not the slot's.
		 */
		const canvasOnProjects = useCanvasStore((state) =>
			canvasConversationId
				? state.conversations[canvasConversationId]?.viewMode === "projects"
				: false,
		);
		/*
		 * THE ASKS FLAGS ARE READ HERE because the item's lit state and tooltip verb
		 * are the two readings of them (`askRailLabels` below); the other five items
		 * read their panes' state through the toggle functions at press time, and the
		 * lit state through `drawn` — one writer, two doors.
		 */
		const isAskDrawerOpen = useUiPreferencesStore((s) => s.isAskDrawerOpen);
		const askDrawerScope = useUiPreferencesStore((s) => s.askDrawerScope);
		/*
		 * THE BOUND CHORDS (issue #928): every item's cap is derived from the
		 * registry's EFFECTIVE chord — the user's override when one exists, the
		 * action's default otherwise — so a rebind in Settings moves the tooltip and
		 * the accessible name with it, and the printed chord is by construction the
		 * one the router answers (one lookup, two consumers).
		 */
		const bindings = useUiPreferencesStore((s) => s.shortcutBindings);
		const platform = useMemo(rendererPlatform, []);
		const capFor = (actionId: ActionId) =>
			displayChord(actionId, bindings, platform);
		/* The context the shared toggles read: the conversation the view is showing,
	   the console's OWN owner (a different fact mid-send, R2a), and the queue this
	   route's ask door opens. */
		const actionContext: PanelRailActionContext = {
			sessionId,
			consoleOwner,
			askScope,
			canvasConversationId,
		};

		const rootRef = useRef<HTMLDivElement | null>(null);
		const [present, setPresent] = useState<ReadonlySet<string>>(
			() => new Set<string>(),
		);
		const [rovingId, setRovingId] = useState<string | null>(null);
		const register = useCallback((id: string) => {
			setPresent((previous) => new Set(previous).add(id));
			return () =>
				setPresent((previous) => {
					const next = new Set(previous);
					next.delete(id);
					return next;
				});
		}, []);
		/* The roving item is the last one focused while it exists, else the first in the
	   rail's fixed order - so the rail always has exactly one tab stop, including
	   while the items are still registering on mount. */
		const roving =
			rovingId !== null && present.has(rovingId)
				? rovingId
				: (PANEL_RAIL_ORDER.find((id) => present.has(id)) ?? null);
		const context = useMemo(() => ({ roving, register }), [roving, register]);

		const items = () =>
			Array.from(
				rootRef.current?.querySelectorAll<HTMLElement>(
					"[data-panel-rail-item]",
				) ?? [],
			);
		const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
			if (!ROW_KEYS.has(event.key)) return;
			if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
				return;
			const list = items();
			const at = list.indexOf(document.activeElement as HTMLElement);
			if (at < 0) return;
			const next =
				event.key === "Home"
					? 0
					: event.key === "End"
						? list.length - 1
						: Math.max(
								0,
								Math.min(
									list.length - 1,
									at + (event.key === "ArrowUp" ? -1 : 1),
								),
							);
			event.preventDefault();
			list[next]?.focus();
		};
		const onFocus = (event: React.FocusEvent<HTMLDivElement>) => {
			const id = (event.target as HTMLElement).dataset?.panelRailItem;
			if (id) setRovingId(id);
		};

		/*
		 * FOCUS RETURNS TO THE ITEM A PANEL WAS OPENED FROM when the panel closes and
		 * took the focus with it - the three header effects (canvas, browser, console)
		 * merged into one keyed on the drawn pane. The pane's own close button unmounts
		 * under the keyboard and the browser drops focus on `<body>`; that signature, and
		 * only that, is what claims it back. Focus anywhere else means the user pressed
		 * something else on the way (the composer, another item, the command palette),
		 * and yanking it back would undo their own click. Never on first mount (the ref
		 * starts at the current answer), and only when the slot is now EMPTY: a swap to
		 * another pane or to the Asks drawer is the user choosing, not a close.
		 *
		 * TWO PANES ARE EXCLUDED FROM THIS EFFECT, and in both cases the reason is
		 * that each runs the identical return from its OWN owner: the RUN trigger
		 * (which also owns the ledger, and adds a second guard for focus left inside
		 * the pane), and the ASKS DRAWER. The drawer is the one whose door may be the
		 * composer chip, it keeps its own record of the door it was opened by, and
		 * this effect cannot see which door that was - so since #896 put an ask item
		 * on the rail this effect found SOMETHING to focus (the item) whenever the
		 * drawer closed under the keyboard, and pre-empted the drawer's own return
		 * for the chip door (round-1 F1/Q2: focus landed on the rail item instead of
		 * the chip). React runs this effect's focus write inside the same commit in
		 * which the drawer's cleanup queues its return microtask, and microtasks
		 * cannot run between the two, so the drawer's return can never win while
		 * this effect is allowed to act.
		 */
		const previouslyDrawn = useRef(drawn);
		useEffect(() => {
			const before = previouslyDrawn.current;
			previouslyDrawn.current = drawn;
			if (
				drawn !== null ||
				before === null ||
				before === "run" ||
				before === "ask"
			)
				return;
			if (document.activeElement !== document.body) return;
			rootRef.current
				?.querySelector<HTMLElement>(`[data-panel-rail-item="${before}"]`)
				?.focus();
		}, [drawn]);

		const browser = browserRailLabels(
			drawn === "browser",
			browserAttentionCount,
			capFor("panel.browser"),
		);
		/*
		 * THE VERB IS THE ITEM'S OWN SCOPE, THE LIT STATE IS THE SLOT'S (#896,
		 * round-1 N1). While the OTHER scope's drawer is carried onto this
		 * conversation the item is the lit one (the drawer holds the slot, so
		 * `pressed` reads `drawn === "ask"`) - but its press RE-SCOPES rather than
		 * closes, so the tooltip must read `Open` (the action the press will take,
		 * which is the header trigger's own semantics before the move) even while
		 * `aria-pressed` says "this surface is up". The two readings are passed
		 * deliberately as two different facts.
		 */
		const ask = askRailLabels(
			isAskDrawerOpen && askDrawerScope === askScope,
			askScope,
			askCount,
			capFor("panel.ask"),
			askUpdates,
		);
		const consoleActive = drawn === "console" && consoleLiveCount > 0;
		/*
		 * THE LABEL FOLLOWS THE PRESS, NOT THE LIGHT (m-5). The item toggles the pane
		 * whenever it is drawn, so an unlit history/draft pane still says "Close console"
		 * and its tooltip matches the act. `consoleActive` stays the paint and
		 * `aria-pressed` fact; conflating them made the label promise an open while the
		 * press closed.
		 */
		const terminal = consoleRailLabels(
			drawn === "console",
			consoleUnseenCount,
			capFor("panel.console"),
		);
		const canvasLit = drawn === "canvas" && !canvasOnProjects;
		const projectsLit = drawn === "canvas" && canvasOnProjects;
		const canvas = canvasRailLabels(
			canvasLit,
			fileCount,
			capFor("panel.canvas"),
		);
		const projects = projectsRailLabels(projectsLit, linkedProjectCount);
		const code = codeRailLabels(
			drawn === "code",
			codeOpened,
			codeMentioned,
			codeAttention,
			capFor("panel.code"),
			codeTotal,
		);

		return (
			<PanelRailRovingContext.Provider value={context}>
				<div
					ref={rootRef}
					role="toolbar"
					aria-orientation="vertical"
					aria-label={t("ui.shell.panel_rail.panels")}
					data-panel-rail=""
					data-glass-region="sidebar"
					onKeyDown={onKeyDown}
					onFocus={onFocus}
					className={cn(
						"relative flex h-full w-full flex-col items-center gap-1 bg-surface",
						/*
						 * ONE SEAM ON THE RAIL'S EDGE, AND IT IS NOT ON THIS ELEMENT (B1). The
						 * boundary is the TONE STEP - `surface` against the slot's `elevated` (a
						 * pane open) or the conversation's `canvas` (no pane) - plus one 1px
						 * `hairline` at 75% (`panel-edge.tsx`, 2026-10-30). The step alone is a
						 * field-floor separation (min 2.05 `sage` with the pane closed, 2.02
						 * `arcade` with it open; 2.77/3.29 and 2.32/2.50 for
						 * `localOperatorDark`/`Light`), and the operator's 2026-10-30 report is
						 * that it does not read in light themes.
						 *
						 * THE SEAM IS MOUNTED BY THE SHELL ON THIS RAIL'S HOST, NOT HERE. This
						 * root is the host's `panel-top-pad` CONTENT box, so it starts at the pad:
						 * an `inset-y-0` child of it began the seam at y=32 on macOS - the exact
						 * mid-air line this change exists to remove (agent review round 1, B1).
						 * `chat-layout.tsx`'s `data-panel-rail-host` is the full-height box that
						 * paints the rail's ground, and it carries the `relative` and the
						 * `<PanelEdge side="start" />`; `panel-rail-frame.tsx` mirrors that for
						 * the story harnesses.
						 *
						 * IT IS NOT A BORDER ON THIS ROOT, WHICH IS WHY THIS ROOT'S CLASS LIST
						 * STILL CARRIES NO RULE. The `border-l border-hairline` that used to sit
						 * here drew from y=32 down - the "doesn't go all the way up" seam - and a
						 * border would also take a pixel from a 44px column. `PanelEdge` states
						 * the mechanism and its measurements; `panel-edge.tsx` also records why
						 * the rail's earlier "borderless" round was the right call for the border
						 * and the wrong one as a permanent rule. `scripts/pane-slot-ground.test.mjs`
						 * pins both halves: no rule utility on this root, and the seam element
						 * mounted on the host.
						 */
						/*
						 * THE FIRST ITEM'S TOP IS THE CAPTION INSET PLUS 4px, set as PADDING (design
						 * round 1, D3). It was a flex child strut of `max(4px, inset)` followed by
						 * the container's own `gap-1`, so with no inset the first item sat at 8px,
						 * not the 4px a 40px row centres a 32px control with: its glyph centred on
						 * y=56 against the `...`, the pane's close and the scope switch on y=52.
						 * Padding has no gap after it, so the item is at exactly 4px with no inset
						 * and at inset + 4px under the OS buttons (Windows/Linux: 44px, as before).
						 */
						"pt-[calc(var(--chrome-inset-end-h)+0.25rem)]",
					)}
				>
					{/*
					 * THE TOP CLEARANCE, and the drag handle with it. On Windows and Linux the
					 * OS caption buttons are drawn into the window's top-right corner, which is
					 * now this rail's top: `--chrome-inset-end-h` is the caption area's height
					 * there and 0 everywhere the OS draws nothing, and the container's padding
					 * (above) keeps the first item that far plus 4px below the top.
					 * `data-titlebar-drag` because the strip is empty chrome a frameless window
					 * must be movable by; the items opt back out. ABSOLUTE, so it is out of the
					 * flex flow and adds no gap of its own (the D3 defect was a strut IN the flow).
					 */}
					<div
						aria-hidden="true"
						data-titlebar-drag=""
						className="absolute inset-x-0 top-0 h-[calc(var(--chrome-inset-end-h)+0.25rem)]"
					/>
					<RunDetailsTrigger
						details={runDetails}
						mcpServers={mcpServers}
						listOnScreen={listOnScreen}
						readerChildId={readerChildId}
					/>
					<PanelRailItem
						id="ask"
						label={ask.tooltip}
						ariaLabel={ask.aria}
						/*
						 * THE STATE THE HEADER COULD NOT SHOW (#896): while the drawer holds
						 * the slot the answer is `"ask"` (`resolveDrawnRightSlotPane`), and this
						 * is the item that says so. Before the move the asks door sat in the
						 * header and the rail lit nothing for this state - the defect the issue
						 * names.
						 */
						pressed={drawn === "ask"}
						/*
						 * THE HEADER'S OLD DOOR, verbatim: toggle in THIS item's scope - a press
						 * while this scope is open closes, a press while the OTHER scope is open
						 * replaces the scope (open=true for this one), and the store's
						 * `claimRightSlot` does the swap clearing. The sequence lives in the
						 * shared toggle since #928, because the chord performs the same press
						 * and two spellings of it would drift.
						 *
						 * AND THE CLOSE IS THE SAME DOOR IN BOTH DIRECTIONS (#1079): this item is
						 * one of six siblings, five of which close the slot on a press while lit,
						 * so its close asks for an EMPTY SLOT rather than letting the drawer
						 * withdraw and hand the borrowed pane back - the shared toggle passes
						 * `dismissSlot`, and the withdraw-kind closes do not.
						 */
						onClick={() => togglePanelRailItem("ask", actionContext)}
						/* The drawer's focus-return anchor and Escape door (#820/#835): the tag

						   moved with the control, value unchanged - four harnesses, the tour and
						   the driver attach to it. */
						data-tour-tag="ask-pane-trigger"
						/* WHICH QUEUE THIS DOOR OPENS, on the element, so the scope-legibility
						   claim (UX round 1, U3) is assertable rather than read off pixels: a rig
						   compares this attribute AND the glyph between the two scopes. */
						data-ask-scope={askScope}
					>
						<AsksScopeIcon scope={askScope} aria-hidden={true} />
						{askCount + askUpdates > 0 && (
							/*
							 * THE COUNT IN THE RAIL'S OWN REGISTER (#896, the issue's "styled like
							 * the Browser and Console counts already on the rail"). The browser
							 * item's block above states the geometry (design round 1, D4) and why
							 * the ring names `surface`; this mark is that block's numbers with the
							 * ask lane's count, capped at the glyph exactly as the browser's is.
							 * The header trigger wore the quieter `attentionQuiet`; on the rail
							 * the sibling count wears `attention`, and the issue asks this mark to
							 * match it - if the design round prefers the quiet register, this
							 * block is where the change lands.
							 */
							<span className="pointer-events-none absolute -top-0.5 -end-0.5 flex">
								<Badge
									variant="attention"
									shape="pill"
									size="count"
									className="h-3.5 min-w-3.5 px-0.75 text-meta-sm leading-none ring-2 ring-surface"
									data-tour-tag="ask-pane-badge"
								>
									{countLabel(askCount + askUpdates, 9)}
								</Badge>
							</span>
						)}
					</PanelRailItem>
					<PanelRailItem
						id="browser"
						label={browser.tooltip}
						ariaLabel={browser.aria}
						pressed={drawn === "browser"}
						onClick={() => togglePanelRailItem("browser", actionContext)}
						data-tour-tag="browser-pane-trigger"
					>
						<Globe aria-hidden={true} />
						{browserAttentionCount > 0 && (
							/*
							 * A SMALLER MARK, ANCHORED OUT AT THE CORNER (design round 1, D4; QA Q2
							 * is the same root). The 16px mark hung 4px past a 32px control whose
							 * glyph is 16px centred, so it covered ~17% of the globe at 1-9 and ~40%
							 * at "9+", and the capped pill's ring reached the window's edge. The
							 * header's `-top-2.5 -right-2.5` is not available in a 44px rail (6px
							 * of gutter to the window: (44 - 32) / 2), so of design's three answers this takes
							 * "a smaller size": a 14px mark anchored at -2px/-2px of the control,
							 * which puts its top ON the rail's own top edge (the item is 4px below
							 * it, so the 2px ring starts at the host's edge and spills nothing into
							 * the lane) and its 2px ring 2px inside the host's trailing edge. It
							 * overlaps the glyph's box by 4px vertically only (measured in the
							 * stories: ~6% of the glyph at 1-9, ~18% at "9+", against ~17% / ~40%). The
							 * count stays whole in the accessible name and the tooltip, and the
							 * glyph's own cap ("9+") is unchanged. `ring-surface` because the ring
							 * names the ground BEHIND the badge, and that is the rail's.
							 */
							<span className="pointer-events-none absolute -top-0.5 -end-0.5 flex">
								<Badge
									variant="attention"
									shape="pill"
									size="count"
									className="h-3.5 min-w-3.5 px-0.75 text-meta-sm leading-none ring-2 ring-surface"
									data-tour-tag="browser-pane-badge"
								>
									{countLabel(browserAttentionCount, 9)}
								</Badge>
							</span>
						)}
					</PanelRailItem>
					<PanelRailItem
						id="console"
						label={terminal.tooltip}
						ariaLabel={terminal.aria}
						pressed={consoleActive}
						onClick={() => togglePanelRailItem("console", actionContext)}
						data-tour-tag="console-pane-trigger"
					>
						<SquareTerminal aria-hidden={true} />
						{consoleUnseenCount > 0 && (
							<span
								aria-hidden="true"
								className={cn(
									"absolute top-1 end-1 size-1.5 rounded-full",
									consoleUnseenPulsing
										? "bg-accent animate-pulse-visible"
										: "bg-ink-muted",
								)}
								data-tour-tag="console-pane-blip"
							/>
						)}
					</PanelRailItem>
					<PanelRailItem
						id="canvas"
						label={canvas.tooltip}
						ariaLabel={canvas.aria}
						pressed={canvasLit}
						onClick={() => togglePanelRailItem("canvas", actionContext)}
						data-tour-tag="open-canvas-button"
					>
						<FileText aria-hidden={true} />
						{fileCount > 0 && (
							<span
								aria-hidden="true"
								className="absolute top-1 end-1 size-1.5 rounded-full bg-ink-muted"
							/>
						)}
					</PanelRailItem>
					{/*
					 * THE CODE REVIEW DOOR, LAST (§M.1). It is present on every chat route (D3):
					 * on a draft or a backend without `features.code_requests` its pane opens
					 * to a notice saying why, and the pane's own query never mounts there, so
					 * the door costs no request against a backend that cannot answer it.
					 *
					 * The dot is the attention mark (§G.2): a REAL open row (relation
					 * `opened`) with findings open or CI failing. It borrows the console's
					 * unseen-dot geometry exactly - a 1.5-size dot at the item's corner - and
					 * stays `ink-muted` rather than a semantic ink, so it reads as "worth a
					 * look" rather than "something failed"; the pane states which and why.
					 * No count badge: counts live in the name (§G.2's own ruling - the
					 * browser/ask badges count work WAITING on the user, and findings-open is
					 * in flight, not blocking).
					 */}
					<PanelRailItem
						id="code"
						label={code.tooltip}
						ariaLabel={code.aria}
						pressed={drawn === "code"}
						onClick={() => togglePanelRailItem("code", actionContext)}
						data-tour-tag="code-pane-trigger"
					>
						<GitPullRequest aria-hidden={true} />
						{codeAttention !== null && (
							<span
								aria-hidden="true"
								data-code-review-attention=""
								className="absolute top-1 end-1 size-1.5 rounded-full bg-ink-muted"
							/>
						)}
					</PanelRailItem>
					<PanelRailItem
						id="projects"
						label={projects.tooltip}
						ariaLabel={projects.aria}
						/*
						 * LIT ONLY ON THE PROJECTS VIEW (see `canvasOnProjects`): the canvas
						 * item above is lit for every other view, so one slot never lights two
						 * doors. ALWAYS PRESENT, like every door (D1): on a draft or an older
						 * runtime the view it opens says why it is empty.
						 */
						pressed={projectsLit}
						onClick={() => togglePanelRailItem("projects", actionContext)}
						data-tour-tag="canvas-projects-trigger"
					>
						<FolderKanban aria-hidden={true} />
						{linkedProjectCount > 0 && (
							/* The canvas item's quiet total mark, for the same kind of fact. */
							<span
								aria-hidden="true"
								data-linked-projects-mark=""
								className="absolute top-1 end-1 size-1.5 rounded-full bg-ink-muted"
							/>
						)}
					</PanelRailItem>
				</div>
			</PanelRailRovingContext.Provider>
		);
	},
);
PanelRail.displayName = "PanelRail";
