/**
 * Authenticated SSE relay for canonical session events.
 *
 * The renderer cannot carry the desktop bearer — EventSource has no header
 * channel — so main fetches `GET /v1/desktop/sessions/{id}/events` itself and
 * forwards each SSE `data:` frame over IPC, scoped to the stream ID of the
 * one window that asked. Frames are never buffered across the renderer: main
 * parses them line by line and pushes each complete record the moment its
 * blank-line terminator arrives, so a streamed token's paint latency is the
 * backend's, not a relay's.
 *
 * The token never crosses IPC: not in the subscribe arguments, not in a
 * frame, not in an error string.
 */

import { randomBytes } from "node:crypto";
import {
	DESKTOP_STREAM_DETAIL,
	declaredRefusalCode,
} from "../shared/desktop-stream-notice";
import { appendJournalOrderIds } from "../shared/journal-order-query";
import {
	type SnapshotReceipt,
	receiptEpochMs,
} from "../shared/snapshot-receipt";

const SESSION_ID = /^[a-f0-9]{12}$/;
// Cloud sessions ride the SAME `/v1/desktop/sessions/{id}/events` route with the
// canonical `cloud:<upstream id>` id: P4 dispatches that prefix to its
// `cloud_session_stream` handler (there is no `/v1/desktop/cloud-sessions/.../stream`
// route on P4, so that path 404s). The renderer never carries a bearer.
const CLOUD_SESSION_ID = /^cloud:[A-Za-z0-9_-]{1,128}$/;
const STREAM_ID = /^[a-f0-9]{32}$/;
const SAFE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
/**
 * The one distinguishable fetch failure worth naming.
 *
 * `ECONNREFUSED` is the only transport error that tells the app something it
 * did not already know: NOTHING is listening on the backend's origin, i.e. the
 * managed backend is not running. That is Q-2's state - a backend child that
 * exited is terminal, so the reader must be told the server is gone rather than
 * that "the stream ended", which names the wrong thing and implies the app is
 * still attached to something. Every other exception stays generic, because an
 * exception string can carry the URL (and, in a misconfigured future, a
 * credential).
 */
function transportFailureDetail(error: unknown): string {
	if (error instanceof Error && error.name === "AbortError") {
		return DESKTOP_STREAM_DETAIL.ended;
	}
	const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
	if (code === "ECONNREFUSED") return DESKTOP_STREAM_DETAIL.serverDown;
	return DESKTOP_STREAM_DETAIL.connectionFailed;
}

/**
 * How long a socket that has sent NOTHING is still trusted.
 *
 * DERIVED, not chosen. The backend's stream emits a `heartbeat` record every
 * 15 s — that is its own `asyncio.wait_for(sub.queue.get(), timeout=15)` in
 * `desktop_sessions.py` — so three missed beats mean no record of any kind has
 * arrived for 45 s, the same bound the watch lease and the viewer records use.
 */
const SILENCE_TIMEOUT_MS = 45_000;

/** Watchdog cadence: fine enough to bound detection, coarse enough to be free. */
const WATCHDOG_TICK_MS = 1_000;

/**
 * How long a refusal waits for its own body before it is reported without one.
 *
 * The body only adds a category to an answer the status line already gave, so a
 * backend that stalls after its headers must not hold the refusal (and with it
 * the pane's retry) back.
 */
const REFUSAL_BODY_TIMEOUT_MS = 1_000;

/** A refusal is one code and a sentence; anything larger is not one. */
const REFUSAL_BODY_MAX_BYTES = 16 * 1024;

/**
 * The category a refused stream declared, or `undefined` for every refusal that
 * carries none: no JSON body, one that does not parse, one that is late or large.
 *
 * Read by hand rather than with `response.json()`, which cannot be stopped: the
 * body is cancelled at the size cap, at the deadline and when the subscription
 * is disposed, so no refusal leaves a connection reading behind it.
 */
