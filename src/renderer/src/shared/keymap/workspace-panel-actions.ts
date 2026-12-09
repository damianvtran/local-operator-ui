/**
 * Shared workspace panel actions for top-bar controls and keyboard shortcuts.
 *
 * Keeps keyboard chords (`use-keymap-shortcuts.ts`) and top-bar controls
 * (`chat-header.tsx`) on one store-write implementation so neither surface can
 * drift. Persisted `ActionId` strings (`panel.*`) remain unchanged across the
 * minimal-chrome redesign (`redesign-spec.md` §2.3 & §4).
 */

import { askBarMinimized } from "@features/chat/ask-open-policy";
import type { AskScope } from "@features/chat/ask-queue";
import { handCaretToComposer } from "@features/chat/composer-caret";
import {
	CODE_REVIEW_CANVAS_TAB,
	CONSOLE_CANVAS_TAB,
	type CanvasViewMode,
	FILES_CANVAS_TAB,
	GOALS_CANVAS_TAB,
	type RightCanvasTab,
	VARIABLES_CANVAS_TAB,
	createBrowserCanvasTab,
	createProjectCanvasTab,
	resolveActiveRightCanvasTab,
	useCanvasStore,
} from "@shared/store/canvas-store";
import {
	type RightSlotRouteFacts,
	resolveDrawnRightSlotPane,
	useUiPreferencesStore,
} from "@shared/store/ui-preferences-store";
import { DRAFT_CONSOLE_OWNER } from "../../../../shared/console-owner";

export type WorkspacePanelActionId =
	| "run"
	| "ask"
	| "browser"
	| "console"
	| "canvas"
	| "code"
	| "projects";

/**
 * Whether the active route exposes the door for `actionId`.
 *
 * `panel.ask` targets the shell-mounted Fleet Asks drawer when outside `/chat`,
 * so it stays available on non-chat routes (`/projects`, `/schedules`,
 * `/agents`, `/notifications`, etc.) even when `route.mounted` is false.
 */
export function workspacePanelDoorPresent(
	route: RightSlotRouteFacts,
	actionId?: WorkspacePanelActionId,
): boolean {
	if (actionId === "ask") return true;
	return route.mounted;
}

export type WorkspacePanelActionContext = {
	sessionId?: string | null;
	consoleOwner?: string | null;
	askScope?: AskScope;
	canvasConversationId?: string | null;
	via?: "chord";
};

function resolveConversationKey(
	context: Pick<
		WorkspacePanelActionContext,
		"canvasConversationId" | "sessionId"
	>,
): string | null {
	const fromContext = context.canvasConversationId ?? context.sessionId ?? null;
	if (fromContext) return fromContext;
	const bound = useUiPreferencesStore.getState().rightSlotKey;
	return typeof bound === "string" ? bound : null;
}

/**
 * Open (or focus) a conversation's browser tab in the unified Right Canvas.
 *
 * When `browserTabId` is omitted and the conversation already holds a browser
 * tab, that tab is activated rather than opening a duplicate `"browser:pending"`
 * placeholder.
 */
export function openConversationBrowserTab(
	conversationId: string,
	browserTabId?: number | null,
	title?: string,
): void {
	const canvas = useCanvasStore.getState();
	if (typeof browserTabId === "number") {
		canvas.openCanvasTab(
			conversationId,
			createBrowserCanvasTab(browserTabId, title),
		);
		return;
	}
	const existing = canvas.conversations[conversationId]?.tabs.find(
		(tab) => tab.kind === "browser",
	);
	if (existing) {
		canvas.activateCanvasTab(conversationId, existing.id);
		useUiPreferencesStore.getState().setRightCanvasOpen(true);
		return;
	}
	canvas.openCanvasTab(conversationId, createBrowserCanvasTab(null, title));
}

