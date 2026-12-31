import { retryDesktopQuery } from "@shared/api/local-operator/backend-error";
import {
	type HubFamily,
	type HubLifecycleScope,
	type HubRevisionsResult,
	listHubRevisions,
} from "@shared/api/radient/hub-lifecycle-api";
import { useQuery } from "@tanstack/react-query";
import { HUB_REVISIONS_KEY, hubRevisionCacheKey } from "../hub-lifecycle";

export const hubRevisionKeys = {
	all: HUB_REVISIONS_KEY,
	list: hubRevisionCacheKey,
};

export const useHubRevisionsQuery = ({
	family,
	scope,
	itemId,
	enabled = true,
}: {
	family: HubFamily;
	scope: HubLifecycleScope;
	itemId: string;
	enabled?: boolean;
}) =>
	useQuery<HubRevisionsResult, Error>({
		queryKey: hubRevisionKeys.list(family, scope, itemId),
		queryFn: async () => {
			const response = await listHubRevisions(family, scope, itemId);
			if (!response?.result) {
				throw new Error("The revision list was missing from the response.");
			}
			return response.result;
		},
		enabled: enabled && !!itemId,
		retry: retryDesktopQuery,
		staleTime: 10_000,
		gcTime: 60_000,
		refetchOnWindowFocus: false,
	});
