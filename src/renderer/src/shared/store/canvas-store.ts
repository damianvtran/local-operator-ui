import {
	BROWSER_PANEL_MIN_PX,
	CANVAS_PANE_MIN_PX,
	CONSOLE_PANEL_MIN_PX,
} from "@features/chat/chat-sidebar-layout";
import type { CanvasDocument } from "@features/chat/types/canvas";
import { create } from "zustand";
import { type PersistStorage, persist } from "zustand/middleware";
import type {
	BrowserHandoff,
	BrowserHandoffReservation,
} from "../../../../shared/browser-handoff";
import { quotaSafePersistStorage } from "./quota-safe-storage";

let rightCanvasOpenHandler: ((open: boolean) => void) | null = null;
let canvasTabRemovedHandler:
	| ((tabs: readonly RightCanvasTab[]) => void)
	| null = null;

/**
 * Register the host callback that syncs `isRightCanvasOpen` in
 * `ui-preferences-store` when canvas tabs open or empty out, keeping
 * `canvas-store` decoupled from the preferences/sidebar module graph.
 */
// A press on the same selected tab is still a new choice. Observing only
// the resulting Zustand row misses that press and can let a delayed Ask win.
const canvasSelectionListeners = new Set<(conversationId: string) => void>();
let canvasSelection = 0;
export const canvasSelectionRevision = () => canvasSelection;
export function subscribeCanvasSelection(
	listener: (conversationId: string) => void,
) {
	canvasSelectionListeners.add(listener);
	return () => {
		canvasSelectionListeners.delete(listener);
	};
}
function choseCanvas(conversationId: string) {
	canvasSelection += 1;
	for (const listener of canvasSelectionListeners) listener(conversationId);
}

export function registerRightCanvasOpenHandler(
	handler: (open: boolean) => void,
): void {
	rightCanvasOpenHandler = handler;
}

/**
 * Register a cleanup callback invoked whenever tabs are removed from the Right
 * Canvas (single close, close-other, close-to-right), keeping `canvas-store`
 * decoupled from `conversation-input-store` (used to drop transient draft side
 * composer entries without leaving orphan drafts behind).
 */
export function registerCanvasTabRemovedHandler(
	handler: (tabs: readonly RightCanvasTab[]) => void,
): void {
	canvasTabRemovedHandler = handler;
}

/**
 * Type for a single legacy document canvas tab.
 */
export type CanvasTab = {
	id: string;
	title: string;
};

/**
 * Legacy canvas view mode kept for backwards compatibility with callers and
 * persisted pre-Slice-4 blobs.
 */
export type CanvasViewMode =
	| "documents"
	| "files"
	| "variables"
	| "goals"
	| "projects";

export type CanvasOwnViewMode = Exclude<CanvasViewMode, "projects">;

/** Renderer-only receipt. Only `proof` may cross the native presentation IPC. */
export type CanvasBrowserHandoff = {
	proof: BrowserHandoff;
	reservation: BrowserHandoffReservation;
	cancel: () => void;
	isEligible: () => boolean;
	controller: AbortController;
};

/**
 * Unified discriminated union for every tab hostable inside the Right Canvas
 * (`redesign-spec.md` §4.1).
 */
export type RightCanvasTab =
	| {
			id: `doc:${string}`;
			kind: "document";
			documentId: string;
			title: string;
	  }
	| { id: "files"; kind: "files" }
	| {
			id: `browser:${number}` | "browser:pending";
			kind: "browser";
			browserTabId: number | null;
			title?: string;
			/** One-shot guard until main acknowledges exact native presentation. */
			browserHandoff?: CanvasBrowserHandoff;
	  }
	| { id: "console"; kind: "console" }
	| LiveSideCanvasTab
	| DraftSideCanvasTab
	| { id: "code-review"; kind: "code-review" }
	| {
			id: `project:${string}` | "project:list";
			kind: "project";
			projectId: string | null;
			title?: string;
	  }
	| {
			id: `subagent:${string}`;
			kind: "subagent";
			childId: string;
			title?: string;
	  }
	| { id: "variables"; kind: "variables" }
	| { id: "goals"; kind: "goals" };

/** Live projection summary fed into `syncBrowserTabs`. */
export type LiveBrowserTabSummary = {
	tabId: number;
	title?: string;
	url?: string;
};

/** Helper constructors for typed `RightCanvasTab` entries. */
export const createDocumentCanvasTab = (
	documentId: string,
	title: string,
): Extract<RightCanvasTab, { kind: "document" }> => ({
	id: `doc:${documentId}`,
	kind: "document",
	documentId,
	title,
});

export const createBrowserCanvasTab = (
	browserTabId: number | null,
	title?: string,
): Extract<RightCanvasTab, { kind: "browser" }> => ({
	id: browserTabId === null ? "browser:pending" : `browser:${browserTabId}`,
	kind: "browser",
	browserTabId,
	...(title ? { title } : {}),
});

export const createProjectCanvasTab = (
	projectId: string | null,
	title?: string,
): Extract<RightCanvasTab, { kind: "project" }> => ({
	id: projectId === null ? "project:list" : `project:${projectId}`,
	kind: "project",
	projectId,
	...(title ? { title } : {}),
});

export type LiveSideCanvasTab = {
	id: `side:${string}`;
	kind: "side";
	sessionId: string;
	parentId: string;
	cutEntryId: string | null;
	firstChildSeq?: number;
	title?: string;
};

/** Unstarted local draft side conversation (no backend session forked yet). */
export type DraftSideCanvasTab = {
	id: `side:draft:${string}`;
	kind: "side";
	sessionId: null;
	parentId: string;
	cutEntryId: null;
	firstChildSeq?: undefined;
	title?: string;
};

export type SideCanvasTab = LiveSideCanvasTab | DraftSideCanvasTab;

export const isDraftSideCanvasTab = (
	tab: RightCanvasTab | null | undefined,
): tab is DraftSideCanvasTab => tab?.kind === "side" && tab.sessionId === null;

export const createSideCanvasTab = (
	sessionId: string,
	parentId: string,
	cutEntryId: string | null,
	title?: string,
	firstChildSeq?: number,
): LiveSideCanvasTab => ({
	id: `side:${sessionId}`,
	kind: "side",
	sessionId,
	parentId,
	cutEntryId,
	...(firstChildSeq !== undefined ? { firstChildSeq } : {}),
	...(title ? { title } : {}),
});

export const createDraftSideCanvasTab = (
	parentId: string,
	draftId: string = crypto.randomUUID(),
): DraftSideCanvasTab => ({
	id: `side:draft:${draftId}`,
	kind: "side",
	sessionId: null,
	parentId,
	cutEntryId: null,
});

export const createSubagentCanvasTab = (
	childId: string,
	title?: string,
): Extract<RightCanvasTab, { kind: "subagent" }> => ({
	id: `subagent:${childId}`,
	kind: "subagent",
	childId,
	...(title ? { title } : {}),
});

export const FILES_CANVAS_TAB: Extract<RightCanvasTab, { kind: "files" }> = {
	id: "files",
	kind: "files",
};

export const CONSOLE_CANVAS_TAB: Extract<RightCanvasTab, { kind: "console" }> =
	{
		id: "console",
		kind: "console",
	};

