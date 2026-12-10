/**
 * The Library's data layer: reads, writes, cached byte fetches, prefetching,
 * and chat associations over the frozen `library.*` desktop ops.
 *
 * `enabled` IS AN INPUT, not a derivation: the page owns the capability gate,
 * and a read fired before that answer arrives would 404 against an older
 * backend and paint an error the user cannot act on. Every hook here is
 * fail-closed on the same boolean.
 *
 * THE LISTING IS SERVER-FILTERED. `q`, category, origin group, status and tag
 * travel to `library.list`; the renderer never re-filters the answer, because a
 * cursor page is not the catalog and a client predicate over it would make a
 * result count describe the page rather than the query.
 *
 * SCOPED INVALIDATION: Single-asset writes (favorite, lock, rename,
 * description, chat link) patch `detail(id)` and matching rows across cached
 * list pages in place, invalidating only queries whose membership or ordering
 * actually depends on the mutated field instead of nuking `["desktop", "library"]`.
 */

import {
	retryDesktopMutation,
	retryDesktopQuery,
} from "@shared/api/local-operator/backend-error";
import { desktopResult } from "@shared/api/local-operator/desktop-api";
import { t } from "@shared/i18n";
import {
	type InfiniteData,
	type QueryClient,
	keepPreviousData,
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useState } from "react";
import type {
	DesktopLibrarianStatus,
	DesktopLibraryAsset,
	DesktopLibraryChatReceipt,
	DesktopLibraryList,
	DesktopLibraryTag,
	DesktopLibraryUpdateFields,
} from "../../../../../shared/desktop-control-contract";
import {
	type LibraryListFilters,
	NO_LIBRARY_FILTERS,
	organizedParam,
} from "../library-model";
import {
	DEFAULT_THUMBNAIL_WIDTH,
	acquireLibraryThumbnailUrl,
	fetchLibraryWaveformPeaks,
	peekLibraryContent,
	peekLibraryThumbnail,
	peekLibraryWaveform,
	requestLibraryContent,
	requestLibraryThumbnail,
	requestLibraryWaveform,
} from "./library-media-cache";

export const LIBRARY_FILTER_STORAGE_KEY = "library-filters";

/** Every library document hangs off this prefix. */
export const libraryKeys = {
	all: ["desktop", "library"] as const,
	lists: ["desktop", "library", "list"] as const,
	list: (filters: LibraryListFilters) =>
		["desktop", "library", "list", filters] as const,
	detail: (id: string) => ["desktop", "library", "detail", id] as const,
	tags: ["desktop", "library", "tags"] as const,
	librarian: ["desktop", "library", "librarian"] as const,
};

/** How many rows one page asks for. */
export const LIBRARY_PAGE_SIZE = 60;

export const LIBRARY_LIST_STALE_MS = 60_000;
export const LIBRARY_DETAIL_STALE_MS = 30_000;
export const LIBRARY_TAGS_STALE_MS = 60_000;
export const LIBRARY_LIBRARIAN_STALE_MS = 60_000;

/** Read stored Library filters so prefetching warms the exact key LibraryPage mounts. */
export function readPersistedLibraryFilters(): LibraryListFilters {
	try {
		const raw = sessionStorage.getItem(LIBRARY_FILTER_STORAGE_KEY);
		if (!raw) return NO_LIBRARY_FILTERS;
		const parsed = JSON.parse(raw) as Partial<LibraryListFilters>;
		return {
			...NO_LIBRARY_FILTERS,
			...parsed,
			scope: parsed.scope === "all" ? "all" : "final",
			q: typeof parsed.q === "string" ? parsed.q : "",
		};
	} catch {
		return NO_LIBRARY_FILTERS;
	}
}