async function refusalCode(
	response: Response,
	signal: AbortSignal,
): Promise<string | undefined> {
	const type = response.headers.get("content-type") ?? "";
	if (!response.body || !type.includes("application/json")) return undefined;
	const reader = response.body.getReader();
	const stop = () => void reader.cancel().catch(() => undefined);
	const timer = setTimeout(stop, REFUSAL_BODY_TIMEOUT_MS);
	signal.addEventListener("abort", stop, { once: true });
	try {
		const decoder = new TextDecoder();
		let text = "";
		let bytes = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > REFUSAL_BODY_MAX_BYTES) return undefined;
			text += decoder.decode(value, { stream: true });
		}
		return declaredRefusalCode(JSON.parse(text + decoder.decode()));
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", stop);
		stop();
	}
}

/** Relay frame cap, matching the backend's per-frame bound. */
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

/**
 * One line ending, in the three spellings the spec allows.
 *
 * ORDER IS LOAD BEARING: `\r\n` is tried first, so the CR of a CRLF pair is
 * never read as a bare CR line ending of its own. Reversed, every `\r\n`
 * becomes two endings and every ordinary record looks like it carries a blank
 * line.
 */
const LINE_ENDING = /\r\n|\n|\r/;

/**
 * Find the earliest SSE blank-line terminator starting at `from`.
 *
 * A blank line is two consecutive line endings in any combination of `CRLF`,
 * `LF`, or bare `CR` (`\n\n`, `\r\n\r\n`, `\r\r`, `\n\r`, `\n\r\n`, `\r\n\r`).
 * Using a direct charCode scan instead of a backtracking RegExp keeps `\r\n`
 * strictly atomic (one ending, never split into `\r` + `\n`) and avoids regex
 * overhead on multi-megabyte snapshots.
 */
function findBlankLine(
	text: string,
	from: number,
): { index: number; end: number } | null {
	const len = text.length;
	for (let i = from; i < len; i += 1) {
		const c = text.charCodeAt(i);
		if (c !== 10 && c !== 13) continue;
		const end1 =
			c === 13 && i + 1 < len && text.charCodeAt(i + 1) === 10 ? i + 2 : i + 1;
		if (end1 >= len) return null;
		const c2 = text.charCodeAt(end1);
		if (c2 === 10) return { index: i, end: end1 + 1 };
		if (c2 === 13) {
			const end2 =
				end1 + 1 < len && text.charCodeAt(end1 + 1) === 10
					? end1 + 2
					: end1 + 1;
			return { index: i, end: end2 };
		}
		// `c2` is neither CR nor LF, so the loop's `i += 1` skips past it.
		i = end1;
	}
	return null;
}

function extractDataLines(rawRecord: string): string[] {
	if (rawRecord.length === 0) return [];
	// Fast path single-line SSE records (including multi-MB single-line JSON
	// snapshots) without allocating a regex split array.
	if (rawRecord.indexOf("\n") < 0 && rawRecord.indexOf("\r") < 0) {
		if (!rawRecord.startsWith("data:")) return [];
		return [
			rawRecord.charCodeAt(5) === 32 ? rawRecord.slice(6) : rawRecord.slice(5),
		];
	}
	const data: string[] = [];
	for (const line of rawRecord.split(LINE_ENDING)) {
		if (!line.startsWith("data:")) continue;
		// Exactly ONE optional space after the colon is the field's own separator.
		const value = line.slice(5);
		data.push(value.startsWith(" ") ? value.slice(1) : value);
	}
	return data;
}

/**
 * Incremental O(N) SSE record scanner that handles split CRLF/LF/CR terminators
 * across arbitrary chunk boundaries without rescanning or flattening prior
 * chunks into a single string until a record actually terminates.
 */
export class SseRecordScanner {
	private chunks: string[] = [];
	private bufferedLen = 0;
	/** Up to the final 3 chars of the buffered unfinished record, to detect split `\r\n\r\n`. */
	private tail = "";

	constructor(private readonly maxFrameBytes: number = MAX_FRAME_BYTES) {}

	get pendingLength(): number {
		return this.bufferedLen;
	}

