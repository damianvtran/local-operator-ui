/**
 * Hook for checking connectivity status
 *
 * This hook checks:
 * 1. If the server is online (via health check)
 * 2. If the user is connected to the internet (when hosting provider is not "Ollama")
 */

import { HealthApi } from "@shared/api/local-operator/health-api";
import { apiConfig, setDiscoveredBackendUrl } from "@shared/config";
import {
	type QueryClient,
	type QueryFunctionContext,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import { isServerReachable } from "../../../../shared/backend-status";
import type {
	DaemonPairingCause,
	DaemonStatusSnapshot,
} from "../../../../shared/backend-status";
import { useConfig } from "./use-config";

/**
 * Query key for server health check
 */
export const serverHealthQueryKey = ["server-health"];

/**
 * What the renderer knows about the server: the boolean every consumer gates on,
 * plus the snapshot it was derived from.
 *
 * The snapshot is carried rather than reduced to the boolean because the copy is
 * state-specific: `detached`, `wedged` and "reconnecting" need three different
 * sentences, and a surface given only `false` renders all three as "the server is
 * offline" - the sentence this change exists to remove.
 */
export type ServerHealthSignal = {
	online: boolean;
	snapshot: DaemonStatusSnapshot | null;
};

/**
 * Query key for internet connectivity check
 */
export const internetConnectivityQueryKey = ["internet-connectivity"];

/**
 * Hook for checking if the server is online
 *
 * The answer comes from the MAIN process (`window.api.backend`), not from a
 * fetch made here. The renderer used to read `/health` itself, from the
 * packaged app's `file://` document, which made a CORS decision - and, on a
 * claimed daemon, the origin allowlist - into a liveness signal: a change in
 * the backend's origin handling reported a healthy server as down, which is the
 * failure the daemon-discovery change exists to remove. Main sends no Origin
 * and holds the bearer, and it is the only process that knows whether the
 * daemon it attached to is still the daemon it attached to.
 *
 * A push subscription invalidates this query, so a state change is reflected
 * immediately instead of at the next poll; the interval stays as the safety net.
 *
 * The direct probe is kept as the FALLBACK for hosts with no desktop bridge
 * (Storybook, the browser dev server). It is a weaker answer - it cannot tell a
 * gated route from a dead server - and it is only reachable where there is no
 * main process to ask.
 *
 * @param refetchInterval - Interval in milliseconds to refetch health status (default: 5000 - 5 seconds)
 * @returns Query result with server health status
 */
/*
 * Module scope so every observer of `serverHealthQueryKey` carries the SAME
 * query function: TanStack runs a query with the options of whichever observer
 * set them last, so a passive observer with a stub would be a stub that could
 * answer a real refetch (`useServerOffline`).
 */
const readServerHealth = async ({
	client,
	signal,
}: QueryFunctionContext): Promise<ServerHealthSignal> => {
	const bridge = window.api?.backend;
	if (bridge) {
		// IPC replies can trail a status push, even in the same millisecond.
		// Never roll the cache or the discovered address back over that push.
		const revision =
			client.getQueryState(serverHealthQueryKey)?.dataUpdateCount;
		const snapshot = await bridge.getStatus();
		const current =
			client.getQueryState<ServerHealthSignal>(serverHealthQueryKey);
		if (current?.data && current.dataUpdateCount !== revision)
			return current.data;
		if (!signal.aborted) setDiscoveredBackendUrl(snapshot.url);
		// `degraded` is still a connection: one or two missed probes on a
		// daemon that is there. Only `detached` and `wedged` are not.
		return { online: isServerReachable(snapshot.state), snapshot };
	}
	try {
		await HealthApi.healthCheck(apiConfig.baseUrl);
		return { online: true, snapshot: null }; // Server is online
	} catch (_error) {
		return { online: false, snapshot: null }; // Server is offline
	}
};

type StatusSubscriptionEntry = {
	count: number;
	unsubscribe: () => void;
};

// Share ONE `window.api.backend.onStatusChange` listener per (subscribe, queryClient)
// pair and write the pushed snapshot directly into the TanStack Query cache so N
// mounted observers do not trigger N `invalidateQueries` IPC round trips on every
// status transition.
const sharedStatusSubscriptions = new WeakMap<
	QueryClient,
	Map<
		(listener: (snapshot: DaemonStatusSnapshot) => void) => () => void,
		StatusSubscriptionEntry
	>
>();

function acquireStatusSubscription(
	queryClient: QueryClient,
	subscribe: (listener: (snapshot: DaemonStatusSnapshot) => void) => () => void,
): () => void {
	let bySubscribe = sharedStatusSubscriptions.get(queryClient);
	if (!bySubscribe) {
		bySubscribe = new Map();
		sharedStatusSubscriptions.set(queryClient, bySubscribe);
	}
	let entry = bySubscribe.get(subscribe);
	if (!entry) {
		const unsubscribe = subscribe((snapshot) => {
			// Keep every direct renderer client on the daemon main is attached to:
			// discovery may have moved the app off the configured origin (that is
			// the point), and a renderer still dialling the old port would be a
			// second client of a second server.
			setDiscoveredBackendUrl(snapshot.url);
			queryClient.setQueryData<ServerHealthSignal>(serverHealthQueryKey, {
				online: isServerReachable(snapshot.state),
				snapshot,
			});
		});
		entry = { count: 0, unsubscribe };
		bySubscribe.set(subscribe, entry);
	}
	entry.count += 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		entry.count -= 1;
		if (entry.count <= 0) {
			entry.unsubscribe();
			bySubscribe.delete(subscribe);
		}
	};
}

