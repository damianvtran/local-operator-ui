import { desktopResult } from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import {
	credentialsQueryKey,
	useCredentials,
} from "@shared/hooks/use-credentials";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { z } from "zod";
import type { DesktopControlResult } from "../../../../../shared/desktop-control-contract";
import {
	type SearchProviderControl,
	searchProviderId,
} from "../../../../../shared/search-providers";
import {
	SEARCH_CREDENTIALS,
	type SearchCredential,
} from "./credential-manifest";
import { INTEGRATIONS_POLL_MS } from "./integrations/integration-model";

const catalogKey = ["search-providers"];

/** The service may report a stored SerpApi alias, never an arbitrary PATCH target. */
export const searchKeyMatches = (credential: SearchCredential, key: string) =>
	credential.key === key ||
	(credential.providerId === "serpapi" && key === "SERPAPI_API_KEY");

const operation = z
	.object({
		id: z.string().regex(/^[a-f0-9]{32}$/),
		name: searchProviderId,
		action: z.enum(["login", "logout"]),
		status: z.enum(["running", "complete", "cancelled", "failed"]),
		created_at: z.number(),
		credential_removed: z.boolean(),
		browser_opened: z.boolean().nullish(),
		authorization_url: z.string().nullish(),
	})
	.transform((op) => {
		// This URL is a short-lived browser handoff, not a durable part of the account.
		const url =
			op.authorization_url && URL.canParse(op.authorization_url)
				? new URL(op.authorization_url)
				: null;
		return {
			...op,
			authorization_url:
				op.status === "running" &&
				url?.protocol === "https:" &&
				!url.username &&
				!url.password
					? url.href
					: null,
		};
	});

const searchCatalog = z.object({
	providers: z
		.array(
			z.object({
				id: searchProviderId,
				key_name: z.string(),
				key_stored: z.boolean(),
				key_from_env: z.boolean(),
				oauth_supported: z.boolean(),
				oauth_signed_in: z.boolean(),
			}),
		)
		.refine((rows) =>
			SEARCH_CREDENTIALS.every((credential) => {
				const matches = rows.filter((row) => row.id === credential.providerId);
				return (
					matches.length === 1 &&
					searchKeyMatches(credential, matches[0].key_name)
				);
			}),
		),
	operations: z.array(operation),
	operation: operation.nullish(),
});
export type SearchCatalog = z.infer<typeof searchCatalog>;

export async function readSearchCatalog(control?: SearchProviderControl) {
	const result = await desktopResult<DesktopControlResult<unknown>>(
		control
			? { op: "searchProviders.control", control }
			: { op: "searchProviders.list" },
	);
	const {
		providers,
		operations,
		operation: current,
	} = searchCatalog.parse(result.data);
	// POST can replace a stale running record (including its handoff URL).
	// GET returns history oldest first; neither its position nor the provider
	// targeted by the last POST determines another row's current outcome.
	const history = current
		? [...operations.filter((op) => op.id !== current.id), current]
		: operations;
	const latest = new Map<string, z.infer<typeof operation>>();
	for (const op of history) {
		const previous = latest.get(op.name);
		if (!previous || op.created_at >= previous.created_at)
			latest.set(op.name, op);
	}
	return { providers, operations: [...latest.values()] };
}

const runningGrant = (catalog?: SearchCatalog) =>
	catalog?.operations.find((op) => op.status === "running");

export function useSearchProviders(active: boolean) {
	const capabilities = useDesktopCapabilities();
	const enabled = desktopFeatureEnabled(capabilities.data, "search_providers");
	const credentials = useCredentials();
	const client = useQueryClient();
	const [pending, setPending] = useState(false);
	const controlLock = useRef(false);
	const catalog = useQuery({
		queryKey: catalogKey,
		enabled: active && enabled && !pending,
		gcTime: 0,
		// Another client can finish or revoke a grant between Settings visits.
		staleTime: 0,
		retry: false,
		queryFn: () => {
			// A missing/expired operation should not strand Retry on its old ID.
			const previous = client.getQueryState<SearchCatalog>(catalogKey);
			const running =
				previous?.status === "success" && runningGrant(previous.data);
			return readSearchCatalog(
				running ? { action: "status", operation_id: running.id } : undefined,
			);
		},
		refetchInterval: (query) =>
			!query.state.error && runningGrant(query.state.data)
				? INTEGRATIONS_POLL_MS
				: false,
	});

	// Operations return a complete snapshot. A read started before a write must
	// not win a race and restore the signed-out (or pre-removal) document.
	async function control(request: SearchProviderControl) {
		// The host has one OAuth slot. Check the cache as well as the rendered
		// buttons: a second event can arrive before the observer repaints.
		if (controlLock.current) return false;
		if (
			(request.action === "login" || request.action === "logout") &&
			runningGrant(client.getQueryData<SearchCatalog>(catalogKey))
		)
			return false;
		controlLock.current = true;
		setPending(true);
		try {
			await client.cancelQueries({ queryKey: catalogKey });
			const next = await readSearchCatalog(request);
			client.setQueryData(catalogKey, next);
			if (request.action === "remove_key") {
				await client.invalidateQueries({ queryKey: credentialsQueryKey });
			}
			return true;
		} finally {
			controlLock.current = false;
			setPending(false);
		}
	}

	const keys = credentials.isError ? undefined : credentials.data?.keys;
	const data = enabled && !catalog.isError ? catalog.data : undefined;
	return {
		data,
		keys,
		control,
		pending,
		grantRunning: Boolean(runningGrant(data)),
		accountError: enabled && catalog.isError,
		keyError:
			!data &&
			(credentials.isError || (!keys && credentials.fetchStatus === "idle")),
		retryAccounts: () => catalog.refetch(),
		retryKeys: () => credentials.refetch(),
		refresh: async () => {
			if (enabled) await client.invalidateQueries({ queryKey: catalogKey });
		},
	};
}
