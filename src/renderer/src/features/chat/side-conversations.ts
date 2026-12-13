import {
	desktopResult,
	userFacingMessage,
} from "@shared/api/local-operator/desktop-api";
import {
	paintPendingSend,
	retractLocalEcho,
	settlePendingSend,
} from "@shared/hooks/use-canonical-session";
import { t } from "@shared/i18n";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import {
	type SideCanvasTab,
	createSideCanvasTab,
	useCanvasStore,
} from "@shared/store/canvas-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import { create } from "zustand";

export type SideBranch = {
	session_id: string;
	parent_id: string;
	cut_entry_id: string | null;
	title?: string;
};

export const sideTab = (branch: SideBranch) =>
	createSideCanvasTab(
		branch.session_id,
		branch.parent_id,
		branch.cut_entry_id,
		branch.title,
	);

export async function listSideConversations(
	rootId: string,
): Promise<SideCanvasTab[]> {
	const result = await desktopResult<{ data: { branches: SideBranch[] } }>({
		op: "sessions.side.list",
		sessionId: rootId,
	});
	return result.data.branches.map(sideTab);
}

// Admission may outlive the tab that started it. Hold the receipt by CHILD id
// rather than a component ref. The draft itself lives in the regular input
// store so closing, reopening and promoting all keep the same unsent text.
type Admission = { text: string; requestId: string; error: string | null };
export const useSideAdmissions = create<Record<string, Admission | undefined>>(
	() => ({}),
);

export async function sendSideMessage(sessionId: string, text: string) {
	const previous = useSideAdmissions.getState()[sessionId];
	if (previous && !previous.error) return;
	const requestId =
		previous?.text === text ? previous.requestId : crypto.randomUUID();
	useSideAdmissions.setState({ [sessionId]: { text, requestId, error: null } });
	paintPendingSend(sessionId, {
		id: requestId,
		text,
		images: [],
		submittedAt: Date.now(),
	});
	try {
		await desktopResult({
			op: "sessions.message",
			sessionId,
			requestId,
			text,
			mode: "prompt",
			inputMode: "typed",
		});
		settlePendingSend(sessionId, requestId);
	} catch (error) {
		// If the owner already echoed this id a lost HTTP acknowledgement
		// must not invite the user to send the same question a second time.
		if (retractLocalEcho(sessionId, requestId) !== "owner") {
			useSideAdmissions.setState({
				[sessionId]: {
					text,
					requestId,
					error: userFacingMessage(
						error,
						t("ui.chat.canonical.send_failure.generic"),
					),
				},
			});
			return;
		}
	}
	const input = useConversationInputStore.getState();
	if (input.inputByConversation[sessionId]?.currentInput === text)
		input.setComposerText(sessionId, "");
	useSideAdmissions.setState((state) => {
		const next = { ...state };
		delete next[sessionId];
		return next;
	}, true);
}

export async function startSideConversation(
	rootId: string,
	parentId: string,
	question = "",
) {
	const { data } = await desktopResult<{
		data: SideBranch & { type: "side_snapshot" };
	}>({
		op: "sessions.side.create",
		sessionId: parentId,
		requestId: crypto.randomUUID(),
	});
	if (
		data.type !== "side_snapshot" ||
		!data.session_id ||
		data.session_id === parentId ||
		data.parent_id !== parentId
	)
		throw new Error(t("ui.canvas.side.open_failed"));
	const tab = sideTab(data);
	// Never pull focus or open the canvas on another conversation if the
	// parent was switched while its owner was taking the snapshot.
	const active =
		useCanonicalSessionsStore.getState().activeSessionId === rootId;
	useCanvasStore.getState().openCanvasTab(rootId, tab, { openCanvas: active });
	if (question) {
		useConversationInputStore
			.getState()
			.setComposerText(tab.sessionId, question);
		void sendSideMessage(tab.sessionId, question);
	}
	return tab;
}

export async function promoteSideConversation(
	rootId: string,
	tab: SideCanvasTab,
) {
	const { data } = await desktopResult<{
		data: { type: string; session_id: string };
	}>({
		op: "sessions.side.promote",
		sessionId: tab.sessionId,
		requestId: crypto.randomUUID(),
	});
	if (data.type !== "side_promoted" || data.session_id !== tab.sessionId)
		throw new Error(t("ui.canvas.side.promote_failed"));
	const canvas = useCanvasStore.getState();
	// The promoted session now owns its descendants. Move their open tabs
	// without deleting them or touching unrelated siblings on the old root.
	const tabs = canvas.conversations[rootId]?.tabs ?? [];
	const moved = new Set([tab.sessionId]);
	let changed = true;
	while (changed) {
		changed = false;
		for (const item of tabs) {
			if (
				item.kind === "side" &&
				moved.has(item.parentId) &&
				!moved.has(item.sessionId)
			) {
				moved.add(item.sessionId);
				canvas.openCanvasTab(tab.sessionId, item, { openCanvas: false });
				canvas.closeCanvasTab(rootId, item.id);
				changed = true;
			}
		}
	}
	canvas.closeCanvasTab(rootId, tab.id);
	void useCanonicalSessionsStore.getState().fetchSessions();
}