	/**
	 * Feed one decoded text chunk and invoke `onRecord` with each complete
	 * record's unfolded `data:` lines. Returns `"overflow"` if the unfinished
	 * record exceeds `maxFrameBytes` (caller cancels the stream).
	 */
	push(
		chunk: string,
		onRecord: (dataLines: string[]) => void,
	): "ok" | "overflow" {
		if (chunk.length === 0) return "ok";
		let pos = 0;
		if (this.bufferedLen > 0) {
			const tailLen = this.tail.length;
			const window = this.tail + chunk;
			const first = findBlankLine(window, 0);
			if (first === null) {
				this.chunks.push(chunk);
				this.bufferedLen += chunk.length;
				this.tail =
					window.length <= 3 ? window : window.slice(window.length - 3);
				return this.bufferedLen > this.maxFrameBytes ? "overflow" : "ok";
			}
			let raw: string;
			if (first.index >= tailLen) {
				const prefixLen = first.index - tailLen;
				if (prefixLen > 0) this.chunks.push(chunk.slice(0, prefixLen));
				raw = this.chunks.length === 1 ? this.chunks[0] : this.chunks.join("");
			} else {
				const trimFromEnd = tailLen - first.index;
				const joined =
					this.chunks.length === 1 ? this.chunks[0] : this.chunks.join("");
				raw = joined.slice(0, joined.length - trimFromEnd);
			}
			this.chunks = [];
			this.bufferedLen = 0;
			this.tail = "";
			if (raw.length > this.maxFrameBytes) return "overflow";
			pos = first.end - tailLen;
			onRecord(extractDataLines(raw));
		}

		while (pos < chunk.length) {
			const match = findBlankLine(chunk, pos);
			if (match === null) {
				const remainder = pos === 0 ? chunk : chunk.slice(pos);
				this.chunks.push(remainder);
				this.bufferedLen = remainder.length;
				this.tail =
					remainder.length <= 3
						? remainder
						: remainder.slice(remainder.length - 3);
				return this.bufferedLen > this.maxFrameBytes ? "overflow" : "ok";
			}
			const raw = chunk.slice(pos, match.index);
			if (raw.length > this.maxFrameBytes) return "overflow";
			pos = match.end;
			onRecord(extractDataLines(raw));
		}
		return "ok";
	}
}

export type RelaySubscribeArgs = {
	sessionId: string;
	epoch?: string;
	afterSeq?: number;
	/**
	 * Opt-in zero-snapshot SSE resume (`delta_resume=1`). Forwarded only when
	 * BOTH `epoch` and `afterSeq` are supplied AND the renderer holds a valid
	 * `cachedFrontend` to promote on `open{gap: false, delta_resumed: true}`.
	 * Older backends ignore unknown query parameters and still emit `snapshot`.
	 */
	deltaResume?: boolean;
	/**
	 * The renderer's open-frame negotiation (`docs/DESKTOP_API.md`, "The open
	 * frame"). FORWARDED, never invented: this relay is one build relaying to
	 * possibly-older backends, and what the flag claims is a fact about the
	 * RENDERER (that it reads `runs`, `runs_state`, `head_cut` and a page whose
	 * `limit` counts paintable rows), so only the renderer may say it. Absent -
	 * an older renderer, or one that has not read the capability - leaves the
	 * request exactly as it was.
	 */
	openFrame?: boolean;
	inlineUi?: boolean;
	inlineUiProviderLogin?: boolean;
	journalOrder?: boolean;
	orderIds?: string[];
	/**
	 * THE COMPLETE PEER-SOURCE DECLARATION for this subscription (`peer_journal_source=1`).
	 * FORWARDED, never invented, on the same rule as `openFrame`: it says the
	 * RENDERER reads the complete-contract family this subscription's frames may
	 * carry — the peer-origin wakes and the recovery delta's generation/ordinals/
	 * entry-times keys — and this relay cannot read the renderer's bundle. The
	 * renderer scopes it to a conversation the catalogue places on another device
	 * whose capability is advertised; absent leaves the subscription exactly the
	 * shape it always was, and the daemon hands an undeclared subscriber the
	 * stripped (pre-contract) frame family.
	 */
	peerJournalSource?: boolean;
	/**
	 * CONDENSED HISTORY NEGOTIATION (`features.condensed_history >= 1`).
	 * Forwarded only when the renderer negotiated the capability for a local
	 * session; absent leaves the stream query shape identical to legacy builds.
	 */
	condensed?: boolean;
	displayMode?: "by-turn" | "by-response";
	hideCrossSession?: boolean;
	/** Local presentation only. Never sent to the owner as a capability. */
	sideConversation?: boolean;
};

