import type { QueryClient } from "@tanstack/react-query";
import type { DesktopCapabilities } from "../../shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	desktopKeys,
} from "../../shared/api/local-operator/desktop-hooks";
import { useCanonicalSessionsStore } from "../../shared/store/canonical-sessions-store";

/**
 * Start the first head in the capabilities answer's own turn. Waiting for the
 * resulting React commit puts it behind the restored pane and the rest of the
 * shell's newly enabled reads. Observe only this mount's pending negotiation;
 * cached answers and later refreshes stay on the ordinary sidebar path.
 */
export function onCatalogueNegotiated(
	client: QueryClient,
	started: () => void,
) {
	const cache = client.getQueryCache();
	const negotiation = cache.find<DesktopCapabilities>({
		queryKey: desktopKeys.capabilities,
	});
	if (!negotiation || negotiation.state.status !== "pending") return;
	const stop = cache.subscribe((event) => {
		if (event.type !== "updated" || event.query !== negotiation) return;
		if (event.action.type !== "success") return;
		stop();
		const caps = negotiation.state.data;
		if (!desktopFeatureEnabled(caps, "session_catalogue", 2)) return;
		const store = useCanonicalSessionsStore.getState();
		if (store.head.at || store.loading) return;

		// Publish the same options together, before any pane can default to a
		// legacy 500-row scan or join an incorrectly sorted/filtered first page.
		const pageable = desktopFeatureEnabled(caps, "session_catalogue_page");
		useCanonicalSessionsStore.setState({
			cataloguePageable: pageable,
			catalogueActivityHead: desktopFeatureEnabled(
				caps,
				"session_catalogue_sort",
			),
			temporaryChats: desktopFeatureEnabled(caps, "temporary_chats"),
		});
		started();
		void store.fetchSessions(undefined, pageable, "ensure");
	});
	return stop;
}