/** The request half of `library.list`, derived from the page's filters once. */
function listRequest(filters: LibraryListFilters, cursor?: string) {
	return {
		op: "library.list" as const,
		scope: filters.scope,
		...(filters.q.trim() ? { q: filters.q.trim() } : {}),
		...(filters.category ? { category: filters.category } : {}),
		...(filters.originGroup ? { origin_group: filters.originGroup } : {}),
		...(filters.tag ? { tag: filters.tag } : {}),
		...(filters.session ? { session_id: filters.session } : {}),
		...(filters.tag ? { tag_mode: filters.tagMode } : {}),
		...(filters.highlighted ? { highlighted: true } : {}),
		...(filters.status === "favorite" ? { favorite: true } : {}),
		...(() => {
			const organized = organizedParam(filters.status);
			return organized !== undefined ? { organized } : {};
		})(),
		sort: filters.sort,
		order: filters.order,
		limit: LIBRARY_PAGE_SIZE,
		...(cursor ? { cursor } : {}),
	};
}

/**
 * The listing, cursor-paged.
 *
 * Uses `keepPreviousData` so switching category tabs, search, or filters keeps
 * the previous gallery painted until the next page lands instead of flashing
 * empty skeletons. Disables unconditional window-focus refetch for infinite
 * pages so returning to the app never triggers a multi-page reload storm.
 */
export function useLibraryAssets(
	filters: LibraryListFilters,
	enabled: boolean,
) {
	return useInfiniteQuery({
		queryKey: libraryKeys.list(filters),
		enabled,
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) =>
			desktopResult<DesktopLibraryList>(listRequest(filters, pageParam)),
		getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
		placeholderData: keepPreviousData,
		retry: retryDesktopQuery,
		refetchOnWindowFocus: false,
		/*
		 * A `building` answer is a promise the backend keeps working, so the page
		 * polls only while that state holds.
		 */
		refetchInterval: (query) =>
			query.state.data?.pages.at(-1)?.state === "building" ? 2000 : false,
		staleTime: LIBRARY_LIST_STALE_MS,
	});
}

let libraryPagePreloader: (() => void) | null = null;

/**
 * Register the lazy Library route chunk preloader from `app.tsx` so navigation
 * surfaces can warm the chunk on hover/focus without importing `library-page`.
 */
export function registerLibraryPagePreloader(preload: () => void): void {
	libraryPagePreloader = preload;
}

/** Warm the Library route chunk if registered. */
export function preloadLibraryPage(): void {
	libraryPagePreloader?.();
}

/** Warm the Library listing cache ahead of navigation (sidebar hover/focus). */
export function prefetchLibraryListing(
	client: QueryClient,
	filters: LibraryListFilters = readPersistedLibraryFilters(),
) {
	return client.prefetchInfiniteQuery({
		queryKey: libraryKeys.list(filters),
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) =>
			desktopResult<DesktopLibraryList>(listRequest(filters, pageParam)),
		staleTime: LIBRARY_LIST_STALE_MS,
	});
}

/** Warm a single asset's detail record on card hover/focus. */
export function prefetchLibraryAsset(client: QueryClient, id: string) {
	return client.prefetchQuery({
		queryKey: libraryKeys.detail(id),
		queryFn: () =>
			desktopResult<DesktopLibraryAsset>({
				op: "library.get",
				id,
			}),
		staleTime: LIBRARY_DETAIL_STALE_MS,
	});
}

/** The detail read, updated in place by scoped mutations. */
export function useLibraryAsset(id: string | null, enabled: boolean) {
	return useQuery({
		queryKey: libraryKeys.detail(id ?? ""),
		enabled: enabled && Boolean(id),
		queryFn: () =>
			desktopResult<DesktopLibraryAsset>({
				op: "library.get",
				id: id as string,
			}),
		retry: retryDesktopQuery,
		staleTime: LIBRARY_DETAIL_STALE_MS,
	});
}

/** The tag vocabulary, with each tag's count. */
export function useLibraryTags(enabled: boolean) {
	return useQuery({
		queryKey: libraryKeys.tags,
		enabled,
		queryFn: () => desktopResult<DesktopLibraryTag[]>({ op: "library.tags" }),
		retry: retryDesktopQuery,
		staleTime: LIBRARY_TAGS_STALE_MS,
	});
}

/** The Librarian's status row. */
export function useLibrarianStatus(enabled: boolean) {
	return useQuery({
		queryKey: libraryKeys.librarian,
		enabled,
		queryFn: () =>
			desktopResult<
				DesktopLibrarianStatus | { librarian: DesktopLibrarianStatus }
			>({ op: "library.librarian", action: "status" }).then((result) =>
				"librarian" in result ? result.librarian : result,
			),
		retry: retryDesktopQuery,
		staleTime: LIBRARY_LIBRARIAN_STALE_MS,
	});
}

