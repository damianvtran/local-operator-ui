import { desktopEndpoint } from "../../../../../shared/desktop-contract";
import type { DesktopHistoryPage } from "../../../../../shared/desktop-session-contract";
import { journalOrderIdBatch } from "../../../../../shared/journal-order-query";
import {
	type JournalOrderRead,
	currentOrderRevision,
	isReusableComposeId,
	isUnboundNestedToolRecord,
	journalBodyOwedIds,
	journalFactsNeeded,
	journalLookupIds,
	journalOrderRead,
} from "./journal-order";
import type { TranscriptState } from "./transcript-reducer";

/**
 * The per-flight dispatch seal: for each read kind, the ids this flight has
 * already asked. The repair loop owns it and hands it to `sweep` so a caller
 * can avoid re-choosing a kind whose ids are already sealed (review round 1,
 * M1). Exported as a named type so the sweep's second parameter is explicit at
 * both ends rather than inferred.
 */
export type JournalRepairSeal = (
	kind: "authority" | "lookup" | "payload",
) => ReadonlySet<string>;

/**
 * THE BACKOFF AFTER A REFUSED FLIGHT (a repair read that THREW: the transport's
 * read deadline, a reset connection, an abort the view did not cause).
 *
 * WHY. The hook's repair effect re-runs on every transcript change, and its
 * latch only stops a SECOND flight while one is in flight. A flight that ends
 * because its read was refused left the debt owed with the latch released, so
 * the next state change - and under a slow server there is always one landing
 * while a 20 s read hangs - dispatched the same expensive order read at once.
 * Measured in the 2026-12-27 12:19 EST incident (host load ~90): refusals at
 * 12:19:23.435, 12:19:43.519 and 12:20:03.557, a clean 20.08 s cadence - each
 * attempt hung the full read deadline, and the next began the moment it failed.
 *
 * WHAT COUNTS AS A RESET. One authority (the generation/connection/boundary/
 * view-epoch key the effect already uses) holds its exponential backoff across
 * arriving `orderDemand` ticks while the backend is refusing/timing out reads:
 * under server load, live SSE frames routinely allocate fresh `orderDemand`
 * objects while a 20 s read is hanging or cooling down, and resetting wait to
 * `0 ms` on every tick turns backoff into a back-to-back 20 s timeout storm.
 * A different authority (session switch, fresh visit, fresh subscription, gap
 * boundary, or `/clear` view epoch) asks at once, and any answered flight
 * (`complete`, `waiting`, or `stale`) clears backoff immediately. On the same
 * authority, consecutive refusals double from `ORDER_REPAIR_BACKOFF_BASE_MS`
 * up to `ORDER_REPAIR_BACKOFF_MAX_MS`.
 */
export type OrderRepairBackoff = {
	/** The authority key the refused flight was dispatched under. */
	key: string;
	/** The demand object that was owed when it was refused (diagnostic only). */
	demand?: TranscriptState["orderDemand"];
	/** Consecutive refused flights on this authority. */
	failures: number;
	/** When the last refusal landed (ms epoch). */
	failedAt: number;
};

export const ORDER_REPAIR_BACKOFF_BASE_MS = 5_000;
export const ORDER_REPAIR_BACKOFF_MAX_MS = 60_000;

/** The wait after `failures` consecutive refusals; 0 before any. */
export function orderRepairBackoffMs(failures: number): number {
	if (!Number.isFinite(failures) || failures <= 0) return 0;
	const step = Math.min(Math.floor(failures) - 1, 16);
	return Math.min(
		ORDER_REPAIR_BACKOFF_MAX_MS,
		ORDER_REPAIR_BACKOFF_BASE_MS * 2 ** step,
	);
}

/**
 * How long this wake must wait before dispatching, in ms; 0 means "dispatch
 * now". Takes the clock as an argument so the decision is testable without one.
 */