export const CODE_REVIEW_CANVAS_TAB: Extract<
	RightCanvasTab,
	{ kind: "code-review" }
> = {
	id: "code-review",
	kind: "code-review",
};

export const VARIABLES_CANVAS_TAB: Extract<
	RightCanvasTab,
	{ kind: "variables" }
> = {
	id: "variables",
	kind: "variables",
};

export const GOALS_CANVAS_TAB: Extract<RightCanvasTab, { kind: "goals" }> = {
	id: "goals",
	kind: "goals",
};

/**
 * Minimum docked width floor for a Right Canvas tab (`redesign-spec.md` §4.4):
 * `browser` and `console` require 480px; every other tab kind requires 400px.
 */
export function rightCanvasTabFloor(
	tab: RightCanvasTab | null | undefined,
): number {
	if (tab?.kind === "browser") return BROWSER_PANEL_MIN_PX;
	if (tab?.kind === "console") return CONSOLE_PANEL_MIN_PX;
	return CANVAS_PANE_MIN_PX;
}

/**
 * Resolve the selected tab. A stale ID can fall back for legacy rows, but an
 * explicit null is a dismissal and must not mount a neighboring tab.
 */
export function resolveActiveRightCanvasTab(
	conversation:
		| Pick<ConversationCanvasState, "tabs" | "activeTabId">
		| undefined,
): RightCanvasTab | null {
	if (!conversation || conversation.activeTabId === null) return null;
	if (conversation.activeTabId) {
		const found = conversation.tabs.find(
			(tab) => tab.id === conversation.activeTabId,
		);
		if (found) return found;
	}
	return conversation.tabs[0] ?? null;
}

/**
 * A bulk strip close can prune the guarded selection just like its own X.
 * Do this before announcing selection: listeners can settle the guard without
 * closing, which would lose ownership of the explicit close.
 */
function cancelPrunedBrowserHandoff(
	state: CanvasStoreState,
	conversationId: string,
	prunes: (tabs: readonly RightCanvasTab[], activeIndex: number) => boolean,
): boolean {
	const canvas = state.conversations[conversationId];
	if (!canvas) return false;
	const index = canvas.tabs.findIndex((tab) => tab.id === canvas.activeTabId);
	const tab = canvas.tabs[index];
	if (
		tab?.kind !== "browser" ||
		!tab.browserHandoff ||
		!prunes(canvas.tabs, index)
	)
		return false;
	state.settleBrowserHandoff(
		conversationId,
		tab.id,
		tab.browserHandoff,
		false,
		true,
	);
	return true;
}

/**
 * Pure helper: idempotently insert or update a tab (inserting right after the
 * active tab when new, or preserving order while refreshing title when present).
 */
export function insertOrActivateCanvasTab(
	tabs: readonly RightCanvasTab[],
	activeTabId: string | null,
	tab: RightCanvasTab,
): { tabs: RightCanvasTab[]; activeTabId: string } {
	const existingIndex = tabs.findIndex((item) => item.id === tab.id);
	if (existingIndex >= 0) {
		const existing = tabs[existingIndex];
		const updated = mergeCanvasTabMetadata(existing, tab);
		if (updated === existing) {
			return { tabs: tabs as RightCanvasTab[], activeTabId: tab.id };
		}
		const next = [...tabs];
		next[existingIndex] = updated;
		return { tabs: next, activeTabId: tab.id };
	}
	const activeIndex = activeTabId
		? tabs.findIndex((item) => item.id === activeTabId)
		: -1;
	const insertAt = activeIndex >= 0 ? activeIndex + 1 : tabs.length;
	const next = [...tabs.slice(0, insertAt), tab, ...tabs.slice(insertAt)];
	return { tabs: next, activeTabId: tab.id };
}

function mergeCanvasTabMetadata(
	existing: RightCanvasTab,
	incoming: RightCanvasTab,
): RightCanvasTab {
	if (existing.kind !== incoming.kind) return incoming;
	if (
		existing.kind === "document" &&
		incoming.kind === "document" &&
		incoming.title &&
		incoming.title !== existing.title
	) {
		return { ...existing, title: incoming.title };
	}
	if (
		existing.kind === "browser" &&
		incoming.kind === "browser" &&
		incoming.browserHandoff
	) {
		return { ...existing, ...incoming };
	}
	if (
		(existing.kind === "browser" && incoming.kind === "browser") ||
		(existing.kind === "project" && incoming.kind === "project") ||
		(existing.kind === "side" && incoming.kind === "side") ||
		(existing.kind === "subagent" && incoming.kind === "subagent")
	) {
		if (incoming.title && incoming.title !== existing.title) {
			return { ...existing, title: incoming.title };
		}
	}
	return existing;
}

/**
 * Pure helper: atomically replace `oldTabId` with `nextTab` in place (keeping
 * exact strip order and keeping `activeTabId` pointed at `nextTab.id` when
 * `oldTabId` was active). Falls back to `insertOrActivateCanvasTab` if
 * `oldTabId` was closed before replacement.
 */
export function replaceCanvasTabEntry(
	tabs: readonly RightCanvasTab[],
	activeTabId: string | null,
	oldTabId: string,
	nextTab: RightCanvasTab,
): { tabs: RightCanvasTab[]; activeTabId: string | null; replaced: boolean } {
	const oldIndex = tabs.findIndex((item) => item.id === oldTabId);
	if (oldIndex < 0) {
		const inserted = insertOrActivateCanvasTab(tabs, activeTabId, nextTab);
		return { ...inserted, replaced: false };
	}
	const nextTabs: RightCanvasTab[] = [];
	for (let i = 0; i < tabs.length; i += 1) {
		if (i === oldIndex) {
			nextTabs.push(nextTab);
			continue;
		}
		if (tabs[i].id === nextTab.id) continue;
		nextTabs.push(tabs[i]);
	}
	const nextActiveTabId =
		activeTabId === oldTabId
			? nextTab.id
			: activeTabId === null || nextTabs.some((t) => t.id === activeTabId)
				? activeTabId
				: (nextTabs[0]?.id ?? null);
	return { tabs: nextTabs, activeTabId: nextActiveTabId, replaced: true };
}

/**
 * Pure helper: remove `tabId` and pick the adjacent tab (right neighbor first,
 * otherwise previous tab, or `null` when the last tab closes).
 */
export function removeCanvasTab(
	tabs: readonly RightCanvasTab[],
	activeTabId: string | null,
	tabId: string,
): {
	tabs: RightCanvasTab[];
	activeTabId: string | null;
	removed: RightCanvasTab | null;
} {
	const index = tabs.findIndex((tab) => tab.id === tabId);
	if (index < 0) {
		return { tabs: tabs as RightCanvasTab[], activeTabId, removed: null };
	}
	const removed = tabs[index];
	const nextTabs = [...tabs.slice(0, index), ...tabs.slice(index + 1)];
	if (nextTabs.length === 0) {
		return { tabs: nextTabs, activeTabId: null, removed };
	}
	if (activeTabId !== tabId) {
		const stillPresent =
			activeTabId !== null && nextTabs.some((tab) => tab.id === activeTabId);
		return {
			tabs: nextTabs,
			activeTabId: stillPresent ? activeTabId : nextTabs[0].id,
			removed,
		};
	}
	const nextActive = nextTabs[index] ?? nextTabs[index - 1] ?? null;
	return {
		tabs: nextTabs,
		activeTabId: nextActive?.id ?? null,
		removed,
	};
}

