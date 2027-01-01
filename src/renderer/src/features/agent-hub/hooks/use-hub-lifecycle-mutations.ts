import {
	type HubFamily,
	type HubLifecycleScope,
	archiveHubItem,
	deleteHubItem,
	restoreHubItem,
	rollbackHubItem,
} from "@shared/api/radient/hub-lifecycle-api";
import {
	type QueryClient,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { hubLifecycleInvalidationPrefixes } from "../hub-lifecycle";

export { hubLifecycleInvalidationPrefixes };

export const invalidateHubLifecycleCaches = (
	queryClient: QueryClient,
	family: HubFamily,
) =>
	Promise.all(
		hubLifecycleInvalidationPrefixes(family).map((queryKey) =>
			queryClient.invalidateQueries({ queryKey }),
		),
	);

type LifecycleVariables = {
	family: HubFamily;
	scope: HubLifecycleScope;
	itemId: string;
	ifMatch?: string;
};

export const useArchiveHubItem = () => {
	const queryClient = useQueryClient();
	return useMutation<unknown, Error, LifecycleVariables>({
		mutationFn: (variables) =>
			archiveHubItem(
				variables.family,
				variables.scope,
				variables.itemId,
				variables.ifMatch,
			),
		onSuccess: (_data, variables) =>
			invalidateHubLifecycleCaches(queryClient, variables.family),
	});
};

export const useRestoreHubItem = () => {
	const queryClient = useQueryClient();
	return useMutation<unknown, Error, LifecycleVariables>({
		mutationFn: (variables) =>
			restoreHubItem(
				variables.family,
				variables.scope,
				variables.itemId,
				variables.ifMatch,
			),
		onSuccess: (_data, variables) =>
			invalidateHubLifecycleCaches(queryClient, variables.family),
	});
};

export const usePermanentDeleteHubItem = () => {
	const queryClient = useQueryClient();
	return useMutation<unknown, Error, LifecycleVariables>({
		mutationFn: (variables) =>
			deleteHubItem(variables.family, variables.scope, variables.itemId),
		onSuccess: (_data, variables) =>
			invalidateHubLifecycleCaches(queryClient, variables.family),
	});
};

type RollbackVariables = LifecycleVariables & {
	contentRevision: number;
	ifMatch: string;
};

export const useRollbackHubItem = () => {
	const queryClient = useQueryClient();
	return useMutation<unknown, Error, RollbackVariables>({
		mutationFn: (variables) =>
			rollbackHubItem(variables.family, variables.scope, variables.itemId, {
				contentRevision: variables.contentRevision,
				ifMatch: variables.ifMatch,
			}),
		onSuccess: (_data, variables) =>
			invalidateHubLifecycleCaches(queryClient, variables.family),
	});
};