export type RelayEvent =
	| { streamId: string; kind: "data"; data: string; receipt?: SnapshotReceipt }
	| {
			streamId: string;
			kind: "error";
			detail: string;
			/**
			 * The HTTP status that refused this stream, when one did.
			 *
			 * A 404 is the one refusal that is about the SESSION rather than about
			 * the transport, and the notification-click path reaches exactly that
			 * case without validating the id first — it deliberately spends no
			 * `sessions.get` on the latency path. Without the code the renderer can
			 * only render transport vocabulary for a conversation that is simply
			 * gone (M6).
			 */
			status?: number;
			/**
			 * The category the refusal body declared (`detail.code`), when it did:
			 * the difference between two refusals that share a status.
			 */
			code?: string;
	  }
	| { streamId: string; kind: "end" };

export type DesktopStreamHandle = {
	streamId: string;
};

export class DesktopStreamRelay {
	private readonly streams = new Map<string, AbortController>();
	/** Frame observer for main-owned side effects (notifications). It sees
	 * primary frames before the renderer does, on the same subscription. */
	private observer:
		| ((sessionId: string, data: string) => true | undefined)
		| null = null;
	private localFrameObserver:
		| ((sessionId: string, data: string) => void)
		| null = null;

	constructor(
		private readonly backendUrl: string,
		private readonly token: string | null,
		/**
		 * Watchdog timings, overridable so the 45 s silence bound is reachable in
		 * a test. Production passes nothing: a bound only a test can reach is a
		 * bound nobody runs, and the default is the measured one.
		 */
		private readonly timings: {
			silenceTimeoutMs?: number;
			watchdogTickMs?: number;
		} = {},
	) {}

	observe(
		observer: ((sessionId: string, data: string) => true | undefined) | null,
	): void {
		this.observer = observer;
	}

	/**
	 * Observe raw frames on EVERY local canonical session stream, including
	 * `sideConversation: true` panes (unlike `observe()`, which intentionally
	 * suppresses side-conversation notification and receipt handling). Cloud
	 * streams (`cloud:...`) are still excluded.
	 */
	observeLocalFrames(
		observer: ((sessionId: string, data: string) => void) | null,
	): void {
		this.localFrameObserver = observer;
	}

	/** True when this relay can authenticate; a false answer is why the UI
	 * shows the pairing/setup state rather than a dead transcript. */
	get available(): boolean {
		return Boolean(this.token);
	}

