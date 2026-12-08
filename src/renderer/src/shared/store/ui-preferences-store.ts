/**
 * Store for managing UI preferences
 *
 * This store keeps track of user interface preferences such as sidebar collapse state,
 * theme selection, and provides methods to update these preferences.
 */

import {
	type AgentAvatarSize,
	DEFAULT_AGENT_AVATAR_SIZE,
} from "@features/chat/agent-avatar-size";
import type { AskScope } from "@features/chat/ask-queue";
import {
	CANVAS_PANE_MIN_PX,
	CHAT_PANE_MIN_PX,
	RIGHT_SLOT_MAX_PX,
	SIDEBAR_DEFAULT_WIDTH,
	SIDEBAR_MAX_WIDTH,
	SIDEBAR_MIN_WIDTH,
	canvasDockWidth,
} from "@features/chat/chat-sidebar-layout";
import {
	DEFAULT_SIDEBAR_VIEW,
	type SidebarView,
} from "@features/chat/chat-sidebar-view";
import {
	DEFAULT_FINDER,
	type FinderPreferences,
	sanitizeFinderPreferences,
} from "@features/chat/components/canvas/finder-layout";
import {
	DEFAULT_SIDEBAR_REGIONS,
	type SidebarOrder,
	type SidebarRegions,
} from "@features/chat/sidebar-split";
import {
	DEFAULT_TRANSCRIPT_DISPLAY_MODE,
	type TranscriptDisplayMode,
	parseTranscriptDisplayMode,
	registerTranscriptDisplayModeReader,
} from "@features/chat/transcript-display-mode";
import type { PaletteSort } from "@features/command-palette/palette-search";
import {
	captureRefusal,
	normalizeChord,
	sanitizeShortcutBindings,
} from "@shared/keymap/keymap-chord";
import type {
	ActionId,
	ShortcutBindings,
} from "@shared/keymap/keymap-registry";
import { DEFAULT_THEME, isThemeName } from "@shared/themes";
import type { ThemeName } from "@shared/themes";
import { create } from "zustand";
import { type PersistStorage, persist } from "zustand/middleware";
import type { AccentRef } from "../../../../shared/theme-engine/accent.mjs";
import { normalizeHex } from "../../../../shared/theme-engine/accent.mjs";
import type {
	Mode,
	PerMode,
} from "../../../../shared/theme-engine/appearance.mjs";
import {
	DEFAULT_ACCENT,
	DEFAULT_CONTRAST,
	MODES,
	THEME_ACCENT,
	pushCustomAccent,
	sanitizeAccent,
	sanitizeAccentRef,
	sanitizeContrast,
	sanitizeContrastValue,
	sanitizeCustomAccents,
	sanitizeCustomThemeId,
} from "../../../../shared/theme-engine/appearance.mjs";
import { sanitizeCustomAccentNames } from "../../../../shared/theme-engine/picker.mjs";
import { registerPrewarmDisplayModeReader } from "../api/local-operator/stream-prewarm-seam";
import { quotaSafePersistStorage } from "./quota-safe-storage";
import {
	MEMORY_PANES,
	type MemoryPane,
	type RightSlotMemory,
	isDraftMemoryKey,
	isMemoryPane,
	memoryCarry,
	memoryDismiss,
	memoryPaneFlag,
	memoryProject,
	memoryPut,
	memoryRead,
	memoryRemove,
	memorySanitize,
} from "./right-slot-memory";

/**
 * Which menu a recents ring belongs to. The two rosters are separate lists of
 * separate things (an agent name is never a team name), so one ring would rank
 * rows the other menu cannot offer.
 */
export type ProfileRecencyKind = "agent" | "team";

/**
 * Configurable sections inside the top-right Overview card.
 *
 * Sparse user overrides are persisted in `overviewCardSections` (absent key =
 * default `true`, i.e. enabled; `false` = explicitly hidden by the user).
 */
export type OverviewSectionId =
	| "quickLinks"
	| "projects"
	| "asks"
	| "goals"
	| "loop"
	| "todos"
	| "subagents"
	| "prs"
	| "jobs"
	| "monitors"
	| "wakes"
	| "files"
	| "mcp";

export const OVERVIEW_SECTION_IDS: readonly OverviewSectionId[] = [
	"quickLinks",
	"projects",
	"asks",
	"goals",
	"loop",
	"todos",
	"subagents",
	"prs",
	"jobs",
	"monitors",
	"wakes",
	"files",
	"mcp",
] as const;

const OVERVIEW_SECTION_SET: ReadonlySet<string> = new Set(OVERVIEW_SECTION_IDS);

/**
 * Re-validate persisted sparse Overview section visibility overrides so unknown
 * keys or non-boolean values from hand-edited or older blobs are dropped.
 */
export function sanitizeOverviewCardSections(
	value: unknown,
): Partial<Record<OverviewSectionId, boolean>> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const next: Partial<Record<OverviewSectionId, boolean>> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (OVERVIEW_SECTION_SET.has(key) && typeof entry === "boolean") {
			next[key as OverviewSectionId] = entry;
		}
	}
	return next;
}

/**
 * WHICH KIND OF CLOSE a `setAskDrawerOpen(false, ...)` is (#1079).
 *
 * There are two, and they differ in what the slot is owed afterwards - in WHETHER
 * THE USER ASKED FOR THE CLOSE, not in which control they aimed at. EVERY CLOSE THE
 * USER ASKS FOR EMPTIES THE SLOT: the rail's lit asks item, its `panel.ask` chord,
 * the header menu's `Close asks` row, the drawer's own X, and the composer chip that
 * flips the same flag. The close is the same door in both directions (see
 * `panel-rail.tsx`), so the displaced pane must not return and the conversation must
 * remember no pane.
 *
 * EVERY OTHER CLOSE IS THE DRAWER WITHDRAWING, and keeps the give-back (UX round 1,
 * U6): the queue emptying under the open drawer, and the carried fleet drawer being
 * retired on a switch. ESCAPE INSIDE THE DRAWER IS A GIVE-BACK TOO, deliberately
 * rather than by omission: it reads as dismissing an overlay rather than as a request
 * for an empty slot, which is the one exception to the rule above (the U2 decision,
 * UX round 1).
 */
export type AskDrawerCloseOptions = {
	/**
	 * The close is the user asking for the slot to be EMPTY, rather than the drawer
	 * withdrawing: bound, the conversation's memory entry is CLEARED instead of
	 * projected; unbound, the per-run borrow record is dropped instead of restored.
	 */
	dismissSlot?: boolean;
};

/**
 * Which door filed an asks-drawer open request (see `askOpenIntent`): the `…`
 * menu's row, or a bound `panel.ask` chord. Both mark the drawer's mount as the
 * user's own; only the menu's arms the claim that answers the menu's focus
 * restore.
 */
export type AskOpenVia = "menu" | "chord";

/** An asks-drawer open request: the queue it is for, and the door that filed it. */
export type AskOpenIntent = { scope: AskScope; via: AskOpenVia };

/**
 * One press of an ask card's Insert or confirmed Run… (see the state's
 * `consoleCommandIntent`). `command` is already validated by `askCommandOf`;
 * `submit` presses Enter after typing and is only ever set behind the card's
 * confirmation dialog.
 */
export type ConsoleCommandIntent = {
	sessionId: string;
	command: string;
	submit: boolean;
	nonce: string;
	/**
	 * When the press filed it, on `Date.now()`'s scale. The pane refuses an
	 * intent older than `CONSOLE_COMMAND_PICKUP_TTL_MS` (`console-command.ts`):
	 * a press is answered right after it, or not at all (QA round 1, Q1).
	 */
	filedAt: number;
	/**
	 * The ask and question the command came from, when an ask card filed it.
	 * Read only by the pane's submit guard, which re-checks at pickup that this
	 * ask is still answerable and the command still runnable here.
	 */
	askId?: string;
	questionId?: string;
};

/**
 * A nonce unique within this renderer: a counter, not randomness — it only has
 * to tell two presses apart in one process, and the intent is never persisted.
 */
let consoleCommandSequence = 0;
const nextConsoleCommandNonce = (): string =>
	`console-command:${++consoleCommandSequence}`;

/**

 * Type definition for the UI preferences store state
 */
