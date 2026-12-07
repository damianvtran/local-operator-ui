import { create } from "zustand";
import { type PersistStorage, persist } from "zustand/middleware";
import { quotaSafePersistStorage } from "./quota-safe-storage";

/**
 * Type for a single canvas tab (could be extended as needed)
 */
export type CanvasTab = {
	id: string;
	title: string;
};

import type { CanvasDocument } from "@features/chat/types/canvas";

/**
 * Type for the canvas view mode: which record the pane is showing.
 *
 * `goals` is additive and LAST (documents → files → variables → goals: from "what
 * you made" to "what you intended"). It is a session-scoped RECORD rather than an
 * artifact, which is the characterisation `variables` already broke — session state
 * extracted during the session, not a file — so the union extends without changing
 * what the switcher means. A conversation persisted at `variables` or `documents`
 * keeps its stored value: nothing here renumbers, so no migration is owed.
 *
 * `projects` is appended after `goals` on the same terms: the projects this
 * conversation is linked to, a record ABOUT the session held by the project
 * registry. The pane resolves a stored value against the views it offers, so a
 * build that drops a mode falls back to `documents` rather than drawing nothing.
 */
export type CanvasViewMode =
	| "documents"
	| "files"
	| "variables"
	| "goals"
	| "projects";

/**
 * The canvas's OWN views: every mode but `projects`, which the rail reaches
 * through a door of its own (the linked-projects item). The canvas door, its
 * chord and the header's canvas row open one of these, never Projects — see
 * `lastCanvasView` and `canvasDoorView` for why that has to be remembered.
 */
export type CanvasOwnViewMode = Exclude<CanvasViewMode, "projects">;

/**
 * State for a single conversation's canvas
 */
export type ConversationCanvasState = {
	isOpen: boolean;
	openTabs: CanvasTab[];
	selectedTabId: string | null;
	files: CanvasDocument[];
	mentionedFiles: CanvasDocument[];
	viewMode: CanvasViewMode;
	/**
	 * The last NON-projects view this conversation's canvas showed (round-1 R1-1 /
	 * U1 / Q-1 of the projects view). The rail has two doors into one pane, and
	 * `viewMode` persists across a close, so after the Projects door closed the
	 * pane the Canvas door used to reopen it on Projects — unlit, and two presses
	 * from the files the user wanted. The canvas doors open THIS view whenever the
	 * stored one is `projects` (`canvasDoorView`), so the user lands back where
	 * they were (Files, Goals…), not on a fixed default. Optional: a persisted
	 * state from before this field reads as "never left documents".
	 */
	lastCanvasView?: CanvasOwnViewMode;
	/**
	 * The project open in the Projects view's detail, or null for the list
	 * (round-1 U4). Held here rather than in the viewer because the viewer
	 * unmounts on every view switch and close: a user reading an update who
	 * glances at Files, or closes and reopens the pane, returns to the record
	 * they were reading. Per conversation, so another chat never inherits it;
	 * the viewer drops it when the project is no longer linked here.
	 */
	selectedProjectId?: string | null;
	/** Backend identity guards draft promotion/rebinding under the same chat key. */
	selectedProjectSessionId?: string;
	/** Explicit Back suppresses singleton forwarding until the linked ID set changes. */
	projectListEscape?: string;
	spreadsheetData: Record<string, Record<string, Record<string, unknown>[]>>;
};

/**
 * The view a canvas door (rail item, chord, header row) opens for a
 * conversation: its stored view, unless that is `projects` — then the last of
 * the canvas's own views, defaulting to `documents`. Pure, so the rail's
 * toggle and the tests read one rule.
 */
export function canvasDoorView(
	conversation:
		| Pick<ConversationCanvasState, "viewMode" | "lastCanvasView">
		| undefined,
): CanvasOwnViewMode {
	if (!conversation) return "documents";
	if (conversation.viewMode !== "projects") return conversation.viewMode;
	return conversation.lastCanvasView ?? "documents";
}

/**
 * State for the entire canvas store, keyed by conversation ID
 */
