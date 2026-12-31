/**
 * THE RENDERER'S ONE OPEN RECEIPT, posted fire-and-forget once an open settles.
 *
 * WHY. The desktop renderer's `[snapshot-receipt]` / `[open-trace]` timings
 * live only in the renderer console; the durable
 * `desktop-interactions.log` held server-side switch rows only. This module
 * turns the settled open into ONE bounded, metadata-only `interactions.receipt`
 * request (see `desktop-contract.ts` and the server's
 * `POST /v1/desktop/interactions/receipt`) so click -> painted -> settled can
 * be read from that one durable file, joined to the `op:"switch"` row by the
 * same `streamId`.
 *
 * WHAT IT SENDS. Numbers, two id shapes and one closed delivery label from the
 * snapshot receipt and the open trace -- never conversation content, titles or
 * free text. Every value is bounded and rounded here; an out-of-shape id or a
 * missing anchor returns `null` instead of a request.
 *
 * WHAT IT MUST NEVER DO. Block rendering/paint (the transport runs on a later
 * timer task, never inside the trace's synchronous end), retry, loop, or
 * surface an error (the transport swallows everything, a 404 from an older
 * server is simply ignored). Each trace token reports at most once.
 */
import type { InteractionReceiptRequest } from "../../../../shared/desktop-contract";
import type { SnapshotReceipt } from "../../../../shared/snapshot-receipt";
import type { OpenTraceEnd } from "./open-trace";

const STREAM_ID = /^[0-9a-f]{32}$/;
const SESSION_ID = /^[a-f0-9]{12}$/;
// The server route model, the server logger and this builder share one cap per
// class (`MAX_RECEIPT_EPOCH_MS` = 1e14, `MAX_RECEIPT_SPAN_MS` = 3_600_000 ms):
// a value the route accepts is recorded, never silently dropped on write.
const MAX_EPOCH_MS = 1e14;
const MAX_SPAN_MS = 3_600_000;
const MAX_CHARS = 100_000_000;
/** How many reported trace tokens are remembered for de-duplication. */
const REPORTED_LIMIT = 64;

/** A finite, non-negative, bounded stamp rounded to 0.1 ms, or undefined. */
function bounded(value: number | undefined, cap: number): number | undefined {
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		value < 0 ||
		value > cap
	)
		return undefined;
	return Math.round(value * 10) / 10;
}

/**
 * The bounded receipt request for ONE settled open, or null when the trace did
 * not settle or any anchor/id is missing or out of shape. Pure: no clock, no
 * window, no transport.
 */