export function orderRepairRetryWaitMs(input: {
	backoff: OrderRepairBackoff | null;
	key: string;
	demand?: TranscriptState["orderDemand"];
	now: number;
}): number {
	const { backoff, key, now } = input;
	if (backoff === null || backoff.key !== key) return 0;
	return Math.max(
		0,
		backoff.failedAt + orderRepairBackoffMs(backoff.failures) - now,
	);
}

/**
 * Whether a local authority reconcile can safely use `order_only=1` (`entries: []`).
 *
 * `applyJournalOrderMetadata` derives `tool:<tool_call_id> -> (sourceEntryId, seq)`
 * and `rememberJournalCalls` exclusively from `page.entries`, while `journalLookupIds`
 * omits tool records that lack a durable `sourceEntryId`. If `state.records` holds any
 * durable-capable live tool record without `sourceEntryId`, an `entries: []` answer
 * would strand it unplaced and break downstream `gapSafeCoordinates` anchor chains —
 * so disable `orderOnly` and fetch a full snapshot until every durable tool has bound.
 * Settled/cached history transcripts already carry `sourceEntryId` on tool rows and
 * keep the `< 5 ms` fast path; reusable compose slots and unbound nested `eval`
 * sub-calls have no durable journal entry of their own and do not block `orderOnly`.
 */
export function canUseOrderOnlyAuthority(state: TranscriptState): boolean {
	for (const record of state.records) {
		if (
			record.kind === "tool" &&
			!record.sourceEntryId &&
			!isReusableComposeId(record.id) &&
			!isUnboundNestedToolRecord(record, state.journalCallOwners)
		) {
			return false;
		}
	}
	return true;
}

/**
 * Size and dispatch the same request. A shorter approximation here lets the
 * endpoint drop the last IDs from every batch *after* the repair sealed them.
 */
export function journalRepairPlan(
	kind: "authority" | "lookup" | "payload",
	sessionId: string,
	inlineUiProviderLogin: boolean,
	peer: boolean,
	generation?: string,
	orderOnly = true,
) {
	const common = {
		sessionId,
		journalOrder: true,
		...(kind === "lookup" ? {} : { inlineUi: true, inlineUiProviderLogin }),
	};
	const useOrderOnly = kind === "authority" && !peer && orderOnly;
	const request =
		kind === "authority"
			? {
					...common,
					op: "sessions.get" as const,
					// Local authority reconciles without unbound durable tools only
					// consume journal-order metadata (`applyJournalOrderMetadata`), so
					// opt into the backend's coordinate-only fast path (`order_only=1`)
					// to skip building the full uncondensed transcript. Peer sessions
					// bypass `order_only` on the server anyway, so omit it there to save
					// query-budget bytes.
					...(peer
						? { peerJournalSource: true }
						: useOrderOnly
							? { orderOnly: true }
							: {}),
				}
			: {
					...common,
					op: "sessions.history" as const,
					limit: 100,
					peerJournalSource: true,
					sourceRead:
						kind === "payload" ? ("payload" as const) : ("metadata" as const),
					expectedJournalGeneration: generation,
				};
	const [path, query] = desktopEndpoint(request).path.split("?");
	return {
		kind,
		request,
		path,
		query: new URLSearchParams(query),
		orderOnly: useOrderOnly,
	};
}