/**
 * Pure helper: reconcile conversation-scoped live browser tabs into the unified
 * tab strip WITHOUT stealing focus on background agent tab creation.
 *
 * - Upgrades `"browser:pending"` in-place to the first unrepresented live tab
 *   (preferring `activeBrowserTabId` when provided).
 * - Drops closed `browser:<id>` entries (and selects an adjacent tab if active).
 * - Appends newly opened background browser tabs without changing `activeTabId`.
 * - Returns `changed: false` when nothing moved so Zustand skips state writes.
 */
export function reconcileBrowserTabs(
	tabs: readonly RightCanvasTab[],
	activeTabId: string | null,
	liveTabs: readonly LiveBrowserTabSummary[],
	activeBrowserTabId?: number | null,
): {
	tabs: RightCanvasTab[];
	activeTabId: string | null;
	changed: boolean;
	emptied: boolean;
} {
	const liveById = new Map<number, LiveBrowserTabSummary>();
	for (const live of liveTabs) {
		liveById.set(live.tabId, live);
	}

	const existingBrowserIds = new Set<number>();
	for (const tab of tabs) {
		if (tab.kind === "browser" && tab.browserTabId !== null) {
			if (liveById.has(tab.browserTabId)) {
				existingBrowserIds.add(tab.browserTabId);
			}
		}
	}

	// Candidate live tab to promote `"browser:pending"` into.
	const unrepresentedLive = liveTabs.filter(
		(live) => !existingBrowserIds.has(live.tabId),
	);
	const promoteCandidate =
		(activeBrowserTabId != null
			? unrepresentedLive.find((live) => live.tabId === activeBrowserTabId)
			: undefined) ??
		unrepresentedLive[unrepresentedLive.length - 1] ??
		null;

	let changed = false;
	let nextActiveTabId = activeTabId;
	let activeRemovedIndex = -1;
	const representedAfterPass1 = new Set<number>();
	const nextTabs: RightCanvasTab[] = [];

	for (let index = 0; index < tabs.length; index += 1) {
		const tab = tabs[index];
		if (tab.kind !== "browser") {
			nextTabs.push(tab);
			continue;
		}
		if (tab.browserTabId === null) {
			if (promoteCandidate !== null) {
				const promoted = createBrowserCanvasTab(
					promoteCandidate.tabId,
					promoteCandidate.title || promoteCandidate.url,
				);
				nextTabs.push(promoted);
				representedAfterPass1.add(promoteCandidate.tabId);
				if (nextActiveTabId === tab.id) {
					nextActiveTabId = promoted.id;
				}
				changed = true;
			} else if (liveTabs.length === 0) {
				// Keep `"browser:pending"` while the conversation has no browser tabs yet
				// so the user sees the empty Browser surface instead of closing immediately.
				nextTabs.push(tab);
			} else {
				// Live tabs already exist and are represented; drop redundant pending placeholder.
				if (nextActiveTabId === tab.id) {
					const fallbackLiveId =
						activeBrowserTabId != null && liveById.has(activeBrowserTabId)
							? activeBrowserTabId
							: liveTabs[0].tabId;
					nextActiveTabId = `browser:${fallbackLiveId}`;
				}
				changed = true;
			}
			continue;
		}
		const live = liveById.get(tab.browserTabId);
		if (!live) {
			// Losing the expected tab during an Ask reveal must not auto-select
			// a neighbor. Keep the guarded refusal in place until dismissed.
			if (tab.browserHandoff && nextActiveTabId === tab.id) {
				nextTabs.push(tab);
				continue;
			}
			if (nextActiveTabId === tab.id) {
				activeRemovedIndex = nextTabs.length;
			}
			changed = true;
			continue;
		}
		representedAfterPass1.add(live.tabId);
		const nextTitle = live.title || live.url || tab.title;
		if (nextTitle !== tab.title) {
			nextTabs.push({ ...tab, title: nextTitle });
			changed = true;
		} else {
			nextTabs.push(tab);
		}
	}

	// Append newly created conversation browser tabs WITHOUT stealing active focus.
	for (const live of liveTabs) {
		if (representedAfterPass1.has(live.tabId)) continue;
		nextTabs.push(createBrowserCanvasTab(live.tabId, live.title || live.url));
		changed = true;
	}

	if (activeRemovedIndex >= 0) {
		const neighbor =
			nextTabs[activeRemovedIndex] ??
			nextTabs[activeRemovedIndex - 1] ??
			nextTabs[0] ??
			null;
		nextActiveTabId = neighbor?.id ?? null;
	} else if (
		nextActiveTabId !== null &&
		!nextTabs.some((tab) => tab.id === nextActiveTabId)
	) {
		nextActiveTabId = nextTabs[0]?.id ?? null;
		changed = true;
	} else if (
		nextActiveTabId === null &&
		tabs.length === 0 &&
		nextTabs.length > 0
	) {
		// Seed a new strip, not an existing strip whose guarded selection was dismissed.
		nextActiveTabId = nextTabs[0].id;
		changed = true;
	}

	const emptied = tabs.length > 0 && nextTabs.length === 0;
	if (!changed && nextActiveTabId === activeTabId) {
		return {
			tabs: tabs as RightCanvasTab[],
			activeTabId,
			changed: false,
			emptied: false,
		};
	}
	return {
		tabs: nextTabs,
		activeTabId: nextActiveTabId,
		changed: true,
		emptied,
	};
}

/**
 * State for a single conversation's Right Canvas.
 */
export type ConversationCanvasState = {
	isOpen: boolean;
	/** Unified ordered tab list (`redesign-spec.md` §4.1). */
	tabs: RightCanvasTab[];
	/** Active tab ID within `tabs`, or `null` when empty or explicitly cleared. */
	activeTabId: string | null;
	openTabs: CanvasTab[];
	selectedTabId: string | null;
	files: CanvasDocument[];
	mentionedFiles: CanvasDocument[];
	viewMode: CanvasViewMode;
	lastCanvasView?: CanvasOwnViewMode;
	selectedProjectId?: string | null;
	selectedProjectSessionId?: string;
	projectListEscape?: string;
	spreadsheetData: Record<string, Record<string, Record<string, unknown>[]>>;
};

export function canvasDoorView(
	conversation:
		| Pick<ConversationCanvasState, "viewMode" | "lastCanvasView">
		| undefined,
): CanvasOwnViewMode {
	if (!conversation) return "documents";
	if (conversation.viewMode !== "projects") return conversation.viewMode;
	return conversation.lastCanvasView ?? "documents";
}

function viewModeForTab(tab: RightCanvasTab | null): CanvasViewMode | null {
	if (!tab) return null;
	switch (tab.kind) {
		case "document":
			return "documents";
		case "files":
			return "files";
		case "variables":
			return "variables";
		case "goals":
			return "goals";
		case "project":
			return "projects";
		default:
			return null;
	}
}

