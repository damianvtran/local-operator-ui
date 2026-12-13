import { t } from "@shared/i18n";
import {
	showErrorToast,
	showInfoToast,
	showWarningToast,
} from "@shared/utils/toast-manager";
import { useLayoutEffect } from "react";
import { create } from "zustand";
import {
	isNativeAction,
	runSessionCommand,
} from "../pickers/use-picker-backend";

// Header and composer are two doors to the same provider call. Claim by session
// before awaiting (and before React can paint the spinner), not by component.
const usePendingRefreshes = create<{ sessions: ReadonlySet<string> }>(() => ({
	sessions: new Set(),
}));

// A header can be replaced while a request is pending. The toast channel is
// shared, so only the presence of a current recipient matters, not which DOM
// element started the request. Keep no receipts for conversations off screen.
const shownHeaders = new Map<string, number>();

export function useHeaderTitleRefreshPending(
	sessionId: string | undefined,
): boolean {
	useLayoutEffect(() => {
		if (!sessionId) return;
		shownHeaders.set(sessionId, (shownHeaders.get(sessionId) ?? 0) + 1);
		return () => {
			const count = shownHeaders.get(sessionId) ?? 0;
			if (count > 1) shownHeaders.set(sessionId, count - 1);
			else shownHeaders.delete(sessionId);
		};
	}, [sessionId]);
	return usePendingRefreshes((state) =>
		sessionId === undefined ? false : state.sessions.has(sessionId),
	);
}

async function requestTitleRefresh(sessionId: string, args: string) {
	const { outcome, result, unconfirmed } = await runSessionCommand({
		sessionId,
		command: "rename",
		args,
		failure: t("ui.chat.header_menu.rename_failed"),
	});
	if (outcome && isNativeAction(outcome)) {
		return { text: result.text, tone: "error", retainDraft: true } as const;
	}
	if (result.tone === "error" || result.tone === "warning") {
		// Restore a refused command for retry, but never re-queue an unconfirmed
		// write: a missing receipt doesn't say whether the provider call landed.
		return { text: result.text, tone: result.tone, retainDraft: !unconfirmed };
	}
	// A notice can also say that the title did not change. Report the owner's
	// words without treating an acknowledgement as proof of a new title.
	return { text: outcome?.text, tone: "info", retainDraft: false } as const;
}

export function startTitleRefresh(sessionId: string, args = "--refresh") {
	const { sessions } = usePendingRefreshes.getState();
	if (sessions.has(sessionId)) return null;
	usePendingRefreshes.setState({ sessions: new Set(sessions).add(sessionId) });
	return requestTitleRefresh(sessionId, args).finally(() => {
		usePendingRefreshes.setState(({ sessions }) => {
			const remaining = new Set(sessions);
			remaining.delete(sessionId);
			return { sessions: remaining };
		});
	});
}

export async function refreshTitleFromHeader(sessionId: string): Promise<void> {
	const request = startTitleRefresh(sessionId);
	if (!request) return;
	const { text, tone } = await request;
	if (!text || !shownHeaders.has(sessionId)) return;
	if (tone === "error") showErrorToast(text);
	else if (tone === "warning") showWarningToast(text);
	else showInfoToast(text);
}
