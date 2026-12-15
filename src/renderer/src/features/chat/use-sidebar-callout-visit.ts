import { radientAuthoritySnapshot } from "@shared/hooks/radient-account-authority";
import type { CanonicalSessionView } from "@shared/hooks/use-canonical-session";
import {
	type SidebarCallout,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { getCurrentPath } from "@shared/utils/path-utils";
import type { QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

/** Both a deliberate visit and Mark all read retire only the sidebar
 * promotion, never the notification in the Inbox. Keep the two priorities
 * separate even if a new urgent notice has the same millisecond stamp. */
export function mergeSidebarCallouts(
	previous: ReturnType<
		typeof useCanonicalSessionsStore.getState
	>["visitedCallouts"],
	authority: string,
	entries: readonly (readonly [string, Omit<SidebarCallout, "authority">])[],
) {
	const sameAuthority = previous?.authority === authority;
	const bySession = new Map(sameAuthority ? previous.bySession : undefined);
	const urgentBySession = new Map(
		sameAuthority ? previous.urgentBySession : undefined,
	);
	for (const [sessionId, callout] of entries) {
		// Reading the latest item in Inbox can move MAX(updated_at) back to
		// a previous visit. Merge precisely what was pressed, never what
		// happened to reach the query cache while the pane was connecting.
		// Track normal and high-priority visits independently so visiting a
		// normal notice never masks a high-priority notice at the same instant.
		if (typeof callout.atMs === "number" && callout.atMs > 0) {
			const stamps = new Map(bySession.get(sessionId));
			const keys = new Set(stamps.get(callout.atMs));
			for (const key of callout.itemKeys ?? []) keys.add(key);
			stamps.set(callout.atMs, keys);
			bySession.set(sessionId, stamps);
		}
		if (typeof callout.urgentAtMs === "number" && callout.urgentAtMs > 0) {
			const stamps = new Map(urgentBySession.get(sessionId));
			const keys = new Set(stamps.get(callout.urgentAtMs));
			for (const key of callout.urgentItemKeys ?? []) keys.add(key);
			stamps.set(callout.urgentAtMs, keys);
			urgentBySession.set(sessionId, stamps);
		}
	}
	return { authority, bySession, urgentBySession };
}

/** A drawer callout is local navigation state, not a completion receipt.
 * The pane's own live snapshot is the acknowledgment even for a finished
 * session with no attention support. A held or cached frame cannot spend it. */
export function useSidebarCalloutVisit(
	sessionId: string | undefined,
	view: CanonicalSessionView,
	client: QueryClient,
) {
	const press = useCanonicalSessionsStore((state) =>
		state.readAckRearm?.sessionId === sessionId && state.readAckRearm?.callout
			? state.readAckRearm
			: null,
	);
	const { frontend, status, missing, stale, verifiedSessionId } = view;
	const live = status === "live" && !!frontend && !stale;
	// A scoped legacy snapshot may omit an id, never contradict it.
	const conversation = frontend?.attention?.conversation_id;
	const refused =
		missing ||
		status === "unavailable" ||
		(live &&
			((verifiedSessionId != null && verifiedSessionId !== sessionId) ||
				(frontend.session_id !== undefined &&
					frontend.session_id !== sessionId) ||
				(conversation !== undefined &&
					conversation !== `session/${sessionId}`)));
	useEffect(() => {
		if (!sessionId || !press?.callout) return;
		const state = useCanonicalSessionsStore.getState();
		// Recheck the exact gesture at commit: a navigation (including Back)
		// or a second press can replace it between render and this effect.
		if (
			state.readAckRearm !== press ||
			state.activeSessionId !== sessionId ||
			state.activeDraftKey
		)
			return;
		const { callout, ...rearm } = press;
		// openSession selects optimistically. Only the sidebar's actual route
		// write, not a retained selection behind a different page, is a visit.
		if (
			refused ||
			getCurrentPath() !== `/chat/${sessionId}` ||
			callout.authority !== radientAuthoritySnapshot(client)
		) {
			useCanonicalSessionsStore.setState({
				readAckRearm: { sessionId, revision: press.revision },
			});
			return;
		}
		if (!live) return;
		useCanonicalSessionsStore.setState({
			readAckRearm: rearm,
			visitedCallouts: mergeSidebarCallouts(
				state.visitedCallouts,
				callout.authority,
				[[sessionId, callout]],
			),
		});
	}, [sessionId, press, client, refused, live]);
}