/** Migrate pre-Slice-4 persisted conversation rows into unified `tabs` + `activeTabId`. */
function migrateConversationTabs(raw: Partial<ConversationCanvasState>): {
	tabs: RightCanvasTab[];
	activeTabId: string | null;
} {
	if (Array.isArray(raw.tabs)) {
		const validTabs = raw.tabs.filter(
			(item): item is RightCanvasTab =>
				Boolean(item) &&
				typeof item === "object" &&
				typeof item.id === "string" &&
				typeof item.kind === "string" &&
				// Never restore transient unstarted side-conversation drafts across restarts.
				!(
					item.kind === "side" &&
					(typeof item.sessionId !== "string" || item.sessionId.length === 0)
				),
		);
		// A persisted null can be intentional: a guarded browser had no saved selection.
		if (raw.activeTabId === null) return { tabs: validTabs, activeTabId: null };
		const activeTabId =
			typeof raw.activeTabId === "string" &&
			validTabs.some((t) => t.id === raw.activeTabId)
				? raw.activeTabId
				: (validTabs[0]?.id ?? null);
		return { tabs: validTabs, activeTabId };
	}

	const tabs: RightCanvasTab[] = [];
	const docTabs = Array.isArray(raw.openTabs) ? raw.openTabs : [];
	for (const doc of docTabs) {
		if (doc && typeof doc.id === "string") {
			tabs.push(
				createDocumentCanvasTab(
					doc.id,
					typeof doc.title === "string" ? doc.title : doc.id,
				),
			);
		}
	}
	let activeTabId: string | null =
		typeof raw.selectedTabId === "string" &&
		tabs.some((t) => t.id === `doc:${raw.selectedTabId}`)
			? `doc:${raw.selectedTabId}`
			: (tabs[0]?.id ?? null);

	const mode = raw.viewMode;
	if (mode === "files") {
		tabs.push(FILES_CANVAS_TAB);
		activeTabId = FILES_CANVAS_TAB.id;
	} else if (mode === "variables") {
		tabs.push(VARIABLES_CANVAS_TAB);
		activeTabId = VARIABLES_CANVAS_TAB.id;
	} else if (mode === "goals") {
		tabs.push(GOALS_CANVAS_TAB);
		activeTabId = GOALS_CANVAS_TAB.id;
	} else if (mode === "projects") {
		const proj = createProjectCanvasTab(raw.selectedProjectId ?? null);
		tabs.push(proj);
		activeTabId = proj.id;
	}

	return { tabs, activeTabId };
}

export type CanvasStoreState = {
	conversations: Record<string, ConversationCanvasState>;
	setSpreadsheetData: (
		conversationId: string,
		fileId: string,
		data: Record<string, Record<string, unknown>[]>,
	) => void;
	setCanvasOpen: (conversationId: string, isOpen: boolean) => void;
	openCanvasTab: (
		conversationId: string,
		tab: RightCanvasTab,
		options?: { openCanvas?: boolean; preserveActive?: boolean },
	) => void;
	replaceCanvasTab: (
		conversationId: string,
		oldTabId: string,
		nextTab: RightCanvasTab,
		options?: { openCanvas?: boolean; preserveActive?: boolean },
	) => void;
	activateCanvasTab: (conversationId: string, tabId: string) => void;
	settleBrowserHandoff: (
		conversationId: string,
		tabId: string,
		handoff: CanvasBrowserHandoff,
		presented: boolean,
		closeOnCancel?: boolean,
	) => void;
	closeCanvasTab: (
		conversationId: string,
		tabId: string,
		options?: { closeCanvas?: boolean },
	) => void;
	closeOtherCanvasTabs: (conversationId: string, keepTabId: string) => void;
	closeCanvasTabsToRight: (conversationId: string, anchorTabId: string) => void;
	syncBrowserTabs: (
		conversationId: string,
		liveTabs: readonly LiveBrowserTabSummary[],
		activeBrowserTabId?: number | null,
	) => void;
	updateCanvasTabTitle: (
		conversationId: string,
		tabId: string,
		title: string,
	) => void;
	carryConversationCanvas: (fromId: string, toId: string) => void;
	setOpenTabs: (conversationId: string, tabs: CanvasTab[]) => void;
	setSelectedTab: (conversationId: string, tabId: string | null) => void;
	setFiles: (conversationId: string, files: CanvasDocument[]) => void;
	updateOneFile: (conversationId: string, file: CanvasDocument) => void;
	setMentionedFiles: (
		conversationId: string,
		mentionedFiles: CanvasDocument[],
	) => void;
	addMentionedFile: (conversationId: string, file: CanvasDocument) => void;
	addMentionedFilesBatch: (
		conversationId: string,
		files: CanvasDocument[],
	) => void;
	setViewMode: (conversationId: string, viewMode: CanvasViewMode) => void;
	setSelectedProject: (
		conversationId: string,
		projectId: string | null,
		sessionId?: string,
		backFromLinks?: string,
	) => void;
	resetConversationCanvas: (conversationId: string) => void;
	addFileAndSelect: (conversationId: string, file: CanvasDocument) => void;
};

const defaultConversationCanvasState: ConversationCanvasState = {
	isOpen: false,
	tabs: [],
	activeTabId: null,
	openTabs: [],
	selectedTabId: null,
	files: [],
	mentionedFiles: [],
	viewMode: "documents",
	spreadsheetData: {},
};

const getConversationState = (
	conversations: Record<string, ConversationCanvasState>,
	conversationId: string,
): ConversationCanvasState => {
	const existing = conversations[conversationId];
	return existing
		? { ...defaultConversationCanvasState, ...existing }
		: { ...defaultConversationCanvasState };
};

const CANVAS_PERSIST_DEBOUNCE_MS = 300;
type PersistedCanvasState = {
	conversations: Record<
		string,
		Omit<ConversationCanvasState, "spreadsheetData">
	>;
};
const canvasRawStorage = quotaSafePersistStorage<PersistedCanvasState>({
	storeName: "canvas-store",
});
let canvasDebounceDepth = 0;
let pendingCanvasPersist: {
	name: string;
	value: { state: PersistedCanvasState; version?: number };
} | null = null;
let pendingCanvasTimer: ReturnType<typeof setTimeout> | null = null;
let lastCanvasPersistedStorage: Storage | null = null;
let lastCanvasPersistedConversations: Record<
	string,
	Omit<ConversationCanvasState, "spreadsheetData">
> | null = null;
let lastCanvasPersistedVersion: number | undefined;
let canvasUnloadListenersInstalled = false;

function writeCanvasNow(
	name: string,
	value: { state: PersistedCanvasState; version?: number },
): void {
	let currentStorage: Storage | null = null;
	try {
		currentStorage = globalThis.localStorage ?? null;
	} catch {
		currentStorage = null;
	}
	if (
		currentStorage !== null &&
		currentStorage === lastCanvasPersistedStorage &&
		lastCanvasPersistedConversations !== null &&
		lastCanvasPersistedVersion === value.version &&
		lastCanvasPersistedConversations === value.state.conversations
	) {
		return;
	}
	canvasRawStorage.setItem(name, value);
	lastCanvasPersistedStorage = currentStorage;
	lastCanvasPersistedConversations = value.state.conversations;
	lastCanvasPersistedVersion = value.version;
}

/** Flush any debounced canvas-store write to `localStorage` immediately. */
export function flushCanvasStorePersist(): void {
	if (pendingCanvasTimer !== null) {
		clearTimeout(pendingCanvasTimer);
		pendingCanvasTimer = null;
	}
	const pending = pendingCanvasPersist;
	if (!pending) return;
	pendingCanvasPersist = null;
	writeCanvasNow(pending.name, pending.value);
}

