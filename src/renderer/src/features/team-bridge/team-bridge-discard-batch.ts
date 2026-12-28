import type {
	DiscardSnapshotEntry,
	HoldBatchItem,
	HoldBatchResponse,
	HoldReceipt,
	HoldSnapshotEntry,
	HoldWord,
} from "./team-bridge-holds-model";
import { hasValidDecisionToken } from "./team-bridge-holds-model";

export type HoldBatchResult<
	TEntry extends HoldSnapshotEntry = HoldSnapshotEntry,
> = {
	entry: TEntry;
	/** True only after a matching local-record receipt. False also includes a
	 * lost response: it must never be presented as proof that no write occurred.
	 */
	recorded: boolean;
	error: string | null;
};

export type DiscardBatchResult = HoldBatchResult<DiscardSnapshotEntry>;

/** Core's `BATCH_MAX` for `/v1/desktop/team-bridge/holds/batch`. */
export const BATCH_CHUNK_SIZE = 100;

/** The receipt state core answers with when a decision was recorded. */
const RECORDED_STATE: Record<HoldWord, string> = {
	deliver: "released",
	discard: "discarded",
};

const WORD_LABEL: Record<HoldWord, string> = {
	deliver: "Deliver",
	discard: "Discard",
};

/** A batch item may only carry a proof its word allows: Discard takes a body
 * hash or an unread receipt; Deliver binds ONLY the shown body's hash. */
function sendableForWord(entry: HoldSnapshotEntry, word: HoldWord): boolean {
	if (!hasValidDecisionToken(entry.item)) return false;
	if (word === "deliver") return "body_sha256" in entry.proof;
	return "hold_receipt" in entry.proof || "body_sha256" in entry.proof;
}

/** Sequentially spend only the frozen proofs the person confirmed. There is no
 * list fetch in this loop: new arrivals can never join an irreversible action.
 * A failed row does not abort accounting for the rest; an owner fence failure
 * records the remaining rows as failures without issuing more requests.
 */
export async function holdSnapshot(
	word: HoldWord,
	entries: readonly HoldSnapshotEntry[],
	decide: (entry: HoldSnapshotEntry) => Promise<HoldReceipt>,
	isCurrentOwner: () => boolean,
	refusal: (error: unknown, entry: HoldSnapshotEntry) => string,
	onResult: (result: HoldBatchResult) => void,
): Promise<HoldBatchResult[]> {
	const results: HoldBatchResult[] = [];
	const expectedState = RECORDED_STATE[word];
	for (const entry of entries) {
		let result: HoldBatchResult;
		try {
			if (!isCurrentOwner()) throw new Error("Owner scope changed"); // i18n: ignore internal fence diagnostic, mapped to fixed refusal
			const receipt = await decide(entry);
			// HTTP success is not enough for per-row accounting. Core's receipt
			// names this exact message and says it was recorded; that means
			// recorded locally, never proof of hub application or notification.
			if (
				receipt.state !== expectedState ||
				receipt.message_id !== entry.item.message_id
			)
				throw new Error(`${WORD_LABEL[word]} receipt did not match`); // i18n: ignore internal response diagnostic, mapped to fixed refusal
			result = { entry, recorded: true, error: null };
		} catch (error) {
			result = { entry, recorded: false, error: refusal(error, entry) };
		}
		results.push(result);
		onResult(result);
	}
	return results;
}