/** Extract `LibraryListFilters` from a list query key when present. */
function filtersFromListKey(
	queryKey: readonly unknown[],
): LibraryListFilters | null {
	if (
		queryKey.length >= 4 &&
		queryKey[0] === "desktop" &&
		queryKey[1] === "library" &&
		queryKey[2] === "list" &&
		typeof queryKey[3] === "object" &&
		queryKey[3] !== null
	) {
		return queryKey[3] as LibraryListFilters;
	}
	return null;
}

/** Replace one asset row in place across all cached list pages. */
function patchAssetInLists(client: QueryClient, asset: DesktopLibraryAsset) {
	const lists = client.getQueriesData<InfiniteData<DesktopLibraryList>>({
		queryKey: libraryKeys.lists,
	});
	for (const [key, data] of lists) {
		if (!data) continue;
		let changed = false;
		const pages = data.pages.map((page) => {
			let pageChanged = false;
			const rows = page.rows.map((row) => {
				if (row.id !== asset.id) return row;
				pageChanged = true;
				return asset;
			});
			if (!pageChanged) return page;
			changed = true;
			return { ...page, rows };
		});
		if (changed) {
			client.setQueryData<InfiniteData<DesktopLibraryList>>(key, {
				...data,
				pages,
			});
		}
	}
}

/** Patch a single asset's linked chat in detail + cached list pages. */
function patchAssetChatInCache(
	client: QueryClient,
	id: string,
	chat: DesktopLibraryAsset["chat"],
) {
	const detail = client.getQueryData<DesktopLibraryAsset>(
		libraryKeys.detail(id),
	);
	if (detail) {
		client.setQueryData(libraryKeys.detail(id), { ...detail, chat });
	}
	const lists = client.getQueriesData<InfiniteData<DesktopLibraryList>>({
		queryKey: libraryKeys.lists,
	});
	for (const [key, data] of lists) {
		if (!data) continue;
		let changed = false;
		const pages = data.pages.map((page) => {
			let pageChanged = false;
			const rows = page.rows.map((row) => {
				if (row.id !== id) return row;
				pageChanged = true;
				return { ...row, chat };
			});
			if (!pageChanged) return page;
			changed = true;
			return { ...page, rows };
		});
		if (changed) {
			client.setQueryData<InfiniteData<DesktopLibraryList>>(key, {
				...data,
				pages,
			});
		}
	}
}

/** A row as it reads with a patch applied; every patched field is optional. */
function patchedAsset(
	asset: DesktopLibraryAsset,
	fields: DesktopLibraryUpdateFields,
): DesktopLibraryAsset {
	return { ...asset, ...fields };
}

/**
 * A metadata write.
 *
 * OPTIMISTIC, then a scoped patch/re-read: user edits paint immediately across
 * detail and every cached list page; on refusal we restore the snapshot and
 * re-read only the affected detail & list queries.
 */