export const useServerHealth = (refetchInterval = 5000) => {
	const queryClient = useQueryClient();

	useEffect(() => {
		const subscribe = window.api?.backend?.onStatusChange;
		if (!subscribe) return;
		return acquireStatusSubscription(queryClient, subscribe);
	}, [queryClient]);

	return useQuery({
		queryKey: serverHealthQueryKey,
		queryFn: readServerHealth,
		// Refetch at specified interval
		refetchInterval,
		refetchIntervalInBackground: false,
		// Don't retry on failure as this is expected when server is down
		retry: false,
		// Always refetch on window focus to get latest status
		refetchOnWindowFocus: true,
		// Use placeholderData instead of keepPreviousData (which is deprecated)
		placeholderData: (previousData) => previousData,
	});
};

/**
 * Read server health NOW, through the shared cache entry, and return it.
 *
 * For a press that must state its own result (the composer's and the failed
 * row's Reconnect). `useConnectivityStatus().refetchServerStatus` would answer
 * the same question, but mounting that hook subscribes the caller to the 5 s
 * poll's fresh snapshot object and the config and internet queries beside it,
 * so every line that only needs the press re-rendered on every poll (agent
 * review round 1, M5). `fetchQuery` writes the answer into the same key, so
 * the strip and `useServerOffline` see it too.
 */
export const readServerHealthNow = (
	queryClient: QueryClient,
): Promise<ServerHealthSignal> =>
	queryClient.fetchQuery({
		queryKey: serverHealthQueryKey,
		queryFn: readServerHealth,
		staleTime: 0,
	});

/**
 * Passive observer of `serverHealthQueryKey` with a narrow `select` projector so
 * callers only re-render when their derived slice actually changes (not on every
 * 5 s poll's fresh snapshot object identity).
 */
export const useServerHealthSelector = <T>(
	select: (signal: ServerHealthSignal | undefined) => T,
): T | undefined =>
	useQuery({
		queryKey: serverHealthQueryKey,
		queryFn: readServerHealth,
		enabled: false,
		select,
	}).data;

const selectServerOffline = (signal: ServerHealthSignal | undefined): boolean =>
	signal?.online === false;

const selectServerUpdating = (
	signal: ServerHealthSignal | undefined,
): boolean => signal?.snapshot?.updating === true;

const selectServerPairingCause = (
	signal: ServerHealthSignal | undefined,
): DaemonPairingCause | null => signal?.snapshot?.pairing?.cause ?? null;

/**
 * Whether the background service has ANSWERED that it is offline, as one boolean.
 *
 * WHY NOT `useServerHealth()` AT THE CALL SITE: the chat page and the composer
 * are the two largest render trees in the app, and the health query's data is
 * a fresh snapshot object on every 5 s poll, so reading it there would commit
 * the whole page on every poll. This is a passive observer of the same key
 * (`enabled: false`: it never fetches; `ChatStatusStrip`'s `useServerHealth`
 * owns the polling) with a `select`, so its owner re-renders only when the
 * answer flips. No reading yet is `false`: an unanswered probe is not an
 * outage, the same default `useConnectivityStatus` takes.
 */
