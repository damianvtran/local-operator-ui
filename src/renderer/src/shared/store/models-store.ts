/**
 * Models Store
 *
 * This module provides a store for managing model providers and models data.
 * It handles fetching, caching, and persisting the data to localStorage.
 */

import { createLocalOperatorClient } from "@shared/api/local-operator";
import type {
	ModelDetails,
	Provider,
} from "@shared/api/local-operator/models-api";
import { create } from "zustand";
import { persist } from "zustand/middleware";

/**
 * Time interval for auto-refreshing models data (15 minutes)
 */
export const MODELS_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

type InFlightModelsFetch = {
	promise: Promise<void>;
	forced: boolean;
	generation: number;
};

/**
 * Active fetches keyed by baseUrl so simultaneous callers (e.g. multiple
 * mounted `useModels()` consumers on startup or refresh-window expiry) share
 * one `listProviders()` + `listModels()` round trip instead of firing bursts.
 */
const inFlightFetches = new Map<string, InFlightModelsFetch>();

/**
 * Monotonic fence bumped whenever a new fetch starts or `reset()` clears the
 * store, preventing stale or superseded flights from overwriting newer state.
 */
let fetchGeneration = 0;

/**
 * Models store state
 */
type ModelsState = {
	/** List of available model providers */
	providers: Provider[];
	/** List of available models */
	models: ModelDetails[];
	/** Whether the data is currently being loaded */
	isLoading: boolean;
	/** Error message if loading failed */
	error: string | null;
	/** Timestamp of the last successful data fetch */
	lastFetched: number | null;
	/** Whether the data has been initialized */
	isInitialized: boolean;
	/** Fetch model providers and models from the API */
	fetchModels: (baseUrl: string, force?: boolean) => Promise<void>;
	/** Get models for a specific provider */
	getModelsForProvider: (providerId: string) => ModelDetails[];
	/** Reset the store to its initial state */
	reset: () => void;
};

/**
 * Create the models store with persistence
 */
export const useModelsStore = create<ModelsState>()(
	persist(
		(set, get) => ({
			providers: [],
			models: [],
			isLoading: false,
			error: null,
			lastFetched: null,
			isInitialized: false,

			/**
			 * Fetch model providers and models from the API
			 *
			 * @param baseUrl - Base URL of the Local Operator API
			 * @param force - Whether to force a refresh even if the data is recent
			 */
			fetchModels: (baseUrl: string, force = false) => {
				const { lastFetched, isInitialized } = get();
				const now = Date.now();

				// Skip if data is recent and not forced
				if (
					!force &&
					isInitialized &&
					lastFetched &&
					now - lastFetched < MODELS_REFRESH_INTERVAL_MS
				) {
					return Promise.resolve();
				}

				// Coalesce concurrent callers for the same baseUrl:
				// - non-forced callers reuse any active flight (forced or non-forced);
				// - forced callers reuse an active forced flight, but start a fresh
				//   flight if only a stale non-forced fetch was running.
				const existing = inFlightFetches.get(baseUrl);
				if (existing && (!force || existing.forced)) {
					return existing.promise;
				}

				const generation = ++fetchGeneration;
				set({ isLoading: true, error: null });

				const flight = (async () => {
					try {
						const client = createLocalOperatorClient(baseUrl);

						// Fetch providers
						const providersResponse = await client.models.listProviders();
						const providers = providersResponse.result?.providers || [];

						// Fetch all models by recommended
						const modelsResponse = await client.models.listModels(
							"",
							"recommended",
							"descending",
						);
						const models = modelsResponse.result?.models || [];

						if (generation !== fetchGeneration) {
							return;
						}

						set({
							providers,
							models,
							isLoading: false,
							lastFetched: Date.now(),
							isInitialized: true,
						});
					} catch (error) {
						if (generation !== fetchGeneration) {
							return;
						}
						console.error("Failed to fetch models:", error);
						set({
							isLoading: false,
							error: error instanceof Error ? error.message : String(error),
						});
					} finally {
						if (inFlightFetches.get(baseUrl)?.generation === generation) {
							inFlightFetches.delete(baseUrl);
						}
					}
				})();

				inFlightFetches.set(baseUrl, {
					promise: flight,
					forced: force,
					generation,
				});

				return flight;
			},

			/**
			 * Get models for a specific provider
			 *
			 * @param providerId - Provider ID to filter by
			 * @returns Array of models for the specified provider
			 */
			getModelsForProvider: (providerId: string) => {
				return get().models.filter((model) => model.provider === providerId);
			},

			/**
			 * Reset the store to its initial state
			 */
			reset: () => {
				fetchGeneration += 1;
				inFlightFetches.clear();
				set({
					providers: [],
					models: [],
					isLoading: false,
					error: null,
					lastFetched: null,
					isInitialized: false,
				});
			},
		}),
		{
			name: "local-operator-models",
			partialize: (state) => ({
				providers: state.providers,
				models: state.models,
				lastFetched: state.lastFetched,
				isInitialized: state.isInitialized,
			}),
		},
	),
);