export function useUpdateLibraryAsset() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (input: { id: string; fields: DesktopLibraryUpdateFields }) =>
			desktopResult<DesktopLibraryAsset>({
				op: "library.update",
				id: input.id,
				fields: input.fields,
			}),
		onMutate: async (input) => {
			await Promise.all([
				client.cancelQueries({ queryKey: libraryKeys.detail(input.id) }),
				client.cancelQueries({ queryKey: libraryKeys.lists }),
			]);
			const detail = client.getQueryData<DesktopLibraryAsset>(
				libraryKeys.detail(input.id),
			);
			const lists = client.getQueriesData<InfiniteData<DesktopLibraryList>>({
				queryKey: libraryKeys.lists,
			});
			if (detail) {
				client.setQueryData(
					libraryKeys.detail(input.id),
					patchedAsset(detail, input.fields),
				);
			}
			for (const [key, data] of lists) {
				if (!data) continue;
				client.setQueryData<InfiniteData<DesktopLibraryList>>(key, {
					...data,
					pages: data.pages.map((page) => ({
						...page,
						rows: page.rows.map((row) =>
							row.id === input.id ? patchedAsset(row, input.fields) : row,
						),
					})),
				});
			}
			return { detail, lists };
		},
		onSuccess: (asset, input) => {
			client.setQueryData(libraryKeys.detail(asset.id), asset);
			patchAssetInLists(client, asset);
			const tasks: Array<Promise<unknown>> = [];
			if (input.fields.archived !== undefined) {
				tasks.push(client.invalidateQueries({ queryKey: libraryKeys.lists }));
				tasks.push(
					client.invalidateQueries({ queryKey: libraryKeys.librarian }),
				);
			} else {
				const needsListCheck =
					input.fields.favorite !== undefined ||
					input.fields.name !== undefined ||
					input.fields.description !== undefined;
				if (needsListCheck) {
					tasks.push(
						client.invalidateQueries({
							queryKey: libraryKeys.lists,
							predicate: (query) => {
								const filters = filtersFromListKey(query.queryKey);
								if (!filters) return false;
								if (
									input.fields.favorite !== undefined &&
									filters.status === "favorite"
								)
									return true;
								if (
									input.fields.name !== undefined &&
									(filters.sort === "name" || Boolean(filters.q.trim()))
								)
									return true;
								if (
									input.fields.description !== undefined &&
									Boolean(filters.q.trim())
								)
									return true;
								return false;
							},
						}),
					);
				}
			}
			return tasks.length > 0 ? Promise.all(tasks) : undefined;
		},
		onError: (_error, input, context) => {
			if (context?.detail) {
				client.setQueryData(libraryKeys.detail(input.id), context.detail);
			}
			for (const [key, data] of context?.lists ?? []) {
				client.setQueryData(key, data);
			}
			void client.invalidateQueries({
				queryKey: libraryKeys.detail(input.id),
			});
			void client.invalidateQueries({ queryKey: libraryKeys.lists });
		},
		retry: retryDesktopMutation,
	});
}

/** Replace an asset's tag set. */
export function useAssignLibraryTags() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (input: { id: string; tags: string[]; primary?: string }) =>
			desktopResult<DesktopLibraryAsset>({
				op: "library.tags.assign",
				id: input.id,
				tags: input.tags,
				...(input.primary ? { primary: input.primary } : {}),
			}),
		onSuccess: (asset) => {
			client.setQueryData(libraryKeys.detail(asset.id), asset);
			patchAssetInLists(client, asset);
			return Promise.all([
				client.invalidateQueries({ queryKey: libraryKeys.tags }),
				client.invalidateQueries({ queryKey: libraryKeys.librarian }),
				client.invalidateQueries({
					queryKey: libraryKeys.lists,
					predicate: (query) => {
						const filters = filtersFromListKey(query.queryKey);
						if (!filters) return true;
						return Boolean(
							filters.tag ||
								filters.status === "unorganized" ||
								filters.q.trim(),
						);
					},
				}),
			]);
		},
		onError: (_error, input) =>
			Promise.all([
				client.invalidateQueries({ queryKey: libraryKeys.detail(input.id) }),
				client.invalidateQueries({ queryKey: libraryKeys.tags }),
			]),
		retry: retryDesktopMutation,
	});
}

/** The tag-vocabulary writes: create, rename/re-categorise, delete, merge. */
export function useLibraryTagMutations() {
	const client = useQueryClient();
	const refreshTagsAndLists = () =>
		Promise.all([
			client.invalidateQueries({ queryKey: libraryKeys.tags }),
			client.invalidateQueries({ queryKey: libraryKeys.lists }),
		]);
	const create = useMutation({
		mutationFn: (input: { name: string; category?: string }) =>
			desktopResult<DesktopLibraryTag>({
				op: "library.tags.create",
				name: input.name,
				...(input.category ? { category: input.category } : {}),
			}),
		onSuccess: () => client.invalidateQueries({ queryKey: libraryKeys.tags }),
		retry: retryDesktopMutation,
	});
	const update = useMutation({
		mutationFn: (input: { id: string; name?: string; category?: string }) =>
			desktopResult<DesktopLibraryTag>({
				op: "library.tags.update",
				id: input.id,
				...(input.name !== undefined ? { name: input.name } : {}),
				...(input.category !== undefined ? { category: input.category } : {}),
			}),
		onSuccess: refreshTagsAndLists,
		retry: retryDesktopMutation,
	});
	const remove = useMutation({
		mutationFn: (input: { id: string }) =>
			desktopResult<unknown>({ op: "library.tags.delete", id: input.id }),
		onSuccess: refreshTagsAndLists,
		retry: retryDesktopMutation,
	});
	const merge = useMutation({
		mutationFn: (input: { id: string; into: string }) =>
			desktopResult<unknown>({
				op: "library.tags.merge",
				id: input.id,
				into: input.into,
			}),
		onSuccess: refreshTagsAndLists,
		retry: retryDesktopMutation,
	});
	return { create, update, remove, merge };
}