	subscribe(
		args: RelaySubscribeArgs,
		emit: (event: RelayEvent) => void,
	): DesktopStreamHandle {
		const isCloudStream = args.sessionId.startsWith("cloud:");
		if (
			isCloudStream
				? !CLOUD_SESSION_ID.test(args.sessionId)
				: !SESSION_ID.test(args.sessionId)
		) {
			throw new Error("Invalid session for streaming.");
		}
		if (args.epoch !== undefined && !SAFE_ID.test(args.epoch)) {
			throw new Error("Invalid stream epoch.");
		}
		if (
			args.afterSeq !== undefined &&
			(!Number.isInteger(args.afterSeq) || args.afterSeq < 0)
		) {
			throw new Error("Invalid stream cursor.");
		}
		if (!this.token) {
			// A refusal, NOT a throw. The caller is an IPC handler whose rejection
			// the renderer never observes (its `streamIdPromise` has no rejection
			// path it awaits), so throwing here produced exactly the reported
			// symptom: the consumer stays at "connecting" forever with no open
			// frame, no error and nothing to act on. Emitted as an ordinary error
			// frame on a real stream id instead, so it reaches the one consumer
			// that asked and is scoped to it like every other frame.
			//
			// The detail is the module's own constant: it never carries the URL,
			// the token or an exception string.
			const streamId = randomBytes(16).toString("hex");
			queueMicrotask(() => {
				emit({
					streamId,
					kind: "error",
					detail: DESKTOP_STREAM_DETAIL.notPaired,
				});
			});
			return { streamId };
		}

		// The existing IPC stream ID also matches core's request-trace join
		// key: 16 random bytes, rendered as 32 lowercase ASCII hex digits.
		const streamId = randomBytes(16).toString("hex");
		const controller = new AbortController();
		this.streams.set(streamId, controller);

		const query = new URLSearchParams();
		if (args.epoch) query.set("epoch", args.epoch);
		if (args.afterSeq !== undefined)
			query.set("after_seq", String(args.afterSeq));
		if (args.deltaResume === true && args.epoch && args.afterSeq !== undefined)
			query.set("delta_resume", "1");
		/*
		 * The additive `frontend_replace=1` negotiation (remediation contract § C).
		 *
		 * Unconditional rather than a caller option, because the flag says something
		 * about THIS BUILD rather than about the subscription: main relays frames to
		 * the renderer in this same build, and this build's reducer consumes
		 * `frontend.replace`. An older backend ignores an unknown query parameter, and
		 * the backend's own feature gate keeps the move controls off there, so
		 * sending it against an older server cannot promise anything that server will
		 * not do.
		 */
		query.set("frontend_replace", "1");
		/*
		 * The open-frame negotiation, FORWARDED rather than fixed here for the same
		 * reason the flag above is fixed here and this one is not: this relay cannot
		 * read the renderer's bundle, so it must not claim on the renderer's behalf
		 * that a page counted in paintable rows will be understood. Only the literal
		 * `true` sets it; anything else leaves an older backend's request shape
		 * untouched.
		 */
		/*
		 * `diff_bindings=1` rides WITH the open frame and only with it: this build's
		 * reducer paints nested write/edit diff bindings (`tool_call_diff_binding_v1`,
		 * `diff-history-model.ts`), and the core serves them only inside the projected
		 * frame, rebuilt from validated fields - so the flag is meaningless without
		 * `open_frame=1`, and coupling them keeps every request identity and cache key
		 * that already distinguishes the open frame distinguishing this too. An older
		 * backend ignores the unknown parameter and keeps dropping the rows.
		 */
		const firstPaint = args.openFrame === true || args.condensed === true;
		if (args.openFrame === true) {
			query.set("open_frame", "1");
			query.set("diff_bindings", "1");
		}
		if (args.condensed === true) {
			query.set("condensed", "1");
			query.set("diff_bindings", "1");
			if (args.displayMode) query.set("display_mode", args.displayMode);
			if (args.hideCrossSession === true) query.set("hide_cross_session", "1");
		}
		if (args.journalOrder === true) {
			query.set("journal_order", "1");
			/*
			 * The peer declaration rides WITH the journal-order opt-in, before the
			 * bounded ids so `appendJournalOrderIds` sizes their budget against it.
			 * The pairing is the wire's own rule: the daemon can only hand the
			 * complete-contract wake family to a subscriber that sent both, so the
			 * one is meaningless without the other.
			 */
			if (args.peerJournalSource === true)
				query.set("peer_journal_source", "1");
		}
		/*
		 * The `supplements=1` negotiation (turn-supplements memo §2.7), the same
		 * shape and the same reasoning as `frontend_replace` above: it says
		 * something about THIS BUILD — this build's reducer renders
		 * `supplement_progress` frames and the `supplement_v1` history rows those
		 * beats settle into — so it is unconditional rather than a caller option.
		 * Only a subscriber that sends it is handed the family, because an older
		 * renderer would paint an unknown event kind; an older backend ignores an
		 * unknown query parameter and never emits the events anyway.
		 */
		query.set("supplements", "1");
		// Do not add a query key to the legacy owner audit envelope.
		if (args.inlineUi === true) {
			query.set("inline_ui", "1");
			// Additive opt-in for image_grid placements; older cores ignore it.
			query.set("inline_ui_image_grid", "1");
			if (args.inlineUiProviderLogin === true)
				query.set("inline_ui_provider_login", "1");
		}
		if (args.journalOrder === true)
			appendJournalOrderIds(
				query,
				`/v1/desktop/sessions/${args.sessionId}/events`,
				args.orderIds ?? [],
			);
		const suffix = query.size > 0 ? `?${query}` : "";
		// Cloud streams speak cross-lane v1 §3.2 (`snapshot`/`projection`/`session_status`),
		// not local canonical `/events` frames, so P4 returns from its `cloud:`
		// branch before reading any local negotiation query: send none, and never
		// feed the local notification observer. The cloud id stays `cloud:<bare>`
		// and percent-encoded: P4's route param is the one place the prefix is
		// dispatched on (its cloud branch strips it to reach P3).
		const url = isCloudStream
			? new URL(
					`/v1/desktop/sessions/${encodeURIComponent(args.sessionId)}/events`,
					this.backendUrl,
				)
			: new URL(
					`/v1/desktop/sessions/${args.sessionId}/events${suffix}`,
					this.backendUrl,
				);

		void this.pump(
			streamId,
			args.sessionId,
			url,
			controller.signal,
			args.sideConversation === true || isCloudStream,
			isCloudStream,
			!isCloudStream && firstPaint,
			emit,
		).finally(() => {
			this.streams.delete(streamId);
		});

		return { streamId };
	}

