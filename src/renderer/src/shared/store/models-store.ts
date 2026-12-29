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

type TrailingForcedRefresh = {
	promise: Promise<void>;
	resolve: () => void;
};

type InFlightModelsFetch = {
	promise: Promise<void>;
	forced: boolean;
	generation: number;
	/**
	 * Queued follow-up for `force=true` callers that arrive while a forced
	 * fetch is already on the wire (e.g. provider sign-in or `ollama pull`
	 * completing mid-flight). Bounded to at most one trailing refresh so rapid
	 * bursts never fan out into N concurrent requests, while guaranteeing that
	 * post-mutation refreshes observe fresh server state.
	 */
	trailingForced: TrailingForcedRefresh | null;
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

				const startFetch = (targetUrl: string, isForced: boolean) => {
					const generation = ++fetchGeneration;
					set({ isLoading: true, error: null });

					let settled = false;
					const entry: InFlightModelsFetch = {
						promise: Promise.resolve(),
						forced: isForced,
						generation,
						trailingForced: null,
					};

					const flight = (async () => {
						try {
							const client = createLocalOperatorClient(targetUrl);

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
							settled = true;
							const isCurrent =
								inFlightFetches.get(targetUrl)?.generation === generation;
							if (isCurrent) {
								inFlightFetches.delete(targetUrl);
							}
							const trailing = entry.trailingForced;
							if (trailing) {
								entry.trailingForced = null;
								if (isCurrent && generation === fetchGeneration) {
									void startFetch(targetUrl, true).finally(() => {
										trailing.resolve();
									});
								} else {
									trailing.resolve();
								}
							}
						}
					})();

					entry.promise = flight;
					// Guard against a synchronous throw before the first `await` running
					// `finally` before we register `entry` (which would otherwise wedge
					// a settled entry in `inFlightFetches` until `reset()`).
					if (!settled) {
						inFlightFetches.set(targetUrl, entry);
					}

					return flight;
				};

				const existing = inFlightFetches.get(baseUrl);
				if (existing) {
					if (!force) {
						// Non-forced callers coalesce onto any active flight.
						return existing.promise;
					}
					if (existing.forced) {
						// A forced caller arriving mid-flight may follow a mutation (e.g.
						// provider sign-in or `ollama pull`) that the active flight missed.
						// Queue at most one trailing forced fetch and share its promise
						// across any additional forced callers that arrive before it runs.
						if (!existing.trailingForced) {
							let resolveTrailing: () => void = () => {};
							const promise = new Promise<void>((resolve) => {
								resolveTrailing = resolve;
							});
							existing.trailingForced = {
								promise,
								resolve: resolveTrailing,
							};
						}
						return existing.trailingForced.promise;
					}
					// Supersede a stale non-forced flight immediately so the forced
					// refresh is not delayed or overwritten by it.
				}

				return startFetch(baseUrl, force);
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
				for (const entry of inFlightFetches.values()) {
					if (entry.trailingForced) {
						const trailing = entry.trailingForced;
						entry.trailingForced = null;
						trailing.resolve();
					}
				}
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