/** Record the session a chat about this asset runs in. */
export function useLinkAssetChat() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (input: { id: string; sessionId: string }) =>
			desktopResult<DesktopLibraryChatReceipt>({
				op: "library.chat.link",
				id: input.id,
				sessionId: input.sessionId,
			}),
		onSuccess: (receipt, input) => {
			patchAssetChatInCache(client, input.id, receipt.chat);
			return client.invalidateQueries({
				queryKey: libraryKeys.detail(input.id),
			});
		},
		onError: (_error, input) =>
			client.invalidateQueries({ queryKey: libraryKeys.detail(input.id) }),
		retry: retryDesktopMutation,
	});
}

/** Clear an asset's chat association. */
export function useUnlinkAssetChat() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (input: { id: string }) =>
			desktopResult<DesktopLibraryChatReceipt>({
				op: "library.chat.clear",
				id: input.id,
			}),
		onSuccess: (_receipt, input) => {
			patchAssetChatInCache(client, input.id, null);
			return client.invalidateQueries({
				queryKey: libraryKeys.detail(input.id),
			});
		},
		retry: retryDesktopMutation,
	});
}

/** The Librarian's four controls. The answer carries the opened session id. */
export function useLibrarianControl() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (action: "open" | "pause" | "resume" | "run") =>
			desktopResult<
				DesktopLibrarianStatus | { librarian: DesktopLibrarianStatus }
			>({ op: "library.librarian", action }).then((result) =>
				"librarian" in result ? result.librarian : result,
			),
		onSuccess: (next, action) => {
			client.setQueryData(libraryKeys.librarian, next);
			const tasks: Array<Promise<unknown>> = [
				client.invalidateQueries({ queryKey: libraryKeys.librarian }),
			];
			if (action === "run") {
				tasks.push(client.invalidateQueries({ queryKey: libraryKeys.lists }));
				tasks.push(client.invalidateQueries({ queryKey: libraryKeys.tags }));
			}
			return Promise.all(tasks);
		},
		retry: retryDesktopMutation,
	});
}

/**
 * Fetch one asset's content or thumbnail bytes through the shared LRU cache.
 *
 * Returns cached bytes synchronously on first render when warm so switching
 * routes or reopening an asset never flashes blank placeholders.
 */
export function useLibraryBytes(
	assetId: string | null,
	kind: "content" | "thumbnail",
	enabled: boolean,
	/** Ask the content route for an attachment disposition (save-a-copy). */
	download = false,
) {
	const [state, setState] = useState<{
		bytes: Uint8Array | null;
		mimeType: string;
		error: string | null;
		loading: boolean;
	}>(() => {
		if (!enabled || !assetId || download) {
			return { bytes: null, mimeType: "", error: null, loading: false };
		}
		const hit =
			kind === "thumbnail"
				? peekLibraryThumbnail(assetId)
				: peekLibraryContent(assetId);
		return hit
			? {
					bytes: hit.bytes,
					mimeType: hit.mimeType,
					error: null,
					loading: false,
				}
			: { bytes: null, mimeType: "", error: null, loading: true };
	});

	useEffect(() => {
		if (!enabled || !assetId) {
			setState({ bytes: null, mimeType: "", error: null, loading: false });
			return;
		}
		if (!download) {
			const hit =
				kind === "thumbnail"
					? peekLibraryThumbnail(assetId)
					: peekLibraryContent(assetId);
			if (hit) {
				setState({
					bytes: hit.bytes,
					mimeType: hit.mimeType,
					error: null,
					loading: false,
				});
				return;
			}
		}

		const controller = new AbortController();
		setState({ bytes: null, mimeType: "", error: null, loading: true });
		const pending =
			kind === "thumbnail"
				? requestLibraryThumbnail(assetId, { signal: controller.signal })
				: requestLibraryContent(assetId, {
						download,
						signal: controller.signal,
					});

		void pending.then((response) => {
			if (controller.signal.aborted || response.kind === "aborted") return;
			if (response.kind === "ok") {
				setState({
					bytes: response.bytes,
					mimeType: response.mimeType,
					error: null,
					loading: false,
				});
				return;
			}
			setState({
				bytes: null,
				mimeType: "",
				error: response.detail || t("ui.library.errors.preview_load"),
				loading: false,
			});
		});

		return () => {
			controller.abort();
		};
	}, [assetId, kind, enabled, download]);

	return state;
}

