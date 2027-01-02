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
 * WHAT IT SENDS. Numbers, two id shapes and closed labels from the snapshot
 * receipt and the open trace -- never conversation content, titles or free
 * text. Every value is bounded and rounded here; an out-of-shape id or a
 * missing anchor returns `null` instead of a request.
 *
 * THE SURFACE LABEL (`surface`) is optional and capability-gated: the server
 * route keeps `extra="forbid"`, so an older server answers 422 to a body
 * carrying the field and the receipt would be dropped; it is included only
 * when the connected server advertises `features.receipt_surface` in the
 * capabilities answer this app already recorded for its click path. The label
 * itself comes from the EXISTING transport split the sender uses
 * (`window.api?.desktop` is the one Electron main-process pipeline) — a host
 * this module cannot name reliably omits the field rather than guessing.
 *
 * WHAT IT MUST NEVER DO. Block rendering/paint (the transport runs on a later
 * timer task, never inside the trace's synchronous end), retry, loop, or
 * surface an error (the transport swallows everything, a 404 from an older
 * server is simply ignored). Each trace token reports at most once.
 */
import type {
	InteractionReceiptRequest,
	ReceiptSurface,
} from "../../../../shared/desktop-contract";
import { RECEIPT_SURFACES } from "../../../../shared/desktop-contract";
import type { SnapshotReceipt } from "../../../../shared/snapshot-receipt";
import { recordedStreamCapabilityFlags } from "../../shared/api/local-operator/desktop-stream-capabilities";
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
 * The surface this renderer bundle is running on, when the existing transport
 * detection can name it: `window.api?.desktop` exists only in an Electron app
 * window talking through the main-process pipeline (`sendDesktopDiagnostics`
 * prefers the same branch). Relay web and the native app are separate clients,
 * and the dev server, Storybook and tests are none of the closed surfaces, so
 * this returns `undefined` there rather than guessing a label.
 */
export function detectReceiptSurface(): ReceiptSurface | undefined {
	try {
		if (typeof window === "undefined") return undefined;
		return window.api?.desktop ? "desktop" : undefined;
	} catch {
		return undefined;
	}
}

/** Whether the connected server advertises `features.receipt_surface`. */
function receiptSurfaceAdvertised(): boolean {
	return recordedStreamCapabilityFlags()?.receiptSurface === true;
}

/** What the builder needs to know to decide whether to send a surface label. */
export interface OpenReceiptSurfaceContext {
	/** The surface this open rendered on, when it can be named. */
	surface?: ReceiptSurface;
	/** True only when the connected server advertises `features.receipt_surface`. */
	serverSupportsSurface?: boolean;
}

/**
 * The bounded receipt request for ONE settled open, or null when the trace did
 * not settle or any anchor/id is missing or out of shape. Pure: no clock, no
 * window, no transport.
 *
 * `surfaceContext` is optional and fail-closed: `surface` rides the request
 * ONLY when the server advertises support AND the label is one of the closed
 * vocabulary; otherwise the request is byte-identical to the pre-surface body.
 */
export function buildOpenReceiptRequest(
	receipt: SnapshotReceipt,
	end: OpenTraceEnd | null,
	surfaceContext?: OpenReceiptSurfaceContext,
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
	const surface =
		surfaceContext?.serverSupportsSurface === true &&
		surfaceContext.surface !== undefined &&
		(RECEIPT_SURFACES as readonly string[]).includes(surfaceContext.surface)
			? surfaceContext.surface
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
		...(surface === undefined ? {} : { surface }),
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
 * Where the reporter reads the surface label and the server gate for each
 * report. Injected so tests can name a surface without a window; the default
 * is the renderer's own transport detection and the recorded capabilities
 * answer (`useDesktopCapabilities` records it where it arrives).
 */
export interface OpenReceiptSurfaceSource {
	surface: () => ReceiptSurface | undefined;
	serverSupportsSurface: () => boolean;
}

const DEFAULT_SURFACE_SOURCE: OpenReceiptSurfaceSource = {
	surface: detectReceiptSurface,
	serverSupportsSurface: receiptSurfaceAdvertised,
};

/**
 * Build a reporter around a transport. The transport is injected so unit tests
 * can record the exact request and drive the no-op/error paths without a
 * window; the app passes `sendDesktopDiagnostics` (desktop-api.ts), which is
 * itself a no-op with no desktop bridge.
 */
export function createOpenReceiptReporter(
	transport: OpenReceiptTransport,
	schedule: OpenReceiptSchedule = defaultReceiptSchedule,
	surfaceSource: OpenReceiptSurfaceSource = DEFAULT_SURFACE_SOURCE,
): OpenReceiptReporter {
	const reported = new Set<number>();
	return {
		report(token, receipt, end) {
			if (token === null || reported.has(token)) return false;
			let surface: ReceiptSurface | undefined;
			let serverSupportsSurface = false;
			try {
				surface = surfaceSource.surface();
				serverSupportsSurface = surfaceSource.serverSupportsSurface();
			} catch {
				// An unreadable host omits the label; the receipt itself still rides.
			}
			const request = buildOpenReceiptRequest(receipt, end, {
				surface,
				serverSupportsSurface,
			});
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
