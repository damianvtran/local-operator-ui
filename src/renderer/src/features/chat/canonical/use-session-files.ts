import { desktopRequest } from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import {
	remoteOwnedId,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	remoteFilesUnsupportedSentence,
	remoteUnsupportedSentence,
} from "./remote-files";
import {
	type SessionFile,
	type SessionFilesPage,
	mergeFilesPage,
} from "./session-files";

// Kept local rather than importing `isDesktopAbortError` from `desktop-api`
// because `scripts/session-files-hook.test.mjs` stubs `desktop-api` with only
// `desktopRequest`.
const isAbortError = (error: unknown): boolean =>
	typeof error === "object" &&
	error !== null &&
	(error as { name?: unknown }).name === "AbortError";

export type FileIndexState = {
	mode: "negotiating" | "fallback" | "index";
	state: "loading" | "building" | "ready" | "unsupported" | "error";
	rows: SessionFile[];
	total: number;
	statComplete: boolean;
	error: string | null;
	coveredBytes: number;
	totalBytes: number;
	/** Progress of the private pass; never thumbnail-producing membership. */
	loadedRows: number;
	pendingTotal: number;
};
const EMPTY: Omit<FileIndexState, "mode"> = {
	state: "loading",
	rows: [],
	total: 0,
	statComplete: true,
	error: null,
	coveredBytes: 0,
	totalBytes: 0,
	loadedRows: 0,
	pendingTotal: 0,
};

/** Bounded cross-session LRU so reopening the Files drawer paints immediately. */
export const SESSION_FILES_CACHE_MAX = 8;
const sessionFilesCache = new Map<string, Omit<FileIndexState, "mode">>();

function readCachedSessionFiles(
	key: string,
): Omit<FileIndexState, "mode"> | undefined {
	return sessionFilesCache.get(key);
}

function writeCachedSessionFiles(
	key: string,
	value: Omit<FileIndexState, "mode">,
): void {
	sessionFilesCache.delete(key);
	sessionFilesCache.set(key, value);
	while (sessionFilesCache.size > SESSION_FILES_CACHE_MAX) {
		const oldest = sessionFilesCache.keys().next().value;
		if (oldest === undefined) break;
		sessionFilesCache.delete(oldest);
	}
}

export function __resetSessionFilesCache(): void {
	sessionFilesCache.clear();
}

/**
 * One service-owned index, one cancelable pagination/backfill loop.
 *
 * The absent capability is the ONLY fallback door. A capable daemon's 404,
 * building response or remote unsupported state is not permission to scan this
 * machine's filesystem (nor to silently union old transcript mentions into the
 * authoritative list). While capability negotiation is pending, do neither.
 *
 * Requests already dispatched through IPC cannot be aborted, so cancellation is
 * an epoch fence plus interruptible delay: no old page can commit or issue its
 * next request after the view/session changes. Building-status polling is bounded to 60 passes (pagination is not a file-count cap);
 * unfinished backfill stays visible with an explicit Continue action.
 */