type UiPreferencesState = {
	/** Whether the top-right Overview card is open (defaults to true). */
	overviewCardOpen: boolean;
	/** Whether the Overview card is collapsed to its compact 1-line pill. */
	overviewCardMinimized: boolean;
	/** Sparse user overrides for Overview sections (absent key = enabled). */
	overviewCardSections: Partial<Record<OverviewSectionId, boolean>>;
	setOverviewCardOpen: (open: boolean) => void;
	setOverviewCardMinimized: (minimized: boolean) => void;
	toggleOverviewCard: () => void;
	setOverviewCardSection: (id: OverviewSectionId, enabled: boolean) => void;
	resetOverviewCardSections: () => void;
	/**
	 * Unified Right Canvas open state introduced in v8. Kept synchronized with
	 * the legacy right-slot pane booleans until Slice 4 retires them.
	 */
	isRightCanvasOpen: boolean;
	setRightCanvasOpen: (open: boolean) => void;

	/** User view choices, never session inventory or search query. */
	finderFiles: FinderPreferences;
	setFinderFiles: (patch: Partial<FinderPreferences>) => void;
	/**
	 * Whether the command palette is open
	 */
	isCommandPaletteOpen: boolean;

	/**
	 * The command palette's own row order: `best` (relevance, the default) or
	 * `recent` (the conversations that moved most recently first).
	 *
	 * A PREFERENCE, not a query — it outlives the palette and the launch, which is
	 * the point: a reader who wants "the last few chats I was in" wants that every
	 * time they open it, not once. It is one setting for the whole list rather
	 * than one per scope (`#`, `@`, a bare browse): a per-scope sort would be four
	 * answers to one question, and the second scope a reader visits would surprise
	 * them.
	 *
	 * The vocabulary is `palette-search.ts`'s (`PaletteSort`), because that module
	 * owns what the orders MEAN; this store only remembers which one is chosen,
	 * re-validating it on load (`sanitizePaletteSort`) like every other persisted
	 * choice here.
	 */
	paletteSort: PaletteSort;

	/** Choose the palette's row order (the `ctrl s` toggle, in the palette). */
	setPaletteSort: (sort: PaletteSort) => void;

	/**
	 * The current query in the command palette
	 */
	commandPaletteQuery: string;

	/**
	 * Opens the command palette
	 */
	openCommandPalette: () => void;

	/**
	 * Closes the command palette
	 */
	closeCommandPalette: () => void;

	/**
	 * Toggles the command palette visibility.
	 *
	 * `initialQuery` seeds the query when this call OPENS the palette, which is
	 * how the Cmd/Ctrl+P door opens it as the conversation switcher (issue
	 * #659); every other door passes nothing and gets the empty box it always
	 * did. A call that CLOSES keeps the query as it is, and the close path is
	 * what clears it.
	 */
	toggleCommandPalette: (initialQuery?: string) => void;

	/**
	 * Sets the command palette query
	 * @param query - The query string
	 */
	setCommandPaletteQuery: (query: string) => void;

	/**
	 * Whether the canvas is open FOR THE ACTIVE CONVERSATION (issue #894).
	 *
	 * The flag is the live PROJECTION of one conversation's memory
	 * (`rightSlotMemory`, read through `memoryProject`), not a global preference:
	 * each conversation remembers its own occupant, `bindRightSlotKey` writes these
	 * flags from the memory when the active conversation moves, and a read here
	 * is therefore "what this conversation had open" — which is what arrives on the
	 * same frame as the transcript it belongs to. A conversation with no memory
	 * projects to every flag false, so a switch shows no panel rather than the
	 * previous conversation's. UNBOUND (`rightSlotKey === undefined`) the flag
	 * behaves exactly as the global boolean it always was — see `rightSlotKey`.
	 */
	isCanvasOpen: boolean;

	/**
	 * Set the canvas open state
	 *
	 * Opening the canvas CLOSES the run panel. See `setRunPanelOpen` for why the
	 * pair is excluded by construction rather than by one union field.
	 *
	 * @param open - Whether the canvas should be open
	 */
	setCanvasOpen: (open: boolean) => void;

	/**
	 * Whether the run panel is open FOR THE ACTIVE CONVERSATION.
	 *
	 * Per conversation for the same reason `isCanvasOpen` is (issue #894): the pane
	 * holds one conversation's roster, prose and jobs, so returning to a
	 * conversation restores it and a conversation that never opened it shows none.
	 * What was ALREADY per conversation is the reader's open child, which belongs to
	 * one session's lineage and is therefore the panel component's own state.
	 */
	isRunPanelOpen: boolean;

	/**
	 * Set the run panel open state
	 *
	 * One right pane at a time: opening the run panel closes the canvas. The two
	 * states are separate booleans whose SETTERS own the exclusion, rather than
	 * one `rightPane: "canvas" | "run" | null` field, because `setCanvasOpen(true)`
	 * is called from eleven sites that mean "show me this file" and a union field
	 * would churn all of them for no behavioural gain.
	 *
	 * @param open - Whether the run panel should be open
	 */
	setRunPanelOpen: (open: boolean) => void;

	/**
	 * Whether the conversation's browser pane is open (per conversation).
	 *
	 * The third occupant of the window's right slot, added by the
	 * conversation-scoped browser (`docs/design/browser-approval-ux.md` 7.3).
	 * Per conversation since issue #894, and that is a CORRECTION of the rule this
	 * comment used to state: the pane's TABS were the conversation's while the pane
	 * being open was the window's, so a session with no browser of its own was
	 * handed one it had never opened. A session with no entry now opens with no
	 * panel — the browser included, since opening one is a rail press or a header
	 * trigger.
	 */
	isBrowserPaneOpen: boolean;

	/**
	 * Set the browser pane open state.
	 *
	 * Opening it closes the other two occupants of the slot, by the same
	 * construction as the other two setters: one slot, one pane, and the exclusion
	 * lives in `claimRightSlot` so no call site has to remember it.
	 *
	 * @param open - Whether the browser pane should be open
	 */
	setBrowserPaneOpen: (open: boolean) => void;

	/**
	 * THE CONVERSATION THE SLOT IS BOUND TO (issue #894), and the tri-state that
	 * decides whether the memory applies at all.
	 *
	 * - `undefined` — UNBOUND. Nothing binds the slot, so every setter behaves
	 *   exactly as the global boolean it always was: stories, the desktop rigs that
	 *   drive the store directly, and the mini window (which mounts the composer but
	 *   not the chat surface) are the states that ship this way. `rightSlotMemory`
	 *   is inert and no conversation is remembered.
	 * - `null` — BOUND, NO CONVERSATION. The chat surface is up on a route with
	 *   neither a session nor a draft, so nothing is projected and nothing is
	 *   written: the slot is empty and stays empty rather than holding some other
	 *   conversation's pane.
	 * - a string — the conversation identity the memory is read and written under,
	 *   which is the identity the chat surface keys these panes on
	 *   (`panelIdentityOfView`).
	 *
	 * NOT PERSISTED: the bind is a launch's own act, redone by the follower before
	 * the first render, and a persisted key would name a conversation from the
	 * previous process.
	 */
	rightSlotKey: string | null | undefined;

	/**
	 * WHAT EACH CONVERSATION REMEMBERS — newest last, at most one entry per
	 * conversation (`right-slot-memory.ts` states the shape and its rules).
	 *
	 * The durable flags above are its PROJECTION for the bound conversation: a
	 * claim writes the entry and the flag in one `set()`, a close deletes the entry
	 * it owns, and `bindRightSlotKey` writes all the flags from the memory when the
	 * active conversation moves. PERSISTED (minus the `draft:` entries, which are a
	 * launch's own rows), so returning to a conversation after a relaunch restores
	 * its panel without a frame of the wrong one.
	 */
	rightSlotMemory: RightSlotMemory;

	/**
	 * THE ONE-SHOT HANDOVER from the four GLOBAL flags this store used to persist
	 * (issue #894's migration).
	 *
	 * A profile upgrading from a blob that carried (say) `isCanvasOpen: true` was
	 * looking at a canvas, and the memory that replaces it has no conversation to
	 * attach to yet - the active one is only known once the conversations store has
	 * hydrated. So the migration lifts the flag into this field and the FIRST bind
	 * plants it: on a session id with no entry, because a session outlives the
	 * launch; never on a `draft:` key, because a fresh draft is a new conversation
	 * whose own panel state is "none"; and HELD across a bind to `null`, which is a
	 * route with no conversation rather than a decision about one. Consumed once,
	 * then null for the rest of the profile's life.
	 */
	rightSlotLegacySeed: MemoryPane | null;

	/**
	 * Bind the slot to a conversation, and project that conversation's memory onto
	 * the flags. Called by `right-slot-follower.ts` alone, and by the suites.
	 *
	 * ONE `set()`, always: the slot's readers are the rail, the header, the lane and
	 * the slot's own width resolver, and a bind that moved the flags in two steps
	 * would paint one of them a frame of the wrong pane on every conversation
	 * switch.
	 *
	 * @param key - The conversation identity, or `null` for a bound route with no
	 *   conversation
	 * @param options.admittedFrom - The draft key this bind is an ADMISSION of, so
	 *   the draft's entry moves to the session id in the same step as the identity
	 *   flip (see `right-slot-follower.ts`)
	 */
	bindRightSlotKey: (
		key: string | null,
		options?: { admittedFrom?: string },
	) => void;

	/**
	 * The width of the right slot in pixels, shared by every pane that can
	 * occupy it (#677): the browser, the console, the run panel and the canvas.
	 *
	 * ONE WIDTH, BECAUSE THE SLOT IS ONE PANEL. Each pane used to persist its
	 * own width, so switching surfaces snapped the panel to that surface's own
	 * stored number and back — every switch a resize event for the whole
	 * workspace, which is the reporter's observation. Drag once, it holds
	 * everywhere: the four panes are lenses on one physical column.
	 *
	 * 0 IS "UNSET", the same reading the four slots always had, and unset means
	 * "open at `DEFAULT_RIGHT_SLOT_WIDTH`": ONE number for every pane, so a
	 * profile that has never dragged a divider sees the same slot width whichever
	 * pane it opens (#872 follow-up; before it, unset resolved to a different
	 * number per pane and the slot re-sized on every switch). The SHARED value
	 * only exists once someone drags, and from then on it is what every pane
	 * renders.
	 *
	 * THE FLOORS STAY PER PANE, at the divider that drags them: a page stops
	 * being a page below ~480 and the canvas below its 400, and those minimums
	 * are properties of what each pane holds, not of the slot. THE CEILING DOES
	 * NOT: `RIGHT_SLOT_MAX_PX` is one number for the slot, so every separator
	 * offers the same range and a width dragged in one pane is a width every pane
	 * can draw.
	 */
	rightSlotWidth: number;

	/**
	 * Set the right slot's width, for whichever pane is on screen.
	 * @param width - The new width in pixels
	 */
	setRightSlotWidth: (width: number) => void;

	/**
	 * Forget the shared width: every pane goes back to opening at the slot's one
	 * default (`DEFAULT_RIGHT_SLOT_WIDTH`).
	 *
	 * The reset affordance is each divider's double-click, and with one shared
	 * value "this pane back to how it opens" can only mean unset — writing any
	 * pane's number here would hand that pane's default to its three siblings.
	 */
	restoreDefaultRightSlotWidth: () => void;

	/**
	 * "SPLIT EVENLY" (`docs/SUBAGENT_COMPOSER.md` § 5): while a child READER is
	 * open in the run pane, the slot takes half the row instead of the shared
	 * width — the Antigravity shape the operator named, where the child's
	 * trajectory and composer sit beside the parent's at equal weight.
	 *
	 * A PRESET, NOT A CAP CHANGE: `resolveRightSlotWidth` answers
	 * `floor(row / 2)` under the SAME floors (`CHAT_PANE_MIN_PX` for the
	 * conversation, `RUN_PANEL_MIN_PX` for the pane) and the slot's one ceiling
	 * (`RIGHT_SLOT_MAX_PX`), so no window can draw a split a drag could not have
	 * reached. A BOOLEAN rather than a stored half-width because the half has to
	 * follow the window: a pixel value written at one size is wrong at the next.
	 * It leaves `rightSlotWidth` untouched, so turning the split off returns the
	 * slot to exactly the width it had.
	 *
	 * PERSISTED (a preference the user set); whether a reader is open is NOT
	 * (`runReaderOpen`, below, a fact of this launch).
	 */
	rightSlotSplit: boolean;
	setRightSlotSplit: (on: boolean) => void;

	/**
	 * Whether the run pane is showing a child READER rather than its roster — the
	 * second term of the split preset, published by the pane's owner
	 * (`chat-content.tsx`, which already holds `readerChildId` for the trigger's
	 * attention dot). The resolver cannot read React state, and the reader is a
	 * mode of the pane, not a preference (`docs/run-sidebar.md` § 3.5), so it is a
	 * transient fact here: never persisted, reset on every launch.
	 */
	runReaderOpen: boolean;
	setRunReaderOpen: (open: boolean) => void;

	/**
	 * WHAT THE CURRENT ROUTE CAN DRAW INTO THE SLOT - the half of the slot's truth
	 * the flags cannot answer alone (#868).
	 *
	 * THE FLAGS ARE PREFERENCES; AN OCCUPIED SLOT IS SOMETHING ON SCREEN. The four
	 * durable flags survive a relaunch as the bound conversation's memory (see
	 * `rightSlotMemory`), and the asks flag is a launch's own event (see
	 * `isAskDrawerOpen`), so a true flag is not a promise
	 * that a pane is mounted: the session-scoped asks drawer only mounts with a
	 * conversation to show, and a route that mounts no chat surface at all
	 * (settings, agents) draws none of the five. Every other pane draws on any
	 * chat route - one that cannot act yet (run details on a draft, code review
	 * without the capability) draws a notice that says why. The slot's readers used to trust the bare flag and
	 * so answered a width and a reservation for panes nothing could mount - the
	 * empty band and the reserved column #868 reports.
	 *
	 * ONE PUBLISHER, and it is the component that OWNS the mount gates
	 * (`chat-content`, which mounts every one of the five): it publishes these
	 * facts from the same values its own render conditions read, so the derivation
	 * and the mounts cannot disagree about what the route can draw. A second
	 * publisher would be a second answer to that question.
	 *
	 * NOT PERSISTED, deliberately (see `persistedUiPreferences`): a route fact
	 * describes the route the app is on NOW, and a relaunch that restored one would
	 * answer for a route it is not on until the next publish.
	 */
	rightSlotRoute: RightSlotRouteFacts;

	/**
	 * Publish what the current route can draw into the slot.
	 *
	 * Called by the one component that mounts the slot's panes; see
	 * `rightSlotRoute` for the whole argument. The write is a no-op when nothing
	 * moved, so a caller re-rendering for its own reasons does not wake the slot's
	 * readers.
	 * @param route - The route's facts
	 */
	setRightSlotRoute: (route: RightSlotRouteFacts) => void;

	/**
	 * THE USER'S SHORTCUT OVERRIDES (issue #928): action id → canonical chord,
	 * for the actions a user has rebound. An absent action uses its registry
	 * default, and a `null` write deletes the override — the product's reset
	 * convention (`reset_setting` deletes; absence = default), which is also what
	 * keeps a future default change correct for anyone who never overrode it.
	 *
	 * Writes are re-validated at this boundary (`normalizeChord` for the grammar,
	 * `captureRefusal` for the reserved set and duplicates) the way the backend
	 * re-validates every writer; the hydrating guard is
	 * `sanitizeShortcutBindings` in `mergePersistedUiPreferences`, because
	 * `localStorage` is not a trusted input and a hand-edited blob must not be
	 * able to arm a chord the recorder would refuse.
	 */
	shortcutBindings: ShortcutBindings;

	/**
	 * Write or clear one action's chord override. `null` deletes it (back to the
	 * action's default); a chord capture refuses, or one the canonical grammar
	 * cannot spell, is not written at all.
	 */
	setShortcutBinding: (
		actionId: ActionId,
		chord: string | null,
		externalClaims?: ReadonlyMap<string, string>,
	) => void;

	/**
	 * Store the explicit no-chord state for one action (UX round 1's U4): the
	 * override value `null`, which is DIFFERENT from `setShortcutBinding`'s
	 * delete — "deliberately unbound", not "back to the default". The action
	 * stops claiming a chord entirely, so its default is freed for another row.
	 */
	clearShortcutBinding: (actionId: ActionId) => void;

	/**
	 * Which list the browser pane's strip shows (spec 7.2).
	 *
	 * THE SLOT'S STATE, NOT THE PANE'S, and that placement is the fix rather than a
	 * preference (UX round 1, U3). The pane remounts when the conversation changes,
	 * so a `useState` inside it forgot the choice on every switch - while the pane
	 * itself stayed OPEN at the width the user had dragged, which is the same slot
	 * persisting and its lens not persisting. `isBrowserPaneOpen` and
	 * `rightSlotWidth` is the rule this joins: the shared width is the window's and
	 * survives a conversation switch, while the pane's OCCUPANT — and, within a
	 * conversation, the tabs and the session a `"conversation"` choice resolves to
	 * — is the conversation's (issue #894 moved the occupant to the conversation;
	 * the width deliberately did not move, #677).
	 */
	browserPaneScope: BrowserPaneScope;

	/**
	 * Set which list the browser pane shows
	 * @param scope - This conversation's tabs, or all of them
	 */
	setBrowserPaneScope: (scope: BrowserPaneScope) => void;

	/**
	 * Whether the console pane is open (the FOURTH occupant of the right slot).
	 *
	 * Per conversation, for the reason `isBrowserPaneOpen` states: a console's
	 * surfaces belong to exactly one session (design 6.3), so remembering the pane
	 * per conversation is the same rule its content already followed — and it is
	 * one-at-a-time with its three siblings through `claimRightSlot`.
	 */
	isConsolePaneOpen: boolean;

	/**
	 * Whether the CODE REVIEW pane is open (a durable occupant of the right slot,
	 * arriving after the asks drawer).
	 *
	 * Per conversation, for the reason `isBrowserPaneOpen` states: the pane's
	 * subject is exactly one session's ledger of PRs/MRs (derived from THAT
	 * conversation's transcript, plus its own fetch cache), so remembering it per
	 * conversation is the same rule its content already follows — and it is
	 * one-at-a-time with its siblings through `claimRightSlot`.
	 *
	 * IT IS A DURABLE OCCUPANT, so it is remembered in the per-conversation memory
	 * beside the four that predate it (`right-slot-memory`). Its DOOR is
	 * capability-gated (`features.code_requests`; the rail item and the composer
	 * chip are the two presses that set this flag), which means a flag restored from
	 * memory on a backend that no longer serves the feature claims the slot without
	 * a pane to draw — the state is cleared by the next claim of ANY other pane or
	 * by the drawer, exactly as two panes' claims clear each other, and it cannot be
	 * entered on such a backend because both doors are absent there.
	 */
	isCodeReviewPaneOpen: boolean;

	/**
	 * Whether the ASKS drawer is open (the FIFTH occupant of the right slot).
	 *
	 * IT IS THE ASK LANE'S ONE FLAG, and that is why it lives here rather than in
	 * `chat-page`: the readers have to agree about it or the surface contradicts
	 * itself - the status-row chip that opens it (`composer-status-row.tsx`), the
	 * rail's asks item (the header door before #896), the Escape claim and the
	 * drawer itself. A second copy is exactly
	 * how the chip and the surface it opens end up disagreeing. It does NOT put the
	 * composer into any mode: the routing that once did (`ask-nonblocking.md` §5.0,
	 * R7) was retired on 2026-10-07.
	 *
	 * ONE AT A TIME WITH ITS FOUR SIBLINGS, through `claimRightSlot`: opening the
	 * asks drawer closes the canvas, the run panel, the browser and the console, and
	 * opening any of them closes the drawer. That rule is the design note's own
	 * (`~/workspace/ask-panel-design-1004/ask-panel-design-note.md` §2C: "two right
	 * panes cannot both dock"), and the store's exclusion is what makes it a
	 * construction rather than a promise each call site has to keep.
	 *
	 * IT IS THE ONE SLOT FLAG DELIBERATELY NOT PERSISTED (see
	 * `persistedUiPreferences`). A drawer is a reading of the queue you have right
	 * now; the canvas is a document you keep open across launches, and this is not
	 * one - relaunching into a drawer nobody opened, over the asks of a session that
	 * has not loaded yet, is a surface the user has to dismiss.
	 *
	 * AND IT SURVIVES A CONVERSATION SWITCH (agent review round 1, M2).
	 * `SessionPanel` is keyed by the conversation, so the old in-component `useState`
	 * reset to closed on every switch; a store flag does not. So switching A -> B with
	 * the drawer open shows B's queue in a surface that was opened for A. (That used
	 * to ALSO put B's composer into answer mode for a question nobody opened, which
	 * was the sharp edge of keeping it; with the routing retired the composer is
	 * unaffected and what remains is a drawer the user can see and close.)
	 *
	 * IT IS KEPT, deliberately, and since issue #894 the drawer is the ONLY pane that
	 * follows the user across conversations: the durable panes are per-conversation
	 * memory now, while a DRAWER is a reading of the queue you have
	 * right now rather than a document you keep open (the same distinction that keeps
	 * this flag out of persistence). The design note's §4.4 sentence ("opening from
	 * inside a session can never present another session's questions") is about the
	 * ENTRY POINT rather than the flag: what the chip opens is always this
	 * conversation's queue.
	 *
	 * AND IT BORROWS THE SLOT RATHER THAN TAKING IT (UX round 1, U6). The exclusivity
	 * above means opening the drawer writes `isCanvasOpen: false`, so the pane it
	 * displaced has to be GIVEN BACK rather than lost to a transient surface. HOW it
	 * is given back is the one thing issue #894 split in two:
	 *
	 * - BOUND (`rightSlotKey` is a string) the memory already holds the displaced
	 *   pane, so no record is written and a close restores `memoryProject` - which
	 *   also fixes the case the per-run record could not: a fleet drawer opened over
	 *   A's canvas and closed over B used to put A's canvas onto B, because the drawer
	 *   is the one occupant that travels;
	 * - UNBOUND (stories, the desktop rigs, the mini window) `askDrawerEvictedPane`
	 *   is written and read back exactly as it was, because there is no memory to hold
	 *   the answer and a behaviour change there would touch surfaces this feature does
	 *   not.
	 *
	 * In both modes an explicit choice made while the drawer is up (any of the four
	 * claiming the slot) forfeits the borrow: the user replaced the pane on purpose,
	 * and returning it later would be the surface resurrecting itself.
	 *
	 * AND SINCE #1079 THERE ARE TWO KINDS OF CLOSE, because "the drawer withdrew" and
	 * "the user asked for an empty slot" are not the same request. EVERY CLOSE THE USER
	 * ASKS FOR EMPTIES THE SLOT - the rail's lit asks item (and its `panel.ask` chord,
	 * one path through `togglePanelRailItem`), the header menu's `Close asks` row, the
	 * drawer's X, the composer chip - because each of those doors is a TOGGLE the user
	 * pressed, the same door in both directions as every sibling item is. Bound, the
	 * conversation's memory entry goes (`memoryDismiss`) rather than being projected,
	 * so switching away and back shows no panel; unbound, the per-run borrow record is
	 * dropped rather than restored. The give-back above is the WITHDRAWAL that nobody
	 * asked for - the queue emptying, a carried fleet drawer retired - plus Escape
	 * inside the drawer, which reads as dismissing an overlay (the U2 decision). The
	 * sign of all of it is `AskDrawerCloseOptions`.
	 */
	isAskDrawerOpen: boolean;

	/**
	 * WHICH QUEUE THE OPEN DRAWER IS SHOWING — `session` or `fleet`.
	 *
	 * THE SCOPE IS CARRIED BY THE ENTRY POINT AND NOT CHOSEN BY THE SURFACE (design
	 * note §4.4): the composer's status-row item opens `session` and a top-level
	 * affordance opens `fleet`, and the drawer never picks for itself. It lives here,
	 * beside the flag it qualifies, for the same reason that flag does — the two are
	 * ONE fact ("the drawer is open, on this queue") and a second copy would let the
	 * entry point and the surface it opened disagree about which queue is on screen.
	 *
	 * IT IS NOT A SETTING, deliberately. A switcher inside the drawer would make the
	 * scope a mode the user can be in without having asked for it, which is exactly
	 * the "a global badge above a session-scoped view" confusion this feature exists
	 * to remove: from inside a conversation the surface can only be that
	 * conversation's queue.
	 *
	 * IT IS EXCLUDED FROM PERSISTENCE with `isAskDrawerOpen`, for the same reason:
	 * the scope means nothing while no drawer is open.
	 */
	askDrawerScope: AskScope;

	/**
	 * The DURABLE pane whose slot the asks drawer is currently borrowing, or `null`.
	 *
	 * A RECORD OF A BORROW, NOT A PREFERENCE, and it exists because the exclusivity
	 * rule and the persistence rule pull in opposite directions: the drawer must clear
	 * the other flags to hold the slot (`claimRightSlot`), while those flags are
	 * exactly what a relaunch restores - so without this the drawer's clearance would
	 * be written to disk as the user's own choice to close the canvas.
	 *
	 * It is excluded from persistence itself (it only means something within the run
	 * that recorded it, like `runPanelReveal`), and `claimRightSlot` clears it whenever
	 * a durable pane claims the slot, so a deliberate choice always outranks a return.
	 */
	askDrawerEvictedPane: DurableRightSlotPane | null;

	/**
	 * Set the asks drawer open state, and WHICH QUEUE it is showing.
	 *
	 * Opening it closes the other four occupants, by the same construction as
	 * theirs: one slot, one pane, and the exclusion lives in `claimRightSlot` so no
	 * call site has to remember it. Whatever pane it displaced is REMEMBERED rather
	 * than merely cleared, so a close NOBODY ASKED FOR - the drawer withdrawing,
	 * because its queue emptied or because a carried fleet drawer was retired - puts it
	 * back (see `askDrawerEvictedPane`); while a close THE USER ASKED FOR, through
	 * `options.dismissSlot`, is "empty this slot" and deliberately does not (#1079).
	 *
	 * IT ALSO CLEARS ANY OPEN REQUEST IN FLIGHT (`askOpenIntent`, round-2 N1): a
	 * request names an open that is about to happen, so any newer statement about
	 * the drawer - an open, a close, for this scope or the other - supersedes it.
	 * The menu row's ONE caller writes its open first and its request second
	 * (`requestAskOpen`), which is what keeps its own request alive.
	 *
	 * THE SCOPE IS A REQUIRED ARGUMENT, not defaulted, because it is the entry
	 * point's whole contribution: a caller that does not know which queue it is
	 * opening has no business opening this surface, and a default would silently
	 * pick the wrong queue for one of the two doors.
	 *
	 * @param open - Whether the asks drawer should be open
	 * @param scope - Which queue the drawer shows
	 * @param options - `dismissSlot` for a close the USER ASKED FOR, read as "empty
	 * the slot" rather than as the drawer withdrawing; ignored on an open. See
	 * `AskDrawerCloseOptions`.
	 */
	setAskDrawerOpen: (
		open: boolean,
		scope: AskScope,
		options?: AskDrawerCloseOptions,
	) => void;

	/**
	 * THE QUEUE the user has just asked to open from the header's `…` menu, and
	 * which the drawer has not answered yet. `null` when there is no request.
	 *
	 * A CONSUMED-ONCE REQUEST, NOT A PREFERENCE — `consoleOpenIntent`'s shape one
	 * pane over, and excluded from persistence beside it for the same reason. The
	 * drawer opens for four reasons — the user's press on the chip, the user's
	 * press on the rail item, the user's pick of the menu's asks row, the policy's
	 * auto-open (and a carried flag surviving a switch) — and the first two
	 * announce themselves through FOCUS: the mount finds the pressed door under
	 * the keyboard. The menu row is the one door that cannot. Radix hands the
	 * keyboard back to the menu's own trigger when it closes, so the press leaves
	 * focus on a control that says nothing about the drawer — and QA round 1 (Q1)
	 * measured the cost: the row was a NO-OP over a live-but-empty queue, and over
	 * a full one it opened a drawer the keyboard never entered (the U1/F1-class
	 * Escape fall-through the lane's door latch exists to prevent). So the row's
	 * open writes this request, and the drawer that mounts for it reads the
	 * request where it reads a door: latch the mount as the user's own (skip the
	 * empty-queue auto-close), wait the same frame for the queue, land the
	 * keyboard in the list, and — on a stranded close — give it back to the
	 * trigger that was pressed. Non-user opens write no request, so they neither
	 * latch nor move the keyboard.
	 *
	 * IT NAMES THE SCOPE rather than being a boolean: the two queues share one
	 * flag and one container, so a request must be answered by the queue it asked
	 * for and no other.
	 *
	 * IT LIVES IN THE STORE rather than in a prop for the reason
	 * `consoleOpenIntent` does: the drawer is REMOUNTED across a conversation
	 * switch (and a scope swap swaps the mount), so a flag held in a mount would
	 * either be forgotten by the remount it was set just before, or re-fire on
	 * the remount it survived into. Here the drawer consumes it on the commit
	 * that answers it and clears it on the mount's own close; `setAskDrawerOpen`
	 * clears it on ANY open or close write besides (round-2 N1), so a request
	 * that was never answered cannot be inherited by a later mount - not by the
	 * same scope's next mount, and not by a mount of the other queue either.
	 *
	 * IT NAMES ITS DOOR TOO (`via`, round-1 Q1 of the always-visible rail): a
	 * bound chord is the second door that leaves no focus on anything the drawer
	 * recognises, so it files a request as well. Only the MENU's request arms the
	 * claim that answers Radix's restore to the `…` trigger: a chord has no menu
	 * in flight, and arming that claim for it would bounce the user's own next
	 * click on the trigger back into the drawer.
	 */
	askOpenIntent: AskOpenIntent | null;

	/**
	 * Ask the drawer, on its next mount, to take a user's open of the asks
	 * surface from the `…` menu's asks row: treat the mount as a press (skip the
	 * empty auto-close), land the keyboard in the list, and remember the menu's
	 * trigger as the close's return. See `askOpenIntent`.
	 *
	 * TWO CALLERS, both OPEN presses that leave no door under focus: the menu
	 * row (`chat-content.tsx`, `via: "menu"`) and a bound `panel.ask` chord
	 * (`panel-rail-actions.ts`, `via: "chord"`). Each CLOSE arm writes no request
	 * - a request is a statement about the OPEN, and an open that is not this
	 * caller's own has nothing to consume - and each asks for the kind of close
	 * the user pressed instead (`dismissSlot`, #1079); the chip and the rail item
	 * deliberately do not call it (their presses are read off focus), and the
	 * open policy must not (its opens move no keyboard - the lane's
	 * no-focus-steal promise).

	 *
	 * WRITTEN AFTER ITS OPEN, DELIBERATELY: `setAskDrawerOpen` supersedes any
	 * request in flight, so a caller that requested first and opened second would
	 * clear its own request - the row's order (open, then request) is what makes
	 * the pair one act.
	 */
	requestAskOpen: (scope: AskScope, via?: AskOpenVia) => void;

	/** The drawer has answered the request FOR THIS SCOPE, and only that one —
	 * the guard `clearConsoleOpenIntent` keeps one pane over: an unconditional
	 * clear would throw away a request the user made for the other queue. The
	 * drawer calls it once on the bootstrap that acts on the request, and once
	 * on unmount, so a request left unanswered by a close cannot outlive its
	 * open. */
	clearAskOpenIntent: (scope: AskScope) => void;

	/**
	 * The conversation whose console the user has just asked to open, and which the
	 * pane has not answered yet. `null` when there is no request.
	 *
	 * A CONSUMED-ONCE REQUEST, NOT A PREFERENCE, and it is deliberately excluded
	 * from persistence below. The console pane opens for four reasons — the user's
	 * press, a completion banner's click, an agent's `reveal`, and the restored
	 * preference of an app relaunch — and only the FIRST of them means "I want to run
	 * a command now". The other three name a surface that already exists (the
	 * banner), are not the user's gesture at all (the reveal), or are the same pane
	 * the user left open (the restore, and this is the one that would be a bug:
	 * creating a surface on restore would put a shell in a conversation on every
	 * launch). So the request is an EVENT: the pane consumes it and clears it, and a
	 * launch starts with it null by construction rather than by a guard.
	 *
	 * IT NAMES THE CONVERSATION rather than being a boolean, and that closes a hole the
	 * first cut left (agent review round 1, F-6): the pane is REMOUNTED on a session
	 * switch, so a request still pending when the user switched would have been answered
	 * by the NEXT conversation's pane — a shell created in a conversation nobody asked
	 * about. An answer is only an answer for the conversation that asked.
	 *
	 * IT LIVES IN THE STORE rather than in a prop of the pane's parent for the reason
	 * `consoleActiveSurface` does: the pane is remounted on a session switch, so a flag
	 * held in the pane would either be forgotten by the remount it was set just
	 * before, or re-fire on the remount it survived into. Here the pane clears it as
	 * soon as it has acted, so a remount finds nothing to do.
	 */
	consoleOpenIntent: string | null;

	/**
	 * Ask the pane to take a user's open of the console: create the first surface if
	 * that conversation has none, or put the caret in the one it shows.
	 *
	 * ONE CALLER: the chat header's console trigger, which is offered only where there
	 * is a conversation to act on. The banner's click and main's `reveal` push
	 * deliberately do not call it — see `consoleOpenIntent`.
	 */
	requestConsoleOpen: (sessionId: string) => void;

	/** The pane has answered the request FOR THIS CONVERSATION, and only that one. Called
	 * by the pane alone, with the conversation it answered for.
	 *
	 * IT TAKES THE CONVERSATION IT ANSWERS, and the guard is the point (agent review round
	 * 3, the late-answer half of F-6): an unconditional clear would wipe a request the user
	 * made for a different conversation while the first one was still being answered — the
	 * pane would have thrown away a request nobody had served. It is the same shape as the
	 * caret token's `current === applied` acknowledgement one pane over: an answer belongs
	 * to the request it answers. */
	clearConsoleOpenIntent: (sessionId: string) => void;

	/**
	 * A SUGGESTED COMMAND waiting to be typed into a fresh terminal of one
	 * conversation: the ask card's Insert (`submit: false`) or its confirmed
	 * Run… (`submit: true`). `null` when there is none.
	 *
	 * A ONE-SHOT EVENT, NOT A PREFERENCE, for `consoleOpenIntent`'s reasons and
	 * one more: a persisted copy would re-type — or with `submit`, RE-RUN — a
	 * command on the next launch with no press behind it. It is excluded from
	 * `persistedUiPreferences`, so a launch starts with it null by construction.
	 *
	 * IT NAMES THE CONVERSATION (the F-6 rule `consoleOpenIntent` follows): only
	 * the pane mounted for `sessionId` answers it, so a request filed just before
	 * a conversation switch can never be typed into another conversation.
	 *
	 * THE NONCE identifies ONE press. The pane clears the intent by nonce
	 * (`clearConsoleCommandIntent`), so its clear can never wipe a second press
	 * made while the first was being answered, and a re-run of its effect over
	 * the same nonce is recognised and does nothing — the command is typed at
	 * most once per press. A new press always gets a new nonce, so two presses
	 * of the same command are two commands, each in its own fresh terminal.
	 *
	 * ITS LIFETIME IS SHORT AND BOUNDED THREE WAYS (QA round 1 Q1, agent review
	 * round 1 m2): a confirmed Run must run right after its confirm, in the
	 * context it was confirmed in, or never. (1) The pane clears it the moment
	 * it TAKES it, before the create round trip, so a remount mid-create cannot
	 * take the same press twice. (2) The pane refuses one older than
	 * `CONSOLE_COMMAND_PICKUP_TTL_MS`, so a press whose pane never mounted cannot
	 * fire on a later visit. (3) The filer drops it when the user switches to
	 * another conversation before pickup (`ask-command-actions.ts`). And a
	 * `submit` is re-checked against the ask at pickup by the pane's guard.
	 */
	consoleCommandIntent: ConsoleCommandIntent | null;

	/** File a suggested command for `sessionId`'s pane (see `consoleCommandIntent`).
	 * The caller opens the pane itself, as `requestConsoleOpen`'s callers do; this
	 * never opens anything. A later request replaces an unanswered earlier one. */
	requestConsoleCommand: (
		intent: Omit<ConsoleCommandIntent, "nonce" | "filedAt">,
	) => ConsoleCommandIntent;

	/** The pane has taken the request with this nonce, and only that one. */
	clearConsoleCommandIntent: (nonce: string) => void;

	/**
	 * How many of this conversation's console surfaces are RUNNING, as the pane
	 * published it.
	 *
	 * A PROJECTION, NOT A SECOND READ: the pane owns the one `console-state`
	 * subscription, and this is the fact the rail needs to decide whether its
	 * console item is the active one. `null` means nothing is running — and also
	 * "the pane is not mounted", which is the same answer to the rail's question
	 * (no running terminal, so no active console). It is transient by construction
	 * (excluded from `persistedUiPreferences`): a count that survived a relaunch
	 * would claim a process nobody started.
	 *
	 * THE SESSION IS PART OF THE FACT for `consoleUnseen`'s reason: the rail renders
	 * for ONE conversation, and a running terminal in another one must not light
	 * this one's item. A count of zero is stored as `null` so every "nothing is
	 * running" state has one representation.
	 */
	consoleLiveSurface: { sessionId: string; count: number } | null;

	/**
	 * Publish the running-surface count for one conversation, or clear it.
	 *
	 * @param sessionId - The conversation the pane is showing, or null to clear
	 * @param count - Running surfaces; zero (or a null session) clears the fact
	 */
	setConsoleLiveSurface: (sessionId: string | null, count: number) => void;

	/**
	 * Set the console pane open state.
	 *
	 * Opening it closes the other three occupants, by the same construction as
	 * theirs: one slot, one pane, and the exclusion lives in `claimRightSlot` so no
	 * call site has to remember it.
	 *
	 * @param open - Whether the console pane should be open
	 */
	setConsolePaneOpen: (open: boolean) => void;

	/**
	 * Set the code review pane open state.
	 *
	 * Opening it closes every other occupant, by the same construction as theirs:
	 * one slot, one pane.
	 *
	 * @param open - Whether the code review pane should be open
	 */
	setCodeReviewPaneOpen: (open: boolean) => void;

	/**
	 * Which surface the console pane is showing.
	 *
	 * THE SLOT'S STATE, NOT THE PANE'S (design 6.1), for the reason
	 * `browserPaneScope` records: the pane is remounted when the conversation
	 * changes (`chat-page.tsx`'s `key={identity}`), so a lens held inside it would
	 * forget which surface the user was reading on every switch while the pane
	 * itself stayed open. This is the fourth pane's lens, and it is a surface ID
	 * rather than a scope because a console's surfaces belong to exactly one session
	 * (design 6.3) - the pane resolves it against the current session and falls back
	 * to that session's most recent surface when the remembered one is not its own
	 * (`pickActiveSurface`).
	 */
	consoleActiveSurface: string | null;

	/**
	 * Set which surface the console pane shows
	 * @param surface - The surface handle, or null for "this session's own choice"
	 */
	setConsoleActiveSurface: (surface: string | null) => void;

	/**
	 * Surfaces that have finished something the user has not looked at yet.
	 *
	 * THE BLIP'S MARK, and it is persisted on purpose (design 12.2): an uncleared
	 * blip is "a mark on recorded history, not on a live process", so it survives a
	 * session switch AND an app relaunch. Cleared when the pane is displayed on that
	 * surface and the window is focused - the same visibility predicate the
	 * notifier's first rung uses, never "could a banner reach them".
	 *
	 * THE SESSION IS PART OF THE MARK, and that is what makes the header's dot
	 * honest: the trigger lives in ONE conversation's header, so a completion in
	 * another conversation must not light it up. A surface handle is globally unique
	 * (`con:<n>:<nonce>`), so clearing by surface alone is unambiguous; marking needs
	 * the session because that is the only thing the header can filter by.
	 */
	consoleUnseen: ConsoleUnseenMark[];

	/**
	 * Mark a surface as having something the user has not seen
	 * @param sessionId - The conversation the surface belongs to
	 * @param surface - The surface handle
	 */
	markConsoleUnseen: (sessionId: string, surface: string) => void;

	/**
	 * Clear the mark on a surface, or on every surface in an array
	 * @param surface - The surface handle, or handles, to clear
	 */
	clearConsoleUnseen: (surface: string | string[]) => void;

	/**
	 * A pending request to open the run pane AT one of its sections.
	 *
	 * A request rather than a mode, and CONSUMED ONCE: the composer's plan chip
	 * names a destination inside the pane ("open the plan"), and the pane's own
	 * view state — the reader's open child — is the pane's, not a preference
	 * (`docs/run-sidebar.md` § 3.5). So the requester states what it wants once
	 * and the pane acts on it; nothing here is a second source of truth for which
	 * view is showing, and a request nobody consumes is inert rather than sticky.
	 *
	 * `null` in every ordinary state, which is the state this store ships in.
	 */
	runPanelReveal: RunPanelReveal | null;

	/**
	 * Opens the run pane at a section, from a control outside the pane.
	 *
	 * Both halves of that in ONE update: opening the pane has to clear the canvas
	 * (the two share the window's right slot, and the exclusion lives in
	 * `setRunPanelOpen`), and a request set against a still-closed pane would be
	 * consumed by nothing — the pane is what reads it. Two `set` calls would
	 * render either a closed pane holding a request or an open one with none.
	 *
	 * @param section - Which of the pane's sections to bring into view
	 */
	revealRunPanelSection: (section: RunPanelSection) => void;

	/**
	 * A one-shot request to bring the CODE REVIEW pane to attention (UX round 1,
	 * U11). The chip's press while the pane is already open behaves like the
	 * monitors chip's reveal rather than a no-op: the request re-runs, and the
	 * pane's own effect answers it by taking focus (its root is `tabIndex={-1}`)
	 * - the code pane has no sections to scroll, so focus is the whole of what a
	 * reveal can be here.
	 */
	codeReviewReveal: CodeReviewReveal | null;

	/** Open the code review pane and ask it to take attention; see the field. */
	revealCodeReviewPane: () => void;

	/**
	 * Retires a request the pane has acted on.
	 *
	 * @param nonce - The request's own nonce. An effect finishing older work must
	 * not consume a newer request that arrived while it ran.
	 */
	clearCodeReviewReveal: (nonce: number) => void;

	/**
	 * Retires a request the pane has acted on.
	 *
	 * @param nonce - The request's own nonce. An effect that is finishing work for
	 * an older request must not consume a newer one that arrived while it ran.
	 */
	clearRunPanelReveal: (nonce: number) => void;

	/**
	 * Whether the create agent dialog is open
	 */
	isCreateAgentDialogOpen: boolean;

	/**
	 * Opens the create agent dialog
	 */
	openCreateAgentDialog: () => void;

	/**
	 * Closes the create agent dialog
	 */
	closeCreateAgentDialog: () => void;

	/**
	 * Whether the navigation sidebar is collapsed
	 */
	isSidebarCollapsed: boolean;

	/**
	 * Whether the sidebar's low-frequency "More" group is expanded.
	 *
	 * Persisted like the collapsed width: the operator's ChatGPT-style overflow
	 * is a preference about how much chrome the column carries, not about the
	 * route in front of it. Agent Hub and Mesh live here; future low-frequency
	 * destinations join them rather than growing the primary list.
	 */
	sidebarOverflowExpanded: boolean;

	/** Set the overflow group's expanded state. */
	setSidebarOverflowExpanded: (expanded: boolean) => void;

	/**
	 * How the transcript draws a settled turn: `by-turn` (the shipped
	 * condensation, where a turn keeps the rows its visibility invariant
	 * requires) or `by-response` (every settled text-bearing row stays on
	 * screen, with the turn's elected answer still carrying the caption).
	 *
	 * Default `by-turn` per `transcript-display-mode.ts`, which owns the tokens
	 * and the judgement: this store keeps the value, and every reader parses it
	 * through `parseTranscriptDisplayMode` because `localStorage` is not the
	 * setter's path out — zustand rehydrates PAST the setters, so a token written
	 * by an older build arrives here unvalidated (the same read-side rule
	 * `chatSidebarView` follows with `parseSidebarView`).
	 */
	transcriptDisplayMode: TranscriptDisplayMode;

	/**
	 * Set how the transcript draws a settled turn.
	 *
	 * Takes the resolved union rather than a token, so an unknown mode cannot be
	 * written at all; the stored value is judged again on every read for the
	 * rehydration path above.
	 *
	 * @param mode - How settled turns should be drawn
	 */
	setTranscriptDisplayMode: (mode: TranscriptDisplayMode) => void;

	/**
	 * How large the agent's picture is drawn in the chat window (the turn head and
	 * the chat header): `small` (today's 20px), `medium` or `large`. An app-level
	 * preference, not a per-agent one.
	 *
	 * Default `small` per `agent-avatar-size.ts`, which owns the tokens, the pixel
	 * tables and the judgement: this store keeps the value, and every reader parses
	 * it through `parseAgentAvatarSize` because zustand rehydrates PAST the setters
	 * (the read-side rule `transcriptDisplayMode` above follows). A blob saved
	 * before this field existed simply lacks the key, so the default applies and no
	 * migration step is needed.
	 */
	agentAvatarSize: AgentAvatarSize;

	/**
	 * Set the picture size. Takes the resolved union, so an unknown step cannot be
	 * written; the stored value is judged again on every read.
	 *
	 * @param size - The step to draw the chat window's agent picture at
	 */
	setAgentAvatarSize: (size: AgentAvatarSize) => void;

	/**
	 * The currently selected theme. While a custom theme is active this holds
	 * that theme's BASE, so every reader of `themeName` keeps a valid built-in.
	 */
	themeName: ThemeName;

	/**
	 * The appearance layers over `themeName` (v5; see
	 * `src/shared/theme-engine/appearance.mjs` for each field's why). Contrast
	 * and accent are PER MODE - "how much contrast I want in dark mode" survives
	 * a switch from Dracula to Nord. Nothing in the settings UI writes these yet;
	 * the setters below are the internal API the picker will use.
	 */
	contrast: PerMode<number>;
	accent: PerMode<AccentRef>;
	/** The user's own accent swatches, most recent first (<= 12). */
	customAccents: string[];
	/** The active saved custom theme, or null for the built-in `themeName`. */
	customThemeId: string | null;
	/** Set one mode's contrast (-100..100; rounded and clamped). */
	setContrast: (mode: Mode, value: number) => void;
	/** Set one mode's accent reference. */
	setAccent: (mode: Mode, ref: AccentRef) => void;
	/** Add a swatch to the front of `customAccents` (and select it for `mode`). */
	addCustomAccent: (hex: string, select?: Mode) => void;
	/** Remove a swatch; a mode that had it selected falls back to the theme's accent. */
	removeCustomAccent: (hex: string) => void;
	/**
	 * The user's names for their custom accents, keyed by normalised hex. Absent
	 * means the swatch is named by its hex. Additive within v5: `merge` defaults
	 * and re-sanitises it (`sanitizeCustomAccentNames`), and a name is dropped
	 * with its swatch, so the map can never outgrow the 12-swatch list.
	 */
	customAccentNames: Record<string, string>;
	/** Name (or, with an empty string, un-name) one custom accent. */
	renameCustomAccent: (hex: string, name: string) => void;
	/**
	 * "Edit colour…" on a custom swatch: replace it IN PLACE (same position, its
	 * name kept), and move every mode that had it selected onto the new colour, so
	 * editing is not remove-then-add with the selection lost in between.
	 */
	replaceCustomAccent: (from: string, to: string) => void;

	/**
	 * The width of the chat sidebar in pixels
	 */
	chatSidebarWidth: number;

	/**
	 * Which of the sidebar's two regions are visible: both, or one of them.
	 *
	 * ONE union rather than two booleans, so "neither region" is unrepresentable
	 * — a column holding a title, a search box and two restore rows is a state
	 * that can be persisted, and therefore a state somebody would reach. The
	 * rule that keeps it unreachable, and the alternative it rejects, are in
	 * `features/chat/sidebar-split.ts`'s `hideRegion`, which is the only thing
	 * that decides this value.
	 */
	chatSidebarRegions: SidebarRegions;

	/**
	 * The height of the sidebar's chats list in pixels, or `null` for the auto
	 * rule.
	 *
	 * `null` is a first-class state rather than a missing value: it means the
	 * region is drawn at its content's height, capped — the shipped layout, and
	 * therefore what every user who has never dragged the new boundary sees. A
	 * number here is a height the user chose, and it is never rewritten by a
	 * window resize: the RENDER clamps, so a window too small to honour it does
	 * not destroy it (`chat-layout.tsx` clamps `chatSidebarWidth` at its render
	 * boundary for the same reason).
	 */
	chatSidebarListHeight: number | null;

	/**
	 * Which of the sidebar's two regions is drawn first.
	 *
	 * The header row and the search field stay put; only the two regions trade
	 * places, which is what lets "agents at the bottom, chats at the top" be one
	 * press rather than a drag.
	 */
	chatSidebarOrder: SidebarOrder;

	/**
	 * How the sidebar's list is ARRANGED: which sections draw, in what order, and
	 * how the chats are grouped, ordered and paged (the view popover's state).
	 *
	 * The rules are `features/chat/chat-sidebar-view.ts`'s, and the component
	 * reads this through `parseSidebarView` for the reason `chatSidebarListHeight`
	 * is passed as it was READ: `localStorage` is not the setter's path out, so
	 * the module is the one place a tampered value is rejected.
	 *
	 * ONE OBJECT rather than five fields, and that is what keeps the popover's
	 * five controls from each writing a field the others read: the setter takes
	 * the whole next view, so "hide Today" and "move Older up" both go through
	 * the module's own `toggleSection`/`moveSection` and cannot disagree about the
	 * order they leave behind.
	 */
	chatSidebarView: SidebarView;

	/**
	 * The built-ins offer the reader dismissed, as the SIGNATURE of the offer
	 * they dismissed — `features/agents/builtin-offer.ts` derives the value from
	 * the names on offer and holds the read-side guard. `""` means nothing has
	 * been dismissed.
	 *
	 * A SIGNATURE RATHER THAN A BOOLEAN, because dismissing is a statement about
	 * the CURRENT state — the precedent `chat-status.ts` sets for the connection
	 * strip's dismissal ("keyed on the state the reader dismissed rather than on
	 * a boolean they set once"): a catalogue that gains a built-in is a new
	 * offer and comes back, while the same catalogue stays dismissed across
	 * restarts, which is exactly what this persists.
	 */
	dismissedBuiltinOfferSignature: string;

	/**
	 * Toggle the sidebar collapse state
	 */
	toggleSidebar: () => void;

	/**
	 * Set the sidebar collapse state
	 * @param collapsed - Whether the sidebar should be collapsed
	 */
	setSidebarCollapsed: (collapsed: boolean) => void;

	/**
	 * Set the current theme
	 * @param themeName - The name of the theme to set
	 */
	setTheme: (themeName: ThemeName) => void;

	/**
	 * Set the width of the chat sidebar
	 * @param width - The new width in pixels
	 */
	setChatSidebarWidth: (width: number) => void;

	/**
	 * Set which regions the sidebar shows.
	 *
	 * Takes the resolved union rather than the region to hide, because the
	 * control is the caller and the rule that keeps "neither" unreachable is
	 * `hideRegion`'s — a setter that computed it would be a second place that
	 * rule lives.
	 */
	setChatSidebarRegions: (regions: SidebarRegions) => void;

	/**
	 * Set the chats list's height in pixels.
	 *
	 * NOT clamped here, deliberately. The range a drag can produce is already
	 * clamped by the boundary's own live bounds, and a tampered value never
	 * reaches a setter at all — zustand's persist rehydrates PAST the setters —
	 * so the one place a stored height is validated is `parseSidebarListHeight`,
	 * on read, which is where a tampered value actually arrives.
	 */
	setChatSidebarListHeight: (height: number) => void;

	/**
	 * Restore the chats list to the auto rule: the boundary's double-click and
	 * its Enter key, which are the same gesture one panel over.
	 *
	 * There is deliberately no reset for the collapse state: its own control is
	 * its inverse and is on screen whenever a region is hidden.
	 */
	restoreDefaultChatSidebarListHeight: () => void;

	/**
	 * Set which region is drawn first.
	 * @param order - The region to draw above the other
	 */
	setChatSidebarOrder: (order: SidebarOrder) => void;

	/**
	 * Replace the sidebar's view. Takes the whole value rather than a patch: the
	 * popover's controls are built from `chat-sidebar-view.ts`'s own
	 * `toggleSection`/`moveSection`, which each return a complete next view.
	 */
	setChatSidebarView: (view: SidebarView) => void;

	/**
	 * Record the built-ins offer's signature as dismissed. Takes the resolved
	 * signature rather than the names, because the derivation is the module's
	 * (`builtinOfferSignature`) and the control that presses this holds it.
	 */
	dismissBuiltinOffer: (signature: string) => void;

	/**
	 * Restore the chat sidebar width to its default value
	 */
	restoreDefaultChatSidebarWidth: () => void;

	/**
	 * The composer's `@` mention recents: paths accepted as mentions in ONE
	 * workspace, most recent first.
	 *
	 * Per workspace and not global, because a path is only meaningful relative to
	 * the directory it was accepted in — offering `src/app.py` while the session is
	 * in another repository would rank a row the user cannot choose. The workspace
	 * is carried with the list rather than keyed as a map so the ring cannot grow
	 * with every directory the app has ever been in; a new workspace starts an empty
	 * list, which is also what a first launch looks like.
	 */
	mentionRecents: { cwd: string; paths: string[] } | null;

	/**
	 * Record an accepted mention. Bounded at `MENTION_RECENTS_LIMIT`, dropping the
	 * oldest, and moved to the front when re-accepted so the ring is ordered by
	 * recent use rather than by first use.
	 */
	rememberMention: (cwd: string, path: string) => void;

	/**
	 * The chat header's identity-menu recents: the profiles this app has
	 * SWITCHED TO, most recent first, one ring per menu.
	 *
	 * WHY GLOBAL RATHER THAN PER CONVERSATION. A recents band exists to make a
	 * long roster cheap to reach, and the roster is the same in every
	 * conversation: what a session's own history would describe is the ONE
	 * profile it is bound to, which the menu already reports as the current row.
	 * So the ring is app-wide (`localStorage`, via this store's persistence) and
	 * a fresh install starts with both rings empty.
	 *
	 * NAMES, NOT ROWS. The row a name describes is read from the live catalogue
	 * every open, so a name that no longer resolves is dropped at render rather
	 * than resurrecting a profile the app can no longer switch to.
	 */
	profileRecents: Record<ProfileRecencyKind, string[]>;

	/**
	 * Record a profile the owner accepted. Bounded at `PROFILE_RECENTS_LIMIT`,
	 * dropping the oldest, and moved to the front when re-used so the ring is
	 * ordered by recent use rather than by first use — the same rule
	 * `rememberMention` states one list over.
	 */
	rememberProfile: (kind: ProfileRecencyKind, name: string) => void;

	/**
	 * The conversations this window has DISPLAYED, most recent first, as session
	 * ids: the data behind the command palette's Recents section (the Cmd/Ctrl+K
	 * switcher's empty-query browse list, `docs/command-palette.md`).
	 *
	 * WHY GLOBAL AND PERSISTED. "The conversation I was in a minute ago" is a
	 * fact about the person, not about any one session, and it is most useful
	 * exactly when the window has just been reopened, so the ring rides this
	 * store's persistence like `profileRecents` does. A fresh install, and a blob
	 * written before this key existed, both read `[]` - zustand's default merge
	 * keeps the initial value for a key the persisted blob lacks, so this key
	 * needs no step of its own in the migration, and the version the file ships
	 * is not its either: `UI_PREFERENCES_VERSION` moved once, to retire
	 * `chatMeasureWidth`, a different key (whose note carries the story). A v1
	 * blob carrying BOTH keys is pinned by `scripts/palette-recents.test.mjs`, which proves the step
	 * drops the width and keeps the ring.
	 *
	 * IDS, NOT ROWS. The palette derives its rows from the live catalogue, so an
	 * id whose conversation was deleted, archived out of view or forgotten simply
	 * has no row to draw; a stale id costs a slot in the ring and nothing else, and
	 * the ring is never the thing that can resurrect a conversation.
	 */
	conversationRecents: string[];

	/**
	 * Record a conversation that became the displayed one. Bounded at
	 * `CONVERSATION_RECENTS_LIMIT` and moved to the front when revisited
	 * (`pushConversationRecent`). Called by exactly one writer,
	 * `use-conversation-recents.ts`, off the app shell's displayed-session value.
	 */
	rememberConversation: (sessionId: string) => void;
};