function ensureCanvasUnloadFlushListeners(): void {
	if (canvasUnloadListenersInstalled) return;
	const win = globalThis.window;
	if (!win || typeof win.addEventListener !== "function") return;
	canvasUnloadListenersInstalled = true;
	win.addEventListener("pagehide", flushCanvasStorePersist);
	win.addEventListener("beforeunload", flushCanvasStorePersist);
}

function withDebouncedCanvasPersist(run: () => void): void {
	canvasDebounceDepth += 1;
	try {
		run();
	} finally {
		canvasDebounceDepth -= 1;
	}
}

const canvasPersistStorage: PersistStorage<PersistedCanvasState> = {
	getItem: (name) => {
		lastCanvasPersistedStorage = null;
		lastCanvasPersistedConversations = null;
		lastCanvasPersistedVersion = undefined;
		return canvasRawStorage.getItem(name);
	},
	setItem: (name, value) => {
		if (canvasDebounceDepth > 0) {
			pendingCanvasPersist = { name, value };
			ensureCanvasUnloadFlushListeners();
			if (pendingCanvasTimer !== null) clearTimeout(pendingCanvasTimer);
			pendingCanvasTimer = setTimeout(() => {
				pendingCanvasTimer = null;
				flushCanvasStorePersist();
			}, CANVAS_PERSIST_DEBOUNCE_MS);
			(pendingCanvasTimer as { unref?: () => void }).unref?.();
			return;
		}
		if (pendingCanvasTimer !== null) {
			clearTimeout(pendingCanvasTimer);
			pendingCanvasTimer = null;
		}
		pendingCanvasPersist = null;
		writeCanvasNow(name, value);
	},
	removeItem: (name) => {
		if (pendingCanvasTimer !== null) {
			clearTimeout(pendingCanvasTimer);
			pendingCanvasTimer = null;
		}
		pendingCanvasPersist = null;
		lastCanvasPersistedStorage = null;
		lastCanvasPersistedConversations = null;
		lastCanvasPersistedVersion = undefined;
		canvasRawStorage.removeItem(name);
	},
};

const partializedCanvasRowCache = new WeakMap<
	ConversationCanvasState,
	Omit<ConversationCanvasState, "spreadsheetData">
>();
let lastCanvasSourceConversations: Record<
	string,
	ConversationCanvasState
> | null = null;
let lastCanvasPartialized: PersistedCanvasState | null = null;

function partializeCanvasState(state: CanvasStoreState): PersistedCanvasState {
	const source = state.conversations;
	if (source === lastCanvasSourceConversations && lastCanvasPartialized) {
		return lastCanvasPartialized;
	}
	const prevMap = lastCanvasPartialized?.conversations;
	const nextMap: Record<
		string,
		Omit<ConversationCanvasState, "spreadsheetData">
	> = {};
	let changed = prevMap === undefined;
	let count = 0;
	for (const id in source) {
		if (!Object.prototype.hasOwnProperty.call(source, id)) continue;
		count += 1;
		const row = source[id];
		let stripped = partializedCanvasRowCache.get(row);
		if (!stripped) {
			const { spreadsheetData: _drop, ...rest } = row;
			// Neither an unstarted draft nor an unpresented browser belongs on disk.
			const transient = (tab: RightCanvasTab) =>
				isDraftSideCanvasTab(tab) ||
				(tab.kind === "browser" && !!tab.browserHandoff);
			if (rest.tabs.some(transient)) {
				const tabs = rest.tabs.filter((tab) => !transient(tab));
				const active = rest.tabs.find((tab) => tab.id === rest.activeTabId);
				// Only a selected draft gets the ordinary fallback. An unpresented
				// Browser (or the null left by cancellation) cannot select a neighbor.
				const activeTabId = isDraftSideCanvasTab(active)
					? (tabs[0]?.id ?? null)
					: active && !transient(active)
						? active.id
						: null;
				stripped = { ...rest, tabs, activeTabId };
			} else {
				stripped = rest;
			}
			partializedCanvasRowCache.set(row, stripped);
		}
		nextMap[id] = stripped;
		if (!changed && prevMap?.[id] !== stripped) {
			const prevRow = prevMap?.[id];
			if (!prevRow || !sameCanvasPersistedRow(prevRow, stripped)) {
				changed = true;
			} else {
				nextMap[id] = prevRow;
			}
		}
	}
	if (!changed && prevMap && Object.keys(prevMap).length !== count) {
		changed = true;
	}
	lastCanvasSourceConversations = source;
	if (!changed && lastCanvasPartialized) {
		return lastCanvasPartialized;
	}
	lastCanvasPartialized = { conversations: nextMap };
	return lastCanvasPartialized;
}

function sameCanvasPersistedRow(
	a: Omit<ConversationCanvasState, "spreadsheetData">,
	b: Omit<ConversationCanvasState, "spreadsheetData">,
): boolean {
	return (
		a.isOpen === b.isOpen &&
		(a.tabs === b.tabs ||
			(a.tabs.length === b.tabs.length &&
				a.tabs.every((tab, idx) => tab === b.tabs[idx]))) &&
		a.activeTabId === b.activeTabId &&
		a.openTabs === b.openTabs &&
		a.selectedTabId === b.selectedTabId &&
		a.files === b.files &&
		a.mentionedFiles === b.mentionedFiles &&
		a.viewMode === b.viewMode &&
		a.lastCanvasView === b.lastCanvasView &&
		a.selectedProjectId === b.selectedProjectId &&
		a.selectedProjectSessionId === b.selectedProjectSessionId &&
		a.projectListEscape === b.projectListEscape
	);
}

/** Sync legacy document mirrors when document tabs are removed in bulk. */
function syncDocumentMirrorsAfterTabPrune(
	conv: ConversationCanvasState,
	nextTabs: readonly RightCanvasTab[],
	nextActiveTabId: string | null,
): Pick<
	ConversationCanvasState,
	"openTabs" | "files" | "selectedTabId" | "viewMode"
> {
	const remainingDocIds = new Set<string>();
	for (const tab of nextTabs) {
		if (tab.kind === "document") remainingDocIds.add(tab.documentId);
	}
	const nextOpenTabs = conv.openTabs.filter((tab) =>
		remainingDocIds.has(tab.id),
	);
	const nextFiles = conv.files.filter((file) => remainingDocIds.has(file.id));
	const activeTab = nextTabs.find((tab) => tab.id === nextActiveTabId) ?? null;
	const nextSelectedTabId =
		activeTab?.kind === "document"
			? activeTab.documentId
			: conv.selectedTabId && remainingDocIds.has(conv.selectedTabId)
				? conv.selectedTabId
				: (nextOpenTabs[0]?.id ?? null);
	const mode = viewModeForTab(activeTab);
	return {
		openTabs: nextOpenTabs,
		files: nextFiles,
		selectedTabId: nextSelectedTabId,
		viewMode: mode ?? conv.viewMode,
	};
}

/**
 * Zustand store for managing Unified Right Canvas state per conversation.
 */
