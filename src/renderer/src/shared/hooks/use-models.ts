/**
 * Models Hook
 *
 * This hook provides access to model providers and models data from the API.
 * It handles fetching, caching, and automatic refreshing of the data.
 *
 * This hook is gated by connectivity checks to ensure the server is online
 * and the user has internet connectivity if required by the hosting provider.
 */

import { apiConfig } from "@shared/config";
import {
	MODELS_REFRESH_INTERVAL_MS,
	useModelsStore,
} from "@shared/store/models-store";
import { useCallback, useEffect, useRef } from "react";
import { useConnectivityGate } from "./use-connectivity-gate";

type SharedAutoRefreshEntry = {
	count: number;
	intervalId: number;
};

/**
 * Shared ref-counted refresh schedule per `baseUrl`.
 *
 * Multiple mounted `useModels()` consumers (model picker, hosting picker,
 * settings, onboarding) share a single periodic refresh timer instead of each
 * component registering its own 15-minute interval and initial timeout.
 */
const sharedAutoRefresh = new Map<string, SharedAutoRefreshEntry>();

function subscribeModelsAutoRefresh(baseUrl: string): () => void {
	let entry = sharedAutoRefresh.get(baseUrl);
	if (!entry) {
		const intervalId = window.setInterval(() => {
			void useModelsStore.getState().fetchModels(baseUrl);
		}, MODELS_REFRESH_INTERVAL_MS);
		entry = { count: 0, intervalId };
		sharedAutoRefresh.set(baseUrl, entry);
	}
	entry.count += 1;

	let released = false;
	return () => {
		if (released) return;
		released = true;
		entry.count -= 1;
		if (entry.count > 0) return;
		window.clearInterval(entry.intervalId);
		if (sharedAutoRefresh.get(baseUrl) === entry) {
			sharedAutoRefresh.delete(baseUrl);
		}
	};
}

/**
 * Hook for accessing model providers and models
 *
 * @param options - Hook options
 * @param options.autoFetch - Whether to automatically fetch data on mount (default: true)
 * @returns Object containing models data and utility functions
 */
export const useModels = ({ autoFetch = true } = {}) => {
	const baseUrl = apiConfig.baseUrl;

	// Use the connectivity gate to check if we should fetch models
	// Bypass internet check for model queries as they only need local server connectivity
	const { shouldEnableQuery, getConnectivityError, hasConnectivityIssue } =
		useConnectivityGate();

	const {
		providers,
		models,
		isLoading,
		error,
		lastFetched,
		isInitialized,
		fetchModels,
		getModelsForProvider,
	} = useModelsStore();

	// Derive a primitive boolean in render so effects do not churn on the
	// unmemoized `shouldEnableQuery` function identity returned by the gate.
	const canAutoFetch =
		autoFetch && shouldEnableQuery({ bypassInternetCheck: true });

	// Fetch models on mount/enable and share one periodic refresh timer per baseUrl
	useEffect(() => {
		if (!canAutoFetch) {
			return;
		}
		void useModelsStore.getState().fetchModels(baseUrl);
		return subscribeModelsAutoRefresh(baseUrl);
	}, [canAutoFetch, baseUrl]);

	// When connectivity recovers from an issue, refresh if stale (store dedups)
	const hadConnectivityIssueRef = useRef(false);
	useEffect(() => {
		if (hasConnectivityIssue) {
			hadConnectivityIssueRef.current = true;
			return;
		}
		if (hadConnectivityIssueRef.current && canAutoFetch && isInitialized) {
			hadConnectivityIssueRef.current = false;
			void useModelsStore.getState().fetchModels(baseUrl);
		}
	}, [hasConnectivityIssue, canAutoFetch, isInitialized, baseUrl]);

	/**
	 * Force a refresh of the models data
	 */
	const refreshModels = useCallback(async () => {
		// Only refresh if server is online (bypass internet check)
		if (shouldEnableQuery({ bypassInternetCheck: true })) {
			await fetchModels(baseUrl, true);
		} else {
			// If connectivity is not available, throw an error
			const error = getConnectivityError();
			if (error) {
				throw error;
			}
		}
	}, [baseUrl, fetchModels, shouldEnableQuery, getConnectivityError]);

	/**
	 * Get a model by its ID
	 *
	 * @param modelId - ID of the model to retrieve
	 * @returns The model details or undefined if not found
	 */
	const getModelById = (modelId: string) => {
		return models.find((model) => model.id === modelId);
	};

	return {
		providers,
		models,
		isLoading,
		error,
		lastFetched,
		isInitialized,
		getModelsForProvider,
		getModelById,
		refreshModels,
	};
};