/**
 * The sections of the run pane that a control outside it can point at.
 *
 * A union rather than a bare string, and it is the place a second control's
 * destination has to be added: the composer's status row names one of these in a
 * `revealRunPanelSection` call, and whoever consumes the request reads the same
 * union, so a section spelled at a call site and nowhere here would be a request
 * nothing could resolve.
 *
 * The five are the pane's five LIVE lists — the plan, the roster, the tool jobs,
 * the session's armed wake schedules and its armed monitors — and they are
 * named for their sections rather than for their controls: `jobs` is the section
 * that draws `bash` rows, which the roster deliberately does not hold
 * (`run-detail-model.ts`'s partition), `wakes` is the section that draws the
 * schedules, and `monitors` the section that draws the watches — neither of
 * the last two held anywhere else in the pane.
 */
export type RunPanelSection =
	| "todos"
	| "subagents"
	| "jobs"
	| "wakes"
	| "monitors";

/**
 * Which list the browser pane's strip shows: this conversation's tabs, or all of
 * them (`docs/design/browser-approval-ux.md` 7.2).
 *
 * It is the pane's own vocabulary rather than a `SurfaceScope`, because it is a
 * CHOICE rather than a scope: `"conversation"` resolves to `{ sessionId }` for
 * whichever conversation the pane is showing, and only the pane (which knows that
 * session) can resolve it. The store holds the choice; the scope is derived.
 */