/**
 * Spend the SAME frozen snapshot through core's atomic batch route, in chunks
 * of at most `BATCH_CHUNK_SIZE` (100) — never a per-item loop.
 *
 * WHY CHUNKED ONE-CALL-PER-CHUNK: core signs each chunk's batch manifest ONCE
 * inside its shared presence window and commits its members atomically. One
 * HTTP request per ≤100 rows means ≤100 confirmed rows take at most one cold
 * Touch ID sheet (zero when the window is warm) instead of 100 sheets.
 *
 * SAFETY INVARIANTS:
 * - Only the frozen `HoldSnapshotEntry` rows passed in are sent; there is no
 *   list fetch here, so new arrivals never join a confirmed irreversible action.
 * - Rows without a valid `decision_token` (or with a proof their word forbids:
 *   Deliver never sends `hold_receipt`) are never sent to IPC (they would fail
 *   the whole atomic chunk); they are reported unrecorded locally and excluded
 *   from the chunk payload.
 * - Core returns receipts in canonical order, but matching is ALWAYS by
 *   `message_id` and the word's recorded state (`released` for Deliver,
 *   `discarded` for Discard), never array position. A row is `recorded: true`
 *   only when a matching receipt came back for it (and then `onReceipt` fires
 *   once so local cache updates without extra hub reads).
 * - NEVER retry item-by-item on a chunk failure, and STOP sending further
 *   chunks after the FIRST chunk failure: retrying after a cancelled Touch ID
 *   prompt (`release_signing_unavailable`) or stale selection (`snapshot_stale`)
 *   would re-spam OS prompts and hit a selection core already refused. Remaining
 *   unsent entries are reported unrecorded with that failure's mapped refusal.
 * - The owner fence is re-checked before every chunk: once it moves, no further
 *   request is sent and every remaining entry is reported unrecorded.
 *
 * Every entry in `entries` produces EXACTLY ONE `onResult` callback and one
 * `results` element, in input order.
 */
export async function holdSnapshotBatched(
	word: HoldWord,
	entries: readonly HoldSnapshotEntry[],
	decideBatch: (items: readonly HoldBatchItem[]) => Promise<HoldBatchResponse>,
	isCurrentOwner: () => boolean,
	refusal: (error: unknown, entry: HoldSnapshotEntry) => string,
	onResult: (result: HoldBatchResult) => void,
	onReceipt?: (entry: HoldSnapshotEntry, receipt: HoldReceipt) => void,
): Promise<HoldBatchResult[]> {
	const results: HoldBatchResult[] = [];
	const expectedState = RECORDED_STATE[word];
	const reportUnsent = (fromIndex: number, error: unknown) => {
		for (let i = fromIndex; i < entries.length; i += 1) {
			const entry = entries[i];
			const result: HoldBatchResult = {
				entry,
				recorded: false,
				error: refusal(error, entry),
			};
			results.push(result);
			onResult(result);
		}
	};

	let index = 0;
	while (index < entries.length) {
		if (!isCurrentOwner()) {
			reportUnsent(index, null);
			return results;
		}

		const chunkEntries = entries.slice(index, index + BATCH_CHUNK_SIZE);
		index += chunkEntries.length;

		const chunkItems: HoldBatchItem[] = [];
		const sendable: HoldSnapshotEntry[] = [];
		const outcomes = new Map<HoldSnapshotEntry, HoldBatchResult>();
		const receiptsByEntry = new Map<HoldSnapshotEntry, HoldReceipt>();
		for (const entry of chunkEntries) {
			if (!sendableForWord(entry, word)) {
				outcomes.set(entry, {
					entry,
					recorded: false,
					error: refusal(null, entry),
				});
				continue;
			}
			sendable.push(entry);
			chunkItems.push({
				message_id: entry.item.message_id,
				conversation_id: entry.item.conversation_id,
				decision_token: entry.item.decision_token as string,
				...("hold_receipt" in entry.proof
					? { hold_receipt: entry.proof.hold_receipt }
					: { body_sha256: entry.proof.body_sha256 }),
			});
		}

		let chunkError: unknown = null;
		let batchFailed = false;
		if (chunkItems.length > 0) {
			try {
				const response = await decideBatch(chunkItems);
				if (
					!response ||
					typeof response.batch_id !== "string" ||
					response.batch_id.length === 0 ||
					!Array.isArray(response.receipts)
				)
					throw new Error("Batch response missing batch_id"); // i18n: ignore internal response diagnostic, mapped to fixed refusal
				const byId = new Map<string, HoldReceipt>();
				for (const receipt of response.receipts) {
					if (
						receipt &&
						typeof receipt.message_id === "string" &&
						!byId.has(receipt.message_id)
					)
						byId.set(receipt.message_id, receipt);
				}
				for (const entry of sendable) {
					const receipt = byId.get(entry.item.message_id);
					if (
						receipt &&
						receipt.state === expectedState &&
						receipt.message_id === entry.item.message_id
					) {
						outcomes.set(entry, { entry, recorded: true, error: null });
						receiptsByEntry.set(entry, receipt);
					} else {
						// HTTP 200 is not enough: without a matching receipt in the
						// word's recorded state for THIS message we never claim it was
						// recorded.
						outcomes.set(entry, {
							entry,
							recorded: false,
							error: refusal(null, entry),
						});
					}
				}
			} catch (error) {
				batchFailed = true;
				chunkError = error;
				for (const entry of sendable) {
					outcomes.set(entry, {
						entry,
						recorded: false,
						error: refusal(error, entry),
					});
				}
			}
		}

		// Report in original input order so progress and returned results stay
		// aligned with the frozen confirmation list regardless of chunk internals.
		for (const entry of chunkEntries) {
			const result = outcomes.get(entry) ?? {
				entry,
				recorded: false,
				error: refusal(chunkError, entry),
			};
			const receipt = receiptsByEntry.get(entry);
			if (result.recorded && receipt) onReceipt?.(entry, receipt);
			results.push(result);
			onResult(result);
		}

		if (batchFailed) {
			reportUnsent(index, chunkError);
			return results;
		}
	}
	return results;
}

