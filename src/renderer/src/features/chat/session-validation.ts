import type { CanonicalSessionView } from "@shared/hooks/use-canonical-session";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { openTrace } from "./open-trace";

/**
 * Report what a pane's own stream answered to the store's validation window.
 *
 * `openSession` commits the target without asking whether it exists, so the
 * stream's first answer is the validation (see `validatingSessionId`). The page
 * calls this from an effect while that window, or a handoff's `ticket`, is still
 * waiting; it lives here so the whole sequence can be run without the page.
 *
 * `accessEnded` IS READ BEFORE `missing`, WHICH IT ALSO SETS. A 404 says there is
 * no such conversation, so its row, its drafts and its place in the catalogue
 * go. A conversation its owner no longer shares with this device still exists
 * and can come back, so none of that may go: the handoff is told it was refused
 * and nothing else is written. The send window stays open for the reason any
 * other unanswered stream leaves it open - nothing has shown this conversation
 * can take a message - and the first live frame after access returns closes it.
 */
export function reportStreamAnswer(
	sessionId: string,
	ticket: object | undefined,
	view: Pick<
		CanonicalSessionView,
		"accessEnded" | "missing" | "status" | "verifiedSessionId"
	>,
): void {
	const store = useCanonicalSessionsStore.getState();
	if (view.accessEnded) {
		openTrace.fail(sessionId, "refused");
		if (ticket) store.endSessionValidation(ticket, "refused");
	} else if (view.missing) {
		// Record the 404 before closing the open trace's validation window.
		openTrace.fail(sessionId, "missing");
		store.confirmSessionMissing(sessionId);
	} else if (view.status === "live") {
		store.confirmSessionLive(sessionId, view.verifiedSessionId);
	} else if (view.status === "unavailable" && ticket) {
		store.endSessionValidation(ticket, "refused");
	}
}