export type BrowserPaneScope = "conversation" | "all";

/**
 * The FIVE DURABLE occupants of the right slot, named by the FLAG that owns each.
 *
 * The asks drawer is the slot's transient pane and the only one outside this set
 * (see `isAskDrawerOpen`): opening it takes the slot from one of these, and this union is
 * what lets that borrow be RECORDED and given back (UX round 1, U6). Naming the flag
 * rather than the pane (`RightSlotPane`'s names are the short ones) is deliberate:
 * giving the slot back is one write to one field, so the record and the write have to
 * agree on the field's own name.
 *
 * `isCodeReviewPaneOpen` is the newest member, appended so the four that predate it
 * keep their positions in every reader that walks this order.
 */
export type DurableRightSlotPane =
	| "isCanvasOpen"
	| "isRunPanelOpen"
	| "isBrowserPaneOpen"
	| "isConsolePaneOpen"
	| "isCodeReviewPaneOpen";

/**
 * The flag that owns each durable pane, keyed by the SHORT name the slot's own
 * resolver uses (`RightSlotPane`'s spelling, minus the transient `ask`).
 *
 * Two spellings of one pane exist because they answer two questions - "which pane is
 * up?" (the resolver) and "which field do I write?" (a claim or a restore) - and this
 * map is the single place they are held against each other. A restore that wrote the
 * short name would set a field nothing reads, which is how a borrowed slot would
 * come back as an empty one.
 */
const DURABLE_PANE_FLAG: Record<
	Exclude<RightSlotPane, "ask">,
	DurableRightSlotPane
> = {
	canvas: "isCanvasOpen",
	run: "isRunPanelOpen",
	browser: "isBrowserPaneOpen",
	console: "isConsolePaneOpen",
	code: "isCodeReviewPaneOpen",
};

/**
 * Which pane holds the window's right slot, or null when the slot is empty.
 *
 * THE ONE DERIVATION, read by `resolveRightSlotWidth` and by the drawer's borrow
 * below from the same flags in the same order: `claimRightSlot` keeps at most one of
 * them true, and this is the reading that says which. A second copy of the order
 * would be a second answer to "which pane is up?", which is exactly what a reader
 * of the width and a reader of the borrow must not have.
 */
const activeRightSlotPane = (state: {
	isCanvasOpen: boolean;
	isRunPanelOpen: boolean;
	isBrowserPaneOpen: boolean;
	isConsolePaneOpen: boolean;
	isCodeReviewPaneOpen: boolean;
	isAskDrawerOpen: boolean;
}): RightSlotPane | null =>
	state.isCanvasOpen
		? "canvas"
		: state.isRunPanelOpen
			? "run"
			: state.isBrowserPaneOpen
				? "browser"
				: state.isConsolePaneOpen
					? "console"
					: state.isCodeReviewPaneOpen
						? "code"
						: state.isAskDrawerOpen
							? "ask"
							: null;

/**
 * Whether the current route can actually DRAW the pane that holds the slot.
 *
 * The claims above say which pane WANTS the slot; this is the half a claim cannot
 * answer - see `rightSlotRoute`. It is a separate function rather than folded
 * into `activeRightSlotPane` because the drawer's borrow (`evictedFlag` below)
 * records the CLAIM the drawer displaced: a claim survives routes, and a record
 * that disappeared with the route would lose the flag the drawer must give back.
 */
const rightSlotPaneDrawable = (
	pane: RightSlotPane,
	state: {
		askDrawerScope: AskScope;
		rightSlotRoute: RightSlotRouteFacts;
	},
): boolean => {
	if (pane === "ask") {
		/*
		 * THE TWO ASKS HOMES, one fact each: the fleet drawer's home is the shell
		 * (`chat-layout`), mounted on every route, so it always draws; the session
		 * drawer's home is the conversation's own mount, which a draft and a
		 * non-chat route do not have.
		 */
		return (
			state.askDrawerScope === "fleet" ||
			(state.rightSlotRoute.mounted && state.rightSlotRoute.session)
		);
	}
	/*
	 * EVERY DURABLE PANE DRAWS ON A CHAT ROUTE (the always-visible rail, D2). A
	 * pane that cannot act there - run details before a frame or on a draft, code
	 * review on a draft or without `features.code_requests` - mounts a notice that
	 * says why (`SlotPaneNotice` in `chat-content`), so the slot is never an empty
	 * reserved column: the F6 case (a remembered pane with no door to close it)
	 * cannot occur, because the rail's six doors and the notice's close are always
	 * there.
	 */
	return state.rightSlotRoute.mounted;
};

/**
 * The DURABLE flag the drawer is about to borrow the slot from, or null.
 *
 * `ask` is excluded: a second open of the drawer is not a borrow from itself, and
 * recording it would be a restore that no-ops. The null is the honest answer for an
 * empty slot - there is nothing to give back.
 */
const evictedFlag = (state: {
	isCanvasOpen: boolean;
	isRunPanelOpen: boolean;
	isBrowserPaneOpen: boolean;
	isConsolePaneOpen: boolean;
	isCodeReviewPaneOpen: boolean;
	isAskDrawerOpen: boolean;
}): DurableRightSlotPane | null => {
	const pane = activeRightSlotPane(state);
	return pane === null || pane === "ask" ? null : DURABLE_PANE_FLAG[pane];
};

/**
 * Claiming the right slot for one of the panes that can live in it.
 *
 * The rule, stated once because the panes' docs point at it: the right slot holds
 * one pane at a time, so opening one closes the others by construction, and no
 * call site has to remember which ones to clear. Each arrival cost exactly what
 * the previous one's predicted: one more name in this union and one more `===`
 * below (the console was the fourth, the code review pane is the fifth durable
 * one).
 *
 * The slot holds ONE pane, so every claim is "this side wins and the other two are
 * cleared" - a rule that was written out at each of the three call sites until
 * agent review round 1 (M4) counted them. Three copies is not redundant, it is
 * drift waiting for a reason to happen: the next person to add a term to the rule
 * (a third pane, telemetry, a width reset on the losing side) would update the two
 * toggles and miss `revealRunPanelSection`, whose body cannot simply call one of
 * them because a request and the pane it targets have to land in ONE update - the
 * request must never exist against a closed pane.
 *
 * The third pane arrived exactly as that comment predicted, and this is the whole
 * of what it cost: one more name in the union and one more `===` below. The
 * browser pane (`docs/design/browser-approval-ux.md` 7.3) is the window's, not the
 * conversation's, so it belongs in this rule rather than beside it.
 *
 * So the rule lives here, the caller names only what it is claiming, and the
 * losing side is not something any call site has to remember.
 */
const claimRightSlot = (
	pane:
		| "isRunPanelOpen"
		| "isCanvasOpen"
		| "isBrowserPaneOpen"
		| "isConsolePaneOpen"
		| "isCodeReviewPaneOpen"
		| "isAskDrawerOpen",
): Pick<
	UiPreferencesState,
	| "isRunPanelOpen"
	| "isCanvasOpen"
	| "isBrowserPaneOpen"
	| "isConsolePaneOpen"
	| "isCodeReviewPaneOpen"
	| "isAskDrawerOpen"
	| "isRightCanvasOpen"
	/*
	 * AND ANY RECORDED BORROW IS FORFEIT. A durable pane claiming the slot is the user
	 * choosing what they want there, so the pane the drawer had been covering is not
	 * owed back any more - restoring it later would reopen a surface the user replaced
	 * on purpose (UX round 1, U6).
	 */
	| "askDrawerEvictedPane"
> => ({
	isRunPanelOpen: pane === "isRunPanelOpen",
	isCanvasOpen: pane === "isCanvasOpen",
	isBrowserPaneOpen: pane === "isBrowserPaneOpen",
	isConsolePaneOpen: pane === "isConsolePaneOpen",
	isCodeReviewPaneOpen: pane === "isCodeReviewPaneOpen",
	isAskDrawerOpen: pane === "isAskDrawerOpen",
	isRightCanvasOpen:
		pane === "isCanvasOpen" ||
		pane === "isBrowserPaneOpen" ||
		pane === "isConsolePaneOpen" ||
		pane === "isCodeReviewPaneOpen",
	askDrawerEvictedPane: null,
});

/**
 * THE MEMORY SIDE OF A CLAIM, in bound mode.
 *
 * `claimRightSlot` answers "which flag wins"; this answers the other half of the
 * same act — "and what does the bound conversation remember now?". They are
 * written together in one `set()` at every durable call site. Both are no-ops in
 * unbound mode, which is what keeps stories, the desktop rigs and the mini window
 * on the global-flag behaviour byte for byte.
 */
const claimedMemory = (
	state: Pick<UiPreferencesState, "rightSlotKey" | "rightSlotMemory">,
	pane: MemoryPane,
): Partial<Pick<UiPreferencesState, "rightSlotMemory">> => {
	const key = state.rightSlotKey;
	if (typeof key !== "string") return {};
	return { rightSlotMemory: memoryPut(state.rightSlotMemory, key, pane) };
};

/**
 * THE MEMORY SIDE OF A CLOSE: the entry goes ONLY when it is this pane's.
 *
 * The guard is the rule rather than a tidy-up. A close is reached by the pane's
 * own control AND by effects that run on a mount, a route change or a remount, so
 * a conversation switch can deliver a close for the conversation the user has
 * LEFT — and deleting unconditionally would then delete the entry the
 * destination's own bind is entitled to restore, which is the #894 defect in
 * reverse. "This conversation has X open" is the only thing a close may retract,
 * so it is the only thing checked.
 */
const releasedMemory = (
	state: Pick<UiPreferencesState, "rightSlotKey" | "rightSlotMemory">,
	pane: MemoryPane,
): Partial<Pick<UiPreferencesState, "rightSlotMemory">> => {
	const key = state.rightSlotKey;
	if (typeof key !== "string") return {};
	const memory = memoryRemove(state.rightSlotMemory, key, pane);
	// The same array back means nothing was retracted: say nothing rather than
	// hand `persist` a write that changes no byte.
	return memory === state.rightSlotMemory ? {} : { rightSlotMemory: memory };
};

/**
 * THE MEMORY SIDE OF A DISMISS: the bound conversation's entry goes, whatever it
 * holds (#1079).
 *
 * `releasedMemory`'s guard is the pane the closing control belongs to, which is
 * what an automatic close needs; here the guard would be wrong. The asks drawer
 * does not know which pane it displaced - bound, the memory is the record, and the
 * record can even name a pane the drawer never covered (the fleet drawer travels
 * between conversations, so it can be closed over a conversation whose entry the
 * user has never seen the pane for) - and it does not need to know: the press said
 * "empty this slot", so the conversation is meant to come back with NO pane. That
 * is why the pure helper is `memoryDismiss` rather than `memoryRemove` with a pane
 * guessed at the call site.
 */
const dismissedMemory = (
	state: Pick<UiPreferencesState, "rightSlotKey" | "rightSlotMemory">,
): Partial<Pick<UiPreferencesState, "rightSlotMemory">> => {
	const key = state.rightSlotKey;
	if (typeof key !== "string") return {};
	const memory = memoryDismiss(state.rightSlotMemory, key);
	return memory === state.rightSlotMemory ? {} : { rightSlotMemory: memory };
};

export type RightSlotPane =
	| "canvas"
	| "run"
	| "browser"
	| "console"
	| "code"
	| "ask";

/**
 * WHAT THE CURRENT ROUTE CAN RENDER, in the slot's own terms (#868).
 *
 * Two facts a claim cannot answer, each mirrored from ONE mount gate in
 * `chat-content` (see `rightSlotRoute` for why the split is exactly these):
 *
 * - `mounted` - the chat surface that hosts the slot is on screen at all; false
 *   on settings/agents routes, where none of the five panes can draw. On a
 *   mounted route every durable pane draws (a pane that cannot act draws a
 *   notice saying why), and every rail door is present.
 * - `session` - the route shows a conversation, the session-scoped asks
 *   drawer's home; the fleet scope's home is the shell and needs no fact.
 */
export type RightSlotRouteFacts = {
	mounted: boolean;
	session: boolean;
};

/**
 * The empty route: nothing drawable. Shared so the store's initial state and the
 * chat surface's unmount reset are one value rather than two spellings.
 */
export const EMPTY_RIGHT_SLOT_ROUTE: RightSlotRouteFacts = Object.freeze({
	mounted: false,
	session: false,
});

/**
 * The empty memory: a launch knows no conversation's history yet. Shared so the
 * store's initial state and a suite's reset are one value rather than a fresh
 * array each — and FROZEN, because the list is read by every projection while
 * only the pure writers below ever replace it.
 */
export const EMPTY_RIGHT_SLOT_MEMORY: RightSlotMemory = Object.freeze([]);

/**
 * The width the right slot gives the open pane, for the row it shares with the
 * conversation — ONE implementation, TWO callers, which are exactly the two that
 * can disagree about where the slot's leading edge is:
 *
 * - `chat-layout.tsx` paints the 32px chrome lane above the row, and its last
 *   stop has to land on the pane's leading edge;
 * - `chat-content.tsx` renders the panes, and this is what the canvas's own
 *   width is now decided by rather than by a formula beside it.
 *
 * WHY A SHARED NUMBER RATHER THAN TWO DERIVATIONS, in one sentence: the lane and
 * the pane disagreeing by even the transition's width is a horizontal band of the
 * wrong ground across the pane at y32, which is the operator's original top-edge
 * report with a different cause — so the two callers are made to read the same
 * measurement rather than to agree by convention.
 *
 * WHY IT IS A NUMBER AND NOT "WHICH PANE IS OPEN": the panes differ in their
 * FLOORS (the canvas holds documents and stops at 400 docked, the run pane's
 * roster fits at 320, a page and a terminal grid need 480), and any union of pane
 * ids would carry those with it, i.e. a second place deciding which width belongs
 * to an open pane. The ceilings do not differ: `RIGHT_SLOT_MAX_PX` is one number
 * for the slot, which is why this function answers one width and the pane only
 * supplies a floor. The caller asks "how wide is the slot" and gets the one answer
 * that is true for the pane actually open.
 *
 * THE ARITHMETIC IS THE ROW'S OWN FLEX, restated once: the row is the work area
 * beside the sidebar, the conversation's floor is CHAT_PANE_MIN_PX of it, and the
 * pane takes what is left. That is why the canvas resolves through
 * `canvasDockWidth` - the same leftover under the slot's one ceiling - and why
 * the other panes are `min(preference, leftover)`; the two spellings are one
 * subtraction. A preference of 0 is the store's "unset" and resolves to
 * `DEFAULT_RIGHT_SLOT_WIDTH` for EVERY pane (#872 follow-up; it used to be one
 * seed per pane, which is what re-sized the slot on a switch even before anyone
 * had dragged); since #677 a non-zero preference is the ONE shared
 * `rightSlotWidth`. Every branch holds the pane's own floor and the slot's ONE
 * ceiling (`RIGHT_SLOT_MAX_PX`) through `rightSlotPaneWidth`: a shared width
 * below a pane's floor lifts to it here, where all three writers of the value
 * are covered at once - see the floor constants below.
 *
 * THE OVERLAY MODE, PER OCCUPANT, because the mode and the arithmetic are easiest
 * to get out of step. The CANVAS: when the row cannot host it beside the
 * conversation, chat-content stops drawing the divider and the canvas draws at the
 * leftover — `min(preference, row - 480)` - because the conversation keeps its 480px
 * floor beside it; this function's answer is that width. (The canvas's name for the
 * mode is historical: since `1e88f7fc167` removed the pane's `absolute` positioning
 * the canvas no longer covers the conversation - the mode withholds the divider and
 * the data attribute; `canvasPaneMode` carries the note.) At the rows where a naive
 * reading would disagree (a preference smaller than the leftover), the canvas draws
 * at its preference and this function says so.
 *
 * THE ASK DRAWER IS THE EXCEPTION, and it is deliberate: below the breakpoint it
 * draws a right-anchored SHEET (`askPanePresentation`, `chat-sidebar-layout.ts`),
 * and this function keeps answering the DOCKED arithmetic (`row - 480`), which is
 * not the sheet's width. No mount draws this number for the sheet: the lane's stop
 * and `data-slot-edge` read the presentation's width in `chat-layout.tsx`, the drawer
 * draws it (`chat-content.tsx` / `chat-layout.tsx`), and this answer is only the width
 * a docked drawer would have had. A story arm that draws the sheet must read
 * `askPanePresentation` for the same reason. Two readings of one pane, each with its
 * own reader, rather than a mode branch in the width resolver.
 *
 * UNMEASURED IS NOT ZERO. `rowWidth` is 0 for the frame before the row's first
 * measurement, and answering 0 there would tell the lane the slot has no pixels —
 * a full-width elevated band for one frame, then animated away — while the panes
 * draw at their preferences in that same frame (the rule `chat-content.tsx`
 * records for the canvas). The preference is the honest answer, and the measured
 * row corrects it in the same commit.
 *
 * Precedence is the reading order of the five and it only matters if the store's
 * own invariant ever breaks: `claimRightSlot` above makes the flags mutually
 * exclusive by construction, so at most one of them is ever true.
 *
 * AND A CLAIMED PANE IS NOT YET A DRAWN ONE (#868): the flags persist across
 * routes by design, so before answering a width this reads the route's own facts
 * (`rightSlotPaneDrawable` over `rightSlotRoute`) - a pane on a route with no
 * chat surface and a session-scoped drawer on a route with no conversation are
 * claims with nothing to mount, and they answer 0.
 */