	private async pump(
		streamId: string,
		sessionId: string,
		url: URL,
		signal: AbortSignal,
		sideConversation: boolean,
		isCloudStream: boolean,
		firstPaint: boolean,
		emit: (event: RelayEvent) => void,
	): Promise<void> {
		try {
			// Core joins on the existing main-generated stream ID, once per
			// first-paint GET. This header belongs only to this authenticated
			// desktop route; keep redirects disabled and never take an ID from IPC.
			const mainFetchStartEpochMs = firstPaint ? receiptEpochMs() : undefined;
			const response = await fetch(url, {
				headers: {
					Accept: "text/event-stream",
					Authorization: `Bearer ${this.token}`,
					...(firstPaint ? { "X-LOP-Open-Trace": streamId } : {}),
				},
				redirect: "error",
				signal,
			});
			const mainHeadersEpochMs = firstPaint ? receiptEpochMs() : undefined;
			let mainFirstDataEpochMs: number | undefined;
			if (!response.ok || !response.body) {
				const code = await refusalCode(response, signal);
				if (signal.aborted) {
					emit({ streamId, kind: "end" });
					return;
				}
				emit({
					streamId,
					kind: "error",
					detail: DESKTOP_STREAM_DETAIL.refused(response.status),
					// Carried so the renderer can tell "this conversation is gone"
					// from "this transport is down". Both are refusals; only one of
					// them is about the session, and the two need different words.
					status: response.status,
					...(code ? { code } : {}),
				});
				return;
			}

			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			const scanner = new SseRecordScanner(MAX_FRAME_BYTES);
			// Hidden children own in-pane gates, not standalone notification
			// targets. Scope this to the subscription, not the id: promotion
			// immediately opens a normal observed stream for the very same id.
			let snapshotTraced = sideConversation;
			let lastActivity = Date.now();
			/*
			 * The silence watchdog, which is the difference between "quiet" and
			 * "dead". A half-open socket after a sleep/wake reports no error, no end
			 * and no data: `reader.read()` simply never resolves, and the renderer
			 * would sit on "live" with nothing arriving — no banner, no unseen mark,
			 * no reconnect — which is the silent failure this app is worst at.
			 *
			 * It cancels the READ rather than only aborting the fetch: aborting does
			 * tear down a body on the platforms this app ships, but `cancel()` is the
			 * reader's own guarantee — the pending `read()` resolves `done`, this loop
			 * ends, and the caller's existing error path reconnects with its receipt.
			 */
			const silenceTimeoutMs =
				this.timings.silenceTimeoutMs ?? SILENCE_TIMEOUT_MS;
			const watchdog = setInterval(() => {
				if (Date.now() - lastActivity < silenceTimeoutMs) return;
				clearInterval(watchdog);
				emit({
					streamId,
					kind: "error",
					detail: DESKTOP_STREAM_DETAIL.ended,
				});
				void reader.cancel().catch(() => undefined);
			}, this.timings.watchdogTickMs ?? WATCHDOG_TICK_MS);
			// An unref'd timer cannot be the reason the app stays alive on quit.
			watchdog.unref?.();
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					// ANY byte resets the watchdog, not just a heartbeat: a busy stream
					// is alive by definition, and the backend's 15 s heartbeat exists for
					// the quiet case rather than as a cadence to be checked for its own
					// sake.
					lastActivity = Date.now();
					const decoded = decoder.decode(value, { stream: true });
					// SSE records terminate on a blank line (`CRLF`, `LF`, or bare `CR`,
					// including mixed/split boundaries). `SseRecordScanner` scans only
					// the 3-char overlap window plus the new chunk, keeping large
					// snapshots strictly O(N) without V8 ConsString flattening.
					const status = scanner.push(decoded, (dataLines) => {
						const recordAt = snapshotTraced ? 0 : performance.now();
						const recordEpochMs = snapshotTraced ? 0 : receiptEpochMs();
						// One record is one event, and its `data:` fields are FOLDED into
						// one payload: SSE joins a multi-line `data` field with "\n".
						if (dataLines.length === 0) return;
						const data =
							dataLines.length === 1 ? dataLines[0] : dataLines.join("\n");
						// A comment, empty data record or partial read isn't the first
						// payload. Keep the first complete data observation even when
						// it isn't a snapshot (e.g. an open frame).
						if (firstPaint && !snapshotTraced && data.length > 0)
							mainFirstDataEpochMs ??= recordEpochMs;
						// Reuse the notifier's existing parse/type knowledge. Never parse
						// content a second time merely to identify a diagnostic frame.
						const observerAt = snapshotTraced ? 0 : performance.now();
						if (!isCloudStream) {
							try {
								this.localFrameObserver?.(sessionId, data);
							} catch {
								// Non-notifying stream observers must never disrupt relay delivery.
							}
						}
						const snapshot = sideConversation
							? undefined
							: this.observer?.(sessionId, data);
						const observedAt = snapshotTraced ? 0 : performance.now();
						let receipt: SnapshotReceipt | undefined;
						if (snapshot === true && !snapshotTraced) {
							snapshotTraced = true;
							receipt = {
								streamId,
								sessionId,
								chars: data.length,
								mainRecordEpochMs: recordEpochMs,
								...(firstPaint
									? {
											mainFetchStartEpochMs,
											mainHeadersEpochMs,
											mainFirstDataEpochMs,
										}
									: {}),
								mainFoldMs: observerAt - recordAt,
								mainObserverMs: observedAt - observerAt,
								mainEmitMs: performance.now() - observedAt,
							};
						}
						emit({
							streamId,
							kind: "data",
							data,
							...(receipt ? { receipt } : {}),
						});
					});
					if (status === "overflow") {
						emit({
							streamId,
							kind: "error",
							detail: DESKTOP_STREAM_DETAIL.frameBudget,
						});
						reader.cancel().catch(() => undefined);
						return;
					}
				}
			} finally {
				clearInterval(watchdog);
			}
			emit({ streamId, kind: "end" });
		} catch (error) {
			if (signal.aborted) {
				emit({ streamId, kind: "end" });
				return;
			}
			// Deliberately generic: an exception string can carry the URL (and
			// with it, in a misconfigured future, a credential).
			emit({
				streamId,
				kind: "error",
				detail: transportFailureDetail(error),
			});
		}
	}

	unsubscribe(streamId: string): void {
		if (!STREAM_ID.test(streamId)) return;
		this.streams.get(streamId)?.abort();
		this.streams.delete(streamId);
	}

	/**
	 * How many session streams the renderer holds open right now.
	 *
	 * A VIEWS count rather than a turns count - a mounted conversation keeps its
	 * subscription while it sits idle - which is exactly the limit the drift
	 * restart's deferral is built on (see `backend-version-drift.ts`). It is read
	 * rather than awaited, so a caller asking about the machine's quietness does not
	 * have to be in the event path.
	 */
	openStreamCount(): number {
		return this.streams.size;
	}

	dispose(): void {
		for (const controller of this.streams.values()) controller.abort();
		this.streams.clear();
	}
}
