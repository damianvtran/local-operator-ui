import { notificationReplyText } from "@features/chat/utils/notification-reply";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { DesktopNotificationItem } from "../../../../shared/desktop-control-contract";
import { useNotificationDrawerTab } from "./drawer-tab-store";
import { notificationForChat } from "./notifications-api";

// The page, drawer and transcript can all be mounted in one window. A slower
// detail read from an earlier click must never open a second draft over the
// user's latest choice, even when the two presses came from different places.
let latestRequest = 0;

export function useStartNotificationChat() {
	const client = useQueryClient();
	const navigate = useNavigate();
	const location = useLocation();
	const pending = useRef<number | null>(null);

	// A route change or closing the originating surface withdraws the request.
	// biome-ignore lint/correctness/useExhaustiveDependencies: location changes cancel the outgoing route's pending press.
	useLayoutEffect(
		() => () => {
			pending.current = null;
		},
		[location],
	);

	return useCallback(
		async (item: DesktopNotificationItem) => {
			const request = ++latestRequest;
			pending.current = request;
			const snapshot = await notificationForChat(client, item);
			if (pending.current !== request || request !== latestRequest) return;
			pending.current = null;

			// An overlaid Updates drawer makes the chat beneath it inert. Withdraw
			// it without dismissing the source conversation's remembered right pane.
			const ui = useUiPreferencesStore.getState();
			if (ui.isAskDrawerOpen && ui.askDrawerScope === "fleet") {
				useNotificationDrawerTab.getState().setTab(null);
				ui.setAskDrawerOpen(false, "fleet");
			}

			// Use the same fresh, local draft as New chat. The input store stages
			// the complete reply and a trailing space together before the composer
			// restores its caret. No session is created or message sent on this press.
			const key = useCanonicalSessionsStore
				.getState()
				.stageDraft(undefined, true);
			useConversationInputStore.getState().insertInlineQuote(key, {
				text: notificationReplyText(snapshot),
			});
			navigate("/chat");
		},
		[client, navigate],
	);
}