export function resolveRightSlotWidth(
	rowWidth: number,
	state: UiPreferencesState,
): number {
	const pane: RightSlotPane | null = activeRightSlotPane(state);
	/*
	 * A CLAIMED PANE THE ROUTE CANNOT DRAW IS NOT AN OCCUPIED SLOT (#868): this
	 * answer is the lane's stop and the column's deficit, and a width for a pane
	 * nothing will mount is the empty band and the reserved column the issue
	 * reports. See `rightSlotPaneDrawable` / `rightSlotRoute`.
	 */
	if (pane === null || !rightSlotPaneDrawable(pane, state)) return 0;

	// THE SHARED WIDTH OR THE ONE DEFAULT, HELD TO THIS PANE'S FLOOR AND THE
	// SLOT'S ONE CEILING: one read, one default + four floors + one ceiling,
	// which is the whole of #677 at the resolving end (see `rightSlotWidth`,
	// `RIGHT_SLOT_MAX_PX` and the floor constants).
	let preferred: number;
	switch (pane) {
		/*
		 * THE ASKS DRAWER WEARS THE CANVAS'S GEOMETRY, deliberately and not by
		 * oversight (design note §2: the drawer "must be a member of the existing canvas
		 * family"). Reusing the floor and the band is what makes the card "never again
		 * the widest thing on the screen": its width is the family's, so it needs no rule
		 * of its own - which is the mistake the note names ("do not patch the width
		 * separately"). Since the slot has one ceiling, this is simply the width every
		 * pane opens at; the canvas dock's arithmetic (`canvasDockWidth`) bounds it by the
		 * row below.
		 */
		case "canvas":
		case "ask":
			preferred = rightSlotPaneWidth(CANVAS_PANE_MIN_PX, state.rightSlotWidth);
			break;
		case "run":
			preferred = rightSlotPaneWidth(RUN_PANEL_MIN_PX, state.rightSlotWidth);
			break;
		case "browser":
			preferred = rightSlotPaneWidth(
				BROWSER_PANEL_MIN_PX,
				state.rightSlotWidth,
			);
			break;
		case "console":
			preferred = rightSlotPaneWidth(
				CONSOLE_PANEL_MIN_PX,
				state.rightSlotWidth,
			);
			break;
		/*
		 * THE CODE REVIEW PANE WEARS THE RUN PANEL'S FLOOR, deliberately (design
		 * §9 gave the two one ladder): its rows are the same kind of
		 * prose-and-figures content the run panel draws, so one floor for the two is
		 * one number to keep true rather than two that can drift. There is no
		 * per-pane ceiling left to carry - `RIGHT_SLOT_MAX_PX` is the slot's.
		 */
		case "code":
			preferred = rightSlotPaneWidth(RUN_PANEL_MIN_PX, state.rightSlotWidth);
			break;
	}
	if (rowWidth <= 0) return preferred;

	if (pane === "canvas" || pane === "ask") {
		return Math.min(preferred, canvasDockWidth(rowWidth));
	}
	/*
	 * THE SPLIT PRESET (`docs/SUBAGENT_COMPOSER.md` § 5): a child reader open in
	 * the run pane with "Split evenly" on takes half the row, under the SAME two
	 * floors and the one ceiling the drag obeys. Stated as its own step so the
	 * arithmetic reads: half the row, lifted to the pane's floor, held to the
	 * slot's ceiling, then the row's leftover beside a conversation at its floor
	 * — which is what makes a split at a row narrower than 2 × 480 degrade
	 * exactly as a drag to that width would (the conversation keeps 480).
	 */
	if (pane === "run" && state.rightSlotSplit && state.runReaderOpen) {
		preferred = Math.min(
			RIGHT_SLOT_MAX_PX,
			Math.max(RUN_PANEL_MIN_PX, Math.floor(rowWidth / 2)),
		);
	}
	return Math.min(preferred, Math.max(0, rowWidth - CHAT_PANE_MIN_PX));
}

/**
 * The width ONE pane asks for, before the row has a say: the shared preference
 * (or the slot's one default while it is unset), held to that pane's own floor
 * and the slot's one ceiling.
 *
 * ONE ARITHMETIC, EVERY READER. `resolveRightSlotWidth` uses it for all six panes'
 * preference, and `chat-content.tsx` uses it for the four `effective*PanelWidth`
 * values it hands its `PaneSlot`s and separators - so a drag, a pane switch and
 * the drawn column cannot disagree about the band. The floor is the pane's (what
 * its own content needs); the ceiling is the slot's (`RIGHT_SLOT_MAX_PX`). That
 * split is what makes one shared width possible at all: below a pane's floor the
 * shared value lifts to that floor, and above it the width is one width for
 * everybody, up to one number none of them exceeds.
 */
export function rightSlotPaneWidth(
	floor: number,
	rightSlotWidth: number,
): number {
	return Math.min(
		RIGHT_SLOT_MAX_PX,
		Math.max(floor, rightSlotWidth || DEFAULT_RIGHT_SLOT_WIDTH),
	);
}

/**
 * Whether anything is DRAWN in the right slot - the boolean the header's
 * OS-corner reservation reads (chat redesign §J4).
 *
 * The width resolver's sibling: same claim, same drawable check
 * (`rightSlotPaneDrawable`), so the lane's stop, the column's deficit and the
 * header's reservation are three reads of ONE answer rather than three copies of
 * a disjunction - which is exactly the disagreement #868 caught.
 */
export function resolveRightSlotOccupied(state: UiPreferencesState): boolean {
	const pane = activeRightSlotPane(state);
	return pane !== null && rightSlotPaneDrawable(pane, state);
}

/**
 * WHICH pane is drawn in the right slot, or null - the question the panel rail's
 * lit state asks (#872).
 *
 * The sibling of `resolveRightSlotOccupied` that answers WHICH rather than
 * WHETHER, built from the same two inputs (`activeRightSlotPane` and
 * `rightSlotPaneDrawable`) and not from a copy of their disjunction - a copy is
 * what #868 caught disagreeing with the width resolver. A pane that is CLAIMED
 * but that the route cannot draw (the run panel on a draft, any pane on a
 * settings route) answers null here, so the rail lights nothing for it: a lit
 * item is a statement that this is what is on screen, and a claim that outlived
 * its route is not on screen.
 *
 * It returns the short name, a primitive, so a `useUiPreferencesStore(selector)`
 * subscriber re-renders only when the answer changes. `"ask"` is a legitimate
 * answer: the rail reads it as "the slot is held by the drawer" and lights the
 * ASKS item (#896; before the move the rail carried no asks item, so this answer
 * lit nothing), leaving the borrowed pane's own flag (`askDrawerEvictedPane`)
 * out of it - lighting the covered pane would say something false.
 */
export function resolveDrawnRightSlotPane(
	state: UiPreferencesState,
): RightSlotPane | null {
	const pane = activeRightSlotPane(state);
	return pane !== null && rightSlotPaneDrawable(pane, state) ? pane : null;
}

/**
 * Whether the pane DRAWN in the right slot is one of the two that size
 * themselves like the canvas - the canvas itself and the asks drawer - which is
 * the question the sidebar's yield is asking (agent review round 1, R2).
 *
 * `resolveSidebarLayout`'s last argument is §I's first yielding step: a docked
 * sidebar steps down to the strip so a DOCKING canvas keeps its 400px floor. It
 * used to be fed the bare `isCanvasOpen || isAskDrawerOpen`, which is the same
 * claim-only reading #868 removed from the width and the header: a flag that
 * outlived its route (a session-scoped drawer on a draft, the canvas on a
 * settings route) still collapsed the sidebar at 1024-1139px for a pane nobody
 * could see. The run panel, the browser and the console are deliberately not in
 * this answer - they never yielded the sidebar before, and the row's own width
 * arithmetic (`resolveRightSlotWidth`) is what keeps their floors.
 *
 * It is a third reader of the SAME two inputs (`activeRightSlotPane` and
 * `rightSlotPaneDrawable`), not a third copy of the disjunction: the shell reads
 * it because the sidebar belongs to the shell, above the component that
 * publishes the route facts.
 */
export function resolveRightSlotYieldsSidebar(
	state: UiPreferencesState,
): boolean {
	const pane = activeRightSlotPane(state);
	return (
		(pane === "canvas" || pane === "ask") && rightSlotPaneDrawable(pane, state)
	);
}

/**
 * A one-shot request to bring the code review pane to attention (UX round 1,
 * U11): the chip's press while the pane is open re-requests, and the pane
 * answers by focusing its own root. A nonce so two presses are two requests.
 */
export type CodeReviewReveal = {
	nonce: number;
};

/**
 * A one-shot request to bring one of the pane's sections into view.
 */
export type RunPanelReveal = {
	section: RunPanelSection;
	/**
	 * Bumped on every request, so two presses of the same section are two
	 * requests. Anything reacting to the request can then compare the pair rather
	 * than rely on the object identity of a fresh `set`, which is the property a
	 * future refactor would silently take away.
	 */
	nonce: number;
};

/**
 * Store for managing UI preferences
 *
 * Uses zustand's persist middleware to save the state to localStorage
 */
/**
 * Default values for canvas and chat sidebar widths
 *
 * The chat sidebar's default is the ONE sidebar's: 260px, user-resizable
 * 220-560, and those three numbers live in
 * `features/chat/chat-sidebar-layout.ts` so the component, the store's clamp and
 * the desktop suite all read one table rather than three copies of it. It was
 * 280 (clamped 240-360) when this was the chat route's SECOND column, beside a
 * 220px rail: the pair is now one column, and 260 is what the merged contents
 * need.
 */
/**
 * THE ONE WIDTH THE RIGHT SLOT OPENS AT while the shared `rightSlotWidth` is
 * unset (0) - the experience of anyone who has never dragged a divider - for
 * every pane that can occupy the slot: the run panel, the browser, the console,
 * the code review pane, and the canvas and asks drawer with them.
 *
 * WHY ONE NUMBER (#872 follow-up). Until it, an unset slot resolved to a seed per
 * pane - run 420, browser 640, console 796 (100 columns), canvas 800 - so
 * switching panes re-sized the slot, and the chat column re-wrapped the
 * transcript on every switch (measured at 1280: 551px with the run panel open,
 * 474px with the browser or console). #677 made the DRAGGED width shared; this
 * makes the width nobody dragged shared too.
 *
 * IT IS ALSO THE CANVAS'S AND THE ASKS DRAWER'S OPENING WIDTH, which took a
 * second step: their resolvers used to clamp to the canvas dock's own 560 cap, so
 * the drawer and the canvas opened 80px narrower than the panes beside them even
 * with the one default in place. With one ceiling for the slot
 * (`RIGHT_SLOT_MAX_PX`) the only thing that can make a pane narrower than 640 is
 * the row itself, and that bound is the same subtraction for all six.
 *
 * WHY 640 AND NOT A ROUNDER 600. It is the number the browser already shipped
 * (a page's room), and it is exactly 80 terminal columns at the shipped face:
 * `ceil(80 x measureCell().cellWidth)` is 624 (a 7.8px cell at the 13px face)
 * plus the pane's 16px of chrome - the `px-2` gutter on each side of the
 * terminal in `console-pane.tsx` - is 640. `scripts/console-pane.test.mjs` pins
 * that sum, so a font step or a gutter change breaks a test rather than silently
 * cropping the grid. 600 is a 74-column pane, i.e. a cropped legacy-80 grid. The console's old 100-column default (796) is dropped:
 * it was already undelivered below ~1580px windows, where the row's leftover
 * capped it, and the user can still drag to 100 columns.
 *
 * WHAT IT DOES NOT TOUCH: the per-pane FLOORS (run 320, browser and console 480,
 * canvas 400), the slot's one ceiling (`RIGHT_SLOT_MAX_PX`, 1200, in
 * `chat-sidebar-layout.ts`), the meaning of 0 as "unset", and every stored width
 * - nothing persisted changes meaning, which is why this rides without a
 * persist-version step.
 */
export const DEFAULT_RIGHT_SLOT_WIDTH = 640;
/*
 * THE CANVAS'S 450 ZERO-READ IS RETIRED WITH THE FOUR SLOTS (#677). An unset
 * preference used to read as 450 for the canvas alone - a number nothing
 * persisted, since the canvas divider's own floor keeps every drag above it.
 * One unset meaning one thing makes 450 unreachable: an unset canvas starts from
 * `DEFAULT_RIGHT_SLOT_WIDTH` like every other pane, and the row's leftover bounds
 * it exactly as it bounds theirs.
 */
const DEFAULT_CHAT_SIDEBAR_WIDTH = SIDEBAR_DEFAULT_WIDTH;
/**
 * How many accepted mentions one workspace remembers.
 *
 * A ring of about 20, which is the design direction's number and a bounded amount
 * of `localStorage`: the pool exists to make `@` fast in a repository you have
 * been working in, and twenty paths is more than any single session's working set.
 */
export const MENTION_RECENTS_LIMIT = 20;

/**
 * How many profiles one identity menu remembers.
 *
 * Four, and the number is a bound on the BAND rather than on the list: the band is
 * a shortcut above a roster that is still complete underneath it. It is also what
 * fits: four of the app's two-line rows plus a band heading (4 x 48 + 28 = 220px,
 * against the ~247px of rows the panel's ceiling leaves - see
 * `IDENTITY_MENU_MAX_HEIGHT`), so opening the menu shows the recent band AND the
 * heading of the full roster below it. A longer ring would scroll the "all" band
 * out of sight on open, which is a band hiding a list rather than a shortcut to
 * one.
 */
export const PROFILE_RECENTS_LIMIT = 4;
/**
 * How many visited conversations the ring remembers.
 *
 * Twenty, and the number is deliberately larger than what the palette draws
 * (`RECENTS_PIN_CAP`, five): the ring is the memory, the pin is the shortcut. The
 * surplus is what keeps the pin full when some remembered conversations stop
 * being eligible - the one on screen is excluded, unread ones live in the Unread
 * section, and deleted or archived ones have no catalogue row - so a ring of five
 * would routinely show two or three rows where five exist. Twenty ids is a few
 * hundred bytes of localStorage, and past that depth "recent" has stopped meaning
 * anything the sidebar's own list does not answer better.
 */
export const CONVERSATION_RECENTS_LIMIT = 20;

/**
 * The floor each pane's own control stops a drag at — and, since the #677
 * round-1 review (D2), the floor the RESOLVER holds the shared width to.
 *
 * ONE COLUMN, FOUR MINIMUMS, and they are properties of what each pane holds
 * rather than of the slot: a page stops being a page under ~480 (the browser
 * default's own note above), a document under 400 (`CANVAS_PANE_MIN_PX`,
 * `chat-sidebar-layout.ts`), a terminal grid under its measured 480, and the
 * run pane's roster is the one that fits at 320. A shared width BELOW a pane's
 * floor lifts to that floor THERE — the one-width rule holds exactly over
 * [480, ∞), where every pane can honour it, and below that each pane draws its
 * own floor, which is the width its own separator announces (`aria-valuemin`).
 *
 * WHY THE RESOLVER AND NOT THE WRITE: `rightSlotWidth` arrives from three
 * directions — a drag on this pane's divider, a drag on ANOTHER pane's, and
 * the persisted blob of an older build — and only the first is inside any
 * writer's reach; clamping where the width is READ makes all three hold, and
 * `chat-content.tsx`'s per-pane `effective*` computations (the values the
 * dividers and `PaneSlot`s are handed) clamp on the same constants, so a
 * separator's range and its pane's drawn width cannot disagree.
 */
export const RUN_PANEL_MIN_PX = 320;
export const BROWSER_PANEL_MIN_PX = 480;
export const CONSOLE_PANEL_MIN_PX = 480;

/**
 * One blip mark: which conversation's console finished something, on which
 * surface, and when.
 *
 * `at` is what separates the mark's two painted states (§12.2): a fresh mark
 * PULSES in the accent, because something is unread and the accent is earned, and
 * a mark that has had its pulse rests in `inkMuted` — the canvas button's own dot
 * colour, which is what "nothing more is happening right now" looks like in this
 * header. See `CONSOLE_BLIP_PULSE_MS`.
 *
 * The session is part of the mark rather than derived from the handle because the
 * header can only filter by session: a surface handle is globally unique
 * (`con:<n>:<nonce>`), so clearing by surface alone is unambiguous, while "does
 * THIS conversation's console have anything unread" is the header's question.
 */
export interface ConsoleUnseenMark {
	sessionId: string;
	surface: string;
	/** `Date.now()` at the completion. Persisted with the mark, so a relaunch
	 * restores a RESTING dot rather than a pulse for something that happened before
	 * the app started. */
	at: number;
}

/**
 * How long a completion pulses before its dot rests.
 *
 * Five seconds is two and a half cycles of the app's own `pulse-visible` step
 * (2 s), which is long enough to be seen by someone returning to the window and
 * short enough not to be a permanent animation - the point of the resting state is
 * that an unread mark must not animate for ever.
 */
export const CONSOLE_BLIP_PULSE_MS = 5_000;

/** Whether one surface is carrying an uncleared mark. */
export const isConsoleUnseen = (
	marks: readonly ConsoleUnseenMark[],
	surface: string,
): boolean => marks.some((mark) => mark.surface === surface);

/** Whether any of these marks is still fresh enough to pulse. */
export const consoleBlipPulsing = (
	marks: readonly ConsoleUnseenMark[],
	now: number = Date.now(),
): boolean => marks.some((mark) => now - mark.at < CONSOLE_BLIP_PULSE_MS);

/** Whether ONE conversation's console has anything unread, which is the header's
 * dot (§12.2's "a dot, not a count"). */
export const consoleUnseenForSession = (
	marks: readonly ConsoleUnseenMark[],
	sessionId: string | null,
): number =>
	sessionId === null
		? 0
		: marks.filter((mark) => mark.sessionId === sessionId).length;

/**
 * A shared empty array for the blip's initial state, so a store that has never
 * marked anything does not hand out a new `[]` on every read (which would make
 * every subscriber re-render on every unrelated commit).
 */
const EMPTY_CONSOLE_UNSEEN: ConsoleUnseenMark[] = [];

/**
 * The persisted blob's schema version, which `migrateUiPreferences` walks a stored
 * blob up to.
 *
 * v1 is the one-slot pane width (#677). v2 (#895) DROPS `chatMeasureWidth`: the
 * conversation column's two drag handles and the width they persisted were
 * removed, so the column is the stylesheet's one 810px everywhere. A reader who
 * had dragged it to 520 or to 1100 silently gets 810 - no toast, because a toast
 * would describe a feature that no longer exists. Without this step the stale key
 * would survive: zustand's default merge copies every persisted key onto the
 * state, and the rest-spread in `persistedUiPreferences` would write it back to
 * disk on every save, so it would sit in the profile forever, read by nothing.
 *
 * No DOM cleanup rides with it. The inline `--lo-chat-measure-override` the old
 * `onRehydrateStorage` published lived on the live renderer document only, and a
 * relaunch starts from a document that never had it.
 *
 * THE COLLISION RULE FOR THE NEXT EDITOR. Other lanes may also bump this number
 * (a future one-width-range change is the likely one), and two branches that
 * each take "2" merge cleanly and then disagree about what v2 means. Whoever
 * merges second renumbers, and decides after measuring rather than remembering:
 * `git show origin/main:src/renderer/src/shared/store/ui-preferences-store.ts |
 * grep 'version:'` for the value on main now, and whether that value shipped in a
 * tag (a shipped number is spent - a profile stored at it will never run its step
 * again, so a new step needs a new number). Then add the new step under its own
 * `if (version < N)` in `migrateUiPreferences`; never edit a shipped step.
 *
 * THE RULE WAS EXERCISED ONCE, BY THE #894 FOLD: this branch first carried the
 * right slot's memory as v2 beside a duplicate of #895's step; the fold onto
 * `main` keeps #895's v2 (the copy that shipped) and renumbers the memory step
 * to v3, dropping the duplicate.
 *
 * v5 IS THE APPEARANCE LAYERS: per-mode `contrast` and `accent`, the
 * `customAccents` swatches and `customThemeId`. Additive - the step only seeds
 * the defaults (a v4 profile renders exactly as before: Standard contrast, the
 * theme's own accent, no custom theme) - and `merge` re-sanitises them on every
 * load, so a hand-edited value cannot reach the composition engine.
 *
 * v3 (#894) IS THE RIGHT SLOT'S MEMORY: the four global pane flags stop being
 * persisted and become the bound conversation's projection, so the step lifts
 * whichever flag was true into `rightSlotLegacySeed` - the one-shot seed the
 * first bind plants - and deletes the four keys.
 *
 * v6 DROPS `showAgentReasoning`. Its only control, General Settings' "show agent
 * reasoning" switch, was removed because the canonical transcript has no
 * reasoning record kind: the switch toggled a flag that only Storybook-only legacy
 * components read, so it changed nothing in the shipped app. Same shape as v2's
 * `chatMeasureWidth`: without the step the stale key would be copied onto the
 * state by zustand's merge and written back by the rest-spread on every save.
 *
 * v7 IS THE COMMAND PALETTE'S ROW ORDER (`paletteSort`): relevance by default, or
 * recency, inside one list. Additive - a v6 profile orders the palette exactly as
 * it did before (relevance), because the step seeds the default and nothing else -
 * and the merge re-validates it on every load, so a hand-edited value cannot reach
 * the ranking.
 *
 * v8 RETIRES WORKSPACE TABS & INTRODUCES OVERVIEW CARD + UNIFIED RIGHT CANVAS:
 * drops `workspaceTabs`, `workspaceAutoClose`, and `workspaceTabOrder`, seeds
 * `overviewCardOpen` (true), `overviewCardMinimized` (false), and
 * `overviewCardSections` ({}), folds any legacy open right-slot pane boolean
 * into `isRightCanvasOpen`, and deletes retired global pane booleans.
 */