/**
 * Resolve cached IDs in bounded same-source batches on the existing snapshot
 * route. A 512-ID wire limit is not a limit on the cache's ordering guarantee.
 * Missing IDs are tried once per sweep; a distinct ready fact, including a
 * generic correction, earns a fresh sweep. Each flight services at most ONE
 * additional wake; later facts remain owed for the caller's next admitted flight.
 * This bounds work under a continuously changing source without token polling.
 * Building/unsupported responses otherwise stop. Never poll on
 * tokens or guess positions for a backend that cannot attest to this source.
 *
 * THREE READ KINDS, ONE LOOP. A conversation whose subscription declared the
 * complete peer-source contract walks its debt in the order the contract
 * names it: the authoritative session GET for a sweep that owes a reconcile
 * ("an unmatched non-authoritative domain asks for ONE COALESCED AUTHORITATIVE
 * SNAPSHOT rather than switching generations"); the FACTS-ONLY lookup
 * (`source_read=metadata`) while any union id still lacks a same-domain fact;
 * and the typed PAYLOAD subset (`source_read=payload`, the fence required)
 * for ids that are placed but still owe their bodies. A local conversation
 * (or a peer opened before the catalogue placed it) keeps the single
 * authoritative read, byte-for-byte. The lookup commits are
 * non-authoritative on the other side of `commit`, so no install or demand
 * settle rides them; only the authority read settles.
 *
 * WHY THE PAYLOAD STAGE IS PART OF THIS LOOP AND NOT A SECOND ONE: body debt
 * and fact debt are the same sweep's progression, and the flight bound, the
 * per-generation attempted seal and the one-extra-wake rule all already
 * exist here. A second driver would duplicate exactly those three bounds.
 * `sweep` decides the kind AND the request set each iteration (`idsOf`), so
 * a lookup can never be asked for payload ids nor a payload for unplaced
 * ones; an answer that leaves ids budget-deferred serves ONE explicitly
 * smaller follow-up (`source_retry_ids`, "never a silent truncation") and
 * then stops until a new causal fact.
 */
export async function repairJournalOrder<T>(deps: {
	getTranscript: () => TranscriptState;
	isCurrent: () => boolean;
	read: (
		ids: string[],
		kind: "authority" | "lookup" | "payload",
		options?: { orderOnly?: boolean },
	) => Promise<T>;
	page: (response: T) => DesktopHistoryPage;
	commit: (response: T, revision: number, read: JournalOrderRead) => void;
	/** Exact fixed target/query of the existing GET lookup route. */
	lookupPath: string;
	/**
	 * The read THIS sweep will take, known before the batch is cut so the byte
	 * budget measures the request actually sent (path + every fixed query
	 * field, ids excluded). `undefined` keeps the historical single-read shape
	 * (the local lane: one authoritative GET). `none` states that a peer
	 * sweep has no dispatchable debt this iteration - never a dead read, and
	 * never the authority fallback a bare `undefined` means.
	 */
	sweep?: (
		state: TranscriptState,
		/**
		 * The ids this flight has already dispatched under each kind, so a caller
		 * honours the per-flight seal (review round 1, M1): a fact id already asked
		 * THIS flight is not offered to the lookup stage again, which lets the loop
		 * fall through to the body stage instead of ending on a kind with nothing
		 * new to dispatch.
		 */
		attempted: JournalRepairSeal,
		options?: { allowOrderOnly: boolean },
	) =>
		| {
				kind: "authority" | "lookup" | "payload" | "none";
				path: string;
				query: URLSearchParams;
				orderOnly?: boolean;
		  }
		| undefined;
}): Promise<
	| { kind: "complete"; transcript: TranscriptState }
	| { kind: "waiting" | "stale" }
