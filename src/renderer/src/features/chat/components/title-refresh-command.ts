import { t } from "@shared/i18n";
import {
	replaceActionErrorToast,
	showWarningToast,
} from "@shared/utils/toast-manager";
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

export function useHeaderTitleRefreshPending(
	sessionId: string | undefined,
): boolean {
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
	// Rename success is silent (the new title arrives through the catalogue).
	// Failure toasts carry the reason even when the user switched away mid-refresh
	// and this header unmounted: the failure is still theirs to see.
	// Explicit presses always get an answer: warning keeps its warning tone, and
	// errors replace any prior rename error for this session rather than deduping.
	if (tone === "error")
		replaceActionErrorToast(
			text || t("ui.chat.header_menu.rename_failed"),
			`rename:${sessionId}`,
		);
	else if (tone === "warning")
		showWarningToast(text || t("ui.chat.header_menu.rename_failed"));
}