export const UI_PREFERENCES_VERSION = 8;

/**
 * The keys v2 removes from a stored blob. A list rather than a `delete
 * blob.chatMeasureWidth` so the retired name is stated once, with the step that
 * drops it, and the computed `delete` is the shape the lint accepts (the v1 fold
 * below does the same).
 */
const RETIRED_IN_V2: readonly string[] = ["chatMeasureWidth"];

/** The keys v6 removes from a stored blob; see `UI_PREFERENCES_VERSION`. */
const RETIRED_IN_V6: readonly string[] = ["showAgentReasoning"];

/** The keys v8 removes from a stored blob; see `UI_PREFERENCES_VERSION`. */
const RETIRED_IN_V8: readonly string[] = [
	"workspaceTabs",
	"workspaceAutoClose",
	"workspaceTabOrder",
	"isRunPanelOpen",
	"isBrowserPaneOpen",
	"isConsolePaneOpen",
	"isCodeReviewPaneOpen",
];

/**
 * The palette's row order, re-validated on every load.
 *
 * `localStorage` is not a trusted input (hand edit, downgrade, half-written
 * blob), and the value decides the ORDER OF EVERY ROW on a surface the user opens
 * to navigate the app, so an unrecognised string becomes the default rather than
 * reaching `compareMatches`'s `=== "recent"` test and silently meaning "best" by
 * accident. The default is spelled here, once, and `DEFAULT_PALETTE_SORT` in
 * `palette-search.ts` is the same answer: this module cannot import that one at
 * runtime without dragging the whole ranking into every store consumer.
 */
export function sanitizePaletteSort(value: unknown): PaletteSort {
	return value === "recent" ? "recent" : "best";
}

const UI_PREFERENCES_PERSIST_DEBOUNCE_MS = 250;
const uiPreferencesRawStorage = quotaSafePersistStorage<
	Record<string, unknown>
>({
	storeName: "ui-preferences-storage",
});
let uiPersistDebounceDepth = 0;
let pendingUiPersist: {
	name: string;
	value: { state: Record<string, unknown>; version?: number };
} | null = null;
let pendingUiPersistTimer: ReturnType<typeof setTimeout> | null = null;
let lastUiPersistedStorage: Storage | null = null;
let lastUiPersistedState: Record<string, unknown> | null = null;
let lastUiPersistedVersion: number | undefined;
let uiUnloadListenersInstalled = false;
let lastRightSlotMemoryInput: RightSlotMemory | undefined;
let lastRightSlotMemoryOutput: RightSlotMemory = [];

function shallowEqualRecord(
	a: Record<string, unknown>,
	b: Record<string, unknown>,
): boolean {
	if (a === b) return true;
	let countA = 0;
	for (const key in a) {
		if (!Object.prototype.hasOwnProperty.call(a, key)) continue;
		const valA = a[key];
		// Zustand's `partialize` leaves action functions on `state` (`JSON.stringify`
		// omits functions); ignore them so only persisted data refs gate writes.
		if (typeof valA === "function") continue;
		countA += 1;
		if (!Object.is(valA, b[key])) return false;
	}
	let countB = 0;
	for (const key in b) {
		if (!Object.prototype.hasOwnProperty.call(b, key)) continue;
		if (typeof b[key] === "function") continue;
		countB += 1;
	}
	return countA === countB;
}

function writeUiPreferencesNow(
	name: string,
	value: { state: Record<string, unknown>; version?: number },
): void {
	let currentStorage: Storage | null = null;
	try {
		currentStorage = globalThis.localStorage ?? null;
	} catch {
		currentStorage = null;
	}
	if (
		currentStorage !== null &&
		currentStorage === lastUiPersistedStorage &&
		lastUiPersistedState !== null &&
		lastUiPersistedVersion === value.version &&
		shallowEqualRecord(lastUiPersistedState, value.state)
	) {
		return;
	}
	uiPreferencesRawStorage.setItem(name, value);
	lastUiPersistedStorage = currentStorage;
	lastUiPersistedState = value.state;
	lastUiPersistedVersion = value.version;
}

/** Flush any debounced UI preference resize write to `localStorage` immediately. */
export function flushUiPreferencesPersist(): void {
	if (pendingUiPersistTimer !== null) {
		clearTimeout(pendingUiPersistTimer);
		pendingUiPersistTimer = null;
	}
	const pending = pendingUiPersist;
	if (!pending) return;
	pendingUiPersist = null;
	writeUiPreferencesNow(pending.name, pending.value);
}

function ensureUiUnloadFlushListeners(): void {
	if (uiUnloadListenersInstalled) return;
	const win = globalThis.window;
	if (!win || typeof win.addEventListener !== "function") return;
	uiUnloadListenersInstalled = true;
	win.addEventListener("pagehide", flushUiPreferencesPersist);
	win.addEventListener("beforeunload", flushUiPreferencesPersist);
}

function withDebouncedUiPersist(run: () => void): void {
	uiPersistDebounceDepth += 1;
	try {
		run();
	} finally {
		uiPersistDebounceDepth -= 1;
	}
}

// Wrap persistence to: (1) skip JSON.stringify + localStorage.setItem when only
// transient/unpersisted fields moved, and (2) debounce continuous divider drag
// writes (`setRightSlotWidth`, `setChatSidebarWidth`, `setChatSidebarListHeight`)
// to collapse ~120 Hz drag bursts while keeping discrete preference updates and
// `rehydrate()` migrations synchronous for callers and tests.
const uiPreferencesPersistStorage: PersistStorage<unknown> = {
	getItem: (name) => {
		// Invalidate ref cache on read/rehydrate so external localStorage edits
		// (tests or migrations) always re-persist cleanly.
		lastUiPersistedStorage = null;
		lastUiPersistedState = null;
		lastUiPersistedVersion = undefined;
		return uiPreferencesRawStorage.getItem(name);
	},
	setItem: (name, value) => {
		const envelope = value as {
			state: Record<string, unknown>;
			version?: number;
		};
		if (uiPersistDebounceDepth > 0) {
			if (pendingUiPersistTimer === null) {
				// Leading-edge write keeps isolated calls (and synchronous round-trip
				// tests) immediately durable; subsequent calls inside the 250 ms window
				// defer to a single trailing flush, collapsing 120 Hz drags to <= 2 writes.
				writeUiPreferencesNow(name, envelope);
				pendingUiPersist = null;
			} else {
				pendingUiPersist = { name, value: envelope };
				clearTimeout(pendingUiPersistTimer);
			}
			ensureUiUnloadFlushListeners();
			pendingUiPersistTimer = setTimeout(() => {
				pendingUiPersistTimer = null;
				flushUiPreferencesPersist();
			}, UI_PREFERENCES_PERSIST_DEBOUNCE_MS);
			(pendingUiPersistTimer as { unref?: () => void }).unref?.();
			return;
		}
		if (pendingUiPersistTimer !== null) {
			clearTimeout(pendingUiPersistTimer);
			pendingUiPersistTimer = null;
		}
		pendingUiPersist = null;
		writeUiPreferencesNow(name, envelope);
	},
	removeItem: (name) => {
		if (pendingUiPersistTimer !== null) {
			clearTimeout(pendingUiPersistTimer);
			pendingUiPersistTimer = null;
		}
		pendingUiPersist = null;
		lastUiPersistedStorage = null;
		lastUiPersistedState = null;
		lastUiPersistedVersion = undefined;
		uiPreferencesRawStorage.removeItem(name);
	},
};

