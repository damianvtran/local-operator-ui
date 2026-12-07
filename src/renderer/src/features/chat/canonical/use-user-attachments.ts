/**
 * The conversation's user attachments: backend inventory merged with live rows.
 *
 * OWNED ONCE, by the chat (like `useSessionFiles`), and handed to the canvas so
 * the rail count, the Files segment count and the Attachments section cannot
 * disagree. A canvas rendered without a chat (stories) runs its own copy with
 * no records.
 *
 * WHEN IT RE-READS. On mount, on a settled turn (`revisionHint`), and when the
 * loaded rows gain an attachment: the live row paints at once from the records
 * (requirement: a new send appears without reload), and the re-read then adds
 * the facts only the backend has (digest, origin/retained-copy existence).
 * And ONCE more when a sent message's echo turns durable (review R7-3): the
 * read the echo triggered can land before the journal holds the row, and a
 * just-sent file stays withheld (QA R6 Q3b) until the next read - which was
 * the end of the turn, possibly a long one. One read per transition, no poll.
 *
 * CAPABILITY ABSENT is the only door to loaded-row aggregation, and that view
 * says `complete: false` - never an empty "nothing attached" claim. A capable
 * backend's error is reported as an error, not silently replaced.
 */
import { desktopRequest } from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TranscriptRecord } from "./transcript-reducer";
import {
	type UserAttachmentsListing,
	type UserAttachmentsView,
	attachmentsFromRecords,
	mergeUserAttachments,
} from "./user-attachments";

// Kept local so minimal test stubs of `desktop-api` only need `desktopRequest`.
const isAbortError = (error: unknown): boolean =>
	typeof error === "object" &&
	error !== null &&
	(error as { name?: unknown }).name === "AbortError";

export type UserAttachmentsState = UserAttachmentsView & {
	state: "loading" | "ready" | "error";
	/** The backend can materialise a retained copy (`session_attachments`). */
	capable: boolean;
	/** Retry a failed or stale inventory without remounting the canvas. */
	retry: () => void;
};

export const USER_ATTACHMENTS_CACHE_MAX = 8;
const userAttachmentsCache = new Map<string, UserAttachmentsListing>();

function writeCachedUserAttachments(
	key: string,
	value: UserAttachmentsListing,
): void {
	userAttachmentsCache.delete(key);
	userAttachmentsCache.set(key, value);
	while (userAttachmentsCache.size > USER_ATTACHMENTS_CACHE_MAX) {
		const oldest = userAttachmentsCache.keys().next().value;
		if (oldest === undefined) break;
		userAttachmentsCache.delete(oldest);
	}
}

export function __resetUserAttachmentsCache(): void {
	userAttachmentsCache.clear();
}

const EMPTY_LOCAL_ATTACHMENTS: ReturnType<typeof attachmentsFromRecords> = [];
const EMPTY_ECHO_DURABLE = { echoIds: "", durableIds: "" };
const EMPTY_RECORDS: readonly TranscriptRecord[] = [];