> {
	/* One attempted seal per read kind: facts and bodies are separate debts. */
	const attempted = new Map<string, Set<string>>();
	const attemptedIds = (kind: string): Set<string> => {
		let set = attempted.get(kind);
		if (!set) {
			set = new Set();
			attempted.set(kind, set);
		}
		return set;
	};
	const idsOf = (state: TranscriptState, kind: string): string[] =>
		kind === "payload"
			? journalBodyOwedIds(state)
			: kind === "lookup"
				? journalFactsNeeded(state)
				: journalLookupIds(state);
	let attemptedGeneration = deps.getTranscript().journalGeneration;
	let wakeRetries = 0;
	let payloadRetries = 0;
	let orderOnlyFallbackUsed = false;
	for (;;) {
		if (!deps.isCurrent()) return { kind: "stale" };
		const before = deps.getTranscript();
		const read = journalOrderRead(before);
		const revision = read.revision;
		const shape = deps.sweep?.(before, attemptedIds, {
			allowOrderOnly: !orderOnlyFallbackUsed,
		});
		if (shape?.kind === "none") return { kind: "complete", transcript: before };
		const kind = shape?.kind ?? "authority";
		const usedOrderOnly = shape?.orderOnly === true;
		const ids = journalOrderIdBatch(
			idsOf(before, kind).filter((id) => !attemptedIds(kind).has(id)),
			shape?.path ?? deps.lookupPath,
			shape?.query ?? new URLSearchParams({ journal_order: "1" }),
		);
		const response = await deps.read(ids, kind, { orderOnly: usedOrderOnly });
		if (
			!deps.isCurrent() ||
			currentOrderRevision(deps.getTranscript()) !== revision
		)
			return { kind: "stale" };
		deps.commit(response, revision, read);
		if (!deps.isCurrent()) return { kind: "stale" };
		const latest = deps.getTranscript();
		const page = deps.page(response);
		if (
			page.journal_order_state === "ready" &&
			page.journal_generation === latest.journalGeneration
		) {
			if (page.journal_generation !== attemptedGeneration) {
				attempted.clear();
				attemptedGeneration = page.journal_generation;
			}
			for (const id of ids) attemptedIds(kind).add(id);
			if (latest.orderNeedsReconcile) {
				if (latest.orderDemand === read.demand || wakeRetries === 1)
					return { kind: "waiting" };
				wakeRetries++;
				// This response predates the new signal: its "missing" set cannot seal
				// identities the correction may now attest, even in the SAME domain.
				attempted.clear();
				continue;
			}
			if (kind === "payload") {
				/*
				 * THE OWNER'S EXPLICIT SMALLER-BATCH RETRY, once per sweep: the
				 * retry ids leave the seal so the next iteration re-asks for
				 * exactly them (never the identical full set - "never a silent
				 * truncation"). A single-id batch is not re-asked: the
				 * follow-up would be the identical request. Everything else the
				 * answer left budget-deferred stays sealed for this sweep; a
				 * new causal fact is what earns it another attempt.
				 */
				const retry = (page.source_retry_ids ?? []).filter(
					(id): id is string =>
						typeof id === "string" && id.length > 0 && id.length <= 128,
				);
				if (retry.length > 0 && ids.length > 1 && payloadRetries === 0) {
					payloadRetries++;
					for (const id of retry) attemptedIds("payload").delete(id);
					continue;
				}
			}
			const nextShape = deps.sweep?.(latest, attemptedIds, {
				allowOrderOnly: !orderOnlyFallbackUsed,
			});
			if (nextShape?.kind === "none")
				return { kind: "complete", transcript: latest };
			const nextKind = nextShape?.kind ?? "authority";
			if (idsOf(latest, nextKind).some((id) => !attemptedIds(nextKind).has(id)))
				continue;
			return { kind: "complete", transcript: latest };
		}
		/*
		 * ORDER-ONLY BUILDING FALLBACK (once per flight): already-released
		 * `local-operator` servers (v0.136.4–v0.136.12) answer `order_only=1`
		 * with `journal_order_state: "building"` after starting a bare index
		 * refresh without calling `bridge._schedule_order_correction`, so no
		 * SSE `journal_order_ready` wake ever arrives to unstick the caller
		 * from `waiting`. Fall back ONCE per flight to a standard non-`order_only`
		 * authority GET so the server schedules the SSE wake (or returns `ready`
		 * directly if the refresh already landed), then yield `waiting` cleanly
		 * if that fallback also answers `building`.
		 */
		if (
			kind === "authority" &&
			usedOrderOnly &&
			page.journal_order_state === "building" &&
			!orderOnlyFallbackUsed
		) {
			orderOnlyFallbackUsed = true;
			if (latest.orderNeedsReconcile && latest.orderDemand !== read.demand) {
				attempted.clear();
			}
			continue;
		}
		// The same dispatch-identity rule covers a notification racing a cold
		// response; domain spelling alone is not notification provenance.
		if (
			!latest.orderNeedsReconcile ||
			latest.orderDemand === read.demand ||
			wakeRetries === 1
		)
			return { kind: "waiting" };
		wakeRetries++;
		attempted.clear();
	}
}