export const useUiPreferencesStore = create<UiPreferencesState>()(
	persist(
		(set, get) => ({
			overviewCardOpen: true,
			overviewCardMinimized: false,
			overviewCardSections: {},
			setOverviewCardOpen: (open) =>
				set(
					open
						? { overviewCardOpen: true, overviewCardMinimized: false }
						: { overviewCardOpen: false },
				),
			setOverviewCardMinimized: (minimized) =>
				set({ overviewCardMinimized: minimized }),
			toggleOverviewCard: () =>
				set((state) => {
					if (state.overviewCardOpen && state.overviewCardMinimized) {
						return { overviewCardMinimized: false };
					}
					return {
						overviewCardOpen: !state.overviewCardOpen,
						overviewCardMinimized: false,
					};
				}),
			setOverviewCardSection: (id, enabled) =>
				set((state) => {
					if (enabled) {
						if (!(id in state.overviewCardSections)) return state;
						const next = { ...state.overviewCardSections };
						delete next[id];
						return { overviewCardSections: next };
					}
					if (state.overviewCardSections[id] === false) return state;
					return {
						overviewCardSections: {
							...state.overviewCardSections,
							[id]: false,
						},
					};
				}),
			resetOverviewCardSections: () => set({ overviewCardSections: {} }),
			isRightCanvasOpen: false,
			setRightCanvasOpen: (open) =>
				set((state) => {
					if (!open) {
						return {
							isRightCanvasOpen: false,
							isCanvasOpen: false,
							isBrowserPaneOpen: false,
							isConsolePaneOpen: false,
							isCodeReviewPaneOpen: false,
							isRunPanelOpen: false,
							...dismissedMemory(state),
						};
					}
					if (
						state.isCanvasOpen ||
						state.isBrowserPaneOpen ||
						state.isConsolePaneOpen ||
						state.isCodeReviewPaneOpen
					) {
						return { isRightCanvasOpen: true };
					}
					return {
						...claimRightSlot("isCanvasOpen"),
						...claimedMemory(state, "canvas"),
					};
				}),
			finderFiles: DEFAULT_FINDER,
			setFinderFiles: (patch) =>
				set({
					finderFiles: sanitizeFinderPreferences({
						...get().finderFiles,
						...patch,
					}),
				}),
			isCommandPaletteOpen: false,
			commandPaletteQuery: "",
			/* Relevance, not recency, on a fresh install: the palette's whole promise
			 * is that the best answer to what was typed is the first row. */
			paletteSort: "best",
			isSidebarCollapsed: false,
			sidebarOverflowExpanded: false,
			transcriptDisplayMode: DEFAULT_TRANSCRIPT_DISPLAY_MODE,
			agentAvatarSize: DEFAULT_AGENT_AVATAR_SIZE,
			themeName: DEFAULT_THEME,
			contrast: DEFAULT_CONTRAST,
			accent: DEFAULT_ACCENT,
			customAccents: [],
			customAccentNames: {},
			customThemeId: null,
			setContrast: (mode, value) =>
				set((state) => ({
					contrast: {
						...state.contrast,
						[mode]: sanitizeContrastValue(value),
					},
				})),
			setAccent: (mode, ref) =>
				set((state) => ({
					accent: {
						...state.accent,
						[mode]: sanitizeAccentRef(ref, isThemeName),
					},
				})),
			addCustomAccent: (hex, select) =>
				set((state) => {
					const customAccents = pushCustomAccent(state.customAccents, hex);
					const added = normalizeHex(hex);
					/* A 13th swatch drops the oldest (no prompt, by design); its name
					   goes with it rather than lingering in the persisted map. */
					const customAccentNames = sanitizeCustomAccentNames(
						state.customAccentNames,
						customAccents,
					);
					if (!select || !added) return { customAccents, customAccentNames };
					return {
						customAccents,
						customAccentNames,
						accent: {
							...state.accent,
							[select]: { kind: "custom", hex: added },
						},
					};
				}),
			removeCustomAccent: (hex) =>
				set((state) => {
					const target = normalizeHex(hex);
					const accent = { ...state.accent };
					for (const mode of MODES) {
						const ref = accent[mode];
						if (ref.kind === "custom" && ref.hex === target)
							accent[mode] = THEME_ACCENT;
					}
					const customAccentNames = { ...state.customAccentNames };
					if (target) delete customAccentNames[target];
					return {
						customAccents: state.customAccents.filter((h) => h !== target),
						customAccentNames,
						accent,
					};
				}),
			renameCustomAccent: (hex, name) =>
				set((state) => {
					const target = normalizeHex(hex);
					if (!target || !state.customAccents.includes(target)) return state;
					return {
						customAccentNames: sanitizeCustomAccentNames(
							{ ...state.customAccentNames, [target]: name },
							state.customAccents,
						),
					};
				}),
			replaceCustomAccent: (from, to) =>
				set((state) => {
					const source = normalizeHex(from);
					const target = normalizeHex(to);
					if (!source || !target || source === target) return state;
					const index = state.customAccents.indexOf(source);
					if (index < 0) return state;
					/* The new colour takes the old one's slot; if it was already in
					   the list elsewhere, that duplicate goes (sanitise de-dupes). */
					const list = state.customAccents.filter((h) => h !== target);
					list.splice(list.indexOf(source), 1, target);
					const customAccents = sanitizeCustomAccents(list);
					const names = { ...state.customAccentNames };
					if (names[source] !== undefined && names[target] === undefined)
						names[target] = names[source];
					delete names[source];
					const accent = { ...state.accent };
					for (const mode of MODES) {
						const ref = accent[mode];
						if (ref.kind === "custom" && ref.hex === source)
							accent[mode] = { kind: "custom", hex: target };
					}
					return {
						customAccents,
						customAccentNames: sanitizeCustomAccentNames(names, customAccents),
						accent,
					};
				}),
			rightSlotWidth: 0,
			rightSlotSplit: false,
			runReaderOpen: false,
			chatSidebarWidth: DEFAULT_CHAT_SIDEBAR_WIDTH,
			/*
			 * Both defaults are the SHIPPED panel: no stored height means the list
			 * region is drawn at its content's height under the same cap it always
			 * had, and "both" means neither region is hidden. An upgrading user's
			 * stored blob has no keys for these, and with `zustand ^5` a persisted
			 * blob that lacks a key rehydrates to the initial state's value for it
			 * — so there is nothing to migrate and nothing is written until the
			 * user drags or collapses something.
			 */
			chatSidebarRegions: DEFAULT_SIDEBAR_REGIONS,
			chatSidebarView: DEFAULT_SIDEBAR_VIEW,
			chatSidebarListHeight: null,
			chatSidebarOrder: "entities-first",
			dismissedBuiltinOfferSignature: "",
			isCanvasOpen: false,
			isRunPanelOpen: false,
			isBrowserPaneOpen: false,
			isConsolePaneOpen: false,
			isCodeReviewPaneOpen: false,
			/*
			 * The memory the flags above are the projection of (issue #894):
			 * nothing bound, nothing remembered, no handed-over seed. See
			 * `rightSlotKey` for what each of the three means.
			 */
			rightSlotKey: undefined,
			rightSlotMemory: EMPTY_RIGHT_SLOT_MEMORY,
			rightSlotLegacySeed: null,
			isAskDrawerOpen: false,
			askDrawerScope: "session",
			askDrawerEvictedPane: null,
			askOpenIntent: null,
			rightSlotRoute: EMPTY_RIGHT_SLOT_ROUTE,
			consoleOpenIntent: null,
			consoleCommandIntent: null,
			consoleLiveSurface: null,
			runPanelReveal: null,
			codeReviewReveal: null,
			browserPaneScope: "conversation",
			consoleActiveSurface: null,
			consoleUnseen: EMPTY_CONSOLE_UNSEEN,
			isCreateAgentDialogOpen: false,
			mentionRecents: null,
			/* Empty on a fresh install, and the menu renders NO recents band (and no
			 * heading) in that state rather than an empty one - see the menu model. */
			profileRecents: { agent: [], team: [] },
			/* Empty on a fresh install: the palette then draws no Recents section and
			 * no heading, so the switcher's browse list is the one it always was. */
			conversationRecents: [],
			/* No overrides on a fresh install, and none for a user who never rebound
			 * anything: every action dispatches on its registry default. */
			shortcutBindings: {},

			openCreateAgentDialog: () => {
				set({ isCreateAgentDialogOpen: true });
			},

			closeCreateAgentDialog: () => {
				set({ isCreateAgentDialogOpen: false });
			},

			openCommandPalette: () => {
				set({ isCommandPaletteOpen: true });
			},

			closeCommandPalette: () => {
				set({ isCommandPaletteOpen: false, commandPaletteQuery: "" });
			},

			toggleCommandPalette: (initialQuery = "") => {
				set((state) => ({
					isCommandPaletteOpen: !state.isCommandPaletteOpen,
					commandPaletteQuery: !state.isCommandPaletteOpen
						? initialQuery
						: state.commandPaletteQuery, // Retain when closing (though it's cleared by closeCommandPalette)
				}));
			},

			setCommandPaletteQuery: (query: string) => {
				set({ commandPaletteQuery: query });
			},

			setPaletteSort: (sort) => {
				set({ paletteSort: sanitizePaletteSort(sort) });
			},

			toggleSidebar: () => {
				set((state) => ({
					isSidebarCollapsed: !state.isSidebarCollapsed,
				}));
			},

			setSidebarOverflowExpanded: (expanded: boolean) => {
				set({ sidebarOverflowExpanded: expanded });
			},
			setSidebarCollapsed: (collapsed: boolean) => {
				set({
					isSidebarCollapsed: collapsed,
				});
			},

			setTranscriptDisplayMode: (mode: TranscriptDisplayMode) => {
				set({
					transcriptDisplayMode: mode,
				});
			},

			setAgentAvatarSize: (size: AgentAvatarSize) => {
				set({
					agentAvatarSize: size,
				});
			},

			setTheme: (themeName: ThemeName) => {
				set({
					themeName,
					customThemeId: null,
				});
			},

			setCanvasOpen: (open: boolean) => {
				set((state) =>
					open
						? {
								...claimRightSlot("isCanvasOpen"),
								...claimedMemory(state, "canvas"),
							}
						: {
								isCanvasOpen: false,
								isRightCanvasOpen:
									state.isBrowserPaneOpen ||
									state.isConsolePaneOpen ||
									state.isCodeReviewPaneOpen,
								...releasedMemory(state, "canvas"),
							},
				);
			},

			setRunPanelOpen: (open: boolean) => {
				set((state) =>
					open
						? {
								...claimRightSlot("isRunPanelOpen"),
								...claimedMemory(state, "run"),
							}
						: { isRunPanelOpen: false, ...releasedMemory(state, "run") },
				);
			},

			setBrowserPaneOpen: (open: boolean) => {
				set((state) =>
					open
						? {
								...claimRightSlot("isBrowserPaneOpen"),
								...claimedMemory(state, "browser"),
							}
						: {
								isBrowserPaneOpen: false,
								isRightCanvasOpen:
									state.isCanvasOpen ||
									state.isConsolePaneOpen ||
									state.isCodeReviewPaneOpen,
								...releasedMemory(state, "browser"),
							},
				);
			},

			setConsolePaneOpen: (open: boolean) => {
				set((state) =>
					open
						? {
								...claimRightSlot("isConsolePaneOpen"),
								...claimedMemory(state, "console"),
							}
						: {
								isConsolePaneOpen: false,
								isRightCanvasOpen:
									state.isCanvasOpen ||
									state.isBrowserPaneOpen ||
									state.isCodeReviewPaneOpen,
								...releasedMemory(state, "console"),
							},
				);
			},

			setCodeReviewPaneOpen: (open: boolean) => {
				set((state) =>
					open
						? {
								...claimRightSlot("isCodeReviewPaneOpen"),
								...claimedMemory(state, "code"),
							}
						: {
								isCodeReviewPaneOpen: false,
								isRightCanvasOpen:
									state.isCanvasOpen ||
									state.isBrowserPaneOpen ||
									state.isConsolePaneOpen,
								...releasedMemory(state, "code"),
							},
				);
			},

			clearCodeReviewReveal: (nonce: number) => {
				if (get().codeReviewReveal?.nonce !== nonce) return;
				set({ codeReviewReveal: null });
			},

			revealCodeReviewPane: () => {
				set((state) => ({
					// The claim is spread rather than restated: see `claimRightSlot`.
					...claimRightSlot("isCodeReviewPaneOpen"),
					...claimedMemory(state, "code"),
					codeReviewReveal: {
						nonce: (state.codeReviewReveal?.nonce ?? 0) + 1,
					},
				}));
			},

			setAskDrawerOpen: (
				open: boolean,
				scope: AskScope,
				options?: AskDrawerCloseOptions,
			) => {
				set((state) => {
					const bound = typeof state.rightSlotKey === "string";
					if (open) {
						return {
							...claimRightSlot("isAskDrawerOpen"),
							/*
							 * WHICH QUEUE, written with the flag so the two are one update: a
							 * surface reading `isAskDrawerOpen` between the two writes would
							 * paint the previous scope's rows for a frame.
							 */
							askDrawerScope: scope,
							/*
							 * WHAT IT DISPLACED, and ONLY in unbound mode. Bound, the memory already
							 * holds the displaced pane for this conversation, so a second record would
							 * be a second answer to give back — and the wrong one the moment the
							 * drawer outlives a switch (see `isAskDrawerOpen`).
							 */
							askDrawerEvictedPane: bound ? null : evictedFlag(state),
							/*
							 * AND ANY REQUEST IN FLIGHT IS SUPERSEDED (round-2 N1): an open is a
							 * newer statement about the drawer than whatever request may be
							 * racing it, and the row's own caller writes its open BEFORE its
							 * request, so this never eats the pair it belongs to.
							 */
							askOpenIntent: null,
						};
					}
					const closed = {
						isAskDrawerOpen: false,
						askDrawerEvictedPane: null,
						/*
						 * The close clears any pending request too (round-2 N1): once nothing is
						 * open, a request that was never consumed has no open left to answer,
						 * and the next mount of either scope must not inherit it.
						 */
						askOpenIntent: null,
					} as const;
					if (bound) {
						/*
						 * A CLOSE THE USER ASKED FOR EMPTIES THE SLOT (#1079) instead of projecting
						 * the conversation's memory: the press means "close the panel", which is what
						 * it means on every sibling item, so the entry is RETRACTED - a closed pane is
						 * the ABSENCE of an entry (`right-slot-memory.ts`) - and the flags stay as
						 * the open left them, all false. A close NOBODY ASKED FOR keeps the give-back
						 * below (UX round 1, U6).
						 */
						if (options?.dismissSlot) {
							return { ...closed, ...dismissedMemory(state) };
						}
						/*
						 * BOUND: the close restores the BOUND conversation's own memory, which is
						 * the fix for a fleet drawer opened over A's canvas and closed over B —
						 * the per-run record could only ever name A's pane.
						 */
						const projected = memoryProject(
							state.rightSlotMemory,
							state.rightSlotKey,
							false,
						);
						return {
							...closed,
							...projected,
							isRightCanvasOpen:
								projected.isCanvasOpen ||
								projected.isBrowserPaneOpen ||
								projected.isConsolePaneOpen ||
								projected.isCodeReviewPaneOpen,
						};
					}
					if (state.rightSlotKey === null) {
						/*
						 * BOUND, NO CONVERSATION: nothing was displaced (the open wrote no
						 * record) and there is no memory to restore, so the close only clears the
						 * flag. A close the user asked for lands here too - there is no entry to
						 * retract either - BUT IT MUST ALSO SPEND THE PENDING LEGACY SEED (#1079,
						 * agent review round 1 R2): the seed is the migrated profile's "this
						 * window was looking at that pane", and it plants itself on the first
						 * conversation to bind. Left standing, the press that asked for an empty
						 * slot is followed by a browser pane on the next conversation, which is the
						 * request it just made, undone one hop later.
						 */
						return options?.dismissSlot
							? { ...closed, rightSlotLegacySeed: null }
							: closed;
					}
					if (options?.dismissSlot) {
						/*
						 * UNBOUND, AND THE USER ASKED FOR THE CLOSE (#1079): the per-run borrow
						 * record is dropped rather than given back - `closed` already nulls it -
						 * and the global flags stay as the open left them, all false, so the slot
						 * is empty. A PENDING LEGACY SEED GOES WITH IT for the reason the
						 * `rightSlotKey === null` arm above gives: this is the other shape of
						 * "no conversation to hold it yet", and a seed left standing would plant
						 * the pane this close was asked to empty.
						 */
						return { ...closed, rightSlotLegacySeed: null };
					}
					return {
						...closed,
						...(state.askDrawerEvictedPane === null
							? null
							: { [state.askDrawerEvictedPane]: true }),
					};
				});
			},

			requestAskOpen: (scope: AskScope, via: AskOpenVia = "menu") => {
				set({ askOpenIntent: { scope, via } });
			},

			clearAskOpenIntent: (scope: AskScope) => {
				// Pre-`set` guard avoids triggering Zustand 5's persist wrapper on
				// no-op unmount cleanups (returning `{}` still allocated a fresh state
				// and ran synchronous `localStorage.setItem`).
				if (get().askOpenIntent?.scope !== scope) return;
				set({ askOpenIntent: null });
			},

			setConsoleActiveSurface: (surface: string | null) => {
				set({
					consoleActiveSurface: surface,
				});
			},

			requestConsoleOpen: (sessionId: string) => {
				set({ consoleOpenIntent: sessionId });
			},

			requestConsoleCommand: (intent) => {
				const filed: ConsoleCommandIntent = {
					sessionId: intent.sessionId,
					command: intent.command,
					submit: intent.submit === true,
					nonce: nextConsoleCommandNonce(),
					filedAt: Date.now(),
					...(intent.askId === undefined ? {} : { askId: intent.askId }),
					...(intent.questionId === undefined
						? {}
						: { questionId: intent.questionId }),
				};
				set({ consoleCommandIntent: filed });
				// Answered with the filed copy so the caller can arm its own lifetime
				// bounds (the conversation-switch drop) against this press's nonce.
				return filed;
			},

			clearConsoleCommandIntent: (nonce: string) => {
				if (get().consoleCommandIntent?.nonce !== nonce) return;
				set({ consoleCommandIntent: null });
			},

			clearConsoleOpenIntent: (sessionId: string) => {
				// Guarded before `set` so a pane with nothing to answer skips both state
				// allocation and persist work.
				if (get().consoleOpenIntent !== sessionId) return;
				set({ consoleOpenIntent: null });
			},

			setConsoleLiveSurface: (sessionId: string | null, count: number) => {
				const current = get().consoleLiveSurface;
				if (sessionId === null || count <= 0) {
					if (current === null) return;
					set({ consoleLiveSurface: null });
					return;
				}
				if (current?.sessionId === sessionId && current.count === count) return;
				set({ consoleLiveSurface: { sessionId, count } });
			},

			markConsoleUnseen: (sessionId: string, surface: string) => {
				const current = get().consoleUnseen;
				if (current.some((mark) => mark.surface === surface)) return;
				set({
					consoleUnseen: [...current, { sessionId, surface, at: Date.now() }],
				});
			},

			clearConsoleUnseen: (surface: string | string[]) => {
				const clear = Array.isArray(surface) ? surface : [surface];
				const current = get().consoleUnseen;
				const next = current.filter((mark) => !clear.includes(mark.surface));
				if (next.length === current.length) return;
				set({ consoleUnseen: next });
			},

			setRightSlotWidth: (width: number) => {
				if (get().rightSlotWidth === width) return;
				withDebouncedUiPersist(() => {
					set({ rightSlotWidth: width });
				});
			},

			restoreDefaultRightSlotWidth: () => {
				if (get().rightSlotWidth === 0) return;
				set({ rightSlotWidth: 0 });
			},

			setRightSlotSplit: (on: boolean) => {
				if (get().rightSlotSplit === on) return;
				set({ rightSlotSplit: on });
			},

			setRunReaderOpen: (open: boolean) => {
				if (get().runReaderOpen === open) return;
				set({ runReaderOpen: open });
			},

			bindRightSlotKey: (key, options) => {
				set((state) => {
					let memory = state.rightSlotMemory;
					let seed = state.rightSlotLegacySeed;
					const admittedFrom = options?.admittedFrom;
					if (typeof admittedFrom === "string" && typeof key === "string") {
						/*
						 * THE ADMISSION CARRY, and it is what keeps the remount invisible: the
						 * draft's entry moves to the session id so the panel is still open in the
						 * first frame after the identity flip, rather than closing and reopening.
						 */
						memory = memoryCarry(memory, admittedFrom, key);
					}
					if (key === null) {
						/*
						 * A ROUTE WITH NO CONVERSATION IS NOT A DECISION ABOUT ONE, so the seed
						 * is HELD rather than planted on nothing or dropped: the session it was
						 * meant for is the one the app is about to open.
						 */
					} else if (isDraftMemoryKey(key)) {
						/*
						 * A DRAFT IS A LAUNCH'S OWN ROW — the canonical store mints a fresh key
						 * per launch — so the seed does not land here: the panel would come back
						 * hanging off a conversation nothing can reach. Dropped, deliberately
						 * (the decision record's "a first launch on a draft drops it").
						 */
						seed = null;
					} else if (seed !== null && memoryRead(memory, key) === undefined) {
						/*
						 * THE HANDOVER, once: the legacy flag becomes this session's entry and the
						 * seed is spent. A session that already has an entry keeps its own answer
						 * — the user's choice in THIS profile outranks a flag from a launch that
						 * predates the memory.
						 */
						memory = memoryPut(memory, key, seed);
						seed = null;
					}
					const projected = memoryProject(memory, key, state.isAskDrawerOpen);
					return {
						rightSlotKey: key,
						rightSlotMemory: memory,
						rightSlotLegacySeed: seed,
						...projected,
						isRightCanvasOpen:
							projected.isCanvasOpen ||
							projected.isBrowserPaneOpen ||
							projected.isConsolePaneOpen ||
							projected.isCodeReviewPaneOpen,
					};
				});
			},

			setRightSlotRoute: (route: RightSlotRouteFacts) => {
				/*
				 * THE EQUALITY GUARD SITS BEFORE `set`, not inside its updater (agent review
				 * round 1, R1). Two layers each re-act to a `set` whose result is unchanged,
				 * and an updater can only silence one of them:
				 *
				 * - an updater returning `{}` builds a fresh state object, so zustand
				 *   replaces the store and wakes every listener (it short-circuits only on
				 *   `Object.is(next, state)`);
				 * - an updater returning `state` stops that, but `persist` wraps `set` and
				 *   calls `setItem()` after EVERY call regardless of the result, so the
				 *   whole preferences blob was still serialised to localStorage.
				 *
				 * Not calling `set` at all is the one spelling that is a no-op in both.
				 * The publisher re-runs for its own reasons, so this has to be cheap.
				 */
				const current = get().rightSlotRoute;
				if (
					current.mounted === route.mounted &&
					current.session === route.session
				) {
					return;
				}
				set({ rightSlotRoute: { ...route } });
			},

			setShortcutBinding: (actionId, chord, externalClaims) => {
				/*
				 * NO-OP WRITES ARE REAL ANSWERS: a chord capture refuses, or one the
				 * canonical grammar cannot spell, is not stored. The refusal is the
				 * settings field's to show; the store's silence is the second line of the
				 * same guard, so a hand-called setter cannot arm what the recorder would
				 * not. The delete arm mirrors the product's reset convention: absence IS
				 * the default.
				 */
				if (chord === null) {
					set((state) => {
						const next = { ...state.shortcutBindings };
						delete next[actionId];
						return { shortcutBindings: next };
					});
					return;
				}
				const normalized = normalizeChord(chord);
				if (normalized === null) return;
				if (
					captureRefusal(
						normalized,
						actionId,
						get().shortcutBindings,
						"linux",
						externalClaims,
					) !== null
				) {
					return;
				}
				set((state) => ({
					shortcutBindings: {
						...state.shortcutBindings,
						[actionId]: normalized,
					},
				}));
			},

			clearShortcutBinding: (actionId) => {
				/*
				 * THE EXPLICIT NO-CHORD STATE (UX round 1's U4): a defaulted action
				 * used to be un-releasable — only rows that ship unbound could stay
				 * unbound, so `⌘J` or `⌘⇧C` could never be freed for another tool. The
				 * state is a stored `null` (not a deleted key — that means "the
				 * default"): `effectiveChord` reads it as nothing, `buildChordMap`
				 * drops the action, `sanitizeShortcutBindings` keeps it across
				 * reloads, and the default stops claiming its chord, which is what
				 * lets another row take it.
				 */
				set((state) => ({
					shortcutBindings: { ...state.shortcutBindings, [actionId]: null },
				}));
			},

			setBrowserPaneScope: (scope: BrowserPaneScope) => {
				set({
					browserPaneScope: scope,
				});
			},

			revealRunPanelSection: (section: RunPanelSection) => {
				set((state) => ({
					// The claim is spread rather than restated: see `claimRightSlot`.
					...claimRightSlot("isRunPanelOpen"),
					...claimedMemory(state, "run"),
					runPanelReveal: {
						section,
						nonce: (state.runPanelReveal?.nonce ?? 0) + 1,
					},
				}));
			},

			clearRunPanelReveal: (nonce: number) => {
				if (get().runPanelReveal?.nonce !== nonce) return;
				set({ runPanelReveal: null });
			},

			setChatSidebarWidth: (width: number) => {
				const clamped = Math.min(
					SIDEBAR_MAX_WIDTH,
					Math.max(SIDEBAR_MIN_WIDTH, width),
				);
				if (get().chatSidebarWidth === clamped) return;
				withDebouncedUiPersist(() => {
					set({ chatSidebarWidth: clamped });
				});
			},

			setChatSidebarRegions: (regions: SidebarRegions) => {
				if (get().chatSidebarRegions === regions) {
					flushUiPreferencesPersist();
					return;
				}
				set({
					chatSidebarRegions: regions,
				});
			},

			setChatSidebarListHeight: (height: number) => {
				if (get().chatSidebarListHeight === height) return;
				withDebouncedUiPersist(() => {
					set({
						chatSidebarListHeight: height,
					});
				});
			},

			restoreDefaultChatSidebarListHeight: () => {
				set({
					chatSidebarListHeight: null,
				});
			},

			setChatSidebarOrder: (order: SidebarOrder) => {
				set({
					chatSidebarOrder: order,
				});
			},

			setChatSidebarView: (view: SidebarView) => {
				set({
					chatSidebarView: view,
				});
			},

			dismissBuiltinOffer: (signature: string) => {
				set({
					dismissedBuiltinOfferSignature: signature,
				});
			},

			restoreDefaultChatSidebarWidth: () => {
				set({
					chatSidebarWidth: DEFAULT_CHAT_SIDEBAR_WIDTH,
				});
			},

			rememberMention: (cwd, path) => {
				set((state) => {
					const current = state.mentionRecents;
					// A different workspace is a different list: carrying this one's paths
					// across would rank rows that do not exist relative to the new cwd.
					const paths = current?.cwd === cwd ? current.paths : [];
					const next = [path, ...paths.filter((entry) => entry !== path)].slice(
						0,
						MENTION_RECENTS_LIMIT,
					);
					return { mentionRecents: { cwd, paths: next } };
				});
			},

			rememberProfile: (kind, name) => {
				set((state) => ({
					profileRecents: {
						...state.profileRecents,
						[kind]: pushProfileRecent(state.profileRecents[kind] ?? [], name),
					},
				}));
			},

			rememberConversation: (sessionId) => {
				set((state) => {
					/* The READ side, not the setter's: zustand rehydrates past the
					 * setters, so this value is an untrusted blob's shape and is parsed
					 * before either reader touches it (`parseConversationRecents`). */
					const current = parseConversationRecents(state.conversationRecents);
					const next = pushConversationRecent(current, sessionId);
					/* Revisiting the conversation already at the front changes nothing, so
					 * it must not notify: the palette's source hook subscribes to this
					 * ring and would rebuild its row list for a no-op. */
					return next.length === current.length &&
						next.every((id, index) => id === current[index])
						? state
						: { conversationRecents: next };
				});
			},
		}),
		{
			name: "ui-preferences-storage",
			storage: uiPreferencesPersistStorage,
			/*
			 * THREE STEPS, each its own guard, and each one written to be IDEMPOTENT so
			 * the chain survives a rebase onto a sibling lane's step (the reason this is
			 * a chain of `if (version < n)` guards rather than one early return per
			 * version).
			 *
			 * - v1 IS THE ONE-SLOT WIDTH (#677): a v0 blob carries the four
			 *   per-surface widths, v1 carries `rightSlotWidth`, and
			 *   `migrateUiPreferences` below seeds the shared value from whichever
			 *   legacy width the user had actually dragged. Version 0 is also every
			 *   existing blob's version, so the migration runs exactly once per profile -
			 *   and a blob that never carried any of the four keys seeds to 0, which is
			 *   "every pane opens at the one default" (#872 follow-up; before it, unset
			 *   resolved to a different number per pane and the slot re-sized on every
			 *   switch).
			 * - v2 IS `chatMeasureWidth`'S REMOVAL (#895), kept exactly as `main` wrote
			 *   it: this branch carried a duplicate of that step while it had to land
			 *   before that lane, and the duplicate is dropped here rather than
			 *   re-spelled - the chain keeps the copy that shipped. This is the step
			 *   `UI_PREFERENCES_VERSION`'s own note cross-references.
			 * - v3 IS THE RIGHT SLOT'S MEMORY (issue #894): the four global pane flags
			 *   stop being persisted and become the bound conversation's projection, so
			 *   the migration lifts whichever flag was true into `rightSlotLegacySeed`
			 *   and deletes all four keys. See `migrateUiPreferences`.
			 */
			version: UI_PREFERENCES_VERSION,
			migrate: migrateUiPreferences,
			/*
			 * WHAT A HYDRATED BLOB MAY SAY, and this is where the memory is sanitised
			 * rather than trusted (see `mergePersistedUiPreferences`): the field is read
			 * back through `memorySanitize`, so a hand edit, a downgrade or a
			 * half-written blob cannot put a conversation nobody can reach or a pane the
			 * store does not have into the memory.
			 *
			 * `runPanelReveal` is deliberately NOT persisted, and the FILTER is where
			 * that lives — every other field keeps the default "persist it" behaviour
			 * this store has always had, apart from the flags and the bind key
			 * (see `persistedUiPreferences`).
			 *
			 * Persisting it would outlive the event it describes: a request that was
			 * still pending when the app closed would be restored on the next launch
			 * and would open the run pane at a section on a session the user never
			 * asked about. That is the same defect `docs/run-sidebar.md` § 3.5 refuses
			 * for the reader's open child — "a mode of a pane is not a preference" —
			 * and a consumed-once request is more transient than a mode, not less.
			 *
			 * `consoleOpenIntent` is the second field, excluded for the same reason one
			 * pane over: it is a request, it is answered within a frame of being made,
			 * and a launch that restored it would run a shell in a conversation every
			 * time the app started — which is exactly the difference between the pane
			 * being restored and the user opening it.
			 *
			 * `askOpenIntent` is the third (round-1 Q1): the menu row's open request,
			 * answered by the drawer's own mount, so a launch that restored it would
			 * open the asks drawer — and move the keyboard into it — on a press nobody
			 * made in this run.
			 */
			partialize: persistedUiPreferences,

			merge: mergePersistedUiPreferences,
		},
	),
);

registerTranscriptDisplayModeReader(
	() => useUiPreferencesStore.getState().transcriptDisplayMode,
);
// Register on the prewarm leaf seam here (rather than from
// `transcript-display-mode.ts`, which is pinned in `condense.parity.json`) so
// `admitChatDraft` negotiates the exact live `displayMode` without altering
// the condensation parity bundle.
registerPrewarmDisplayModeReader(() =>
	parseTranscriptDisplayMode(
		useUiPreferencesStore.getState().transcriptDisplayMode,
	),
);

/**
 * One profile's move to the front of a recents ring: most recent first, no
 * duplicates, bounded at `PROFILE_RECENTS_LIMIT`.
 *
 * A NAMED FUNCTION RATHER THAN AN INLINE EXPRESSION IN THE ACTION, for the reason
 * `persistedUiPreferences` below is one: the rule is what the band's order means
 * ("the profile you switched to a moment ago is the first row"), and a rule that
 * lives inside a `set()` callback can only be exercised by mounting the store. As
 * a value it is pinned by `scripts/header-identity-menu.test.mjs` - including the
 * two cases an inline version gets wrong quietly: a name re-used moves rather
 * than duplicates, and the ring DROPS the oldest rather than growing.
 */
export function pushProfileRecent(
	ring: readonly string[],
	name: string,
): string[] {
	return [name, ...ring.filter((entry) => entry !== name)].slice(
		0,
		PROFILE_RECENTS_LIMIT,
	);
}

/**
 * One conversation's move to the front of the visited ring: most recent first,
 * no duplicates, bounded at `CONVERSATION_RECENTS_LIMIT`.
 *
 * A NAMED FUNCTION RATHER THAN AN INLINE EXPRESSION IN THE ACTION, for
 * `pushProfileRecent`'s reason one ring over: the rule is what the palette's
 * Recents order means ("the conversation you left a moment ago is the first
 * row"), and a rule inside a `set()` callback can only be exercised by mounting
 * the store. Pinned by `scripts/palette-recents.test.mjs`: a revisit moves
 * rather than duplicates, the oldest id is dropped at the bound, and the input
 * ring is never mutated (a subscriber compares against the previous state).
 */
export function pushConversationRecent(
	ring: readonly string[],
	sessionId: string,
): string[] {
	return [sessionId, ...ring.filter((entry) => entry !== sessionId)].slice(
		0,
		CONVERSATION_RECENTS_LIMIT,
	);
}