export const useCanvasStore = create<CanvasStoreState>()(
	persist(
		(set, get) => ({
			conversations: {},
			setSpreadsheetData: (conversationId, fileId, data) => {
				const existing = get().conversations[conversationId];
				if (existing?.spreadsheetData[fileId] === data) return;
				withDebouncedCanvasPersist(() => {
					set((state) => {
						const conv = getConversationState(
							state.conversations,
							conversationId,
						);
						return {
							conversations: {
								...state.conversations,
								[conversationId]: {
									...conv,
									spreadsheetData: {
										...conv.spreadsheetData,
										[fileId]: data,
									},
								},
							},
						};
					});
				});
			},
			setCanvasOpen: (conversationId, isOpen) => {
				const existing = get().conversations[conversationId];
				if (existing && existing.isOpen === isOpen) return;
				set((state) => ({
					conversations: {
						...state.conversations,
						[conversationId]: {
							...getConversationState(state.conversations, conversationId),
							isOpen,
						},
					},
				}));
			},
			openCanvasTab: (conversationId, tab, options) => {
				if (
					!options?.preserveActive &&
					!(tab.kind === "browser" && tab.browserHandoff)
				)
					choseCanvas(conversationId);
				set((state) => {
					const conv = getConversationState(
						state.conversations,
						conversationId,
					);
					const { tabs, activeTabId } = insertOrActivateCanvasTab(
						conv.tabs,
						conv.activeTabId,
						tab,
					);
					// A delayed side snapshot may finish while another canvas editor
					// has the caret. Insert the branch without unmounting that editor.
					if (
						options?.preserveActive &&
						tab.kind === "side" &&
						conv.activeTabId
					) {
						return {
							conversations: {
								...state.conversations,
								[conversationId]: { ...conv, tabs },
							},
						};
					}
					const mode = viewModeForTab(tab);
					const nextOpenTabs =
						tab.kind === "document" &&
						!conv.openTabs.some((entry) => entry.id === tab.documentId)
							? [...conv.openTabs, { id: tab.documentId, title: tab.title }]
							: conv.openTabs;
					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								tabs,
								activeTabId,
								openTabs: nextOpenTabs,
								...(tab.kind === "document"
									? { selectedTabId: tab.documentId }
									: {}),
								...(mode
									? {
											viewMode: mode,
											...(mode === "projects" ? {} : { lastCanvasView: mode }),
										}
									: {}),
								...(tab.kind === "project"
									? { selectedProjectId: tab.projectId }
									: {}),
							},
						},
					};
				});
				if (options?.openCanvas !== false) {
					rightCanvasOpenHandler?.(true);
				}
			},
			settleBrowserHandoff: (
				conversationId,
				tabId,
				handoff,
				presented,
				closeOnCancel,
			) => {
				const existing = get().conversations[conversationId];
				const staged = existing?.tabs.find((tab) => tab.id === tabId);
				if (staged?.kind !== "browser" || staged.browserHandoff !== handoff)
					return;
				if (!presented) {
					// Retract the mounted native geometry, then close the slot before
					// pruning. Resolving a missing selection can pick an ordinary neighbor.
					handoff.controller.abort();
					if (closeOnCancel && existing?.activeTabId === tabId)
						rightCanvasOpenHandler?.(false);
				} else if (handoff.controller.signal.aborted) {
					return;
				}
				set((state) => {
					const conv = state.conversations[conversationId];
					const tab = conv?.tabs.find((candidate) => candidate.id === tabId);
					if (
						tab?.kind !== "browser" ||
						tab.browserHandoff !== handoff ||
						(presented && conv.activeTabId !== tabId)
					)
						return state;
					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								...(presented
									? {
											tabs: conv.tabs.map((candidate) =>
												candidate === tab
													? createBrowserCanvasTab(tab.browserTabId, tab.title)
													: candidate,
											),
										}
									: {
											tabs: conv.tabs.filter((candidate) => candidate !== tab),
											activeTabId:
												conv.activeTabId === tabId ? null : conv.activeTabId,
										}),
							},
						},
					};
				});
			},
			replaceCanvasTab: (conversationId, oldTabId, nextTab, options) => {
				set((state) => {
					const conv = getConversationState(
						state.conversations,
						conversationId,
					);
					const { tabs, activeTabId, replaced } = replaceCanvasTabEntry(
						conv.tabs,
						conv.activeTabId,
						oldTabId,
						nextTab,
					);
					if (
						!replaced &&
						options?.openCanvas === false &&
						oldTabId.startsWith("side:draft:")
					) {
						// The send has already been submitted; don't restore a draft closed
						// by a subscriber between its optimistic echo and this swap.
						return state;
					}
					if (
						!replaced &&
						options?.preserveActive &&
						nextTab.kind === "side" &&
						conv.activeTabId
					) {
						return {
							conversations: {
								...state.conversations,
								[conversationId]: { ...conv, tabs },
							},
						};
					}
					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								tabs,
								activeTabId,
							},
						},
					};
				});
				if (options?.openCanvas !== false) {
					rightCanvasOpenHandler?.(true);
				}
			},
			activateCanvasTab: (conversationId, tabId) => {
				choseCanvas(conversationId);
				const existing = get().conversations[conversationId];
				if (!existing) return;
				const target = existing.tabs.find((tab) => tab.id === tabId);
				if (!target || existing.activeTabId === tabId) return;
				set((state) => {
					const conv = getConversationState(
						state.conversations,
						conversationId,
					);
					const found = conv.tabs.find((tab) => tab.id === tabId);
					if (!found) return state;
					const mode = viewModeForTab(found);
					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								activeTabId: tabId,
								...(found.kind === "document"
									? { selectedTabId: found.documentId }
									: {}),
								...(mode
									? {
											viewMode: mode,
											...(mode === "projects" ? {} : { lastCanvasView: mode }),
										}
									: {}),
								...(found.kind === "project"
									? { selectedProjectId: found.projectId }
									: {}),
							},
						},
					};
				});
			},
			closeCanvasTab: (conversationId, tabId, options) => {
				const tab = get().conversations[conversationId]?.tabs.find(
					(candidate) => candidate.id === tabId,
				);
				if (tab?.kind === "browser" && tab.browserHandoff) {
					get().settleBrowserHandoff(
						conversationId,
						tabId,
						tab.browserHandoff,
						false,
						true,
					);
					return;
				}
				choseCanvas(conversationId);

				let shouldCloseCanvas = false;
				let removedTab: RightCanvasTab | null = null;
				set((state) => {
					const conv = getConversationState(
						state.conversations,
						conversationId,
					);
					const result = removeCanvasTab(conv.tabs, conv.activeTabId, tabId);
					if (!result.removed) return state;
					removedTab = result.removed;
					shouldCloseCanvas = result.tabs.length === 0;
					const mirrors = syncDocumentMirrorsAfterTabPrune(
						conv,
						result.tabs,
						result.activeTabId,
					);
					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								tabs: result.tabs,
								activeTabId: result.activeTabId,
								...mirrors,
							},
						},
					};
				});
				if (removedTab) {
					canvasTabRemovedHandler?.([removedTab]);
				}
				if (shouldCloseCanvas && options?.closeCanvas !== false) {
					rightCanvasOpenHandler?.(false);
				}
			},
			closeOtherCanvasTabs: (conversationId, keepTabId) => {
				const cancelled = cancelPrunedBrowserHandoff(
					get(),
					conversationId,
					(tabs, index) => tabs[index].id !== keepTabId,
				);
				choseCanvas(conversationId);
				let shouldCloseCanvas = false;
				let removedTabs: RightCanvasTab[] = [];
				set((state) => {
					const conv = getConversationState(
						state.conversations,
						conversationId,
					);
					const kept = conv.tabs.filter((tab) => tab.id === keepTabId);
					if (kept.length === conv.tabs.length) return state;
					// The guarded tab already settled; only these remaining removals
					// belong to the draft cleanup hook.
					removedTabs = conv.tabs.filter((tab) => tab.id !== keepTabId);
					const nextActiveTabId = cancelled ? null : (kept[0]?.id ?? null);
					shouldCloseCanvas = kept.length === 0;
					const mirrors = syncDocumentMirrorsAfterTabPrune(
						conv,
						kept,
						nextActiveTabId,
					);
					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								tabs: kept,
								activeTabId: nextActiveTabId,
								...mirrors,
							},
						},
					};
				});
				if (removedTabs.length > 0) {
					canvasTabRemovedHandler?.(removedTabs);
				}
				if (shouldCloseCanvas) {
					rightCanvasOpenHandler?.(false);
				}
			},
			closeCanvasTabsToRight: (conversationId, anchorTabId) => {
				const cancelled = cancelPrunedBrowserHandoff(
					get(),
					conversationId,
					(tabs, index) => {
						const anchor = tabs.findIndex((tab) => tab.id === anchorTabId);
						return anchor >= 0 && index > anchor;
					},
				);
				choseCanvas(conversationId);
				let removedTabs: RightCanvasTab[] = [];
				set((state) => {
					const conv = getConversationState(
						state.conversations,
						conversationId,
					);
					const anchorIndex = conv.tabs.findIndex(
						(tab) => tab.id === anchorTabId,
					);
					if (anchorIndex < 0 || anchorIndex === conv.tabs.length - 1) {
						return state;
					}
					const kept = conv.tabs.slice(0, anchorIndex + 1);
					removedTabs = conv.tabs.slice(anchorIndex + 1);
					const nextActiveTabId = cancelled
						? null
						: conv.activeTabId &&
								kept.some((tab) => tab.id === conv.activeTabId)
							? conv.activeTabId
							: anchorTabId;
					const mirrors = syncDocumentMirrorsAfterTabPrune(
						conv,
						kept,
						nextActiveTabId,
					);
					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								tabs: kept,
								activeTabId: nextActiveTabId,
								...mirrors,
							},
						},
					};
				});
				if (removedTabs.length > 0) {
					canvasTabRemovedHandler?.(removedTabs);
				}
			},
			syncBrowserTabs: (conversationId, liveTabs, activeBrowserTabId) => {
				const existing = get().conversations[conversationId];
				const currentTabs = existing?.tabs ?? [];
				const currentActiveId = existing?.activeTabId ?? null;
				const result = reconcileBrowserTabs(
					currentTabs,
					currentActiveId,
					liveTabs,
					activeBrowserTabId,
				);
				if (!result.changed) return;
				set((state) => {
					const conv = getConversationState(
						state.conversations,
						conversationId,
					);
					const fresh = reconcileBrowserTabs(
						conv.tabs,
						conv.activeTabId,
						liveTabs,
						activeBrowserTabId,
					);
					if (!fresh.changed) return state;
					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								tabs: fresh.tabs,
								activeTabId: fresh.activeTabId,
							},
						},
					};
				});
				if (result.emptied) {
					rightCanvasOpenHandler?.(false);
				}
			},
			updateCanvasTabTitle: (conversationId, tabId, title) => {
				const existing = get().conversations[conversationId];
				if (!existing) return;
				const index = existing.tabs.findIndex((tab) => tab.id === tabId);
				if (index < 0) return;
				const target = existing.tabs[index];
				if (
					target.kind !== "document" &&
					target.kind !== "browser" &&
					target.kind !== "project" &&
					target.kind !== "side" &&
					target.kind !== "subagent"
				) {
					return;
				}
				if (target.title === title) return;
				set((state) => {
					const conv = getConversationState(
						state.conversations,
						conversationId,
					);
					const nextTabs = conv.tabs.map((tab) => {
						if (tab.id !== tabId) return tab;
						if (
							tab.kind === "document" ||
							tab.kind === "browser" ||
							tab.kind === "project" ||
							tab.kind === "side" ||
							tab.kind === "subagent"
						) {
							return { ...tab, title };
						}
						return tab;
					});
					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								tabs: nextTabs,
							},
						},
					};
				});
			},
			carryConversationCanvas: (fromId, toId) => {
				if (!fromId || !toId || fromId === toId) return;
				const source = get().conversations[fromId];
				if (!source) return;
				set((state) => {
					const existingSource = state.conversations[fromId];
					if (!existingSource) return state;
					const existingTarget = state.conversations[toId];
					const nextConversations = { ...state.conversations };
					if (!existingTarget || existingTarget.tabs.length === 0) {
						nextConversations[toId] = {
							...defaultConversationCanvasState,
							...existingTarget,
							...existingSource,
						};
					}
					delete nextConversations[fromId];
					return { conversations: nextConversations };
				});
			},
			setOpenTabs: (conversationId, openTabs) => {
				const existing = get().conversations[conversationId];
				if (existing && existing.openTabs === openTabs) return;
				set((state) => {
					const conv = getConversationState(
						state.conversations,
						conversationId,
					);
					const nextIds = new Set(openTabs.map((t) => t.id));
					const kept = conv.tabs.filter(
						(tab) => tab.kind !== "document" || nextIds.has(tab.documentId),
					);
					for (const docTab of openTabs) {
						const id = `doc:${docTab.id}` as const;
						if (!kept.some((tab) => tab.id === id)) {
							kept.push(createDocumentCanvasTab(docTab.id, docTab.title));
						}
					}
					const nextActive =
						conv.activeTabId && kept.some((t) => t.id === conv.activeTabId)
							? conv.activeTabId
							: (kept[0]?.id ?? null);
					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								openTabs,
								tabs: kept,
								activeTabId: nextActive,
							},
						},
					};
				});
			},
			setSelectedTab: (conversationId, tabId) => {
				const existing = get().conversations[conversationId];
				if (
					existing &&
					existing.selectedTabId === tabId &&
					(tabId === null || existing.activeTabId === `doc:${tabId}`)
				) {
					return;
				}
				set((state) => {
					const conv = getConversationState(
						state.conversations,
						conversationId,
					);
					const docTabId = tabId ? `doc:${tabId}` : null;
					const activeTabId =
						docTabId && conv.tabs.some((tab) => tab.id === docTabId)
							? docTabId
							: conv.activeTabId;
					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								selectedTabId: tabId,
								activeTabId,
							},
						},
					};
				});
			},
			setFiles: (conversationId, files) => {
				const existing = get().conversations[conversationId];
				if (existing && existing.files === files) return;
				set((state) => ({
					conversations: {
						...state.conversations,
						[conversationId]: {
							...getConversationState(state.conversations, conversationId),
							files,
						},
					},
				}));
			},
			updateOneFile: (conversationId, updatedFile) => {
				const existing = get().conversations[conversationId];
				if (existing) {
					const idx = existing.files.findIndex((f) => f.id === updatedFile.id);
					if (idx < 0 || existing.files[idx] === updatedFile) return;
				}
				withDebouncedCanvasPersist(() => {
					set((state) => {
						const conv = getConversationState(
							state.conversations,
							conversationId,
						);
						const updatedFiles = conv.files.map((f) =>
							f.id === updatedFile.id ? updatedFile : f,
						);
						return {
							conversations: {
								...state.conversations,
								[conversationId]: {
									...conv,
									files: updatedFiles,
								},
							},
						};
					});
				});
			},
			resetConversationCanvas: (conversationId) => {
				set((state) => {
					const newConversations = { ...state.conversations };
					newConversations[conversationId] = {
						...defaultConversationCanvasState,
					};
					return { conversations: newConversations };
				});
			},
			setMentionedFiles: (conversationId, mentionedFiles) => {
				const existing = get().conversations[conversationId];
				if (existing && existing.mentionedFiles === mentionedFiles) return;
				withDebouncedCanvasPersist(() => {
					set((state) => ({
						conversations: {
							...state.conversations,
							[conversationId]: {
								...getConversationState(state.conversations, conversationId),
								mentionedFiles,
							},
						},
					}));
				});
			},
			addMentionedFile: (conversationId, file) => {
				const existing = get().conversations[conversationId];
				if (existing?.mentionedFiles.some((d) => d.id === file.id)) return;
				withDebouncedCanvasPersist(() => {
					set((state) => {
						const conv = getConversationState(
							state.conversations,
							conversationId,
						);
						if (conv.mentionedFiles.some((d) => d.id === file.id)) return state;
						return {
							conversations: {
								...state.conversations,
								[conversationId]: {
									...conv,
									mentionedFiles: [...conv.mentionedFiles, file],
								},
							},
						};
					});
				});
			},
			addMentionedFilesBatch: (conversationId, filesToAdd) => {
				if (filesToAdd.length === 0) return;
				const existing = get().conversations[conversationId];
				const existingIds = new Set(
					(existing?.mentionedFiles ?? []).map((f) => f.id),
				);
				const newFiles = filesToAdd.filter((file) => !existingIds.has(file.id));
				if (newFiles.length === 0) return;
				withDebouncedCanvasPersist(() => {
					set((state) => {
						const conv = getConversationState(
							state.conversations,
							conversationId,
						);
						const currentIds = new Set(conv.mentionedFiles.map((f) => f.id));
						const deduped = filesToAdd.filter(
							(file) => !currentIds.has(file.id),
						);
						if (deduped.length === 0) {
							return state;
						}
						return {
							conversations: {
								...state.conversations,
								[conversationId]: {
									...conv,
									mentionedFiles: [...conv.mentionedFiles, ...deduped],
								},
							},
						};
					});
				});
			},
			setViewMode: (conversationId, viewMode) => {
				set((state) => {
					const conv = getConversationState(
						state.conversations,
						conversationId,
					);
					let nextTabs = conv.tabs;
					let nextActiveTabId = conv.activeTabId;
					if (viewMode === "files") {
						const res = insertOrActivateCanvasTab(
							conv.tabs,
							conv.activeTabId,
							FILES_CANVAS_TAB,
						);
						nextTabs = res.tabs;
						nextActiveTabId = res.activeTabId;
					} else if (viewMode === "variables") {
						const res = insertOrActivateCanvasTab(
							conv.tabs,
							conv.activeTabId,
							VARIABLES_CANVAS_TAB,
						);
						nextTabs = res.tabs;
						nextActiveTabId = res.activeTabId;
					} else if (viewMode === "goals") {
						const res = insertOrActivateCanvasTab(
							conv.tabs,
							conv.activeTabId,
							GOALS_CANVAS_TAB,
						);
						nextTabs = res.tabs;
						nextActiveTabId = res.activeTabId;
					} else if (viewMode === "projects") {
						const res = insertOrActivateCanvasTab(
							conv.tabs,
							conv.activeTabId,
							createProjectCanvasTab(conv.selectedProjectId ?? null),
						);
						nextTabs = res.tabs;
						nextActiveTabId = res.activeTabId;
					} else if (viewMode === "documents" && conv.selectedTabId) {
						// i18n: ignore opaque internal canvas tab id key, never rendered
						const docTabId = `doc:${conv.selectedTabId}`;
						if (conv.tabs.some((tab) => tab.id === docTabId)) {
							nextActiveTabId = docTabId;
						}
					}
					if (
						conv.viewMode === viewMode &&
						(viewMode === "projects" || conv.lastCanvasView === viewMode) &&
						conv.tabs === nextTabs &&
						conv.activeTabId === nextActiveTabId
					) {
						return state;
					}
					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								viewMode,
								tabs: nextTabs,
								activeTabId: nextActiveTabId,
								...(viewMode === "projects"
									? {}
									: { lastCanvasView: viewMode }),
							},
						},
					};
				});
			},
			setSelectedProject: (
				conversationId,
				projectId,
				sessionId,
				backFromLinks,
			) => {
				const existing = get().conversations[conversationId];
				if (
					existing &&
					existing.selectedProjectId === projectId &&
					existing.selectedProjectSessionId === sessionId &&
					existing.projectListEscape === backFromLinks
				) {
					return;
				}
				set((state) => ({
					conversations: {
						...state.conversations,
						[conversationId]: {
							...getConversationState(state.conversations, conversationId),
							selectedProjectId: projectId,
							selectedProjectSessionId: sessionId,
							projectListEscape: backFromLinks,
						},
					},
				}));
			},
			addFileAndSelect: (conversationId, file) => {
				set((state) => {
					const conv = getConversationState(
						state.conversations,
						conversationId,
					);

					const tabExists = conv.openTabs.some((tab) => tab.id === file.id);
					const updatedOpenTabs = tabExists
						? conv.openTabs
						: [...conv.openTabs, { id: file.id, title: file.title }];

					const fileExists = conv.files.some((f) => f.id === file.id);
					const updatedFiles = fileExists ? conv.files : [...conv.files, file];

					const { tabs, activeTabId } = insertOrActivateCanvasTab(
						conv.tabs,
						conv.activeTabId,
						createDocumentCanvasTab(file.id, file.title),
					);

					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								tabs,
								activeTabId,
								files: updatedFiles,
								openTabs: updatedOpenTabs,
								selectedTabId: file.id,
								viewMode: "documents",
								lastCanvasView: "documents",
							},
						},
					};
				});
			},
		}),
		{
			name: "canvas-store",
			storage: canvasPersistStorage,
			partialize: partializeCanvasState,
			merge: (persisted, current) => {
				const rawConversations = (
					persisted as Partial<PersistedCanvasState> | undefined
				)?.conversations;
				if (!rawConversations || typeof rawConversations !== "object") {
					return current;
				}
				const restored: Record<string, ConversationCanvasState> = {};
				for (const id in rawConversations) {
					if (!Object.prototype.hasOwnProperty.call(rawConversations, id))
						continue;
					const raw = rawConversations[id];
					const migrated = migrateConversationTabs(raw);
					restored[id] = {
						...defaultConversationCanvasState,
						...raw,
						tabs: migrated.tabs,
						activeTabId: migrated.activeTabId,
						spreadsheetData: {},
					};
				}
				return {
					...current,
					conversations: restored,
				};
			},
		},
	),
);