function toggleSingletonCanvasTab(
	conversationId: string,
	tab: RightCanvasTab,
): boolean {
	const state = useUiPreferencesStore.getState();
	const canvas = useCanvasStore.getState();
	const active = resolveActiveRightCanvasTab(
		canvas.conversations[conversationId],
	);
	if (
		resolveDrawnRightSlotPane(state) === "canvas" &&
		active?.kind === tab.kind
	) {
		state.setRightCanvasOpen(false);
		return true;
	}
	canvas.openCanvasTab(conversationId, tab);
	return true;
}

/**
 * Execute one workspace panel toggle action live against the preferences &
 * canvas stores.
 */
export function runWorkspacePanelAction(
	id: WorkspacePanelActionId,
	context: WorkspacePanelActionContext = {},
): boolean {
	const state = useUiPreferencesStore.getState();
	const conversationId = resolveConversationKey(context);
	switch (id) {
		case "run":
			state.toggleOverviewCard();
			return true;
		case "browser": {
			if (!conversationId) {
				state.setRightCanvasOpen(!state.isRightCanvasOpen);
				return true;
			}
			const active = resolveActiveRightCanvasTab(
				useCanvasStore.getState().conversations[conversationId],
			);
			if (
				resolveDrawnRightSlotPane(state) === "canvas" &&
				active?.kind === "browser"
			) {
				state.setRightCanvasOpen(false);
				return true;
			}
			openConversationBrowserTab(conversationId);
			return true;
		}
		case "canvas": {
			if (resolveDrawnRightSlotPane(state) === "canvas") {
				state.setRightCanvasOpen(false);
				return true;
			}
			if (conversationId) {
				const conversation =
					useCanvasStore.getState().conversations[conversationId];
				if (!conversation || conversation.tabs.length === 0) {
					useCanvasStore
						.getState()
						.openCanvasTab(conversationId, FILES_CANVAS_TAB);
					return true;
				}
			}
			state.setRightCanvasOpen(true);
			return true;
		}
		case "projects": {
			if (!conversationId) return false;
			const canvas = useCanvasStore.getState();
			const conversation = canvas.conversations[conversationId];
			const active = resolveActiveRightCanvasTab(conversation);
			if (
				resolveDrawnRightSlotPane(state) === "canvas" &&
				active?.kind === "project"
			) {
				state.setRightCanvasOpen(false);
				return true;
			}
			const existingProjectTab = conversation?.tabs.find(
				(tab) => tab.kind === "project",
			);
			if (existingProjectTab) {
				canvas.activateCanvasTab(conversationId, existingProjectTab.id);
				state.setRightCanvasOpen(true);
				return true;
			}
			canvas.openCanvasTab(conversationId, createProjectCanvasTab(null));
			return true;
		}
		case "code": {
			if (!conversationId) {
				state.setRightCanvasOpen(!state.isRightCanvasOpen);
				return true;
			}
			return toggleSingletonCanvasTab(conversationId, CODE_REVIEW_CANVAS_TAB);
		}
		case "console": {
			const active = conversationId
				? resolveActiveRightCanvasTab(
						useCanvasStore.getState().conversations[conversationId],
					)
				: null;
			if (
				resolveDrawnRightSlotPane(state) === "canvas" &&
				active?.kind === "console"
			) {
				state.setRightCanvasOpen(false);
				return true;
			}
			if (conversationId) {
				useCanvasStore
					.getState()
					.openCanvasTab(conversationId, CONSOLE_CANVAS_TAB);
			} else {
				state.setRightCanvasOpen(true);
			}
			state.requestConsoleOpen(
				context.consoleOwner ?? context.sessionId ?? DRAFT_CONSOLE_OWNER,
			);
			return true;
		}
		case "ask": {
			if (context.askScope === undefined) return false;
			const sessionId = context.sessionId ?? null;
			const hasSessionOpenAsks =
				state.rightSlotRoute.mounted &&
				context.askScope === "session" &&
				Boolean(sessionId) &&
				(state.rightSlotRoute.sessionOpenAsks ?? 0) > 0;
			if (hasSessionOpenAsks && sessionId) {
				const activeEl =
					typeof document !== "undefined" ? document.activeElement : null;
				const focusedInsideExpandedAskBar =
					activeEl !== null &&
					typeof (activeEl as Element).closest === "function" &&
					(activeEl as Element).closest('[data-lo-ask-bar="expanded"]') !==
						null;
				const currentlyExpanded =
					state.askBarModeBySession[sessionId] !== "minimized";
				if (focusedInsideExpandedAskBar && currentlyExpanded) {
					state.setAskBarMode(sessionId, "minimized");
					handCaretToComposer();
					return true;
				}
				askBarMinimized.forget(sessionId);
				state.setAskBarMode(sessionId, "expanded");
				state.requestAskBarFocus({ sessionId, focus: true });
				return true;
			}
			// Drafts, non-chat routes, or active sessions with 0 open asks toggle Fleet Asks.
			const open = !(state.isAskDrawerOpen && state.askDrawerScope === "fleet");
			state.setAskDrawerOpen(
				open,
				"fleet",
				open ? undefined : { dismissSlot: true },
			);
			if (open && context.via === "chord") {
				state.requestAskOpen("fleet", "chord");
			}
			return true;
		}
	}
}