export function useSessionFiles(
	sessionId: string | undefined,
	enabled: boolean,
	revisionHint = 0,
) {
	const remote = useCanonicalSessionsStore((state) =>
		sessionId
			? remoteOwnedId(state.sessions, state.placementFacts, sessionId)
			: false,
	);
	const capabilities = useDesktopCapabilities();
	const known = capabilities.data !== undefined;
	const capable = desktopFeatureEnabled(capabilities.data, "session_files");
	// A remote session's index is listable only when THIS daemon proxies the
	// owner's (`features.remote_files`); otherwise today's sentence, unchanged.
	const remoteListing =
		remote &&
		capable &&
		desktopFeatureEnabled(capabilities.data, "remote_files");
	const mode: FileIndexState["mode"] = !known
		? "negotiating"
		: capable || remote
			? "index"
			: "fallback";
	// Display sorting is local; it cannot change inventory ownership or restart
	// pagination. Only a different session/authority may hide the former paths.
	const sourceKey = `${sessionId ?? "draft"}:${mode}:${remote}`;
	const [ownedSnapshot, setOwnedSnapshot] = useState<{
		key: string;
		value: Omit<FileIndexState, "mode">;
	}>(() => ({
		key: sourceKey,
		value: readCachedSessionFiles(sourceKey) ?? EMPTY,
	}));
	// Effects run after paint. This render-phase owner fence prevents even one
	// frame of the previous session's absolute paths from entering the new view.
	const snapshot =
		ownedSnapshot.key === sourceKey
			? ownedSnapshot.value
			: (readCachedSessionFiles(sourceKey) ?? EMPTY);
	const [retry, setRetry] = useState(0);
	const epoch = useRef(0);
	const refresh = useCallback(() => setRetry((value) => value + 1), []);
	useEffect(() => {
		const setSnapshot = (
			value:
				| Omit<FileIndexState, "mode">
				| ((
						previous: Omit<FileIndexState, "mode">,
				  ) => Omit<FileIndexState, "mode">),
		) => {
			setOwnedSnapshot((previous) => {
				const base =
					previous.key === sourceKey
						? previous.value
						: (readCachedSessionFiles(sourceKey) ?? EMPTY);
				const next = typeof value === "function" ? value(base) : value;
				if (next.state === "ready" && sessionId) {
					writeCachedSessionFiles(sourceKey, next);
				}
				return { key: sourceKey, value: next };
			});
		};
		// Explicit invalidation inputs, not query fields: refresh/settled turns restart
		// this inventory generation without changing the backend cursor query.
		void retry;
		void revisionHint;
		const ticket = ++epoch.current;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let wake: (() => void) | undefined;
		const live = () => epoch.current === ticket && !controller.signal.aborted;
		const delay = (ms: number) =>
			new Promise<void>((resolve) => {
				wake = resolve;
				timer = setTimeout(resolve, ms);
			});
		// An old daemon cannot give a peer index, and its transcript paths name the
		// OTHER device. Hold the unsupported state instead of probing this disk.
		if (remote && !remoteListing) {
			setSnapshot({
				...EMPTY,
				state: "unsupported",
				error: remoteFilesUnsupportedSentence(),
			});
			return;
		}
		if (!sessionId) {
			setSnapshot({ ...EMPTY, state: "ready" });
			return;
		}
		if (!enabled || mode !== "index") {
			const cached = readCachedSessionFiles(sourceKey);
			if (cached) {
				setOwnedSnapshot((previous) =>
					previous.key === sourceKey && previous.value === cached
						? previous
						: { key: sourceKey, value: cached },
				);
			}
			return;
		}
		// Same-source refresh keeps the displayed generation until a complete pass
		// can replace it. Painting EMPTY here loses focus and pins an empty list
		// when the reader is hovering while a settled turn asks for a refresh.
		setSnapshot((old) => ({ ...old, state: "loading", error: null }));
		void (async () => {
			let rows: SessionFile[] = [];
			let revision: number | null = null;
			let cursor: string | null = null;
			let resets = 0;
			const cursors = new Set<string>();
			try {
				for (let poll = 0; poll < 60 && live(); ) {
					const response = await desktopRequest(
						{
							op: "sessions.files",
							sessionId,
							scope: "family",
							sort: "recent",
							order: "desc",
							limit: 200,
							...(cursor ? { cursor } : {}),
						},
						{ signal: controller.signal },
					);
					if (!live()) return;
					if (response.status === 404 || response.status === 409) {
						setSnapshot({
							...EMPTY,
							state: "unsupported",
							error: "This session's files are not available on this device.",
						});
						return;
					}
					if (response.status < 200 || response.status >= 300)
						throw new Error(
							"The file index could not be read. Retry to reconnect.",
						);
					const page = (response.body as { result: SessionFilesPage }).result;
					if (
						!page ||
						!Array.isArray(page.rows) ||
						!["ready", "building", "unsupported"].includes(page.state)
					)
						throw new Error("The backend returned an invalid file index.");
					if (page.state === "unsupported") {
						setSnapshot({
							...EMPTY,
							state: "unsupported",
							error: remoteUnsupportedSentence(page),
						});
						return;
					}
					const reset =
						page.cursor_reset ||
						(revision !== null && revision !== page.revision);
					// A revision change matters only while consuming a cursor. Backfill
					// publishes a new revision per slice; a fresh page-one poll is an
					// expected new generation, not one of the defensive restart budget.
					if (cursor && reset && !page.cursor_reset) {
						cursor = null;
						rows = [];
						revision = null;
						cursors.clear();
						if (++resets > 4)
							throw new Error(
								"Files are changing quickly. Retry after the current turn finishes.",
							);
						continue;
					}
					rows = mergeFilesPage(rows, page, revision);
					revision = page.revision;
					const complete = page.state === "ready" && !page.next_cursor;
					// Cursor pages and backfill slices are PRIVATE assembly, including
					// the cold first pass. Painting their changing membership remounted
					// thumbnails on each page and snapped late Highlights above the list.
					// Publish progress only until one complete ready generation exists;
					// refresh keeps the former complete rows throughout that assembly.
					// Capture the array before the loop resets it: React may apply this
					// functional update after the next request/poll has already started.
					const assembledRows = rows;
					setSnapshot((previous) => ({
						state:
							page.state === "ready" && page.next_cursor
								? "loading"
								: page.state,
						rows: complete ? assembledRows : previous.rows,
						total:
							complete || !previous.rows.length ? page.total : previous.total,
						loadedRows: assembledRows.length,
						pendingTotal: page.total,
						statComplete: page.stat_complete,
						error: null,
						coveredBytes: page.scan?.covered_bytes ?? 0,
						totalBytes: page.scan?.total_bytes ?? 0,
					}));
					cursor = page.next_cursor;
					if (cursor) {
						if (page.cursor_reset) cursors.clear();
						if (cursors.has(cursor))
							throw new Error(
								"The file index repeated a page cursor. Retry to refresh it.",
							);
						cursors.add(cursor);
						continue;
					}
					if (page.state === "ready") return;
					resets = 0;
					poll++;
					cursors.clear();
					await delay(Math.min(5000, 1000 + poll * 100));
					// Re-read a building index from page one. It can grow without the
					// former partial index retaining a row now absent from the service.
					rows = [];
					revision = null;
					cursor = null;
				}
				if (live())
					setSnapshot((old) => ({
						...old,
						state: "building",
						error:
							"The index is still building. Continue loading to check progress.",
					}));
			} catch (error) {
				if (isAbortError(error) || !live()) return;
				setSnapshot((old) => ({
					...old,
					state: "error",
					error:
						error instanceof Error
							? error.message
							: "The file index could not be read.",
				}));
			}
		})();
		return () => {
			++epoch.current;
			controller.abort();
			clearTimeout(timer);
			wake?.();
		};
	}, [
		enabled,
		mode,
		sessionId,
		retry,
		revisionHint,
		remote,
		remoteListing,
		sourceKey,
	]);
	return {
		...snapshot,
		mode,
		refresh,
		// "May the list show rows", despite the name: a remote session's rows are
		// shown once the daemon lists them for us, and every row action then goes
		// through `canonical/remote-files.ts`, never this disk.
		localReadAllowed:
			(!remote || remoteListing) &&
			mode !== "negotiating" &&
			snapshot.state !== "unsupported",
		// The session lives on another device: its `cwd` and every row path are
		// the OWNER's, so the Files header never reveals them here (Q1-1).
		remote,
	};
}