/**
 * Resolve a ref-counted, LRU-cached Object URL for a card thumbnail.
 *
 * Route switches and scroll-backs hit the cache synchronously without creating
 * or revoking duplicate Blobs; unmounted cards abort queued requests before
 * IPC dispatch.
 */
export function useLibraryThumbnailUrl(
	assetId: string | null,
	enabled: boolean,
	width = DEFAULT_THUMBNAIL_WIDTH,
): string | null {
	const [url, setUrl] = useState<string | null>(null);

	useLayoutEffect(() => {
		if (!enabled || !assetId) {
			setUrl(null);
			return;
		}

		let releaseHandle: (() => void) | null = null;
		const cached = acquireLibraryThumbnailUrl(assetId, width);
		if (cached) {
			releaseHandle = cached.release;
			setUrl(cached.url);
			return () => {
				releaseHandle?.();
			};
		}

		setUrl(null);
		const controller = new AbortController();
		void requestLibraryThumbnail(assetId, {
			width,
			signal: controller.signal,
		}).then((response) => {
			if (controller.signal.aborted || response.kind !== "ok") return;
			const acquired = acquireLibraryThumbnailUrl(assetId, width);
			if (acquired) {
				releaseHandle = acquired.release;
				setUrl(acquired.url);
			}
		});

		return () => {
			controller.abort();
			releaseHandle?.();
		};
	}, [assetId, enabled, width]);

	return url;
}

/**
 * A Library audio asset's stored peaks, for the shared player's waveform.
 *
 * Backed by the bounded LRU cache in `library-media-cache.ts` (including 404
 * misses) and reset synchronously on asset switch before any await so a
 * preview swapping from A to B never paints A's bars under B's title.
 */
export function useLibraryWaveform(
	assetId: string | null,
	enabled = true,
): number[] | null {
	const [peaks, setPeaks] = useState<number[] | null>(() =>
		assetId ? peekLibraryWaveform(assetId) : null,
	);
	useEffect(() => {
		if (!assetId) {
			setPeaks(null);
			return;
		}
		setPeaks(peekLibraryWaveform(assetId));
		if (!enabled) return;
		let live = true;
		void requestLibraryWaveform(assetId, fetchLibraryWaveform).then((value) => {
			if (live) setPeaks(value);
		});
		return () => {
			live = false;
		};
	}, [assetId, enabled]);
	return peaks;
}

/**
 * One sidecar read. Exported so a node test can drive the exact relay call the
 * hook makes (the `fetchWaveformPeaks` convention beside `use-waveform`).
 */
export async function fetchLibraryWaveform(
	assetId: string,
): Promise<number[] | null> {
	return fetchLibraryWaveformPeaks(assetId);
}

/** Turn bytes into a revocable object URL the DOM can load. */
export function useObjectUrl(
	bytes: Uint8Array | null,
	mimeType: string,
): string | null {
	const [url, setUrl] = useState<string | null>(null);
	useEffect(() => {
		if (!bytes) {
			setUrl(null);
			return;
		}
		const blob = new Blob([bytes as BlobPart], {
			type: mimeType || "application/octet-stream",
		});
		const next = URL.createObjectURL(blob);
		setUrl(next);
		return () => URL.revokeObjectURL(next);
	}, [bytes, mimeType]);
	return url;
}