export function buildOpenReceiptRequest(
	receipt: SnapshotReceipt,
	end: OpenTraceEnd | null,
): InteractionReceiptRequest | null {
	if (end === null || end.outcome !== "settled") return null;
	if (!STREAM_ID.test(receipt.streamId)) return null;
	if (!SESSION_ID.test(receipt.sessionId)) return null;
	const clickMs = bounded(end.clickMs, MAX_EPOCH_MS);
	const settledMs = bounded(end.settledMs, MAX_EPOCH_MS);
	if (clickMs === undefined || settledMs === undefined || settledMs < clickMs)
		return null;
	const routedMs = bounded(end.routedMs, MAX_EPOCH_MS);
	const parsedMs = bounded(end.snapshotMs, MAX_EPOCH_MS);
	const paintedMs = bounded(end.paintedMs, MAX_EPOCH_MS);
	const sendableMs = bounded(end.sendableMs, MAX_EPOCH_MS);
	const rendererEntryMs = bounded(receipt.rendererEntryEpochMs, MAX_EPOCH_MS);
	const mainFetchStartMs = bounded(receipt.mainFetchStartEpochMs, MAX_EPOCH_MS);
	const mainHeadersMs = bounded(receipt.mainHeadersEpochMs, MAX_EPOCH_MS);
	const mainFirstDataMs = bounded(receipt.mainFirstDataEpochMs, MAX_EPOCH_MS);
	const mainRecordMs = bounded(receipt.mainRecordEpochMs, MAX_EPOCH_MS);
	const mainSendMs = bounded(receipt.mainSendEpochMs, MAX_EPOCH_MS);
	const preloadReceiptMs = bounded(receipt.preloadReceiptEpochMs, MAX_EPOCH_MS);
	const mainFoldMs = bounded(receipt.mainFoldMs, MAX_SPAN_MS);
	const mainObserverMs = bounded(receipt.mainObserverMs, MAX_SPAN_MS);
	const mainEmitMs = bounded(receipt.mainEmitMs, MAX_SPAN_MS);
	const preloadReadyMs = bounded(receipt.preloadReadyMs, MAX_SPAN_MS);
	const chars =
		typeof receipt.chars === "number" && Number.isFinite(receipt.chars)
			? Math.min(MAX_CHARS, Math.max(0, Math.round(receipt.chars)))
			: undefined;
	const delivery =
		receipt.delivery === "direct" ||
		receipt.delivery === "live" ||
		receipt.delivery === "replay"
			? receipt.delivery
			: undefined;
	return {
		op: "interactions.receipt",
		streamId: receipt.streamId,
		sessionId: receipt.sessionId,
		clickMs,
		settledMs,
		...(routedMs === undefined ? {} : { routedMs }),
		...(parsedMs === undefined ? {} : { parsedMs }),
		...(paintedMs === undefined ? {} : { paintedMs }),
		...(sendableMs === undefined ? {} : { sendableMs }),
		...(rendererEntryMs === undefined ? {} : { rendererEntryMs }),
		...(mainFetchStartMs === undefined ? {} : { mainFetchStartMs }),
		...(mainHeadersMs === undefined ? {} : { mainHeadersMs }),
		...(mainFirstDataMs === undefined ? {} : { mainFirstDataMs }),
		...(mainRecordMs === undefined ? {} : { mainRecordMs }),
		...(mainSendMs === undefined ? {} : { mainSendMs }),
		...(preloadReceiptMs === undefined ? {} : { preloadReceiptMs }),
		...(mainFoldMs === undefined ? {} : { mainFoldMs }),
		...(mainObserverMs === undefined ? {} : { mainObserverMs }),
		...(mainEmitMs === undefined ? {} : { mainEmitMs }),
		...(preloadReadyMs === undefined ? {} : { preloadReadyMs }),
		...(chars === undefined ? {} : { chars }),
		...(delivery === undefined ? {} : { delivery }),
	};
}

export type OpenReceiptTransport = (request: InteractionReceiptRequest) => void;
export type OpenReceiptSchedule = (run: () => void) => void;

export interface OpenReceiptReporter {
	/**
	 * Report the open receipt for `token` if the trace `end` is settled and the
	 * receipt is well-formed. Schedules ONE transport call, never synchronously,
	 * and returns whether this call took the single shot.
	 */
	report(
		token: number | null,
		receipt: SnapshotReceipt,
		end: OpenTraceEnd | null,
	): boolean;
}

/** A later timer task: the settled commit is already done, never delayed here. */
export function defaultReceiptSchedule(run: () => void): void {
	setTimeout(run, 0);
}

/**
 * Build a reporter around a transport. The transport is injected so unit tests
 * can record the exact request and drive the no-op/error paths without a
 * window; the app passes `sendDesktopDiagnostics` (desktop-api.ts), which is
 * itself a no-op with no desktop bridge.
 */
export function createOpenReceiptReporter(
	transport: OpenReceiptTransport,
	schedule: OpenReceiptSchedule = defaultReceiptSchedule,
): OpenReceiptReporter {
	const reported = new Set<number>();
	return {
		report(token, receipt, end) {
			if (token === null || reported.has(token)) return false;
			const request = buildOpenReceiptRequest(receipt, end);
			if (request === null) return false;
			reported.add(token);
			if (reported.size > REPORTED_LIMIT) {
				const oldest = reported.values().next().value;
				if (oldest !== undefined) reported.delete(oldest);
			}
			schedule(() => {
				try {
					transport(request);
				} catch {
					// Diagnostics never surface: a refused transport is a no-op.
				}
			});
			return true;
		},
	};
}
