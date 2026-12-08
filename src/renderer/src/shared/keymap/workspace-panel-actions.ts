/**
 * Shared workspace panel actions for top-bar controls and keyboard shortcuts.
 *
 * Keeps keyboard chords (`use-keymap-shortcuts.ts`) and top-bar controls
 * (`chat-header.tsx`) on one store-write implementation so neither surface can
 * drift. Persisted `ActionId` strings (`panel.*`) remain unchanged across the
 * minimal-chrome redesign (`redesign-spec.md` §2.3).
 */

import type { AskScope } from "@features/chat/ask-queue";
import {
	type CanvasViewMode,
	canvasDoorView,
	useCanvasStore,
} from "@shared/store/canvas-store";
import { memoryRead } from "@shared/store/right-slot-memory";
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

/** Whether the active route mounts the chat workspace surface for panel chords. */
export function workspacePanelDoorPresent(route: RightSlotRouteFacts): boolean {
	return route.mounted;
}

export type WorkspacePanelActionContext = {
	sessionId?: string | null;
	consoleOwner?: string | null;
	askScope?: AskScope;
	canvasConversationId?: string | null;
	via?: "chord";
};

/**
 * Execute one workspace panel toggle action live against the preferences &
 * canvas stores.
 */
export function runWorkspacePanelAction(
	id: WorkspacePanelActionId,
	context: WorkspacePanelActionContext = {},
): boolean {
	const state = useUiPreferencesStore.getState();
	switch (id) {
		case "run":
			state.toggleOverviewCard();
			return true;
		case "browser":
			state.setBrowserPaneOpen(!state.isBrowserPaneOpen);
			return true;
		case "canvas": {
			const conversationId = context.canvasConversationId;
			const conversation = conversationId
				? useCanvasStore.getState().conversations[conversationId]
				: undefined;
			if (conversationId && conversation?.viewMode === "projects") {
				useCanvasStore
					.getState()
					.setViewMode(conversationId, canvasDoorView(conversation));
				if (resolveDrawnRightSlotPane(state) !== "canvas") {
					state.setCanvasOpen(true);
				}
				return true;
			}
			state.setCanvasOpen(!state.isCanvasOpen);
			return true;
		}
		case "projects": {
			const conversationId = context.canvasConversationId;
			if (!conversationId) return false;
			const canvas = useCanvasStore.getState();
			if (
				resolveDrawnRightSlotPane(state) === "canvas" &&
				canvas.conversations[conversationId]?.viewMode === "projects"
			) {
				state.setCanvasOpen(false);
				return true;
			}
			canvas.setViewMode(conversationId, "projects");
			state.setCanvasOpen(true);
			return true;
		}
		case "code":
			state.setCodeReviewPaneOpen(!state.isCodeReviewPaneOpen);
			return true;
		case "console": {
			if (state.isConsolePaneOpen) {
				state.setConsolePaneOpen(false);
				return true;
			}
			state.setConsolePaneOpen(true);
			state.requestConsoleOpen(
				context.consoleOwner ?? context.sessionId ?? DRAFT_CONSOLE_OWNER,
			);
			return true;
		}
		case "ask": {
			if (context.askScope === undefined) return false;
			const open = !(
				state.isAskDrawerOpen && state.askDrawerScope === context.askScope
			);
			state.setAskDrawerOpen(
				open,
				context.askScope,
				open ? undefined : { dismissSlot: true },
			);
			if (open && context.via === "chord") {
				state.requestAskOpen(context.askScope, "chord");
			}
			return true;
		}
	}
}

/**
 * Open the right workspace canvas directly on a specific view mode, writing
 * `viewMode` before opening so the first frame never flashes a previous view.
 */
export function openWorkspaceCanvasView(
	view: CanvasViewMode,
	canvasConversationId?: string | null,
): void {
	if (canvasConversationId) {
		useCanvasStore.getState().setViewMode(canvasConversationId, view);
	}
	useUiPreferencesStore.getState().setCanvasOpen(true);
}

/**
 * Reopen the conversation's remembered workspace right pane (or canvas tabs)
 * from the top-right launcher's `"Resume workspace"` item.
 */
export function resumeWorkspaceCanvas(context: {
	canvasConversationId?: string | null;
	sessionId?: string | null;
	consoleOwner?: string | null;
}): void {
	const state = useUiPreferencesStore.getState();
	const key =
		typeof state.rightSlotKey === "string"
			? state.rightSlotKey
			: (context.sessionId ?? context.canvasConversationId ?? null);
	const remembered = key ? memoryRead(state.rightSlotMemory, key) : null;
	switch (remembered) {
		case "browser":
			state.setBrowserPaneOpen(true);
			return;
		case "console":
			state.setConsolePaneOpen(true);
			state.requestConsoleOpen(
				context.consoleOwner ?? context.sessionId ?? DRAFT_CONSOLE_OWNER,
			);
			return;
		case "code":
			state.setCodeReviewPaneOpen(true);
			return;
		default:
			state.setCanvasOpen(true);
	}
}