export type CanvasStoreState = {
	conversations: Record<string, ConversationCanvasState>;
	setSpreadsheetData: (
		conversationId: string,
		fileId: string,
		data: Record<string, Record<string, unknown>[]>,
	) => void;
	/**
	 * Set the open status for a conversation's canvas
	 */
	setCanvasOpen: (conversationId: string, isOpen: boolean) => void;
	/**
	 * Set the open tabs for a conversation
	 */
	setOpenTabs: (conversationId: string, tabs: CanvasTab[]) => void;
	/**
	 * Set the selected tab for a conversation
	 */
	setSelectedTab: (conversationId: string, tabId: string | null) => void;
	/**
	 * Set the files for a conversation
	 */
	setFiles: (conversationId: string, files: CanvasDocument[]) => void;
	/**
	 * Set a single file for a conversation
	 */
	updateOneFile: (conversationId: string, file: CanvasDocument) => void;
	/**
	 * Set the mentioned files for a conversation
	 */
	setMentionedFiles: (
		conversationId: string,
		mentionedFiles: CanvasDocument[],
	) => void;
	/**
	 * Add a single mentioned file (deduplicated) for a conversation
	 */
	addMentionedFile: (conversationId: string, file: CanvasDocument) => void;
	/**
	 * Add multiple mentioned files (deduplicated) for a conversation
	 */
	addMentionedFilesBatch: (
		conversationId: string,
		files: CanvasDocument[],
	) => void;
	/**
	 * Set the view mode for a conversation's canvas
	 */
	setViewMode: (conversationId: string, viewMode: CanvasViewMode) => void;
	/**
	 * Set (or clear, with null) the project open in the Projects view's detail.
	 */
	setSelectedProject: (
		conversationId: string,
		projectId: string | null,
		sessionId?: string,
		backFromLinks?: string,
	) => void;
	/**
	 * Reset the canvas state for a conversation
	 */
	resetConversationCanvas: (conversationId: string) => void;
	/**
	 * Add a file and select it
	 */
	addFileAndSelect: (conversationId: string, file: CanvasDocument) => void;
};

/**
 * Default state for a conversation's canvas
 */
const defaultConversationCanvasState: ConversationCanvasState = {
	isOpen: false,
	openTabs: [],
	selectedTabId: null,
	files: [],
	mentionedFiles: [],
	viewMode: "documents", // Default to documents view
	spreadsheetData: {},
};

/**
 * Helper to always get a valid conversation canvas state
 */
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

// Wrap persistence with quota fallback, persisted-ref skip, and 300 ms debounce
// for high-frequency file-edit / mentioned-file / spreadsheet updates while
// keeping structural tab open/close writes synchronous for tests and callers.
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
			// Exclude transient/potentially huge parsed `spreadsheetData` grids from localStorage.
			const { spreadsheetData: _drop, ...rest } = row;
			stripped = rest;
			partializedCanvasRowCache.set(row, stripped);
		}
		nextMap[id] = stripped;
		if (!changed && prevMap?.[id] !== stripped) {
			// Compare shallowly when only `spreadsheetData` changed on the row.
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

/**
 * Zustand store for managing canvas state per conversation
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
			setOpenTabs: (conversationId, tabs) => {
				const existing = get().conversations[conversationId];
				if (existing && existing.openTabs === tabs) return;
				set((state) => ({
					conversations: {
						...state.conversations,
						[conversationId]: {
							...getConversationState(state.conversations, conversationId),
							openTabs: tabs,
						},
					},
				}));
			},
			setSelectedTab: (conversationId, tabId) => {
				const existing = get().conversations[conversationId];
				if (existing && existing.selectedTabId === tabId) return;
				set((state) => ({
					conversations: {
						...state.conversations,
						[conversationId]: {
							...getConversationState(state.conversations, conversationId),
							selectedTabId: tabId,
						},
					},
				}));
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
				const existing = get().conversations[conversationId];
				if (
					existing &&
					existing.viewMode === viewMode &&
					(viewMode === "projects" || existing.lastCanvasView === viewMode)
				) {
					return;
				}
				set((state) => ({
					conversations: {
						...state.conversations,
						[conversationId]: {
							...getConversationState(state.conversations, conversationId),
							viewMode,
							/* Every own-view write is remembered, whoever made it (switcher,
							   door, file open), so `canvasDoorView` has it to return to. */
							...(viewMode === "projects" ? {} : { lastCanvasView: viewMode }),
						},
					},
				}));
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

					// Check if the file already exists in openTabs
					const tabExists = conv.openTabs.some((tab) => tab.id === file.id);

					const updatedTabs = tabExists
						? conv.openTabs
						: [...conv.openTabs, { id: file.id, title: file.title }];

					// Check if the file already exists in files
					const fileExists = conv.files.some((f) => f.id === file.id);

					const updatedFiles = fileExists ? conv.files : [...conv.files, file];

					return {
						conversations: {
							...state.conversations,
							[conversationId]: {
								...conv,
								files: updatedFiles,
								openTabs: updatedTabs,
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
					restored[id] = {
						...defaultConversationCanvasState,
						...rawConversations[id],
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