/**
 * Open the right workspace canvas directly on a specific view mode, creating
 * or activating the matching unified tab before revealing the canvas.
 */
export function openWorkspaceCanvasView(
	view: CanvasViewMode,
	canvasConversationId?: string | null,
): void {
	const conversationId =
		canvasConversationId ??
		(typeof useUiPreferencesStore.getState().rightSlotKey === "string"
			? (useUiPreferencesStore.getState().rightSlotKey as string)
			: null);
	if (!conversationId) {
		useUiPreferencesStore.getState().setRightCanvasOpen(true);
		return;
	}
	const canvas = useCanvasStore.getState();
	switch (view) {
		case "files":
			canvas.openCanvasTab(conversationId, FILES_CANVAS_TAB);
			return;
		case "variables":
			canvas.openCanvasTab(conversationId, VARIABLES_CANVAS_TAB);
			return;
		case "goals":
			canvas.openCanvasTab(conversationId, GOALS_CANVAS_TAB);
			return;
		case "projects":
			canvas.openCanvasTab(conversationId, createProjectCanvasTab(null));
			return;
		case "documents": {
			const conversation = canvas.conversations[conversationId];
			const existingDoc = conversation?.tabs.find(
				(tab) => tab.kind === "document",
			);
			if (existingDoc) {
				canvas.activateCanvasTab(conversationId, existingDoc.id);
				useUiPreferencesStore.getState().setRightCanvasOpen(true);
				return;
			}
			canvas.openCanvasTab(conversationId, FILES_CANVAS_TAB);
		}
	}
}

/**
 * Reopen the conversation's preserved Right Canvas tabs (or open Files if none
 * are currently held) from the top-right launcher's `"Resume workspace"` item.
 */
export function resumeWorkspaceCanvas(context: {
	canvasConversationId?: string | null;
	sessionId?: string | null;
	consoleOwner?: string | null;
}): void {
	const conversationId = resolveConversationKey(context);
	if (conversationId) {
		const conversation =
			useCanvasStore.getState().conversations[conversationId];
		if (!conversation || conversation.tabs.length === 0) {
			useCanvasStore.getState().openCanvasTab(conversationId, FILES_CANVAS_TAB);
			return;
		}
		const active = resolveActiveRightCanvasTab(conversation);
		if (active?.kind === "console") {
			useUiPreferencesStore
				.getState()
				.requestConsoleOpen(
					context.consoleOwner ?? context.sessionId ?? DRAFT_CONSOLE_OWNER,
				);
		}
	}
	useUiPreferencesStore.getState().setRightCanvasOpen(true);
}