export const useServerOffline = (): boolean =>
	useServerHealthSelector(selectServerOffline) === true;

/** Whether main's server-update window is open, as one boolean. */
export const useServerUpdating = (): boolean =>
	useServerHealthSelector(selectServerUpdating) === true;

/** The current daemon pairing cause (`null` when paired or not yet answered). */
export const useServerPairingCause = (): DaemonPairingCause | null =>
	useServerHealthSelector(selectServerPairingCause) ?? null;

/**
 * Hook for checking if the user is connected to the internet
 *
 * Uses the browser's navigator.onLine property and online/offline events
 * to determine internet connectivity status. Driven purely by browser events
 * and window focus (no 5 s timer poll).
 *
 * @param _refetchInterval - Kept for call-site compatibility; polling is disabled
 * @returns Query result with internet connectivity status
 */
export const useInternetConnectivity = (_refetchInterval?: number) => {
	const queryClient = useQueryClient();

	useEffect(() => {
		const handleOnline = () => {
			queryClient.setQueryData(internetConnectivityQueryKey, navigator.onLine);
		};

		const handleOffline = () => {
			queryClient.setQueryData(internetConnectivityQueryKey, false);
		};

		window.addEventListener("online", handleOnline);
		window.addEventListener("offline", handleOffline);

		return () => {
			window.removeEventListener("online", handleOnline);
			window.removeEventListener("offline", handleOffline);
		};
	}, [queryClient]);

	return useQuery({
		queryKey: internetConnectivityQueryKey,
		queryFn: async () => navigator.onLine,
		initialData: () => navigator.onLine,
		// Event-driven via `online`/`offline` listeners and `refetchOnWindowFocus`;
		// polling `navigator.onLine` every 5 s woke React trees without adding signal.
		refetchInterval: false,
		retry: false,
		refetchOnWindowFocus: true,
		placeholderData: (previousData) => previousData,
	});
};

/**
 * Hook for checking overall connectivity status
 *
 * @param serverRefetchInterval - Interval for server health check (default: 5000 - 5 seconds)
 * @returns Object with connectivity status information
 */
export const useConnectivityStatus = (serverRefetchInterval = 5000) => {
	// Get server health status
	const {
		data: serverHealth,
		isLoading: isServerStatusLoading,
		refetch: refetchServerStatus,
	} = useServerHealth(serverRefetchInterval);
	// Default to true to avoid false positives on initial load.
	const isServerOnline = serverHealth?.online ?? true;
	// Null on a host with no desktop bridge, and while the first answer is in
	// flight: the banner then falls back to the sentence for "no bridge to ask".
	const serverSnapshot = serverHealth?.snapshot ?? null;

	// Get config to check hosting provider
	const { data: config, isLoading: isConfigLoading } = useConfig();

	// Get hosting provider from config
	const hostingProvider = config?.values.hosting || "";

	// Only check internet connectivity if hosting provider is not "Ollama"
	const shouldCheckInternet = hostingProvider.toLowerCase() !== "ollama";

	// Get internet connectivity status (`useInternetConnectivity` owns the
	// `online`/`offline` listeners and writes directly into the shared query key).
	const {
		data: isOnline = true, // Default to true to avoid false positives on initial load
		isLoading: isInternetStatusLoading,
		refetch: refetchInternetStatus,
	} = useInternetConnectivity();

	// Determine if there's a connectivity issue
	// We need to check both server and internet connectivity
	// Internet connectivity is only required for certain hosting providers (not Ollama)
	const hasConnectivityIssue =
		!isServerOnline || (shouldCheckInternet && !isOnline);

	// Determine the specific issue
	const connectivityIssue = !isServerOnline
		? "server_offline"
		: shouldCheckInternet && !isOnline
			? "internet_offline"
			: null;

	return {
		isServerOnline,
		serverSnapshot,
		isOnline,
		hostingProvider,
		shouldCheckInternet,
		hasConnectivityIssue,
		connectivityIssue,
		isLoading:
			isServerStatusLoading ||
			(shouldCheckInternet && isInternetStatusLoading) ||
			isConfigLoading,
		refetchServerStatus,
		refetchInternetStatus,
	};
};