/** Shipped Dismiss all sequential fallback. */
export function discardSnapshot(
	entries: readonly DiscardSnapshotEntry[],
	decide: (entry: DiscardSnapshotEntry) => Promise<HoldReceipt>,
	isCurrentOwner: () => boolean,
	refusal: (error: unknown, entry: DiscardSnapshotEntry) => string,
	onResult: (result: DiscardBatchResult) => void,
): Promise<DiscardBatchResult[]> {
	return holdSnapshot(
		"discard",
		entries,
		decide,
		isCurrentOwner,
		refusal,
		onResult,
	);
}

/** Shipped Dismiss all frozen-snapshot batch. */
export function discardSnapshotBatched(
	entries: readonly DiscardSnapshotEntry[],
	decideBatch: (items: readonly HoldBatchItem[]) => Promise<HoldBatchResponse>,
	isCurrentOwner: () => boolean,
	refusal: (error: unknown, entry: DiscardSnapshotEntry) => string,
	onResult: (result: DiscardBatchResult) => void,
	onReceipt?: (entry: DiscardSnapshotEntry, receipt: HoldReceipt) => void,
): Promise<DiscardBatchResult[]> {
	return holdSnapshotBatched(
		"discard",
		entries,
		decideBatch,
		isCurrentOwner,
		refusal,
		onResult,
		onReceipt,
	);
}

/** Approve all sequential fallback (older cores without batch support). */
export function deliverSnapshot(
	entries: readonly HoldSnapshotEntry[],
	decide: (entry: HoldSnapshotEntry) => Promise<HoldReceipt>,
	isCurrentOwner: () => boolean,
	refusal: (error: unknown, entry: HoldSnapshotEntry) => string,
	onResult: (result: HoldBatchResult) => void,
): Promise<HoldBatchResult[]> {
	return holdSnapshot(
		"deliver",
		entries,
		decide,
		isCurrentOwner,
		refusal,
		onResult,
	);
}

/** Approve all frozen-snapshot batch (`word: "deliver"`). */
export function deliverSnapshotBatched(
	entries: readonly HoldSnapshotEntry[],
	decideBatch: (items: readonly HoldBatchItem[]) => Promise<HoldBatchResponse>,
	isCurrentOwner: () => boolean,
	refusal: (error: unknown, entry: HoldSnapshotEntry) => string,
	onResult: (result: HoldBatchResult) => void,
	onReceipt?: (entry: HoldSnapshotEntry, receipt: HoldReceipt) => void,
): Promise<HoldBatchResult[]> {
	return holdSnapshotBatched(
		"deliver",
		entries,
		decideBatch,
		isCurrentOwner,
		refusal,
		onResult,
		onReceipt,
	);
}