export function useUserAttachments(
	sessionId: string | undefined,
	records: readonly TranscriptRecord[] | null | undefined,
	revisionHint = 0,
	/** `false` for a canvas whose chat already owns the inventory (no second read). */
	enabled = true,
	/**
	 * Optional gate extension: when `enableWhenAttached` is `true`, the hook
	 * scans `records` once internally and enables the backend inventory read when
	 * `enabled` (e.g. `isCanvasOpen`) OR `local.length > 0`, so callers do not
	 * run a duplicate `attachmentsFromRecords` scan before invoking this hook.
	 */
	options?: { enableWhenAttached?: boolean },
): UserAttachmentsState {
	const capabilities = useDesktopCapabilities();
	const known = capabilities.data !== undefined;
	const capable = desktopFeatureEnabled(
		capabilities.data,
		"session_attachments",
	);
	const enableWhenAttached = options?.enableWhenAttached === true;
	const shouldScan = enabled || enableWhenAttached;
	/*
	 * Records change on every streaming delta; the attachment part of them almost
	 * never does. A signature of just that part keeps the merge (and every
	 * consumer's memo) from recomputing per token.
	 */
	const local = useMemo(
		() =>
			shouldScan ? attachmentsFromRecords(records) : EMPTY_LOCAL_ATTACHMENTS,
		[shouldScan, records],
	);
	const effectiveEnabled = enabled || (enableWhenAttached && local.length > 0);
	const signature = useMemo(
		() =>
			local.length === 0
				? ""
				: local.map((item) => `${item.key}:${item.digest ?? ""}`).join("|"),
		[local],
	);
	const sourceKey = `${sessionId ?? "draft"}:${capable}`;
	const [listing, setListing] = useState<{
		key: string;
		value: UserAttachmentsListing | null;
		state: UserAttachmentsState["state"];
	}>(() => {
		const cached = userAttachmentsCache.get(sourceKey);
		return cached
			? { key: sourceKey, value: cached, state: "ready" }
			: { key: "", value: null, state: "loading" };
	});
	const [retryCount, setRetryCount] = useState(0);
	/*
	 * ECHO -> DURABLE (review R7-3). The echo's record and its durable twin
	 * share id and digest, so `signature` does not move when the journal row
	 * lands; the transition is read from the record's own `local` /
	 * `provisional` flags instead (both clear only on the owner-stamped row).
	 * `\n`-joined ids of the messages that carry an attachment, per state.
	 */
	const { echoIds, durableIds } = useMemo(() => {
		if (!shouldScan || local.length === 0) return EMPTY_ECHO_DURABLE;
		const attached = new Set(local.map((item) => item.messageId));
		const echo: string[] = [];
		const durable: string[] = [];
		for (const record of records ?? []) {
			if (record.kind !== "user" || !attached.has(record.id)) continue;
			(record.local || record.provisional ? echo : durable).push(record.id);
		}
		return { echoIds: echo.join("\n"), durableIds: durable.join("\n") };
	}, [shouldScan, records, local]);
	const [durableTick, setDurableTick] = useState(0);
	const seenEchoes = useRef<ReadonlySet<string>>(new Set());
	/*
	 * The read in flight, and the durable ids it was started with: a read that
	 * began after a row turned durable already covers it, so the transition
	 * asks for nothing more. One begun BEFORE queues exactly one trailing read
	 * rather than a concurrent second request (deduped against the in-flight).
	 */
	const inFlight = useRef<{ durable: ReadonlySet<string> } | null>(null);
	const rereadQueued = useRef(false);
	const durableNow = useRef(durableIds);
	durableNow.current = durableIds;
	/*
	 * A retry is a visible state change (UX R2 U11): the failed listing goes
	 * back to `loading` the moment it is pressed, so the banner can show the
	 * loading line and a second failure arrives as a NEW `error`, not as the
	 * same frame it replaced. The listing's value is kept; only its state moves.
	 */
	const retry = useCallback(() => {
		setListing((current) =>
			current.state === "error" ? { ...current, state: "loading" } : current,
		);
		setRetryCount((count) => count + 1);
	}, []);
	useEffect(() => {
		// Read inside so the effect re-runs on a new attachment without depending on
		// the whole records array.
		void signature;
		void revisionHint;
		void retryCount;
		void durableTick;
		if (!known || !effectiveEnabled) return;
		if (!sessionId || !capable) {
			setListing({ key: sourceKey, value: null, state: "ready" });
			return;
		}
		let live = true;
		const controller = new AbortController();
		const read = { durable: new Set(durableNow.current.split("\n")) };
		inFlight.current = read;
		// This read starts after every transition so far: it is the re-read.
		rereadQueued.current = false;
		const settle = () => {
			if (inFlight.current !== read) return;
			inFlight.current = null;
			if (!rereadQueued.current) return;
			rereadQueued.current = false;
			setDurableTick((tick) => tick + 1);
		};
		void desktopRequest(
			{ op: "sessions.userAttachments", sessionId },
			{ signal: controller.signal },
		)
			.then((response) => {
				if (!live) return;
				const body = (response.body as { result?: UserAttachmentsListing })
					?.result;
				if (response.status !== 200 || !body || !Array.isArray(body.items)) {
					userAttachmentsCache.delete(sourceKey);
					setListing({ key: sourceKey, value: null, state: "error" });
					return;
				}
				writeCachedUserAttachments(sourceKey, body);
				setListing({ key: sourceKey, value: body, state: "ready" });
			})
			.catch((error) => {
				if (!live || isAbortError(error)) return;
				userAttachmentsCache.delete(sourceKey);
				setListing({ key: sourceKey, value: null, state: "error" });
			})
			// After the listing is set, so a queued re-read never cancels (via
			// this effect's cleanup) the response it follows.
			.finally(() => {
				if (live) settle();
			});
		return () => {
			live = false;
			controller.abort();
			if (inFlight.current === read) inFlight.current = null;
		};
	}, [
		known,
		effectiveEnabled,
		sessionId,
		capable,
		sourceKey,
		signature,
		revisionHint,
		retryCount,
		durableTick,
	]);
	/*
	 * Declared AFTER the read effect: when the same commit both moved
	 * `signature` and settled an echo, the read that commit started is already
	 * recorded and covers the transition, so no second read is asked for.
	 */
	useEffect(() => {
		const was = seenEchoes.current;
		seenEchoes.current = new Set(echoIds ? echoIds.split("\n") : []);
		if (!was.size) return;
		const settled = durableIds.split("\n").filter((id) => id && was.has(id));
		// Nothing to re-read where no listing is read at all.
		if (
			!settled.length ||
			!known ||
			!effectiveEnabled ||
			!sessionId ||
			!capable
		)
			return;
		const reading = inFlight.current;
		if (reading) {
			if (!settled.every((id) => reading.durable.has(id)))
				rereadQueued.current = true;
			return;
		}
		setDurableTick((tick) => tick + 1);
	}, [echoIds, durableIds, known, effectiveEnabled, sessionId, capable]);
	// A previous session's listing never paints under the new one.
	const cachedListing = userAttachmentsCache.get(sourceKey);
	const owned =
		listing.key === sourceKey
			? listing
			: cachedListing
				? { key: sourceKey, value: cachedListing, state: "ready" as const }
				: null;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `signature` stands for `records`' attachment content.
	const view = useMemo(
		() =>
			mergeUserAttachments(
				owned?.value ?? null,
				shouldScan ? records : EMPTY_RECORDS,
				/*
				 * A capable backend judges every row, so until its listing has,
				 * nothing is allowed (QA R6 Q3). While the capability answer is
				 * still in flight the backend MAY be one, and the sent-file card's
				 * origin-path actions do not wait on the capability, so that window
				 * is withheld too. An older backend (answered, no capability), a
				 * failed capabilities read and a document with no query client
				 * (not fetching) keep the capability-only rule.
				 */
				capable || capabilities.isLoading,
			),
		[owned?.value, shouldScan, signature, capable, capabilities.isLoading],
	);
	return {
		...view,
		state: !known ? "loading" : (owned?.state ?? "loading"),
		capable,
		retry,
	};
}

/**
 * Copy one attachment's retained bytes to a real, named scratchpad file and
 * answer its path. The ONE door every surface uses for open/reveal/copy-path on
 * an attachment that has no live origin (a pasted screenshot, a moved file).
 */
export async function materialiseUserAttachment(
	sessionId: string,
	digest: string,
): Promise<string> {
	const response = await desktopRequest({
		op: "sessions.userAttachments.materialise",
		sessionId,
		digest,
	});
	const path = (response.body as { result?: { path?: string } })?.result?.path;
	if (response.status !== 200 || !path)
		throw new Error(`materialise failed: ${response.status}`);
	return path;
}