/**
 * The visited ring as `localStorage` may hand it back, which is not the shape the
 * setter wrote.
 *
 * ZUSTAND REHYDRATES PAST THE SETTERS, so a blob this build did not write - a
 * hand-edit, a truncated write, a value from a build that stored something else -
 * arrives at this key unvalidated and would throw TWICE: in
 * `pushConversationRecent`'s `.filter` and, worse, in a RENDER path
 * (`use-palette-sources.ts`'s row map). `rememberConversation`'s `?? []` covered
 * neither, because `??` answers only null and undefined; a string passes straight
 * through into `.filter`. This is the read-side rule `parseTranscriptDisplayMode`
 * and `parseSidebarView` already follow, in its shape for a list: anything that is
 * not an array is the empty ring, and every reader goes through it (agent review
 * round 1, R1-5). `profileRecents` has the identical gap and is deliberately left
 * alone here - recorded as deferred rather than widened into this change.
 *
 * THE ARRAY IDENTITY IS KEPT, on purpose: the palette's source hook SELECTS this
 * value, and zustand compares the selected reference, so returning a fresh `[]`
 * per call would re-render the row list on every render. A valid array is returned
 * as-is; the invalid arm returns one shared constant. Members that are not strings
 * are left in place rather than filtered, because they are inert in every reader
 * (`indexOf`, `!==`, and the renderer's `id ===` comparisons can never match a
 * session id) and filtering them would allocate on a path already taken only for a
 * malformed value.
 */
const NO_CONVERSATION_RECENTS: string[] = [];
export function parseConversationRecents(value: unknown): string[] {
	return Array.isArray(value) ? (value as string[]) : NO_CONVERSATION_RECENTS;
}

/**
 * The part of the preferences that is written to disk: all of it, minus the
 * values that only mean something inside the run - or the route - that produced
 * them (the two requests, the asks drawer's flag/scope/record, and the route
 * facts).
 *
 * A NAMED FUNCTION RATHER THAN AN INLINE CLOSURE, and the reason is a test that went
 * red in CI rather than here: the pin over this filter used to reach the closure
 * through `useUiPreferencesStore.persist.getOptions()`, which is zustand's own API
 * and is not the same shape on every runtime (`Cannot read properties of undefined
 * (reading 'getOptions')` on CI's node against this one), so the filter is exported
 * and the test asserts the shipped function itself instead of a runtime handle on it.
 *
 * `runPanelReveal` is a request to open the run pane at a section; `consoleOpenIntent`
 * names the conversation a request to give a terminal and the keyboard was made for;
 * `askOpenIntent` names the queue a request to open the asks drawer was made for.
 * All three are consumed by the surface that answers them, so persisting any would
 * outlive the event it describes — a launch would restore a request nobody made and act
 * on it, which for the console means running a shell in a conversation every time the
 * app started, and for the asks drawer means opening it (and moving the keyboard into
 * it) with no press behind it.
 *
 * THE FOUR DURABLE FLAGS LEAVE THE BLOB ENTIRELY (issue #894). They used to be the
 * preference — "the window had a canvas open" — and they are now the bound
 * conversation's PROJECTION, which `rightSlotMemory` is the record of. Persisting
 * both would be two answers to "what was open", and the one that survived a relaunch
 * cannot say WHICH conversation it belonged to. So the flags and the bind key are
 * omitted, `rightSlotMemory` and `rightSlotLegacySeed` are what go to disk, and the
 * `draft:` entries are filtered out of the memory on the way (a draft is a launch's
 * own row — see `right-slot-memory.ts`).
 *
 * AND THAT RETIRES THE DRAWER'S WRITE-BACK. It used to add the displaced pane's flag
 * back into the blob when the drawer was open, because the drawer's claim had zeroed a
 * PERSISTED flag. The displaced pane now lives in the bound conversation's memory
 * (which is persisted, and correctly per conversation), and in unbound mode the write
 * never reaches disk at all — so re-adding a flag key here would be the only way a flag
 * could come back, and it would come back without a conversation to belong to.
 */
export function persistedUiPreferences<
	T extends {
		runPanelReveal: unknown;
		codeReviewReveal: unknown;
		consoleOpenIntent: unknown;
		consoleCommandIntent: unknown;
		consoleLiveSurface: unknown;
		consoleUnseen?: unknown;
		askOpenIntent: unknown;
		isAskDrawerOpen: unknown;
		askDrawerScope: unknown;
		askDrawerEvictedPane: unknown;
		rightSlotRoute: unknown;
		isCanvasOpen: unknown;
		isRunPanelOpen: unknown;
		isBrowserPaneOpen: unknown;
		isConsolePaneOpen: unknown;
		isCodeReviewPaneOpen: unknown;
		rightSlotKey: unknown;
		runReaderOpen: unknown;
		rightSlotMemory: RightSlotMemory;
	},
>(
	state: T,
): Omit<
	T,
	| "runReaderOpen"
	| "runPanelReveal"
	| "codeReviewReveal"
	| "consoleOpenIntent"
	| "consoleCommandIntent"
	| "consoleLiveSurface"
	| "consoleUnseen"
	| "askOpenIntent"
	| "isAskDrawerOpen"
	| "askDrawerScope"
	| "askDrawerEvictedPane"
	| "rightSlotRoute"
	| "isCanvasOpen"
	| "isRunPanelOpen"
	| "isBrowserPaneOpen"
	| "isConsolePaneOpen"
	| "isCodeReviewPaneOpen"
	| "rightSlotKey"
> {
	const {
		runPanelReveal: _pending,
		codeReviewReveal: _reveal,
		consoleOpenIntent: _intent,
		/* The ask card's suggested command (`consoleCommandIntent`): a restored copy
		 * would type — or run — a command on launch with no press behind it. */
		consoleCommandIntent: _commandIntent,
		/*
		 * THE LIVENESS FACT IS A RUN'S OWN READING, not a preference: a restored count
		 * would claim a process this launch did not start. It is excluded for
		 * `consoleOpenIntent`'s reason, and the rail reads "no fact" as no live console.
		 */
		consoleLiveSurface: _live,
		consoleUnseen: _consoleUnseen,
		/* The menu row's open request (round-1 Q1): the drawer consumes it on the
		 * commit that answers it, so a restored copy would open a surface nobody
		 * pressed a door for. Excluded beside the console's for the same reason. */
		askOpenIntent: _askIntent,
		/*
		 * THE ASKS DRAWER IS NOT PERSISTED, and it is excluded here rather than in the
		 * flag's own note because this is where the decision is executed (see
		 * `isAskDrawerOpen` for the argument): a relaunch must not reopen a surface nobody
		 * opened this launch. The durable panes are restored from the memory, which
		 * is per conversation; the drawer holds a queue, which the session republishes on
		 * its own.
		 */
		isAskDrawerOpen: _drawerOpen,
		askDrawerScope: _scope,
		askDrawerEvictedPane: _evicted,
		/*
		 * THE ROUTE FACTS JOIN THE REQUESTS RATHER THAN THE PREFERENCES: they
		 * describe where the app IS, not what the user chose, and the next launch
		 * publishes its own (see `rightSlotRoute`).
		 */
		rightSlotRoute: _route,
		/*
		 * THE FLAGS AND THE BIND, excluded together because they are one fact: the flags
		 * are `rightSlotMemory`'s projection for `rightSlotKey`, and a persisted key
		 * would name a conversation from the previous process (see `rightSlotKey`).
		 * `isCodeReviewPaneOpen` is in this list from its arrival: the memory is what
		 * persists the code review pane, never the flag.
		 */
		isCanvasOpen: _canvas,
		isRunPanelOpen: _run,
		isBrowserPaneOpen: _browser,
		isConsolePaneOpen: _console,
		isCodeReviewPaneOpen: _code,
		rightSlotKey: _key,
		/*
		 * THE READER IS A MODE OF THE PANE, not a preference (`docs/run-sidebar.md`
		 * § 3.5): a restored `true` would tell the resolver to split the slot on a
		 * launch whose pane is at its roster. The split PREFERENCE beside it
		 * (`rightSlotSplit`) does persist.
		 */
		runReaderOpen: _readerOpen,
		...persisted
	} = state;
	/*
	 * The memory is read off the state rather than destructured out of it: `persisted`
	 * then keeps the field's own type, so the filtered value below is an OVERRIDE of a
	 * present field rather than a property the omit-type says cannot exist.
	 */
	return {
		...persisted,
		rightSlotMemory: persistableRightSlotMemory(state.rightSlotMemory),
	};
}

/**
 * The memory entries that go to disk: everything but the `draft:` ones, and an
 * empty list for a state that has no memory at all to filter.
 *
 * A draft key is a LAUNCH's row — the canonical store mints a fresh `draft:<uuid>`
 * per launch — so a persisted entry under one would restore a panel onto a
 * conversation that no longer exists. Filtered here, at the write, because that is
 * the only boundary a draft entry crosses; `memorySanitize` drops them again on the
 * way back for symmetry, so neither direction depends on the other having run.
 *
 * THE ABSENT MEMORY IS ANSWERED, NOT THROWN ON (the desktop suite found this on
 * CI: the header-identity fixture builds the slice from a partial state, and
 * reading `.filter` off the missing field threw). A fixture, or a reconstructed
 * snapshot, has no memory; the honest persisted output is an empty one, and a
 * serializer must not treat "we could not find out" as fatal. The store's own
 * state always carries the field, so the app's output is unchanged.
 */
function persistableRightSlotMemory(
	memory: RightSlotMemory | undefined,
): RightSlotMemory {
	if (memory === undefined) return EMPTY_RIGHT_SLOT_MEMORY;
	if (memory === lastRightSlotMemoryInput) return lastRightSlotMemoryOutput;
	const filtered = memory.filter(([key]) => !isDraftMemoryKey(key));
	// Preserve array identity when no draft entry was dropped so shallow ref
	// comparison in `uiPreferencesPersistStorage` hits in O(1).
	const result = filtered.length === memory.length ? memory : filtered;
	lastRightSlotMemoryInput = memory;
	lastRightSlotMemoryOutput = result;
	return result;
}

/**
 * What a hydrated blob is allowed to say about the slot (issue #894).
 *
 * `merge` rather than the default shallow spread, for what disk is allowed to say:
 *
 * - `rightSlotMemory` is read back through `memorySanitize`, because `localStorage`
 *   is not a trusted input — a hand edit, a downgrade or a half-written blob must not
 *   put a key nothing can reach or a pane the store does not have into the memory;
 * - `rightSlotLegacySeed` is read through `isMemoryPane` for the same reason (agent
 *   review round 1, F2): `...rest` used to carry any value a hand-edited blob held
 *   straight to the first bind, which planted it as an entry the projection can
 *   never draw. The seed is a pane name or nothing;
 * - the flag keys are dropped if a blob still carries one. The migration
 *   deletes them, so this only fires for a blob that never went through it (a hand
 *   edit, or a build-order accident), and what it prevents is the one thing the
 *   inversion cannot allow: a flag set on screen with no conversation holding it.
 *   `isCodeReviewPaneOpen` is in the list for its own bonus: it was never a
 *   persisted flag on ANY version, so a blob carrying it is exactly the hand-edit
 *   case.
 *
 * `rightSlotKey` is taken from the CURRENT state rather than the blob, which is
 * `undefined`: the bind is a launch's own act, redone by the follower before the first
 * render, and a restored key would name a conversation this process has not read.
 */
export function mergePersistedUiPreferences(
	persisted: unknown,
	current: UiPreferencesState,
): UiPreferencesState {
	const blob = (persisted ?? {}) as Partial<UiPreferencesState> &
		Record<string, unknown>;
	const {
		isCanvasOpen: _canvas,
		isRunPanelOpen: _run,
		isBrowserPaneOpen: _browser,
		isConsolePaneOpen: _console,
		isCodeReviewPaneOpen: _code,
		workspaceTabs: _workspaceTabs,
		workspaceAutoClose: _workspaceAutoClose,
		workspaceTabOrder: _workspaceTabOrder,
		...rest
	} = blob;
	return {
		...current,
		...rest,
		overviewCardOpen:
			typeof blob.overviewCardOpen === "boolean"
				? blob.overviewCardOpen
				: current.overviewCardOpen,
		overviewCardMinimized:
			typeof blob.overviewCardMinimized === "boolean"
				? blob.overviewCardMinimized
				: current.overviewCardMinimized,
		overviewCardSections: sanitizeOverviewCardSections(
			blob.overviewCardSections,
		),
		isRightCanvasOpen:
			typeof blob.isRightCanvasOpen === "boolean"
				? blob.isRightCanvasOpen
				: current.isRightCanvasOpen,
		finderFiles: sanitizeFinderPreferences(blob.finderFiles),
		rightSlotKey: current.rightSlotKey,
		rightSlotMemory: memorySanitize(blob.rightSlotMemory),
		rightSlotLegacySeed: isMemoryPane(blob.rightSlotLegacySeed)
			? blob.rightSlotLegacySeed
			: null,
		/*
		 * THE SHORTCUT OVERRIDES ARE RE-VALIDATED, never trusted (issue #928):
		 * `localStorage` can be hand-edited, written by an older build, or left
		 * half-written, and a chord stored there is loaded straight into the
		 * dispatch map. `sanitizeShortcutBindings` drops non-strings, unknown ids,
		 * unparseable/pre-existing reserved chords and later duplicates — after
		 * `...rest`, so a raw value cannot bypass validation. Newly reserved browser
		 * assignments remain in this map as dormant downgrade data (R15); all
		 * runtime/display readers go through `effectiveChord`, never the raw string.
		 * Keeping them here also keeps unrelated writes/migrations non-destructive.
		 */
		shortcutBindings: sanitizeShortcutBindings(blob.shortcutBindings),
		/*
		 * The palette's order is re-validated here as well as in the v7 step, because
		 * this is the door a blob with a hand-edited `paletteSort` reaches the state
		 * through: zustand copies every persisted key onto it and the migration only
		 * runs for a blob whose stored version is behind.
		 */
		paletteSort: sanitizePaletteSort(blob.paletteSort),
		/*
		 * THE APPEARANCE LAYERS ARE RE-VALIDATED, never trusted, for the reason the
		 * shortcut overrides are: each one reaches the composition engine, and a
		 * colour from it is written into an injected `<style>`.
		 */
		/* What the BLOB says, defaulted - never the in-memory state, which is
		   what a reload is replacing (and for the two pre-v5 stores that reach
		   here unmigrated, the identity values are the right ones). */
		contrast: sanitizeContrast(blob.contrast),
		accent: sanitizeAccent(blob.accent, isThemeName),
		customAccents: sanitizeCustomAccents(blob.customAccents),
		customAccentNames: sanitizeCustomAccentNames(
			blob.customAccentNames,
			sanitizeCustomAccents(blob.customAccents),
		),
		customThemeId: sanitizeCustomThemeId(blob.customThemeId),
	};
}

/**
 * Walk a stored blob up to `UI_PREFERENCES_VERSION`, one step per version.
 *
 * Pure and exported so `scripts/right-slot-width.test.mjs` drives it directly:
 * the steps are decisions about what a user's saved profile becomes, and they
 * run once per profile, so a wrong one is not found by trying the app twice.
 *
 * ONE GUARD PER VERSION, IN ORDER, EACH WRITTEN TO BE IDEMPOTENT. The chain (rather
 * than an early return per version) is deliberate: these steps land from two lanes
 * against the same file, and a step that is a `delete` of a key the later blob cannot
 * carry is a trivial conflict to reconcile. See the `version` field for what each one
 * is.
 */
export function migrateUiPreferences(
	persisted: unknown,
	version: number,
): Record<string, unknown> {
	const blob: Record<string, unknown> = {
		...((persisted ?? {}) as Record<string, unknown>),
	};
	/*
	 * SEQUENTIAL STEPS, never an early return: zustand calls this once with the
	 * STORED version, so a v0 blob has to pass through every step on its way to
	 * the current one. Each step is guarded by the version that introduced it, so
	 * a blob already past a step skips it untouched.
	 */
	if (version < 1) foldLegacyPaneWidths(blob);
	if (version < 2) for (const key of RETIRED_IN_V2) delete blob[key];
	if (version < 3) {
		/*
		 * v3 LIFTS THE FOUR GLOBAL FLAGS INTO THE ONE-SHOT SEED, and deletes them
		 * UNCONDITIONALLY - the second half is what makes the step idempotent and what
		 * stops a flag from being persisted again by the fresh blob's first write.
		 *
		 * WHICH FLAG WINS, when a hand-edited or oddly-written blob carries more than
		 * one: the slot's own precedence order (canvas -> run -> browser -> console),
		 * read from `MEMORY_PANES`, which is the same order `activeRightSlotPane`
		 * answers with. Two orders would be two answers to "which pane was up?".
		 *
		 * The seed is what the FIRST BIND plants on the session it lands on (see
		 * `rightSlotLegacySeed`): the migrated profile was looking at that pane, so
		 * opening onto a conversation with nothing is the honest reading, and a first
		 * launch onto a draft drops it.
		 */
		let seed: MemoryPane | null = null;
		for (const pane of MEMORY_PANES) {
			if (blob[memoryPaneFlag(pane)] === true) {
				seed = pane;
				break;
			}
		}
		if (seed !== null) blob.rightSlotLegacySeed = seed;
		for (const pane of MEMORY_PANES) delete blob[memoryPaneFlag(pane)];
	}
	if (version < 4)
		blob.finderFiles = sanitizeFinderPreferences(blob.finderFiles);
	if (version < 5) {
		/*
		 * v5 SEEDS THE APPEARANCE LAYERS AT THEIR IDENTITY VALUES. Sanitising
		 * whatever is there (rather than overwriting) keeps the step idempotent and
		 * harmless for a blob a newer build already wrote these keys into.
		 */
		blob.contrast = sanitizeContrast(blob.contrast);
		blob.accent = sanitizeAccent(blob.accent, isThemeName);
		blob.customAccents = sanitizeCustomAccents(blob.customAccents);
		blob.customThemeId = sanitizeCustomThemeId(blob.customThemeId);
	}
	if (version < 6) for (const key of RETIRED_IN_V6) delete blob[key];
	if (version < 7) blob.paletteSort = sanitizePaletteSort(blob.paletteSort);
	if (version < 8) {
		const wasAnyRightPaneOpen = Boolean(
			blob.isCanvasOpen ||
				blob.isBrowserPaneOpen ||
				blob.isConsolePaneOpen ||
				blob.isCodeReviewPaneOpen,
		);
		if (typeof blob.isRightCanvasOpen !== "boolean") {
			blob.isRightCanvasOpen = wasAnyRightPaneOpen;
		}
		if (typeof blob.overviewCardOpen !== "boolean") {
			blob.overviewCardOpen = true;
		}
		if (typeof blob.overviewCardMinimized !== "boolean") {
			blob.overviewCardMinimized = false;
		}
		blob.overviewCardSections = sanitizeOverviewCardSections(
			blob.overviewCardSections,
		);
		for (const key of RETIRED_IN_V8) delete blob[key];
	}
	return blob;
}

/**
 * v0's four per-surface widths, folded into v1's one `rightSlotWidth` (#677).
 *
 * WHICH LEGACY WIDTH WINS, and why it is a rule rather than a judgement: the
 * four are read in the slot's own precedence order (canvas, run, browser,
 * console — the order `resolveRightSlotWidth` reads), and the FIRST value that
 * is neither absent nor its own default becomes the shared width. The others
 * are dropped. A profile where the user never dragged anything has all four at
 * their v0 defaults, seeds 0, and therefore keeps opening each pane at the
 * slot's one default (`DEFAULT_RIGHT_SLOT_WIDTH`) — the migration reproduces
 * the fresh-profile experience rather than freezing some default onto every
 * pane.
 *
 * TWO HONEST CAVEATS, stated rather than discovered later:
 *
 * - A width dragged to exactly its v0 default is indistinguishable from an
 *   untouched one and does not seed. Nothing is lost for the canvas and the
 *   browser, whose default is still what they open at; a run panel dragged to
 *   exactly 420 or a console dragged to exactly 796 now opens at the slot's
 *   one 640 instead (they were indistinguishable from untouched when the
 *   blob was written, so this is the same loss, now with a different target).
 * - The console's v0 default was measured from the face that shipped then, so
 *   a face or font step that changed since a value was stored reads as
 *   "dragged". A profile that never touched the console can therefore seed with
 *   a number that used to BE the console's default - a number that user was
 *   actually seeing, and a double-click away from being forgotten.
 */
function foldLegacyPaneWidths(blob: Record<string, unknown>): void {
	const seeds: Array<[string, number]> = [
		["canvasWidth", 800],
		["runPanelWidth", 420],
		["browserPanelWidth", 640],
		["consolePanelWidth", 796],
	];
	let shared = 0;
	for (const [key, seed] of seeds) {
		const value = blob[key];
		if (typeof value === "number" && value > 0 && value !== seed) {
			shared = value;
			break;
		}
	}
	for (const [key] of seeds) delete blob[key];
	blob.rightSlotWidth = shared;
}
