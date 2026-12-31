import {
	type BridgeReceipt,
	bridgeReceiptOf,
} from "../components/trace/bridge-receipt-model";
import { backdropReceipt } from "./backdrop-proposal";
import {
	type InlineUiOverlay,
	inlineUiForRow,
	readInlineUi,
} from "./inline-ui-parts";

/**
 * Canonical transcript reducer.
 *
 * Turns the backend's three sources of conversation truth into ONE ordered
 * list of typed records the transcript view can paint:
 *
 *   1. durable history rows (`GET /history`, and the snapshot's history page),
 *   2. the snapshot's `live_events` seed (the bounded in-flight turn a
 *      frontend that joins mid-turn would otherwise miss), and
 *   3. live `event` frames after the snapshot.
 *
 * The invariant this module exists for is the same one the TUI and the phone
 * enforce: **durable before live, and a record id is painted once.** A turn
 * that becomes durable between the snapshot and a history page must replace
 * its live counterpart, never sit beside it. That is why every record here is
 * keyed by the backend's own message id (user rows carry the request UUID, so
 * an optimistic echo and the owner's `message_start` coalesce for free).
 *
 * The reducer is deliberately pure and synchronous. Frame coalescing (one
 * animation frame per batch) happens in the stream hook; this module only
 * guarantees that applying the same frame twice is idempotent and that an
 * older replayed event can never regress a newer painted record — which is
 * the property the reconnect path depends on when it replays from a cursor.
 *
 * Records are immutable values: a delta that changes nothing returns the
 * SAME record object, and `applyEvent` returns the same state object when
 * nothing changed. The view's memoisation is only as good as that gate.
 */

import {
	type CanonicalContentBlock,
	type CanonicalFrontendState,
	type DesktopClippedRow,
	type DesktopCollapsedSegment,
	type DesktopHistoryPage,
	type DesktopHistorySpanPage,
	type DesktopStreamCursor,
	type DesktopUserActionNotice,
	epochMsFromSeconds,
} from "../../../../../shared/desktop-session-contract";
import { askPaintableAnswers } from "../ask-public-answers";
import {
	type BridgeResultFacts,
	preferBridgeFacts,
	preferBridgeLabel,
} from "../components/trace/bridge-row-model";
import {
	DIFF_BINDING_CUSTOM_TYPE,
	type DiffFullDescriptor,
	isAdmittedDiffBinding,
	parseDiffBinding,
	preferDiffFull,
} from "../components/trace/diff-history-model";
import {
	type HubReceipt,
	OPERATOR_ACTOR,
	type PeerSender,
	hubFields,
	operatorEnvelopeBody,
	peerFields,
	sameSender,
	senderField,
	wakeIsCatchup,
	wakeIsHidden,
} from "../components/trace/receipt-row-model";
import {
	mediaJobId,
	preferPlacesToolDetails,
	preferToolResultDetails,
	profileWriteDetails,
	videoDigest,
} from "../components/trace/tool-result-details";
import {
	type SendDeliveryState,
	diffFromDetails,
	preferDeliveryState,
	preferDiff,
	preferDiffCounts,
	preferDiffTruncatedRows,
	preferProgressDetails,
} from "../components/trace/tool-row-model";
import { parseClippedMarker, sameClippedMarker } from "./clipped-row-model";
import { isHarnessChromeText } from "./harness-chrome";
import {
	type JournalOrderRead,
	type JournalPosition,
	type SourceCoordinate,
	isEphemeralNestedToolRecord,
	isLiveOnlyId,
	isUnboundNestedToolRecord,
	journalOrderedRecords,
	outerToolCallId,
	preserveJournalOrderMeta,
	receiveJournalOrder,
	rememberJournalCalls,
	sendPredecessor,
} from "./journal-order";
import { type MusicReceipt, musicReceiptOf } from "./music-receipt-model";
import { type NoticeCopy, noticeCopyText } from "./notice-copy";
import {
	type PendingProfileHistoryReplacement,
	profileHistoryReplacements,
	retainAppliedProfileReplacement,
} from "./profile-history-replacement";
import type { ProviderFailureDetails } from "./provider-error-guidance";
import {
	RECORD_IMMUTABILITY_ENFORCED,
	freezeRecordDeep,
} from "./record-immutability";
import { type SkillRow, skillOf } from "./skill-row";
import {
	type MediaCost,
	mediaCost,
	soundCostCaption,
} from "./sound-cost-caption";
import {
	SUPPLEMENT_CUSTOM_TYPE,
	type SupplementComponent,
	type SupplementFile,
	type SupplementRowState,
	type SupplementSound,
	type SupplementWithheld,
	isDigest,
	mergeSupplement,
	supplementKeyForEntry,
	supplementPatchFromEvent,
	supplementRecordFromDetails,
	supplementRecordKey,
} from "./supplement-model";
import {
	TRANSFER_NOTICE_CUSTOM_TYPE,
	type TransferNotice,
	transferNoticeOf,
} from "./transfer-notice-model";
import type { InternalEpisodeFacts, QuietGroup } from "./turn-collapse-model";
import type { QuietGroupFamily, SegmentLabelKind } from "./turn-segments";

/**
 * One image on a transcript row.
 *
 * Two sources, one shape. A LIVE event carries the bytes inline, because the
 * owner dumps events without `exclude_defaults` — so `type` and `data` are both
 * present. A DURABLE row carries only a content-addressed digest, because the
 * transcript externalises every image over 1 KiB of base64 into
 * `<config>/attachments/<digest>.bin` and strips `data` from the row. The view
 * must handle both without knowing which it came from, so exactly one of `data`
 * and `attachment` is populated and the resolver decides how to turn it into a
 * URL.
 */
export type TranscriptImage = {
	/** Stable key: `${recordId}:${index}`, indexed among IMAGE-ish blocks only
	 *  (inline images and output artifacts; a text block never shifts it). */
	id: string;
	/** Base64 payload when the event carried it inline. Live path. */
	data: string | null;
	/** Attachment-store digest when the row referenced it. Durable path. */
	attachment: string | null;
	mimeType: string;
	// --- output-attachment metadata (additive; absent = legacy image block) ---
	/** Media family from an artifact block. Absent on legacy image blocks,
	 *  which are images by definition; "video"/"audio" ride the same fields
	 *  and are the surfaces' follow-on (players) — the model already carries
	 *  them so a player can be added without another wire change. */
	kind?: "image" | "video" | "audio";
	/** Pixel dimensions where known (artifact metadata) — reserved-box sizing
	 *  before any bytes decode. Null when the artifact did not know them. */
	width?: number | null;
	height?: number | null;
	/** Decoded byte count where known. */
	sizeBytes?: number | null;
	/** Seconds; audio/video only. */
	durationS?: number | null;
	/** Short display handle ("flux-dev-01.png"). Never a filesystem path. */
	name?: string | null;
	/** Provider URL — the re-fetch fallback only; the digest route is primary. */
	sourceUrl?: string | null;
};

/** The receipt names the original request even when an observer delivered it.
 * Never mine a display sentence, URL, or an unrelated attachment for a digest.
 * Core's `digest` aliases the first item of `digests`, not a second purchase. */
export type VideoReceipt = {
	job: string;
	clip: TranscriptImage | null;
	cost: MediaCost | null;
};

const VIDEO_CONTENT_TYPE = /^video\/[a-z0-9.+-]+$/i;
function videoReceiptOf(
	details: Record<string, unknown>,
): VideoReceipt | undefined {
	const job = mediaJobId(details.job ?? details.job_id);
	if (
		!job ||
		!mediaJobId(details.job_id) ||
		typeof details.content_type !== "string" ||
		!VIDEO_CONTENT_TYPE.test(details.content_type) ||
		(details.media_result !== true && !mediaJobId(details.job)) ||
		(details.material !== undefined && details.material !== "video")
	)
		return undefined;
	const digest = videoDigest(details);
	return {
		job,
		cost: mediaCost(details.cost_usd, details.billing_basis),
		clip: digest
			? {
					id: `video:${job}:${digest}`,
					attachment: digest,
					data: null,
					kind: "video",
					mimeType: details.content_type,
					...(typeof details.duration_s === "number" &&
					Number.isFinite(details.duration_s) &&
					details.duration_s > 0
						? { durationS: details.duration_s }
						: {}),
				}
			: null,
	};
}

// A successful cold poll can be the only delivery. Keep it on the tool
// row, with the same receipt and playback identity as a background result.
function toolResultFacts(
	toolName: string,
	raw: unknown,
	previous: Record<string, unknown> | null | undefined,
	failed: boolean,
	isError: boolean = failed,
) {
	// Both a live settlement and a durable replay reach this seam. Preserve
	// only the bounded proposal fields, never unrelated setting values.
	if (toolName === "setting" && !failed) {
		const background = backdropReceipt(raw ?? previous);
		if (background)
			return { details: { key: "desktop.background", background } };
	}
	const details = preferToolResultDetails(toolName, raw, previous, {
		isError,
	});
	if (toolName !== "video_status" || failed || details?.state !== "completed")
		return { details };
	const video = videoReceiptOf({ ...details, job: details.job_id });
	return { details, video, images: video?.clip ? [video.clip] : [] };
}

/**
 * One document block of a user message (attachment contract v1 §5).
 *
 * Narrower than `TranscriptImage` on purpose: a document is never decoded or
 * displayed as media, so it carries only what the row has to say - a name, a
 * type, the origin path and the retained digest. `id` is stable per record and
 * position among DOCUMENT blocks only, so a text or image block between two
 * files cannot renumber either.
 */
export type TranscriptDocument = {
	id: string;
	/** The attachment store's digest, when the row carries one. */
	attachment: string | null;
	filename: string;
	mimeType: string;
	/** The origin absolute path, display/provenance only. */
	path: string | null;
	/**
	 * The attachment store's absolute path, when the owner's row carries one.
	 * This is what the missing state copies: the origin path is exactly what is
	 * gone, so offering it would hand the person a dead string (design round 1,
	 * D2 follow-up).
	 */
	storedPath: string | null;
	bytes: number;
	/** How the turn reached the model (historical metadata). */
	injection?: "native" | "extracted" | "reference";
};

/**
 * Whether a media ref is a PICTURE: a legacy image block (no `kind`) or an
 * image artifact.
 *
 * THE predicate for every seat that draws a record's media as pictures — the
 * `<img>`-only mounts (`CanonicalImage` through the fold strip and the two
 * media blocks). A video ref must not reach them: it would be fetched and
 * handed to an `<img>`, which fails decode into a false "unavailable" receipt
 * (review round 1, F2's class). The player seat (`canonical-video.tsx`) is the
 * one mount that reads video refs instead.
 */
export const isPictureRef = (ref: TranscriptImage): boolean =>
	ref.kind === undefined || ref.kind === "image";

/**
 * The receipt cursor of one frame on the session stream: the owner epoch and
 * the sequence the frame was published under.
 *
 * ONE clock, and deliberately not the frontend state's `(epoch, sequence)` —
 * `use-canonical-session` checks those two independently because they are
 * different clocks. This is the one every `event` frame carries, and it is
 * stable across re-delivery: a frame replayed after a reconnect keeps its
 * original seq, which is what makes "has this row already folded this frame"
 * a decidable question (`TranscriptRecord`'s `frame` field).
 */
export type DeltaFrame = { epoch: string; seq: number };

type TurnIdentity = { generation: number; ownerEpoch?: string };

/**
 * Structured account-limit evidence emitted by core on a session incident.
 * Wire keys stay snake case so validation does not invent a second mapping.
 */
export type ProviderLimitEvidence = {
	version: 1;
	provider: string;
	model_id: string;
	brand: string;
	state: "limit_reached" | "depleted";
	kind: "subscription" | "balance" | "radient";
	resets_at_ms: number | null;
	observed_at_ms: number;
	evidence_at_ms: number;
	source: "cached" | "incident";
};

/** The § 7 tier a record renders at, decided once here rather than per view. */
type TranscriptPayloadRecord =
	| {
			kind: "user";
			/** Compare journal seconds before display-time rounding in a fork. */
			journalTs?: number;
			/** View-only: a typed Ask reply keeps the journal receipt's identity. */
			askReply?: { askId: string; question: string };
			/** A runner may acknowledge an already visible local send under a new id. */
			mountKey?: string;
			id: string;
			ts: number;
			text: string;
			images: TranscriptImage[];
			/**
			 * The document blocks this message carried (attachment contract v1 §5),
			 * mapped by `extractDocuments`. Optional so every story and stored record
			 * built before documents existed keeps its shape: the row reads an absent
			 * list as "no files", the same spelling `images` uses on a custom row.
			 */
			documents?: TranscriptDocument[];
			/**
			 * This row is the app's own optimistic echo, not the owner's record of
			 * the message - it has not been confirmed by the session yet.
			 *
			 * WHY A FLAG, WHEN THE MODULE WENT OUT OF ITS WAY TO AVOID ONE. The
			 * echo's own comment says a distinct variant would break `shallowEqual`'s
			 * key-count comparison, and that is still true: this is a FIELD on the
			 * ordinary user record, so the owner's row - which never carries it -
			 * differs by key count and replaces the echo in one `upsert`. That is the
			 * point of it. A failed send has to be able to retract its OWN echo and
			 * must never remove the owner's row for the same id, because that row is
			 * proof the message was delivered: the two cases are indistinguishable by
			 * id alone, and only the echo knows which it is. Cleared by the owner's
			 * same-id row — a live `message_start` or the durable page row (which
			 * also ends the position hold; see `provisional` for why the live one
			 * does not).
			 *
			 * The cost is one extra render of the user row per send (its first
			 * update replaces a record with one more key), measured as a single
			 * commit and nothing else - no scroll or anchor move, because
			 * `working-line-model.ts` anchors on the request id, which does not
			 * change (risk R2).
			 */
			local?: boolean;
			/**
			 * The owner has stated no position for this row yet, so no clock
			 * comparison can decide its place: the echo's `ts` is this renderer's
			 * clock, every page/seed row carries the owner's, and a row landing
			 * later can exceed any cap the echo borrowed (agent review round 1,
			 * F1). Set by `appendPendingUser` on EVERY echo — over an empty
			 * transcript or a painted cache alike — and the row holds the tail
			 * position it was admitted at against the merges that carry rows
			 * (`withTimeOrder`'s tail block). Cleared only when an owner-stamped
			 * row names the same id: the durable page row replaces this record
			 * entirely — or by the DISCHARGE (`releasedEchoes`), when a page
			 * read whose OLDEST entry is strictly newer than this stamp, with the
			 * pane's range spanning the send, falsifies the hold's ranking
			 * premise: the row then ranks by its own stamp, still `local`, still
			 * replaced by carriage when the owner's row arrives.
			 * The seed route reaches only rows the seed DATES —
			 * `statedIds` gains an id under `!next.index.has(id)`
			 * (`applyLiveSeed`) — so a seed restating the echo's own id cannot
			 * clear its hold: an already-painted echo is settled only by its
			 * durable row (review round 2, N1). A live
			 * `message_start` that merely RESTATES the message clears `local`
			 * (delivery — the store's unknown-outcome arm reads exactly that) but
			 * deliberately keeps `provisional`: on a reconnect its replay folds
			 * BEFORE the snapshot's page, and ending the hold there is what put
			 * the echo above the page's pre-send rows (review round 1, F2).
			 */
			provisional?: boolean;
			/** Only until the owner sees the press: the previous turn can still emit rows. */
			busyEcho?: true;
			/**
			 * The `$skill` invocation this row's text is a payload for, when it is one
			 * (`skill-row.ts`).
			 *
			 * WHY THE RECORD CARRIES IT RATHER THAN THE ROW DERIVING IT. The payload is
			 * what the wire holds and the user's row would otherwise paint it: the
			 * header sentence, the `<skill>` tag, the whole SKILL.md body and the
			 * request, standing in for one typed line that the payload also records
			 * (the harness repo's `docs/design/history-fold-convergence.md` row D8).
			 * Deriving it here means the LIVE row and the REPLAYED one are the same
			 * record shape, which
			 * is the property every test of this folds: a durable page row and the
			 * optimistic echo differ by `local`/`provisional` and by nothing else.
			 *
			 * ABSENT for every ordinary message — the key's absence is the spelling,
			 * like `provisional`'s, because `shallowEqual` counts keys and an explicit
			 * `undefined` would read as a different record on every merge.
			 */
			skill?: SkillRow;
	  }
	| {
			kind: "assistant";
			/** Only a full durable history read certifies the actual ending. */
			complete?: boolean;
			id: string;
			ts: number;
			text: string;
			/** Retained citation photos on this answer, in link order. */
			images?: TranscriptImage[];
			/** View-only placement, verified against this exact text. */
			inlineUi?: InlineUiOverlay;
			/** Still receiving deltas; the view shows the text without a cursor. */
			streaming: boolean;
			/** The current prose span ended, not the message. Fresh text resumes it. */
			proseEnded?: boolean;
			/**
			 * Whether this assistant row carries its OWN `tool_calls` on the wire.
			 *
			 * THIS IS THE FINAL-RESPONSE SIGNAL, and it is read from the record rather
			 * than guessed in the view. The core states the rule in
			 * `tui/narration.py::is_intermediate_narration`: an assistant message that
			 * carries `tool_calls` is mid-turn narration/status commentary, and one
			 * that carries none is a handover to the reader. Position in the turn,
			 * `closesTurn`, length and text heuristics all disagree with that fact on
			 * real journals (a wake reply mid-turn is short AND final; a long
			 * "checking the ledger" paragraph is final-only by accident of length), so
			 * the wire fact is what `turn-segments.ts::isFinalResponse` reads and the
			 * one thing the action-bar placement consults.
			 *
			 * `stopReason` deliberately does NOT corroborate it on its own: a
			 * `toolUse` with empty `tool_calls` is reachable (the frozen corpus on
			 * PR #737 records exactly one such row), and it is a final response.
			 *
			 * ABSENT MEANS "no tool calls" here, and that spelling is load-bearing:
			 * hand-built fixtures and pre-field records have no way to state the
			 * fact, and treating absence as "maybe" would leave every one of them
			 * barless. Every SETTLE path states it - `durableRecord` from the journal
			 * payload, `message_end` from the assembled frame, the id-less settle
			 * fallback from the frame, and `agent_end`'s abort sweep as `false`
			 * (an aborted stream never assembled calls) - and `isFinalResponse`
			 * requires `!streaming`, so the two STREAMING creation paths, which
			 * cannot know it yet, are never read for it.
			 */
			callsTools?: boolean;
			/**
			 * Viewer-clock ms when this record SETTLED, or absent while it streams.
			 *
			 * WHY THE LIVE ROW NEEDS IT: `ts` on a live assistant record is its stream
			 * START (`message_start`'s frame-arrival clock, kept through
			 * `message_end`), so a wall-clock span built from `ts` would read short by
			 * the answer's whole streaming time and then jump when the reconcile
			 * replaces the row with its durable twin, whose `ts` IS the commit
			 * instant. Stamping the settle moment closes that skew: a live span and
			 * the same span after a reload agree by construction (the runtime is
			 * local, one clock — the same assumption `compactingSince` documents).
			 *
			 * NOT set on durable rows, deliberately: a page cannot restamp a
			 * completion it did not witness, and a durable `ts` already means
			 * "commit = completion". Viewer-transient like `ts` is: superseded by the
			 * durable row with the same id exactly as `ts` is.
			 */
			settledAt?: number;
			/**
			 * What this row's text is NOT, when this viewer cannot hold the whole
			 * message. Absent means the row is the answer.
			 *
			 * A NAMED UNCERTAINTY RATHER THAN A BOOLEAN, because one sentence cannot be
			 * true of every row that is missing something and the row has to say which
			 * it is:
			 *
			 *  - `"prefix"` — the row does not start where the answer starts. SET when
			 *    the row was minted from a frame's own delta with no text of its own
			 *    (a turn joined mid-stream: the producer sends deltas only, so an empty
			 *    body says nothing about what came before). What the viewer knows is
			 *    that it holds nothing before this chunk, so the caption states
			 *    exactly that.
			 *  - `"interrupted"` — the row may have a hole in it. SET by the two paths
			 *    where a receipt lost continuity across a row that already held text:
			 *    a snapshot seed whose delta cannot be placed after what the row holds
			 *    (`applyEvent`'s `seed` option), and a gap that reached
			 *    `markLiveRecordsTruncated`. Neither the withheld frame nor the gap
			 *    says whether anything was actually lost, and the row's own earlier
			 *    text IS on screen — so the caption must claim a possible hole rather
			 *    than a missing prefix (design round 1, D2).
			 *
			 * CLEARED by the two sources that state the whole text: `message_end`, whose
			 * message is the assembled final text, and a durable history row, which is
			 * whole by construction (`durableRecord` builds every record from the
			 * journal and never sets this). The append path clears it too, on the frame
			 * that carries a non-empty body — that frame IS the running whole text, so
			 * the claim would otherwise outlive the text it qualifies.
			 *
			 * A fact about the TEXT rather than about the transport: the receipt gap that
			 * provokes it is transient, and the row says so itself rather than the pane
			 * saying it about every row.
			 */
			truncated?: "prefix" | "interrupted";
			/**
			 * The wire cursor of the last `message_update` frame folded onto this
			 * row, or absent when every frame that painted it carried none (a seed
			 * folded with no snapshot cursor in hand, a caller that folds bare
			 * events).
			 *
			 * WHY A ROW HOLDS THE STREAM'S OWN POSITION. Deltas are fragments of an
			 * ordered stream, and the frame's `(epoch, seq)` IS that order: the seq
			 * is assigned once, at publish, and a RE-DELIVERY (a receipt replay
			 * after a reconnect, a flush from a dead stream interleaved with its
			 * successor's) carries the ORIGINAL seq rather than a new one. Holding
			 * the last folded seq is what lets `message_update` refuse a frame the
			 * row has already consumed instead of appending its fragment a second
			 * time — the corruption class the operator photographed as "some chunks
			 * are not in the proper overlap/order", where a re-sent fragment lands
			 * twice in the text (and a short trailing fragment re-applied per
			 * re-delivery grows a run that was never in the message at all).
			 *
			 * THE PREMISE IS THE PRODUCER'S, CONFIRMED THERE BEFORE IT WAS RELIED ON
			 * HERE: `DesktopSessionBridge.publish` stamps `epoch`/`seq` once at
			 * publish and `events()` replays stored frames verbatim from its ring
			 * buffer (filtered by `after_seq`), so a re-delivery carries the ORIGINAL
			 * cursor; the epoch rotates only with a facade rebuild
			 * (`server/utils/desktop_sessions.py`, the local-operator repo).
			 *
			 * STAMPED BY EVERY LIVE FRAME THAT WRITES A ROW, including the settled
			 * `message_end` one - a settled row is exactly what an older history
			 * page competes with, so the stamp is what lets
			 * `pageRowIsOlderThanLiveRow` refuse that page. `applyHistoryPage` does
			 * NOT stamp (a durable row's position is the journal's, not the wire's),
			 * so a row that only ever arrived from a page carries no cursor and
			 * keeps durable-wins-by-id.
			 *
			 * Per-EPOCH, because a replaced owner restarts the numbering: the
			 * comparison is only meaningful within one epoch, and a frame from a
			 * new epoch is always accepted.
			 */
			frame?: DeltaFrame;
			/** An idle owner closed the stream without delivering the message's end. */
			inferredTurnEnd?: TurnIdentity;
			/** Provider stop reason when settled: refusal/error/aborted change ink. */
			stopReason: string | null;
			error: boolean;
	  }
	| {
			kind: "tool";
			id: string;
			/**
			 * Original React mount identity preserved across `supersedes_tool_call_id`
			 * rekey (`tool:compose:0` -> `tool:call_xyz`). Keeping the initial key on
			 * the record lets the transcript preserve the exact DOM instance across
			 * promotion without remounting `ToolRow` or replaying `.lo-transcript-arrival`.
			 */
			mountKey?: string;
			ts: number;
			toolCallId: string;
			toolName: string;
			/** Local queue id, null for a known non-request, absent for legacy results without a verdict. */
			queuedAskId?: string | null;
			/** Relayed queue id (`ask(relay=...)`), kept separate from local `queuedAskId`. */
			relayedAskId?: string | null;
			/** The model's own `i` narration, when it wrote one. */
			intent: string | null;
			args: Record<string, unknown> | null;
			/**
			 * compose -> queued -> running -> done.
			 *
			 * `composing` is the model still DICTATING the arguments; `queued` is the
			 * producer's terminal dictation frame (`ToolCallComposeEvent.
			 * dictation_complete`) saying the writing stopped and the call has not
			 * started — it may wait a long while behind a sibling's execution group
			 * before it does. Both are unsettled; only `composing` claims the model is
			 * still writing, and neither has an execution clock.
			 */
			phase: "composing" | "queued" | "running" | "done";
			argumentBytes: number;
			/**
			 * The harness's own verdict that this call will NEVER run, or `null`.
			 *
			 * Set from `ToolCallComposeEvent.not_run_reason`, which is the only
			 * statement such a call ever gets: a call parked at planning (invalid
			 * arguments, an unknown tool, a duplicate id) or skipped by steering
			 * deliberately has no `tool_execution_start`/`_end` — the API server pairs
			 * tool records by id, so a synthetic start would claim the tool ran. The
			 * composing surface is therefore the only one that announced the call and
			 * the only one that can honestly settle it.
			 *
			 * It is a SEPARATE field from `isError` on purpose: the call did not fail,
			 * it was never sent to a tool, and a row that reported it as a tool result
			 * would claim an outcome that never existed. The reason is the whole
			 * content of the fact and names what stopped it.
			 */
			notRunReason: string | null;
			/**
			 * The FAULT_* class of that verdict (`not_run_kind`), or `null`.
			 *
			 * The vocabulary is the harness's own (`harness/types.py`'s FAULT_* set,
			 * produced by `loop.py`): `unknown_tool | invalid_arguments | duplicate_id |
			 * denied | gate_failed | skipped | aborted`. `null` is the no-verdict case
			 * every producer before the field, and every frame that is not the terminal
			 * never-run one, keeps - and every consumer reads it as today's behaviour.
			 *
			 * The class is what tells an INTERRUPT from a failure, and it is read here
			 * rather than sniffed from the reason text: `skipped` (steering redirected
			 * before the call ran) and `aborted` (the user stopped the turn) are the same
			 * two kinds the end events and the durable rows carry under
			 * `details.__fault`, and both settle as `interrupted` - while the planning
			 * faults (an unknown tool, invalid arguments, a duplicate id, a denied or
			 * failed gate) keep the failure treatment they already have, because those
			 * ARE failures.
			 */
			notRunKind: string | null;
			/**
			 * The call was never handed to a tool: it was parked with a verdict, or
			 * the turn died while it was still being dictated or waiting to run.
			 *
			 * A fact of its own, and NOT the same one as `notRunReason`: the verdict
			 * carries the harness's words, and a turn that dies leaves none — the TUI
			 * settles that row with the `never sent · N composed` record and no error
			 * text at all (`app.py::_retire_live_tool_cards` retires every live card
			 * through `ToolCard.mark_interrupted`, which keeps the compose record for a
			 * card that was still composing or queued). Without the flag the row has
			 * nothing to say about a call that reached no tool: a clean turn end painted
			 * it as a SUCCESS with a tick, and an abort as an interrupt of a call that
			 * had not begun.
			 */
			neverSent: boolean;
			output: string | null;
			isError: boolean;
			durationS: number | null;
			/**
			 * Wall-clock ms when the call began EXECUTING, for the running row's
			 * live clock. `null` on any settled row, which reports the duration the
			 * backend measured instead.
			 *
			 * The row needs this because `durationS` is `null` for the whole life of
			 * a running call — it only arrives on `tool_execution_end` — so a row
			 * without it renders `0s` from start to finish and a two-minute call
			 * looks identical to a two-second one. The spec makes the ticking number
			 * load-bearing (`CLOCK_INTERVAL_S = 1.0`): an empty status column says
			 * "still running", and the clock is what says for how long.
			 *
			 * It is the EXECUTION start, not the compose start, so it measures the
			 * same span the settled `durationS` reports and the number does not jump
			 * when the row settles.
			 */
			startedAt: number | null;
			/**
			 * A closed turn proved no work remains, not how this call ended (or
			 * whether a last-seen queued call ever ran). Keep the start off the
			 * running clock so a later real result can still date its completion.
			 */
			unconfirmedStart?: number | null;
			/** Scope a later raw turn verdict to these receipts, not older turns. */
			unconfirmedTurn?: TurnIdentity & { unstarted: boolean };
			/** A linked live notice may only belong to a start in the current turn. */
			liveGeneration?: number;
			/**
			 * Ms epoch when the call COMPLETED, for the fold's wall-clock span.
			 *
			 * Stamped from the viewer's own end frame as `startedAt + durationS` —
			 * the producer's two numbers, added in the producer's clock — rather
			 * than this viewer's arrival instant: the seed for a call that settled
			 * while a viewer was away replays later, and dating the completion at
			 * that arrival would extend a run's span by however long the viewer was
			 * gone. `null` on a running call, on an end frame that stated no
			 * duration, and on EVERY row restored from the durable transcript: the
			 * durable tool payload persists `duration_s` and no stamps at all, so a
			 * run restored from history carries durations it cannot turn into a
			 * span — which is why the fold's header renders nothing for such a run
			 * rather than a sum dressed as a span.
			 */
			endedAt: number | null;
			/**
			 * Screenshots the call returned. This is what makes a browser-tool
			 * capture visible: the bytes are already on the wire in
			 * `tool_execution_end`, and until now the reducer dropped them.
			 */
			images: TranscriptImage[];
			/** Lines added, from the call's own `details`. Zero means unknown. */
			added: number;
			/** Lines removed, from the call's own `details`. Zero means unknown. */
			removed: number;
			/**
			 * The unified diff the call reported, one element per line, or `null`
			 * when it reported none.
			 *
			 * `write`/`edit` results carry `details = {path, added, removed, diff}`
			 * (`_diff_details`, tools/builtin.py:4863-4888) and the expanded row
			 * paints THIS rather than the arguments, because a `write`'s arguments
			 * are the whole new file content — the same change stated a second way,
			 * at full payload length. The backend omits `diff` entirely when nothing
			 * changed (`_diff_details` returns counts alone), so `null` here is a
			 * real statement: this call reported no change, and the row falls back
			 * to its arguments.
			 *
			 * Normalised by `diffFromDetails` rather than read inline: the extraction is
			 * the ported arithmetic's rule, not the reducer's, and it tolerates a
			 * malformed or unexpected payload (and a pre-joined string, which is
			 * defensive tolerance at an untyped boundary rather than a shape any
			 * producer sends — see `tool-row-model.ts`) without taking the row down.
			 */
			diff: string[] | null;
			/**
			 * Rendered diff rows the PRODUCER dropped from `diff`, from
			 * `details.diff_truncated_rows`; 0 when it dropped none (or the core
			 * predates the key). Those rows were never recorded, so the body states
			 * the count in a footer instead of offering to reveal them. Guarded by
			 * `preferDiffTruncatedRows`, the counters' absent-vs-stated rule.
			 *
			 * Optional only for hand-built fixtures (stories, tests) that predate
			 * it: every record this reducer builds states it, so a merge never
			 * flips the key between present and absent.
			 */
			diffTruncatedRows?: number;
			/**
			 * The full archived diff's descriptor (`details.diff_full`), parsed by
			 * `preferDiffFull`; null when there is none (complete preview, or a
			 * call recorded before the archive existed). It names the artifact
			 * only to the core: the renderer pages it by call id, so replaying a
			 * stored transcript reaches the same immutable rows without the
			 * artifact ever riding the transcript. Optional for the same
			 * hand-built-fixture reason as `diffTruncatedRows`.
			 */
			diffFull?: DiffFullDescriptor | null;
			/**
			 * Built ONLY from a host diff binding (`tool_call_diff_binding_v1`,
			 * see `diff-history-model.ts`): proof the host CAPTURED this nested
			 * write/edit's full diff, never the executor's completion. The row
			 * paints as a quiet receipt (no success/failure outcome, no counts) whose
			 * body is the full-diff pager. A live record for the same call is never
			 * replaced by one; it only gains the descriptor. Absent = false.
			 */
			captureOnly?: boolean;
			/**
			 * The call was still running when the turn was aborted, so it never
			 * reported an outcome of its own.
			 *
			 * Distinct from `isError` on purpose, and the TUI draws it with a third
			 * glyph for the same reason: a call the USER stopped did not fail, and
			 * reporting a deliberate interrupt as a failure blames the agent for the
			 * user's own decision.
			 */
			stopped: boolean;
			/**
			 * How a `send` call's delivery ended (`details.delivery.state`), or
			 * `null`/absent when the result states none - an old transcript, an old
			 * core, an unknown state, or any other tool.
			 *
			 * Separate from `isError` on purpose: the core flags `is_error` for
			 * `failed` alone, and `mailbox`/`unconfirmed` are settled, non-failure
			 * results the row paints amber. Optional so hand-built records (fixtures,
			 * stories) need not state it; absent reads exactly as `null`.
			 */
			delivery?: SendDeliveryState | null;
			/**
			 * A Team Bridge (`bridge`) call's display name for its destination, read
			 * from the RESULT (`bridgeLabelFromDetails`): the DM receipt's `direct
			 * message to <label> in bcv_…`, `channel_create`'s returned `name`, or a
			 * future core's `conversation_label`. Without it the row could only name
			 * the conversation by its opaque `bcv_` id, the defect the bridge row
			 * replaces. `null`/absent on every other tool and whenever the result
			 * names nothing; the row then falls back to the call's own `name`, the
			 * Team Bridge cache, and finally a kind word.
			 */
			bridgeLabel?: string | null;
			/**
			 * The `bridge` result's own fields (`ToolResult.details`: the receipt's
			 * `conversation_id`, `message_id`, `seq`, `destination_type`, `code`,
			 * `content`, …), which the row's tokens and its expansion read. The
			 * progress carrier below cannot hold them: it admits only the imagegen
			 * contract's shape. `null`/absent on every other tool.
			 */
			bridge?: BridgeResultFacts | null;
			/**
			 * The canonical progress payload the call's frames carried last, raw -
			 * the imagegen lane's `progress_details` shape on harness PR #2089
			 * (`stage`, `queue_position`, `progress_fraction`, `log_lines`, `error`,
			 * `error_type`; every key present on every frame, `null` when no producer
			 * supplied one). Written from three producers, one rule
			 * (`preferProgressDetails`): live `tool_execution_update` frames (the live
			 * half, self-replacing by contract), a settling result whose `details`
			 * carry the shape, and the durable row's
			 * `payload.provider_payload.details` - so a reloaded transcript and a live
			 * one read the same facts. A frame whose details the live-event budget
			 * stripped says nothing and keeps what the row held.
			 *
			 * THE REDUCER DOES NOT INTERPRET ITS KEYS. The one consumer is the
			 * generating card's adapter (`image-gen-card-model.ts`, the surface's
			 * single field-name reader); nothing else in the transcript paints from
			 * this. Optional so hand-built records (fixtures, stories) need not state
			 * it; absent reads exactly as `null`.
			 */
			details?: Record<string, unknown> | null;
			video?: VideoReceipt;
	  }
	| {
			kind: "notice";
			/** A durable completion marker, not an arbitrary renderer notice. */
			complete?: boolean;
			id: string;
			ts: number;
			text: string;
			/**
			 * The renderer-authored sentence as an id plus arguments, re-resolved at
			 * paint time so a language change reaches a record already in state
			 * (`notice-copy.ts` says why `text` alone cannot). Absent for sentences
			 * the backend wrote or that mirror the core byte-for-byte.
			 */
			copy?: NoticeCopy;
			/** Present only while the tool named by this transient instruction is running. */
			userAction?: Pick<
				DesktopUserActionNotice,
				"tool_call_id" | "code" | "params"
			>;
			level: "info" | "warning" | "error";
	  }
	| {
			kind: "custom";
			id: string;
			ts: number;
			customType: string;
			/** Structured hub facts survive replay without becoming a human turn. */
			receipt?: HubReceipt;
			/** Display-only Bridge facts; never a model-context admission grant. */
			bridgeReceipt?: BridgeReceipt;
			/** A credential transfer notice's display facts (`transfer-notice-model.ts`). */
			transferNotice?: TransferNotice;
			music?: MusicReceipt;
			video?: VideoReceipt;
			/** Original generation on receipt-less observer failures. */
			mediaJobId?: string;
			/** A watch unable to report changes is a warning, not a routine delivery. */
			monitorAlert?: true;
			/** Advisory display name only; never infer it from monitor output. */
			monitorName?: string;
			/**
			 * The detached job a `job_result` row settles (`details.job_id`), so an
			 * in-chat media card can find its own settlement by identity
			 * rather than by order (`music-generating-model.ts`).
			 */
			jobId?: string;
			/** Newer producers separate the verdict from a free-form job label. */
			jobStatus?: "completed" | "failed" | "cancelled" | "paused";
			jobLabel?: string;
			/** Relayed ask id carried by an `ask_relay` settlement note (`details.ask_id`). */
			relayAskId?: string;
			images?: TranscriptImage[];
			/** The row's rendered body, as persisted. */
			text: string;
			/**
			 * The § 7 tier this row paints at, decided here rather than in the view.
			 *
			 * A `session_incident` is the reason a turn DIED, so it is an error:
			 * the danger glyph and the danger label ink. Every other custom row is
			 * the harness telling the reader that something changed (a model switch,
			 * a recovered MCP server, a stored credential) or relaying a message,
			 * which is informational.
			 */
			level: "info" | "error";
			/**
			 * What the row paints where a tool row paints its action, and it is the
			 * MESSAGE rather than the row's type name: an incident's own error text,
			 * a statement's sentence, or a bulky relayed payload's first substantive
			 * line. See `customRow` for which type says what, and why.
			 */
			headline: string;
			/**
			 * Supporting text behind the row's disclosure, or `null` when the row has
			 * said everything it has to say — an incident's suggested action and tail
			 * sentence, or a relayed payload's whole body. `null` is also what makes
			 * the row a static line rather than a trigger revealing nothing.
			 */
			detail: string | null;
			/**
			 * An incident's classification (`mcp`, `rate-limit`, `cut-off`, …), which
			 * is its label: a scanning reader gets what KIND of failure next to the
			 * failure's own words. `null` on every other custom row.
			 */
			category: string | null;
			/**
			 * The `provider/model` the incident names in its head
			 * (`[session incident (anthropic/claude-opus-5)] rate-limit: …`), which the
			 * row paints in the ledger's machine-voice `object` column.
			 *
			 * It is carried because the harness's own advice for a rate limit is "tell
			 * the user which provider hit the limit", and for an operator running
			 * several providers that is the decision-relevant half of the row.
			 * `null` when the incident names none (every no-provider `cut-off`, and
			 * every non-incident custom row).
			 */
			provider: string | null;
			/**
			 * Structured provider-failure metadata emitted by newer cores on
			 * `session_incident` rows (`details.provider_failure`). Absent on older
			 * cores and every non-incident custom row.
			 */
			providerFailure?: ProviderFailureDetails;
			/** Validated account-limit evidence matching this incident's head. */
			providerLimit?: ProviderLimitEvidence;
			attribution: "user" | "agent" | "system";
	  }
	| {
			/**
			 * An inbound cross-session message (`lop send` between live sessions).
			 *
			 * Its own kind rather than a `custom` row, because what a `custom` row
			 * paints is `details.text` and a peer delivery's `details.text` is the
			 * MODEL-FACING provenance envelope. `peerFields` is what keeps it out of
			 * the record.
			 */
			kind: "peer";
			id: string;
			ts: number;
			/** The message as the peer wrote it. Never the envelope. */
			body: string;
			/** Advisory identity of the sender; any field may be empty. */
			sender: PeerSender;
	  }
	| {
			/**
			 * A scheduled-wake delivery receipt.
			 *
			 * A RECEIPT, not a call: a wake fires with no user keystroke, and before
			 * this kind the transcript showed the agent simply starting to work with
			 * nothing recording which wake caused it (the TUI's `WakeBlock`).
			 */
			kind: "wake";
			id: string;
			ts: number;
			/**
			 * The delivery verbatim: `<envelope>\n\n<prompt>`. The headline and the
			 * prompt are DERIVED from it at paint time (`receipt-row-model`), so the
			 * state holds what arrived rather than one rendering of it.
			 */
			text: string;
	  }
	| {
			/**
			 * A queued ask's RESPONSE receipt (`ask_response`, design §2.3/§4).
			 *
			 * Its own kind rather than a `custom` row for the reason `peer` gives: a
			 * `custom` row paints `details.text`, and this row's `text` is the
			 * MODEL-FACING report (`asks/render.response_text` — the question/answer
			 * listing the model is handed). A person reading back a conversation needs
			 * the questions and what they answered, not the envelope written for a
			 * model, so the structured half is what this record keeps and the row
			 * paints.
			 *
			 * ONE KIND FOR ALL THREE STATUSES, because the backend writes them as one
			 * custom type with one id (`asks/queue._response_message`): a decline is a
			 * response-shaped fact. What differs is the sentence and the ink, and that
			 * split happens at paint time (`askStatusText`) rather than in the fold.
			 */
			kind: "ask_response";
			id: string;
			ts: number;
			askId: string;
			/** Core's original request call id, not the call that answered it. */
			toolCallId?: string;
			/** `answered` | `late` | `declined` | `dismissed`. Read as a string, for the usual skew reason. */
			status: string;
			/**
			 * WHO settled it and WHY, as the row carries them (harness PR #2833).
			 *
			 * `by.surface` is the surface the backend recorded (`desktop`, `phone`,
			 * `terminal`) and `reason` is the operator's word on a dismissal
			 * (`answered_in_chat` | `moot`). Both are optional because every other status
			 * omits them and an older backend has never heard of them — the dismissed
			 * sentence's `askResponseSummary` branch reads absence as "no surface named"
			 * rather than inventing one.
			 */
			by?: { surface?: string; [key: string]: unknown } | null;
			reason?: string | null;
			/**
			 * The ask's questions, as the row carried them.
			 *
			 * Carried rather than looked up: the ask itself may be long gone from the
			 * live queue (that is the point of the durable log), so a row that read the
			 * queue would paint an empty receipt for exactly the answers a user most
			 * wants to find again.
			 */
			questions: AskResponseQuestion[];
			/** The answers, keyed by question id. A secret answer is `[<key>]`. */
			answers: Record<string, string[]>;
			/**
			 * The session no longer holds a credential this row announced
			 * (`secret_lost`, design §2.4). Stated ON THE ROW as well as in the text,
			 * because a card must not say "in hand" for a key that is gone — and the
			 * card cannot read the model's sentence to find out.
			 */
			secretLost: boolean;
	  }
	| {
			/**
			 * A queued ask's TIMEOUT notice (`ask_timeout`, design §2.5/§4).
			 *
			 * It says the deadline passed AND what the agent did about it - it went ahead
			 * without the answer - because "timed out" alone does not say whether anything
			 * is still waiting on the reader (`askTimeoutSummary`). The row is the user's
			 * one record of that moment, which is why it is a receipt of its own rather
			 * than a notice line.
			 */
			kind: "ask_timeout";
			id: string;
			ts: number;
			askId: string;
			/** The wait that actually happened, in seconds, as the queue measured it. */
			waitedS: number;
			urgent: boolean;
			/**
			 * The ask's questions persisted by core alongside the timeout receipt
			 * (`asks/queue.py` writes `details.questions`), so the timed-out card keeps
			 * the prompt visible without consulting the live queue. Empty on legacy
			 * journals written before the backend carried questions on `ask_timeout`.
			 */
			questions: readonly AskResponseQuestion[];
			/** Whether the deadline elapsed while the session runtime was stopped. */
			lapsedWhileStopped?: boolean;
	  }
	| {
			kind: "compaction";
			id: string;
			ts: number;
			text: string;
			/**
			 * The pass's FINGERPRINT: the `tokens_before` the pass reported, which
			 * both projections of one pass carry — the live id spells it
			 * (`compaction:<generation>:<before>:<after>`) and the durable entry has
			 * it in `payload.tokens_before`.
			 *
			 * WHY A FINGERPRINT RATHER THAN A CLOCK. The two projections are written
			 * by different clocks in a fixed order: the backend awaits
			 * `append_compaction` (ts = `time.time()`) and only then emits the settle
			 * event, and the renderer stamps the live line with `Date.now()` when it
			 * processes that frame — so the durable row is ALWAYS the older of the
			 * two, whichever arrives first (agent review round 4, R4-1: a
			 * time-ordered relation painted one pass as two rows in production). The
			 * fingerprint is the identity the pair actually shares, and it is the only
			 * key that cannot be confused by a second pass nearby.
			 *
			 * `undefined` when the pass reported no figure — an older transcript, or a
			 * row written before `tokens_before` existed. That is what the window
			 * fallback in `collapseSettledCompactions` is for.
			 */
			before?: number;
	  }
	| {
			/**
			 * One answer's supplement block (turn-supplements memo §2.8, lane U-b).
			 *
			 * KEYED BY ANCHOR (`supplement:<anchor>` — see
			 * `supplement-model.ts::supplementRecordKey`), not by journal entry id:
			 * one job writes a row per beat and version, and every one of them
			 * resolves to THIS record, so the block can never paint twice under one
			 * answer. The newest (version, rank) wins; older replays are refused.
			 *
			 * A STATEMENT row: it reports what the turn produced rather than doing
			 * the turn's work, so the fold keeps it outside the condensed span
			 * (`isStatementRow`) exactly as the design requires.
			 */
			kind: "supplement";
			id: string;
			ts: number;
			/** The final assistant message id this block attaches to. */
			anchor: string;
			job: string;
			version: number;
			/** The journaled vocabulary plus the live-only `running`/`cancelling`. */
			state: SupplementRowState;
			files: readonly SupplementFile[];
			/** How many qualified files the featured cap held back (the "N more"). */
			filesMore: number;
			/** Up to `MORE_MAX` of the held-back paths, same denylist as `files`. */
			more: readonly string[];
			components: readonly SupplementComponent[];
			/**
			 * The generated sounds the job referenced, from `details.sounds` on
			 * `supplement_v1` rows (`SupplementSound`: attachment digest, MIME, title,
			 * duration). EMPTY on older rows, and an empty list renders NOTHING - the
			 * Sounds section has no stub state, because a heading with no sound under
			 * it would claim the turn produced one (the harness writes `sounds` only
			 * when it did).
			 */
			sounds: readonly SupplementSound[];
			/**
			 * Pinned or answer-named deliverables the core refused (name + reason,
			 * never a path), plus the count past the core's 10-entry bound. Optional
			 * because rows and fixtures older than 2026-11-03 carry neither; both
			 * read as "nothing withheld".
			 */
			withheld?: readonly SupplementWithheld[];
			withheldMore?: number;
			/** `superseded` renders nothing; a job-level failure renders its line. */
			error: string;
			/**
			 * The failed line's typed cause (`provider_<kind>`, the allowlisted
			 * vocabulary), bounded by the reader; "" when absent or unknown, and the
			 * row then paints the bare failure sentence (memo §2.8).
			 */
			cause: string;
			/** Additive typed facts; old rows keep generic failure copy. */
			model?: string;
			attempts?: readonly string[];
			detail?: readonly string[];
			dismissed: boolean;
			/**
			 * Whether a LIVE beat for a non-terminal state has been applied in this
			 * view: the stale-row rule's `job_live` input. A cold reader — a reload, a
			 * restarted runtime — holds rows with no beat, and a non-terminal row then
			 * paints `cancelled · Retry` instead of spinning forever (§2.4/§2.8).
			 */
			live: boolean;
	  }
	| {
			/**
			 * Server-projected placeholder for one contiguous collapsed span inside a
			 * condensed history page (`features.condensed_history >= 1`). Carries the
			 * exact structural bits needed for `walkTurns`, `cyclesOf`, `visibleRecords`,
			 * and `planRun` parity without transferring raw tool payloads before expand.
			 */
			kind: "collapsed_segment";
			id: string;
			ts: number;
			/** Epoch-ms end timestamp from `seg.last_ts` (when positive) for time-proximity clustering and tooltip windows. */
			lastTs?: number;
			segmentKey: string;
			firstId: string;
			spanStartId: string;
			spanEndId: string;
			/** Actual exclusive before_id, not the layout's fallback sourcePrecedes. */
			spanBeforeId?: string;
			firstSeq?: number;
			lastSeq?: number;
			rowCount: number;
			paintableCount: number;
			sawWork: boolean;
			isStep: boolean;
			closesQuietly: boolean;
			quietCloseId: string | null;
			afterAnswer: boolean;
			completed: boolean;
			hasNarrationRows: boolean;
			allCrossSession: boolean;
			labelKind: SegmentLabelKind | null;
			actionCount: number;
			failedCount: number;
			workedSeconds: number | null;
			partial: boolean;
			complete: boolean;
			crossSessionActionCount: number;
			crossSessionWorkedSeconds: number | null;
			actionBuckets: readonly { name: string; op?: string; count: number }[];
			/** Ordered, deduplicated model intent phrases for the collapsed span (optional on older cores). */
			intents?: readonly string[];
			/** Sanitised display name for a single incoming peer/hub/bridge receipt (optional on older cores). */
			receiptSender?: string | null;
			group: Omit<QuietGroup, "rowIds"> | null;
			internal: InternalEpisodeFacts | null;
			/** Preserved only when stated by Core; omitted falls back to `internal !== null`. */
			hasInternalOrigin?: boolean;
			exitsReceiptContext?: boolean;
			media: readonly TranscriptImage[];
			mediaCount: number;
			stampTs: number | null;
			carriesTurnHead: boolean;
			/** Present after partial expansion of a >400-row / >1.5 MiB segment. */
			continuationAfterId?: string;
			remainingRows?: number | null;
			/**
			 * Record ids already hydrated from this partially-expanded placeholder so
			 * `planRun` excludes only this placeholder's own hydrated chunks (never
			 * unrelated sibling rows) when avoiding double-counting.
			 */
			hydratedIds?: readonly string[];
	  };

/**
 * The core's clipped-row marker, carried onto whichever record its entry
 * became (`durableRecord`), so the row paints its "showing X of Y" line or,
 * for a withheld row, a placeholder (`clipped-row.tsx`). Absent on every row
 * that fit its read.
 */
export type ClippedStamp = {
	/**
	 * `entryId` is the JOURNAL entry's id, kept beside the marker because a
	 * record's own `id` can be a canonical tool-call id: the ref re-mint reads
	 * `around_id=<entry id>`, never the call id.
	 */
	clipped?: DesktopClippedRow & { entryId: string };
};

/**
 * Sparse execution-invocation boundary stamp: set (`true`) only on the first
 * paintable work/trigger record of a new invocation (from `entry.invocation_start`
 * on durable/delta rows or from a live `agent_start` boundary), omitted
 * everywhere else so existing record shapes stay byte-identical.
 */
export type InvocationStamp = {
	invocationStart?: boolean;
};

export type TranscriptRecord = TranscriptPayloadRecord &
	JournalPosition &
	ClippedStamp &
	InvocationStamp & {
		/**
		 * This live row was stamped behind a PENDING ECHO (`stampArrival`): its side
		 * relative to that echo is a guess until its own journal coordinate lands.
		 * `heldArrivalIds` keeps it out of paint until then - the view shows it
		 * once, on the side the journal proved (operator report 2026-12-30, form 2).
		 */
		arrivalBesideEcho?: boolean;
		/**
		 * Only a historySpan admission can attest to membership. Share the tuple
		 * across its chunk, not a list of every ID ever read. The cache measures
		 * it with the row; 0 -> 1 marks a cut without changing its byte weight.
		 */
		spanOrigin?: readonly [
			generation: string,
			start: string,
			end: string,
			cut: 0 | 1,
		];
	};

export type AskResponseQuestion = {
	id: string;
	question: string;
	secret?: boolean;
	/** Absent on old or malformed receipts; [] positively means free text. */
	options?: { label: string }[];
};

export type TranscriptState = {
	/** A tail wholly inside the child cannot identify its first message yet. */
	fork?: { at: number; reached: boolean };
	/**
	 * `spanStartId`s already hydrated via `applyHistorySpan` in the current
	 * `journalGeneration`. Enforces the hydrated-wins invariant: a later
	 * reconnect snapshot or `refreshTail` carrying condensed placeholders must
	 * never re-collapse a span the reader has already expanded.
	 */
	hydratedSpans?: ReadonlySet<string>;
	/**
	 * Record ids born live or locally in this view (optimistic sends, live SSE
	 * frames, live seeds, and non-reset catch-up deltas). Preserved when a
	 * durable history page merges over the same id so side-conversation cutoff
	 * filtering can distinguish child-originated rows from unindexed cold
	 * history-page rows while `journal_order_state` is `"building"`.
	 */
	liveRecordIds?: ReadonlySet<string>;
	/** Non-rendered, bounded profile prunes awaiting their older native target. */
	profileHistoryPending?: readonly PendingProfileHistoryReplacement[];
	/** Order revision is independent of turn generation, view epoch and planner facts. */
	journalMode?: boolean;
	journalGeneration?: string;
	journalPositions?: Map<string, SourceCoordinate>;
	journalCallOwners?: Map<string, string>;
	/** Each call's index in its owner's `tool_calls`: the committed sibling order. */
	journalCallSlots?: Map<string, number>;
	orderRevision?: number;
	orderNeedsReconcile?: boolean;
	/** Distinct incoming domain wakes a building-index repair once ready. */
	orderWantedGeneration?: string;
	/** Ready-wake identity: dispatch witnesses settle old debt without erasing a
	 * distinct wake during the read. Not a second source revision counter. */
	orderDemand?: { generation?: string };
	/**
	 * The PEER-SOURCE lane marker: true while the last source commit of this
	 * conversation came from a DECLARED peer consumer. It gates every
	 * peer-specific admission rule (facts rank but do not stamp, releases need
	 * bodies, resets preserve unrelated holds); a local conversation - and a
	 * conversation the catalogue has not placed - never carries it, so the
	 * local lane stays byte-for-byte the pre-contract one. A moved-home session
	 * is written back to false by its next local commit: once the owner is this
	 * machine, the local lane's own semantics are the honest ones again.
	 */
	journalPeerSource?: boolean;
	/**
	 * PER-ID BODY DEBT: raw ids whose loaded body is not admitted under the
	 * current source domain. Value = the order revision the debt was stamped
	 * at. Stamped by every facts-only commit (a coordinate is not a body), for
	 * every loaded row on a domain rotation (old bodies are suspect by
	 * construction), and by family-less recovery-delta rows (unattested text);
	 * cleared only by a same-generation body admission, a proven-absent answer
	 * (`journalSourceVoid`) or a cleared view. Never stored ON a record, so
	 * carrying debt never relabels anything it owes.
	 */
	journalBodyOwed?: Map<string, number>;
	/**
	 * PROVEN ABSENCE under the current domain (the payload purpose's `missing`
	 * partition, and the lookup's named missing ids). Distinct from an unsafe
	 * or budget-deferred body, which stays owed. A void id is not re-asked
	 * without a new causal fact (a rotation or a fresh admitted body), which is
	 * what keeps "missing" from becoming a token retry loop.
	 */
	journalSourceVoid?: Set<string>;
	/**
	 * TRUTHFUL READINESS: a declared availability read answered `building` and
	 * no ready fact arrived within the client's bounded wave. Set only by that
	 * expiry, cleared by any ready source fact or an explicit user retry; the
	 * repair never polls, so this is a statement, not a state that self-heals.
	 */
	journalSourceUnavailable?: boolean;
	/** Ordered oldest -> newest. */
	records: TranscriptRecord[];
	/** id -> index for O(1) coalescing; rebuilt on every structural change. */
	index: Map<string, number>;
	/**
	 * Sparse candidates from local sends, carried with cached paint even after
	 * the owner has ACKed delivery. Read through `index`: a page or cache trim
	 * can settle or drop a candidate without having to update this list. The
	 * next send compacts it, so settled sends do not accumulate across turns.
	 */
	echoCandidates?: readonly string[];
	/** The new-chat press, not an inference from an empty or partial viewport.
	 * As with echoCandidates, only a still-painted, non-durable row qualifies. */
	openingSendId?: string;
	/** Backend generation of the turn currently in flight, if any. */
	generation: number;
	/** Owner generation is scoped separately from the bridge's receipt cursor. */
	turnAuthority?: {
		ownerEpoch?: string;
		retiredOwners?: ReadonlySet<string>;
		projection?: TurnProjection;
		/** A mid-turn join may know only a legacy physical generation, not a raw start. */
		generationFromSeed?: true;
		/** Latest raw work boundary, not the clock of a frontend projection. */
		seen?: DeltaFrame;
		closed?: DeltaFrame;
		closedGeneration?: number;
		/** An idle resync withdrew the live claim without proving a logical end. */
		detached?: DeltaFrame | true;
	};
	/** Sparse call IDs; avoid scanning the transcript when no user-action notice exists. */
	toolActionCalls?: ReadonlySet<string>;
	/**
	 * Set on live `agent_start` and consumed by the first newly-appended
	 * paintable work/trigger record of that invocation (stamping
	 * `invocationStart: true` on that record) so consecutive silent/non-`no_reply`
	 * wakes never merge their active timer or intents. Sparse (omitted when
	 * false) and reset on `agent_end`, authoritative/replace history pages,
	 * `applyLiveSeed`, and receipt gaps.
	 */
	pendingInvocationStart?: boolean;
	/**
	 * A compaction pass is in flight, from `compaction_start` to `compaction_end`.
	 *
	 * A BOOLEAN ON THE TRANSCRIPT rather than a latch in app state, because the
	 * two facts that end it are transcript facts: the settling frame, and the
	 * replacement of the transcript the claim was made against. It is what the
	 * working line's `compacting context` rung reads; see `COMPACTING_ACTIVITY`
	 * in `working-line-model.ts` for what outranks it and why a dead transport
	 * SUPPRESSES the rung instead of clearing the flag.
	 *
	 * EVERY WAY IT IS CLEARED, enumerated because a claim that outlives its pass
	 * is a claim nobody can vouch for (review round 1, R3 asked for this list to
	 * be true rather than asserted): `compaction_end` — success, or the same
	 * frame with `success: false` — applied BEFORE that case's idempotence guard,
	 * so a replay still retires a claim it has already painted for; the pass's own
	 * DURABLE row, refused or otherwise, which is projected by `durableRecord`;
	 * `agent_start`, because a turn cannot begin under a live pass; a replaced
	 * transcript (`replaceTranscript`/`clearView` keeps it, a rebuild does not);
	 * `markLiveRecordsTruncated`, which is the gap path — the same receipt gap that
	 * used to call `dropLiveRecords`, and which withholds the claim for the same
	 * reason (`dropLiveRecords` survives for `paint-cache.ts`'s in-flight filter,
	 * where a cached streaming row could never advance); and `applyLiveSeed`, whose
	 * clear is the "a reconnect must not resurrect a claim" half.
	 *
	 * THE ONE SEQUENCE WITH NO EVENT TO KEY ON, stated rather than papered over:
	 * a pass whose `compaction_end` frame is lost with no observed receipt gap,
	 * over an idle session that never reconnects, never reads history and sends
	 * nothing, leaves the rung standing until one of those happens. There is no
	 * frame to key a retirement on — the backend emits the end once — so the
	 * honest repair is a timeout this pure reducer cannot own, or a backend
	 * replay. Neither is in this change; QA round 1 could not reproduce the
	 * sequence (the mock's pass cannot lose a single frame) and the reviewer's
	 * mutation runs cover every transition above.
	 */
	compacting: boolean;
	/**
	 * When the standing claim began, on this reader's clock, or 0 when there is
	 * none.
	 *
	 * WHY IT IS STAMPED RATHER THAN INFERRED. A durable outcome row retires the
	 * claim, and "has this reader painted the row" is a fact about the INDEX
	 * rather than about the pass: an older page merged by `load older` carries a
	 * compaction outcome the reader has never painted, and retired a pass that
	 * was still running — killing both the rung and the composer's hint mid-pass
	 * (review round 2, NEW-1). The stamp is the pass's own start, so an outcome
	 * OLDER than it is somebody else's pass and retires nothing. Both clocks are
	 * this machine's: the runtime is local, and its `ts` is the same wall clock
	 * the frame arrived on.
	 */
	compactingSince: number;
	/**
	 * Bumped by every wholesale view reset — the `/clear` contract, which paints
	 * an empty view over a session that is still on the backend.
	 *
	 * WHY A COUNTER RATHER THAN A FLAG. A scheduled read cannot ask "was the view
	 * cleared since I was scheduled" of `records.length === 0`: an empty view is
	 * also a session that has not loaded yet, and a session that was never
	 * non-empty. Comparing the epoch it captured with the epoch on the view is the
	 * only honest answer, and `/clear` inside the read's window otherwise put the
	 * cleared rows back on a screen the user had just emptied (review round 3,
	 * U11/Q7/R3-7).
	 */
	viewEpoch: number;
	/**
	 * Wall-clock ms of the last `/clear`, or `undefined` if the view has never
	 * been cleared.
	 *
	 * WHY THIS EXISTS, and it is a MEASUREMENT rather than a theory. A cleared view
	 * must admit the outcome row of the pass the read exists for and no earlier
	 * pass's. The first attempt scoped that to the READ's own instant (the command
	 * receipt), on the reasoning that a pass's row cannot be written before the
	 * receipt that started it. Measured on a real runtime, that is false for the
	 * fast path: refusing an empty conversation takes no model call, so
	 * `_record_compaction_refusal` wrote the row 24 ms BEFORE the client even held
	 * the HTTP response — and the renderer takes its `since` after receiving it, so
	 * every such refusal fell outside the scope and the pane stayed silent (QA
	 * round 7's Q15, reproduced here on a real serve rather than a mock).
	 *
	 * The clear instant is the boundary the rule actually needs: a pass whose
	 * receipt was sent after the clear writes its row after the clear, whatever the
	 * write-to-receipt gap is, and a pre-clear pass's row is before it by
	 * construction. It is deliberately NOT a tolerance window — that would be a
	 * clock guess standing in for a fact the state can hold.
	 */
	clearedAt?: number;
	/** Oldest durable entry id; the cursor for `sessions.history` paging. */
	oldestId: string | null;
	/** A legacy opening with hidden agent context can page before its first display row. */
	hiddenAgentContextPage?: boolean;
	/**
	 * The instant (ms; 0 = none) of the journal entry `oldestId` names, STORED
	 * beside it rather than derived from it.
	 *
	 * WHY IT IS STORED. The cursor is a JOURNAL ENTRY id, and the entry is not
	 * necessarily a record: silent `session_spend.v1` customs never become one,
	 * and a tool result is keyed `tool:<callId>` rather than by its entry id. The
	 * cursor used to be compared by looking `oldestId` up among the records, so at
	 * 7 of the 11 page boundaries of the reported 1233-entry journal the lookup
	 * failed and a re-applied tail page replaced the cursor with its own first
	 * entry - the reader was thrown back to the newest page and every later
	 * "load earlier" asked for rows it already held. A stored instant is the
	 * comparison a tail-type read needs (`applyHistoryPage`, rule 4) and it has no
	 * lookup to fail.
	 */
	oldestTs: number;
	hasMore: boolean;
	/**
	 * Call id -> the arguments that call was made with, accumulated across every
	 * page and live event seen so far.
	 *
	 * WHY THIS OUTLIVES A PAGE. A durable tool row carries the RESULT and not the
	 * arguments: the arguments live on the paired assistant row's `tool_calls`.
	 * Those two entries are usually adjacent, so a map built per page finds them
	 * — but not always, and when it misses, the row settles with `args: null`,
	 * `summaryFromArgs` falls back to the tool name, and the row loses the object
	 * column that is its whole identity (the TUI reference: the command runs
	 * nearly the full width because it is the fact the row exists to carry).
	 *
	 * Two ways they separate, both real. A page BOUNDARY can fall between the
	 * assistant row and its results. And on reconnect the backend evicts
	 * `tool_execution_start` for any call whose `_end` survived the live-event cap
	 * (`frontend_state.py`, `LIVE_EVENT_END_ROWS_MAX`), so the seed keeps the end
	 * — which has no args — and drops the start, which is the only live carrier of
	 * them. That is what produced the run of nine identical unlabelled `bash`
	 * rows in this PR's own evidence.
	 *
	 * The data is not the limitation: `arguments` is present on 100% of
	 * `tool_calls` across 26,973 real tool rows. Only the lookup window was too
	 * narrow, so it is widened to the session rather than the page, and a later
	 * page can backfill a row an earlier one painted blank.
	 *
	 * The value is what the session knows about the call: `arguments` as above,
	 * plus `anchoredAt` — epoch ms of the frame or durable row that STATED the
	 * call, i.e. roughly when it was composed. `anchoredAt` is a POSITION, not a
	 * label: the seed can be handed a settling frame for a call made hours
	 * earlier (`tool_execution_end` carries no clock at all, and the start that
	 * did is deleted from the seed by the same fold that appends the end), and
	 * the durable row that named the call is then the only statement of WHEN it
	 * happened. See `seededClock`.
	 */
	argsByCall: Map<string, Record<string, unknown>>;
};

export const EMPTY_TRANSCRIPT: TranscriptState = {
	records: [],
	index: new Map(),
	generation: 0,
	compacting: false,
	compactingSince: 0,
	viewEpoch: 0,
	oldestId: null,
	oldestTs: 0,
	hasMore: false,
	argsByCall: new Map(),
};

/**
 * Whether a fault class names an INTERRUPT rather than a failure.
 *
 * The one rule both readings of the interrupted state share: the terminal
 * never-run frame's `not_run_kind` and an end result's `details.__fault` come
 * from one vocabulary (`harness/types.py`'s FAULT_* set), and exactly two of its
 * values mean the call was stopped rather than broken - `skipped` (steering
 * redirected before it ran) and `aborted` (the user stopped the turn). Keeping
 * the pair in one exported predicate is what stops the live path, the durable
 * path and the row's outcome ladder from ever disagreeing about which kinds they
 * recognise; a third caller added later reads it rather than restating it.
 *
 * Everything else - `execution`, the model faults, the gate outcomes, and a
 * value a future core adds - is `false`, which is today's behaviour, the safe
 * direction for a vocabulary that may grow.
 */
export function isInterruptedFault(fault: unknown): boolean {
	return fault === "skipped" || fault === "aborted";
}

/**
 * One frame's `args`, when it has any, as a plain object.
 *
 * The wire is untyped at this boundary, so anything that is not a non-array
 * object (absent, `null`, a string a provider sent in place of the object) is
 * treated as "this frame says nothing" rather than reaching `summaryFromArgs`
 * as a value whose `Object.entries` would enumerate something meaningless.
 */
function frameArgs(value: unknown): Record<string, unknown> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

/**
 * The arguments a call was made with, from whichever source still carries them.
 *
 * Three producers know them and not one of them is reliable alone:
 *
 *   1. `tool_execution_start` — the only LIVE frame that carries `args`.
 *   2. the durable assistant row's `tool_calls` — accumulated into
 *      `TranscriptState.argsByCall`, which is the only source that survives a
 *      page boundary or an evicted start.
 *   3. the settling frame itself, which carries none today but may in future
 *      (a runtime that echoes `args` on `tool_execution_end`).
 *
 * WHY A SETTLING ROW NEEDS THIS AT ALL. `tool_execution_end` is
 * `{tool_call_id, tool_name, result, duration_s, is_error}` — no `args` — and
 * it is the frame a viewer joining a turn ALREADY IN FLIGHT is handed for every
 * call that finished before it arrived: `frontend_state._fold_live_event` keeps
 * the end and drops the start it replaces (`live = [item for item in live if
 * item.get("tool_call_id") != call_id]`), and the same file caps the seed at
 * `LIVE_EVENT_END_ROWS_MAX = 100` ends. So the seed is a list of argument-less
 * ends, and a row painted from one had no object column at all: it fell through
 * to the output's first line, which for `bash` is the literal string
 * `exit code: 0`. A whole turn of rows then said nothing about what ran.
 *
 * Precedence is frame, then row, then session map. The frame wins because it is
 * the newest statement about THIS call; the map loses because it is the oldest
 * and can be stale about a re-issued id.
 */
function knownArgs(
	state: TranscriptState,
	callId: string,
	event: Record<string, unknown>,
	current: TranscriptRecord | undefined,
): Record<string, unknown> | null {
	return (
		frameArgs(event.args) ??
		(current?.kind === "tool" ? current.args : null) ??
		frameArgs(state.argsByCall.get(callId)?.arguments)
	);
}

/**
 * Returns a non-blank intent string from an untrusted wire/args slot, or null.
 * Keeps later frames that omit or blank `intent` from erasing an intent that an
 * earlier compose/start frame (or recovered `args.i`) already established.
 */
function nonEmptyIntent(value: unknown): string | null {
	if (typeof value !== "string") return null;
	return value.trim().length > 0 ? value : null;
}

/*
 * The wire block is the SHARED contract type, not a second local spelling: a
 * document block added there must reach this reducer without being copied by
 * hand, or the two shapes drift and a durable row loses a field one side knows
 * (agent review round 1, manager finding).
 */
type ContentBlock = CanonicalContentBlock;

/**
 * Whether a content block is an image, on EITHER wire shape.
 *
 * `type` cannot be the discriminant. The transcript encoder dumps with
 * `exclude_defaults=True` and `type` IS the pydantic default on every content
 * model, so it is absent from every durable row — the encoder's own comment
 * (`session/transcript.py:215-218`) says to identify an image by `data`, never
 * by `type`. A durable image block is therefore one of exactly
 * `{attachment, mime_type}` (the normal case, over the 1 KiB externalisation
 * floor) or `{data}` (under it), while a durable TEXT block is `{text}`.
 *
 * The old predicate tested `type === "image"` alone, which is true only of a
 * LIVE event — the owner dumps events without `exclude_defaults`. So
 * "N images attached" appeared while a turn was in flight and never once after
 * a reload. Verified against real transcripts on this machine: 6398 tool-role
 * and 192 user-role blocks whose keys are exactly `(attachment, mime_type)`,
 * with no `type` on any of them.
 */
function isImageBlock(block: ContentBlock | undefined): boolean {
	if (!block) return false;
	if (block.type === "image") return true;
	if (typeof block.attachment === "string" && block.attachment) return true;
	// A `data` key with no `type` is the sub-floor durable image. A text block
	// never carries `data`, so this cannot swallow one.
	return typeof block.data === "string" && block.data.length > 0;
}

/**
 * The media family of an OUTPUT ARTIFACT block, or null for anything else.
 *
 * The same durable-detection rule as `isImageBlock`, one layer up: `type` is
 * absent from every durable row, so an artifact is identified by a `kind` in
 * the contract's vocabulary PLUS at least one media fact
 * (`content_type`/`attachment`/`source_url`). The companion rule lives in the
 * harness (`harness.types.coerce_content_blocks`, which routes exactly these
 * shapes to `AttachmentContent` before the wire models parse) — the two must
 * agree on the shape or the row renders one way in the app and another in
 * the harness.
 *
 * A bare `kind` with no media fact is NOT an artifact: tool arguments and
 * details payloads are free-form JSON, and a stray `kind` field must not
 * turn a text block into a phantom picture.
 */
function artifactKind(
	block: ContentBlock | undefined,
): "image" | "video" | "audio" | null {
	if (!block) return null;
	const kind = block.kind;
	if (kind !== "image" && kind !== "video" && kind !== "audio") return null;
	if (
		typeof block.content_type === "string" ||
		typeof block.attachment === "string" ||
		typeof block.source_url === "string"
	)
		return kind;
	return null;
}

/** A finite number from the wire, or null: free-form JSON admits anything. */
function numberOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Text of a canonical message: concatenated text blocks. */
export function messageText(message: Record<string, unknown> | undefined) {
	const content = message?.content;
	if (!Array.isArray(content)) return "";
	return (
		(content as ContentBlock[])
			// Excluded explicitly rather than by the `type` default, for BOTH block
			// families. A typeless durable image used to pass this filter and
			// contribute `""`, which was harmless only by accident; an artifact
			// block has no `text` and no `type` either, so the same accident would
			// repeat for it. Excluding both here is the shared fix.
			.filter(
				(block) =>
					block && !isImageBlock(block) && artifactKind(block) === null,
			)
			.filter((block) => (block.type ?? "text") === "text")
			.map((block) => block.text ?? "")
			.join("")
	);
}

/**
 * The image blocks of one message, as view-ready records.
 *
 * Identity is the point of the second argument. This surface repaints per
 * token and `shallowEqual` compares by reference, so a freshly built array
 * would fail the equality gate on every frame and re-render every image row of
 * the transcript per delta. `previous` is the array the record already holds:
 * when the extracted contents are identical, THAT array is returned, so the
 * record's `images` field keeps its reference and the gate holds.
 */
function extractImages(
	message: Record<string, unknown> | undefined,
	recordId: string,
	previous?: TranscriptImage[],
): TranscriptImage[] {
	const content = message?.content;
	if (!Array.isArray(content))
		return previous?.length ? previous : EMPTY_IMAGES;
	const images: TranscriptImage[] = [];
	for (const block of content as ContentBlock[]) {
		const kind = artifactKind(block);
		// A DOCUMENT block is not an image even when it carries a digest: the
		// externalized form sets `attachment`, which is also `isImageBlock`'s
		// durable-image signal, so without this the file would render as a broken
		// picture (contract v1 §2/§5).
		if (block.type === "document") continue;
		if (kind === null && !isImageBlock(block)) continue;
		/*
		 * PICTURES, VIDEOS AND SOUNDS, TOGETHER (review round 1 F2's rule, walked
		 * forward). The filter admits a video artifact because the RENDER for one
		 * now exists (the imagegen card's done body mounts each entry by its KIND,
		 * a video through the digest-fed player), and it admits AUDIO for the same
		 * reason in its own lane: `canonical-audio.tsx` is the sound player's seat,
		 * mounted by the card's done body AND by the tool row's media block. What
		 * F2 forbade was admitting a kind no render could play — an `<img>` handed
		 * video bytes fails decode into a false "unavailable" receipt — so the
		 * seats that still draw pictures only (the fold strip, the two media
		 * blocks, the lightbox) filter by `isPictureRef`, and the player seats are
		 * the mounts that read the other two kinds.
		 */
		const entry: TranscriptImage = {
			// Position among IMAGE-ish blocks only, so a text block appearing
			// between two pictures cannot renumber them and remount both. An
			// artifact counts in the same walk (its id would otherwise collide
			// with the next image's).
			id: `${recordId}:${images.length}`,
			data: typeof block.data === "string" && block.data ? block.data : null,
			attachment:
				typeof block.attachment === "string" && block.attachment
					? block.attachment
					: null,
			mimeType:
				(typeof block.content_type === "string" && block.content_type) ||
				(typeof block.mime_type === "string" && block.mime_type) ||
				"image/png",
		};
		if (kind !== null) {
			// Artifact metadata, additive over the legacy shape. `kind` set here
			// and ONLY here: its absence is the legacy-image signal every
			// consumer already handles.
			entry.kind = kind;
			entry.width = numberOrNull(block.width);
			entry.height = numberOrNull(block.height);
			entry.sizeBytes = numberOrNull(block.size_bytes);
			entry.durationS = numberOrNull(block.duration_s);
			entry.name =
				typeof block.name === "string" && block.name ? block.name : null;
			entry.sourceUrl =
				typeof block.source_url === "string" && block.source_url
					? block.source_url
					: null;
		}
		images.push(entry);
	}
	if (images.length === 0) return EMPTY_IMAGES;
	if (previous && sameImages(previous, images)) return previous;
	return images;
}

/** One shared empty array, so "no images" is always the same reference. */
const EMPTY_IMAGES: TranscriptImage[] = [];

/** Only a named, final answer can own citation photos. Don't promote legacy
 * inline images, tool artifacts or provider URLs into this gallery. */
function answerPhotos(
	message: Record<string, unknown>,
	id: string,
	previous?: TranscriptRecord,
) {
	if (!Array.isArray(message.content)) return;
	const content = message.content.filter(
		(block) =>
			block?.kind === "image" &&
			isDigest(block.attachment) &&
			!block.data &&
			!block.source_url,
	);
	if (!content.length) return;
	const images = extractImages(
		{ content },
		id,
		previous?.kind === "assistant" ? previous.images : undefined,
	);
	return images.length ? { images } : undefined;
}

/** One shared empty array, so "no files" is always the same reference. */
const EMPTY_DOCUMENTS: TranscriptDocument[] = [];

/**
 * The document blocks of one message, as view-ready records.
 *
 * Same reference-preservation rule as `extractImages`: this surface repaints per
 * token and `shallowEqual` compares by reference, so an identical extraction
 * returns the array the record already holds.
 *
 * The legacy shape is admitted too (contract v1 §2): a row written before the
 * discriminator existed carries `filename` + `mime_type` + an `attachment`
 * digest and no `type`, which `coerce_content_blocks` routes as a document. The
 * UI reads the same two spellings so a replayed old row and a live one are one
 * record shape.
 */
/**
 * Exported for `scripts/attachment-files.test.mjs`: the mapping is a pure
 * function over a row's content, and testing it through a mounted transcript
 * would test React rather than the contract.
 */
export function extractDocuments(
	message: Record<string, unknown> | undefined,
	recordId: string,
	previous?: TranscriptDocument[],
): TranscriptDocument[] {
	const content = message?.content;
	if (!Array.isArray(content))
		return previous?.length ? previous : EMPTY_DOCUMENTS;
	const documents: TranscriptDocument[] = [];
	for (const block of content as ContentBlock[]) {
		const legacy =
			typeof block.filename === "string" &&
			typeof block.mime_type === "string" &&
			typeof block.attachment === "string" &&
			block.type === undefined;
		if (block.type !== "document" && !legacy) continue;
		documents.push({
			id: `${recordId}:doc:${documents.length}`,
			attachment:
				typeof block.attachment === "string" && block.attachment
					? block.attachment
					: null,
			filename:
				typeof block.filename === "string" && block.filename
					? block.filename
					: (block.name ?? "Attached file"),
			mimeType: block.mime_type ?? "application/octet-stream",
			path: typeof block.path === "string" && block.path ? block.path : null,
			storedPath:
				typeof block.stored_path === "string" && block.stored_path
					? block.stored_path
					: null,
			bytes: typeof block.bytes === "number" ? block.bytes : 0,
			...(block.injection ? { injection: block.injection } : {}),
		});
	}
	if (documents.length === 0)
		return previous?.length ? previous : EMPTY_DOCUMENTS;
	if (previous && sameDocuments(previous, documents)) return previous;
	return documents;
}

/** Field-by-field equality over the document list, for the reference gate. */
function sameDocuments(
	a: readonly TranscriptDocument[],
	b: readonly TranscriptDocument[],
): boolean {
	if (a.length !== b.length) return false;
	return a.every((entry, index) => {
		const other = b[index];
		return (
			entry.id === other.id &&
			entry.attachment === other.attachment &&
			entry.filename === other.filename &&
			entry.mimeType === other.mimeType &&
			entry.path === other.path &&
			entry.storedPath === other.storedPath &&
			entry.bytes === other.bytes &&
			entry.injection === other.injection
		);
	});
}

/**
 * How much artifact metadata an array carries — non-null fields, summed.
 *
 * A score rather than a flag because `kind` alone is not richness: a BARE
 * artifact (kind + digest, no dimensions/name) and a fully described one both
 * carry `kind`, and preferring "has kind" either way cannot tell which side
 * learned more. The comparison this feeds is "which array is more
 * informative", so it counts what there is to know.
 */
function metadataScore(images: TranscriptImage[]): number {
	let score = 0;
	for (const image of images) {
		if (image.kind !== undefined) score += 1;
		if (image.width != null) score += 1;
		if (image.height != null) score += 1;
		if (image.sizeBytes != null) score += 1;
		if (image.durationS != null) score += 1;
		if (image.name != null) score += 1;
		if (image.sourceUrl != null) score += 1;
	}
	return score;
}

/**
 * Pick between two arrays of the SAME pictures — the record's current array
 * and a freshly extracted one, in either direction.
 *
 * Three rules, in order, each pinning a measured failure:
 *
 *  1. An empty side never wins over a non-empty one. The reconnect rule the
 *     extractor's guard carried before this helper existed: a replayed end
 *     whose bytes the live budget stripped carries no image blocks at all,
 *     and letting it win would discard a resolvable digest the row already
 *     held.
 *  2. The side carrying MORE artifact metadata wins. Measured across both
 *     directions in review round 1 (F1): `applyHistoryPage`'s tool coalesce
 *     pinned the bare live array, so a durable row's dimensions/name never
 *     landed; and a replay whose metadata fields were dropped demoted a rich
 *     row to bare. Equal scores fall through to the caller's preference.
 *  3. Otherwise the caller's `prefer` side wins, preserving each call site's
 *     original preference: the live arm prefers the freshly extracted array
 *     (its bytes are already decoded in this renderer), the durable coalesce
 *     keeps the live array (sparing a re-fetch at the moment a turn settles).
 *
 * Identical contents return `current` by REFERENCE, which is the identity
 * gate's whole point: a replayed row must not repaint the images it already
 * holds.
 */
function pickImages(
	incoming: TranscriptImage[],
	current: TranscriptImage[],
	prefer: "incoming" | "current",
): TranscriptImage[] {
	if (current.length === 0) return incoming;
	if (incoming.length === 0) return current;
	if (sameImages(incoming, current)) return current;
	const incomingScore = metadataScore(incoming);
	const currentScore = metadataScore(current);
	if (incomingScore !== currentScore)
		return incomingScore > currentScore ? incoming : current;
	return prefer === "incoming" ? incoming : current;
}

/**
 * The live arm's spelling of `pickImages`: prefer the freshly extracted array,
 * with the empty-never-wins and metadata-never-demoted rules applied there.
 *
 * "This event carried no image blocks" and "this call produced no images" are
 * different claims, and only the second should be able to clear a row. The
 * reconnect seed makes the difference load-bearing: the backend strips image
 * bytes out of `live_events`, so a replayed `tool_execution_end` legitimately
 * arrives with nothing where a resolvable digest already sits.
 */
function preferExisting(
	next: TranscriptImage[],
	previous: TranscriptImage[],
): TranscriptImage[] {
	return pickImages(next, previous, "incoming");
}

function sameImages(a: TranscriptImage[], b: TranscriptImage[]) {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (
			a[i].id !== b[i].id ||
			a[i].data !== b[i].data ||
			a[i].attachment !== b[i].attachment ||
			a[i].mimeType !== b[i].mimeType ||
			// Artifact metadata participates in equality: a live frame that
			// lacked dimensions must be REPLACED by the durable row that
			// carries them (the reserved box would otherwise stay stale), and
			// identity is what decides whether the view repaints at all.
			a[i].kind !== b[i].kind ||
			a[i].width !== b[i].width ||
			a[i].height !== b[i].height ||
			a[i].sizeBytes !== b[i].sizeBytes ||
			a[i].durationS !== b[i].durationS ||
			a[i].name !== b[i].name ||
			a[i].sourceUrl !== b[i].sourceUrl
		)
			return false;
	}
	return true;
}

const BUCKET_COUNT = 128;
const BUCKET_MASK = BUCKET_COUNT - 1;

function hashStringKey(key: string): number {
	let hash = 2166136261;
	for (let i = 0; i < key.length; i += 1) {
		hash ^= key.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return hash >>> 0;
}

/**
 * Immutable 128-bucket persistent Map for `argsByCall` and `index`.
 *
 * Replaces per-event `new Map(state.argsByCall)` / `withIndex(records)` full
 * clones (O(N^2) across thousands of tool calls) with single-bucket structural
 * sharing (~N/128 per write) while keeping prior `TranscriptState` snapshots
 * strictly immutable and preserving `instanceof Map` compatibility.
 */
class PersistentStringMap<V> extends Map<string, V> {
	private readonly buckets: (Map<string, V> | null)[];
	private readonly entryCount: number;

	constructor(buckets?: (Map<string, V> | null)[], entryCount = 0) {
		super();
		this.buckets =
			buckets ?? new Array<Map<string, V> | null>(BUCKET_COUNT).fill(null);
		this.entryCount = entryCount;
	}

	static fromMap<V>(source: Map<string, V>): PersistentStringMap<V> {
		if (source instanceof PersistentStringMap) return source;
		if (source.size === 0) return new PersistentStringMap<V>();
		const buckets = new Array<Map<string, V> | null>(BUCKET_COUNT).fill(null);
		for (const [key, value] of source) {
			const idx = hashStringKey(key) & BUCKET_MASK;
			let bucket = buckets[idx];
			if (!bucket) {
				bucket = new Map<string, V>();
				buckets[idx] = bucket;
			}
			bucket.set(key, value);
		}
		return new PersistentStringMap<V>(buckets, source.size);
	}

	override get size(): number {
		return this.entryCount;
	}

	override get(key: string): V | undefined {
		return this.buckets[hashStringKey(key) & BUCKET_MASK]?.get(key);
	}

	override has(key: string): boolean {
		return this.buckets[hashStringKey(key) & BUCKET_MASK]?.has(key) === true;
	}

	withEntry(key: string, value: V): PersistentStringMap<V> {
		const idx = hashStringKey(key) & BUCKET_MASK;
		const existing = this.buckets[idx];
		const had = existing?.has(key) === true;
		const nextBucket = existing ? new Map(existing) : new Map<string, V>();
		nextBucket.set(key, value);
		const nextBuckets = this.buckets.slice();
		nextBuckets[idx] = nextBucket;
		return new PersistentStringMap<V>(
			nextBuckets,
			had ? this.entryCount : this.entryCount + 1,
		);
	}

	withEntries(
		entries: readonly (readonly [string, V])[],
	): PersistentStringMap<V> {
		if (entries.length === 0) return this;
		const nextBuckets = this.buckets.slice();
		const cloned = new Uint8Array(BUCKET_COUNT);
		let count = this.entryCount;
		for (let i = 0; i < entries.length; i += 1) {
			const [key, value] = entries[i];
			const idx = hashStringKey(key) & BUCKET_MASK;
			let bucket = nextBuckets[idx];
			if (cloned[idx] === 0) {
				bucket = bucket ? new Map(bucket) : new Map<string, V>();
				nextBuckets[idx] = bucket;
				cloned[idx] = 1;
			}
			const target = bucket as Map<string, V>;
			if (!target.has(key)) count += 1;
			target.set(key, value);
		}
		return new PersistentStringMap<V>(nextBuckets, count);
	}

	/**
	 * True when `other` agrees with this map on every entry's PROJECTED fact
	 * (`project`) AND holds the same key set. A map and its `withEntry` /
	 * `withEntries` successor share every untouched bucket by reference, so
	 * only buckets whose references differ are compared entry by entry - the
	 * check is O(changed), not O(size).
	 *
	 * WHY A PROJECTION. The journal order ranker reads exactly one fact from
	 * `argsByCall` — a call's `anchorId` — and a live tool start learns
	 * arguments for a call that had no entry at all. Comparing map identities
	 * treated that additive write as an ordering change and pushed every live
	 * tool append onto the O(N log N) full ranker.
	 */
	agreesOnProjection(
		other: Map<string, V>,
		project: (value: V | undefined) => unknown,
	): boolean {
		if ((other as unknown) === this) return true;
		if (!(other instanceof PersistentStringMap)) {
			if (this.entryCount !== other.size) return false;
			for (const [key, value] of this) {
				if (!other.has(key)) return false;
				if (project(other.get(key)) !== project(value)) return false;
			}
			return true;
		}
		const peer = other as PersistentStringMap<V>;
		for (let i = 0; i < BUCKET_COUNT; i += 1) {
			const a = this.buckets[i];
			const b = peer.buckets[i];
			if (a === b) continue;
			if (a) {
				for (const [key, value] of a) {
					if (project(b?.get(key)) !== project(value)) return false;
				}
			}
			if (b) {
				for (const key of b.keys()) {
					if (!a?.has(key) && project(b.get(key)) !== project(undefined))
						return false;
				}
			}
		}
		return true;
	}

	override *entries(): ReturnType<Map<string, V>["entries"]> {
		for (let i = 0; i < this.buckets.length; i += 1) {
			const bucket = this.buckets[i];
			if (!bucket) continue;
			yield* bucket.entries();
		}
	}

	override *keys(): ReturnType<Map<string, V>["keys"]> {
		for (let i = 0; i < this.buckets.length; i += 1) {
			const bucket = this.buckets[i];
			if (!bucket) continue;
			yield* bucket.keys();
		}
	}

	override *values(): ReturnType<Map<string, V>["values"]> {
		for (let i = 0; i < this.buckets.length; i += 1) {
			const bucket = this.buckets[i];
			if (!bucket) continue;
			yield* bucket.values();
		}
	}

	override [Symbol.iterator](): ReturnType<
		Map<string, V>[typeof Symbol.iterator]
	> {
		return this.entries();
	}

	override set(_key: string, _value: V): this {
		throw new TypeError("PersistentStringMap is immutable");
	}

	override delete(_key: string): boolean {
		throw new TypeError("PersistentStringMap is immutable");
	}

	override clear(): void {
		throw new TypeError("PersistentStringMap is immutable");
	}

	override forEach(
		callbackfn: (value: V, key: string, map: Map<string, V>) => void,
		thisArg?: unknown,
	): void {
		for (let i = 0; i < this.buckets.length; i += 1) {
			const bucket = this.buckets[i];
			if (!bucket) continue;
			for (const [key, value] of bucket) {
				callbackfn.call(thisArg, value, key, this);
			}
		}
	}
}

function withStringMapEntry<V>(
	source: Map<string, V>,
	key: string,
	value: V,
): Map<string, V> {
	return PersistentStringMap.fromMap(source).withEntry(key, value);
}

function withStringMapBatch<V>(
	source: Map<string, V>,
	entries: readonly (readonly [string, V])[],
): Map<string, V> {
	if (entries.length === 0) return source;
	return PersistentStringMap.fromMap(source).withEntries(entries);
}

function withIndex(records: TranscriptRecord[]): TranscriptState["index"] {
	const buckets = new Array<Map<string, number> | null>(BUCKET_COUNT).fill(
		null,
	);
	let uniqueCount = 0;
	for (let position = 0; position < records.length; position += 1) {
		const id = records[position].id;
		const idx = hashStringKey(id) & BUCKET_MASK;
		let bucket = buckets[idx];
		if (!bucket) {
			bucket = new Map<string, number>();
			buckets[idx] = bucket;
		}
		if (!bucket.has(id)) uniqueCount += 1;
		bucket.set(id, position);
	}
	return new PersistentStringMap<number>(buckets, uniqueCount);
}

/**
 * Keep the FURTHEST-advanced frame cursor of the two, never a regression.
 *
 * WHY IT CAN REGRESS WITHOUT THIS. The seed fold carries the SNAPSHOT's own
 * cursor, and a snapshot can state a position BEHIND a row that live frames
 * already advanced (a re-attach whose snapshot was cut earlier). Stamping the
 * snapshot's cursor over the row's own would move the row's position backwards,
 * and then a re-delivery of a frame between the two would pass the gate and
 * append a fragment the row already consumed — the exact corruption the cursor
 * exists to refuse. So a stamp is only ever an advance: within one epoch the
 * higher seq wins, and a new epoch always wins (a replaced owner restarts the
 * stream, and the old numbering means nothing beside the new).
 */
function advancedFrame(
	current: DeltaFrame | undefined,
	incoming: DeltaFrame | undefined,
): DeltaFrame | undefined {
	if (!incoming) return current;
	if (!current || incoming.epoch !== current.epoch) return incoming;
	return incoming.seq >= current.seq ? incoming : current;
}

/**
 * The same records in TIME order, ties broken by the position each already had
 * — EXCEPT the tail block a pending send holds (below), which keeps arrival
 * order until the owner's row states where it sits.
 *
 * The rule the durable page is ordered by, shared so the live seed places a row
 * by the SAME rule rather than a second one: a row the seed dates from a real
 * clock belongs where that time belongs, and `upsert` appends an unknown id —
 * right for a row arriving now, wrong for one the seed itself dated to hours
 * ago.
 *
 * WHERE THE PAGE ALREADY USED THIS RULE, and what changed when it became shared:
 * the sort this replaced read a position from `base.records` and fell back to
 * one from the INCOMING page, so for an exact-millisecond tie between a painted
 * row and an arriving page row it compared two different index spaces (`base`
 * position against page position) and could sort the arriving row ABOVE the row
 * already on screen — the opposite of what that sort's own comment promised.
 * Reading every position from the list being sorted is what makes "an existing
 * row cannot be displaced by an arriving page row" true, so sharing the rule is
 * a deliberate, one-case behaviour change in the page merge rather than the pure
 * refactor this originally read as. A probe against the reducer at main shows
 * `a1,a2,b1,a3` where this produces `a1,a2,a3,b1`, and
 * `scripts/transcript-reducer.test.mjs` pins the order this produces.
 *
 * WHY A PENDING ECHO IS NOT SORTED BY ITS STAMP (operator report, 2026-09-26):
 * "after sending a message, additional messages will load and my message ends
 * up out of order" — the bubble above assistant content that preceded it. A
 * local echo's `ts` comes from THIS renderer's clock; every page and seed row
 * carries the owner's. While the page (or seed) is still owed nothing is
 * painted to compare against, so the echo is stamped with the client's `now`
 * and any row that lands afterwards carrying an owner stamp ahead of that
 * clock (a remote owner, a client whose clock trails — or any row the runtime
 * dates ahead of the reader) sorted BELOW the echo: the just-sent message
 * rendered above content that preceded it, and stayed there until something
 * happened to re-sort again.
 *
 * The fix is not another stamp bound (`monotonicStamp` in #534 bounds an echo
 * against rows painted AT STAMP TIME; rows landing afterwards are exactly what
 * it cannot see). While the owner has stated no position for the message, NO
 * clock comparison can decide its place — the two stamps come from different
 * clocks, and any cap the echo borrowed can be exceeded by a row that lands
 * later (agent review round 1, F1) — so the send holds a TAIL BLOCK instead:
 *
 * - `provisional` marks the row whose position the owner has not stated. It
 *   is set on EVERY echo (`appendPendingUser`), over an empty transcript or a
 *   painted cache — "transcript non-empty" was never the boundary (review
 *   round 1, F1/F3: an echo over a few cached rows, or over a notice-only
 *   transcript, faces the same unchecked clock). It is cleared only when an
 *   owner-stamped row names the id: the durable page row replaces the record
 *   and it takes its canonical place. A live `message_start` that merely
 *   RESTATES the message clears `local` (the owner has the message; the
 *   store's unknown-outcome delivery read depends on exactly that) but NOT
 *   `provisional` — on a reconnect its replay folds BEFORE the snapshot's
 *   page, and ending the hold there put the echo above the page's pre-send
 *   rows (review round 1, F2).
 * - At every merge a tail block is cut from the list being sorted: every
 *   provisional row, plus every row ADMITTED while one was pending (its
 *   position in the list is past the earliest provisional row's) that THIS
 *   merge may not place on the owner's side of the send. Non-block rows keep
 *   the time order they always had; block rows keep arrival order; every
 *   non-block row sorts above every block row — so the queued page's pre-send
 *   rows land above the echo, and a row admitted after it (a live answer)
 *   never lands above it, whatever the two clocks say.
 *
 * WHICH MERGES MAY PLACE A ROW, and why it is a CLOSURE test rather than a
 * statement about the row (operator report, 2026-10-06: a remote turn's answer
 * rendered ABOVE the question that prompted it, live-only, healed by a
 * remount). The order must be total for a held send until its durable row
 * arrives, and only two kinds of merge can be trusted to rank a row against
 * the echo:
 *
 *   - CARRIAGE. The merge replaces the echo's own record with an owner
 *     projection of the same id — a durable page row, or a delta row naming
 *     that id. The hold ENDS in that merge, the block dissolves with it, and
 *     everything sorts by owner instants: the total order is the owner's from
 *     there on, and `provisional` is gone with the record it belonged to.
 *   - A CONTIGUOUS OWNER WINDOW. A page READ — the snapshot's history, the
 *     reconcile and tail reads — is a contiguous range of the owner's
 *     journal: if it crosses the send it carries the echo's own durable row
 *     and ends the hold in the same merge, and until that arrives the rows it
 *     carries are the journal IN FRONT of the send (agent review round 1, F1).
 *     That contiguity is the premise, not a convenience: the caller asserts it
 *     at `applyHistoryPage` (`statedByOwner`), and every caller but one leaves
 *     it on.
 *   - THE SAME WINDOW, WHEN IT PROVES THE SEND IS BEHIND THE PANE. A
 *     contiguous window can bound the send's place without carrying it:
 *     when its OLDEST entry is strictly newer than the echo's stamp — the
 *     window is journal-older than its whole range — while the pane's own
 *     range spans the send (an owner-stated row older than the stamp and ANY
 *     row newer than it, including a streamed row or another pending echo),
 *     the echo leaves the block to
 *     rank by its stamp, whether the window lands beyond the pane or among
 *     rows the pane already streamed. Carriage is unchanged and still lands
 *     the owner's exact slot. This is the discharge (operator report,
 *     2026-10-11 — a send that aged out of the loaded window stayed pinned at
 *     the trailing edge across every re-open, and the operator's pane was
 *     CURRENT when they looked); the rule, its three conjuncts and the pinned
 *     case each conjunct answers live on `releasedEchoes`.
 *
 * NOTHING ELSE CLOSES. A `history_delta` is a FILTERED id set — "rows that
 * were never streamed here" — and a filter is not a range: it can carry the
 * answer of a turn while the send's own row is absent (the send WAS streamed,
 * so the filter excludes it), which is the inversion the report photographed.
 * A non-`reset` delta therefore forfeits above-standing and merges into the
 * block. A seed row states a position only with an ON-SCREEN PRE-ECHO ANCHOR —
 * an anchored settle whose composing row sits at or before the frontier
 * (`seededLiftable`) — because a row anchored to something the echo already
 * follows is inside the turn the echo started, not in front of it; a raw start
 * and a settle with no anchor row in hand are admitted at their stated time
 * but join the block while a hold stands.
 *
 * The hold's PIN has exactly one ending: the echo's id observed as a DURABLE
 * row (a page row, or a delta row naming it) — CARRIAGE — which replaces the
 * record and returns it to the owner's order. Not a live restating
 * `message_start` (F2 above), and not a settled send in the store: delivery is
 * `local`'s axis and position is this one, so a store that merely KNOWS the
 * owner took the message must not be asked to decide where it sits. The
 * DISCHARGE is not a second ending of the same kind: it ends the block's
 * RANKING of a send a window has already bounded (`releasedEchoes`), and the
 * released record is still this app's echo until carriage replaces it.
 *
 * WHY A BLOCK AND NOT A COMPARATOR CASE: the relations are not a total order.
 * [pre-send row dated +40s, echo, live answer dated +5s] asks for
 * pre-send < echo < answer while the stamps say answer < pre-send; any
 * pairwise rule that honours both asks closes a cycle, and an inconsistent
 * comparator leaves the result to comparison order — the one thing an order
 * may not be. Cutting the block makes the comparison total again (class
 * first, then the key the class owns), and it is the shape the single-echo
 * case already had — "after every canonical row, arrival order among several"
 * — widened from "the echoes" to "the rows the send left unresolved".
 *
 * WHAT THE BLOCK GIVES UP, stated rather than left for a reviewer to find:
 * - A replay frame for a row that will turn out to be PRE-send sits after the
 *   echo until the page states it — durable wins, and it then sorts by its
 *   own stamp; the correction arrives with the merge that owns it.
 * - The same compromise now covers a merging `history_delta` row and a seed
 *   row without a pre-echo anchor: a pre-send row inside a filtered delta, or
 *   a call the seed dates that really did run before the send, sits under the
 *   echo until a page states it — and then returns to its own time, which is
 *   the visible correction rather than a wrong order left standing.
 * - A row whose durable form never arrives (a settled streaming row) keeps
 *   the arrival position it was admitted at; once no provisional row remains
 *   the block dissolves and everything sorts by stamps again.
 * - A PRE-send page row SKEWED past the pane's own span, landing while the
 *   pane already carries a post-send row, ranks by its stamp — below the
 *   echo — until the merges that state the send's own row land, exactly as a
 *   replay frame above does; carriage then returns the exact slot
 *   (`releasedEchoes` names this trade beside the rule, and
 *   `transcript-strand-hold.test.mjs` pins it).
 *
 * Ties keep the order they already had, so this can never reshuffle two rows
 * that state the same instant while the reader is looking at them. No lookup and
 * no fallback: every record's position is the one it arrives with, which is what
 * makes an unknown id unrepresentable here rather than something to default.
 */
const NO_OWNER_IDS: ReadonlySet<string> = new Set();

/**
 * Is this record a held send? ONE spelling, shared by the frontier, the sort
 * and `seededLiftable`'s anchor walk.
 *
 * `provisional` is the hold; `appendPendingUser` sets it on every echo and the
 * owner's stamped row — or the discharge (`releasedEchoes`) — is what clears
 * it. `local` deliberately does NOT
 * participate: the live restating `message_start` clears `local` (delivery —
 * `peekLocalEcho`'s "owner" is the store's test) while the position hold must
 * survive it (review round 1, F2).
 */
function isPendingEcho(record: TranscriptRecord): boolean {
	return record.kind === "user" && record.provisional === true;
}

/**
 * The request ids of every send whose row is still this pane's own echo — held
 * in the tail block (`provisional`) or discharged from it but not yet replaced
 * by the owner's record (`local`) — the ids an id-anchored owner read
 * (`sessions.history` with `aroundId`) can settle by carriage.
 *
 * WHY THE PANE HAS TO ASK (operator report, 2026-11-30, session
 * `727c04e9a051`): a message sent while the owner was busy is SPOOLED and
 * recorded minutes later, when the owner's drain runs it. By then the pane
 * holds rows newer than the press, and nothing it already reads carries the
 * send's own durable row: a delta excludes rows it streamed, a tail read stops
 * short of it once the reply turn has produced enough rows, and the discharge
 * (`releasedEchoes`) needs a window whose OLDEST row is newer than the press.
 * So the echo stayed tail-pinned with its press-time label, BELOW the user's
 * later message that a tail read had placed. The owner's record for the id is
 * the only authority for the row's slot and instant; this names which ids to
 * ask it about, and carriage (`applyHistoryPage` replacing the record) does
 * the rest.
 *
 * A DISCHARGED ECHO IS INCLUDED: the discharge fixes the RANKING only, by the
 * press-time stamp, so without the owner's record the row would keep the
 * press time as its label for good — and for a spooled send that is minutes
 * before the instant the owner actually delivered it. A failed send's echo is
 * included too, harmlessly: the owner has no row for it, and a read that does
 * not name the id merges nothing.
 *
 * EMPTY IN THE JOURNAL LANE: there the held ids already ride every read as
 * `orderIds` and the source position places them (`journalOrderedRecords`),
 * so a second mechanism for the same question would be two answers.
 */
export function unsettledEchoIds(state: TranscriptState): string[] {
	return state.journalMode ? [] : paintedEchoIds(state);
}

function paintedEchoIds(state: TranscriptState): string[] {
	let keepNeighbour = false;
	const ids = (state.echoCandidates ?? []).filter((id) => {
		const row = state.records[state.index.get(id) ?? -1];
		if (row?.kind !== "user") return false;
		// In the journal lane a third press must not prune the registered
		// neighbour that still places its predecessor (`alignEchoRanks`).
		const pending = !isDurableOwnerRow(row);
		const keep = pending || keepNeighbour;
		keepNeighbour = state.journalMode === true && pending;
		return keep;
	});
	// Preserve the visible order for a pass whose first read can carry later IDs.
	return ids.sort(
		(a, b) => (state.index.get(a) ?? 0) - (state.index.get(b) ?? 0),
	);
}

/**
 * The position of the earliest pending echo in `records`, or `Infinity` when
 * none is held.
 *
 * SHARED WITH THE SEED'S LIFT RULE rather than restated there: `seededLiftable`
 * asks whether an anchor row sits at or before "the frontier", and an answer
 * computed from a second definition of the frontier would be a second opinion
 * about where the block begins — the class of drift this module's shared-rule
 * comments all exist to prevent.
 */
function pendingEchoFrontier(records: TranscriptRecord[]): number {
	let frontier = Number.POSITIVE_INFINITY;
	records.forEach((record, position) => {
		if (isPendingEcho(record) && position < frontier) frontier = position;
	});
	return frontier;
}

function withLiveRecordId(
	existing: ReadonlySet<string> | undefined,
	id: string,
): ReadonlySet<string> {
	if (existing?.has(id)) return existing;
	const next = new Set(existing);
	next.add(id);
	return next;
}

function withTimeOrder(
	records: TranscriptRecord[],
	/**
	 * The ids THIS merge may place on the owner's side of a held send: a
	 * contiguous page's durable rows (`applyHistoryPage`), and the seed rows
	 * anchored to an on-screen pre-echo row (`applyLiveSeed`'s
	 * `seededLiftable`). It is a CLOSURE claim — the caller's, never the row's
	 * — and the doctrine above says who may make one; the contrast that matters
	 * at this parameter is that a merge with NO ids to pass merges INTO the
	 * block instead.
	 */
	ownerIds: ReadonlySet<string> = NO_OWNER_IDS,
	orderState?: TranscriptState,
	tailAppended = false,
): TranscriptRecord[] {
	// The doctrine below is the explicit OLD-backend fallback. Negotiated
	// source positions have their own transitive policy; no ts hybrid/guess.
	if (orderState?.journalMode) {
		let journalInput = records;
		// When a contiguous history page (or anchored seed) lands while an
		// unplaced provisional user echo is already painted (e.g. cold `/btw`
		// send before a `"building"` snapshot), `byId` appends the incoming rows
		// behind the echo. Without ordinals yet, both would rank in group 1 by
		// array index, pinning the echo ABOVE all loaded history and chaining
		// loaded history behind it in `stampArrival`. Hoist contiguous owner rows
		// ahead of the provisional tail block — mirroring legacy `inTailBlock` —
		// and give unanchored local provisional echoes their predecessor witness
		// so a partial `journal_order_ready` wake cannot jump the echo back above
		// still-unplaced history.
		if (!tailAppended && ownerIds.size > 0) {
			const frontier = pendingEchoFrontier(records);
			if (frontier < records.length) {
				// A page replacing a later press is not older, newly loaded
				// history. Keep its slot beside the other sends until the ranker
				// can compare their positions, even on a mixed history page.
				const sends = new Set(orderState.echoCandidates);
				const hoistable = (row: TranscriptRecord) =>
					ownerIds.has(row.id) &&
					!isPendingEcho(row) &&
					!sends.has(row.id) &&
					!(row.sourceAdmissionAnchor && sends.has(row.sourceAdmissionAnchor));
				let hasHoistableOwner = false;
				for (let i = frontier + 1; i < records.length; i += 1) {
					const record = records[i];
					if (hoistable(record)) {
						hasHoistableOwner = true;
						break;
					}
				}
				if (hasHoistableOwner) {
					const beforeTail: TranscriptRecord[] = [];
					const tailBlock: TranscriptRecord[] = [];
					for (let i = 0; i < records.length; i += 1) {
						const record = records[i];
						const inTail =
							isPendingEcho(record) || (i > frontier && !hoistable(record));
						if (inTail) tailBlock.push(record);
						else beforeTail.push(record);
					}
					if (!orderState.journalPeerSource && beforeTail.length > 0) {
						const predecessorId = sendPredecessor({
							...orderState,
							records: beforeTail,
						});
						if (predecessorId !== undefined) {
							for (let i = 0; i < tailBlock.length; i += 1) {
								const row = tailBlock[i];
								if (
									isPendingEcho(row) &&
									row.sourceAdmissionAnchor === undefined
								) {
									tailBlock[i] = freezeRecordDeep({
										...row,
										sourceAdmissionAnchor: predecessorId,
									});
								}
							}
						}
					}
					journalInput = [...beforeTail, ...tailBlock];
				}
			}
		}
		const ordered = journalOrderedRecords(
			orderState,
			journalInput,
			tailAppended,
		);
		// Freeze in place only when dev immutability checks are enabled; avoiding
		// `.map(freezeRecordDeep)` preserves `ordered === records` identity so tail
		// appends take the O(1) `withStringMapEntry` index update.
		if (RECORD_IMMUTABILITY_ENFORCED) {
			for (let i = 0; i < ordered.length; i += 1) {
				freezeRecordDeep(ordered[i]);
			}
		}
		return ordered;
	}
	/*
	 * `provisional` is the hold; `appendPendingUser` sets it on every echo and
	 * the owner's stamped row is what clears it — `isPendingEcho` is the one
	 * spelling of that predicate. `local` deliberately does NOT participate:
	 * the live restating `message_start` clears `local` (delivery —
	 * `peekLocalEcho`'s "owner" is the store's test) while the position hold
	 * must survive it (review round 1, F2).
	 */
	const positioned = records.map((record, position) => ({ record, position }));
	// The earliest admitted pending row bounds the block. `position` is the
	// index the record already held in the list being merged — admission order,
	// which no earlier merge may have re-spelled for rows past the block.
	const frontier = pendingEchoFrontier(records);
	/*
	 * Rows past the frontier were ADMITTED after the send, so they hold the
	 * tail with it unless this merge itself places them on the owner's side.
	 */
	const inTailBlock = (entry: { record: TranscriptRecord; position: number }) =>
		isPendingEcho(entry.record) ||
		(entry.position > frontier && !ownerIds.has(entry.record.id));
	return positioned
		.sort((a, b) => {
			const blockA = inTailBlock(a);
			const blockB = inTailBlock(b);
			if (blockA !== blockB) return blockA ? 1 : -1;
			// Inside the block, arrival order; outside it, the time order this
			// function has always produced.
			if (blockA) return a.position - b.position;
			return a.record.ts !== b.record.ts
				? a.record.ts - b.record.ts
				: a.position - b.position;
		})
		.map((entry) => entry.record);
}

/**
 * THE DISCHARGE — the echoes THIS merge may release from the tail block.
 *
 * WHY IT EXISTS (operator report, 2026-10-11): in session `9c59d684d16b` the
 * "push it to my private github" exchange (19:00) rendered at the TRAILING
 * edge of the conversation, below content more than 40 minutes newer, on
 * every re-open. The store was correctly ordered; the terminal state was the
 * tail block's. A desktop send mints a provisional echo, and the hold
 * discharges only by CARRIAGE — a merge carrying the echo's own durable row.
 * A send whose rows age out of the loaded window before any such merge
 * arrives never sees one: tail reads never reach its row, a delta excludes it
 * (the send WAS streamed), and `sealDisjointBlock` refuses echoes while
 * dropping the durable block around them — so the exchange stayed pinned
 * under everything the pane ever loaded after it.
 *
 * THE RULE, and why the premise it falsifies is exactly the right one. The
 * block exists because the echo's stamp and every placed row's come from
 * different clocks, so no comparison can decide the echo's place — and it
 * keeps the echo BELOW every placed row on the assumption that the owner may
 * still state it after everything here. A CONTIGUOUS OWNER WINDOW (a page
 * read; never a delta's filtered id set, never a seed) can falsify that
 * assumption without carrying the send: when its OLDEST entry is strictly
 * NEWER than the echo's stamp — the window is journal-older than its whole
 * range, so the send cannot be "after everything here" — and the pane already
 * holds an owner-stated row older than the send's stamp and ANY row newer
 * than it (including a streamed row or another pending local echo), the
 * reader's own copy
 * ranks by its stamp. Carriage still lands the owner's exact slot by
 * replacing the record; this only stops the hold from pinning the exchange
 * under content the pane provably reached after the send went unread.
 *
 * WHERE THE WINDOW MAY LAND, and why the SEND is the thing falsified (manager
 * blocker, round 1): the window does NOT have to lie beyond everything the
 * pane holds. The operator's own pane was CURRENT — it streamed the 19:00
 * send's replies and the rows after them while they looked (session
 * `9c59d684d16b`) — so every later read's oldest entry was newer than the
 * echo's stamp while the pane's own newest row stayed current too. A rule
 * keyed on the pane being behind ("the window lies beyond every row the pane
 * holds") therefore never fired for the operator's actual shape (measured:
 * the manager's `replay4.mjs`). What a landing window proves is about the
 * SEND: a contiguous range whose oldest entry is strictly newer than the
 * echo's stamp cannot contain a row journal-older than that entry — and the
 * echo's durable row, whatever the two clocks say, is journal-anchored at the
 * send instant. Whether the window lands beyond the pane or among rows it
 * already streamed is immaterial to that proof.
 *
 * All three conjuncts are load-bearing, and each answers a pinned case:
 *
 *  - `windowOldestMs > record.ts` — the headline, and the whole
 *    falsification. A pre-send window's oldest entry is journal-older than
 *    the send, so it fails here however its stamps SKEW ahead of the client
 *    clock (the a1 / +2s / +40s owed-page pins).
 *  - ANY row NEWER than the echo — no owner/delivery proof is required on
 *    this side: a streamed row or another pending local echo qualifies too.
 *    This is a ranking guard, not evidence the owner accepted the send; a
 *    pane holding only the echo and its owed page keeps the hold
 *    (`a locally stamped echo cannot be displaced…`).
 *  - an owner-stated row OLDER than the echo (`isDurableOwnerRow`) — a pane
 *    whose range starts at or after the echo cannot prove where the send
 *    belongs; the old announcement path (echo over an empty transcript, a
 *    send during first paint) stays conservative rather than releasing on a
 *    clock it cannot compare (`a live answer arriving while the echo holds…
 *    the page that follows keeps it there`).
 *
 * THE SCAN IS PRE-MERGE, deliberately conservative: `applyHistoryPage` passes
 * `base.records`, not the rows this page is about to admit. If the page supplies
 * the pane's FIRST newer row, this read keeps the hold and the next qualifying
 * page read (even a replay of the same page) can release it. A live event alone
 * does not re-run the discharge. This leaves a one-read lag in a quiet pane;
 * it keeps the incoming window from supplying its own span witness. The
 * regression pin names that sequencing; it is not a new healing path.
 *
 * WHAT THE RULE GIVES UP, named rather than discovered: an owner whose clock
 * runs AHEAD of this renderer's can stamp a PRE-send page row past the pane's
 * own span while the pane already carries a post-send row; the discharge then
 * ranks that pre-send row below the echo until the merges that state the
 * send's own row land (carriage returns the exact slot — the same visible
 * correction `withTimeOrder`'s "WHAT THE BLOCK GIVES UP" already accepts for
 * replay frames and unanchored seeds; the owed-page pins keep the shapes
 * where NOTHING about the send is provable fail-safe). Pinned as a named
 * trade-off in `transcript-strand-hold.test.mjs`.
 *
 * A DISCHARGED ECHO IS STILL THIS APP'S ECHO. The release clears
 * `provisional` — the position hold — and deliberately KEEPS `local`:
 * `isDurableOwnerRow` must go on refusing it (a later `sealDisjointBlock`
 * would otherwise silently delete the reader's own message — the class
 * #876's tests pin), `removeLocalRecord` must go on recognising it, and the
 * store's delivery read (`peekLocalEcho`) must go on answering "local"
 * until the owner's row replaces the record. Nothing about delivery moves
 * here: only the ranking.
 */
function releasedEchoes(
	records: TranscriptRecord[],
	windowOldestMs: number,
	contiguousWindow: boolean,
): ReadonlySet<string> {
	// A window states nothing without an instant, and a filtered set (a delta)
	// is not a window: `statedByOwner: false` forfeits above-standing on
	// exactly the argument that it can carry a post-send row while excluding
	// the send — the discharge must never be reached through that door.
	if (!contiguousWindow || windowOldestMs <= 0) return NO_OWNER_IDS;
	let released: Set<string> | null = null;
	for (const record of records) {
		if (!isPendingEcho(record)) continue;
		if (!(windowOldestMs > record.ts)) continue;
		let past = false;
		let behind = false;
		for (const candidate of records) {
			if (candidate.ts > record.ts) past = true;
			else if (candidate.ts < record.ts && isDurableOwnerRow(candidate))
				behind = true;
			if (past && behind) break;
		}
		if (!(past && behind)) continue;
		released ??= new Set<string>();
		released.add(record.id);
	}
	return released ?? NO_OWNER_IDS;
}

/**
 * One discharged echo, with `provisional` REMOVED — not set to `undefined`.
 *
 * The key's ABSENCE is the flag's whole spelling: `isPendingEcho` tests
 * `=== true`, `isDurableOwnerRow` reads it beside `local`, and
 * `shallowEqual`'s key-count comparison treats an explicit `undefined` as a
 * different record entirely — which would report this row as changed on
 * every following merge and re-render it each time.
 */
function releaseHeldPosition(record: TranscriptRecord): TranscriptRecord {
	const {
		provisional: _released,
		busyEcho: _busy,
		...rest
	} = record as TranscriptRecord & {
		provisional?: boolean;
		busyEcho?: true;
	};
	return freezeRecordDeep(rest as TranscriptRecord);
}

function shallowEqual(a: TranscriptRecord, b: TranscriptRecord) {
	if (a === b) return true;
	if (a.kind === "collapsed_segment" && b.kind === "collapsed_segment") {
		const left = a as unknown as Record<string, unknown>;
		const right = b as unknown as Record<string, unknown>;
		const keysA = Object.keys(left);
		if (keysA.length !== Object.keys(right).length) return false;
		for (const key of keysA) {
			if (left[key] === right[key]) continue;
			if (
				typeof left[key] === "object" &&
				left[key] !== null &&
				typeof right[key] === "object" &&
				right[key] !== null
			) {
				if (JSON.stringify(left[key]) === JSON.stringify(right[key])) continue;
			}
			return false;
		}
		return true;
	}
	// `Record<string, unknown>` rather than the union's own key type: the union
	// narrows `keyof` to the fields COMMON to every variant, so indexing it
	// cannot see `images` at all and the comparison below would be typed as
	// unreachable. The runtime shape is what is being compared here.
	const left = a as unknown as Record<string, unknown>;
	const right = b as unknown as Record<string, unknown>;
	const keysA = Object.keys(left);
	if (keysA.length !== Object.keys(right).length) return false;
	for (const key of keysA) {
		if (left[key] === right[key]) continue;
		// `images` is the one field that is an ARRAY, so reference equality is
		// too strict for it: two extractions of the same unchanged content are
		// equal in every way a view cares about. `extractImages` already returns
		// the previous array when it can, and this covers the paths where it
		// cannot see one — without it, a live event that rebuilt a record for an
		// unrelated reason would report the row as changed and re-render every
		// image on it, on a surface that repaints per token.
		if (key === "images") {
			const before = left[key] as TranscriptImage[] | undefined;
			const after = right[key] as TranscriptImage[] | undefined;
			if (
				Array.isArray(before) &&
				Array.isArray(after) &&
				sameImages(before, after)
			)
				continue;
		}
		// `frame` is a VALUE - the pair `(epoch, seq)` - and every fold builds a
		// fresh object for it, so reference equality would report an unchanged row
		// as changed on every seed re-apply and replace the record (and re-render
		// it), the exact cost the equality gate exists to prevent (agent review
		// round 1, finding 2: an identical seed re-applied was a `s2 !== s1`
		// replacement). Two cursors are equal exactly when the stream would treat
		// them as the same position.
		if (key === "frame") {
			const before = left[key] as DeltaFrame | undefined;
			const after = right[key] as DeltaFrame | undefined;
			if (
				before !== undefined &&
				after !== undefined &&
				before.epoch === after.epoch &&
				before.seq === after.seq
			)
				continue;
		}
		// `skill` is a VALUE too, derived from the row's own text: every construction
		// site parses the payload afresh, so reference equality would report an
		// unchanged row as changed on every history re-read and replace the record
		// (and re-render it) for a seal that is byte-identical. Compared field by
		// field rather than with a general deep-equality helper, because the five
		// fields ARE the contract: `sameSkill` is the one place that says what makes
		// two readings of one payload the same row.
		if (key === "skill") {
			const before = left[key] as SkillRow | undefined;
			const after = right[key] as SkillRow | undefined;
			if (
				before !== undefined &&
				after !== undefined &&
				sameSkill(before, after)
			)
				continue;
		}
		// `providerFailure` is a VALUE derived from `details.provider_failure`.
		// `parseProviderFailure` already preserves the prior reference when given
		// `previous`; comparing by value here also guards duplicate-id rows built
		// without `previous` so `shallowEqual` avoids spurious record replacements.
		if (key === "providerFailure") {
			const before = left[key] as ProviderFailureDetails | undefined;
			const after = right[key] as ProviderFailureDetails | undefined;
			if (
				before !== undefined &&
				after !== undefined &&
				sameProviderFailure(before, after)
			)
				continue;
		}
		return false;
	}
	return true;
}

/**
 * Whether two derivations of a payload describe the same invocation.
 *
 * The `skill` field's own equality, kept beside the field it compares for the
 * reason `sameImages` is: the reducer's gate and the values it weighs belong
 * together, and both are only ever asked about a row's own content.
 */
function sameSkill(a: SkillRow, b: SkillRow): boolean {
	return (
		a.name === b.name &&
		a.token === b.token &&
		a.request === b.request &&
		a.purpose === b.purpose &&
		a.body === b.body
	);
}

/** Remove `pendingInvocationStart` sparsely so cleared states carry no extra key. */
function clearPendingInvocationStart(state: TranscriptState): TranscriptState {
	if (!state.pendingInvocationStart) return state;
	const { pendingInvocationStart: _cleared, ...rest } = state;
	return rest;
}

/**
 * Records that can mark the visible start of a live execution invocation.
 * Empty assistant shells (`text === ""` and no `inlineUi`) are dropped by
 * `buildRows` and must NOT consume `pendingInvocationStart` prematurely before
 * the first tool call or prose token arrives.
 */
function isInvocationStartCandidate(record: TranscriptRecord): boolean {
	if (
		record.kind === "wake" ||
		record.kind === "peer" ||
		record.kind === "tool"
	) {
		return true;
	}
	if (record.kind === "custom") {
		return (
			record.level !== "error" &&
			(record.customType === "hub_message" ||
				record.customType === "job_result" ||
				record.customType === "monitor_prompt" ||
				record.customType === "team_bridge_message")
		);
	}
	if (record.kind === "assistant") {
		return Boolean(record.text || record.inlineUi);
	}
	return false;
}

/**
 * Window within which a trailing non-user trigger (`wake`, `peer`, etc.) that
 * arrived right before a live `agent_start` is stamped directly as the new
 * invocation's boundary so long LLM thinking (>10s) before the first tool call
 * never orphans that trigger into a prior wake bar.
 */
const LIVE_TRIGGER_ADJACENCY_WINDOW_MS = 10_000;
const LIVE_TRIGGER_CLOCK_SKEW_MS = 2_000;

/**
 * Whether `record` is a non-user delivery/trigger receipt that can open a
 * non-human invocation ahead of `agent_start`. Operator-authored `hub_message`
 * rows (`actor === OPERATOR_ACTOR`) open human instructions and are excluded.
 */
function isLiveNonUserTriggerRecord(record: TranscriptRecord): boolean {
	if (record.kind === "wake" || record.kind === "peer") return true;
	if (record.kind === "custom" && record.level !== "error") {
		if (
			record.customType === "job_result" ||
			record.customType === "monitor_prompt" ||
			record.customType === "team_bridge_message"
		) {
			return true;
		}
		if (
			record.customType === "hub_message" &&
			record.receipt?.actor !== OPERATOR_ACTOR
		) {
			return true;
		}
	}
	return false;
}

function entryHasInvocationStart(
	entry: DesktopHistoryPage["entries"][number],
): boolean {
	return (
		entry.invocation_start === true ||
		(entry.payload as Record<string, unknown> | undefined)?.invocation_start ===
			true
	);
}

function firstToolCallId(calls: unknown): string | null {
	if (!Array.isArray(calls)) return null;
	for (const call of calls) {
		if (
			call &&
			typeof call === "object" &&
			typeof (call as Record<string, unknown>).id === "string" &&
			((call as Record<string, unknown>).id as string).length > 0
		) {
			return (call as Record<string, unknown>).id as string;
		}
	}
	return null;
}

/**
 * Upsert one record. Returns the same state when the record is unchanged
 * (by shallow field equality), so the caller's identity gate holds.
 */
function upsert(
	state: TranscriptState,
	record: TranscriptRecord,
	forceReorder = false,
) {
	// Freeze at emit, in development only: this is the reducer's one choke point
	// for live records (every `upsert` caller, `markLiveRecordsTruncated` and
	// `appendPendingUser` included), and the frozen record is what makes a later
	// in-place write throw instead of leaving `collapseRowsKey`'s cached signature
	// stale (see `record-immutability.ts`, agent review round 2, M1r2). A no-op in
	// production and in the Node suites, whose bundles read `DEV` as false.
	freezeRecordDeep(record);
	const position = state.index.get(record.id);
	if (position !== undefined) {
		const current = state.records[position];
		// Preserve the stable mount identity across every live update once a tool
		// record was promoted via `supersedesRekey`, so later start/update/end
		// frames never drop `mountKey` and trigger a DOM remount. Likewise preserve
		// `invocationStart: true` across subsequent live updates to the same record.
		const becamePaintableAssistant =
			state.pendingInvocationStart === true &&
			current.kind === "assistant" &&
			!current.text &&
			!current.inlineUi &&
			record.kind === "assistant" &&
			Boolean(record.text || record.inlineUi);
		const clearPendingOnExistingUser =
			state.pendingInvocationStart === true && record.kind === "user";
		const keepMountKey =
			current.kind === "tool" &&
			current.mountKey !== undefined &&
			record.kind === "tool" &&
			record.mountKey === undefined;
		const keepInvocationStart =
			(current.invocationStart === true || becamePaintableAssistant) &&
			record.invocationStart === undefined;
		const mergedRecord =
			keepMountKey || keepInvocationStart
				? freezeRecordDeep({
						...record,
						...(keepMountKey ? { mountKey: current.mountKey } : {}),
						...(keepInvocationStart ? { invocationStart: true } : {}),
					} as TranscriptRecord)
				: record;
		const nextStateBase =
			becamePaintableAssistant || clearPendingOnExistingUser
				? clearPendingInvocationStart(state)
				: state;
		if (shallowEqual(current, mergedRecord)) {
			if (!forceReorder || !nextStateBase.journalMode) return nextStateBase;
			const ordered = withTimeOrder(
				nextStateBase.records,
				NO_OWNER_IDS,
				nextStateBase,
			);
			return ordered === nextStateBase.records
				? nextStateBase
				: { ...nextStateBase, records: ordered, index: withIndex(ordered) };
		}
		const records = nextStateBase.records.slice();
		records[position] = nextStateBase.journalMode
			? freezeRecordDeep({
					...mergedRecord,
					...(current.sourceEntryId
						? {
								sourceEntryId:
									mergedRecord.sourceEntryId ?? current.sourceEntryId,
							}
						: {}),
					// The arrival slot is the ROW's, not the frame's: every live frame
					// rebuilds the record, and a rebuild that dropped the stamp would
					// have `stampArrival` re-derive it against a list that has moved
					// since (the hop `scripts/stream-order-live.test.mjs` pins).
					...(current.arrivalBesideEcho && !mergedRecord.arrivalBesideEcho
						? { arrivalBesideEcho: true }
						: {}),
					...(current.sourceAdmissionAnchor &&
					!mergedRecord.sourceAdmissionAnchor
						? {
								sourceAdmissionAnchor: current.sourceAdmissionAnchor,
								...(current.sourceAdmissionProofFallback !== undefined
									? {
											sourceAdmissionProofFallback:
												current.sourceAdmissionProofFallback,
										}
									: {}),
							}
						: {}),
					// The continuation stamp is the row's for the same reason.
					...(current.sourcePrecedes && !mergedRecord.sourcePrecedes
						? { sourcePrecedes: current.sourcePrecedes }
						: {}),
					...(current.journalGeneration
						? {
								journalGeneration:
									mergedRecord.journalGeneration ?? current.journalGeneration,
								journalSeq: mergedRecord.journalSeq ?? current.journalSeq,
							}
						: {}),
				})
			: mergedRecord;
		if (!nextStateBase.journalMode) return { ...nextStateBase, records };
		const next = records[position];
		const orderUnchanged =
			!forceReorder &&
			current.kind === next.kind &&
			(current.kind !== "user" ||
				(next.kind === "user" && current.provisional === next.provisional)) &&
			current.journalGeneration === next.journalGeneration &&
			current.journalSeq === next.journalSeq &&
			current.sourceEntryId === next.sourceEntryId &&
			current.sourceAdmissionAnchor === next.sourceAdmissionAnchor &&
			current.arrivalBesideEcho === next.arrivalBesideEcho &&
			current.sourceAdmissionProofFallback ===
				next.sourceAdmissionProofFallback &&
			current.sourcePrecedes === next.sourcePrecedes &&
			// The press, not a changing streaming/phase bit, now fixes which
			// arrivals belong before it. Pure settles can reuse the index too.
			(current.kind !== "tool" ||
				(next.kind === "tool" && current.toolCallId === next.toolCallId)) &&
			(current.kind !== "supplement" ||
				(next.kind === "supplement" && current.anchor === next.anchor));
		const alreadyStampedOrPlaced =
			position === 0 ||
			(next.kind === "user" && next.provisional === true) ||
			next.sourcePrecedes !== undefined ||
			(next.sourceAdmissionAnchor !== undefined &&
				nextStateBase.index.has(next.sourceAdmissionAnchor)) ||
			(next.journalGeneration === nextStateBase.journalGeneration &&
				typeof next.journalSeq === "number" &&
				Number.isInteger(next.journalSeq) &&
				next.journalSeq >= 0);
		// Fast path for in-place live updates (e.g. every streamed `message_update`
		// delta): when no ordering-relevant field (or call ownership/slot map)
		// changed and the row already has a valid placement or live arrival stamp,
		// `journalOrderedRecords` cannot reorder or mutate `records`, so skip
		// O(N log N) sorting and index rebuilding.
		if (orderUnchanged && alreadyStampedOrPlaced) {
			preserveJournalOrderMeta(nextStateBase.records, records);
			return { ...nextStateBase, records };
		}
		const ordered = withTimeOrder(records, NO_OWNER_IDS, nextStateBase);
		return { ...nextStateBase, records: ordered, index: withIndex(ordered) };
	}
	const stampPending =
		state.pendingInvocationStart === true && isInvocationStartCandidate(record);
	const clearPending =
		stampPending ||
		(state.pendingInvocationStart === true && record.kind === "user");
	const appendedRecord =
		stampPending && record.invocationStart !== true
			? freezeRecordDeep({ ...record, invocationStart: true })
			: record;
	const nextStateBase = clearPending
		? clearPendingInvocationStart(state)
		: state;
	// A busy press is an optimistic tail, not the end of the running turn.
	// Keep its live continuations together even in the gap between message_end
	// and the next tool start, or when there is not a single usable ordinal.
	// A restated user no longer carries busyEcho; a peer coordinate can place
	// the send before the body arrives, without releasing its local hold.
	const previous = nextStateBase.records;
	let insertAt = previous.length;
	// Renderer-only notices are part of that same live tail: appending one
	// after a busy send would hide the boundary from the next parallel call.
	if (
		appendedRecord.kind === "assistant" ||
		appendedRecord.kind === "tool" ||
		(appendedRecord.kind === "notice" && isLiveOnlyId(appendedRecord.id))
	) {
		while (insertAt > 0) {
			const tail = previous[insertAt - 1];
			if (
				tail.kind !== "user" ||
				!tail.busyEcho ||
				nextStateBase.journalPositions?.has(tail.id)
			)
				break;
			insertAt--;
		}
	}
	const atTail = insertAt === previous.length;
	// A row inserted BEFORE a busy echo is stamped beside a pending echo too: its
	// side is the busy guess until its own coordinate lands (`heldArrivalIds`).
	const placedRecord =
		atTail || appendedRecord.arrivalBesideEcho === true
			? appendedRecord
			: freezeRecordDeep({ ...appendedRecord, arrivalBesideEcho: true });
	const appended = atTail ? [...previous, placedRecord] : previous.slice();
	if (!atTail) appended.splice(insertAt, 0, placedRecord);
	const records = nextStateBase.journalMode
		? withTimeOrder(appended, NO_OWNER_IDS, nextStateBase, atTail)
		: appended;
	let stayedAtTail = atTail && records === appended;
	if (
		!stayedAtTail &&
		records.length === nextStateBase.records.length + 1 &&
		records[records.length - 1].id === appendedRecord.id
	) {
		stayedAtTail = true;
		for (let i = 0; i < nextStateBase.records.length; i += 1) {
			if (records[i].id !== nextStateBase.records[i].id) {
				stayedAtTail = false;
				break;
			}
		}
	}
	const index = stayedAtTail
		? withStringMapEntry(
				nextStateBase.index,
				appendedRecord.id,
				records.length - 1,
			)
		: withIndex(records);
	return {
		...nextStateBase,
		records,
		index,
		liveRecordIds: withLiveRecordId(
			nextStateBase.liveRecordIds,
			appendedRecord.id,
		),
	};
}

function removeMatching(
	state: TranscriptState,
	predicate: (record: TranscriptRecord) => boolean,
) {
	if (!state.records.some(predicate)) return state;
	const records = state.records.filter((record) => !predicate(record));
	return { ...state, records, index: withIndex(records) };
}

function runningToolForAction(state: TranscriptState, callId: string): boolean {
	const tool = state.records[state.index.get(`tool:${callId}`) ?? -1];
	return (
		tool?.kind === "tool" &&
		tool.phase === "running" &&
		tool.liveGeneration === state.generation
	);
}

/** Waiting instructions are not outcomes and must never enter settled history. */
function retireToolActionNotices(
	state: TranscriptState,
	retire: (callId: string) => boolean = () => true,
): TranscriptState {
	const calls = state.toolActionCalls;
	if (!calls?.size) return state;
	const remaining = new Set([...calls].filter((id) => !retire(id)));
	if (remaining.size === calls.size) return state;
	const next = removeMatching(
		state,
		(record) =>
			record.kind === "notice" &&
			record.userAction !== undefined &&
			!remaining.has(record.userAction.tool_call_id),
	);
	return { ...next, toolActionCalls: remaining.size ? remaining : undefined };
}

/**
 * Drop the row a compose frame announced under an index-derived placeholder.
 *
 * The promotion path REKEYS that row rather than dropping it (`supersedesRekey`,
 * which is the shape the contract names); this is the case where a second frame
 * already arrived under the call's real id, so the announcement is a duplicate
 * that the row would otherwise sit beside for the life of the turn.
 *
 * Only an ANNOUNCEMENT is retired. A placeholder row that has somehow settled is
 * left alone: it is the record of a call that reached an outcome, and deleting
 * it would erase a fact rather than a duplicate. Returns the SAME state when
 * there is nothing to retire.
 */
function supersedesRetire(
	state: TranscriptState,
	placeholderCallId: string,
): TranscriptState {
	const id = `tool:${placeholderCallId}`;
	const position = state.index.get(id);
	if (position === undefined) return state;
	const record = state.records[position];
	if (
		!(
			record.kind === "tool" &&
			(record.phase === "composing" || record.phase === "queued")
		)
	)
		return state;
	return removeMatching(state, (candidate) => candidate.id === id);
}

/**
 * REKEY the announcement row: the same row, in the same place, under the real id.
 *
 * `ToolCallComposeEvent.supersedes_tool_call_id` says this frame's id belongs to
 * the call the frames carrying the placeholder's id were announcing. Rekeying
 * rather than closing one row and opening another is what the contract asks for
 * ("lets each of those consumers rekey the row it already has instead of opening
 * a second one"), and it is what keeps the ledger's order stable: the record
 * holds its position, so the row cannot jump down the transcript at the moment
 * its identity arrives. The record handed in already carries the announcement's
 * own `ts` and byte count, so the row keeps the time and the size it was painted
 * with.
 *
 * Returns the SAME state when there is nothing to rekey — no placeholder row, or
 * one that has already settled — which is half of what makes the repeat
 * announcement a no-op (the caller's equality gate is the other half).
 */
/**
 * Monotonic per-instance mount identity for live `tool_call_compose` rows.
 *
 * Placeholders repeat across turns and steps (`compose:0`, `compose:1`, ...).
 * Minting a unique mount key per live compose row ensures promoting step 1
 * (`compose:0 -> call_1`) and then starting/promoting step 2 (`compose:0 -> call_2`)
 * never collides React keys, DOM-window slots, extents, or arrival ledgers.
 *
 * Minted ONLY for live `tool_call_compose` records when no announced row exists
 * yet (never for durable history rows) so `condense.parity.json` stays
 * deterministic.
 */
let nextToolMountSeq = 0;
function mintToolMountKey(): string {
	nextToolMountSeq += 1;
	return `tool-mount:${nextToolMountSeq}`; // i18n: ignore internal React mount key; never rendered
}

function supersedesRekey(
	state: TranscriptState,
	placeholderCallId: string,
	record: TranscriptRecord,
): TranscriptState {
	const at = state.index.get(`tool:${placeholderCallId}`);
	if (at === undefined) return state;
	const announcing = state.records[at];
	if (
		!(
			announcing.kind === "tool" &&
			(announcing.phase === "composing" || announcing.phase === "queued")
		)
	)
		return state;
	const records = state.records.slice();
	// Keep the placeholder's original monotonic mount identity (and any
	// `invocationStart` stamp) on the promoted record so React preserves the
	// mounted `ToolRow` DOM instance and invocation boundary across the id change.
	const promoted =
		record.kind === "tool"
			? {
					...record,
					mountKey: announcing.mountKey ?? mintToolMountKey(),
					...(announcing.invocationStart === true &&
					record.invocationStart === undefined
						? { invocationStart: true }
						: {}),
				}
			: record;
	records[at] = freezeRecordDeep(promoted);
	return {
		...state,
		records,
		index: withIndex(records),
		liveRecordIds: withLiveRecordId(state.liveRecordIds, promoted.id),
	};
}

// ---------------------------------------------------------------- durable

// Older runtimes still send agent context and successful team re-derivation
// bookkeeping in history and catch-up. Attachment failures and approvals use
// other paths, and operator-attributed model changes are peer receipts.
// Match the wire type, never wording that a user or another notice might quote.
function isAgentContextType(customType: unknown): boolean {
	return (
		customType === "session_mcp_unavailable" ||
		customType === "session_model_switch" ||
		customType === "team_rederivation_notice"
	);
}

function isAgentContextEntry(
	entry: DesktopHistoryPage["entries"][number],
): boolean {
	return (
		(entry.type === "message" || entry.type === "custom") &&
		isAgentContextType(entry.payload?.custom_type)
	);
}

/** Custom transcript rows that are bookkeeping, never conversation. */
const SILENT_CUSTOM_TYPES = new Set([
	"frontend_state_checkpoint_v1",
	"music_job_v1",
	"session_state",
	"hub_communication",
	"wake_schedule",
	"prune",
]);

/**
 * A compaction that did NOT run: its sentence and the ink it deserves.
 *
 * The rule is the BACKEND's, not one invented here —
 * `local_operator/harness/rows.py::compaction_refused_notice` derives the tier
 * for every surface (`warning` for a DECLINE, because the context the user
 * asked to reclaim is still there; `error` for a FAILURE, because "not worth
 * it" and "I could not" are different things to the person deciding what to do
 * next), and the phone and the terminal host both render through it. A
 * renderer that picked its own ink would make one event read two ways.
 *
 * WHY THIS EXISTS AT ALL. A refusal emits NO `compaction_start` — the runtime
 * answers the routed command optimistically and the pass declines before the
 * start event (`session/runtime/serving.py::_record_compaction_refusal`, whose
 * docstring says the row "corrects the optimistic receipt") — so the pass has
 * no rung and no settling frame to paint. The durable row is the only record,
 * and listing it as bookkeeping left a manual `/compact` on a conversation with
 * nothing to compact painting NOTHING at all (UX round 1, U1; QA Q2). With the
 * dialog gone that is the surface the dialog used to occupy.
 */
function compactionOutcome(detail: string): {
	text: string;
	copy: NoticeCopy;
	level: "info" | "warning" | "error";
} {
	const sentence = detail.trim() || "compaction did not run";
	/*
	 * The separator yields to the backend's own punctuation: its common detail
	 * already carries a colon ("nothing to compact: the whole conversation is ~8
	 * tokens …"), and the app opening with one too read as two nested claims
	 * (design round 2, N1). An em dash is the join, because the sentence after it
	 * is the runtime's and not this renderer's to rewrite.
	 */
	const copy: NoticeCopy = { id: "compaction_not_run", sentence };
	return {
		text: noticeCopyText(copy),
		copy,
		level: sentence.startsWith("compaction failed") ? "error" : "warning",
	};
}

/**
 * The settled line for a pass whose OWN figures this reader still has: the live
 * `compaction_end` sentence, before and after included.
 *
 * WHY THE LIVE SENTENCE IS THE ONE THAT SURVIVES THE PAIRING. A pass is projected
 * twice — the live event, which knows `tokens_before` and `tokens_after`, and the
 * DURABLE `compaction` transcript row, which knows only `tokens_before`
 * (`Transcript.append_compaction`'s payload has no after-figure; read from the
 * backend, not inferred). The live sentence is strictly the more informative of
 * the two, so it is the one the pair keeps: the row a reader watched settle is
 * the row they keep reading, figures and all, until something reloads the view
 * without it.
 *
 * WHICH IS A LIVE-ONLY FACT, and that is parity rather than a defect. The base
 * app painted this sentence from the event, and the terminal host's own receipt
 * (`tui/session_presentation.py`) carries the figures too while only its REPLAY
 * is the bare marker sentence. A cold reload — a fresh reader with no live row to
 * pair — shows `COMPACTED_LINE`, exactly as the replay does.
 *
 * The two figures are printed as the pair when they differ and as one number when
 * they match, because a pass whose reduction rounds to the same step printing
 * `52.7k to 52.7k` reads as "compacted and changed nothing" (UX round 1, U4).
 *
 * PERSISTING the pair is a one-field backend change — `append_compaction`
 * carrying the after-figure, or the settled sentence — recorded under "not
 * addressed" in the round-3/4 remediation rather than papered over here.
 */
export function compactionSettledLine(before: number, after: number): string {
	const from = formatTokens(before);
	const to = formatTokens(after);
	return from === to
		? `Context compacted to ${to} tokens`
		: `Context compacted, ${from} to ${to} tokens`;
}

/**
 * What a pass's row says when this reader has no live sentence for it: the
 * durable row's own sentence, and the sentence a COLD reload shows.
 *
 * It is deliberately not a second opinion about the pass — a reader that never
 * saw the live line learns that the context was compacted and nothing more,
 * which is what the transcript can honestly say.
 */
export const COMPACTED_LINE = "Context compacted";

/**
 * One pass, one row: the live settled line and the durable row are two
 * projections of ONE event, so exactly one of them may be painted.
 *
 * WHY THIS SHAPE, and it replaces two rules that were both wrong. The first
 * matched each incoming durable row against the FIRST painted `compaction:` row
 * within two minutes (stateful and unordered: one live row could be spent twice).
 * The second ordered the pair by clock on the stated reasoning that "a durable row
 * is written when a pass ENDS" — which is backwards, and review round 4 measured
 * it: the backend awaits `append_compaction` (whose ts is `time.time()` at the
 * write, `session/transcript.py:809-812`) and only THEN emits the settle event
 * (`session.py:9851`), while the renderer stamps the live line with `Date.now()`
 * when it processes that frame, so the durable row is the OLDER of the two in
 * either arrival order. One pass painted two rows — bare and figured, side by
 * side, stable for a minute.
 *
 * So the pair is matched by IDENTITY first, because both projections already carry
 * one: the live id spells the pass's `tokens_before` and the durable entry has it
 * in its payload (the field the bare fallback reads for its sentence). A live line
 * takes the durable row whose `before` equals its own — one-to-one, oldest live
 * line first. A SECOND PAIRING INSIDE THE WINDOW remains for the row that carries
 * no fingerprint (an older transcript): nearest by `|Δts|` in EITHER direction,
 * claimed once. Distance is a tie-break, never the primary key.
 *
 * Still a PURE, TOTAL, IDEMPOTENT function of the record list: computed from the
 * whole list rather than patched as pages arrive, so applying the same page twice,
 * re-seeding it with `replace`, or loading it cold all produce the SAME rows, and
 * the chosen sentence is carried INTO the record so a later read cannot strip it.
 * Refusals need no rule here: the runtime writes the durable row and emits no
 * event at all (see `refreshTail`'s note), so there is no live line to collapse.
 */
/**
 * How far apart two projections of one pass may sit when the durable row carries
 * no fingerprint to match on. Wide enough for a slow disk write plus the frame's
 * round trip, narrow enough that an unrelated pass minutes later cannot be
 * claimed by it — and it is only ever a FALLBACK: the fingerprint is the key.
 */
const SETTLED_PAIRING_WINDOW_MS = 120_000;

export function collapseSettledCompactions(
	records: TranscriptRecord[],
): TranscriptRecord[] {
	type Settled = Extract<TranscriptRecord, { kind: "compaction" }>;
	const live: Settled[] = [];
	const durable: Settled[] = [];
	for (const record of records) {
		if (record.kind !== "compaction") continue;
		// Synthetic ids are the live projections (`compaction:<generation>:…`);
		// a durable row carries the transcript entry's own id.
		if (record.id.startsWith("compaction:")) live.push(record);
		else durable.push(record);
	}
	if (live.length === 0 || durable.length === 0) return records;
	const claimed = new Set<string>();
	const dropped = new Set<string>();
	/** The sentence each paired durable row keeps, keyed by its id. */
	const kept = new Map<string, string>();
	const pair = (row: Settled, candidate: Settled) => {
		claimed.add(candidate.id);
		dropped.add(row.id);
		kept.set(candidate.id, row.text);
	};
	const ordered = [...live].sort((a, b) => a.ts - b.ts);
	// Identity first: the pass's own figure, which only its durable row carries.
	for (const row of ordered) {
		if (row.before === undefined) continue;
		const match = durable.find(
			(candidate) =>
				!claimed.has(candidate.id) && candidate.before === row.before,
		);
		if (match) pair(row, match);
	}
	/*
	 * Then the window, and ONLY for a durable row that carries no figure at all.
	 *
	 * WHY THE EXCLUSION IS THE FIX, not a refinement (UX round 5, U19 = R5-3). The
	 * fallback as first written considered every unclaimed row and took the
	 * nearest, so a live line whose own durable row had not arrived yet could claim
	 * the PREVIOUS pass's row — 30 s inside the window, and the nearest candidate
	 * there was. Measured live: durable figures 25 / 3781 / 5301, and the pane read
	 * `to 3.8k` on pass 1's slot, `to 5.3k` on pass 2's, pass 3 bare — each row
	 * carrying the NEXT pass's figures, stable and wrong. A row that HAS a
	 * fingerprint says which pass it belongs to; a live line whose figure differs is
	 * a different pass, so the row is not a candidate — not a worse one.
	 *
	 * What remains is the case this existed for: an older transcript whose rows
	 * predate the field. There the pair is chosen by DISTANCE — every live/durable
	 * combination ranked globally, nearest first, each side claimed once — rather
	 * than oldest-live-first, because oldness was the old rule's reasoning and it
	 * contradicts the sentence this function states.
	 */
	const pairs: { live: Settled; durable: Settled; distance: number }[] = [];
	for (const row of ordered) {
		if (dropped.has(row.id)) continue;
		for (const candidate of durable) {
			if (candidate.before !== undefined) continue;
			const distance = Math.abs(candidate.ts - row.ts);
			if (distance > SETTLED_PAIRING_WINDOW_MS) continue;
			pairs.push({ live: row, durable: candidate, distance });
		}
	}
	pairs.sort((a, b) => a.distance - b.distance);
	for (const { live: row, durable: candidate } of pairs) {
		if (dropped.has(row.id) || claimed.has(candidate.id)) continue;
		pair(row, candidate);
	}
	if (dropped.size === 0) return records;
	return records
		.filter((record) => !dropped.has(record.id))
		.map((record) => {
			const text = kept.get(record.id);
			if (text === undefined) return record;
			if (record.kind !== "compaction" && record.kind !== "notice")
				return record;
			return text === record.text
				? record
				: freezeRecordDeep({ ...record, text });
		});
}

/**
 * The same collapse, applied to a STATE — so the live path and the page path run
 * one rule over one list instead of two callers each doing the arithmetic.
 *
 * Identity is preserved when nothing is dropped, which is what keeps the row
 * memo (and therefore the frames) stable through a read that changed nothing.
 */
function collapseRecords(state: TranscriptState): TranscriptState {
	const records = collapseSettledCompactions(state.records);
	if (records === state.records) return state;
	return { ...state, records, index: withIndex(records) };
}

/**
 * The two custom types that are receipts rather than conversation.
 *
 * Both arrive as `custom` rows whose `details.text` is model-facing markup, and
 * both have a human-facing field beside it — which is why they are projected
 * rather than painted (see `receipt-row-model`). They are matched by the wire
 * names the harness writes (`session/peer.py`, `harness/wake.py`).
 */
const PEER_MESSAGE_CUSTOM_TYPE = "peer_message";
/**
 * The two queued-ask receipt types, matched by the wire names the harness
 * writes (`harness/message_types.py`).
 *
 * Named here rather than inlined so the two rows that consume them and the
 * branch that mints them cannot drift: a typo in one string would drop the row
 * silently, which is the failure mode this constant exists to remove.
 */
const ASK_RESPONSE_CUSTOM_TYPE = "ask_response";
const ASK_TIMEOUT_CUSTOM_TYPE = "ask_timeout";
const ASK_RELAY_CUSTOM_TYPE = "ask_relay";

/**
 * Parse `details.questions` defensively for both `ask_response` and
 * `ask_timeout` durable rows so malformed wire elements are ignored and legacy
 * `ask_timeout` rows without `questions` default cleanly to `[]`.
 */
function parseAskQuestions(
	rawQuestions: unknown,
	answered = false,
): AskResponseQuestion[] {
	if (!Array.isArray(rawQuestions)) return [];
	return rawQuestions.flatMap((entry) => {
		if (!entry || typeof entry !== "object") return [];
		const question = entry as Record<string, unknown>;
		const options = question.options;
		return [
			{
				id: String(question.id ?? ""),
				question: String(question.question ?? ""),
				secret: question.secret === true,
				// Dropping an invalid option could turn a selection into a message.
				...(answered &&
				rawQuestions.length === 1 &&
				question.secret === false &&
				Array.isArray(options) &&
				options.every((option) => typeof option?.label === "string")
					? { options: options.map(({ label }) => ({ label })) }
					: {}),
			},
		];
	});
}

// The ingest paths share the queue's structured verdict. Only an unclassified
// legacy result can later borrow an explicit receipt call ID as proof. A relay
// or another structured outcome must never be mistaken for such a result, while
// a relayed enqueue still retains its own `relayedAskId` for inline relay cards.
function queuedAskIdentity(
	toolName: unknown,
	details: unknown,
	previous: TranscriptRecord | undefined,
) {
	if (toolName !== "ask") return;
	const fields =
		details && typeof details === "object"
			? (details as Record<string, unknown>)
			: {};
	const hadRelayed =
		previous?.kind === "tool" && previous.relayedAskId !== undefined;
	if (
		fields.status === "queued" &&
		!fields.relay &&
		typeof fields.ask_id === "string" &&
		fields.ask_id
	)
		return {
			queuedAskId: fields.ask_id,
			...(hadRelayed ? { relayedAskId: null } : {}),
		};
	if (
		fields.status === "queued" &&
		fields.relay &&
		typeof fields.ask_id === "string" &&
		fields.ask_id
	)
		return { queuedAskId: null, relayedAskId: fields.ask_id };
	if (
		"status" in fields ||
		"ask_id" in fields ||
		"answers" in fields ||
		"relay" in fields
	)
		return {
			queuedAskId: null,
			...(hadRelayed ? { relayedAskId: null } : {}),
		};
	// A history read may lack the live verdict. Absence is not a newer
	// verdict, but any explicit incoming classification (including null) wins.
	if (
		previous?.kind === "tool" &&
		(previous.queuedAskId !== undefined || previous.relayedAskId !== undefined)
	)
		return {
			...(previous.queuedAskId !== undefined
				? { queuedAskId: previous.queuedAskId }
				: {}),
			...(previous.relayedAskId !== undefined
				? { relayedAskId: previous.relayedAskId }
				: {}),
		};
}
/**
 * The core's neutral closure copy (v2, 2026-09-29). A `closed` completion is a
 * disposal that caught a run which spent no provider round-trip: a receipt,
 * not a verdict. Byte-identical to `harness/rows.py::CLOSED_NOTICE_TEXT` in
 * local-operator — the two repos render the same sentence for the same record,
 * and drift between them is the divergence this feature exists to remove.
 */
const CLOSED_OUTCOME_TEXT = "Completed — runtime retired/disposed";
/*
 * The retire-for-build row's sentence (core kind `retired`, 2026-09-29; seed
 * 7e797aaaf6e7): a bound-expired build drain cut a live turn, so the row stays
 * TRUTHFUL — the turn was cut — but reads in WARNING ink, never danger: the
 * update was routine. The kept-output clause (design round 2, D1) is the one
 * fact a user who lost work needs, so it rides in both repos' constants.
 * Byte-identical to the core's
 * `harness/rows.py::RETIRED_NOTICE_TEXT`, so both repos print the same words
 * for the same record (the discipline `CLOSED_OUTCOME_TEXT` above states).
 */
const RETIRED_OUTCOME_TEXT =
	"Retired for an update — a turn was in flight and was cut; its earlier output is kept";
const WAKE_PROMPT_CUSTOM_TYPE = "wake_prompt";
/**
 * Custom rows whose TEXT is the message, not a payload to disclose.
 *
 * The remaining inline types tell the reader about a recovered MCP server or
 * a stored credential. Model-switch context never reaches this presentation
 * branch: it is filtered with MCP-unavailable guidance at the entry boundary.
 *
 * `session_incident` takes its own arm before this set is read, and brings a
 * classification and a provider with it.
 *
 * Any other custom type that reaches this branch is a RELAYED payload — a
 * `hub_message`, a job result — whose body belongs behind the disclosure:
 * measured over the operator's own store those run to 18,259 characters, and a
 * transcript that painted them inline would be unusable. They are not reduced to
 * their type name either; the row states its first substantive line and keeps
 * the body one click away.
 *
 * `peer_message` and `wake_prompt` are custom types too, but they never reach
 * this branch or this set: `durableRecord` projects each to its own kind first
 * (see the receipts branch there), because upstream's `receipt-row-model` owns
 * both rows and derives their headline and prompt at paint time. Correcting this
 * paragraph rather than the code is the point — it used to list those two among
 * the types here, and neither can arrive at this branch now, which is how the
 * next reader ends up "fixing" machinery that cannot run (round 7's R33).
 */
const INLINE_CUSTOM_TYPES = new Set([
	"session_mcp_recovery",
	"session_credential",
]);

/**
 * The head of a rendered incident: `[session incident (provider/model)] mcp: `.
 *
 * The category is bounded because this is a label, not a paragraph, and a
 * payload that happens to start with a bracket is not an incident.
 *
 * NO BACKTICKS IN THIS FILE'S COMMENTS: the module is handed to esbuild as a
 * bundle input and one stray delimiter in a docblock has already cost this
 * repository a build.
 */
const INCIDENT_HEAD =
	/^\[session incident(?:\s*\(([^)]*)\))?\]\s*([^:\n]{1,40}):\s*/;

/**
 * An envelope tag line: `<parent-message>`, `<peer-session-message …>`, and the
 * CLOSING form `</parent-message>`.
 *
 * Both relays put the actual message on the NEXT line, so quoting the tag alone
 * tells a reader nothing — which is what a first-line headline did for every
 * `hub_message` in the store. Closing tags matter for the same reason rather
 * than for symmetry: a relay whose body is empty is persisted as
 * `<subagent-message label=… job=…>` / blank / `</subagent-message>` (34 rows in
 * the store), and without this the row painted the closing tag as its message.
 */
const ENVELOPE_TAG = /^<\/?[a-z][a-z0-9-]*(\s[^>]*)?>$/i;

/**
 * The three lines `harness/comms.py::TO_CHILD_INSTRUCTIONS` prepends to a
 * relayed `hub_message`, normalised to one lowercase line.
 *
 * They are the channel's manners, not the message: measured over the store,
 * 411 hub rows open with the `note` line verbatim, so quoting it inline made
 * every one of those rows read the same and pushed the parent's actual words
 * behind the chevron. The instruction stays in the body — it is the first thing
 * a reader meets once they open the row, and the kind is on the label.
 */
const RELAY_INSTRUCTIONS = new Set([
	"this changes your instructions. apply it from now on, and drop work it makes pointless.",
	"answer it now with the `hub` tool — a short, direct reply — then carry on with what you were doing. do not restructure your work around the question.",
	"this is a note, not a question. no reply is needed unless it changes what you should do.",
]);

/**
 * The bracket the harness prefixes its statement texts with (`[mcp recovery]`).
 *
 * THE `{1,32}` IS A SILENT BEHAVIOUR CHANGE ABOVE 32: a tag longer than that does
 * not strip, so the tag rides into the headline and the row re-quotes its own
 * label (`[session warning about the mcp layer] …` reads as the fact). Measured:
 * 32 inner characters strip, 33 do not. The shipped tags are 15-16 characters, so
 * the margin is wide — but the bound is what it is because the harness's own
 * labels are bounded, not because 33 is a shape anyone meant to exclude, and a
 * future head that exceeds it would move every statement row at once.
 */
const STATEMENT_TAG = /^\[[^\]]{1,32}\]\s*/;

/*
 * The sentence scan's two conditions (round 2's R7). Module constants rather than
 * literals in the loop: they would be re-created per character otherwise, which
 * is the same reason this repository lints for it.
 */
/** A leading list marker: `1.`, `2.` — a bullet, not a sentence end. */
const LEADING_ORDINAL = /^\d+\.$/;
/** A capital, which is what an abbreviation's follower is not. */
const CAPITAL = /[A-Z]/;

/*
 * Hoisted for the reason the linter names but mostly because it is evaluated PER
 * CHARACTER: `firstSentenceEnd` walks a headline's characters, so a literal
 * inside it builds a regex object on every character of every row's text.
 */
/** Any whitespace, which is what a sentence end must be followed by. */
const WHITESPACE = /\s/;

/**
 * A headline is a summary of the row, not the row's payload — `detail` is the
 * payload. Bounded so a single-paragraph relay cannot push the ledger out of
 * its column, and cut on a word boundary so the truncation reads as one.
 */
const HEADLINE_MAX = 160;

/**
 * What a custom row paints, decided once here rather than per view.
 *
 * The defect this replaces: the view pinned every custom row to the info tier
 * and hid any row longer than 400 characters or one line behind its chevron, so
 * 946 persisted incidents rendered as the literal string `session incident` and
 * the user had to click to learn why their turn died. Level, message and
 * disclosure are properties of the RECORD, so they are set where the record is
 * built — the same reason this module already decides the § 7 tier for every
 * other kind.
 */
function customRow(
	customType: string,
	text: string,
	details: Record<string, unknown>,
	previousProviderLimit?: ProviderLimitEvidence,
): Pick<
	Extract<TranscriptRecord, { kind: "custom" }>,
	"level" | "headline" | "detail" | "category" | "provider" | "providerLimit"
> {
	if (customType === "audio_settle_v1") {
		// Settlement arrives after the cancelled call as its own durable row.
		// Keep the actual receipt visible, rather than an implementation label.
		return {
			level: "info",
			headline: text,
			detail: null,
			category: "Audio settlement",
			provider: null,
		};
	}
	if (customType === "session_incident") {
		return {
			level: "error",
			...incidentRow(text, details, previousProviderLimit),
		};
	}
	/*
	 * The statement's own bracket tag repeats the row's label, so the headline
	 * starts at the sentence — and the harness's instruction to the model, which
	 * follows that sentence, is not a headline. A relayed payload keeps its
	 * whole body as the detail, because what makes it bulky is the payload
	 * itself rather than an instruction appended to a fact.
	 */
	const body = INLINE_CUSTOM_TYPES.has(customType)
		? splitStatement(text.trim().replace(STATEMENT_TAG, ""))
		: relayRow(text);
	return { level: "info", category: null, provider: null, ...body };
}

/**
 * Split a harness statement into the fact and the instruction that follows it.
 *
 * Like an incident, an MCP recovery statement can include instructions to the
 * model after the fact the reader needs. Keep those in the disclosure rather
 * than putting an agent-directed paragraph in the one-line ledger.
 */
function splitStatement(
	text: string,
): Pick<Extract<TranscriptRecord, { kind: "custom" }>, "headline" | "detail"> {
	const trimmed = text.trim();
	const at = firstSentenceEnd(trimmed);
	if (at < 0) return { headline: trimmed, detail: null };
	const detail = trimmed.slice(at).trim();
	return { headline: trimmed.slice(0, at).trim(), detail: detail || null };
}

/**
 * The index just past the first sentence's terminator, or -1 when there is none.
 *
 * Two conditions beyond "a terminator followed by whitespace", both of which
 * exist because the bare rule split real text in half (round 2's R7):
 *
 * 1. the first non-space character AFTER the terminator must be a capital, so a
 *    mid-sentence abbreviation — `e.g. the fast tier`, `(approx. 200k ctx)` — is
 *    not read as a sentence end;
 * 2. a terminator that is preceded only by digits AND opens the text is a list
 *    marker (`1. MCP server is connected …`), not a sentence end.
 *
 * This is deliberately not a list of abbreviations, which would be a table to
 * keep in step with English forever. When nothing qualifies there is no split at
 * all: the row paints the whole text and discloses nothing, which is the safe
 * direction — nothing is hidden from the reader.
 *
 * The whitespace requirement is what keeps versions and filenames intact
 * (`deepseek-v4.1-flash`, `march.csv`), and it is why this is a scan rather than
 * a split on the character.
 */
function firstSentenceEnd(text: string): number {
	for (let i = 0; i < text.length - 1; i++) {
		if (!".!?…".includes(text[i])) continue;
		if (!WHITESPACE.test(text[i + 1])) continue;
		if (LEADING_ORDINAL.test(text.slice(0, i + 1))) continue;
		if (!CAPITAL.test(text.slice(i + 1).trimStart()[0] ?? "")) continue;
		return i + 1;
	}
	return -1;
}

function finiteTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function nonemptyWireString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function positiveTimestamp(value: unknown): value is number {
	return finiteTimestamp(value) && value > 0;
}

/**
 * Accept only the version-1 source/state/kind/timestamp PAIR that can support
 * definite account copy. Independent enum checks are insufficient: core emits
 * direct metadata only for typed billing, and cached metadata only after its
 * non-passive stored-OAuth subscription identity checks. This pure consumer
 * guard preserves that distinction without an account or quota lookup.
 *
 * A cached reset is compared with the FAILURE observation, never Date.now.
 * It may validly elapse before render; the summary then omits only the
 * relative reset clause rather than retroactively invalidating the evidence.
 */
export function isDefiniteProviderLimitEvidence(
	value: unknown,
): value is ProviderLimitEvidence {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return false;
	const candidate = value as Record<string, unknown>;
	const {
		provider,
		model_id,
		brand,
		state,
		kind,
		resets_at_ms,
		observed_at_ms,
		evidence_at_ms,
		source,
	} = candidate;
	if (
		candidate.version !== 1 ||
		!nonemptyWireString(provider) ||
		!nonemptyWireString(model_id) ||
		!nonemptyWireString(brand) ||
		!positiveTimestamp(observed_at_ms) ||
		!positiveTimestamp(evidence_at_ms)
	)
		return false;
	if (source === "incident") {
		return (
			state === "depleted" &&
			(kind === "balance" || kind === "radient") &&
			resets_at_ms === null &&
			evidence_at_ms === observed_at_ms
		);
	}
	if (
		source !== "cached" ||
		state !== "limit_reached" ||
		kind !== "subscription"
	)
		return false;
	return (
		evidence_at_ms <= observed_at_ms &&
		finiteTimestamp(resets_at_ms) &&
		resets_at_ms > observed_at_ms
	);
}

function sameProviderLimit(
	a: ProviderLimitEvidence,
	b: ProviderLimitEvidence,
): boolean {
	return (
		a.version === b.version &&
		a.provider === b.provider &&
		a.model_id === b.model_id &&
		a.brand === b.brand &&
		a.state === b.state &&
		a.kind === b.kind &&
		a.resets_at_ms === b.resets_at_ms &&
		a.observed_at_ms === b.observed_at_ms &&
		a.evidence_at_ms === b.evidence_at_ms &&
		a.source === b.source
	);
}

/**
 * Admit only definite, well-formed evidence for the exact provider/model in the
 * incident head. Prose never supplements a missing field. Keeping the previous
 * equal object also preserves the reducer's no-change reference guarantee.
 */
function providerLimitEvidence(
	value: unknown,
	incidentProvider: string | null,
	previous?: ProviderLimitEvidence,
): ProviderLimitEvidence | undefined {
	if (!isDefiniteProviderLimitEvidence(value)) return undefined;
	const {
		provider,
		model_id,
		brand,
		state,
		kind,
		resets_at_ms,
		observed_at_ms,
		evidence_at_ms,
		source,
	} = value;
	const head = incidentProvider?.trim() ?? "";
	if (!head || `${provider}/${model_id}` !== head) return undefined;
	const parsed: ProviderLimitEvidence = {
		version: 1,
		provider,
		model_id,
		brand,
		state,
		kind,
		resets_at_ms,
		observed_at_ms,
		evidence_at_ms,
		source,
	};
	return previous && sameProviderLimit(parsed, previous) ? previous : parsed;
}

/**
 * The three facts a `session_incident` row paints.
 *
 * The MESSAGE is `details.raw` rather than the head line's remainder, and the
 * two are deliberately not interchangeable: the producer truncates the head at
 * 500 characters (`incidents.Incident.render`) and keeps the untruncated
 * original in `raw` (bounded at 1000), so the head is a rendering of the error
 * and `raw` is the error. The head's remainder is the fallback for a row
 * persisted without one, which is why the head is parsed at all.
 *
 * The DISCLOSURE is everything after the head line: the harness's suggested
 * action and its "this is why the previous turn ended" tail. Both are addressed
 * to the model — they are the reason the incident exists — so the reader's
 * message is the vendor's own words and the harness's advice is one click away.
 * A `session_incident` with no tail (there is none today, but the classifier's
 * hint is optional) discloses nothing and paints as a static line.
 */
function incidentRow(
	text: string,
	details: Record<string, unknown>,
	previousProviderLimit?: ProviderLimitEvidence,
): Pick<
	Extract<TranscriptRecord, { kind: "custom" }>,
	"headline" | "detail" | "category" | "provider" | "providerLimit"
> {
	const lines = text.split("\n");
	const head = lines[0].match(INCIDENT_HEAD);
	const raw = typeof details.raw === "string" ? details.raw.trim() : "";
	const message =
		raw ||
		(head ? lines[0].slice(head[0].length) : lines[0]).trim() ||
		text.trim();
	const tail = lines.slice(1).join("\n").trim();
	const incidentProvider = (head?.[1] ?? "").trim() || null;
	const providerLimit = providerLimitEvidence(
		details.provider_limit,
		incidentProvider,
		previousProviderLimit,
	);
	return {
		// The head's parenthetical is the `provider/model` that died, and the
		// harness's own advice for a rate limit is "tell the user which provider
		// hit the limit" — so it is a fact the row has to carry. It rides the
		// `object` column rather than the message, which is the ledger's slot for
		// a machine-voice identifier (a path, a URL, a command) and keeps the
		// vendor's own error string intact as the sentence.
		provider: incidentProvider,
		category: (head?.[2] ?? "").trim() || null,
		headline: message,
		detail: tail || null,
		...(providerLimit ? { providerLimit } : {}),
	};
}

/**
 * A relayed payload as a row: its headline, and the body behind the disclosure.
 *
 * `detail` is `null` when the headline IS the whole payload, because a disclosure
 * that repeats what the row already says promises material it does not add — the
 * same rule the notice register needed (round 2's U14), and the one 4 of the
 * store's job results at the 2026-09-14 scan — 39 then, 42 the next day — hit
 * once the colon join consumed their two-line body
 * (U16). The comparison is on the flattened text, so it holds whether the join
 * stitched lines together or the payload was one line to begin with.
 */
/**
 * The typed hub facts a comms producer stamps on a persisted user-role row.
 *
 * A hub steer persists as an ordinary user message whose text is the
 * model-facing envelope; re-reading that envelope is the guessing the marker
 * programme deletes. The producer writes the same facts a `hub_message`
 * custom carries under `provider_payload.hub_receipt`; this reads THAT,
 * positively: a malformed or body-less marker is not a receipt, and the row
 * keeps its ordinary user handling. Kept byte-compatible with the core
 * helper (`hub_receipts.hub_receipt_marker`) so one row classifies the same
 * on every surface.
 */
function hubReceiptMarker(
	providerPayload: unknown,
): Record<string, unknown> | null {
	if (typeof providerPayload !== "object" || providerPayload === null)
		return null;
	const marker = (providerPayload as Record<string, unknown>).hub_receipt;
	if (typeof marker !== "object" || marker === null) return null;
	const record = marker as Record<string, unknown>;
	/*
	 * VALIDATION IS THE CONTRACT, and it mirrors the core
	 * helper (`hub_receipts.hub_receipt_marker`, review round 3 R3-1) exactly. A valid
	 * marker needs a KNOWN producer direction and a non-empty string body;
	 * present flags normalise to booleans or UNKNOWN — never truthy-cast,
	 * never guessed from the body — and non-string advisory fields drop. A
	 * half-stamped row is not provenance, and the caller keeps its ordinary
	 * user handling for it.
	 */
	const direction = record.direction;
	if (direction !== "to_child" && direction !== "to_parent") return null;
	const body = record.body;
	if (typeof body !== "string" || !body.trim()) return null;
	const normalized: Record<string, unknown> = { ...record };
	for (const flag of ["expects_reply", "steer"] as const) {
		if (typeof normalized[flag] !== "boolean") normalized[flag] = null;
	}
	/*
	 * `actor`/`surface` are the operator composer's additive advisories
	 * (`docs/SUBAGENT_COMPOSER.md` § 3.2; `hub_receipts.py` validates the same
	 * four): `actor: "operator"` is what lets the child reader label the row
	 * "You" instead of as the parent's words (agent review round 1, M1). Same
	 * rule as label/job_id — a non-string value is dropped, never rendered.
	 */
	for (const advisory of ["label", "job_id", "actor", "surface"] as const) {
		if (advisory in normalized && typeof normalized[advisory] !== "string") {
			delete normalized[advisory];
		}
	}
	return normalized;
}

/**
 * The synthetic marker for a user row the OPERATOR'S RESUME launched.
 *
 * A child resumed from a composer is relaunched with the `<operator-message>`
 * envelope as its prompt (`comms._operator_resume`), and a launch prompt is
 * a bare user row the launcher never stamps. Without this it paints as the
 * operator's raw XML. The TUI folds that row as the same "You" receipt
 * (`subagent_view.py`); this is the desktop's half. Two guards keep it
 * positive: the payload must carry NO `hub_receipt` key at all (a stamped but
 * invalid marker is the producer's claim on the row and is never re-guessed
 * from the body — R3-1), and the envelope's instruction line must match the
 * core's byte for byte (`operatorEnvelopeBody`).
 */
function operatorLaunchMarker(
	providerPayload: unknown,
	text: string,
): Record<string, unknown> | null {
	if (
		typeof providerPayload === "object" &&
		providerPayload !== null &&
		"hub_receipt" in providerPayload
	)
		return null;
	const body = operatorEnvelopeBody(text);
	if (body === null) return null;
	return {
		direction: "to_child",
		expects_reply: false,
		steer: true,
		body,
		actor: OPERATOR_ACTOR,
	};
}

function relayRow(
	text: string,
): Pick<Extract<TranscriptRecord, { kind: "custom" }>, "headline" | "detail"> {
	const headline = headlineOf(text);
	const flat = text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.join(" ");
	return { headline, detail: flat === headline ? null : text };
}

/**
 * The line of a relayed payload that says something, bounded to a headline.
 *
 * Two kinds of line are not the message and are stepped over:
 *
 * 1. the envelope's own tags, opening or closing — `<parent-message>`, and the
 *    `</subagent-message>` an empty relay would otherwise paint;
 * 2. the channel's fixed instruction line (see `RELAY_INSTRUCTIONS`), which is
 *    byte-identical on 411 hub rows.
 *
 * The wake-arming clause was the third kind until round 7's R33. The strip was
 * scoped to a wake row, and what changed is the row rather than the rule: a
 * `wake_prompt` record is projected to its own `wake` kind before this path can
 * be reached (see the receipts branch in `durableRecord`), so nothing this
 * function edits is a wake's own words. Instrumented at both arms they took zero
 * hits across the suite and from real wake and peer payloads, and deleting them
 * left it green — which is why they are deleted rather than left looking live.
 *
 * When nothing survives, the ENVELOPE itself is the honest headline: a relay
 * with an empty body still names its label and job id
 * (`<subagent-message label='rollover-template-fix' job='5fb25794e06c'>`), which
 * is strictly better than a stray closing token.
 *
 * One further shape left the row stating a LABEL rather than the message it
 * exists to state (round 2's U10, measured): a chosen line that ENDS in a colon
 * is a heading with its outcome on the next line — `background job 'design849'
 * failed:` / `[Errno 28] No space left on device` — so the two are joined, which
 * was 37 of the store's 39 job results at the 2026-09-14 scan (the population
 * grows as the operator works; it was 42 the next day).
 *
 * The two wake shapes that sat beside it (round 2's U10, then D8/U15) are
 * DELETED rather than disabled, and the suite is the proof: instrumented at both
 * sites they took 0 hits over 110 tests and 0 from five real wake shapes fed
 * through both the durable and the live path, while the relay control hit. A
 * `wake_prompt` payload is claimed by the receipts branch in `durableRecord`
 * before `customRow` — this function's only caller — is reached, so a wake row
 * has no custom-row headline at all and rules about one could never fire. Upstream
 * owns the row a wake now paints (`receipt-row-model`, pinned by
 * `scripts/tool-row.test.mjs`).
 *
 * `customType` went with them: every arm that read it was wake-only, so the
 * parameter would be configuration nothing consults. Adding the parameter back
 * is the signal that a caller has a per-type rule again.
 */
function headlineOf(text: string): string {
	const lines = text
		.split("\n")
		.map((candidate) => candidate.trim())
		.filter(Boolean);
	/** Whether a line is the payload's own words rather than the channel's. */
	const speaks = (line: string) =>
		!ENVELOPE_TAG.test(line) && !isRelayInstruction(line);
	const substantive = lines.find(speaks);
	const opening = lines.find(
		(line) => ENVELOPE_TAG.test(line) && !line.startsWith("</"),
	);
	let chosen = substantive ?? opening ?? text.trim();

	const at = lines.indexOf(chosen);
	if (at >= 0 && chosen.endsWith(":")) {
		const outcome = lines.slice(at + 1).find(speaks);
		if (outcome) chosen = `${chosen} ${outcome}`;
	}

	return bounded(chosen);
}

/** Whether a line is one of the channel's fixed instruction lines. */
function isRelayInstruction(line: string): boolean {
	return RELAY_INSTRUCTIONS.has(line.replace(/\s+/g, " ").trim().toLowerCase());
}

/** Cut a headline to its bound, on a word boundary so it reads as one. */
function bounded(headline: string): string {
	const trimmed = headline.trim();
	if (trimmed.length <= HEADLINE_MAX) return trimmed;
	const cut = trimmed.slice(0, HEADLINE_MAX);
	const lastSpace = cut.lastIndexOf(" ");
	return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/**
 * The key the harness stamps on a user row it minted itself.
 *
 * IT IS THE PYTHON SIDE'S CONSTANT, SPELLED HERE BECAUSE THE RENDERER CANNOT IMPORT
 * PYTHON: `RENDERED_INJECTION_KEY` in `local_operator/compaction/cutpoint.py` (the
 * stamp is written at mint in `harness/render.py`). The marker is STRUCTURAL — a
 * field on the row's own payload — and that is why it is the PRIMARY read: it
 * cannot drift with a producer's wording, and its strict `=== true` fails safe.
 * It is not the whole contract on its own: rows written before it existed carry
 * nothing to read, and `harness-chrome.ts` mirrors core's own recogniser for the
 * goal families those rows belong to, applied only after this marker says no.
 */
const HARNESS_INJECTION_KEY = "harness_injected";

/**
 * Whether the harness minted this row, i.e. nobody typed it.
 *
 * A user row carrying the stamp is the harness's own chrome — a loop prompt, a goal
 * continuation — and the marker's own docblock on the Python side says what that
 * means for a surface: *"a row carrying it was never typed by a person, so no
 * human-facing surface may paint it as their words."* This reducer is where the
 * desktop delivers on that, for BOTH of its wire paths, because the alternative is
 * the loop's internal prompt appearing in the transcript as the user's own message.
 *
 * STRICT `=== true`, AND THE ASYMMETRY IS DELIBERATE: the producer writes a JSON
 * boolean, so anything else — an absent field, a field a newer writer renamed, a
 * string — is read as NOT injected and the row paints as it always did. Hiding a
 * row a person really typed is a worse failure than showing one they did not, and
 * this is the one direction of the test that fails safe.
 */
const isHarnessInjected = (payload: unknown): boolean => {
	if (!payload || typeof payload !== "object") return false;
	return (payload as Record<string, unknown>)[HARNESS_INJECTION_KEY] === true;
};

/**
 * Whether this session's owner runs the queued-ask engine — the mode every
 * ask-gate settle-only seam keys on (design `docs/design/ask-gate.md` §3).
 *
 * THE DESKTOP'S READ OF THE CAPABILITY PROXY: a well-formed `asks` list, OR
 * the presence of `asks_open` (a number — zero included), on the frontend
 * state.
 *
 * - a core that predates the R1 fix publishes BOTH fields only while at least
 *   one ask is outstanding (`ask_wire` returns them as a pair; an empty queue
 *   is published as ABSENCE), so on an empty queue the read is false and a
 *   divert's running row shows for the gate — the residual the design's §5
 *   records, on OLD CORES only;
 * - a core at the fix publishes `asks_open` (value ≥ 0, 0 included) whenever
 *   the queued engine is live, `asks` staying absent-on-empty so clients that
 *   read that field alone are untouched; the first-ask case — a gate running
 *   on an empty queue — then reads true.
 *
 * The core's `queued_ask_engine_live` switches its viewer arm to the same pair
 * with the same fix (one function, one answer on both arms; the R1 exchange is
 * in this PR's thread) — until that head lands it reads `asks` alone, which
 * this read still understands. Absence of both fields is "cannot say" — a core
 * that predates the queued engine's wire fields, or a frame whose byte bound
 * dropped the last field — and every caller keeps today's mount for it, with
 * the settle marker still dropping a divert. Never read absence as "the engine
 * is off".
 *
 * WHY THE SHAPES ARE CHECKED, NOT JUST PRESENCE (review round 2, M2): `asks`
 * keeps the array check the old read had, so a malformed value cannot turn a
 * frame the old code called unreadable into a suppression — conservative in
 * the direction that matters. `asks_open` is read for presence because zero is
 * a value (the empty-but-live queue), and its only real shapes are numbers; a
 * corrupt value can only come from a frame no publisher emits, and a
 * false-capable read self-corrects at settle (a raise creates its row there, a
 * divert drops).
 *
 * Spelled against the fields directly rather than through `sessionAsks`
 * (`ask-queue.ts`): that module carries the desktop API surface, and this one
 * bundles standalone in `scripts/transcript-reducer.test.mjs`.
 */
export function queuedAskEngineLive(
	frontend: CanonicalFrontendState | null | undefined,
): boolean {
	return (
		frontend != null &&
		(Array.isArray(frontend.asks) || frontend.asks_open != null)
	);
}

/**
 * Whether a tool result's `details` mapping carries the ask gate's divert
 * marker (design §3; the core's `is_ask_gate_divert_details`).
 *
 * A diverted ask's result carries
 * `{"ask_gate": {"hidden": true, "verdict": …, "reason": …}}`, riding the
 * live `tool_execution_end` result's `details` and the durable row's
 * `payload.provider_payload.details` with one meaning: this call/result pair
 * never happened for the user. The read is deliberately TOTAL and narrow — a
 * missing, renamed or malformed marker is `false`, and a core that predates
 * the gate (which never writes one) paints exactly as it does today.
 */
function isAskGateDivertDetails(details: unknown): boolean {
	if (!details || typeof details !== "object") return false;
	const gate = (details as Record<string, unknown>).ask_gate;
	if (!gate || typeof gate !== "object") return false;
	return Boolean((gate as Record<string, unknown>).hidden);
}

/**
 * The `ask` tool's name, spelled once — a copy of the core's `_ASK_TOOL_NAME`
 * for the same reason that module copies it: only ever compared, so a rename
 * upstream shows up as a predicate that stops matching rather than as a pass.
 */
const ASK_TOOL_NAME = "ask";

/**
 * Whether a call's rows are SETTLE-ONLY on this surface (design §3 rows 2/6).
 *
 * While the queued engine is live an `ask` call gets NO live row while it is
 * being dictated or running: the forked clearance check may divert it, and the
 * design rejects a row that flashed for the gate's whole duration on every
 * surface. Its one row is created at SETTLE — the receipt for a raise, nothing
 * for a divert (the marker is read there). `queuedEngine` is the caller's mode
 * read; `false`/absent keeps today's mount, and the settle-marker drop still
 * covers that path. A never-run verdict (`not_run_reason`) is exempt at the
 * call sites: it is a TERMINAL settle of a call that never ran — no gate ran,
 * a divert is impossible — and it renders exactly as today.
 */
function isSettleOnlyAsk(
	toolName: unknown,
	queuedEngine: boolean | undefined,
): boolean {
	return queuedEngine === true && String(toolName ?? "") === ASK_TOOL_NAME;
}

/**
 * Whether a page row is OLDER than the live frame that last wrote the row on
 * screen - the one question that decides which of two disagreeing states wins.
 *
 * THE OPERATOR'S REPORT, at the merge that decides it (2026-10-26: "the history
 * jitters back to an earlier state of an agent response, then returns to the
 * latest"). A `/history` read and a live frame are two sources with two clocks,
 * and neither content nor timestamps can order them: the page may state an
 * owner's mid-stream projection (its `_live_history` row for a message still
 * being written, `session/attached.py::display_history_window`) while the live
 * stream has already delivered the assembled end - and a genuine CORRECTION is
 * a page that disagrees with the live text too, which is why "disagrees" can
 * never be the test.
 *
 * So the comparison is between CLOCKS THE CALLER CAN WITNESS. Every record a
 * live frame writes carries `frame` (its epoch/seq), and every history read is
 * dispatched with the receipt high-water mark the pane had at that moment. If
 * the row's stamp is NEWER than the read's dispatch, the page was answered from
 * a source that had not seen that write, whatever a clock says - so the page
 * cannot rewrite it. A page dispatched after the write still wins, which is
 * what keeps a correction (including one that SHORTENS an answer) landing.
 *
 * Kept deliberately narrow: no witness (a first hydration), another epoch (an
 * owner rebuild restarts the numbering), or no stamp (a row no live frame wrote)
 * all fall through to durable-wins-by-id.
 */
function pageRowIsOlderThanLiveRow(
	current: TranscriptRecord,
	witness: DesktopStreamCursor | null | undefined,
): boolean {
	const stamp = "frame" in current ? current.frame : undefined;
	if (!stamp || !witness) return false;
	if (stamp.epoch !== witness.epoch) return false;
	return stamp.seq > witness.seq;
}

/**
 * The one logical record a nested call's diff binding contributes, keyed by
 * the NESTED call id (`tool:<call_id>`) so the live end event, a replayed page
 * and a later upsert all land on the same record - one row, one focus key.
 *
 * Executor status stays the executor's: when a record already exists for the
 * call (the live nested end event, or a durable row), it is kept as it is and
 * only GAINS the descriptor if it had none. A record that exists only because
 * of the binding claims nothing beyond the capture (`captureOnly`): no output,
 * no error, no duration, zero counts - a metadata row cannot state `+N/-N`,
 * and the descriptor's row total is not an added/removed count.
 */
function bindingRecord(
	entry: DesktopHistoryPage["entries"][number],
	ts: number,
	previous: TranscriptRecord | undefined,
): TranscriptRecord | null {
	const payload = entry.payload;
	if (!isAdmittedDiffBinding(payload)) return null;
	const details = (payload as { details?: { session_id?: unknown } }).details;
	// Admission already checked the view's id; re-parse under the id admission
	// accepted so the reducer reads the same validated fields, not raw ones.
	const binding = parseDiffBinding(
		payload,
		typeof details?.session_id === "string" ? details.session_id : null,
	);
	if (!binding) return null;
	if (previous?.kind === "tool" && previous.toolCallId === binding.callId) {
		if (!previous.captureOnly) {
			return previous.diffFull
				? previous
				: { ...previous, diffFull: binding.descriptor };
		}
		if (
			previous.diffFull &&
			sameDescriptor(previous.diffFull, binding.descriptor)
		)
			return previous;
	}
	return {
		kind: "tool",
		id: `tool:${binding.callId}`,
		ts,
		toolCallId: binding.callId,
		toolName: binding.tool,
		intent: null,
		args: null,
		phase: "done",
		argumentBytes: 0,
		notRunReason: null,
		notRunKind: null,
		neverSent: false,
		output: null,
		isError: false,
		durationS: null,
		startedAt: null,
		endedAt: null,
		images: EMPTY_IMAGES,
		added: 0,
		removed: 0,
		diff: null,
		diffTruncatedRows: 0,
		diffFull: binding.descriptor,
		captureOnly: true,
		stopped: false,
	};
}

function sameDescriptor(a: DiffFullDescriptor, b: DiffFullDescriptor): boolean {
	return (
		a.state === b.state &&
		(a.state !== "archived" || (b.state === "archived" && a.rows === b.rows))
	);
}

/**
 * The record key an entry upserts under when it is not its own entry id: a
 * tool row's (or a diff binding's NESTED) call id. One lookup for both history
 * merges, so a binding replayed on a later page finds the record it made.
 */
function entryCallKey(entry: DesktopHistoryPage["entries"][number]): string {
	const payload = entry.payload as Record<string, unknown> | undefined;
	if (
		entry.type === "custom" &&
		payload?.custom_type === DIFF_BINDING_CUSTOM_TYPE
	) {
		const details = payload.details as Record<string, unknown> | undefined;
		return `tool:${typeof details?.call_id === "string" ? details.call_id : ""}`; // i18n: ignore internal record-index key; never rendered
	}
	return `tool:${String(payload?.tool_call_id ?? "")}`; // i18n: ignore internal record-index key; never rendered
}

/**
 * `durableRecordBody` plus the clipped-row marker. The marker is stamped here,
 * once, so full pages, peer payloads and hydrated spans carry it without
 * teaching every record builder about clipping. Keep the page's inline UI
 * envelope on all three paths.
 */
function durableRecord(
	entry: DesktopHistoryPage["entries"][number],
	previous?: TranscriptRecord,
	inlineUiEnvelope?: unknown,
	fork?: TranscriptState["fork"],
): TranscriptRecord | null {
	if (isAgentContextEntry(entry)) {
		// Drop before the clipped-row fallback can turn it into a placeholder.
		return null;
	}
	const marker = parseClippedMarker(entry.truncated);
	let record =
		durableRecordBody(entry, previous, inlineUiEnvelope) ??
		(marker?.omitted ? withheldRecord(entry) : null);
	if (!record) return record;
	if (fork && record.kind === "user") {
		// A serve-time fallback could put an inherited message on the child
		// side. As for the paging cursor, zero means no known journal instant.
		record = { ...record, journalTs: forkEntryTime(entry) };
	}
	// Stamp `invocationStart: true` sparsely from wire `entry.invocation_start`
	// (or payload fallback), and preserve a live-stamped `invocationStart: true`
	// across older-core tail refreshes that omit the field.
	const wireInvocationStart =
		entry.invocation_start === true ||
		(entry.payload as Record<string, unknown> | undefined)?.invocation_start ===
			true;
	const keepPriorInvocationStart =
		entry.invocation_start !== false && previous?.invocationStart === true;
	if (
		(wireInvocationStart || keepPriorInvocationStart) &&
		!record.invocationStart
	) {
		record = { ...record, invocationStart: true };
	}
	if (marker) {
		const clipped = { ...marker, entryId: entry.id };
		// Keep the painted marker's REFERENCE when unchanged: `shallowEqual`
		// compares by `!==`, and a fresh object on every re-read would repaint the row.
		const kept =
			previous?.clipped &&
			previous.clipped.entryId === clipped.entryId &&
			sameClippedMarker(previous.clipped, clipped)
				? previous.clipped
				: clipped;
		return record.clipped === kept ? record : { ...record, clipped: kept };
	}
	// A re-read that now fits (the row was edited down, or the budget grew)
	// must not keep a stale marker carried over from `previous`.
	return withoutClipped(record);
}

/** The record with no clipped marker; the same reference when it had none. */
function withoutClipped<T extends ClippedStamp>(record: T): T {
	if (!record.clipped) return record;
	const { clipped: _stale, ...rest } = record;
	return rest as T;
}

/**
 * The stand-in record for a WITHHELD row (`truncated.omitted: true`).
 *
 * WHY. The core withholds a row it cannot even preview (a supplement over the
 * history budget, a checkpoint) and serves it with an EMPTY payload: no
 * `details`, no content. Every kind's builder then returns null - a supplement
 * has no anchor to key on - and without this the row would vanish from the
 * page, the silent loss the marker exists to prevent (agent review round 1,
 * M1). The record is a plain `custom` row at the ENTRY's id; `TranscriptRow`
 * paints the placeholder in its body's place, so nothing of the custom row's
 * own anatomy shows.
 *
 * CONSTRAINT. Only kinds the transcript would have painted: a withheld
 * bookkeeping row (`SILENT_CUSTOM_TYPES`, which includes the state checkpoint)
 * stays invisible, exactly as it would have been whole.
 */
function withheldRecord(
	entry: DesktopHistoryPage["entries"][number],
): TranscriptRecord | null {
	const payload = entry.payload ?? {};
	const customType =
		typeof payload.custom_type === "string" ? payload.custom_type : "";
	if (entry.type === "custom") {
		if (SILENT_CUSTOM_TYPES.has(customType)) return null;
	} else if (entry.type !== "message") return null;
	const type = customType || entry.type;
	return {
		kind: "custom",
		id: entry.id,
		ts: Math.round((entry.ts ?? 0) * 1000),
		customType: type,
		text: "",
		attribution: "system",
		...customRow(type, "", {}),
	};
}

function sameProviderFailure(
	a: ProviderFailureDetails,
	b: ProviderFailureDetails,
): boolean {
	return (
		a.provider === b.provider &&
		a.model_id === b.model_id &&
		a.kind === b.kind &&
		a.status === b.status &&
		a.switch_model_suggested === b.switch_model_suggested
	);
}

/**
 * Parse additive structured `details.provider_failure` emitted by newer cores
 * on `session_incident` rows. Returns `undefined` when absent or malformed so
 * older cores stay 100% compatible, and preserves the prior object reference
 * when unchanged so `shallowEqual` avoids spurious re-renders on replay.
 */
function parseProviderFailure(
	value: unknown,
	previous?: ProviderFailureDetails,
): ProviderFailureDetails | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return undefined;
	const candidate = value as Record<string, unknown>;
	const parsed: ProviderFailureDetails = {};
	if (typeof candidate.provider === "string" && candidate.provider.trim()) {
		parsed.provider = candidate.provider.trim();
	}
	if (typeof candidate.model_id === "string" && candidate.model_id.trim()) {
		parsed.model_id = candidate.model_id.trim();
	}
	if (typeof candidate.kind === "string" && candidate.kind.trim()) {
		parsed.kind = candidate.kind.trim();
	}
	if (
		typeof candidate.status === "number" &&
		Number.isInteger(candidate.status) &&
		candidate.status >= 100 &&
		candidate.status <= 599
	) {
		parsed.status = candidate.status;
	}
	if (typeof candidate.switch_model_suggested === "boolean") {
		parsed.switch_model_suggested = candidate.switch_model_suggested;
	}
	if (Object.keys(parsed).length === 0) return undefined;
	return previous && sameProviderFailure(parsed, previous) ? previous : parsed;
}

function durableRecordBody(
	entry: DesktopHistoryPage["entries"][number],
	/**
	 * The record already painted for this id, if any. It carries TWO facts, and
	 * neither is optional:
	 *
	 * - an unchanged `images` array keeps its REFERENCE across a re-read of the
	 *   same history page — `shallowEqual` compares by `!==`, so a freshly built
	 *   array would report every replayed row as changed and re-render it;
	 * - a compaction row keeps the SENTENCE it already carries, which is the live
	 *   line the pairing moved onto it. The durable entry has no sentence of its
	 *   own to replace it with, and recomputing one would strip the figures on the
	 *   very next read — that is what makes `collapseSettledCompactions`
	 *   idempotent.
	 */
	previous?: TranscriptRecord,
	inlineUiEnvelope?: unknown,
): TranscriptRecord | null {
	const payload = entry.payload ?? {};
	const ts = Math.round((entry.ts ?? 0) * 1000);
	if (entry.type === "compaction") {
		/*
		 * The sentence a row already carries is KEPT. The entry has no sentence of
		 * its own — only counts — so there is nothing here for it to disagree with,
		 * and recomputing one would strip the figures the pairing put there on the
		 * very next read (review round 3, R3-1: the second application of a page was
		 * enough). This is the fact that makes `collapseSettledCompactions`
		 * idempotent, and it is stated where the recomputation would otherwise live.
		 */
		const kept =
			previous?.kind === "compaction" ? previous.text : COMPACTED_LINE;
		// The entry's own figure, which is the pass's fingerprint: `append_compaction`
		// writes `tokens_before` and no after-figure, and that one number is what lets
		// this row be paired with its live line by identity rather than by clock.
		const before = payload.tokens_before;
		return {
			kind: "compaction",
			id: entry.id,
			ts,
			text: kept,
			...(typeof before === "number" ? { before } : {}),
		};
	}
	/*
	 * The refusal's own durable row, painted rather than dropped: see
	 * `compactionOutcome` for why it is the only surface this pass has.
	 */
	if (
		entry.type === "message" &&
		payload.custom_type === "compaction_refused"
	) {
		const details = (payload.details ?? {}) as Record<string, unknown>;
		const outcome = compactionOutcome(String(details.detail ?? ""));
		return {
			kind: "notice",
			id: entry.id,
			ts,
			text: outcome.text,
			copy: outcome.copy,
			level: outcome.level,
		};
	}
	if (
		entry.type === "custom" &&
		payload.custom_type === "completion_attention"
	) {
		const details = (payload.details ?? {}) as Record<string, unknown>;
		if (typeof details.anchor === "string") {
			if (details.kind === "closed") {
				// THE NEUTRAL CLOSURE (v2, 2026-09-29): the disposal caught a run
				// that spent no provider round-trip, so the record is a receipt —
				// info ink, never danger. It keeps `complete: true` so the
				// working-line ladder retires the wait the same way an incident
				// does: a runtime that has been disposed is not still working.
				return {
					kind: "notice",
					id: details.anchor,
					ts,
					complete: true,
					text: CLOSED_OUTCOME_TEXT,
					level: "info",
				};
			}
			if (details.kind === "retired") {
				// THE RETIRE-FOR-BUILD ROW (2026-09-29): a cut for an update is
				// warning, never danger, and it keeps `complete: true` for the
				// closure's own reason above — the runtime is quitting, so the
				// working-line wait must retire beside the row.
				return {
					kind: "notice",
					id: details.anchor,
					ts,
					complete: true,
					text: RETIRED_OUTCOME_TEXT,
					level: "warning",
				};
			}
			if (details.kind === "error" || details.kind === "interrupted") {
				const copy: NoticeCopy =
					details.kind === "error"
						? { id: "stopped_with_error" }
						: { id: "interrupted" };
				// Preserve the marker's durable position. Appending an old failure at
				// the current retry tail would misrepresent which outcome was viewed.
				return {
					kind: "notice",
					id: details.anchor,
					ts,
					complete: true,
					text: noticeCopyText(copy),
					copy,
					level: details.kind === "error" ? "error" : "warning",
				};
			}
		}
	}
	/*
	 * A supplement row (`type: "custom"`, `custom_type: "supplement_v1"`), the raw
	 * journal shape the history page serves (memo §2.7(b)). Its `details` are the
	 * contract's `SupplementDetails`; the record is keyed by ANCHOR and merged with
	 * whatever this transcript already holds for that anchor, so a replayed page
	 * and a live beat land on one block.
	 */
	if (
		entry.type === "custom" &&
		payload.custom_type === SUPPLEMENT_CUSTOM_TYPE
	) {
		const details = (payload.details ?? {}) as Record<string, unknown>;
		return supplementRecordFromDetails(ts, details, previous);
	}
	/*
	 * A NESTED WRITE/EDIT DIFF BINDING. Painted only when one of the two
	 * admission doors in `diff-history-model.ts` marked THIS payload object
	 * (a projected parent page, or a raw child candidate the scoped GET
	 * confirmed); an unadmitted lookalike - an agent printing the same JSON into
	 * a raw transcript - is dropped, never painted as a stand-in.
	 */
	if (
		entry.type === "custom" &&
		payload.custom_type === DIFF_BINDING_CUSTOM_TYPE
	)
		return bindingRecord(entry, ts, previous);
	if (entry.type !== "message") return null;
	const kind = String(payload.kind ?? "message");
	if (kind === "custom") {
		const customType = String(payload.custom_type ?? "");
		if (SILENT_CUSTOM_TYPES.has(customType)) return null;
		// A binding in the MESSAGE envelope is no door the core serves one
		// through; never let the generic custom arm paint its JSON as text.
		if (customType === DIFF_BINDING_CUSTOM_TYPE) return null;
		const details = (payload.details ?? {}) as Record<string, unknown>;
		// The receipts come before the generic branch, which would paint
		// `details.text` — the model-facing envelope for both of them.
		//
		// A peer row is projected from `details.body` + `details.sender`, the two
		// fields the UIs are supposed to render (the phone's fold does exactly
		// that). The envelope is parsed rather than required, because a row from an
		// older producer may carry only it; either way no envelope reaches the
		// view.
		if (customType === "hub_message") {
			const receipt = hubFields(details);
			if (!receipt.body.trim()) return null;
			const old = previous?.kind === "custom" ? previous.receipt : undefined;
			if (old && sameSender(old.sender, receipt.sender))
				receipt.sender = old.sender;
			return {
				kind: "custom",
				id: entry.id,
				ts,
				customType,
				text: receipt.envelope,
				attribution: "user",
				...customRow(customType, receipt.envelope || receipt.body, details),
				receipt:
					old &&
					(Object.keys(receipt) as (keyof HubReceipt)[]).every(
						(key) => old[key] === receipt[key],
					)
						? old
						: receipt,
				images: extractImages(
					payload.content ? payload : details,
					entry.id,
					previous?.kind === "custom" ? previous.images : undefined,
				),
			};
		}
		if (customType === PEER_MESSAGE_CUSTOM_TYPE) {
			const { body, sender } = peerFields(details);
			return {
				kind: "peer",
				id: entry.id,
				ts,
				body,
				// Reused by reference when a replayed page teaches nothing new, or
				// `shallowEqual` reports this row as changed on every re-read (the same
				// bargain `extractImages` strikes for `images`).
				sender:
					previous?.kind === "peer" && sameSender(previous.sender, sender)
						? previous.sender
						: sender,
			};
		}
		// A wake receipt is the delivery verbatim; the headline and the prompt are
		// derived at paint time. The CATCH-UP is not a receipt — see
		// `wakeIsCatchup` for the two surfaces that skip it and why. A HIDDEN
		// delivery (a patience fire, Aida's first-run trigger) is not one either:
		// see `wakeIsHidden`. This one arm covers BOTH doors: a wake is a custom
		// message, which the core never announces as a live user `message_start`
		// (`session.py` emits that for role "user" Messages only), so its live
		// arrival is a `history_delta` row - and that case maps every row through
		// this same function.
		if (customType === WAKE_PROMPT_CUSTOM_TYPE) {
			if (wakeIsCatchup(details) || wakeIsHidden(details)) return null;
			const text = String(details.text ?? "");
			if (!text.trim()) return null;
			return { kind: "wake", id: entry.id, ts, text };
		}
		if (customType === ASK_RESPONSE_CUSTOM_TYPE) {
			/*
			 * The structured half is what a person needs; `details.text` is the
			 * model-facing report (`response_text`) and is deliberately NOT painted.
			 *
			 * `answers` is rebuilt defensively rather than cast: it arrives from the
			 * transcript store, and a row that trusted its shape would throw on the
			 * whole pane for one malformed line (the reducer's standing rule for
			 * every untyped wire field).
			 */
			const rawAnswers = details.answers;
			const answers: Record<string, string[]> = {};
			if (rawAnswers && typeof rawAnswers === "object")
				for (const [key, values] of Object.entries(
					rawAnswers as Record<string, unknown>,
				))
					answers[String(key)] = Array.isArray(values)
						? values.map((value) => String(value))
						: [];
			const questions = parseAskQuestions(
				details.questions,
				details.status === "answered",
			);
			return {
				kind: "ask_response",
				id: entry.id,
				ts,
				askId: String(details.ask_id ?? ""),
				...(typeof details.tool_call_id === "string" && details.tool_call_id
					? { toolCallId: details.tool_call_id }
					: {}),
				status: String(details.status ?? "answered"),
				/*
				 * THE DISMISSAL'S ATTRIBUTION (harness PR #2833). Passed through as the
				 * row sent it: an object or `null`, never a guessed surface. The receipt's
				 * sentence is `askResponseSummary`'s, shared with the other statuses.
				 */
				by:
					details.by && typeof details.by === "object"
						? (details.by as { surface?: string })
						: null,
				reason: typeof details.reason === "string" ? details.reason : null,
				questions,
				// The durable contract is public-only. Do not retain unexpected raw
				// secret cells in the transcript model, even on a skewed writer.
				answers: askPaintableAnswers(questions, answers),
				secretLost: details.secret_lost === true,
			};
		}
		if (customType === ASK_TIMEOUT_CUSTOM_TYPE) {
			const waited = Number(details.waited_s);
			return {
				kind: "ask_timeout",
				id: entry.id,
				ts,
				askId: String(details.ask_id ?? ""),
				// A non-finite wait is reported as zero, which `askWaitedText` prints
				// as "a while" rather than rounding up to an hour the row cannot
				// substantiate - the whole reason that helper refuses to guess.
				waitedS: Number.isFinite(waited) && waited > 0 ? waited : 0,
				urgent: details.urgent === true,
				questions: parseAskQuestions(details.questions),
				...(typeof details.lapsed_while_stopped === "boolean"
					? { lapsedWhileStopped: details.lapsed_while_stopped }
					: {}),
			};
		}
		// The MESSAGE-row spelling of a supplement (a `history_delta` replay folds
		// journal rows into this envelope: `kind: "custom"` carrying the raw
		// `custom_type`/`details`). One arm for both doors, so a live replay and a
		// durable page cannot produce two different records.
		if (customType === SUPPLEMENT_CUSTOM_TYPE) {
			return supplementRecordFromDetails(ts, details, previous);
		}
		/*
		 * A credential transfer notice is painted from its structured fields,
		 * never from `details.text` (the model-facing sentence, kept only as the
		 * row's raw source). Built BEFORE the generic arm, which would either paint
		 * that sentence or, with no text, drop the row: this notice is always one
		 * visible line.
		 */
		if (customType === TRANSFER_NOTICE_CUSTOM_TYPE) {
			return {
				kind: "custom",
				id: entry.id,
				ts,
				customType,
				text: typeof details.text === "string" ? details.text : "",
				transferNotice: transferNoticeOf(details),
				attribution: "system",
				level: "info",
				headline: "",
				detail: null,
				category: null,
				provider: null,
			};
		}
		// Terminal audio settlements deliberately have an empty `detail`.
		// Their explicit amount/basis is the receipt, not absence of a row.
		const settlement =
			customType === "audio_settle_v1" && details.terminal === true
				? soundCostCaption(details)
				: null;
		const text = settlement ?? String(details.text ?? details.detail ?? "");
		const music =
			customType === "job_result" ? musicReceiptOf(details) : undefined;
		const video =
			customType === "job_result" && !music
				? videoReceiptOf(details)
				: undefined;
		// Media receipts carry their own visible body even without a sentence.
		if (!text.trim() && !music && !video) return null;
		const prevRelayAskId =
			customType === ASK_RELAY_CUSTOM_TYPE && previous?.kind === "custom"
				? previous.relayAskId
				: undefined;
		const relayAskId =
			customType === ASK_RELAY_CUSTOM_TYPE
				? typeof details.ask_id === "string" && details.ask_id.length > 0
					? details.ask_id
					: prevRelayAskId
				: undefined;
		return {
			kind: "custom",
			id: entry.id,
			ts,
			customType,
			text,
			...(music
				? { music, images: music.tracks.flatMap((track) => track.images) }
				: {}),
			...(video ? { video, images: video.clip ? [video.clip] : [] } : {}),
			...(customType === "job_result" &&
			details.media_result === true &&
			mediaJobId(details.job)
				? { mediaJobId: String(details.job) }
				: {}),
			...(customType === "job_result" &&
			typeof details.job_id === "string" &&
			details.job_id.length > 0
				? { jobId: details.job_id }
				: {}),
			...(customType === "job_result" &&
			(details.job_status === "completed" ||
				details.job_status === "failed" ||
				details.job_status === "cancelled" ||
				details.job_status === "paused")
				? {
						jobStatus: details.job_status,
						jobLabel:
							typeof details.label === "string"
								? senderField(details.label) || undefined
								: undefined,
					}
				: {}),
			...(relayAskId ? { relayAskId } : {}),
			...(customType === "monitor_prompt" && typeof details.name === "string"
				? { monitorName: senderField(details.name) || undefined }
				: {}),
			// Lifecycle notices and deltas share the custom type. Use the producer's
			// kind, not words from a watched diff (or notify, which is opt-in on deltas).
			...(customType === "monitor_prompt" &&
			(details.kind === "disabled" ||
				details.kind === "stalled" ||
				details.kind === "blind")
				? { monitorAlert: true as const }
				: {}),
			...(customType === "team_bridge_message"
				? {
						bridgeReceipt: bridgeReceiptOf(details, text),
					}
				: {}),
			...(customType === "session_incident"
				? (() => {
						const providerFailure = parseProviderFailure(
							details.provider_failure,
							previous?.kind === "custom"
								? previous.providerFailure
								: undefined,
						);
						return providerFailure ? { providerFailure } : {};
					})()
				: {}),
			attribution:
				(payload.attribution as "user" | "agent" | "system") ?? "system",
			...customRow(
				customType,
				text,
				details,
				previous?.kind === "custom" ? previous.providerLimit : undefined,
			),
		};
	}
	const role = String(payload.role ?? "");
	if (role === "user") {
		/*
		 * A COMMS STEER PERSISTS AS A USER-ROLE ROW whose text is the
		 * model-facing envelope. The producer stamps the typed facts on
		 * `provider_payload.hub_receipt`; that positive provenance is read
		 * BEFORE any human-row classification, so the row becomes the SAME
		 * hub receipt the custom path paints — never a fabricated operator
		 * turn, never the envelope. Rows without the marker keep their
		 * existing treatment.
		 */
		const hub =
			hubReceiptMarker(payload.provider_payload) ??
			operatorLaunchMarker(payload.provider_payload, messageText(payload));
		if (hub) {
			const receipt = hubFields({ ...hub, text: messageText(payload) });
			if (receipt.body.trim()) {
				const old = previous?.kind === "custom" ? previous.receipt : undefined;
				if (old && sameSender(old.sender, receipt.sender))
					receipt.sender = old.sender;
				// Carry any images the row (or its echo) already owned, by the
				// same reference-preserving rule the custom arm uses: a later
				// repair must not orphan the original owner/index.
				const prevImages =
					previous?.kind === "custom" || previous?.kind === "user"
						? previous.images
						: undefined;
				return {
					kind: "custom",
					id: entry.id,
					ts,
					customType: "hub_message",
					text: receipt.envelope,
					attribution: "user",
					...customRow("hub_message", receipt.envelope || receipt.body, {
						...hub,
						text: messageText(payload),
					}),
					receipt:
						old &&
						(Object.keys(receipt) as (keyof HubReceipt)[]).every(
							(key) => old[key] === receipt[key],
						)
							? old
							: receipt,
					images: extractImages(payload, entry.id, prevImages),
				};
			}
		}
		/*
		 * A row the harness minted is dropped, not restyled.
		 *
		 * The durable path needs its own check even though the live path has one:
		 * they are different branches over different payload shapes, and a session
		 * opened fresh (or reconciled after a reattach) reads its turns back from
		 * these rows. Suppressing only the live one would leave the harness's prompt
		 * in the transcript of every session that was reloaded — the every-reopen
		 * case the marker exists for.
		 */
		if (isHarnessInjected(payload.provider_payload)) return null;
		const text = messageText(payload);
		/*
		 * THE LEGACY FALLBACK: a row written before the marker existed, or sent by
		 * an owner on an older build, carries no stamp to read — the operator's own
		 * stored transcript (2026-09-29) still held ten goal-continuation rows that
		 * painted as the user's own words. Core keeps its recogniser for exactly
		 * these rows and names it beside the marker (`docs/DESKTOP_API.md`); the
		 * check is `harness-chrome.ts`, which mirrors its goal legs. It runs only
		 * after the marker read above said no, so the structural stamp stays the
		 * primary one.
		 */
		if (isHarnessChromeText(text)) return null;
		// Harness-authored user rows (recovery notices, wake prompts) are
		// machine voice: they render as notices rather than as the person.
		if (text.startsWith("Harness recovery notice:")) {
			return { kind: "notice", id: entry.id, ts, text, level: "warning" };
		}
		/*
		 * A `$skill` payload is stamped with the row it belongs to, so a REPLAYED
		 * invocation paints the seal the live one painted (see the `skill` field's
		 * own note). Read off the payload every host already stores, which is what
		 * makes this reach the sessions written before the row existed.
		 */
		const skill = skillOf(text);
		const documents = extractDocuments(
			payload,
			entry.id,
			previous?.kind === "user" ? previous.documents : undefined,
		);
		return {
			kind: "user",
			id: entry.id,
			ts,
			text,
			images: extractImages(
				payload,
				entry.id,
				previous?.kind === "user" ? previous.images : undefined,
			),
			...(documents.length ? { documents } : {}),
			...(skill ? { skill } : {}),
		};
	}
	if (role === "assistant") {
		const toolCalls = Array.isArray(payload.tool_calls)
			? (payload.tool_calls as Record<string, unknown>[])
			: [];
		const text = messageText(payload);
		const inlineUi = readInlineUi(
			inlineUiForRow(inlineUiEnvelope, entry.id),
			text,
			previous?.kind === "assistant" ? previous.inlineUi : undefined,
		);
		// An assistant row that only carried tool calls has no prose to show;
		// its tool rows are painted from the paired `tool` results. It still
		// occupies its id so a live echo of it coalesces instead of duplicating.
		if (!text && !inlineUi && toolCalls.length > 0) {
			return {
				kind: "assistant",
				id: entry.id,
				ts,
				text: "",
				streaming: false,
				stopReason: String(payload.stop_reason ?? "toolUse"),
				/* Declared as well as implied: this branch IS the tool-call row. */
				callsTools: true,
				error: false,
			};
		}
		return {
			kind: "assistant",
			id: entry.id,
			ts,
			text,
			...(inlineUi ? { inlineUi } : {}),
			...(toolCalls.length === 0 && answerPhotos(payload, entry.id, previous)),
			complete: true,
			streaming: false,
			/* The final-response fact, read from the journal row's own payload. */
			callsTools: toolCalls.length > 0,
			stopReason: (payload.stop_reason as string | null) ?? null,
			error: Boolean(payload.is_error),
		};
	}
	if (role === "tool") {
		const toolCallId = String(payload.tool_call_id ?? entry.id);
		const providerPayload = (payload.provider_payload ?? {}) as Record<
			string,
			unknown
		>;
		const details = (providerPayload.details ?? {}) as Record<string, unknown>;
		/*
		 * THE DIVERT DROP, DURABLE HALF (design §3 rows 6/7). A diverted ask's
		 * result row carries the hidden marker in `provider_payload.details`; the
		 * row never paints on any surface this fold feeds. THE CHILD TRAJECTORY IS
		 * WHY THIS HALF IS THE CLIENT'S: a subagent's pages are served VERBATIM by
		 * design ("fold them through the same reducer"), so the child reader's
		 * `applyHistoryPage` is the only filter a divert there will ever meet.
		 * Marker-only, per the core's own predicates: no marker, no change — and a
		 * core that predates the gate never writes one, so its rows paint exactly
		 * as they do today.
		 */
		if (isAskGateDivertDetails(details)) return null;
		/*
		 * WHETHER THE RUNTIME SAYS THE CALL WAS ABORTED RATHER THAN FAILED.
		 *
		 * The comment this variable replaces said an interrupt was "a live-only fact
		 * the transcript does not encode separately from `is_error`" - and the second
		 * half of that is not true. `details.__fault` is the runtime's own fault
		 * CLASSIFIER (`harness/types.py`'s `FAULT_KEY`; the vocabulary includes
		 * `aborted` beside `execution`, `denied` and the model faults), written at the
		 * source through `ToolResult.details` and never text-matched afterwards, and
		 * it survives into the stored message's `provider_payload` - measured on this
		 * branch's own rig session, where an Esc-killed call's durable entry reads
		 * `{"__fault": "aborted", "__synthetic": true}` (UX round 2, U15).
		 *
		 * WHY THE DURABLE ROW HAS TO READ IT. Durable rows win over the live record
		 * with the same id, so without this the reconcile this app performs after a
		 * turn REWRITES the classification the live event just made: a killed call's
		 * row painted `stopped` by the end event flipped back to `failed` in danger
		 * ink the moment the page landed (measured in the rig's own reading, and
		 * pinned by `transcript-reducer.test.mjs`'s composed-sequence case).
		 *
		 * THE TWO INTERRUPTED KINDS, and only as the ladder's "no verdict" state:
		 * `skipped` (steering redirected before the call ran) joins `aborted` (the user
		 * stopped the turn), because both name an interrupt rather than a failure -
		 * the same reading the live end event takes from the same marker, so a
		 * reloaded transcript and a live one cannot describe the one call two ways.
		 * `denied` and `gate_failed` keep their own treatment, and a genuine
		 * `execution` fault keeps the danger ink.
		 */
		const interrupted = isInterruptedFault(details.__fault);
		return {
			kind: "tool",
			// Tool records key by call id: the live start/end events for the same
			// call carry no transcript entry id, and the durable row must replace
			// the live one rather than stand beside it.
			id: `tool:${toolCallId}`,
			ts,
			toolCallId,
			toolName: String(payload.tool_name ?? ""),
			...queuedAskIdentity(payload.tool_name, details, previous),
			intent: null,
			args: null,
			phase: "done",
			argumentBytes: 0,
			// A row read back from the durable transcript is a call the harness
			// recorded a result for: whatever live verdict it may have carried, the
			// transcript's own account of the call wins - the kind with the reason.
			notRunReason: null,
			notRunKind: null,
			neverSent: false,
			output: messageText(payload) || null,
			/*
			 * An interrupted call did not fail, so the danger ink the raw flag would paint
			 * is cleared HERE rather than at the row's paint, for the same reason the
			 * live end event clears it: the row's `isError` is the wire's claim about
			 * how the call ended, and the runtime has already said the end was an
			 * interrupt.
			 */
			isError: interrupted ? false : Boolean(payload.is_error),
			durationS:
				typeof providerPayload.duration_s === "number"
					? providerPayload.duration_s
					: null,
			// A durable row is settled by definition: it reports the duration the
			// backend measured, never a clock of its own.
			startedAt: null,
			// And no completion stamp either: the durable tool payload carries
			// `duration_s` and no times (harness `types.py`'s tool-entry
			// provider_payload), so history rows genuinely cannot date a span.
			endedAt: null,
			// Durable tool rows carry image blocks in `content` exactly as user rows
			// do — confirmed against real transcripts: 6398 tool-role blocks with
			// keys `(attachment, mime_type)`. This is the reload half of a browser
			// screenshot; the live half arrives on `tool_execution_end`.
			images: extractImages(
				payload,
				`tool:${toolCallId}`,
				previous?.kind === "tool" ? previous.images : undefined,
			),
			// Counts and body share one guard (`preferDiffCounts`): a page row with
			// no `details` keeps what the row already showed rather than zeroing it.
			...preferDiffCounts(
				providerPayload.details,
				previous?.kind === "tool" ? previous : null,
			),
			// The durable half of the diff body, and the same identity rule the
			// images beside it follow: a replayed page that carries no `details`
			// must not blank a row the live event already filled in (the live
			// event budget drops `details` from the frame when the row exceeds its
			// share — `_bound_live_result_in_place` in frontend_state.py).
			diff: preferDiff(
				diffFromDetails(providerPayload.details),
				previous?.kind === "tool" ? previous.diff : null,
			),
			diffTruncatedRows: preferDiffTruncatedRows(
				providerPayload.details,
				previous?.kind === "tool" ? (previous.diffTruncatedRows ?? 0) : 0,
			),
			diffFull: preferDiffFull(
				providerPayload.details,
				previous?.kind === "tool" ? (previous.diffFull ?? null) : null,
			),
			// A durable row is the authoritative record of how the call ended - and
			// when the runtime's own classifier says the end was an INTERRUPT
			// (`skipped`/`aborted`), "ended" is not "failed": the row wears the
			// ladder's no-verdict state the live end event gives the same call above
			// (`interrupted`'s note), so a reconcile cannot re-accuse a call the user
			// stopped or a steering redirect dropped. Every other end keeps `false`
			// here.
			stopped: interrupted,
			// Replay parity: the durable row carries the same `details.delivery` the
			// live end event did, so a reloaded transcript paints the state the live
			// one painted. A page row with no `details` keeps what the row held.
			delivery: preferDeliveryState(
				providerPayload.details,
				previous?.kind === "tool" ? previous.delivery : null,
				String(payload.tool_name ?? ""),
			),
			// The bridge pair rides the same absent-vs-stated rule, so a reloaded
			// transcript names the destination the live row named.
			bridge: preferBridgeFacts(
				String(payload.tool_name ?? ""),
				providerPayload.details,
				previous?.kind === "tool" ? previous.bridge : null,
			),
			bridgeLabel: preferBridgeLabel(
				String(payload.tool_name ?? ""),
				providerPayload.details,
				previous?.kind === "tool" ? previous.bridgeLabel : null,
			),
			// The durable half of the same carrier (`preferProgressDetails`): a
			// reloaded transcript reads the cancelled/conflict/refusal states from
			// the same payload the live frames painted them from, and a row whose
			// page carries no details keeps what it held.
			...toolResultFacts(
				String(payload.tool_name ?? ""),
				providerPayload.details,
				previous?.kind === "tool" ? (previous.details ?? null) : null,
				Boolean(payload.is_error) || interrupted,
				interrupted ? false : Boolean(payload.is_error),
			),
		};
	}
	return null;
}

/**
 * Merge a durable history page. Durable rows win over any live record with
 * the same id; the page's own order is preserved and it is placed by
 * timestamp relative to what is already painted (older pages prepend).
 */
/*
 * The cursor to re-anchor to after a page came back `cursor_missing`, or null
 * when the page needs no re-anchor.
 *
 * The backend's documented reconcile (`read_transcript_page`): a `before_id`
 * the journal cannot locate — a `/compact` replaced the file under a loaded
 * conversation — is answered with THE CURRENT TAIL plus `cursor_missing`, "so a
 * reader can dedupe by stable ID instead of getting stuck on a stale cursor".
 * The load path must then MOVE: the tail it received is already loaded, so a
 * reader that keeps the stale id asks forever for a row that is gone and the
 * affordance loads nothing, silently (operator report, 2026-09-28). The row to
 * anchor at is the page's own OLDEST — a row this journal just served, so the
 * next request can locate it and page genuinely below it. Null means "ask
 * again from where you already are", and equals-anchor guards the degenerate
 * case where re-anchoring would repeat the same request.
 */
export function reanchorAfterCursorMiss(
	page: Pick<DesktopHistoryPage, "cursor_missing" | "entries">,
	anchor: string,
): string | null {
	if (!page.cursor_missing || page.entries.length === 0) return null;
	const oldest = page.entries[0]?.id;
	if (typeof oldest !== "string" || oldest === anchor) return null;
	return oldest;
}

/** Ids the app mints itself; none of them names a journal entry. */
const NON_ENTRY_ID = /^(?:tool|compaction|local):/;

/**
 * The deepest cursor this reader still holds that the journal can serve, or null
 * when it holds none.
 *
 * WHY THE TAIL'S OWN FIRST ENTRY IS NOT ENOUGH (`reanchorAfterCursorMiss`,
 * #634). A `/compact` rewrites the journal and answers a `before_id` it can no
 * longer find with THE CURRENT TAIL. Re-anchoring to that tail's first entry
 * sends a reader who is N pages deep back to the page before the tail - a page
 * they already hold - and every click walks one already-held page forward: the
 * same stall by another door (reproduced against a real journal: `compact_file`
 * dropped 5 of its 12 page-boundary cursors). `compact_file` never removes a
 * MESSAGE entry ("entry ids, order and types are unchanged"), so the oldest
 * message-like record the reader holds is still a valid `before_id` after the
 * rewrite, and the page below it is exactly the one they have not seen.
 *
 * WHICH RECORD IDS ARE JOURNAL ENTRY IDS - the constraint that makes this a
 * function and not a `records[0]`. `user`, `assistant`, `custom`, `peer`, `wake`,
 * `compaction` and the two ask RECEIPTS (`ask_response`/`ask_timeout`) records are
 * keyed by their entry id - the receipts were missing from this list, so an
 * anchoring pass that landed on one skipped past it to a younger row (agent review
 * round 1, NIT-3). A `tool` record is
 * `tool:<toolCallId>`, a completion-marker `notice` is keyed by
 * `details.anchor`, a live compaction line is `compaction:<generation>:...`, and
 * the app's own echoes are `local:...`: none of those is an entry id, and asking
 * the backend for one only produces another `cursor_missing`.
 */
export function reanchorCandidate(
	state: Pick<TranscriptState, "records">,
): string | null {
	for (const record of state.records) {
		if (record.kind === "collapsed_segment") {
			if (!NON_ENTRY_ID.test(record.spanStartId)) return record.spanStartId;
			continue;
		}
		switch (record.kind) {
			case "user":
			case "assistant":
			case "custom":
			case "peer":
			case "wake":
			case "compaction":
			// The ask receipts are JOURNAL entries like the six above: both are keyed
			// by their own entry id, so both may anchor a page.
			case "ask_response":
			case "ask_timeout":
				break;
			default:
				continue;
		}
		if (record.kind === "user" && record.local) continue;
		if (NON_ENTRY_ID.test(record.id)) continue;
		return record.id;
	}
	return null;
}

/**
 * The load-earlier request's next move, given the page it got back.
 *
 * ONE decision point, because the two halves of it are the two ways this can
 * end: a `cursor_missing` answer is re-anchored ONCE (see
 * `reanchorAfterCursorMiss`), and a page that is STILL `cursor_missing` on the
 * retry is the honest dead end — the journal cannot serve that depth from
 * either cursor, applying the tail would report a click that loaded nothing as
 * success, and asking a third time would loop. `failed: true` is what drives
 * the slot's own failed state (agent review round 1, F1: the retry's failure
 * was unreachable — the retried page was applied and the call resolved true,
 * so a silent no-op click survived in that corner).
 *
 * `alreadyRetried` is the caller's own fact rather than derivable here: the
 * SAME miss state is a retryable answer the first time and a failure the
 * second, and only the caller knows which request it is holding.
 */
export function loadOlderStep(
	page: Pick<DesktopHistoryPage, "cursor_missing" | "entries">,
	anchor: string,
	alreadyRetried: boolean,
): { cursor: string | null; failed: boolean } {
	if (!page.cursor_missing) return { cursor: null, failed: false };
	const reanchored = reanchorAfterCursorMiss(page, anchor);
	if (!alreadyRetried && reanchored !== null) {
		return { cursor: reanchored, failed: false };
	}
	return { cursor: null, failed: true };
}

/**
 * The record a supplement row's anchor already paints, if any.
 *
 * WHY NOT `entry.id`: a supplement record is keyed by its ANCHOR
 * (`supplement:<anchor>` — see `supplement-model.ts::supplementRecordKey`),
 * because one block is one record however many journal versions exist, so the
 * prior record must be found under that key for the version/rank merge and
 * the array-identity gate to work the way they do for every other kind.
 */
function previousRecordForSupplement(
	state: TranscriptState,
	entry: DesktopHistoryPage["entries"][number],
): TranscriptRecord | undefined {
	const key = supplementKeyForEntry(entry);
	if (!key) return undefined;
	return state.records[state.index.get(key) ?? -1];
}

/**
 * The ordered projection a fresh coordinate set demands.
 *
 * SHARED BY THE TWO METADATA PRODUCERS below - a verified page's coordinates
 * and a facts-only lookup - so one re-rank/freeze rule serves both, and the
 * DEV emit guard rides every new record clone (production keeps that guard's
 * no-op semantics).
 */
function journalOrderedState(next: TranscriptState): TranscriptState {
	const ordered = journalOrderedRecords(next, next.records);
	if (ordered === next.records) return next;
	const records = ordered.map(freezeRecordDeep);
	return { ...next, records, index: withIndex(records) };
}

/* ----------------------------------------------------- complete peer-source */

/** ≥0 safe integer — the ordinal shape every source facts map uses. */
const peerOrdinal = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * ADMIT ONE BODY: write the coordinate the body came with onto its record.
 *
 * This is the ONLY writer of `journalSeq`/`journalGeneration` in the peer
 * lane, and every caller holds a fresh body for the same id in the SAME
 * commit (a page's row, the delta family's attested row, a payload subset
 * entry). That is exactly what makes the stamp a truthful admission marker
 * for `journalOrderedPeerRecords`: in this lane
 * `record.journalGeneration === the current generation` means "this text was
 * read under this domain", and every facts-only producer is forbidden from
 * writing it.
 *
 * A held user column dies here, with its body: `provisional`/`local` are the
 * optimistic send's stand-ins for "the owner's durable row is not in hand",
 * and admitting that row is the event they were waiting for. A facts-only
 * commit can never reach this function, which is how the contract's "Lookup
 * coordinates do not ... release a provisional/local user" holds by
 * construction rather than by review.
 */
function admitPeerBodyRecord(
	record: TranscriptRecord,
	entryId: string,
	generation: string,
	seq: number,
): TranscriptRecord {
	const admitted: TranscriptRecord = {
		...record,
		sourceEntryId: entryId,
		journalSeq: seq,
		journalGeneration: generation,
	};
	if (
		record.kind === "user" &&
		(record.provisional === true || record.local === true)
	) {
		/* The released copy drops the hold flags; everything else, including
		really all the durable fields, is the incoming row's. */
		const {
			provisional: _provisional,
			busyEcho: _busy,
			local: _local,
			...released
		} = admitted as Extract<TranscriptRecord, { kind: "user" }>;
		return released;
	}
	return admitted;
}

/**
 * The carried/admitted raw-id sets of one view: `carried` is every id some
 * record still speaks for (the raw id a source could answer about), and
 * `admitted` is every id whose body field was written by a body-carrying
 * commit. Together they are the fence that keeps debt and admission from
 * being claimed for rows this view no longer holds.
 */
function peerAdmissionSets(state: TranscriptState): {
	carried: Set<string>;
	admitted: Set<string>;
} {
	const carried = new Set<string>();
	const admitted = new Set<string>();
	for (const record of state.records) {
		const id =
			record.sourceEntryId ??
			(record.kind === "tool" || record.kind === "supplement"
				? null
				: record.id);
		if (typeof id !== "string" || id.length < 1 || id.length > 128) continue;
		carried.add(id);
		if (
			record.journalGeneration === state.journalGeneration &&
			peerOrdinal(record.journalSeq)
		)
			admitted.add(id);
	}
	return { carried, admitted };
}

/**
 * STRIP A BODY'S ADMISSION: drop the coordinate fields a record no longer
 * deserves.
 *
 * THE ONE CASE THIS EXISTS FOR: a commit REPLACED the body a record's
 * `journalSeq`/`journalGeneration` was read with (a recovery delta's
 * unattested row, an unverified page row) without a same-commit coordinate to
 * put in their place. Leaving the old stamp on the new text is a rank claim
 * about a body that no longer exists - the same class of lie as stamping a
 * stale body with a fresh coordinate, just reversed (the reading pinned in
 * the assessment as "new body on an old coordinate"). `sourceEntryId` stays:
 * it is the row's IDENTITY (what a later fact or body read must match), not a
 * rank claim.
 */
function stripPeerAdmission(record: TranscriptRecord): TranscriptRecord {
	if (record.journalSeq === undefined && record.journalGeneration === undefined)
		return record;
	/*
	 * NON-MUTATING STRIP (biome `lint/performance/noDelete`): destructure the two
	 * rank-claim fields OUT and keep the rest, rather than deleting them off a
	 * clone. Same result - the coordinate is gone, the body and every other field
	 * stay - with no `delete`, which deoptimises the object shape.
	 */
	const {
		journalSeq: _journalSeq,
		journalGeneration: _journalGeneration,
		...rest
	} = record as TranscriptRecord & {
		journalSeq?: number;
		journalGeneration?: string;
	};
	return rest as TranscriptRecord;
}

/**
 * OWE REPLACED BODIES: strip the orphaned admission from the named rows, then
 * state their body debt. Used by the recovery-delta fold, where the replacement
 * body has NO source-proof of its own (the event stream is not a store read),
 * so the contract's "a family-less row stays body-owed until a real verified
 * source-body read" is the only honest state. `markPeerBodiesOwed` then owes
 * them - it skips ADMITTED rows, and these are exactly the rows whose
 * admission was just stripped.
 */
function owePeerRows(
	state: TranscriptState,
	ids: Iterable<string>,
): TranscriptState {
	const idSet = new Set<string>();
	for (const id of ids)
		if (typeof id === "string" && id.length > 0 && id.length <= 128)
			idSet.add(id);
	if (idSet.size === 0) return state;
	let changed = false;
	const records = state.records.map((record) => {
		const id =
			record.sourceEntryId ??
			(record.kind === "tool" || record.kind === "supplement"
				? null
				: record.id);
		if (id === null || !idSet.has(id)) return record;
		const stripped = stripPeerAdmission(record);
		if (stripped !== record) changed = true;
		return stripped;
	});
	let next = changed ? { ...state, records } : state;
	next = markPeerBodiesOwed(next, idSet);
	return next;
}

/**
 * MARK BODY DEBT for the ids a facts-only producer just attested: carried,
 * not admitted, so the loaded body still needs a same-generation body read
 * (the payload purpose). The revision stamp is the order revision the debt
 * was stated at, so a future commit can hold an admission to the revision it
 * was dispatched under. An id leaving the void set here is not a violation of
 * "missing never fabricated": an ATTESTED id is proven PRESENT, which is the
 * new causal fact that expires an old absence. Only ids a record carries can
 * owe anything — a lookup answer about an id this view does not hold is not
 * a question a body read could settle.
 */
function markPeerBodiesOwed(
	state: TranscriptState,
	ids: Iterable<string>,
): TranscriptState {
	if (state.journalPeerSource !== true) return state;
	const { carried, admitted } = peerAdmissionSets(state);
	const revision = state.orderRevision ?? 0;
	const owed = state.journalBodyOwed;
	let owedCopy: Map<string, number> | null = null;
	const voidSet = state.journalSourceVoid;
	let voidCopy: Set<string> | null = null;
	for (const id of ids) {
		if (typeof id !== "string" || id.length < 1 || id.length > 128) continue;
		if (!carried.has(id) || admitted.has(id)) continue;
		if (!owedCopy) owedCopy = new Map(owed ?? []);
		owedCopy.set(id, revision);
		if (voidSet?.has(id)) {
			if (!voidCopy) voidCopy = new Set(voidSet);
			voidCopy.delete(id);
		}
	}
	if (!owedCopy) return state;
	return {
		...state,
		journalBodyOwed: owedCopy,
		...(voidCopy ? { journalSourceVoid: voidCopy } : {}),
	};
}

/**
 * CLEAR ADMITTED DEBT: the counterpart of `markPeerBodiesOwed`, run by every
 * commit that carried the body for the named ids. `clearWave` additionally
 * retires the truthful-unavailable latch (a ready answer is the fact the
 * latch was waiting for).
 */
function clearPeerAdmissions(
	state: TranscriptState,
	ids: readonly string[],
	clearWave: boolean,
): TranscriptState {
	const base =
		clearWave && state.journalSourceUnavailable === true
			? { ...state, journalSourceUnavailable: undefined }
			: state;
	if (ids.length === 0) return base;
	const owed = base.journalBodyOwed;
	let owedCopy: Map<string, number> | null = null;
	const voidSet = base.journalSourceVoid;
	let voidCopy: Set<string> | null = null;
	for (const id of ids) {
		if (owed?.has(id)) {
			if (!owedCopy) owedCopy = new Map(owed);
			owedCopy.delete(id);
		}
		if (voidSet?.has(id)) {
			if (!voidCopy) voidCopy = new Set(voidSet);
			voidCopy.delete(id);
		}
	}
	if (!owedCopy && !voidCopy) return base;
	return {
		...base,
		...(owedCopy ? { journalBodyOwed: owedCopy } : {}),
		...(voidCopy ? { journalSourceVoid: voidCopy } : {}),
	};
}

/**
 * WRITE THE LANE FLAG a commit belongs to. Both directions matter: a local
 * commit on a conversation the catalogue has moved back home writes `false`
 * so the local lane's own semantics resume, and the write only allocates
 * when the flag actually moves (a no-op commit keeps its identity, which the
 * reducer tests' identity gates rely on).
 */
function finalizePeerLane(
	state: TranscriptState,
	peer: boolean,
): TranscriptState {
	if ((state.journalPeerSource === true) === peer) return state;
	return { ...state, journalPeerSource: peer };
}

/** A ready answer is the fact the availability latch was waiting for. */
function clearWaveOnReady(
	state: TranscriptState,
	page: Pick<DesktopHistoryPage, "journal_order_state">,
): TranscriptState {
	if (page.journal_order_state !== "ready") return state;
	if (state.journalSourceUnavailable !== true) return state;
	return { ...state, journalSourceUnavailable: undefined };
}

/**
 * The AUTHORITATIVE metadata commit: the local cached-ID repair's snapshot
 * read, and the session GET a peer conversation's owed reconcile settles
 * through. Its tail is NOT a paging or payload read: repair only proven
 * coordinates and verified owners; retain the reader's cursor, text, image
 * references and admitted row set. Under session/view/read witnesses this is
 * the one path that may install a different order domain.
 */
export function applyJournalOrderMetadata(
	state: TranscriptState,
	page: DesktopHistoryPage,
	orderRead: JournalOrderRead,
): TranscriptState {
	let next = receiveJournalOrder(
		state,
		page,
		page.entries.map((entry) => ({
			id: entry.id,
			journal_seq: entry.journal_seq,
			role: entry.payload?.role,
			tool_call_id: entry.payload?.tool_call_id,
		})),
		true,
		orderRead,
	);
	for (const entry of page.entries)
		next = rememberJournalCalls(next, { ...entry.payload, id: entry.id });
	/*
	 * THE LOCAL LANE'S COMMIT WRITES THE LANE BACK TO LOCAL. This function is
	 * the LOCAL repair's authoritative commit (peer conversations settle their
	 * owed reconcile through `applyPeerSourceFacts`; `applyHistoryPage` writes
	 * both when the caller says which lane it is in), so a conversation the
	 * catalogue has moved back home resumes the local admission semantics at its
	 * next local read - the finite, observable transition instead of a lane flag
	 * that outlives its owner. A conversation that was never peer is unchanged
	 * (the flag write is a no-op when the lane already reads local).
	 *
	 * THE LANE'S SIDE STATE GOES WITH IT: a local lane ranks by facts-stamp
	 * records and admits bodies on the local page path, so peer debt, void and
	 * the readiness latch must not linger over it (they would leave peer
	 * semantics mutating a conversation that no longer declares).
	 */
	const landing = finalizePeerLane(next, false);
	return journalOrderedState(
		landing.journalPeerSource === undefined &&
			!landing.journalBodyOwed &&
			!landing.journalSourceVoid &&
			landing.journalSourceUnavailable === undefined
			? landing
			: {
					...landing,
					journalBodyOwed: undefined,
					journalSourceVoid: undefined,
					journalSourceUnavailable: undefined,
				},
	);
}

/**
 * A facts-only lookup answer (the peer `source_read=metadata` read): the
 * non-authoritative spelling of `applyPeerSourceFacts`. Same lane rules -
 * facts rank, nothing stamps, nothing releases - and no install and no
 * demand settle: "the generation rides the answer so the client knows a
 * re-read is owed, not as an authority to install". Entries are empty by
 * contract, so no body, cursor, causal-owner or frontend state can ride this
 * path; a `reconcile` correction records its debt through
 * `receiveJournalOrder`'s own branch.
 */
export function applyJournalOrderLookup(
	state: TranscriptState,
	page: Pick<
		DesktopHistoryPage,
		| "journal_generation"
		| "journal_order_state"
		| "journal_ordinals"
		| "journal_missing_ids"
		| "reconcile"
		| "entries"
	>,
): TranscriptState {
	return applyPeerSourceFacts(state, page, { authoritative: false });
}

/**
 * THE PEER FACTS COMMIT — the facts-only lookup and the authority bootstrap.
 *
 * WHAT "FACTS-ONLY" MEANS HERE, precisely: the answer's generation may
 * install (the AUTHORITATIVE spelling only, which is the one coalesced read
 * an owed reconcile settles through); its ordinals and the rows' `journal_seq`
 * land in the facts channel (`journalPositions`), which ranks rows; and every
 * id the answer ATTESTED that this view carries without an admitted body is
 * marked body-owed. Nothing else moves. This commit never writes a row's
 * `journalSeq`/`journalGeneration`, never releases a held user, never takes
 * call ownership from the entries that served as facts, and never touches
 * text, images, cursors, `has_more`, or the frontend - the complete
 * contract's "metadata: requested raw-ID facts only; no body/cursor/frontend
 * effects" and the authority bootstrap's "never incidentally adopt page
 * bodies, causal call owners, tail/cursor coverage or frontend state" are one
 * rule in this one place.
 *
 * An answer that names ids MISSING under its own ready domain settles them as
 * void (proven absent - never re-asked without a new causal fact), and the
 * same verified-view gate governs it as the payload commit: a statement
 * about another domain is a demand, not a fact about this one.
 */
export function applyPeerSourceFacts(
	state: TranscriptState,
	page: Pick<
		DesktopHistoryPage,
		| "journal_generation"
		| "journal_order_state"
		| "journal_ordinals"
		| "journal_missing_ids"
		| "reconcile"
		| "entries"
	>,
	options: { authoritative: boolean; orderRead?: JournalOrderRead },
): TranscriptState {
	let next = receiveJournalOrder(
		state,
		page,
		(page.entries ?? []).map((entry) => ({
			id: entry.id,
			journal_seq: entry.journal_seq,
			role: entry.payload?.role,
			tool_call_id: entry.payload?.tool_call_id,
		})),
		options.authoritative,
		options.orderRead,
		{ peer: true },
	);
	next = finalizePeerLane(next, true);
	const verified =
		page.journal_order_state === "ready" &&
		typeof page.journal_generation === "string" &&
		page.journal_generation === next.journalGeneration;
	if (verified) {
		const attested = [
			...Object.keys(page.journal_ordinals ?? {}),
			...(page.entries ?? []).map((entry) => entry.id),
		];
		if (attested.length > 0) next = markPeerBodiesOwed(next, attested);
		const missing = (page.journal_missing_ids ?? []).filter(
			(id): id is string =>
				typeof id === "string" && id.length > 0 && id.length <= 128,
		);
		if (missing.length > 0) {
			next = clearPeerAdmissions(next, missing, false);
			const voided = new Set(next.journalSourceVoid ?? []);
			for (const id of missing) voided.add(id);
			next = { ...next, journalSourceVoid: voided };
		}
	}
	next = clearWaveOnReady(next, page);
	return journalOrderedState(next);
}

/**
 * A partial page or verified subset can replace a sent body before earlier
 * rows have positions. Keep the same-domain predecessor across that swap,
 * never a transient projection. Peer history otherwise keeps its usual
 * body-only admission: the exception is for this pane's own sends and
 * their directly anchored replies.
 */
function carrySendArrival(
	state: TranscriptState,
	record: TranscriptRecord,
	previous: TranscriptRecord | undefined,
	peer: boolean,
): TranscriptRecord {
	if (record.sourcePrecedes !== undefined) return record;
	// A subset can contain the reply before its user's predecessor. Losing
	// that live edge lets the reply leapfrog even a confirmed user in a gap.
	if (
		record.kind === "assistant" &&
		previous?.kind === "assistant" &&
		previous.sourceAdmissionAnchor &&
		state.echoCandidates?.includes(previous.sourceAdmissionAnchor)
	)
		return { ...record, sourceAdmissionAnchor: previous.sourceAdmissionAnchor };
	if (
		record.kind !== "user" ||
		previous?.kind !== "user" ||
		(peer && !state.echoCandidates?.includes(previous.id))
	)
		return record;
	const predecessor = previous.busyEcho
		? sendPredecessor(state, state.index.get(previous.id))
		: previous.sourceAdmissionAnchor;
	if (predecessor === undefined || isLiveOnlyId(predecessor)) return record;
	const anchor = state.records[state.index.get(predecessor) ?? -1];
	if (anchor && isUnboundNestedToolRecord(anchor, state.journalCallOwners))
		return record;
	return {
		...record,
		sourceAdmissionAnchor: predecessor,
		...(previous.sourceAdmissionProofFallback !== undefined
			? { sourceAdmissionProofFallback: previous.sourceAdmissionProofFallback }
			: {}),
	};
}

/**
 * THE VERIFIED-SUBSET COMMIT: one `source_read=payload` answer.
 *
 * A subset answer is NOT a page. It may never move a cursor, `has_more`, the
 * oldest stamp, the frontend, or any row the request did not name - and its
 * bodies are admitted ONLY where a record already carries the id (an unseen
 * companion has no consumer yet; the page that paints its row admits it, and
 * inventing rows from a subset is exactly the "page/cursor/tail coverage" a
 * subset cannot claim). Each entry arrives WITH its `journal_seq` and its own
 * entry time, so one commit does both halves of the atomic release: the body
 * replaces the loaded one, and `admitPeerBodyRecord` stamps the coordinate,
 * clears the debt and releases the held user it stood for.
 *
 * The partition is applied exactly as the contract states it: a `present`
 * body clears debt; `missing` is proven absent (void; the debt dies with the
 * proof, and a new fact - rotation or a fresh admitted body - is what would
 * re-open it); `unavailable` (unsafe/unprojectable) and `remaining`
 * (budget-deferred) KEEP their debt - they are distinct statements, and only
 * the owner's explicit `source_retry_ids` asks for a smaller follow-up this
 * sweep. Bodies from any other domain are never admitted: without a matching,
 * ready answer this commit only records what `receiveJournalOrder` owes.
 */
export function applyPeerSourcePayload(
	state: TranscriptState,
	page: DesktopHistoryPage,
	orderRead?: JournalOrderRead,
	/**
	 * The order revision at dispatch. A present/missing id whose body-owed stamp
	 * is NEWER than this was re-debted after the read left (a same-domain wake can
	 * re-owe an id in place), and its answer describes a body state that is now
	 * stale - so it neither admits the body nor settles absence (review round 1,
	 * m1; contract: "Per-ID body-owed revisions fence body acceptance"). Absent
	 * keeps the historical unfenced shape.
	 */
	dispatchRevision?: number,
): TranscriptState {
	let next = receiveJournalOrder(state, page, [], false, orderRead, {
		peer: true,
	});
	next = finalizePeerLane(next, true);
	const owed = next.journalBodyOwed;
	const acceptanceSuperseded = (id: string): boolean =>
		dispatchRevision !== undefined &&
		(owed?.get(id) ?? Number.NEGATIVE_INFINITY) > dispatchRevision;
	const matching =
		page.journal_order_state === "ready" &&
		typeof page.journal_generation === "string" &&
		page.journal_generation === next.journalGeneration;
	const entries = matching
		? [...(page.entries ?? []), ...(page.dependency_entries ?? [])]
		: [];
	const admitted: string[] = [];
	let records = next.records;
	let index = next.index;
	if (entries.length > 0) {
		const updated = new Map<string, TranscriptRecord>();
		for (const entry of entries) {
			if (typeof entry.id !== "string" || entry.id === "") continue;
			if (acceptanceSuperseded(entry.id)) continue;
			const toolKey = entryCallKey(entry);
			const position = index.get(entry.id) ?? index.get(toolKey);
			const current = position === undefined ? undefined : records[position];
			if (!current) continue;
			let record = durableRecord(entry, current, page.inline_ui, next.fork);
			if (!record) continue;
			/*
			 * The continuation stamp is the ROW's, not the read's (the rule
			 * `applyHistoryPage` keeps for a re-read row): a placed page row that
			 * lost it here leaves an unanswered page-mate (one the owner's index
			 * lacks) with nothing of its own page to rank beside, and it drops to
			 * the boundary of the row the page was loaded in front of (QA round 3
			 * Q8, `y0 y2 y3 y1 t4 t5`). `durableRecord` never sets one, so the
			 * carry cannot overwrite a fresher stamp. Sent users also retain their own arrival witness
			 * through the same guard as a page re-read.
			 */
			record = {
				...record,
				sourceEntryId: entry.id,
				...(current.sourcePrecedes
					? { sourcePrecedes: current.sourcePrecedes }
					: {}),
			};
			record = carrySendArrival(next, record, current, true);
			if (peerOrdinal(entry.journal_seq)) {
				record = admitPeerBodyRecord(
					record,
					entry.id,
					page.journal_generation as string,
					entry.journal_seq,
				);
				admitted.push(entry.id);
			} else {
				// A present body without its own ordinal admits nothing; the old
				// coordinate must not stay over the new text (contract-invalid
				// answer, handled as an honest unverified replacement).
				record = stripPeerAdmission(record);
			}
			updated.set(current.id, freezeRecordDeep(record));
		}
		if (updated.size > 0) {
			records = records.map((record) => updated.get(record.id) ?? record);
			index = withIndex(records);
		}
	}
	let result: TranscriptState =
		records === next.records ? next : { ...next, records, index };
	if (matching) {
		result = clearPeerAdmissions(result, admitted, false);
		const missing = (page.source_missing_ids ?? []).filter(
			(id): id is string =>
				typeof id === "string" &&
				id.length > 0 &&
				id.length <= 128 &&
				!acceptanceSuperseded(id),
		);
		if (missing.length > 0) {
			result = clearPeerAdmissions(result, missing, false);
			const voided = new Set(result.journalSourceVoid ?? []);
			for (const id of missing) voided.add(id);
			result = { ...result, journalSourceVoid: voided };
		}
	}
	result = clearWaveOnReady(result, page);
	return journalOrderedState(result);
}

/**
 * THE BOUNDED WAVE'S EXPIRY, stated where the repair loop can write it (see
 * `journalSourceUnavailable`): a declared availability read answered
 * `building` and no ready fact arrived within the client's bound. The loop
 * polls nothing, so this is a terminal statement for the wave - any later
 * ready fact or an explicit user retry clears it.
 */
export function markSourceUnavailable(
	state: TranscriptState,
	unavailable = true,
): TranscriptState {
	if ((state.journalSourceUnavailable === true) === unavailable) return state;
	return { ...state, journalSourceUnavailable: unavailable };
}

const QUIET_GROUP_FAMILIES = new Set<QuietGroupFamily>([
	"peer",
	"wake",
	"monitor",
	"job",
	"mixed",
]);

/** Stable placeholder record id for a server-projected collapsed span. */
export function collapsedSegmentId(spanStartId: string): string {
	return `seg-span:${spanStartId}`; // i18n: ignore synthetic internal record identifier
}

function parseCollapsedLabelKind(
	raw: Record<string, string> | null | undefined,
): SegmentLabelKind | null {
	if (!raw || typeof raw.kind !== "string") return null;
	switch (raw.kind) {
		case "steered":
		case "wake":
		case "peer":
		case "job":
		case "ask":
			return { kind: raw.kind };
		case "group":
			if (
				typeof raw.family === "string" &&
				QUIET_GROUP_FAMILIES.has(raw.family as QuietGroupFamily)
			) {
				return { kind: "group", family: raw.family as QuietGroupFamily };
			}
			return null;
		default:
			return null;
	}
}

type CollapsedSpan = Extract<TranscriptRecord, { kind: "collapsed_segment" }>;

/** View-local reads, keyed by raw start id. Never part of a cached transcript. */
export type ExpandingSpans = ReadonlyMap<string, { spanEndId: string }>;

function projectCollapsedSegment(
	seg: DesktopCollapsedSegment,
	journalMode: boolean | undefined,
	journalGeneration: string | undefined,
	sourcePrecedes: string | undefined,
	spanBeforeId?: string,
): CollapsedSpan {
	const ts = Math.round((seg.first_ts ?? 0) * 1000);
	const lastTs =
		typeof seg.last_ts === "number" &&
		Number.isFinite(seg.last_ts) &&
		seg.last_ts > 0
			? Math.round(seg.last_ts * 1000)
			: undefined;
	const firstSeq =
		typeof seg.first_seq === "number" &&
		Number.isSafeInteger(seg.first_seq) &&
		seg.first_seq >= 0
			? seg.first_seq
			: undefined;
	const lastSeq =
		typeof seg.last_seq === "number" &&
		Number.isSafeInteger(seg.last_seq) &&
		seg.last_seq >= 0
			? seg.last_seq
			: undefined;
	const media: TranscriptImage[] = (seg.media ?? []).map((item) => ({
		id: item.id,
		data: null,
		attachment: item.attachment ?? null,
		mimeType: item.mime_type,
		...(item.kind === "image" || item.kind === "video" || item.kind === "audio"
			? { kind: item.kind }
			: {}),
		...(item.width !== undefined ? { width: item.width } : {}),
		...(item.height !== undefined ? { height: item.height } : {}),
		...(item.size_bytes !== undefined ? { sizeBytes: item.size_bytes } : {}),
		...(item.duration_s !== undefined ? { durationS: item.duration_s } : {}),
		...(item.name !== undefined ? { name: item.name } : {}),
		...(item.source_url !== undefined ? { sourceUrl: item.source_url } : {}),
	}));
	const group: Omit<QuietGroup, "rowIds"> | null =
		seg.group && QUIET_GROUP_FAMILIES.has(seg.group.family)
			? {
					key: seg.group.key,
					family: seg.group.family,
					count: seg.group.count,
					firstTs:
						seg.group.first_ts != null
							? Math.round(seg.group.first_ts * 1000)
							: null,
					lastTs:
						seg.group.last_ts != null
							? Math.round(seg.group.last_ts * 1000)
							: null,
					senders: (seg.group.senders ?? []).map((s) => ({
						label: s.label,
						count: s.count,
					})),
					actions: seg.group.actions,
					failed: seg.group.failed,
					open: seg.group.open === true,
					...(seg.group.reply_requested != null
						? { replyRequested: seg.group.reply_requested }
						: {}),
					...(seg.group.steered != null ? { steered: seg.group.steered } : {}),
				}
			: null;
	const internal: InternalEpisodeFacts | null = seg.internal
		? {
				receipts: seg.internal.receipts,
				firstTs:
					seg.internal.first_ts != null
						? Math.round(seg.internal.first_ts * 1000)
						: null,
				live: seg.internal.live === true,
				unsettled: seg.internal.unsettled === true,
			}
		: null;
	const actionBuckets = (seg.action_buckets ?? []).map((bucket) => ({
		name: bucket.name,
		...(typeof bucket.op === "string" && bucket.op.length > 0
			? { op: bucket.op }
			: {}),
		count: bucket.count,
	}));
	const intents = Array.isArray(seg.intents)
		? seg.intents
				.filter((item): item is string => typeof item === "string")
				.map((item) => item.trim())
				.filter((item) => item.length > 0)
		: undefined;
	const receiptSender =
		typeof seg.receipt_sender === "string"
			? senderField(seg.receipt_sender) || undefined
			: undefined;
	const record: TranscriptRecord = {
		kind: "collapsed_segment",
		id: seg.id || collapsedSegmentId(seg.span_start_id),
		ts,
		...(lastTs !== undefined ? { lastTs } : {}),
		...(seg.invocation_start === true ? { invocationStart: true } : {}),
		segmentKey: seg.segment_key,
		firstId: seg.first_id,
		spanStartId: seg.span_start_id,
		spanEndId: seg.span_end_id,
		...(spanBeforeId ? { spanBeforeId } : {}),
		...(firstSeq !== undefined ? { firstSeq } : {}),
		...(lastSeq !== undefined ? { lastSeq } : {}),
		rowCount: seg.row_count,
		paintableCount: seg.paintable_count,
		sawWork: seg.saw_work === true,
		isStep: seg.is_step === true,
		closesQuietly: seg.closes_quietly === true,
		quietCloseId: seg.quiet_close_id ?? null,
		afterAnswer: seg.after_answer === true,
		completed: seg.completed === true,
		hasNarrationRows: seg.has_narration_rows === true,
		allCrossSession: seg.all_cross_session === true,
		labelKind: parseCollapsedLabelKind(seg.label_kind),
		actionCount: seg.action_count,
		failedCount: seg.failed_count,
		workedSeconds: seg.worked_seconds ?? null,
		partial: seg.partial === true,
		complete: seg.complete !== false,
		crossSessionActionCount: seg.cross_session_action_count ?? 0,
		crossSessionWorkedSeconds: seg.cross_session_worked_seconds ?? null,
		actionBuckets,
		...(intents && intents.length > 0 ? { intents } : {}),
		...(receiptSender ? { receiptSender } : {}),
		group,
		internal,
		...(typeof seg.has_internal_origin === "boolean"
			? { hasInternalOrigin: seg.has_internal_origin }
			: {}),
		...(typeof seg.exits_receipt_context === "boolean"
			? { exitsReceiptContext: seg.exits_receipt_context }
			: {}),
		media,
		mediaCount: seg.media_count ?? media.length,
		stampTs: seg.stamp_ts != null ? Math.round(seg.stamp_ts * 1000) : null,
		carriesTurnHead: seg.carries_turn_head === true,
		// Do not stamp synthetic `seg.id` (`seg-span:<spanStartId>`) as
		// `sourceEntryId`: `journal-order.ts` resolves condensed placeholders via
		// `spanStartId`, and `Find/Jump` treats `sourceEntryId` as a hydrated row.
		...(journalMode && firstSeq !== undefined && journalGeneration
			? { journalSeq: firstSeq, journalGeneration }
			: {}),
		...(journalMode && sourcePrecedes !== undefined ? { sourcePrecedes } : {}),
	};
	return freezeRecordDeep(record);
}

/**
 * A streaming page may cut one journal span into several independently keyed
 * placeholders. A later projection of the same work owns its entire inclusive
 * raw interval, not just the placeholder with the same start. Compare only
 * admitted summaries: a bar suppressed by resident raw rows cannot evict one.
 */
function reconcileCollapsedSpans(
	state: TranscriptState,
	incoming: CollapsedSpan[],
	tailRead: boolean,
	installingIndex: boolean,
	expanding: ExpandingSpans | undefined,
): Set<CollapsedSpan> {
	const retired = new Set<CollapsedSpan>();
	const starts = new Map<string, CollapsedSpan>();
	const ends = new Map<string, CollapsedSpan>();
	const indexed: {
		first: number;
		upper: number;
		exact: boolean;
		row: CollapsedSpan;
	}[] = [];
	for (const row of state.records) {
		if (
			row.kind !== "collapsed_segment" ||
			(row.journalGeneration &&
				row.journalGeneration !== state.journalGeneration)
		)
			continue;
		starts.set(row.spanStartId, row);
		ends.set(row.spanEndId, row);
		if (!state.journalGeneration) continue;
		const stamped = row.journalGeneration === state.journalGeneration;
		const first =
			state.journalPositions?.get(row.spanStartId)?.seq ??
			(stamped ? row.firstSeq : undefined);
		const last =
			state.journalPositions?.get(row.spanEndId)?.seq ??
			(stamped ? row.lastSeq : undefined);
		if (first === undefined) continue;
		if (last !== undefined) {
			if (first <= last) indexed.push({ first, upper: last, exact: true, row });
		} else if (row.spanBeforeId) {
			// This read ended strictly BEFORE the named raw entry. Its current
			// coordinate can prove containment, never an exact end or the reverse.
			const before = state.journalPositions?.get(row.spanBeforeId)?.seq;
			if (before !== undefined && first < before)
				indexed.push({ first, upper: before, exact: false, row });
		}
	}
	// The viewport can include unplaced rows. Only real ordinals in the current
	// domain can participate in the ordered sweep; never sort by times or ids.
	indexed.sort((a, b) => a.first - b.first);
	let cursor = 0;
	for (const next of incoming) {
		const head = starts.get(next.spanStartId);
		const tail = ends.get(next.spanEndId);
		// A shorter request and a wider replacement share a synthetic id. The
		// reply may only consume the interval it actually asked to hydrate.
		if (
			head &&
			expanding?.get(head.spanStartId)?.spanEndId === head.spanEndId
		) {
			retired.add(next);
			continue;
		}
		// row_count is NOT an ordinal distance: silent bookkeeping can be
		// filtered differently by cold and indexed projections of the same span.
		const covered = new Set<CollapsedSpan>();
		if (head && tail && head !== tail) {
			// Exclusive continuation reads prove head < ... < tail. Walk only
			// the named boundaries; a missing link says nothing about another
			// held row between the two, even if all three share a timestamp.
			let at: CollapsedSpan | undefined = head;
			const chain = new Set<CollapsedSpan>();
			while (at && at !== tail && at.spanBeforeId && !chain.has(at)) {
				chain.add(at);
				at = starts.get(at.spanBeforeId);
			}
			if (at === tail) {
				for (const row of chain) covered.add(row);
				covered.add(tail);
			}
		}
		if (
			next.journalGeneration &&
			next.firstSeq !== undefined &&
			next.lastSeq !== undefined
		) {
			// The wire orders its non-overlapping segments by journal position.
			while (cursor < indexed.length && indexed[cursor].upper < next.firstSeq)
				cursor++;
			for (
				let i = cursor;
				i < indexed.length && indexed[i].first <= next.lastSeq;
				i++
			) {
				const { first, upper, exact, row } = indexed[i];
				if (first >= next.firstSeq && upper <= next.lastSeq) covered.add(row);
				else if (exact && first <= next.firstSeq && upper >= next.lastSeq)
					retired.add(next);
			}
		}
		const completesTail =
			tailRead &&
			tail?.complete &&
			tail.partial &&
			next.complete &&
			!next.partial;
		if (tail && tail !== head && !covered.has(tail)) {
			// Same end + two different head cuts: preserve the incumbent and its
			// exclusive paging cursor. Only an explicitly complete projection
			// that found the head can replace a head-cut suffix without ordinals.
			if (completesTail) covered.add(tail);
			else retired.add(next);
		}
		// A delayed earlier page can share the new tail's *start* but end
		// before it. An earlier read cannot shorten a resident tail by id.
		if (head && head !== tail && !tailRead && !covered.has(head))
			retired.add(next);
		for (const row of covered) {
			if (
				row.continuationAfterId !== undefined ||
				state.hydratedSpans?.has(row.spanStartId)
			) {
				retired.add(next);
				break;
			}
			if (expanding?.get(row.spanStartId)?.spanEndId !== row.spanEndId)
				continue;
			// Installing the index invalidates the earlier read at this cursor.
			// Only a proved wider owner may take over a lone pending suffix:
			// its different start lets expandSpan discard the old reply by bounds.
			const first = state.journalPositions?.get(row.spanStartId)?.seq;
			const replacesSuffix =
				installingIndex &&
				completesTail &&
				!head &&
				covered.size === 1 &&
				row === tail &&
				row.spanStartId === state.oldestId &&
				first !== undefined &&
				next.firstSeq !== undefined &&
				next.lastSeq !== undefined &&
				next.firstSeq < first &&
				first <= next.lastSeq;
			if (!replacesSuffix) retired.add(next);
		}
		if (!retired.has(next)) for (const row of covered) retired.add(row);
	}
	return retired;
}

/**
 * Interleave projected raw entries and condensed segment placeholders in journal
 * order. When indexed `journal_seq` is present, sequence numbers govern; in
 * cold-streaming mode (no `journal_seq`), timestamps govern with deterministic
 * structural tie-breaking so same-millisecond `[user, collapsed_segment, answer]`
 * triples stay in exact journal order.
 */
function mergeIncomingWithSegments(
	entries: TranscriptRecord[],
	segments: TranscriptRecord[],
	positions: ReadonlyMap<string, SourceCoordinate> | undefined,
	runKeyBySegId?: ReadonlyMap<string, string>,
): TranscriptRecord[] {
	if (segments.length === 0) return entries;
	const entryIndex = new Map<string, number>();
	for (let i = 0; i < entries.length; i += 1) {
		entryIndex.set(entries[i].id, i);
	}
	const anchorSlotFor = (
		record: TranscriptRecord,
		fallback: number,
	): number => {
		if (record.kind !== "collapsed_segment") return fallback;
		if (record.segmentKey.startsWith("seg:")) {
			const idx = entryIndex.get(record.segmentKey.slice(4));
			if (idx !== undefined) {
				return record.afterAnswer ? idx + 0.5 : idx - 0.5;
			}
		}
		const runKey = runKeyBySegId?.get(record.id);
		if (runKey) {
			const idx = entryIndex.get(runKey);
			if (idx !== undefined) {
				return record.afterAnswer ? idx + 0.5 : idx - 0.5;
			}
		}
		return fallback;
	};
	const combined = [
		...entries.map((record, order) => ({
			record,
			order,
			anchorSlot: order,
		})),
		...segments.map((record, idx) => ({
			record,
			order: entries.length + idx,
			anchorSlot: anchorSlotFor(record, entries.length + idx),
		})),
	];
	const seqOf = (record: TranscriptRecord): number | undefined => {
		if (typeof record.journalSeq === "number") return record.journalSeq;
		if (record.kind === "collapsed_segment") {
			if (record.firstSeq !== undefined) return record.firstSeq;
			return (
				positions?.get(record.spanStartId)?.seq ??
				positions?.get(record.id)?.seq
			);
		}
		return (
			positions?.get(record.sourceEntryId ?? record.id)?.seq ??
			positions?.get(record.id)?.seq
		);
	};
	combined.sort((left, right) => {
		const aSeq = seqOf(left.record);
		const bSeq = seqOf(right.record);
		if (aSeq !== undefined && bSeq !== undefined && aSeq !== bSeq) {
			return aSeq - bSeq;
		}
		if (left.record.ts !== right.record.ts) {
			return left.record.ts - right.record.ts;
		}
		if (left.anchorSlot !== right.anchorSlot) {
			return left.anchorSlot - right.anchorSlot;
		}
		return left.order - right.order;
	});
	return combined.map((item) => item.record);
}

function forkEntryTime({
	ts,
	ts_source,
}: DesktopHistoryPage["entries"][number]): number {
	return (ts_source === undefined || ts_source === "entry") &&
		Number.isFinite(ts)
		? ts
		: 0;
}

export function applyHistoryPage(
	initialState: TranscriptState,
	page: DesktopHistoryPage,
	options: {
		replace?: boolean;
		/** Rows outside the replaced history, e.g. local or newer than an empty tail read. */
		preserveOnReplace?: (record: TranscriptRecord) => boolean;
		/**
		 * Replace unhydrated `collapsed_segment` placeholders with this page's
		 * projection while keeping already-hydrated spans and raw records intact.
		 * Used when toggling `by-turn -> by-response` so wide bars containing
		 * mid-turn narration split cleanly around the newly returned prose rows.
		 */
		replaceCollapsed?: boolean;
		/** The hook's live disclosure bounds at merge time, not dispatch time. */
		expandingSpans?: ExpandingSpans;
		keepPaging?: boolean;
		/**
		 * The receipt high-water mark the pane had when THIS read was dispatched.
		 *
		 * The page carries no cursor of its own, so this is the only witness that
		 * can order the answer against live frames that landed while it was out:
		 * a row a NEWER live frame wrote must not be rewritten by an older read
		 * (see `pageRowIsOlderThanLiveRow`). Absent means "no witness" - a first
		 * hydration, or a caller that has no stream - and every row then keeps the
		 * durable-wins-by-id rule.
		 */
		readWitness?: DesktopStreamCursor | null;
		/**
		 * The caller's ASSERTION that this page was fetched with
		 * `before_id = pagedBefore`, i.e. it is a CONTINUATION of the reader's
		 * walk backwards and not a tail-type read (snapshot, reconcile, refresh).
		 * Only the caller knows which it is holding - the page itself carries no
		 * cursor - and the answer decides who owns the cursor (see the cursor
		 * rules below). Absent means "a tail-type read".
		 */
		pagedBefore?: string;
		/** A disjoint tail or one of its exclusive predecessor reads. Neither
		 * asserts that the page precedes the reader's entire cached window. */
		bridgeBefore?: string;
		bridgeTail?: boolean;
		/**
		 * The caller's ASSERTION that this merge's rows are a CONTIGUOUS owner
		 * window — a range of the owner's journal — and NOT a filtered set.
		 * Default true, which every real page read is by construction; exactly
		 * one caller passes false: the merging `history_delta` fold, whose id
		 * set is "rows that were never streamed here".
		 *
		 * WHY IT IS A PARAMETER RATHER THAN AN INFERENCE: contiguity is what
		 * lets a window be trusted across a held send (see `withTimeOrder`'s
		 * closure rule) — a range that crosses the send carries the send's
		 * durable row and ends the hold in the same merge, while a filtered set
		 * can carry a row that POSTDATES the send with the send's own row
		 * excluded, and ranking that row against the echo is the inversion the
		 * rule exists to prevent. The page carries no mark of which it is, so
		 * the caller — the only party that knows how it built the set — says so
		 * here.
		 */
		statedByOwner?: boolean;
		/** Only snapshots/reconcile may install a new source domain. */
		authoritative?: boolean;
		orderRead?: JournalOrderRead;
		/**
		 * THE PEER-SOURCE LANE for this merge. True only when the request that
		 * produced this page was DECLARED (`peer_journal_source=1`), decided at
		 * dispatch time by the same predicate that decided the wire bytes: a page
		 * fetched undeclared is byte-legacy and must apply byte-legacy. In the
		 * lane, page rows ARE body admissions (fresh text plus same-read
		 * `journal_seq` in one commit), a reset preserves unrelated held/local
		 * rows, and the flag this commit writes is how the lane is remembered
		 * for the delta folds that carry no option slot.
		 */
		peerSource?: boolean;
	} = {},
): TranscriptState {
	let state = initialState;
	const previousOrder = state;
	const admittedPeerIds: string[] = [];
	let pendingProfiles = initialState.profileHistoryPending;
	/*
	 * THE MERGE'S OWN FINISH: lane flag, cleared admissions, cleared wave -
	 * every return below goes through it so no exit can leave a peer page
	 * half-applied (a flag written without its debt clear, or the reverse).
	 */
	const finish = (result: TranscriptState): TranscriptState => {
		let normalized =
			options.replace || options.authoritative
				? clearPendingInvocationStart(result)
				: result;
		if (result.openingSendId) {
			const row = result.records[result.index.get(result.openingSendId) ?? -1];
			if (row?.kind !== "user" || isDurableOwnerRow(row))
				normalized = { ...normalized, openingSendId: undefined };
		}
		const next = finalizePeerLane(
			clearPeerAdmissions(
				normalized.profileHistoryPending === pendingProfiles
					? normalized
					: { ...normalized, profileHistoryPending: pendingProfiles },
				admittedPeerIds,
				options.peerSource === true && page.journal_order_state === "ready",
			),
			options.peerSource === true,
		);
		return retireToolActionNotices(
			next,
			(id) => !runningToolForAction(next, id),
		);
	};
	const collapsedSegments = page.collapsed_segments ?? [];
	state = receiveJournalOrder(
		state,
		page,
		[
			...page.entries.map((entry) => ({
				id: entry.id,
				journal_seq: entry.journal_seq,
				role: entry.payload?.role,
				tool_call_id: entry.payload?.tool_call_id,
			})),
			...collapsedSegments.flatMap((seg) =>
				typeof seg.first_seq === "number"
					? [
							{ id: seg.id, journal_seq: seg.first_seq },
							{ id: seg.span_start_id, journal_seq: seg.first_seq },
						]
					: [],
			),
		],
		options.authoritative === true,
		options.orderRead,
		{ peer: options.peerSource === true },
	);
	// A mismatched non-authoritative response cannot mutate payload, identity,
	// paging or ownership. Its only effect is one authoritative repair request.
	if (
		page.journal_generation &&
		page.journal_generation !== state.journalGeneration
	)
		return finish(state);
	/*
	 * SAME-GENERATION PAGE ROWS ARE BODY ADMISSIONS in this lane: the entries
	 * arrive carrying their text and their `journal_seq` TOGETHER, which is
	 * the contract's one atomic release ("fresh projected bodies and same-read
	 * coordinates together"). A facts-only commit can never satisfy this - its
	 * entries are empty - so the stamp below is exactly the boundary between a
	 * coordinate and a body.
	 */
	const peerAdmits =
		options.peerSource === true &&
		typeof page.journal_generation === "string" &&
		page.journal_generation.length > 0 &&
		page.journal_generation === state.journalGeneration;
	for (const entry of page.entries)
		state = rememberJournalCalls(state, { ...entry.payload, id: entry.id });
	/*
	 * A view the user has CLEARED is answered with THE PASS THE READ EXISTS FOR,
	 * and with nothing else. Three facts make that test exact, and each was a defect
	 * on its own:
	 *
	 * - `/clear` is view-only by contract, so a page read afterwards repaints every
	 *   row it removed (`/compact`, `/clear`, `/compact` put the conversation back —
	 *   UX round 4's U17);
	 * - the test is a prior explicit clear, not "is the view empty": the first read
	 *   painting the pass's own row made the view non-empty, so the second
	 *   scheduled read landed whole (round 5's R5-2/U20);
	 * - and the row set is scoped by the read's OWN instant, because "outcome rows"
	 *   includes the pre-clear passes' rows, which is what put a bare
	 *   `Context compacted` per old pass back under the new one (round 6's Q14).
	 *
	 * `keepPaging` is set by the tail refresh. Only `/clear` sets the clear instant;
	 * an owner replacement also advances the epoch but does not set this filter.
	 * The instant is the boundary the rule needs rather than the read's own receipt
	 * (which a fast refusal can precede — see `clearedAt`). A read that is not the
	 * tail read still repaints, which is parity with `origin/main` and deliberately
	 * unchanged.
	 */
	const clearedView =
		options.keepPaging === true && state.clearedAt !== undefined;
	/*
	 * The row a continuation's new rows are stamped as loaded IN FRONT OF
	 * (`JournalPosition.sourcePrecedes`): the cursor row the page was read
	 * before, when it is a record, else the row at the top of the transcript.
	 * The cursor can be a journal entry that is no record (a silent custom, a
	 * `tool:<callId>` result - see the cursor rules below). Every row of the
	 * page is older than either one. When the chain reaches no coordinate, the
	 * rankers fall back to the oldest placed row, or to the anchor's slot in the
	 * unplaced suffix (review round 1, R1-m1).
	 */
	const continuationTop =
		options.pagedBefore !== undefined && state.index.has(options.pagedBefore)
			? options.pagedBefore
			: state.records[0]?.id;
	const generationRotated =
		previousOrder.journalGeneration !== undefined &&
		previousOrder.journalGeneration !== state.journalGeneration;
	// Decide coverage on the journal, not its projection: even a silent entry
	// or a collapsed span can prove we paged back across the cut. A filtered
	// delta, in contrast, is not a contiguous history window.
	const at = page.forked_at;
	if (
		typeof at === "number" &&
		Number.isFinite(at) &&
		at > 0 &&
		!page.cursor_missing &&
		!clearedView &&
		options.statedByOwner !== false
	) {
		const reached =
			(!options.replace &&
				!generationRotated &&
				state.fork?.at === at &&
				state.fork.reached) ||
			page.has_more === false ||
			page.entries.some((entry) => {
				const ts = forkEntryTime(entry);
				return ts > 0 && ts < at;
			}) ||
			collapsedSegments.some(
				({ first_ts: ts }) => ts != null && ts > 0 && ts < at,
			);
		if (state.fork?.at !== at || state.fork.reached !== reached)
			state = { ...state, fork: { at, reached } };
	} else if (state.fork && (options.replace || generationRotated)) {
		// Never transfer coverage to a replacement window without evidence.
		state = { ...state, fork: undefined };
	}
	const profileHistory = profileHistoryReplacements(
		page.entries,
		state.records,
		clearedView || previousOrder.journalGeneration !== state.journalGeneration
			? []
			: state.profileHistoryPending,
	);
	pendingProfiles =
		!clearedView && profileHistory.pending.length
			? profileHistory.pending
			: undefined;
	const incoming: TranscriptRecord[] = [];
	// Carry durable `invocation_start: true` across entries that project to no
	// painted row (hidden/catchup `wake_prompt` rows and empty tool-call-only
	// assistant shells) onto the first subsequent paintable work/trigger record,
	// and record the first declared `tool_calls[0].id` in `invocationStartCallIds`
	// so cross-page empty-assistant -> tool backfills preserve the boundary too.
	let carryInvocationStart = false;
	const invocationStartCallIds = new Set<string>();
	for (const entry of profileHistory.entries) {
		// Keep the raw paging cursor, but never let agent context donate a turn start.
		if (isAgentContextEntry(entry)) continue;
		if (clearedView && !isCompactionOutcome(entry, state.clearedAt)) continue;
		if (entryHasInvocationStart(entry)) carryInvocationStart = true;
		// A tool row keys by call id, not entry id, so the prior record is looked
		// up under both. A supplement row keys by ANCHOR (`supplementRecordKey`),
		// not by journal entry id, because one block is one record however many
		// versions the journal holds — so the prior record is looked up under that
		// key too. Handing it to `durableRecord` is what lets an unchanged
		// `images` array keep its reference through a replayed page, and what lets
		// a supplement row's version/rank merge see the version it supersedes.
		const previous =
			state.records[state.index.get(entry.id) ?? -1] ??
			state.records[state.index.get(entryCallKey(entry)) ?? -1] ??
			previousRecordForSupplement(state, entry);
		let record = durableRecord(entry, previous, page.inline_ui, state.fork);
		// A continuation page may contain only the immutable queued original, not
		// its later prune. Keep the already correlated applied overlay rather than
		// rolling a signed completion back to a proposal on that partial read.
		if (retainAppliedProfileReplacement(entry, previous) && previous)
			record = previous;
		if (carryInvocationStart) {
			if (!record) {
				const firstCallId = firstToolCallId(entry.payload?.tool_calls);
				if (firstCallId) invocationStartCallIds.add(firstCallId);
			} else if (record.kind === "user") {
				carryInvocationStart = false;
			} else if (isInvocationStartCandidate(record)) {
				if (record.invocationStart !== true) {
					record = { ...record, invocationStart: true };
				}
				carryInvocationStart = false;
			} else {
				// Unpaintable assistant shell (`text === ""` and no `inlineUi`) or
				// non-candidate row: keep carrying `invocation_start` forward and pin
				// its first declared tool call for cross-page backfill.
				const firstCallId = firstToolCallId(entry.payload?.tool_calls);
				if (firstCallId) invocationStartCallIds.add(firstCallId);
			}
		}
		// Keep the native target id for profile prune continuations arriving on a
		// later partial page; canonical tool ids alone cannot identify their target.
		if (
			record &&
			(state.journalMode ||
				(record.kind === "tool" &&
					profileWriteDetails(record.toolName, record.details)))
		)
			record = { ...record, sourceEntryId: entry.id };
		/*
		 * A CONTINUATION'S ROWS ARE OLDER THAN EVERYTHING THE READER HOLDS (see
		 * `JournalPosition.sourcePrecedes`): a new row is stamped as loaded in front
		 * of the row at the top of the transcript, so a page that arrives without
		 * coordinates still ranks above the tail instead of being admitted behind
		 * it. A row this view already holds keeps the stamp it had - a rebuild from
		 * a later read must not drop it, any more than `upsert` drops an arrival.
		 */
		if (record && state.journalMode) {
			const precedes =
				previous?.sourcePrecedes ??
				(options.pagedBefore !== undefined && !previous
					? continuationTop
					: undefined);
			if (precedes !== undefined && record.sourcePrecedes !== precedes)
				record = { ...record, sourcePrecedes: precedes };
			if (!options.replace && !generationRotated)
				record = carrySendArrival(
					state,
					record,
					previous,
					Boolean(options.peerSource || state.journalPeerSource),
				);
		}
		if (record && peerAdmits && peerOrdinal(entry.journal_seq)) {
			/*
			 * THE ADMISSION ITSELF: this row's body was read under the accepted
			 * generation, so its coordinate is written WITH it and its debt dies
			 * in the same commit. A page row that names no ordinal (a building
			 * index, a legacy producer) admits nothing - the body paints, the
			 * coordinate stays unknown, and the sweep's lookup/payload pair is
			 * what settles it.
			 */
			record = admitPeerBodyRecord(
				record,
				entry.id,
				page.journal_generation as string,
				entry.journal_seq,
			);
			admittedPeerIds.push(entry.id);
		} else if (record && options.peerSource === true) {
			/*
			 * AN UNVERIFIED PEER PAGE REPLACED THIS ROW'S BODY: the old
			 * coordinate must not stay over the new text (see
			 * `stripPeerAdmission`). The faction is stripped, not owed - the page
			 * IS a source-store read (unlike a delta row, whose body has no
			 * proof of its own), so the row keeps its fresh body and merely
			 * drops to the unknown-order class until a verified fact or page
			 * lands.
			 */
			record = stripPeerAdmission(record);
		}
		/*
		 * DURABLE-WINS-BY-ID HAS ONE EXCEPTION, and it is the reported flicker: a
		 * page whose READ predates a live write to the same row cannot rewrite it.
		 * See `pageRowIsOlderThanLiveRow` for the witness, and for why content and
		 * timestamps can never answer this (a correction also disagrees, and one
		 * that SHORTENS an answer is indistinguishable from a stale projection). A
		 * read dispatched after the write still wins, so corrections land.
		 */
		if (
			record &&
			previous &&
			pageRowIsOlderThanLiveRow(previous, options.readWitness)
		)
			continue;
		if (record) incoming.push(freezeRecordDeep(record));
	}
	// Tool call args live on the assistant row's `tool_calls`; carry the intent
	// and args onto the tool record. The map spans the SESSION, not this page —
	// see `TranscriptState.argsByCall` for the two ways a call and its arguments
	// end up on different pages.
	const pendingArgs: [string, Record<string, unknown>][] = [];
	const seenPendingArgs = new Set<string>();
	for (const entry of page.entries) {
		const calls = entry.payload?.tool_calls;
		if (!Array.isArray(calls)) continue;
		const anchoredAt = Math.round((entry.ts ?? 0) * 1000);
		for (const call of calls as Record<string, unknown>[]) {
			if (!call || typeof call.id !== "string") continue;
			const marksStart = invocationStartCallIds.has(call.id);
			const existingCall = state.argsByCall.get(call.id);
			if (
				seenPendingArgs.has(call.id) ||
				(existingCall !== undefined &&
					(!marksStart || existingCall.invocationStart === true))
			)
				continue;
			seenPendingArgs.add(call.id);
			pendingArgs.push([
				call.id,
				{
					...(existingCall ?? call),
					anchoredAt,
					anchorId: entry.id,
					...(marksStart ? { invocationStart: true } : {}),
				},
			]);
		}
	}
	const argsChanged = pendingArgs.length > 0;
	const argsByCall = withStringMapBatch(state.argsByCall, pendingArgs);
	for (let i = 0; i < incoming.length; i++) {
		const record = incoming[i];
		if (record.kind !== "tool") continue;
		const call = argsByCall.get(record.toolCallId);
		if (!call) continue;
		const args = (call.arguments ?? null) as Record<string, unknown> | null;
		const callMarksStart =
			call.invocationStart === true && record.invocationStart !== true;
		incoming[i] = freezeRecordDeep({
			...record,
			args,
			intent: typeof args?.i === "string" ? args.i : null,
			...(callMarksStart ? { invocationStart: true } : {}),
		});
	}
	// A page that taught us new arguments (or an invocation-start boundary from
	// an empty tool-call-only assistant row) can complete rows painted EARLIER —
	// the reconnect / older-page case, where the tool row settled before its
	// assistant row arrived. Only rows that actually gain args or
	// `invocationStart` are touched so unchanged rows keep object identity.
	const backfilled: TranscriptRecord[] = argsChanged
		? state.records.map((record) => {
				if (record.kind !== "tool") return record;
				const call = argsByCall.get(record.toolCallId);
				if (!call) return record;
				const needsArgs = !record.args && call.arguments != null;
				const needsInvocationStart =
					call.invocationStart === true && record.invocationStart !== true;
				if (!needsArgs && !needsInvocationStart) return record;
				const args = needsArgs
					? (call.arguments as Record<string, unknown>)
					: record.args;
				return freezeRecordDeep({
					...record,
					...(needsArgs
						? {
								args,
								intent:
									record.intent ??
									(typeof args?.i === "string" ? args.i : null),
							}
						: {}),
					...(needsInvocationStart ? { invocationStart: true } : {}),
				});
			})
		: state.records;

	/*
	 * A peer reset must not erase unrelated held/local rows: the owner's
	 * replaced viewport says nothing about them. A local replacement starts
	 * empty unless the caller identifies rows outside its scope. On either
	 * lane the incoming version of a named row always wins.
	 */
	const incomingIds = new Set(page.entries.map((entry) => entry.id));
	const preserveOnReplace = options.preserveOnReplace;
	const preservedRows =
		options.replace && (options.peerSource || preserveOnReplace)
			? state.records.filter(
					(record) =>
						!incomingIds.has(record.id) &&
						((options.peerSource === true &&
							record.kind === "user" &&
							(record.provisional === true || record.local === true)) ||
							preserveOnReplace?.(record)),
				)
			: [];
	let hydratedSpans =
		options.replace || generationRotated ? undefined : state.hydratedSpans;
	const canReconcileSpans =
		!generationRotated &&
		!options.replace &&
		!options.replaceCollapsed &&
		!options.peerSource &&
		!state.journalPeerSource &&
		options.statedByOwner !== false &&
		!page.cursor_missing &&
		!page.reconcile &&
		page.condensed === true &&
		page.condensed_state !== "unsupported";
	// Only the exact, current owner may reopen a cut disclosure. The suffix
	// stays mounted, but counts inside that owner's aggregate, exactly like
	// the prefix of a partial expansion. All other raw rows still win below.
	const recoveryOwners =
		canReconcileSpans &&
		collapsedSegments.length &&
		page.condensed_state === "indexed" &&
		page.journal_order_state === "ready" &&
		page.journal_generation &&
		page.journal_generation === state.journalGeneration &&
		backfilled.some((row) => row.spanOrigin?.[3] === 1)
			? new Map(collapsedSegments.map((seg) => [seg.span_start_id, seg]))
			: undefined;
	const retainedBySegment = new Map<string, string[]>();
	const residentRawIds = new Set<string>();
	const residentRawSeqs: number[] = [];
	if (!options.replace) {
		for (const record of backfilled) {
			if (record.kind === "collapsed_segment") continue;
			if (isEphemeralNestedToolRecord(record, state.journalCallOwners))
				continue;
			// On generation rotation, `hydratedSpans` is reset; old-generation raw
			// rows belong to the superseded domain and must not suppress the new
			// generation's `collapsed_segments`.
			if (
				generationRotated &&
				state.journalMode &&
				record.journalGeneration !== state.journalGeneration
			) {
				continue;
			}
			const seq =
				(!state.journalMode ||
					record.journalGeneration === state.journalGeneration) &&
				typeof record.journalSeq === "number"
					? record.journalSeq
					: (state.journalPositions?.get(record.sourceEntryId ?? record.id)
							?.seq ?? state.journalPositions?.get(record.id)?.seq);
			if (recoveryOwners && record.spanOrigin && isDurableOwnerRow(record)) {
				const [generation, start, end, cut] = record.spanOrigin;
				const owner = recoveryOwners.get(start);
				if (
					cut &&
					generation === state.journalGeneration &&
					record.journalGeneration === generation &&
					owner?.span_end_id === end &&
					typeof owner.first_seq === "number" &&
					typeof owner.last_seq === "number" &&
					typeof seq === "number" &&
					seq >= owner.first_seq &&
					seq <= owner.last_seq
				) {
					const ids = retainedBySegment.get(owner.id) ?? [];
					ids.push(record.id);
					retainedBySegment.set(owner.id, ids);
					continue;
				}
			}
			residentRawIds.add(record.id);
			if (record.sourceEntryId) residentRawIds.add(record.sourceEntryId);
			if (typeof seq === "number") residentRawSeqs.push(seq);
		}
	}
	const projectedSegments: CollapsedSpan[] = [];
	const runKeyBySegId = new Map<string, string>();
	if (!clearedView && collapsedSegments.length > 0) {
		for (const seg of collapsedSegments) {
			// Hydrated-wins invariant: once the reader expanded this span (or raw
			// rows from a live settled turn / split hydrated span already cover its
			// range under the same journal generation), a later reconnect snapshot or
			// tail refresh must never re-insert a duplicate collapsed placeholder.
			if (hydratedSpans?.has(seg.span_start_id)) continue;
			const previous = state.records[state.index.get(seg.id) ?? -1];
			if (
				!options.replace &&
				!generationRotated &&
				previous?.kind === "collapsed_segment" &&
				previous.continuationAfterId !== undefined
			) {
				// Preserve partial hydration progress untouched.
				continue;
			}
			if (!options.replace) {
				const segFirstSeq = seg.first_seq;
				const segLastSeq = seg.last_seq;
				const coveredByResidentRaw =
					residentRawIds.has(seg.span_start_id) ||
					residentRawIds.has(seg.span_end_id) ||
					residentRawIds.has(seg.first_id) ||
					(typeof segFirstSeq === "number" &&
						typeof segLastSeq === "number" &&
						residentRawSeqs.some(
							(seq) => seq >= segFirstSeq && seq <= segLastSeq,
						));
				if (coveredByResidentRaw) continue;
			}
			const precedes =
				previous?.sourcePrecedes ??
				(options.pagedBefore !== undefined && !previous
					? continuationTop
					: undefined);
			const projected = projectCollapsedSegment(
				seg,
				state.journalMode,
				state.journalGeneration,
				precedes,
				options.pagedBefore ??
					(previous?.kind === "collapsed_segment" &&
					previous.spanEndId === seg.span_end_id
						? previous.spanBeforeId
						: undefined),
			);
			const hydratedIds = retainedBySegment.get(seg.id);
			projectedSegments.push(
				hydratedIds
					? freezeRecordDeep({ ...projected, hydratedIds })
					: projected,
			);
			if (seg.run_key) runKeyBySegId.set(projected.id, seg.run_key);
		}
	}
	const retired =
		projectedSegments.length && canReconcileSpans
			? reconcileCollapsedSpans(
					state,
					projectedSegments,
					options.pagedBefore === undefined &&
						(options.authoritative === true || options.keepPaging === true),
					page.condensed_state === "indexed" &&
						page.journal_order_state === "ready" &&
						state.orderRevision !== previousOrder.orderRevision,
					options.expandingSpans,
				)
			: undefined;
	const incomingSegments = retired?.size
		? projectedSegments.filter((row) => !retired.has(row))
		: projectedSegments;
	const incomingSegmentIds = new Set(incomingSegments.map((row) => row.id));
	const incomingAll = mergeIncomingWithSegments(
		incoming,
		incomingSegments,
		state.journalPositions,
		runKeyBySegId,
	);
	const incomingEntrySeqs: number[] = [];
	let pageMinSeq: number | undefined;
	let pageMinTs: number | undefined;
	const notePageSeq = (seq: number | null | undefined) => {
		if (typeof seq !== "number") return;
		if (pageMinSeq === undefined || seq < pageMinSeq) pageMinSeq = seq;
	};
	const notePageTs = (tsSec: number | null | undefined) => {
		const ms = Math.round((tsSec ?? 0) * 1000);
		if (ms > 0 && (pageMinTs === undefined || ms < pageMinTs)) pageMinTs = ms;
	};
	for (const entry of page.entries) {
		if (typeof entry.journal_seq === "number") {
			incomingEntrySeqs.push(entry.journal_seq);
			notePageSeq(entry.journal_seq);
		}
		notePageTs(entry.ts);
	}
	for (const seg of collapsedSegments) {
		notePageSeq(seg.first_seq);
		notePageTs(seg.first_ts);
	}
	if (
		typeof page.next_before_id === "string" &&
		page.next_before_id.length > 0
	) {
		notePageSeq(state.journalPositions?.get(page.next_before_id)?.seq);
	}
	const incomingRecordIds = new Set(incoming.map((record) => record.id));
	const base = options.replace
		? preservedRows.length > 0
			? {
					...EMPTY_TRANSCRIPT,
					records: preservedRows,
					index: withIndex(preservedRows),
				}
			: EMPTY_TRANSCRIPT
		: { ...state, records: backfilled };
	const byId = new Map(base.records.map((record) => [record.id, record]));
	let replacedSpanCursor = false;
	let changed =
		state !== previousOrder ||
		options.replace ||
		(!options.replace && backfilled !== state.records) ||
		hydratedSpans !== state.hydratedSpans;
	if (!options.replace) {
		const hasReloadContent =
			page.entries.length > 0 || collapsedSegments.length > 0;
		let baseIndexById: Map<string, number> | undefined;
		let reloadStartIndex: number | undefined;
		if (options.replaceCollapsed === true && hasReloadContent) {
			baseIndexById = new Map<string, number>();
			const baseIndexBySpanStart = new Map<string, number>();
			for (let idx = 0; idx < base.records.length; idx += 1) {
				const rec = base.records[idx];
				baseIndexById.set(rec.id, idx);
				if (rec.kind === "collapsed_segment") {
					baseIndexBySpanStart.set(rec.spanStartId, idx);
				}
			}
			if (
				typeof page.next_before_id === "string" &&
				page.next_before_id.length > 0
			) {
				reloadStartIndex =
					baseIndexById.get(page.next_before_id) ??
					baseIndexBySpanStart.get(page.next_before_id);
			}
			if (reloadStartIndex === undefined) {
				for (const rec of incomingAll) {
					const idx = baseIndexById.get(rec.id);
					if (
						idx !== undefined &&
						(reloadStartIndex === undefined || idx < reloadStartIndex)
					) {
						reloadStartIndex = idx;
					}
				}
			}
		}
		for (const [key, current] of byId) {
			if (current.kind !== "collapsed_segment") continue;
			if (!generationRotated && current.continuationAfterId !== undefined)
				continue;
			if (incomingSegmentIds.has(key)) continue;
			if (retired?.has(current)) {
				// The old cursor would now page back through the new bar's interior.
				if (current.spanStartId === state.oldestId) replacedSpanCursor = true;
				byId.delete(key);
				changed = true;
				continue;
			}
			if (
				options.replaceCollapsed === true &&
				hasReloadContent &&
				!hydratedSpans?.has(current.spanStartId)
			) {
				// Bound replacement strictly to the reloaded page window so older turns
				// above the reload tail are never wiped when reloading `by-turn ->
				// by-response` or toggling `hideCrossSession`.
				const inReloadedWindow =
					current.firstSeq !== undefined && pageMinSeq !== undefined
						? current.firstSeq >= pageMinSeq
						: reloadStartIndex !== undefined && baseIndexById !== undefined
							? (baseIndexById.get(key) ?? -1) >= reloadStartIndex
							: pageMinTs !== undefined
								? current.ts >= pageMinTs
								: false;
				if (inReloadedWindow) {
					byId.delete(key);
					changed = true;
					continue;
				}
			}
			const firstSeq =
				!state.journalMode ||
				current.journalGeneration === state.journalGeneration
					? current.firstSeq
					: undefined;
			const lastSeq =
				!state.journalMode ||
				current.journalGeneration === state.journalGeneration
					? current.lastSeq
					: undefined;
			const overlappedByRaw =
				incomingIds.has(current.spanStartId) ||
				incomingRecordIds.has(current.firstId) ||
				(firstSeq !== undefined &&
					lastSeq !== undefined &&
					incomingEntrySeqs.some((seq) => seq >= firstSeq && seq <= lastSeq));
			if (overlappedByRaw) {
				byId.delete(key);
				if (!hydratedSpans?.has(current.spanStartId)) {
					const nextSet = new Set(hydratedSpans);
					nextSet.add(current.spanStartId);
					hydratedSpans = nextSet;
				}
				changed = true;
			}
		}
	}
	for (const record of incomingAll) {
		const current = byId.get(record.id);
		if (!current) {
			changed = true;
			byId.set(record.id, record);
			continue;
		}
		if (
			!generationRotated &&
			current.kind === "collapsed_segment" &&
			record.kind === "collapsed_segment" &&
			current.continuationAfterId !== undefined
		) {
			// Preserve partial hydration progress when a reconnect snapshot re-sends
			// the unexpanded placeholder for the same span.
			continue;
		}
		// Durable rows are authoritative over live projections of the same
		// message, but a durable tool row lacks the args the live start
		// carried — and lacks the live `mountKey` that keeps promoted rows
		// mounted across turn settle — so preserve both.
		if (current.kind === "tool" && record.kind === "tool") {
			const preservedMountKey = record.mountKey ?? current.mountKey;
			const merged: TranscriptRecord = freezeRecordDeep({
				...record,
				...(preservedMountKey !== undefined
					? { mountKey: preservedMountKey }
					: {}),
				args: record.args ?? current.args,
				intent: record.intent ?? current.intent,
				// A durable row has DIGESTS, a live row has BYTES, and the bytes are
				// already decoded in this renderer. Preferring the live array spares
				// the row the user is looking at a needless round trip to the
				// attachment endpoint at the exact moment the turn settles — except
				// where metadata is concerned, where the arriving durable row wins
				// (see `pickImages`).
				images: pickImages(record.images, current.images, "current"),
			});
			if (!shallowEqual(current, merged)) {
				changed = true;
				byId.set(record.id, merged);
			}
			continue;
		}
		if (!shallowEqual(current, record)) {
			changed = true;
			byId.set(record.id, record);
		}
	}
	const prunedOldGenIds = new Set<string>();
	// On a generation-rotated authoritative condensed snapshot (same-projection
	// reopen without `replace: true`), prune stale old-generation durable raw
	// rows and superseded old-gen `collapsed_segment`s within the reloaded
	// condensed window so they neither linger unplaced in `byId` (inverting
	// below newest turns) nor duplicate condensed segments after `order_ids`
	// repair, while strictly preserving genuinely older paged-up continuation
	// history above the reloaded window and live/provisional/in-flight rows.
	if (
		!options.replace &&
		options.authoritative === true &&
		!options.peerSource &&
		!state.journalPeerSource &&
		page.condensed === true &&
		collapsedSegments.length > 0 &&
		generationRotated
	) {
		const oldGen = previousOrder.journalGeneration;
		const baseIndexById = new Map<string, number>();
		const baseIndexBySourceId = new Map<string, number>();
		const baseIndexBySpanRef = new Map<string, number>();
		for (let idx = 0; idx < base.records.length; idx += 1) {
			const rec = base.records[idx];
			baseIndexById.set(rec.id, idx);
			if (
				rec.sourceEntryId !== undefined &&
				!baseIndexBySourceId.has(rec.sourceEntryId)
			) {
				baseIndexBySourceId.set(rec.sourceEntryId, idx);
			}
			if (rec.kind === "collapsed_segment") {
				if (!baseIndexBySpanRef.has(rec.spanStartId)) {
					baseIndexBySpanRef.set(rec.spanStartId, idx);
				}
				if (!baseIndexBySpanRef.has(rec.spanEndId)) {
					baseIndexBySpanRef.set(rec.spanEndId, idx);
				}
				if (!baseIndexBySpanRef.has(rec.firstId)) {
					baseIndexBySpanRef.set(rec.firstId, idx);
				}
			}
		}
		const findBaseIndex = (id: string | undefined): number | undefined => {
			if (!id) return undefined;
			return (
				baseIndexById.get(id) ??
				baseIndexBySourceId.get(id) ??
				baseIndexBySpanRef.get(id)
			);
		};
		const oldSeqRangeOf = (
			rec: TranscriptRecord,
		): { first: number; last: number } | undefined => {
			if (rec.kind === "collapsed_segment") {
				if (
					rec.journalGeneration === oldGen &&
					typeof rec.firstSeq === "number"
				) {
					return {
						first: rec.firstSeq,
						last: typeof rec.lastSeq === "number" ? rec.lastSeq : rec.firstSeq,
					};
				}
				return undefined;
			}
			const seq =
				rec.journalGeneration === oldGen && typeof rec.journalSeq === "number"
					? rec.journalSeq
					: (previousOrder.journalPositions?.get(rec.sourceEntryId ?? rec.id)
							?.seq ?? previousOrder.journalPositions?.get(rec.id)?.seq);
			return typeof seq === "number" ? { first: seq, last: seq } : undefined;
		};

		let reloadFloorIndex: number | undefined;
		let reloadFloorOldSeq: number | undefined;
		const noteReloadAnchor = (idx: number | undefined): void => {
			if (idx === undefined) return;
			if (reloadFloorIndex === undefined || idx < reloadFloorIndex) {
				reloadFloorIndex = idx;
			}
			const range = oldSeqRangeOf(base.records[idx]);
			if (
				range !== undefined &&
				(reloadFloorOldSeq === undefined || range.first < reloadFloorOldSeq)
			) {
				reloadFloorOldSeq = range.first;
			}
		};

		if (
			typeof page.next_before_id === "string" &&
			page.next_before_id.length > 0
		) {
			noteReloadAnchor(findBaseIndex(page.next_before_id));
		}
		for (const rec of incomingAll) {
			noteReloadAnchor(findBaseIndex(rec.id));
			noteReloadAnchor(findBaseIndex(rec.sourceEntryId));
		}

		const incomingStructuralSegKeys = new Set<string>();
		const incomingQuietCloseIds = new Set<string>();
		const segmentOldIndexRanges: Array<{ start: number; end: number }> = [];
		const shiftedSegmentBaseIndices = new Set<number>();

		for (const seg of collapsedSegments) {
			if (
				typeof seg.segment_key === "string" &&
				(seg.segment_key.startsWith("seg:") ||
					seg.segment_key.startsWith("qg:"))
			) {
				incomingStructuralSegKeys.add(seg.segment_key);
			}
			if (typeof seg.run_key === "string" && seg.run_key.length > 0) {
				const runSegKey = `seg:${seg.run_key}`; // i18n: ignore internal segment key; never rendered
				incomingStructuralSegKeys.add(runSegKey);
			}
			if (
				typeof seg.quiet_close_id === "string" &&
				seg.quiet_close_id.length > 0
			) {
				incomingQuietCloseIds.add(seg.quiet_close_id);
			}

			const idxStart =
				findBaseIndex(seg.span_start_id) ??
				findBaseIndex(seg.first_id) ??
				findBaseIndex(seg.id);
			const idxEnd = findBaseIndex(seg.span_end_id);
			const idxRun =
				typeof seg.run_key === "string" && seg.run_key.length > 0
					? findBaseIndex(seg.run_key)
					: undefined;
			noteReloadAnchor(idxStart);
			noteReloadAnchor(idxEnd);

			if (
				idxStart !== undefined &&
				idxEnd !== undefined &&
				idxStart <= idxEnd
			) {
				segmentOldIndexRanges.push({ start: idxStart, end: idxEnd });
			} else if (
				idxStart !== undefined &&
				idxRun !== undefined &&
				seg.after_answer !== true &&
				idxStart < idxRun
			) {
				segmentOldIndexRanges.push({ start: idxStart, end: idxRun - 1 });
			}

			// If `span_start_id` shifted (not present in `base.records`) but the
			// segment's end or `run_key` answer IS present, walk back within the
			// same turn (bounded by `first_ts..last_ts` and stopping at any
			// user/prior-turn answer/older continuation boundary) to capture
			// immediately preceding shifted old-gen segments or hydrated raw rows.
			const walkFrom =
				idxEnd !== undefined
					? idxEnd
					: idxRun !== undefined && seg.after_answer !== true
						? idxRun - 1
						: undefined;
			const segStartMs =
				typeof seg.first_ts === "number" && seg.first_ts > 0
					? Math.round(seg.first_ts * 1000)
					: undefined;
			const segEndMs =
				typeof seg.last_ts === "number" && seg.last_ts > 0
					? Math.round(seg.last_ts * 1000)
					: undefined;
			if (
				idxStart === undefined &&
				walkFrom !== undefined &&
				segStartMs !== undefined &&
				segEndMs !== undefined
			) {
				let spanLow: number | undefined;
				for (let j = walkFrom; j >= 0; j -= 1) {
					const rec = base.records[j];
					if (incomingRecordIds.has(rec.id) || incomingSegmentIds.has(rec.id)) {
						break;
					}
					if (rec.kind === "user") break;
					if (rec.sourcePrecedes !== undefined) break;
					const recStart = rec.ts;
					const recEnd =
						rec.kind === "collapsed_segment" ? (rec.lastTs ?? rec.ts) : rec.ts;
					if (recEnd < segStartMs || recStart > segEndMs) {
						if (recEnd < segStartMs) break;
						continue;
					}
					if (
						rec.kind === "assistant" &&
						rec.stopReason === "stop" &&
						rec.id !== seg.run_key
					) {
						break;
					}
					spanLow = j;
					if (rec.kind === "collapsed_segment") {
						shiftedSegmentBaseIndices.add(j);
					}
					noteReloadAnchor(j);
				}
				if (spanLow !== undefined && spanLow <= walkFrom) {
					segmentOldIndexRanges.push({ start: spanLow, end: walkFrom });
				}
			}
		}

		// Match any old-gen `collapsed_segment` sharing a structural key or
		// quiet_close_id with an incoming segment, and pull `reloadFloorIndex`
		// back to cover it (while never touching earlier turns).
		for (let idx = 0; idx < base.records.length; idx += 1) {
			const rec = base.records[idx];
			if (rec.kind !== "collapsed_segment") continue;
			if (incomingSegmentIds.has(rec.id)) continue;
			if (
				incomingStructuralSegKeys.has(rec.segmentKey) ||
				(rec.quietCloseId !== null &&
					incomingQuietCloseIds.has(rec.quietCloseId))
			) {
				shiftedSegmentBaseIndices.add(idx);
				noteReloadAnchor(idx);
			}
		}

		const inSegmentOldRange = (idx: number | undefined): boolean =>
			idx !== undefined &&
			segmentOldIndexRanges.some(
				(range) => idx >= range.start && idx <= range.end,
			);

		for (const [key, current] of byId) {
			if (incomingRecordIds.has(key)) continue;
			const baseIdx = baseIndexById.get(key);
			const oldRange = oldSeqRangeOf(current);
			const inReloadedWindow =
				(baseIdx !== undefined &&
					reloadFloorIndex !== undefined &&
					baseIdx >= reloadFloorIndex) ||
				(oldRange !== undefined &&
					reloadFloorOldSeq !== undefined &&
					oldRange.last >= reloadFloorOldSeq);

			if (current.kind === "collapsed_segment") {
				if (
					!incomingSegmentIds.has(key) &&
					current.journalGeneration !== state.journalGeneration &&
					((!page.has_more && current.journalGeneration !== undefined) ||
						inReloadedWindow ||
						(baseIdx !== undefined && shiftedSegmentBaseIndices.has(baseIdx)) ||
						inSegmentOldRange(baseIdx))
				) {
					byId.delete(key);
					prunedOldGenIds.add(current.id);
					if (current.sourceEntryId) prunedOldGenIds.add(current.sourceEntryId);
					if (current.spanStartId) prunedOldGenIds.add(current.spanStartId);
					if (current.firstId) prunedOldGenIds.add(current.firstId);
					changed = true;
				}
				continue;
			}
			if (isLiveOnlyId(current.id)) continue;
			if (!isDurableOwnerRow(current)) continue;
			if (current.journalGeneration === state.journalGeneration) continue;
			if (pageRowIsOlderThanLiveRow(current, options.readWitness)) continue;
			const currentNewGenSeq =
				state.journalPositions?.get(current.sourceEntryId ?? current.id)?.seq ??
				state.journalPositions?.get(current.id)?.seq;
			const coveredBySegment =
				inSegmentOldRange(baseIdx) ||
				collapsedSegments.some(
					(seg) =>
						seg.span_start_id === current.id ||
						seg.span_end_id === current.id ||
						seg.first_id === current.id ||
						(current.sourceEntryId !== undefined &&
							(seg.span_start_id === current.sourceEntryId ||
								seg.span_end_id === current.sourceEntryId ||
								seg.first_id === current.sourceEntryId)) ||
						(typeof seg.first_seq === "number" &&
							typeof seg.last_seq === "number" &&
							typeof currentNewGenSeq === "number" &&
							currentNewGenSeq >= seg.first_seq &&
							currentNewGenSeq <= seg.last_seq),
				);
			if (
				(current.journalGeneration !== undefined &&
					(!page.has_more || inReloadedWindow)) ||
				coveredBySegment
			) {
				byId.delete(key);
				prunedOldGenIds.add(current.id);
				if (current.sourceEntryId) prunedOldGenIds.add(current.sourceEntryId);
				changed = true;
			}
		}
	}
	// Retire orphaned nested `eval` sub-calls:
	// - Ephemeral sub-calls (`isEphemeralNestedToolRecord`) never persist to
	//   `transcript.jsonl`, so retire them once their outer `eval` settles in this
	//   page, is collapsed into a segment, rotates generation, or is absent from
	//   an authoritative snapshot (once the nested call itself is finished).
	// - Unbound live nested `write`/`edit` sub-calls (`isUnboundNestedToolRecord`
	//   with `captureOnly !== true`, i.e. live `diff`/`diffFull` before any
	//   `diff_binding_v1` entry binds `sourceEntryId`/`journalSeq`) stay visible
	//   beside an uncollapsed outer `eval`, but retire on generation rotation,
	//   outer collapse, or finished-without-outer authoritative snapshot so they
	//   never linger as unrepairable orphans. Durable `diff_binding_v1` records
	//   carry `sourceEntryId`/`journalSeq`/`captureOnly: true` and are untouched.
	for (const [key, current] of byId) {
		if (incomingRecordIds.has(key)) continue;
		if (current.kind !== "tool") continue;
		const isEphemeral = isEphemeralNestedToolRecord(
			current,
			state.journalCallOwners,
		);
		const isUnboundLiveNested =
			!isEphemeral &&
			isUnboundNestedToolRecord(current, state.journalCallOwners) &&
			current.captureOnly !== true;
		if (!isEphemeral && !isUnboundLiveNested) continue;
		const outer = outerToolCallId(current.toolCallId);
		if (outer === null) continue;
		const outerKey = `tool:${outer}`; // i18n: ignore internal record-index key; never rendered
		const outerRec = byId.get(outerKey);
		if (outerRec?.kind === "tool" && outerRec.phase !== "done") continue;
		const outerOwnerId =
			state.journalCallOwners?.get(outer) ?? argsByCall.get(outer)?.anchorId;
		const outerOwnerRec =
			typeof outerOwnerId === "string" ? byId.get(outerOwnerId) : undefined;
		const outerSeq =
			outerRec &&
			(!state.journalMode ||
				outerRec.journalGeneration === state.journalGeneration) &&
			typeof outerRec.journalSeq === "number"
				? outerRec.journalSeq
				: (state.journalPositions?.get(outerRec?.sourceEntryId ?? outerKey)
						?.seq ?? state.journalPositions?.get(outerKey)?.seq);
		const outerOwnerSeq =
			typeof outerOwnerId === "string"
				? outerOwnerRec &&
					(!state.journalMode ||
						outerOwnerRec.journalGeneration === state.journalGeneration) &&
					typeof outerOwnerRec.journalSeq === "number"
					? outerOwnerRec.journalSeq
					: (state.journalPositions?.get(
							outerOwnerRec?.sourceEntryId ?? outerOwnerId,
						)?.seq ?? state.journalPositions?.get(outerOwnerId)?.seq)
				: undefined;
		const outerCoveredBySegment = collapsedSegments.some(
			(seg) =>
				seg.first_id === outerKey ||
				(outerRec?.sourceEntryId !== undefined &&
					(seg.span_start_id === outerRec.sourceEntryId ||
						seg.span_end_id === outerRec.sourceEntryId ||
						seg.first_id === outerRec.sourceEntryId)) ||
				(typeof outerOwnerId === "string" &&
					(seg.span_start_id === outerOwnerId ||
						seg.span_end_id === outerOwnerId ||
						seg.first_id === outerOwnerId)) ||
				(typeof seg.first_seq === "number" &&
					typeof seg.last_seq === "number" &&
					((typeof outerSeq === "number" &&
						outerSeq >= seg.first_seq &&
						outerSeq <= seg.last_seq) ||
						(typeof outerOwnerSeq === "number" &&
							outerOwnerSeq >= seg.first_seq &&
							outerOwnerSeq <= seg.last_seq))),
		);
		const retireBecauseOuterAbsent =
			options.authoritative === true && !outerRec && current.phase === "done";
		if (
			(isEphemeral && incomingRecordIds.has(outerKey)) ||
			generationRotated ||
			retireBecauseOuterAbsent ||
			outerCoveredBySegment
		) {
			byId.delete(key);
			changed = true;
		}
	}
	/*
	 * Whether this page carries the pass's OWN outcome — the row that says how
	 * THIS pass ended. Three conjuncts, and the middle one is the round-2 fix:
	 *
	 * - the entry is a compaction outcome at all (the pass's durable row, or the
	 *   refusal that corrects an optimistic receipt);
	 * - it is NOT OLDER than the standing claim (`compactingSince`), which is what
	 *   separates the pass being watched from a previous pass's row arriving on a
	 *   page this reader had never loaded. "Not yet painted" alone retired a live
	 *   pass from any `load older` merge, from the mentioned-files scanner's
	 *   paging, and from a first history read that landed after a live start
	 *   (NEW-1) — and the cost was both surfaces of the change going quiet
	 *   mid-pass;
	 * - it is not already painted, so a refresh replaying the same outcome is not
	 *   a second event.
	 */
	const retiresPass =
		state.compacting &&
		page.entries.some((entry) => {
			if (state.index.has(entry.id)) return false;
			if (Math.round((entry.ts ?? 0) * 1000) < state.compactingSince)
				return false;
			return (
				entry.type === "compaction" ||
				(entry.type === "message" &&
					entry.payload?.custom_type === "compaction_refused")
			);
		});
	/*
	 * THE PAGING CURSOR, decided BEFORE the no-change early return because moving
	 * it is itself a change.
	 *
	 * `first` is the page's oldest entry - the value the next "load earlier"
	 * asks from (`before_id` is exclusive). It is a JOURNAL ENTRY, not
	 * necessarily a record: a silent custom, or a tool result keyed
	 * `tool:<callId>`, is a perfectly good cursor and no record at all, so
	 * nothing here may look the cursor up among the records (that lookup is the
	 * defect this replaces - see `TranscriptState.oldestTs`).
	 *
	 * The rules, in order, keyed on what KIND of read the page was:
	 *  1. `keepPaging`: never move either (the caller's contract; it is checked
	 *     first, as it always was, and wins over everything below).
	 *  2. `replace`, or no cursor yet: the page defines the cursor and `hasMore`.
	 *  3. A CONTINUATION (`pagedBefore`) moves the cursor to `first`
	 *     UNCONDITIONALLY, even when no record changed: a page of only silent or
	 *     already-held rows still advances the reader, or the next ask repeats
	 *     the last one for ever. An EMPTY continuation cannot advance, so it is
	 *     the end (`hasMore` false) rather than a cursor to ask from again.
	 *  4. Anything else is a TAIL-TYPE read (a reconnect snapshot, the reconcile
	 *     walk, a refresh). It answers "what did I miss", not "where do I stop",
	 *     so it may only move the cursor to a STRICTLY OLDER instant than the
	 *     stored one (a genuinely wider read), and takes `has_more` only then. A
	 *     re-applied newest page used to replace the cursor with its own first
	 *     entry and flip a fully loaded conversation's `hasMore` back to true.
	 */
	const firstEntry = page.entries[0];
	const firstSegment = collapsedSegments[0];
	const heldCut =
		retired?.size &&
		!firstEntry &&
		!incomingSegments.length &&
		options.pagedBefore === undefined;
	const oldestPageId = heldCut
		? undefined
		: ((typeof page.next_before_id === "string" &&
			page.next_before_id.length > 0
				? page.next_before_id
				: undefined) ??
			firstEntry?.id ??
			firstSegment?.span_start_id);
	const firstEntryTs = firstEntry ? Math.round((firstEntry.ts ?? 0) * 1000) : 0;
	const firstSegmentTs = firstSegment
		? Math.round((firstSegment.first_ts ?? 0) * 1000)
		: 0;
	const firstTs =
		firstEntryTs > 0 && firstSegmentTs > 0
			? Math.min(firstEntryTs, firstSegmentTs)
			: firstEntryTs || firstSegmentTs;
	/*
	 * THE DISCHARGE (see `releasedEchoes`), computed BEFORE the no-change early
	 * return below because releasing a hold is itself a change. A window is a
	 * CONTIGUOUS OWNER WINDOW only when this merge is allowed to place rows on
	 * the owner's side of a held send — the same licence the block grants page
	 * reads and withholds from filtered deltas (`statedByOwner: false`); seeds
	 * do not come through this function at all.
	 */
	const released = state.journalMode
		? NO_OWNER_IDS
		: releasedEchoes(base.records, firstTs, options.statedByOwner !== false);
	let oldestId = base.oldestId;
	let oldestTs = base.oldestTs;
	let hasMore = state.hasMore;
	if (options.keepPaging) {
		// Unchanged by contract, and checked FIRST as it always was: a tail read's
		// `has_more` describes the session, not this reader's position (review
		// round 3, R3-5).
	} else if (
		options.replace ||
		state.oldestId === null ||
		replacedSpanCursor ||
		(prunedOldGenIds.size > 0 &&
			(!page.has_more || prunedOldGenIds.has(state.oldestId)))
	) {
		if (oldestPageId) {
			oldestId = oldestPageId;
			oldestTs = firstTs;
		}
		hasMore = page.has_more;
	} else if (options.pagedBefore !== undefined) {
		if (oldestPageId) {
			oldestId = oldestPageId;
			oldestTs = firstTs;
			hasMore = page.has_more;
		} else {
			hasMore = false;
		}
	} else if (
		oldestPageId &&
		(state.journalMode
			? (state.journalPositions?.get(oldestPageId)?.seq ??
					Number.POSITIVE_INFINITY) <
				(state.journalPositions?.get(state.oldestId ?? "")?.seq ?? -1)
			: firstTs > 0 && firstTs < state.oldestTs)
	) {
		oldestId = oldestPageId;
		oldestTs = firstTs;
		hasMore = page.has_more;
	}
	const cursorMoved =
		oldestId !== state.oldestId || oldestTs !== state.oldestTs;
	// This is provenance for the existing cursor, not a second cursor. An
	// authoritative legacy page can spend its whole opening budget on filtered
	// agent context; continuations may also contain other silent journal rows.
	const hiddenAgentContextPage =
		!options.keepPaging &&
		(cursorMoved || options.replace || options.authoritative)
			? hasMore &&
				!!oldestPageId &&
				oldestId === oldestPageId &&
				!page.cursor_missing &&
				options.statedByOwner !== false &&
				page.entries.length > 0 &&
				((options.pagedBefore !== undefined &&
					state.hiddenAgentContextPage === true) ||
					page.entries.some(isAgentContextEntry))
			: state.hiddenAgentContextPage;
	if (
		!changed &&
		!cursorMoved &&
		Boolean(state.hiddenAgentContextPage) === Boolean(hiddenAgentContextPage) &&
		state.hasMore === hasMore &&
		!retiresPass &&
		released.size === 0
	)
		return finish(state);

	// Durable rows first, then this page's new rows, in TIME order with ties
	// broken by the position each already had — so a page that lands out of order
	// cannot reshuffle rows the user is reading, and an arriving page row can no
	// longer tie itself ABOVE a painted one (the change `withTimeOrder` documents,
	// pinned in `transcript-reducer.test.mjs`). It is built from the merged list
	// and the index is derived from the sorted records, once, here.
	/*
	 * The collapse is applied to the MERGED list, after ordering: it is a pure
	 * function of that list, so a page applied twice, a `replace` re-seed and a
	 * cold load all end at the same rows (`collapseSettledCompactions`).
	 */
	const merged =
		released.size === 0
			? [...byId.values()]
			: [...byId.values()].map((record) =>
					released.has(record.id) ? releaseHeldPosition(record) : record,
				);
	// A reconcile walks backward INSIDE the painted window, not before its
	// oldest row. Insert just the new page rows before its exclusive cursor;
	// overlapping rows keep their slots and the reader keeps the pager.
	if (state.journalMode && (options.bridgeBefore || options.bridgeTail)) {
		const cursor = options.bridgeBefore;
		if (cursor) {
			const at = merged.findIndex(
				(row) =>
					row.id === cursor ||
					row.sourceEntryId === cursor ||
					(row.kind === "collapsed_segment" && row.spanStartId === cursor),
			);
			// Map#set retains existing slots; only additions occupy the suffix.
			const fresh = merged.findIndex((row) => !base.index.has(row.id));
			if (at >= 0 && fresh > at) {
				const additions = merged.splice(fresh);
				merged.splice(at, 0, ...additions);
			}
		}
		// The two pages and the cached prefix are journal members even
		// without coordinates. Preserve their merge slots through partial
		// order corrections, never treating a page as a burst of live arrivals.
		if (!state.journalPeerSource) {
			for (let i = 0; i < merged.length; i++) {
				const row = merged[i];
				if (
					row.journalSeq === undefined &&
					!row.sourcePrecedes &&
					!row.sourceBridge &&
					(row.sourceEntryId || row.kind === "collapsed_segment") &&
					isDurableOwnerRow(row)
				)
					merged[i] = { ...row, sourceBridge: true };
			}
		}
	}
	const records = collapseSettledCompactions(
		withTimeOrder(
			merged,
			// The rows this merge may place on the owner's side: a contiguous
			// window's licence to stand above a held send (the assertion
			// `statedByOwner` documents; agent review round 1, F1). A caller that
			// cannot claim contiguity passes no ids, and its rows merge into the
			// block instead.
			options.statedByOwner === false
				? NO_OWNER_IDS
				: new Set(incomingAll.map((record) => record.id)),
			// The ordering pin (`tailOrderMeta`) captures `argsByCall` off the
			// ORDERING state; the merge's own map is the one the returned state
			// carries, so hand that one over or the pin is stale from the first
			// live append after any page that learned arguments (every page with
			// tool_calls) and every tool start re-ran the full O(N log N) ranker.
			{ ...state, argsByCall },
		),
	);
	if (options.keepPaging) {
		/*
		 * A TAIL read answers "what did I miss", never "is there more behind me":
		 * the page carries no cursor, so its `has_more` describes the session
		 * rather than this reader's position, and letting it through put the "load
		 * earlier" affordance back on a transcript that already held everything —
		 * and resumed the mentioned-files scan's paging (review round 3, R3-5).
		 */
		return finish({
			...state,
			records,
			index: withIndex(records),
			argsByCall,
			hydratedSpans,
		});
	}
	return finish({
		...state,
		records,
		index: withIndex(records),
		// A replacing page changes what any older/history request was issued for.
		viewEpoch: options.replace ? initialState.viewEpoch + 1 : state.viewEpoch,
		oldestId,
		oldestTs,
		hasMore,
		hiddenAgentContextPage: hiddenAgentContextPage || undefined,
		// Retained even on `replace`: a reseed repaints the rows but does not
		// unlearn which arguments a call was made with, and the reseed is exactly
		// the path whose own events no longer carry them.
		argsByCall,
		hydratedSpans,
		/*
		 * A durable compaction outcome retires the claim its live frames would
		 * have. A REFUSAL emits no events at all (`serving.py::
		 * _record_compaction_refusal` writes this row precisely because the
		 * optimistic receipt has nothing else to correct it), so without this the
		 * claim the receipt implied would stand beside the row that contradicts
		 * it.
		 */
		compacting: retiresPass ? false : state.compacting,
		compactingSince: retiresPass ? 0 : state.compactingSince,
	});
}

/**
 * Atomically splice a chunk of raw entries hydrated from
 * `GET /v1/desktop/sessions/{id}/history/span` into `state` in place of the
 * `collapsed_segment` placeholder for `spanStartId`.
 *
 * Restores `argsByCall` via `rememberJournalCalls` + assistant `tool_calls`
 * extraction so tool rows inside the expanded span carry their exact command /
 * path labels identically to a raw history load. When `page.has_more_in_span`
 * is false, removes `seg-span:<spanStartId>` and records `spanStartId` in
 * `hydratedSpans` (hydrated-wins invariant); when true, advances the remaining
 * placeholder's `continuationAfterId`, `remainingRows`, and ordering coordinate
 * behind the newly hydrated chunk so the inline "Show N more steps" control
 * sits at the bottom of the open bar.
 */
export function applyHistorySpan(
	initialState: TranscriptState,
	spanStartId: string,
	page: DesktopHistorySpanPage,
): TranscriptState {
	let state = initialState;
	state = receiveJournalOrder(
		state,
		page,
		page.entries.map((entry) => ({
			id: entry.id,
			journal_seq: entry.journal_seq,
			role: entry.payload?.role,
			tool_call_id: entry.payload?.tool_call_id,
		})),
		false,
	);
	if (
		page.journal_generation &&
		state.journalGeneration &&
		page.journal_generation !== state.journalGeneration
	) {
		return state;
	}
	for (const entry of page.entries) {
		state = rememberJournalCalls(state, { ...entry.payload, id: entry.id });
	}
	const profileHistory = profileHistoryReplacements(
		page.entries,
		state.records,
		state.profileHistoryPending,
	);
	const pendingProfiles = profileHistory.pending.length
		? profileHistory.pending
		: undefined;
	const incoming: TranscriptRecord[] = [];
	const placeholderId = collapsedSegmentId(spanStartId);
	const placeholder = state.records[state.index.get(placeholderId) ?? -1];
	const spanOrigin: TranscriptRecord["spanOrigin"] =
		!state.journalPeerSource &&
		placeholder?.kind === "collapsed_segment" &&
		page.journal_generation &&
		page.journal_generation === state.journalGeneration &&
		page.journal_generation === placeholder.journalGeneration
			? [page.journal_generation, spanStartId, placeholder.spanEndId, 0]
			: undefined;
	let carrySpanInvocationStart = false;
	const spanInvocationStartCallIds = new Set<string>();
	for (const entry of profileHistory.entries) {
		if (entryHasInvocationStart(entry)) carrySpanInvocationStart = true;
		const previous =
			state.records[state.index.get(entry.id) ?? -1] ??
			state.records[state.index.get(entryCallKey(entry)) ?? -1] ??
			previousRecordForSupplement(state, entry);
		let record = durableRecord(entry, previous, page.inline_ui, state.fork);
		if (retainAppliedProfileReplacement(entry, previous) && previous) {
			record = previous;
		}
		if (carrySpanInvocationStart) {
			if (!record) {
				const firstCallId = firstToolCallId(entry.payload?.tool_calls);
				if (firstCallId) spanInvocationStartCallIds.add(firstCallId);
			} else if (record.kind === "user") {
				carrySpanInvocationStart = false;
			} else if (isInvocationStartCandidate(record)) {
				if (record.invocationStart !== true) {
					record = { ...record, invocationStart: true };
				}
				carrySpanInvocationStart = false;
			} else {
				const firstCallId = firstToolCallId(entry.payload?.tool_calls);
				if (firstCallId) spanInvocationStartCallIds.add(firstCallId);
			}
		}
		if (
			record &&
			(state.journalMode ||
				(record.kind === "tool" &&
					profileWriteDetails(record.toolName, record.details)))
		) {
			record = {
				...record,
				sourceEntryId: entry.id,
				...(spanOrigin ? { spanOrigin } : {}),
			};
		}
		if (record) incoming.push(freezeRecordDeep(record));
	}
	const pendingSpanArgs: [string, Record<string, unknown>][] = [];
	const seenSpanArgs = new Set<string>();
	for (const entry of page.entries) {
		const calls = entry.payload?.tool_calls;
		if (!Array.isArray(calls)) continue;
		const anchoredAt = Math.round((entry.ts ?? 0) * 1000);
		for (const call of calls as Record<string, unknown>[]) {
			if (!call || typeof call.id !== "string") continue;
			const marksStart = spanInvocationStartCallIds.has(call.id);
			const existingCall = state.argsByCall.get(call.id);
			if (
				seenSpanArgs.has(call.id) ||
				(existingCall !== undefined &&
					(!marksStart || existingCall.invocationStart === true))
			)
				continue;
			seenSpanArgs.add(call.id);
			pendingSpanArgs.push([
				call.id,
				{
					...(existingCall ?? call),
					anchoredAt,
					anchorId: entry.id,
					...(marksStart ? { invocationStart: true } : {}),
				},
			]);
		}
	}
	const argsChanged = pendingSpanArgs.length > 0;
	const argsByCall = withStringMapBatch(state.argsByCall, pendingSpanArgs);
	for (let i = 0; i < incoming.length; i += 1) {
		const record = incoming[i];
		if (record.kind !== "tool") continue;
		const call = argsByCall.get(record.toolCallId);
		if (!call) continue;
		const args = (call.arguments ?? null) as Record<string, unknown> | null;
		const callMarksStart =
			call.invocationStart === true && record.invocationStart !== true;
		incoming[i] = freezeRecordDeep({
			...record,
			args,
			intent: typeof args?.i === "string" ? args.i : null,
			...(callMarksStart ? { invocationStart: true } : {}),
		});
	}
	const backfilled: TranscriptRecord[] = argsChanged
		? state.records.map((record) => {
				if (record.kind !== "tool") return record;
				const call = argsByCall.get(record.toolCallId);
				if (!call) return record;
				const needsArgs = !record.args && call.arguments != null;
				const needsInvocationStart =
					call.invocationStart === true && record.invocationStart !== true;
				if (!needsArgs && !needsInvocationStart) return record;
				const args = needsArgs
					? (call.arguments as Record<string, unknown>)
					: record.args;
				return freezeRecordDeep({
					...record,
					...(needsArgs
						? {
								args,
								intent:
									record.intent ??
									(typeof args?.i === "string" ? args.i : null),
							}
						: {}),
					...(needsInvocationStart ? { invocationStart: true } : {}),
				});
			})
		: state.records;

	const existingById = new Map(backfilled.map((record) => [record.id, record]));
	const existingPlaceholder = existingById.get(placeholderId);
	const updatedById = new Map<string, TranscriptRecord>();
	const newIncoming: TranscriptRecord[] = [];
	const newIncomingIndex = new Map<string, number>();
	for (const record of incoming) {
		const current = existingById.get(record.id);
		if (!current) {
			const existingNewIdx = newIncomingIndex.get(record.id);
			if (existingNewIdx === undefined) {
				newIncomingIndex.set(record.id, newIncoming.length);
				newIncoming.push(record);
			} else {
				newIncoming[existingNewIdx] = record;
			}
			continue;
		}
		if (current.kind === "tool" && record.kind === "tool") {
			updatedById.set(
				record.id,
				freezeRecordDeep({
					...record,
					args: record.args ?? current.args,
					intent: record.intent ?? current.intent,
					images: pickImages(record.images, current.images, "current"),
				}),
			);
			continue;
		}
		if (!shallowEqual(current, record)) {
			updatedById.set(record.id, record);
		}
	}

	let hydratedSpans = state.hydratedSpans;
	let updatedPlaceholder: TranscriptRecord | undefined;
	if (!page.has_more_in_span) {
		if (!hydratedSpans?.has(spanStartId)) {
			const nextSet = new Set(hydratedSpans);
			nextSet.add(spanStartId);
			hydratedSpans = nextSet;
		}
	} else if (existingPlaceholder?.kind === "collapsed_segment") {
		const lastEntry = page.entries.at(-1);
		const lastEntryTs = lastEntry
			? Math.round((lastEntry.ts ?? 0) * 1000)
			: existingPlaceholder.ts;
		const lastEntrySeq =
			typeof lastEntry?.journal_seq === "number"
				? lastEntry.journal_seq
				: undefined;
		const nextSeq =
			lastEntrySeq !== undefined
				? existingPlaceholder.lastSeq !== undefined
					? Math.min(lastEntrySeq + 1, existingPlaceholder.lastSeq)
					: lastEntrySeq + 1
				: existingPlaceholder.firstSeq;
		if (state.journalMode && nextSeq !== undefined) {
			const nextPositions = new Map(state.journalPositions);
			nextPositions.set(placeholderId, {
				entryId: placeholderId,
				seq: nextSeq,
			});
			state = { ...state, journalPositions: nextPositions };
		}
		const nextHydratedIds = Array.from(
			new Set([
				...(existingPlaceholder.hydratedIds ?? []),
				...incoming.map((record) => record.id),
			]),
		);
		updatedPlaceholder = freezeRecordDeep({
			...existingPlaceholder,
			ts: Math.max(existingPlaceholder.ts, lastEntryTs),
			...(nextSeq !== undefined ? { firstSeq: nextSeq } : {}),
			...(state.journalMode && nextSeq !== undefined && state.journalGeneration
				? { journalSeq: nextSeq, journalGeneration: state.journalGeneration }
				: {}),
			continuationAfterId: page.next_after_id ?? undefined,
			remainingRows:
				typeof page.remaining_rows === "number"
					? Math.max(0, page.remaining_rows)
					: null,
			hydratedIds: nextHydratedIds,
		});
	}

	// Splice `newIncoming` (and `updatedPlaceholder` when chunked) IN PLACE at
	// the exact slot of `placeholderId` before `withTimeOrder`. In cold-streaming
	// (`journal_order_state: "building"`, no `journal_seq`) and same-millisecond
	// timestamp ties, `withTimeOrder` breaks ties by array position, so in-place
	// splicing keeps Turn 1's hydrated rows inside Turn 1 instead of teleporting
	// them to the tail past later turns.
	const ordered: TranscriptRecord[] = [];
	let spliced = false;
	for (const record of backfilled) {
		if (record.id === placeholderId) {
			spliced = true;
			for (const item of newIncoming) ordered.push(item);
			if (updatedPlaceholder) ordered.push(updatedPlaceholder);
			continue;
		}
		ordered.push(updatedById.get(record.id) ?? record);
	}
	if (!spliced) {
		for (const item of newIncoming) ordered.push(item);
	}

	const records = collapseSettledCompactions(
		// Same ordering pin as `applyHistoryPage`: the span's own `argsByCall`.
		withTimeOrder(ordered, new Set(incoming.map((record) => record.id)), {
			...state,
			argsByCall,
		}),
	);
	return {
		...state,
		records,
		index: withIndex(records),
		argsByCall,
		hydratedSpans,
		profileHistoryPending: pendingProfiles,
	};
}

// ------------------------------------------------------------------- seal

/**
 * Whether paging can bring this row back: a row the journal owns, as opposed to
 * one only this viewer holds. A user echo still awaiting its owner row, a
 * streaming answer, a call that has not settled and the app's own notices are
 * all LIVE — the journal has no copy to re-read, so removing one is data loss
 * rather than a repaint.
 */
export function isDurableOwnerRow(record: TranscriptRecord): boolean {
	switch (record.kind) {
		case "user":
			return !record.local && !record.provisional;
		case "assistant":
			return !record.streaming && record.inferredTurnEnd === undefined;
		case "tool":
			return record.phase === "done" && record.unconfirmedStart === undefined;
		default:
			return !isLiveOnlyId(record.id);
	}
}

/**
 * Convert a HOLE into "more history above", so it is never painted (#876).
 *
 * THE INVARIANT. The durable rows on screen are always ONE contiguous journal
 * range ending at the tail, and the cursor (`oldestId`/`oldestTs`) names that
 * range's oldest entry. Everything that pages — load earlier, the jump walk, the
 * mentioned-files scan — resumes from the cursor and trusts the range behind
 * it to be gapless; a painted gap is therefore not merely ugly, it is
 * UNREACHABLE: `applyHistoryPage`'s tail-read rule moves the cursor only to a
 * strictly older instant, so with a cached block sitting below a hole the
 * cursor stays at the block's oldest row and "load earlier" resumes from before
 * the block, never into the hole.
 *
 * WHEN IT RUNS. A reconcile walk that ends without having reached the rows the
 * pane held (a request or row bound, the failure stand-down, a label floor) has
 * painted the journal's tail, the cached block, and nothing between. This drops
 * the block — every durable row older than `oldest`, the oldest entry the
 * fetched chain reached — and points the cursor at `oldest` with `hasMore`
 * set, so the ordinary paging path re-reads the block contiguously. No ROW is
 * lost: the dropped rows are journal rows, and paging fetches them again through
 * the ordinary path. (That is a statement about rows only; label bookkeeping for
 * a dropped tool row is untouched here, and a re-fetched row clears it.)
 *
 * WHAT IT NEVER DROPS: a row in `fetched` (the record keys the walk itself
 * read), and anything `isDurableOwnerRow` refuses — echoes, streaming
 * rows, unsettled calls, the app's own notices. Those have no journal copy to
 * re-read; they stay wherever time order puts them. An entry carrying no
 * instant orders nothing, so it seals nothing.
 *
 * Strict `<` on the instant, not `<=`: a page boundary may split rows that
 * share a `ts`, and a fetched row tied with the edge must survive. The tied
 * HELD row that survives instead is harmless — it is journal-older than the
 * edge, so the first page back returns it and the merge dedups by id.
 *
 * Returns the SAME state when nothing is disjoint, unless an unjoined
 * snapshot explicitly needs a recovery cursor.
 */
export function sealDisjointBlock(
	state: TranscriptState,
	oldest: { id: string; ts: number; generation?: string; recover?: boolean },
	fetched: ReadonlySet<string> = NO_OWNER_IDS,
): TranscriptState {
	// A refused or bounded walk must leave the gap reachable. Never use a
	// wall-clock seal in the journal lane: both sides need current positions
	// and the continuation must name an actual boundary in the same source.
	const edge =
		oldest.generation && oldest.generation === state.journalGeneration
			? state.journalPositions?.get(oldest.id)?.seq
			: undefined;
	// The owner cursor proves how to ask for more even when late order
	// facts prove nothing about which rows are safe to remove.
	const recover = () => {
		if (
			!state.journalMode ||
			!oldest.recover ||
			(state.hasMore && state.oldestId === oldest.id)
		)
			return state;
		return {
			...state,
			oldestId: oldest.id,
			oldestTs: oldest.ts,
			hasMore: true,
		};
	};
	if (state.journalMode ? edge === undefined : oldest.ts <= 0) return recover();
	const records = state.records.filter(
		(record) =>
			!(
				(state.journalMode
					? record.journalGeneration === state.journalGeneration &&
						record.journalSeq !== undefined &&
						edge !== undefined &&
						record.journalSeq < edge
					: record.ts < oldest.ts) &&
				isDurableOwnerRow(record) &&
				// A row the walk itself fetched is in the chain by definition, even if a
				// skewed journal clock stamps it before the chain's oldest entry.
				!fetched.has(record.id)
			),
	);
	if (records.length === state.records.length) return recover();
	return {
		...state,
		records,
		index: withIndex(records),
		// The discarded prefix may have contained the first child send.
		fork: undefined,
		oldestId: oldest.id,
		oldestTs: oldest.ts,
		hasMore: true,
	};
}

// ------------------------------------------------------------------- live

type LiveEvent = { type: string; [key: string]: unknown };

function userActionCallId(event: LiveEvent): string | null {
	return event.type === "notice" &&
		event.kind === "info" &&
		event.attention === "user_action" &&
		event.complete !== true &&
		typeof event.text === "string" &&
		event.text.trim() !== "" &&
		typeof event.tool_call_id === "string" &&
		event.tool_call_id.trim() !== ""
		? event.tool_call_id
		: null;
}

/**
 * The counts that turn an argument about a stream defect into a measurement.
 *
 * WHY THESE EXIST. Two conditions in this file are reachable only from the
 * producer's behaviour, and reading the code cannot settle whether they happen
 * on a given machine: a delta arriving for a row that is already SETTLED, and a
 * snapshot seed carrying a delta for a row this viewer already painted. Both are
 * defensive paths with no colour of their own on screen.
 *
 * A counter rather than a log line, because the reader of this number is a
 * person (or an agent) looking at one long turn: the numbers are cheap to bump
 * and free to read from the dev readout the transcript pane already exposes on
 * the DOM (`canonical-transcript.tsx`, `import.meta.env.DEV`), rather than
 * shipped as behaviour under a flag nobody runs. Nothing here is read by the
 * reducer's own decisions: the counts are evidence, never input.
 */
export const streamDiagnostics = {
	/**
	 * A `message_update` met a painted, already-settled assistant row.
	 *
	 * THE MEASUREMENT the streaming audit asked for: if this stays at 0 across
	 * real turns, the reducer's settled-row gate is never the reason a message
	 * stopped updating, and the drop it performs is doing no work at all.
	 */
	settledAssistantUpdate: 0,
	/**
	 * A snapshot seed's delta was WITHHELD because the row it named already had text
	 * from before the gap (see `message_update`'s seed branch).
	 *
	 * WHAT THIS COUNTS, exactly, because a counter whose doc claims more than its
	 * increment is an instrument that lies about the thing it was added to measure
	 * (code review round 1, R1-3): one unit per row that KEPT ITS TEXT and had a
	 * delta withheld from it. The seed branch has a second outcome — a row minted by
	 * the same seed's `message_start`, which holds nothing yet and so takes the
	 * delta as its first text — and that row is marked `truncated` too; it is NOT
	 * counted here, because nothing was withheld from it. So this number answers
	 * "did a seed ever refuse to place a chunk?", and a row marked by that second
	 * outcome is the seed's ordinary "a turn is in flight" case rather than
	 * evidence about the withhold rule.
	 */
	seededDeltaWithheld: 0,
	/**
	 * A `message_update` frame was refused because the row already held a frame
	 * at or past its cursor - SAME EPOCH ONLY (the gate's own condition; a
	 * cross-epoch frame is applied by design and is deliberately not counted
	 * here).
	 *
	 * WHAT THIS COUNTS, exactly, because a counter whose doc claims more than
	 * its increment is an instrument that lies about the thing it was added to
	 * measure (the same care `seededDeltaWithheld` states, and agent review
	 * round 1, finding 4 asked for it here): every refusal the cursor gate
	 * performs. A receipt replay after a reconnect re-sends frames a healthy
	 * cursor excludes, and an interleaved flush from a dead stream can land a
	 * frame again after its successor already applied it - both used to append
	 * their fragment a second time, so this number answers "is the stream
	 * actually re-delivering frames to this viewer" by data rather than by the
	 * absence of a symptom, FOR THE HALF A CURSOR CAN DECIDE. The cross-epoch
	 * pass-through (see the gate's epoch paragraph) is not counted, so the
	 * number never claims more than the refusals it saw.
	 */
	staleUpdateFrameDropped: 0,
	/**
	 * A live message frame (`message_start`/`message_update`/`message_end`)
	 * refused because it states no USABLE id — absent, non-string, or empty.
	 *
	 * THE MEASUREMENT #671's report asked for: the guards used to test the type
	 * alone, so `id: ""` passed, and every id-less frame resolved to one record —
	 * two assistant-only deliveries overlapped into a single row whose text no
	 * producer ever wrote, and the message's durable entry painted the same text
	 * beside it as a second block. This number answers "did a frame actually
	 * arrive without an id" by data rather than by the absence of the splice,
	 * and it counts BOTH shapes the guard refuses — the empty string and the
	 * non-string it always refused — because both are the same fact: the frame
	 * cannot name the record it belongs to. `message_end` is an exception within
	 * the exception: an id-less end still ends the session's open assistant row
	 * when the state says exactly one thing it can end (the bounded fallback
	 * agreed with the condense/continuity lane, 2026-09-29), so a counted refusal
	 * there means there was NOTHING TO SETTLE — the frame named no assistant
	 * role, or the state held zero or several open assistant records — rather
	 * than the frame having been dropped against a record. The durable door's own refusal (a
	 * `history_delta` row with no id, dropped before it can be painted under
	 * "") is not counted here: it is a row, not a live frame.
	 */
	idlessFrameRefused: 0,
};

/**
 * The id a live message frame may be applied under, or null when the frame
 * states no usable one.
 *
 * AN EMPTY ID IS NOT AN ID, and admitting it is #671's splice. The live cases
 * used to test the TYPE alone (`typeof id !== "string"`), so a wire frame
 * carrying `id: ""` passed every guard, and every id-less frame — two turns of
 * an assistant-only delivery among them — resolved to the SAME record. The
 * updates then merged (`current.text + delta`), because a frame that cannot be
 * told apart from the row it names is, by the append-only contract, the same
 * message's next chunk: the block on screen held a paragraph that exists in no
 * record, and the message's durable entry — which carries the id the journal
 * gave the message, never minting one — painted the same text a second time
 * beside it.
 *
 * THE REDUCER CANNOT RECONCILE two DISTINCT non-empty ids: two identical
 * messages are legitimate, and no content comparison can tell "the same
 * message under two ids" from "two messages that read alike". The boundary is
 * therefore here, at the one value that can collide with itself: a frame that
 * names no id names no record, and it is refused exactly as a non-string id
 * always was. Nothing is lost — the durable page paints such a row under the
 * id its journal entry actually has.
 */
function liveMessageId(
	message: Record<string, unknown> | undefined,
): string | null {
	const id = message?.id;
	return typeof id === "string" && id !== "" ? id : null;
}

function opensTurnWork(event: LiveEvent): boolean {
	switch (event.type) {
		case "agent_start":
		case "tool_execution_start":
		case "tool_execution_update":
		case "tool_execution_user_action":
			return true;
		case "tool_call_compose":
			// Finished dictation is still queued work unless it carries a verdict.
			return !String(event.not_run_reason ?? "").trim();
		case "message_start":
		case "message_update":
			return (
				(event.message as { role?: unknown } | undefined)?.role === "assistant"
			);
		default:
			return false;
	}
}

function beforeTurnFrame(
	frame: DeltaFrame | null | undefined,
	witness: DeltaFrame | undefined,
	allowEqual = false,
): boolean {
	return Boolean(
		frame &&
			witness &&
			frame.epoch === witness.epoch &&
			(frame.seq < witness.seq || (allowEqual && frame.seq === witness.seq)),
	);
}

function turnIdentity(state: TranscriptState): TurnIdentity {
	return {
		generation: state.generation,
		ownerEpoch: state.turnAuthority?.ownerEpoch,
	};
}

function sameTurn(mark: TurnIdentity | undefined, turn: TurnIdentity): boolean {
	return (
		mark?.generation === turn.generation && mark.ownerEpoch === turn.ownerEpoch
	);
}

function unconfirmedTool(
	record: Extract<TranscriptRecord, { kind: "tool" }>,
	turn: TurnIdentity,
): TranscriptRecord {
	return {
		...record,
		phase: "done",
		startedAt: null,
		durationS: null,
		endedAt: null,
		unconfirmedStart: record.startedAt,
		unconfirmedTurn: { ...turn, unstarted: record.phase !== "running" },
	};
}

/**
 * Apply one canonical AgentEvent. Idempotent: replaying an event whose
 * effect is already painted returns the same state.
 */
export function applyEvent(
	initialState: TranscriptState,
	event: LiveEvent,
	now = Date.now(),
	/**
	 * Where this event came from, when it is not this viewer's own live stream.
	 *
	 * `seed` marks the events a snapshot's `live_events` carries — the owner's
	 * projection of the turn in flight at the instant the snapshot was cut. They
	 * are a REPLAY of a window this viewer may have partly painted already, which
	 * changes what a delta may do to a row that is on screen (see
	 * `message_update`). Omitted on the live path and by every other caller, so the
	 * default is the live reading.
	 */
	options: {
		seed?: boolean;
		/** The seed's turn, not necessarily the turn the viewer already holds. */
		seedGeneration?: number;
		userStoppedAt?: number | null;
		/**
		 * Whether the session's owner runs the queued engine, read at apply time
		 * (`queuedAskEngineLive`). It governs the SETTLE-ONLY rule for `ask` rows
		 * (design §3 rows 2/6): `true` mounts no row while the call is in flight;
		 * absent keeps today's mount and relies on the settle marker to drop a
		 * divert. The replay fold that runs before a snapshot has no frontend to
		 * read and omits this, which is the design's own fallback.
		 */
		queuedAskEngine?: boolean;
		/**
		 * The frame this event arrived on, when the caller has one. `seed` folds
		 * bare events with no frame; the live and receipt-replay paths have the
		 * frame and pass its cursor, which is what makes a re-delivered
		 * `message_update` decidable (see `message_update`'s cursor gate).
		 */
		frame?: DeltaFrame;
	} = {},
): TranscriptState {
	let state = initialState;
	const message = event.message as Record<string, unknown> | undefined;
	const incoming = options.frame;
	const startGeneration =
		event.type === "agent_start"
			? Number(event.generation ?? state.generation + 1)
			: undefined;
	if (
		startGeneration !== undefined &&
		(!Number.isSafeInteger(startGeneration) ||
			(startGeneration <= state.generation &&
				(!state.turnAuthority?.generationFromSeed ||
					state.turnAuthority.closedGeneration !== undefined)))
	)
		return state;
	if (incoming && options.seed !== true && opensTurnWork(event)) {
		const authority = state.turnAuthority;
		const detached = authority?.detached;
		// A replay may repair an outcome, but cannot re-open old activity. After
		// a real end, only a new logical start (or a newer live seed) opens work.
		if (
			beforeTurnFrame(incoming, authority?.closed, true) ||
			beforeTurnFrame(
				incoming,
				detached === true ? undefined : detached,
				true,
			) ||
			(event.type === "agent_start"
				? beforeTurnFrame(incoming, authority?.seen)
				: authority?.closedGeneration !== undefined &&
					state.generation <= authority.closedGeneration)
		)
			return state;
		// Track work boundaries, not every token/progress delta. A new raw beat
		// past the cut can resume a detached view without resetting its clocks.
		const boundary =
			event.type !== "message_update" && event.type !== "tool_execution_update";
		if (
			detached ||
			(boundary && !beforeTurnFrame(incoming, authority?.seen, true))
		) {
			state = {
				...state,
				turnAuthority: {
					...authority,
					detached: undefined,
					seen: advancedFrame(authority?.seen, incoming),
				},
			};
		}
	}
	if (event.type === "journal_order_ready") {
		// Each source-ready fact is a causal wake, even with generic debt already
		// owed or the same opaque domain. Coalescing by bool/domain here loses a
		// correction that arrives after dispatch; token events never mint this token.
		const generation =
			typeof event.journal_generation === "string"
				? event.journal_generation
				: undefined;
		state = {
			...state,
			orderNeedsReconcile: true,
			orderWantedGeneration: event.reconcile === true ? undefined : generation,
			orderDemand: event.reconcile === true ? {} : { generation },
		};
		if (event.reconcile === true) return state;
		const next = receiveJournalOrder(
			state,
			{
				journal_generation:
					typeof event.journal_generation === "string"
						? event.journal_generation
						: undefined,
			},
			Array.isArray(event.rows)
				? (event.rows as Array<Record<string, unknown>>)
				: [],
			false,
		);
		const records = withTimeOrder(next.records, NO_OWNER_IDS, next);
		return next === state && records === state.records
			? state
			: { ...next, records, index: withIndex(records) };
	}
	const stateBeforeCalls = state;
	if (message) state = rememberJournalCalls(state, message);
	const journalCallsChanged = state !== stateBeforeCalls;
	/*
	 * The settle-only ask mode (see the option's own doc), bound once per fold
	 * so the compose and start seams below cannot disagree about which fold
	 * they serve — and so a fold that does not carry it reads exactly as today.
	 */
	const queuedAskEngine = options.queuedAskEngine;
	switch (event.type) {
		case "agent_start": {
			const generation = startGeneration ?? state.generation + 1;
			const authority = state.turnAuthority;
			if (!options.seed && authority) {
				state = {
					...state,
					turnAuthority: {
						...authority,
						generationFromSeed: undefined,
						closedGeneration: undefined,
					},
				};
			}
			state = retireToolActionNotices(state);
			/*
			 * A NEW TURN is one of the ways a compaction claim stops. It cannot
			 * overlap a pass — a session running a compaction is not starting a turn
			 * — so a turn starting means any claim still standing was never retired,
			 * and retiring it here is what keeps a lost `compaction_end` from
			 * outliving the pass it described.
			 */
			if (options.seed) {
				return {
					...state,
					generation,
					compacting: false,
					compactingSince: 0,
				};
			}
			// If one or more adjacent non-user trigger receipts (`wake`, `peer`, etc.)
			// already landed at the tail immediately before `agent_start` (common on
			// live `history_delta(wake)` -> `agent_start`), stamp `invocationStart`
			// onto the earliest adjacent trailing trigger right now and clear
			// `pendingInvocationStart`. That way even a >10s LLM think gap before the
			// first tool call never orphans the wake into a prior bar.
			let earliestTriggerIdx = -1;
			for (let idx = state.records.length - 1; idx >= 0; idx -= 1) {
				const tailRec = state.records[idx];
				if (
					isLiveNonUserTriggerRecord(tailRec) &&
					tailRec.ts > 0 &&
					now - tailRec.ts <= LIVE_TRIGGER_ADJACENCY_WINDOW_MS &&
					tailRec.ts <= now + LIVE_TRIGGER_CLOCK_SKEW_MS
				) {
					earliestTriggerIdx = idx;
				} else {
					break;
				}
			}
			if (earliestTriggerIdx !== -1) {
				const target = state.records[earliestTriggerIdx];
				const records =
					target.invocationStart === true
						? state.records
						: state.records.map((rec, idx) =>
								idx === earliestTriggerIdx
									? freezeRecordDeep({ ...rec, invocationStart: true })
									: rec,
							);
				return clearPendingInvocationStart({
					...state,
					records,
					generation,
					compacting: false,
					compactingSince: 0,
				});
			}
			return {
				...state,
				generation,
				compacting: false,
				compactingSince: 0,
				pendingInvocationStart: true,
			};
		}
		case "compaction_start": {
			// The FIRST start of a pass owns the stamp; a replay of it is the same pass
			// and must not move the boundary forward under a row that is already old.
			if (state.compacting) return state;
			return { ...state, compacting: true, compactingSince: now };
		}
		case "agent_end": {
			const generation = Number(event.generation ?? state.generation);
			// A superseded end must not touch newer work, even when a reopen restarts
			// receipt admission from an earlier cursor.
			const authority = state.turnAuthority;
			const endedTurn = turnIdentity(state);
			if (
				!Number.isSafeInteger(generation) ||
				(!authority?.generationFromSeed &&
					state.generation !== 0 &&
					generation !== state.generation) ||
				beforeTurnFrame(incoming, authority?.seen)
			)
				return state;
			// Anything still marked streaming at turn end is settled: the owner
			// sends message_end first, so this only catches an aborted stream.
			let next = state;
			for (const record of state.records) {
				if (
					record.kind === "assistant" &&
					(record.streaming || sameTurn(record.inferredTurnEnd, endedTurn))
				) {
					// If message_end never arrived, only the agent-end's exact row
					// projection can seal a provisional widget. A tombstone or a
					// missing/mismatched projection leaves the same prose-only row.
					const {
						inlineUi: priorInlineUi,
						inferredTurnEnd: _inferred,
						...base
					} = record;
					const inlineUi = readInlineUi(
						inlineUiForRow(event.inline_ui, record.id),
						record.text,
						priorInlineUi,
					);
					/*
					 * The settle stamp rides the same sweep that clears `streaming`: a
					 * record the turn end settles (an aborted stream is the one this arm
					 * exists for) settles at the turn's own end instant, which is what
					 * the span composition reads as `settledAt ?? ts`.
					 */
					next = upsert(next, {
						...base,
						...(inlineUi ? { inlineUi } : {}),
						streaming: false,
						settledAt: now,
						/*
						 * AN ABORTED STREAM HAS NO ASSEMBLED CALLS, so this row is a final
						 * response by the wire's own reading - and the type's absence rule must
						 * not leave it undefined here, because this is the one settle that can
						 * happen without `message_end` (review round 1, C3). The text on screen
						 * is the reader's answer; barring it would be the "minor wake update is
						 * all you see" shape with the handover removed.
						 */
						callsTools: false,
						stopReason: event.aborted ? "aborted" : record.stopReason,
					});
				}
				if (
					record.kind === "tool" &&
					(record.phase !== "done" ||
						sameTurn(record.unconfirmedTurn, endedTurn))
				) {
					/*
					 * A call still RUNNING when the turn ends never reported an outcome. On
					 * an ABORT that is an interrupt, which is its own state; on a clean end
					 * it is a call whose end event was lost, and claiming success for it
					 * would be worse than claiming nothing.
					 *
					 * A row that never STARTED is a different fact, and the turn's verdict
					 * does not decide it: the call was announced, the turn died, and no tool
					 * ever received it. The TUI settles exactly these two states this way —
					 * `_retire_live_tool_cards` retires every live card, and
					 * `ToolCard.mark_interrupted` keeps the `never sent · N composed` record
					 * for a card that was still composing or queued. Without it a clean end
					 * painted a green tick on a call that never ran, and an abort blamed an
					 * interrupt on a call that had not begun. The compose record is the row's
					 * whole account of it: no duration, because nothing measured one.
					 */
					const unstarted =
						record.unconfirmedTurn?.unstarted ?? record.phase !== "running";
					if (!event.aborted && !unstarted) {
						if (record.phase !== "done")
							next = upsert(next, unconfirmedTool(record, endedTurn));
						continue;
					}
					const {
						unconfirmedStart: _start,
						unconfirmedTurn: _turn,
						...base
					} = record;
					next = upsert(next, {
						...base,
						phase: "done",
						// Settled, however it got here: the clock stops even though no
						// `_end` ever arrived to report a duration.
						startedAt: null,
						stopped: true,
						neverSent: record.neverSent || unstarted,
					});
				}
			}
			next = recordTurnEnd(next, generation, incoming, true);
			return clearPendingInvocationStart(retireToolActionNotices(next));
		}
		case "message_start": {
			const messageId = liveMessageId(message);
			if (message === undefined || messageId === null) {
				streamDiagnostics.idlessFrameRefused += 1;
				return state;
			}
			const current = state.records[state.index.get(messageId) ?? -1];
			if (message.role === "user") {
				/*
				 * The live twin of the durable marker arm: a stamped hub delivery
				 * paints as the SAME receipt, under the row's own raw id, so a
				 * hub-vs-human distinction survives the live/replay seam. The
				 * upsert merges in place, keeping the echo's position; the
				 * timestamp discipline below is the user arm's own.
				 */
				const receiptText = messageText(message);
				const hub =
					hubReceiptMarker(message.provider_payload) ??
					operatorLaunchMarker(message.provider_payload, receiptText);
				if (hub) {
					const receipt = hubFields({ ...hub, text: receiptText });
					if (receipt.body.trim()) {
						const keepsHold =
							current?.kind === "user" && current.provisional === true;
						// No `provisional` spread: the hold belongs to a local echo,
						// and a hub delivery is never one. The timestamp rule is kept
						// anyway — a reconnect replays these frames before the page.
						return upsert(state, {
							kind: "custom",
							id: messageId,
							ts: keepsHold ? monotonicStamp(state, now) : now,
							customType: "hub_message",
							text: receipt.envelope,
							attribution: "user",
							...customRow("hub_message", receipt.envelope || receipt.body, {
								...hub,
								text: receiptText,
							}),
							receipt,
							images: extractImages(
								message,
								messageId,
								current?.kind === "custom" || current?.kind === "user"
									? current.images
									: undefined,
							),
						});
					}
				}
				/*
				 * The live half of the harness-chrome suppression (the durable half is in
				 * `durableRecord`, and both are needed — see its note). The message object
				 * has carried `provider_payload` on this path all along; it was simply
				 * unread for this role, which is why the desktop painted a loop's internal
				 * prompt as the user's own words.
				 */
				if (isHarnessInjected(message.provider_payload)) return state;
				/*
				 * The legacy fallback — see `durableRecord`'s note on the same check; the
				 * arms are separate code paths over separate payload shapes, so the
				 * fallback runs on both.
				 */
				const text = messageText(message);
				if (isHarnessChromeText(text)) return state;
				/*
				 * A RESTATING `message_start` FOR A ROW STILL HOLDING ITS PLACE IS NOT
				 * THE OWNER STATING WHERE IT SITS (agent review round 1, F2).
				 *
				 * `local` clears — the owner has the message, and the store's
				 * unknown-outcome arm reads exactly that (`peekLocalEcho` === "owner"
				 * is its delivered test) — but `provisional` stays, and the stamp
				 * stays unchanged: on a reconnect these frames replay BEFORE the
				 * snapshot's page, and letting the swap end the hold is what sorted
				 * the echo above the page's pre-send rows. The durable row still ends
				 * the hold by replacing the record entirely.
				 */
				const keepsHold =
					current?.kind === "user" && current.provisional === true;
				/*
				 * THE FILE THE MESSAGE WAS SENT WITH SURVIVES ITS OWN RESTATEMENT.
				 *
				 * The press paints the row with the document blocks it already uploaded
				 * (`appendPendingUser`), and this frame lands SECOND for the same id. An
				 * upsert replaces the record wholesale, so an arm that rebuilt text and
				 * images only silently deleted the file: the message on screen read as if
				 * nothing had been attached while the model had the document (reproduced
				 * from the operator's own session, 2026-10-24: the echo carried the block,
				 * this frame dropped it, and only a reload - which reads the durable row
				 * through `durableRecord` - painted the card again).
				 *
				 * `previous` is the echo's own list for a restatement, and the frame's own
				 * content for a frame replayed onto an empty transcript (a reconnect, or a
				 * second viewer joining mid-turn): `extractDocuments` prefers the content
				 * when it has document blocks and falls back to `previous` otherwise, so
				 * neither case loses the file and a text-only frame invents none.
				 */
				const documents = extractDocuments(
					message,
					messageId,
					current?.kind === "user" ? current.documents : undefined,
				);
				/* The live half of the `skill` derivation; the durable half is in
				 * `durableRecord`, and both are needed for the same reason the harness
				 * suppression above spells out: they are different arms over different
				 * payload shapes, and a session reopened from a page would otherwise
				 * disagree with the one that painted it live. */
				const skill = skillOf(text);
				const predecessor =
					current?.kind === "user" && current.busyEcho
						? sendPredecessor(state, state.index.get(messageId))
						: undefined;
				return upsert(state, {
					kind: "user",
					id: messageId,
					...(predecessor !== undefined
						? { sourceAdmissionAnchor: predecessor }
						: {}),
					...(current?.kind === "user" && current.journalTs !== undefined
						? { journalTs: current.journalTs }
						: {}),
					// A restatement has no journal instant. Stamping a painted user at
					// receipt moved old messages to the tail on the next bounded merge.
					// Only mint a stamp for a newly observed user, never for the same ID.
					ts:
						current?.kind === "user"
							? current.ts
							: options.seed
								? now
								: monotonicStamp(state, now),
					text,
					images: extractImages(
						message,
						messageId,
						current?.kind === "user" ? current.images : undefined,
					),
					...(documents.length ? { documents } : {}),
					...(keepsHold ? { provisional: true } : {}),
					...(skill ? { skill } : {}),
				});
			}
			if (message.role !== "assistant") return state;
			// A durable row already painted for this id outranks a replayed start.
			if (current) {
				if (!journalCallsChanged || !state.journalMode) return state;
				const ordered = withTimeOrder(state.records, NO_OWNER_IDS, state);
				return ordered === state.records
					? state
					: { ...state, records: ordered, index: withIndex(ordered) };
			}
			return upsert(state, {
				kind: "assistant",
				id: messageId,
				ts: options.seed ? now : monotonicStamp(state, now),
				text: "",
				streaming: true,
				...(incoming ? { frame: incoming } : {}),
				stopReason: null,
				error: false,
			});
		}
		case "message_update": {
			const messageId = liveMessageId(message);
			if (message === undefined || messageId === null) {
				streamDiagnostics.idlessFrameRefused += 1;
				return state;
			}
			const position = state.index.get(messageId);
			const overlay =
				message.role === "assistant"
					? inlineUiForRow(event.inline_ui, messageId)
					: undefined;
			const delta = String(event.delta ?? "");
			const endsProse =
				message.role === "assistant" && event.prose_ended === true;
			// The event's OWN text is the whole text this case may use. The
			// producer assembles `message.content` once, at the END of the call, for
			// a measured memory reason (`harness/loop.py`), so mid-stream the body is
			// empty and reading it would contribute nothing while making the code
			// look like it could rebuild the message from a frame that does not
			// carry one.
			const body = messageText(message);
			if (position === undefined) {
				/*
				 * A row this viewer never saw start, built from the frame's own text.
				 *
				 * WHY THE PREFIX IS UNKNOWN HERE, and why the row says so: the only way
				 * into this branch is an update for an id with nothing painted for it —
				 * a turn joined mid-stream, or a delta that arrived while the row was
				 * not on screen. Either way the message may well have text before this
				 * delta (the producer sends deltas ONLY, so an empty body says nothing
				 * about what came before), and a row that presented the chunk as the
				 * whole answer is what the operator reported as "the message starts
				 * mid-sentence". `truncated: "prefix"` is the honest form of the same paint:
				 * the chunk is shown, and the row states that no text of this message before
				 * this chunk reached this viewer.
				 *
				 * A producer that DOES accumulate is still handled exactly as before:
				 * a non-empty body is the running snapshot, `body + delta` is the
				 * authoritative text so far, and the row is not truncated. That is the
				 * shape the old branch was written against, and it stays correct for
				 * any producer that sends one.
				 */
				const text = body + delta;
				const attested = readInlineUi(overlay, text, undefined, options.seed);
				const inlineUi = attested?.widgets.length ? attested : undefined;
				if (!text && !inlineUi) return state;
				return upsert(
					state,
					{
						kind: "assistant",
						id: messageId,
						ts: now,
						text,
						...(inlineUi ? { inlineUi } : {}),
						streaming: true,
						...(endsProse ? { proseEnded: true } : {}),
						truncated:
							!body && !(options.seed && attested) ? "prefix" : undefined,
						...(incoming ? { frame: incoming } : {}),
						stopReason: null,
						error: false,
					},
					journalCallsChanged,
				);
			}
			const current = state.records[position];
			if (current.kind !== "assistant") return state;
			if (!current.streaming) {
				/*
				 * A delta for a row that is already SETTLED. This is the freeze the
				 * operator reported, and the drop is kept deliberately rather than
				 * re-armed — see the counter below for why the question is answered by
				 * data instead.
				 *
				 * A settled row's text is authoritative for its id: a durable row from
				 * the journal, or `message_end`'s assembled text. Appending a later
				 * delta to it duplicates the tail in every case this condition is
				 * actually reachable in, and the message id space is per-message
				 * (`Message.id` is a fresh uuid4 per provider call) so a re-stream of a
				 * settled id is not a shape the producer emits. The alternative —
				 * re-arming to `streaming: true` — would be right only if such a
				 * re-stream existed, and would be a visible corruption (a repeated
				 * chunk) when a snapshot's page and its seed both name one message
				 * mid-turn, which IS reachable.
				 */
				streamDiagnostics.settledAssistantUpdate += 1;
				return state;
			}
			/*
			 * A FRAME THE ROW HAS ALREADY CONSUMED IS NOT APPLIED AGAIN — the cursor
			 * gate, and the fix for the re-delivery class.
			 *
			 * `frame` travels with every `event` frame and keeps its value across
			 * re-delivery, so a row whose last folded frame is at or past this one
			 * has, by the stream's own accounting, already consumed this fragment:
			 * a receipt replay after a reconnect re-sending a window the viewer
			 * already applied, or a flush from a stream that died interleaved with
			 * its successor's. Appending again is the corruption the operator
			 * photographed as "some chunks are not in the proper overlap/order" — a
			 * chunk landing twice in the text, and a short trailing fragment
			 * re-applied per re-delivery accumulating into a run that was never in
			 * the message.
			 *
			 * The comparison is per-EPOCH because a replaced owner restarts the
			 * numbering; a frame whose epoch differs is a different stream and is
			 * applied. THAT ARM IS DELIBERATE and deliberately uncounted: no
			 * ordering exists between two epochs, so a stale cross-epoch frame
			 * cannot be told from a legitimate restart replay by any fact this
			 * layer holds, and the wire has no path that constructs a stale one
			 * (a reconnect replays under the current receipt epoch, and the
			 * producer refuses a replaced epoch). Ordering across epochs, if
			 * delivery ever changes, belongs at the producer rather than in a
			 * second mechanism here. When no frame is in hand (tests call
			 * `applyEvent` directly) there is nothing to compare and the rules
			 * below decide alone, exactly as before.
			 *
			 * A SEED MAY TIE: its `message_start` and `message_update` share the
			 * snapshot's single cursor. A strictly older snapshot cannot extend
			 * the text or change its activity, even with a longer body.
			 */
			if (beforeTurnFrame(incoming, current.frame, options.seed !== true)) {
				streamDiagnostics.staleUpdateFrameDropped += 1;
				return state;
			}
			// The cursor a row ends this case with: the last folded frame's, never
			// a regression (see `advancedFrame`). Computed once because both
			// branches below stamp it.
			const nextFrame = advancedFrame(current.frame, incoming);
			// A boundary with no new text (an empty delta or a matching full
			// snapshot) has nothing to append or withhold. Preserve text and
			// widgets, but consume its cursor so older text cannot reopen it.
			if (endsProse && (body ? body + delta === current.text : !delta)) {
				const inlineUi = readInlineUi(overlay, current.text, current.inlineUi);
				const { inlineUi: _previousOverlay, ...base } = current;
				return upsert(
					state,
					{
						...base,
						proseEnded: true,
						...(inlineUi ? { inlineUi } : {}),
						...(nextFrame ? { frame: nextFrame } : {}),
					},
					journalCallsChanged,
				);
			}
			// A coalesced boundary wins over its own text. Reconnect can report
			// new prose as a growing body with no delta, or as a delta we must
			// withhold below. Merely restating the same body resumes nothing.
			const newProse = body
				? body.length + delta.length > current.text.length
				: delta.length > 0;
			const proseUpdate =
				endsProse || (current.proseEnded && newProse)
					? { proseEnded: endsProse }
					: undefined;
			if (options.seed === true && !body) {
				// For a marked message the reconnect update carries all projected
				// prose as delta. A validated sidecar whose basis equals that delta
				// is proof of a full snapshot, not a chunk. Never replace a prefix
				// we already saw with a divergent or shorter snapshot.
				const seededInlineUi = readInlineUi(
					overlay,
					delta,
					current.inlineUi,
					true,
				);
				if (seededInlineUi && delta.startsWith(current.text)) {
					return upsert(
						state,
						{
							...current,
							...proseUpdate,
							text: delta,
							// Empty is wire provenance, not a figure or a way to erase an
							// already painted valid figure on an overlapping seed.
							inlineUi: seededInlineUi.widgets.length
								? seededInlineUi
								: current.inlineUi && { ...current.inlineUi, text: delta },
							truncated: undefined,
							...(nextFrame ? { frame: nextFrame } : {}),
						},
						journalCallsChanged,
					);
				}
				/*
				 * A SEEDED DELTA-ONLY frame, against a row already on screen.
				 *
				 * The seed's update is the owner's LATEST delta at the snapshot instant,
				 * and a row that survived (a reconnect that kept its rows, see the
				 * receipt-gap path in `use-canonical-session`) already holds text from
				 * before the gap. Nothing in the frame says WHERE its delta belongs
				 * relative to that text: appending it duplicates the tail when the frame
				 * was one this viewer had already applied (the gap can swallow
				 * heartbeats and tool events while the assistant is between deltas),
				 * and skipping it leaves a hole when it was genuinely lost. Inventing
				 * text is the worse of the two, so the delta is withheld and the row is
				 * marked `truncated: "interrupted"`: what it holds is real, contiguous up to
				 * the gap, and may have a hole where the withheld chunk belonged — which is
				 * what the row's caption claims, NOT a missing prefix, because the row's own
				 * earlier text is on screen under it (design round 1, D2). `message_end`
				 * carries the assembled truth and clears the mark; the live deltas that
				 * follow the snapshot append normally.
				 *
				 * A row with NO text yet cannot duplicate anything, so the seeded delta
				 * is placed: the row was minted by this same seed's `message_start`
				 * (a mint from a delta-only frame is the branch above), and the first
				 * text to reach it is still the seed's own chunk. That row is marked
				 * `"prefix"` rather than `"interrupted"` — it holds nothing before this
				 * chunk, which is the fact its caption states — so the two outcomes of
				 * this branch carry the two claims, and the counter beside them counts the
				 * same divide (`current.text`).
				 *
				 * Only the delta-only shape is special-cased. A frame that carries a body
				 * is a running snapshot of the whole message, so the append path below is
				 * exactly right for it and is left to handle it — seeded or live alike.
				 */
				const text = current.text || delta;
				const inlineUi = readInlineUi(overlay, text, current.inlineUi);
				if (!text && !inlineUi) return state;
				const { inlineUi: _previousOverlay, ...base } = current;
				streamDiagnostics.seededDeltaWithheld += current.text ? 1 : 0;
				return upsert(
					state,
					{
						...base,
						...proseUpdate,
						text,
						...(inlineUi ? { inlineUi } : {}),
						// The seed states the row as of the snapshot, so the snapshot's
						// own cursor is the position this text belongs to — advanced,
						// never regressed (see `advancedFrame`).
						...(nextFrame ? { frame: nextFrame } : {}),
						/*
						 * Which claim depends on the SAME fact the counter reads: a row that already
						 * had text had a chunk withheld from the middle of what it holds, while a
						 * row with none takes this delta as its first text and holds nothing
						 * before it — the join's own state, minted one branch up.
						 */
						truncated: current.text ? "interrupted" : "prefix",
					},
					journalCallsChanged,
				);
			}
			// Append-only contract: each update carries its own delta and the
			// loop only assembles `message.content` at the END of the stream, so
			// mid-stream the body is empty and the delta is all there is. When a
			// producer does send an accumulated body, `body + delta` is the
			// authoritative text and anything not longer than what is painted is
			// an older replay that must not regress the newer paint.
			// No content-based dedupe: "the the" is legitimate text and a
			// repeated single token is the common case in a token stream. The
			// ordering guarantees make it unnecessary: replay before the snapshot
			// folds into scratch state the durable page overrides, and the live
			// seed is applied once, at the snapshot, before any post-snapshot
			// event, so the same delta cannot reach a painted record twice.
			let next: string;
			if (body) {
				next = body + delta;
				if (
					next.length < current.text.length ||
					(next.length === current.text.length &&
						(overlay === undefined || next !== current.text))
				)
					return state;
			} else {
				next = current.text + delta;
			}
			const inlineUi = readInlineUi(overlay, next, current.inlineUi);
			// A widget can complete without a prose delta. Still require the
			// exact basis and the normal cursor/order checks above.
			if (next === current.text && inlineUi === current.inlineUi) {
				if (!journalCallsChanged) return state;
				const ordered = withTimeOrder(state.records, NO_OWNER_IDS, state);
				return ordered === state.records
					? state
					: { ...state, records: ordered, index: withIndex(ordered) };
			}
			const { inlineUi: _previousOverlay, ...base } = current;
			return upsert(
				state,
				{
					...base,
					...proseUpdate,
					text: next,
					...(inlineUi ? { inlineUi } : {}),
					// The frame that carried this text IS the row's new position: a later
					// re-delivery of the same frame (or an interleave from the
					// predecessor stream) is refused by the gate above rather than
					// appended. Without a frame in hand the previous cursor is kept, and
					// it is only ever ADVANCED — a snapshot's older cursor cannot pull
					// the row's position backwards (see `advancedFrame`).
					...(nextFrame ? { frame: nextFrame } : {}),
					/*
					 * A frame with a body supplies the whole running text, so the row stops
					 * being missing anything and the mark goes on the SAME frame that
					 * supplies it (code review round 1, R1-2: keeping it here left the
					 * caption outliving the text it qualifies until `message_end`, which is a
					 * false claim for as long as it lasts). The delta-only frame is the
					 * shipped producer's shape and says nothing about the row's continuity,
					 * so there the mark is carried unchanged.
					 */
					truncated: body ? undefined : current.truncated,
				},
				journalCallsChanged,
			);
		}
		case "message_end": {
			const messageId = liveMessageId(message);
			if (message === undefined) {
				streamDiagnostics.idlessFrameRefused += 1;
				return state;
			}
			if (messageId === null) {
				/*
				 * THE BOUNDED FALLBACK, agreed with the condense/continuity lane
				 * (2026-09-29; re-bounded by the #671 round-1 review, U3): an end
				 * that cannot NAME its record still ends the turn this viewer is
				 * watching — when the state says exactly one thing it CAN end.
				 *
				 * WHY IT EXISTS: refusing every id-less end left a turn whose only end
				 * is id-less streaming for ever — and a turn that never settles never
				 * condenses, while the NEXT user row then reads as a steer and two
				 * turns merge silently. Settling is the one fact an unnamed end can
				 * still deliver.
				 *
				 * WHICH RECORD IT ENDS IS UNKNOWABLE, so the fallback settles only
				 * when EXACTLY ONE open assistant record exists. The first bound
				 * (settle the last-placed open record) guessed between concurrent
				 * streams and could settle the wrong row while stranding the other
				 * (review round 1, U3); two or more is a refusal, counted — no
				 * guessing. Zero is likewise nothing to end. This state is
				 * per-session and nothing on the frame carries a turn id to match on,
				 * so "exactly one" is the whole of the evidence an unnamed end can
				 * be settled against.
				 *
				 * NOTHING of the frame's text is written: the record settles with its
				 * own accumulated text, which is what keeps #671's no-fuse/no-double
				 * contract — two distinct records can still never become one. The
				 * frame's `tool_calls` IS consulted for the completion mark — the
				 * same rule the named path states — so a tool-call-only turn stays
				 * unmarked here too; the record's own `truncated` is kept, since
				 * settling is not the frame's assembled whole and clearing the caveat
				 * would claim a wholeness this path did not verify. The frame's outcome
				 * fields (`stop_reason`/`is_error`) are NOT adopted: an unnamed frame's
				 * outcome cannot be attributed to a record it cannot name.
				 */
				if (message.role !== "assistant") {
					streamDiagnostics.idlessFrameRefused += 1;
					return state;
				}
				let target:
					| Extract<TranscriptRecord, { kind: "assistant" }>
					| undefined;
				for (const candidate of state.records) {
					if (candidate.kind !== "assistant" || !candidate.streaming) continue;
					/*
					 * A second open assistant record makes the target a guess; bail
					 * out so the frame stays a counted refusal. (Checked before the
					 * settle below runs, so nothing is half-applied.)
					 */
					if (target !== undefined) {
						streamDiagnostics.idlessFrameRefused += 1;
						return state;
					}
					target = candidate;
				}
				if (target === undefined) {
					streamDiagnostics.idlessFrameRefused += 1;
					return state;
				}
				const frameToolCalls = Array.isArray(message.tool_calls)
					? message.tool_calls
					: [];
				const settled: TranscriptRecord = {
					...target,
					streaming: false,
					settledAt: target.settledAt ?? now,
					/*
					 * The same final-response fact the named path records: the frame's own
					 * `tool_calls` is the one statement settling can make about it, and the
					 * completion mark above already reads it for the same reason.
					 */
					callsTools: frameToolCalls.length > 0,
					...(target.text || frameToolCalls.length === 0
						? { complete: true }
						: {}),
				};
				return upsert(state, settled, journalCallsChanged);
			}
			if (message.role !== "assistant") return state;
			const position = state.index.get(messageId);
			const text = messageText(message);
			/*
			 * THE SETTLE INSTANT, kept when the row already settled: a replayed
			 * `message_end` (a receipt replay after a reconnect, a flush from a dead
			 * stream) must not restamp a completion — the record is replaced id-for-id,
			 * and the instant it first settled with is the one anything built on it
			 * already reads. A row arriving here settled for the first time stamps
			 * `now`, the viewer clock the span composition shares.
			 */
			const previous =
				position === undefined ? undefined : state.records[position];
			const inlineUi = readInlineUi(
				inlineUiForRow(event.inline_ui, messageId),
				text,
				previous?.kind === "assistant" ? previous.inlineUi : undefined,
			);
			/*
			 * THE SAME COMPLETION MARK THE DURABLE READ GIVES THE SAME FACT.
			 *
			 * The `history` arm marks a text-bearing assistant answer `complete` and
			 * leaves a tool-call-only turn unmarked; a live `message_end` is the very
			 * same fact (this answer is finished) delivered by the other path, so it
			 * carries the very same mark. It is load-bearing beyond bookkeeping:
			 * `canonical-transcript.tsx` renders `data-completion-complete` from it,
			 * and the read receipt's anchor gate asks for exactly that attribute
			 * before it will acknowledge a completion (`use-completion-view.ts`).
			 * Settling without it made a completion that arrived while its
			 * conversation was open unacknowledgeable until some later re-read
			 * replaced the record with a durable one - the operator-visible "cannot
			 * be cleared until you switch away and back" (QA round 1, Q1; measured
			 * in `docs/evidence/chat-sidebar-ack-and-selection/`).
			 */
			const toolCalls = Array.isArray(message.tool_calls)
				? message.tool_calls
				: [];
			const settled: TranscriptRecord = {
				kind: "assistant",
				id: messageId,
				ts: position === undefined ? now : state.records[position].ts,
				text,
				...(inlineUi ? { inlineUi } : {}),
				...(toolCalls.length === 0 &&
					answerPhotos(message, messageId, previous)),
				...(text || inlineUi || toolCalls.length === 0
					? { complete: true }
					: {}),
				streaming: false,
				/**
				 * THE FINAL-RESPONSE FACT, recorded at the one moment the frame states it
				 * (`turn-segments.ts::isFinalResponse` is its only reader). A live row
				 * created by `message_start`/`message_update` cannot know it - the
				 * producer assembles `tool_calls` at the end of the call - so this settle
				 * is where the row learns whether it was narration or a handover.
				 */
				callsTools: toolCalls.length > 0,
				settledAt:
					previous?.kind === "assistant" && previous.settledAt !== undefined
						? previous.settledAt
						: now,
				stopReason: (message.stop_reason as string | null) ?? null,
				error: Boolean(message.is_error),
				/*
				 * THE SETTLED ROW KEEPS ITS WIRE CURSOR, and that is what makes an
				 * older history read unable to rewrite it (`pageRowIsOlderThanLiveRow`).
				 * `frame` used to be described as a streaming-row fact, which was safe
				 * only while a settled row refused later deltas; a settled row is
				 * exactly the one a stale page competes with, so the stamp belongs on
				 * it too, for the same reason and from the same frame.
				 */
				...(incoming ? { frame: incoming } : {}),
			};
			return upsert(state, settled, journalCallsChanged);
		}
		case "history_delta": {
			// Settled rows that were never streamed here: same projection as a
			// durable page, keyed by message id.
			const rows = Array.isArray(event.messages)
				? (event.messages as Record<string, unknown>[])
				: [];
			/*
			 * A row that names no id names no record, and `String(row.id ?? "")`
			 * synthesised exactly the value every id-less row collides on: two such
			 * rows folded onto one record — the second replacing the first, or fusing
			 * with a live row that also stated none — which is #671's class arriving
			 * through the durable door (see `liveMessageId` for the whole rule).
			 * Dropped rather than painted under "", so the frame cannot manufacture a
			 * row the journal does not have; the journal's own entry carries the id
			 * the next read will paint it under.
			 */
			const replace = event.reset === true;
			// A bounded legacy reset is a replacement page: even a hidden entry
			// can be its only paging cursor. Let applyHistoryPage drop those rows
			// from paint while keeping that raw anchor. A merge has no such duty.
			const identified = rows.filter(
				(row) =>
					String(row.id ?? "") !== "" &&
					(replace || !isAgentContextType(row.custom_type)),
			);
			/*
			 * THE DECLARED SOURCE-FACT FAMILY (docs/DESKTOP_API.md "Recovery-delta
			 * source facts"): `journal_generation`, `journal_ordinals`,
			 * `entry_times` may ride a recovery delta ONLY for a subscriber that
			 * declared the complete contract - the bridge strips them for every
			 * other subscriber, live and replay alike ("a non-declaring
			 * subscriber's history_delta frame is byte-identical to the
			 * pre-contract event"). Their PRESENCE is therefore the declaration's
			 * own proof: no wire watcher is needed to trust them, and the state
			 * flag covers the complement case this contract CALLS design - the
			 * omitted family, where a peer conversation's rows settle through the
			 * sweep (lookup facts, then payload bodies) rather than a wrong
			 * display.
			 *
			 * ALL-OR-NOTHING is the sender's promise; the receiver's half is that
			 * a row is admitted ONLY when the family attests it in the ACCEPTED
			 * domain. An unattested row is never upgraded by the claim beside it
			 * ("a partial map under a packet-level claim would over-release rows
			 * the owner never attested"), and a family whose domain is not this
			 * view's is a BOOTSTRAP debt, not a rank: the rows paint (nothing is
			 * lost), but they carry no coordinate, no owner-stamped time and no
			 * verified stamp until the one coalesced authority read installs and
			 * the payload fallback admits them - "records authoritative-bootstrap
			 * demand instead of mixing bodies with old ranks".
			 */
			const familyGeneration =
				typeof event.journal_generation === "string" &&
				event.journal_generation.length > 0
					? event.journal_generation
					: undefined;
			const familyOrdinals =
				event.journal_ordinals &&
				typeof event.journal_ordinals === "object" &&
				!Array.isArray(event.journal_ordinals)
					? (event.journal_ordinals as Record<string, unknown>)
					: undefined;
			const familyTimes =
				event.entry_times &&
				typeof event.entry_times === "object" &&
				!Array.isArray(event.entry_times)
					? (event.entry_times as Record<string, unknown>)
					: undefined;
			const familyAt =
				"journal_generation" in event ||
				"journal_ordinals" in event ||
				"entry_times" in event;
			const peerLane = state.journalPeerSource === true || familyAt;
			const acceptedDomain =
				peerLane &&
				familyGeneration !== undefined &&
				familyGeneration === state.journalGeneration;
			const rowIds = identified
				// Hidden ids in a replacement page are anchors, not owed payloads.
				.filter((row) => !replace || !isAgentContextType(row.custom_type))
				.map((row) => String(row.id ?? ""))
				.filter((id) => id.length > 0 && id.length <= 128);
			const page: DesktopHistoryPage = {
				entries: identified.map((row) => {
					const id = String(row.id ?? "");
					const seq = familyOrdinals?.[id];
					const entryTs = familyTimes?.[id];
					return {
						id,
						/*
						 * Attested rows take the OWNER-STAMPED entry time ("with true
						 * times"); a row outside the entry_times SUBSET - or outside an
						 * accepted family altogether - has no provable time and keeps
						 * the reader's arrival stamp, never a fabricated one.
						 */
						ts:
							acceptedDomain &&
							typeof entryTs === "number" &&
							Number.isFinite(entryTs)
								? entryTs
								: now / 1000,
						type: "message",
						payload: { kind: row.custom_type ? "custom" : "message", ...row },
						...(row.invocation_start === true
							? { invocation_start: true }
							: {}),
						...(acceptedDomain && peerOrdinal(seq) ? { journal_seq: seq } : {}),
					};
				}),
				has_more: state.hasMore,
				cursor_missing: false,
				// Catch-up is another history producer; the same row validator must
				// see its overlay on both the merge and replacement paths.
				inline_ui: event.inline_ui,
				...(acceptedDomain ? { journal_generation: familyGeneration } : {}),
			};
			// `reset` is the producer stating that this replay REPLACES the viewport
			// rather than extending it (`HistoryDeltaEvent.reset`, "a replay-changing
			// generation cannot be appended to the old viewport"). Both the
			// legacy-owner and reset paths in `session/attached.py` use it, even
			// for a bounded window. Merging those rows as a page would paint the
			// replacement transcript at the reader's arrival SECOND — after
			// every row already on screen — which is the ordering defect this module
			// exists to prevent, arriving through a different door. Honouring the
			// flag is the honest reading of the frame and costs one clause; the third
			// producer (the genuine reconnect gap) leaves `reset` false and keeps
			// merging, where the arrival stamp is the gap's own time rather than
			// hours of history mistaken for it.
			//
			// AND THE MERGING CASE MAY NOT LIFT ITS ROWS ABOVE A HELD SEND
			// (operator report, 2026-10-06). `reset` guarded the wrong half: the
			// non-reset delta is exactly "settled rows that were never streamed
			// here", a set FILTERED by what this viewer already saw, so it can
			// carry the answer of the send's own turn while the send's durable
			// row is absent (the send WAS streamed, as a live `message_start`,
			// so the filter excludes it) — and lifting that answer above the
			// held echo is the inversion the report photographed, live-only and
			// healed by a remount. `statedByOwner: false` merges the rows by id
			// but joins the tail block with them; the page that states the send
			// still ends the hold and returns everything to owner instants.
			let next = applyHistoryPage(state, page, {
				replace,
				statedByOwner: replace,
				peerSource: peerLane,
				// An opening send can outlive both the draft and the wait line.
				// message_start acknowledges it, but only history replaces its echo.
				preserveOnReplace: state.openingSendId
					? (record) =>
							record.id === state.openingSendId &&
							record.kind === "user" &&
							!isDurableOwnerRow(record)
					: undefined,
			});
			if (!replace && next.records.length > 0) {
				let liveIds = next.liveRecordIds;
				for (const rec of next.records) {
					if (!state.index.has(rec.id)) {
						liveIds = withLiveRecordId(liveIds, rec.id);
					}
				}
				if (liveIds !== next.liveRecordIds) {
					next = { ...next, liveRecordIds: liveIds };
				}
			}
			// Live `wake` / `peer` / custom trigger rows arrive through non-reset
			// `history_delta` right after `agent_start`: consume `pendingInvocationStart`
			// on the first newly-inserted paintable work/trigger record (or clear it on
			// a new user row) so the receipt stays attached to its own live invocation.
			if (!replace && next.pendingInvocationStart === true) {
				for (let i = 0; i < next.records.length; i += 1) {
					const rec = next.records[i];
					if (state.index.has(rec.id)) continue;
					if (rec.kind === "user") {
						next = clearPendingInvocationStart(next);
						break;
					}
					if (isInvocationStartCandidate(rec)) {
						if (rec.invocationStart !== true) {
							const records = next.records.slice();
							records[i] = freezeRecordDeep({ ...rec, invocationStart: true });
							next = clearPendingInvocationStart({ ...next, records });
						} else {
							next = clearPendingInvocationStart(next);
						}
						break;
					}
				}
			}
			if (peerLane && rowIds.length > 0) {
				if (acceptedDomain) {
					/*
					 * The rows the family did NOT attest stay owed (defensive per-row
					 * check - the sender promises all-or-nothing, and a violation must
					 * not over-release). The attested rows were admitted by the merge
					 * itself and need no help; in particular there is NO supporting
					 * order wake or token in this path - the accepted domain SETTLES
					 * ITS OWN rows.
					 */
					const unattested = rowIds.filter(
						(id) => !peerOrdinal(familyOrdinals?.[id]),
					);
					if (unattested.length > 0) next = owePeerRows(next, unattested);
				} else {
					/*
					 * No accepted domain: the bodies painted (they are real rows, not
					 * lost data) but their text is unattested under the loaded domain,
					 * so every row is body-owed, and a CLAIMED domain is a bootstrap
					 * debt - the authority read installs it, the payload fallback then
					 * admits the bodies under it.
					 */
					next = owePeerRows(next, rowIds);
					if (familyGeneration !== undefined) {
						next = receiveJournalOrder(
							next,
							{
								journal_generation: familyGeneration,
								journal_order_state: "ready",
							},
							[],
							false,
							undefined,
							{ peer: true },
						);
						next = finalizePeerLane(next, true);
					}
				}
			}
			return next;
		}
		case "tool_call_compose": {
			const callId = String(event.tool_call_id ?? "");
			if (!callId) return state;
			/*
			 * IDENTITY PROMOTION FIRST, before anything looks a row up.
			 *
			 * ``supersedes_tool_call_id`` announces that THIS frame carries the real
			 * id of a call previously announced under an index-derived placeholder,
			 * and that the two are the SAME call. A provider that sends a call's
			 * `name` before its `id` makes the loop announce the row as
			 * `compose:{index}` while every start and end carries the real id, so a
			 * client that keys rows by tool_call_id holds TWO records for one call —
			 * and the abandoned one is painted as an interrupted call at turn end, on
			 * a call that succeeded.
			 *
			 * The TUI rekeys its card and the phone moves the row's correlation onto
			 * the real id. This port does the same thing to the record: the row the
			 * announcement left is REKEYED, not closed and reopened, so the call's row
			 * keeps its place in the ledger.
			 */
			const superseded = String(event.supersedes_tool_call_id ?? "");
			const id = `tool:${callId}`;
			const current = state.records[state.index.get(id) ?? -1];
			const placeholder = superseded
				? state.records[state.index.get(`tool:${superseded}`) ?? -1]
				: undefined;
			// The row this call already has, in whichever id space holds it: the real
			// id first, because a frame that already carried it is the tighter
			// statement, then the announcement's placeholder.
			const announced =
				current?.kind === "tool"
					? current
					: placeholder?.kind === "tool"
						? placeholder
						: undefined;
			// A row that has OUTGROWN the announcement is left exactly as it is: a
			// call whose `tool_execution_start` already arrived is history on this
			// frame and present on that row, and relabelling it from a replayed
			// announcement would walk a running call back to `queued` (the phone's
			// `started` guard exists for the same reason).
			const notRun = String(event.not_run_reason ?? "").trim() || null;
			if (
				announced &&
				announced.phase !== "composing" &&
				announced.phase !== "queued" &&
				!(
					notRun &&
					(announced.unconfirmedTurn?.unstarted || announced.neverSent)
				)
			) {
				// The one case where a call could hold two rows: a later frame already
				// arrived under the real id, so the announcement beside it is a stale
				// duplicate and is retired. This is also what makes the promotion
				// idempotent — the announcement repeats on every later frame of the
				// call, and the contract defines the repeat to be harmless.
				return superseded && current?.kind === "tool"
					? supersedesRetire(state, superseded)
					: state;
			}
			/*
			 * The NEVER-RUN ending, and it comes FIRST — the order the TUI's handler
			 * uses, for the same reason: `not_run_reason` is a verdict, and a frame
			 * that carries one also carries `dictation_complete` (the dictation did
			 * end — it ended because nothing would receive the call). Reading the
			 * queued arm first would leave a row saying `queued` on a call that will
			 * never run, which is the lie this terminal state exists to kill.
			 *
			 * The row SETTLES IN PLACE, which is the TUI's `mark_not_run` shape: it
			 * keeps the final `argument_bytes` from THIS frame (the terminal frame is
			 * often the only one a viewer saw, so the size has to be handed over
			 * rather than inherited), takes no clock, and is terminal.
			 */
			/*
			 * The verdict's own class, which is what tells the INTERRUPTED kinds
			 * (`skipped`, `aborted`) from the planning faults. A frame from a core that
			 * predates the field states nothing, and a dictation frame never does - both
			 * read as `null` and keep today's `not-run` reading on the row.
			 */
			const kind = String(event.not_run_kind ?? "").trim() || null;
			/*
			 * THE SETTLE-ONLY ASK (design §3 rows 2/6): while the session's queued
			 * engine is live, an `ask` call gets NO live row while it is being
			 * dictated or waiting to run — the forked clearance check may divert
			 * it, and the design rejects a row that flashed for the gate's whole
			 * duration. Its one row is created at settle (the `tool_execution_end`
			 * arm: the receipt for a raise, nothing for a divert).
			 *
			 * `notRun` IS EXEMPT ON PURPOSE: a compose frame carrying a verdict is
			 * the TERMINAL settle of a call that never ran — no gate ran, a divert
			 * is impossible — and it renders exactly as today. A row that already
			 * exists in either id space (the mode became readable mid-flight)
			 * keeps today's handling — this arm suppresses the MOUNT, and the
			 * settle resolves that row either way; a superseded announcement with
			 * no row behind it is retired rather than kept.
			 */
			if (
				isSettleOnlyAsk(event.tool_name, queuedAskEngine) &&
				!notRun &&
				!announced
			) {
				return superseded ? supersedesRetire(state, superseded) : state;
			}
			// The frame's own final count, except that a zero is left alone: an
			// earlier frame that measured nothing and a frame that carries nothing
			// agree, and a terminal frame with an empty payload must not erase a size
			// a live frame already measured (`mark_not_run`'s rule).
			const statedBytes = Number(event.argument_bytes ?? 0);
			const record: TranscriptRecord = {
				kind: "tool",
				id,
				// Unique monotonic mount identity per live compose row so repeated
				// `compose:{index}` placeholders across steps/turns never collide.
				mountKey: announced?.mountKey ?? mintToolMountKey(),
				// The row's own time survives: it was ANNOUNCED then, and the identity
				// arriving now does not move it — the same reason the TUI carries the
				// card's navigation anchor over when it moves the card's id.
				ts: announced?.ts ?? (options.seed ? now : monotonicStamp(state, now)),
				toolCallId: callId,
				toolName: String(event.tool_name ?? ""),
				intent: nonEmptyIntent(event.intent) ?? announced?.intent ?? null,
				args: null,
				phase: notRun
					? "done"
					: event.dictation_complete === true
						? "queued"
						: "composing",
				argumentBytes:
					statedBytes > 0 ? statedBytes : (announced?.argumentBytes ?? 0),
				output: null,
				isError: false,
				durationS: null,
				// Composing is the model still dictating arguments, which is not part
				// of the call's execution time. The clock starts at `_start`, and a
				// never-run call never gets one: nothing executed, so there is no
				// interval to report and the blank column is the honest reading.
				startedAt: null,
				endedAt: null,
				images: EMPTY_IMAGES,
				added: 0,
				removed: 0,
				// Composing is the model dictating arguments: there is no RESULT yet,
				// so there is no diff. The guards above return early for any row that
				// already settled, so this cannot blank one.
				diff: null,
				diffTruncatedRows: 0,
				diffFull: null,
				stopped: false,
				notRunReason: notRun,
				// The kind rides the verdict and nothing else: no verdict, no class.
				notRunKind: notRun ? kind : null,
				// A verdict is the harness saying the call reached no tool. A call still
				// being dictated, or waiting to run, has not reached one yet either —
				// which is a state rather than a settlement, and `phase` carries it.
				neverSent: notRun !== null,
			};
			// The promotion's own case, when the announcement is the ONLY row this
			// call has: rekey it in place rather than closing it and opening another.
			if (
				superseded &&
				placeholder?.kind === "tool" &&
				current?.kind !== "tool"
			)
				return supersedesRekey(state, superseded, record);
			return upsert(
				superseded && current?.kind === "tool"
					? supersedesRetire(state, superseded)
					: state,
				record,
			);
		}
		case "tool_execution_start": {
			const callId = String(event.tool_call_id ?? "");
			if (!callId) return state;
			const id = `tool:${callId}`;
			const current = state.records[state.index.get(id) ?? -1];
			/*
			 * A row that has ALREADY RUN is not restarted by a replayed start — but a
			 * never-run row is the exception, and it is the one the producer's
			 * terminal frames created: two calls may share an id, and then the loser is
			 * parked with a verdict while the WINNER executes. The TUI's
			 * `begin_running` revives exactly that card, clearing the error text and
			 * the error tint for "a row a never-run verdict settled on one of two
			 * calls sharing an id, whose twin then executed"; this is the same row and
			 * the same reason. A row that really ran keeps its result, which is what
			 * refusing here protects: a replay must not blank a settled row's output.
			 */
			if (
				current &&
				current.kind === "tool" &&
				current.phase === "done" &&
				!current.notRunReason
			)
				return state;
			const args = knownArgs(state, callId, event, current);
			// Remember them for the DURABLE row that will replace this one. The
			// history entry carries the result without the arguments, so without
			// this the row loses its object column the moment it settles onto a
			// page whose assistant row is not in the same page.
			const learned =
				args && !state.argsByCall.has(callId)
					? withStringMapEntry(state.argsByCall, callId, {
							arguments: args,
							// The frame's own start when it states one, so a later replay of
							// this call's settling frame lands where the call really ran rather
							// than where that viewer happened to be looking. No `anchorId`:
							// this instant came off a frame, not a row, so `seededLiftable`
							// reads the entry as unanchored and the settle joins the block
							// while a hold stands.
							anchoredAt: epochMs(event) ?? now,
						})
					: state.argsByCall;
			const seeded =
				learned === state.argsByCall
					? state
					: { ...state, argsByCall: learned };
			/*
			 * THE SETTLE-ONLY ASK, START HALF (design §3 row 6): while the queued
			 * engine is live an ask mounts nothing here — but the args just learned
			 * above STAY learned, so the row the settle creates (a raise's receipt)
			 * still carries its object column. A row that already exists (the mode
			 * became readable mid-flight) keeps today's transition to running: this
			 * arm suppresses the MOUNT; the settle marker still drops the divert.
			 */
			if (isSettleOnlyAsk(event.tool_name, queuedAskEngine) && !current)
				return seeded;
			return upsert(seeded, {
				kind: "tool",
				id,
				...(current?.kind === "tool" && current.mountKey !== undefined
					? { mountKey: current.mountKey }
					: {}),
				ts:
					current?.ts ??
					(options.seed || epochMs(event) !== null
						? now
						: monotonicStamp(state, now)),
				toolCallId: callId,
				toolName: String(event.tool_name ?? ""),
				intent:
					nonEmptyIntent(event.intent) ??
					nonEmptyIntent(args?.i) ??
					(current?.kind === "tool" ? current.intent : null),
				args,
				phase: "running",
				liveGeneration: Math.max(
					options.seedGeneration ?? state.generation,
					current?.kind === "tool" ? (current.liveGeneration ?? 0) : 0,
				),
				// A call that is running has outgrown the announcement, so any never-run
				// verdict on the row it revives is spent (the guard above lets that row
				// through for the two-calls-one-id case, and the twin's execution is the
				// fact that retires the verdict - its kind with it).
				notRunReason: null,
				notRunKind: null,
				neverSent: false,
				argumentBytes: 0,
				output: null,
				isError: false,
				durationS: null,
				// Where the running row's clock counts from, and the ONE field here that
				// may not be the caller's arrival instant: a viewer that ATTACHES to a
				// turn already in flight must resume the age the call really has, not
				// start a fresh zero beside a call that has been running for minutes
				// (the operator report this fixes: "each time I resume it says it's been
				// waiting for 0s regardless of how long").
				//
				// So the FRAME'S OWN stated clock wins, and the chain behind it is the
				// fallback rather than the rule:
				//
				//   - `epochMs(event)` is the producer's `started_at_epoch`, stamped at
				//     execution start. It is the only value in this expression that is a
				//     fact about the CALL rather than about this viewer, which is why it
				//     closes every arrival-stamping path at once — the seed applied
				//     after a snapshot already painted the row, the reconnect replay
				//     folded before that snapshot lands (both hand `applyEvent` a `now`
				//     that is the viewer's own), and an ordinary live frame. The reducer
				//     no longer depends on a caller passing the right value in an
				//     implicit parameter.
				//   - the existing value keeps a replayed `_start` (the reconnect cursor
				//     sends them again) from restarting a clock that is already running,
				//     and keeps the record identical under the equality gate.
				//   - `now` is the last resort, for a frame that states nothing.
				//
				// A stated start can never move a clock BACKWARDS — the producer stamps
				// it at execution start, so it is at or before this instant — and a
				// replay of the SAME frame states the same epoch, so the value stays put
				// rather than advancing on every replay.
				//
				// DELIBERATE ASYMMETRY, stated rather than discovered: a frame with NO
				// `started_at_epoch` (a legacy producer) still falls back to `now`
				// instead of blanking the column the way the TUI refuses to paint a
				// number it cannot justify (`tool_card.py:1437-1441`). That asymmetry
				// is kept here on purpose — this change is about resuming a clock that
				// has a real start, and a stated-nothing frame behaves exactly as it did
				// before. See the PR body for the reviewer's side of that call.
				startedAt:
					epochMs(event) ??
					(current?.kind === "tool" && current.startedAt !== null
						? current.startedAt
						: now),
				// The call has just started, so it has no completion to report yet.
				endedAt: null,
				// A running row has no outcome to report yet. It keeps whatever the
				// composing row held so a rebuild here cannot drop an array the gate
				// is comparing — and the same for a diff, which a replayed `_start`
				// must not be able to erase either.
				images: current?.kind === "tool" ? current.images : EMPTY_IMAGES,
				added: 0,
				removed: 0,
				diff: current?.kind === "tool" ? current.diff : null,
				diffTruncatedRows:
					current?.kind === "tool" ? (current.diffTruncatedRows ?? 0) : 0,
				diffFull: current?.kind === "tool" ? (current.diffFull ?? null) : null,
				// The live progress payload survives a replayed/reviving start: the
				// update frames are self-replacing, but a replay between two of them
				// must not blank what the row already showed (the same rule the diff
				// and images guards above state).
				details: current?.kind === "tool" ? (current.details ?? null) : null,
				stopped: false,
			});
		}
		case "tool_execution_update": {
			const callId = String(event.tool_call_id ?? "");
			if (!callId) return state;
			const id = `tool:${callId}`;
			const current = state.records[state.index.get(id) ?? -1];
			/*
			 * A progress frame with no row to land on says nothing this state keeps:
			 * the start that would have mounted the row has not arrived (or was
			 * evicted), and the frame is self-replacing by contract
			 * (`session/runtime/types.py`: the first frame after unmute carries the
			 * whole accumulated state again), so dropping it here loses a frame the
			 * next one re-states - the same reading every arm above gives a frame
			 * about a call this viewer never met.
			 */
			if (!current || current.kind !== "tool") return state;
			const partial = (event.partial_result ?? {}) as Record<string, unknown>;
			const details =
				current.toolName === "places"
					? preferPlacesToolDetails(partial, current.details)
					: preferProgressDetails(partial.details, current.details);
			if (details === (current.details ?? null)) return state;
			return upsert(state, { ...current, details });
		}
		case "tool_execution_end": {
			const callId = String(event.tool_call_id ?? "");
			if (!callId) return state;
			state = retireToolActionNotices(state, (id) => id === callId);
			const id = `tool:${callId}`;
			const current = state.records[state.index.get(id) ?? -1];
			const result = (event.result ?? {}) as Record<string, unknown>;
			/*
			 * THE DIVERT DROP, LIVE HALF (design §3 row 6). A result carrying the ask
			 * gate's hidden marker never paints: any row some earlier path already
			 * mounted for this call is REMOVED (the mixed-build flash the design
			 * accepts), and nothing is created when none exists. The read is
			 * marker-only and mode-independent — the same one the core's predicates
			 * and the TUI's ended seam use — which is also what keeps a core that
			 * predates the gate bit-for-bit today's behaviour: it never sends one.
			 */
			if (isAskGateDivertDetails(result.details))
				return removeRecord(state, id);
			// See `knownArgs`: the settling frame carries no arguments, and for a
			// viewer that joined a turn in flight it is the ONLY frame it has for
			// every call that finished before it arrived — so the arguments are
			// recovered from whatever does still hold them (the painted row, or the
			// session-wide map the durable assistant rows fill) rather than settling
			// the row with an empty object column.
			const args = knownArgs(state, callId, event, current);
			const resolvedIntent =
				nonEmptyIntent(event.intent) ??
				nonEmptyIntent(args?.i) ??
				(current?.kind === "tool" ? current.intent : null);
			const base =
				current && current.kind === "tool"
					? current
					: {
							kind: "tool" as const,
							id,
							ts:
								options.seed || epochMs(event) !== null
									? now
									: monotonicStamp(state, now),
							toolCallId: callId,
							toolName: String(event.tool_name ?? ""),
							intent: resolvedIntent,
							args: null,
							phase: "done" as const,
							argumentBytes: 0,
							notRunReason: null,
							notRunKind: null,
							neverSent: false,
							output: null,
							isError: false,
							durationS: null,
							startedAt: null,
							endedAt: null,
							images: EMPTY_IMAGES,
							added: 0,
							removed: 0,
							diff: null,
							diffTruncatedRows: 0,
							diffFull: null,
							stopped: false,
						};
			// The row is settled, so this is also the last chance to LEARN the call's
			// arguments: a durable row for the same call id replaces this one when its
			// page arrives, and `applyHistoryPage` backfills that replacement from
			// this map. Guarded exactly like `tool_execution_start`, so a frame that
			// teaches nothing new leaves the map — and therefore the state —
			// identical, which is what the view's memoisation depends on.
			const learned =
				args && !state.argsByCall.has(callId)
					? withStringMapEntry(state.argsByCall, callId, {
							arguments: args,
							// A settling frame is the LAST moment this call is dated: it carries
							// no start, so the arrival instant is all the session will ever know
							// — and it is already in hand here, which is the case this anchor
							// exists for. No `anchorId` for the reason the start arm gives: an
							// instant off a frame is not a row, so the entry reads as
							// unanchored to `seededLiftable`.
							anchoredAt: epochMs(event) ?? now,
						})
					: state.argsByCall;
			const seeded =
				learned === state.argsByCall
					? state
					: { ...state, argsByCall: learned };
			const {
				unconfirmedStart,
				unconfirmedTurn: _turn,
				...resolvedBase
			} = base;
			const measuredStart = base.startedAt ?? unconfirmedStart ?? null;
			const userStoppedAt = options.userStoppedAt ?? null;
			/*
			 * The event's own failure claim, ONE expression shared with the paint
			 * below, so "would this row have painted danger?" is asked in exactly
			 * one place.
			 */
			const claimsFailure = Boolean(event.is_error ?? result.is_error);
			/*
			 * THE END EVENT'S OWN FAULT CLASS. `result.details` is where the runtime's
			 * classifier writes WHY the call ended (`harness/types.py`'s `FAULT_KEY`:
			 * `aborted` when the user stopped the turn, `skipped` when a call was
			 * cancelled before it reported a result, `execution` when the tool really
			 * failed), and this is the wire's own statement - the same marker the durable
			 * row reads, so the live and reloaded projections of one call cannot disagree.
			 * `skipped` and `aborted` settle as INTERRUPTED: `isError` cleared, `stopped`
			 * set, and the duration below kept because the backend measured it.
			 *
			 * WHY BOTH THIS AND `killedByUserStop` BELOW: the client-side stop window
			 * covers the producers whose killing end event carries no marker, and the
			 * rows this viewer never saw the press for; this arm covers the converse - a
			 * viewer that never saw the press at all (a replay, a second window, a fresh
			 * attach), where the wire fact is the only statement that the call was stopped
			 * rather than broken.
			 */
			const interruptedFault = isInterruptedFault(
				(result.details as Record<string, unknown> | undefined)?.__fault,
			);
			/*
			 * WHETHER THE STOP EXPLAINS THIS END - and for every row WITHOUT a clock,
			 * not only one born by this event (the reason is the `isError` field's own
			 * comment below).
			 */
			const killedByUserStop =
				userStoppedAt !== null &&
				(typeof measuredStart === "number"
					? measuredStart <= userStoppedAt
					: claimsFailure);
			return upsert(seeded, {
				/*
				 * KEEP THE PAGE'S CLIPPED MARKER (QA round 2, Q2-1). A row large enough
				 * to clip (over the core's 1.5 MiB row budget) never reaches us whole as a
				 * live end event: the reconnect seed trims it
				 * (`frontend_state._bound_live_events_in_place`) and a live frame over the
				 * 1 MiB wire line is cut or emptied (`runtime/server.py::fit_frame_for_wire`).
				 * Clearing the marker here would paint a trimmed "…" preview, an empty
				 * `content`, or a missing `result` as the complete output - silent
				 * truncation. The marker's own range read is the only route to the full
				 * text, so it survives; the cost is at most a redundant "showing X of Y".
				 */
				...resolvedBase,
				...queuedAskIdentity(
					event.tool_name ?? base.toolName,
					result.details,
					current,
				),
				intent: resolvedIntent,
				args,
				phase: "done",
				// A call that REPORTED a result demonstrably ran, so a never-run verdict
				// on the row cannot outlive it. The two reach the same row only when two
				// calls share one id — the loser parked with a verdict, the winner
				// executing — and the phone clears its own `error` on the start for
				// exactly this reason. Leaving it would paint `never sent · N composed`
				// over a call's real output.
				notRunReason: null,
				notRunKind: null,
				neverSent: false,
				output: messageText(result) || null,
				/*
				 * A CALL THE USER'S OWN STOP KILLED DID NOT FAIL (UX round 2, U7; the
				 * second arm below is that round's U15).
				 *
				 * `Esc` interrupts the turn, the runtime kills the call in flight, and the
				 * process that died reports a genuine error — so the row landed on `error`
				 * and painted `failed` in `danger`: the ledger's loudest ink, blaming the
				 * agent for the user's own decision. Nothing on the wire separates "this
				 * call failed" from "this call was killed by the press three milliseconds
				 * ago", which is why the fact is the client's (`stoppedTurns` in the
				 * sessions store) and why it is consumed HERE rather than at the row's
				 * paint: this is the moment the end event arrives, so it is the one place
				 * where "was this call running when the user pressed stop?" is answerable
				 * from the record alone.
				 *
				 * THE TEST HAS TWO ARMS, AND THE SECOND SPEAKS FOR EVERY ROW WITHOUT A
				 * CLOCK - both shapes that reach it, and both measured in the rigs.
				 *
				 * ARM ONE, `startedAt <= userStoppedAt`, is precise in the direction that
				 * matters: only a call ALREADY RUNNING at the press can be the one the
				 * interrupt killed. A call that settled before the press never comes
				 * through this branch again — its end event was already consumed — so an
				 * honest failure earlier in the same turn keeps its `danger` row, and a
				 * call that started after the press cannot exist because the turn is over.
				 *
				 * ARM TWO ANSWERS THE ROWS ARM ONE HAD TO REFUSE (U15; widened to the
				 * parked call by agent review round 4's Q5, which reconciled the rig's
				 * three failing runs with UX's measurement). Two shapes reach it: the row
				 * this viewer only ever met as it SETTLED — born by the end event itself,
				 * because the start never reached it before the press — and the row it saw
				 * ANNOUNCED but never started, which is what the press actually kills on
				 * this daemon: a `[bash:N]` call PARKS at the approval gate, so no
				 * `tool_execution_start` precedes an `Esc` and the clock test has nothing
				 * to compare. Refusing them — the "a row with no clock is a guess" rule
				 * this comment used to state — is precisely the defect: the same turn then
				 * painted `failed` in danger beside its own Stopped line, blaming the
				 * agent for the user's press, and left the live layer disagreeing with the
				 * durable one, which re-projects `stopped` from the runtime's own
				 * `aborted` fault. The stop fact standing for this session is the only
				 * story that fits a row killed inside the stop window, so it is taken:
				 * between `failed` and `stopped`, "you stopped this" is the reading that
				 * does not accuse the user's own agent. That is a decision about whose
				 * in-principle guess wins (the transcript's "no clock is a guess" rule
				 * yields here), and the accepted cost is its mirror: a failure that
				 * settled BEFORE the press, whose end event only reaches a lagging
				 * viewer afterwards, rides the same window and reads `stopped`. The
				 * window is bounded rather than open — the press's receipt clears the
				 * fact on any answer that is not `interrupted`, and the next turn clears
				 * it again (`chat-page.tsx`) — and the call's real error text stays one
				 * expansion away either way.
				 *
				 * The arm also requires the event's own failure claim: the
				 * accusation it answers exists only when the row would paint danger, so
				 * a row whose event reports SUCCESS keeps that outcome — the stop
				 * fact must not overwrite a result the call demonstrably produced.
				 *
				 * `isError` is CLEARED as well as `stopped` set, because the row's outcome
				 * ladder reads `isError` first (`canonical-transcript.tsx`): leaving it
				 * true would keep the danger row this exists to remove. The output and the
				 * failure detail are untouched — the call's real error text is still one
				 * expansion away, which is what `interrupted` says: the stop is the
				 * verdict, not a cover-up.
				 *
				 * `interruptedFault` is the SECOND reading of the same question (see its own
				 * note above) and needs no client window to have been standing - the wire's
				 * fault marker classifies the row on its own.
				 */
				isError: killedByUserStop || interruptedFault ? false : claimsFailure,
				durationS:
					typeof event.duration_s === "number" ? event.duration_s : null,
				/*
				 * WHEN the call completed, kept for the fold's wall-clock span: the
				 * producer's own start plus its own measured duration, so the span is
				 * built from the producer's clock end to end and a frame replayed to a
				 * late viewer cannot date a completion that never happened then. Null
				 * when the frame states no duration or the row never carried a start —
				 * a stamp nobody measured is exactly the `0s` claim the fold refuses.
				 */
				endedAt:
					typeof event.duration_s === "number" && measuredStart !== null
						? measuredStart + event.duration_s * 1000
						: null,
				// The call ended, so the row stops counting and reports the measured
				// duration instead. Clearing this is what makes the ticking stop.
				startedAt: null,
				// THE live screenshot path. A live event is dumped without
				// `exclude_defaults`, so `result.content` carries `{type: "image",
				// data, mime_type}` with the full base64 — a browser-tool capture is
				// renderable here with no backend round trip at all.
				//
				// An EMPTY extraction never replaces images the record already has,
				// which is the reconnect case rather than a hypothetical. A ~1.4 MB
				// base64 screenshot always blows the per-result budget in
				// `_bound_live_result_in_place` (`frontend_state.py`), and an image
				// block over its share is not emptied but REPLACED by a text
				// placeholder — so the seed for a call whose durable row already
				// resolved its digest carries no image blocks at all. Letting that
				// win would discard a resolvable digest in favour of the one frame
				// that was stripped precisely because it could not carry the bytes,
				// and the screenshot would vanish from a row that had it a moment
				// earlier. `applyHistoryPage`'s coalesce guards the same way at
				// `images: current.images.length ? current.images : record.images`.
				images: preferExisting(
					extractImages(result, id, base.images),
					base.images,
				),
				// The counters ride the same `details` object as the body below, so
				// they take the same guard: a seed end whose `details` the budget
				// stripped keeps the durable counts instead of writing 0/0 over them
				// (see `preferDiffCounts` for the measured sequence).
				...preferDiffCounts(result.details, base),
				// THE live diff path: `tool_execution_end` carries the tool RESULT, so
				// `result.details.diff` is the producer's own line list. Guarded the
				// way the images above are, and for the same measured reason — a
				// reconnect seed whose `details` were stripped by the live-event
				// budget must not blank a body the row already showed.
				diff: preferDiff(diffFromDetails(result.details), base.diff),
				diffTruncatedRows: preferDiffTruncatedRows(
					result.details,
					base.diffTruncatedRows ?? 0,
				),
				diffFull: preferDiffFull(result.details, base.diffFull ?? null),
				// It reported an end, so whatever happened it was not interrupted —
				// UNLESS THE USER STOPPED IT (UX round 2, U7), or the WIRE's own fault
				// marker says the end was an interrupt (`interruptedFault`). The leading
				// `base.stopped` keeps the backend's own verdict on a record this upsert
				// REPLACES; dropping it would turn an abort into a success tick on the way
				// through. `killedByUserStop` is the client-side half and `interruptedFault`
				// the wire's own; `isError` is cleared beside both because the row's
				// outcome ladder reads `isError` first.
				stopped: base.stopped || killedByUserStop || interruptedFault,
				// Same absent-vs-stated guard as the diff above: a seed end whose
				// `details` the live-event budget stripped must not blank a state the
				// durable row already carried.
				delivery: preferDeliveryState(
					result.details,
					base.delivery,
					base.toolName,
				),
				// The live half of the bridge pair (the durable half reads the same
				// helpers): a budget-stripped frame keeps what the row held.
				bridge: preferBridgeFacts(base.toolName, result.details, base.bridge),
				bridgeLabel: preferBridgeLabel(
					base.toolName,
					result.details,
					base.bridgeLabel,
				),
				// The settling frame's canonical progress payload, under the same
				// absent-vs-stated rule as `delivery` beside it: the cancel and
				// unable-to-generate results carry it (the conflict pair included),
				// a success result carries the last live frame's facts forward, and
				// a budget-stripped frame keeps what the row held.
				...toolResultFacts(
					base.toolName,
					result.details,
					base.details,
					claimsFailure || interruptedFault,
					killedByUserStop || interruptedFault ? false : claimsFailure,
				),
			});
		}
		case "supplement_progress": {
			/*
			 * One beat of a turn supplement's life, AFTER the turn's `agent_end`
			 * (turn-supplements memo §2.7/§2.8, lane U-b). Additive on a tolerant
			 * frame: an older daemon never sends it, and one that does sends it only
			 * to a subscriber that declared `supplements=1` (the events route's
			 * query param, sent from main's stream relay).
			 *
			 * The beat mutates the record under `supplement:<anchor>` — the same
			 * record the durable row projects onto — through the contract's
			 * (version, rank) merge, so a replayed beat cannot roll a settled block
			 * backwards, and a late beat (the next turn already started) still lands
			 * on the right answer.
			 */
			const patch = supplementPatchFromEvent(event);
			if (!patch) return state;
			const key = supplementRecordKey(patch.anchor);
			const held = state.records[state.index.get(key) ?? -1];
			const previous = held && held.kind === "supplement" ? held : null;
			const record = mergeSupplement(previous, patch, now);
			if (!record) return state;
			// `upsert` is the identity gate: it returns the same state when the
			// merged record is field-equal to what already stands, so a re-delivered
			// beat costs a comparison rather than a re-render.
			return upsert(state, record);
		}
		case "notice": {
			const callId = userActionCallId(event);
			if (callId !== null) {
				// An end may already have been replayed (or this notice belongs to
				// an older turn). Never revive its instruction on arrival alone.
				if (!runningToolForAction(state, callId)) return state;
				const id = `notice:tool-action:${callId}`; // i18n: ignore internal record-index key; never rendered
				if (state.index.has(id)) return state;
				const userAction = {
					tool_call_id: callId,
					...(typeof event.code === "string" ? { code: event.code } : {}),
					...(event.params &&
					typeof event.params === "object" &&
					!Array.isArray(event.params)
						? { params: event.params as Record<string, unknown> }
						: {}),
				};
				return upsert(
					{
						...state,
						toolActionCalls: new Set([
							...(state.toolActionCalls ?? []),
							callId,
						]),
					},
					{
						kind: "notice",
						id,
						ts: now,
						text: String(event.text),
						level: "info",
						userAction,
					},
				);
			}
			const text = String(event.text ?? "");
			if (!text) return state;
			// Notices carry no id; key by text + generation so a replay of the
			// same notice within the same turn does not duplicate it.
			const id = `notice:${state.generation}:${text}`;
			if (state.index.has(id)) return state;
			return upsert(state, {
				kind: "notice",
				id,
				ts: now,
				text,
				level: (event.kind as "info" | "warning" | "error") ?? "info",
			});
		}
		case "compaction_end": {
			/*
			 * A FIGURE IS PRESENT WHEN THE EVENT CARRIES ONE, including a zero: the
			 * runtime reports both figures as 0 for a pass that failed, and the durable
			 * row it wrote for that pass carries the same 0 — so the live line must
			 * carry it too, or the two projections of one pass disagree about whether
			 * they HAVE a fingerprint and one pass paints two rows (`typeof` rather
			 * than truthiness, matching `durableRecord`; review round 6, R6-1).
			 */
			const before = Number(event.tokens_before ?? 0);
			const after = Number(event.tokens_after ?? 0);
			const ok = Boolean(event.success);
			const failure = ok ? null : compactionOutcome(String(event.detail ?? ""));
			// The event's own figures, which is the sentence the pairing carries onto
			// the durable row — see `compactionSettledLine` for why this one wins and
			// `COMPACTED_LINE` for what a cold reader gets instead.
			const text = failure
				? failure.text
				: before && after
					? compactionSettledLine(before, after)
					: COMPACTED_LINE;
			// Still keyed by the pass, because it is the id a replayed end matches
			// and the id the collapse below recognises as the live projection.
			const id = `compaction:${state.generation}:${before}:${after}`;
			// The pass is over either way — success, refusal or failure — so this is
			// the clear, applied BEFORE the idempotence guard: a replayed end must
			// still retire a claim it has already painted a record for.
			const settled = state.compacting
				? { ...state, compacting: false, compactingSince: 0 }
				: state;
			if (settled.index.has(id)) return settled;
			/*
			 * A FAILURE is painted as a notice rather than as the settled line, so
			 * it can carry the tier the backend derives for it
			 * (`compactionOutcome`): the compaction record has no ink of its own, so
			 * a failed pass read in the same tone as a successful one — the one
			 * state of this feature the design round could not judge and the tone
			 * the deleted dialog did carry (design round 1, D2).
			 */
			if (failure)
				return upsert(settled, {
					kind: "notice",
					id,
					ts: now,
					text,
					copy: failure.copy,
					level: failure.level,
				});
			/*
			 * The collapse runs BEFORE the state is returned, because the durable
			 * row may already be painted: a page read while the pass was still
			 * running carries no settled row, and the row that lands afterwards is
			 * the same event this line is projecting — so one of the two has to go,
			 * and it is the live one that goes (`collapseSettledCompactions` states
			 * the rule; it is idempotent, so running it here and in
			 * `applyHistoryPage` is the same answer twice).
			 */
			return collapseRecords(
				upsert(settled, {
					kind: "compaction",
					id,
					ts: now,
					text,
					before,
				}),
			);
		}
		case "retry_start": {
			const text = `Retrying after an error (attempt ${String(event.attempt ?? "?")})${
				event.fallback_model
					? `, falling back to ${String(event.fallback_model)}`
					: ""
			}`;
			const id = `retry:${state.generation}:${String(event.attempt ?? "")}`;
			if (state.index.has(id)) return state;
			return upsert(state, {
				kind: "notice",
				id,
				ts: now,
				text,
				level: "warning",
			});
		}
		case "subagent_end": {
			// The harness launches internal children (contract verification H1/H2,
			// completion verifier, computer-use workers) with `announce=False`: their
			// result is consumed by the launcher and never enters this conversation,
			// so their completion is not a conversational milestone. The backend
			// marks them `announced: false`; old backends omit the field, which
			// reads as announced and keeps the notice.
			if (event.announced === false) return state;
			const id = `subagent:${String(event.job_id ?? "")}`;
			const status = String(event.status ?? "");
			const text = `${String(event.label ?? "Subagent")} ${status || "finished"}`;
			const current = state.records[state.index.get(id) ?? -1];
			if (current && current.kind === "notice" && current.text === text)
				return state;
			return upsert(state, {
				kind: "notice",
				id,
				ts: current?.ts ?? now,
				text,
				level: status === "failed" ? "error" : "info",
			});
		}
		default:
			return state;
	}
}

/**
 * `started_at_epoch` in epoch ms when the frame states one, else `null`.
 *
 * The producer stamps it where a call actually began (`harness/loop.py`), which
 * is the only wall clock any tool frame carries: `tool_execution_end` has none.
 * `null` rather than a defaulted instant on purpose — the tempting default is
 * the reader's own arrival dressed as the call's start, which is the fabricated
 * zero the whole `started_at_epoch` path exists to refuse.
 *
 * Thin, and deliberately so: the unit and its refusals are the shared helper's
 * (`epochMsFromSeconds`, beside the field declarations that state the unit), and
 * this names the FIELD so the reducer reads as what it is — "the frame's own
 * clock, when the frame has one". That helper is also what the working line's
 * `activity_phase_started_at` reader goes through, so the two surfaces cannot
 * come to disagree about what a stated instant is.
 */
function epochMs(event: LiveEvent): number | null {
	return epochMsFromSeconds(event.started_at_epoch);
}

/** The call id a seeded tool frame names, or `null` for any other frame. */
function seededCallId(event: LiveEvent): string | null {
	if (!event.type.startsWith("tool_")) return null;
	const callId = String(event.tool_call_id ?? "");
	return callId ? callId : null;
}

/**
 * The record id a seeded frame would paint, or `null` when it cannot be
 * attributed without folding it.
 *
 * Mirrors the two id rules `applyEvent` applies — a tool row keys by call id, a
 * message row by the message's own id — because the placement rule below has to
 * ask "would this CREATE a row" BEFORE the frame is folded.
 */
function seededRecordId(event: LiveEvent): string | null {
	const callId = seededCallId(event);
	if (callId) return `tool:${callId}`;
	const message = event.message as { id?: unknown } | undefined;
	return typeof message?.id === "string" && message.id ? message.id : null;
}

/**
 * The epoch ms a seeded row may be placed at, or `null` when the seed makes no
 * statement about WHEN the row happened.
 *
 * Two producers state a time and the backend owns both:
 *
 *   - a `tool_execution_start` carries `started_at_epoch`, so a call still
 *     running is placed at the instant it really began;
 *   - a call the transcript already holds a DURABLE statement about —
 *     `argsByCall`'s `anchoredAt`, the assistant row whose `tool_calls` named
 *     it — dates the settling frame that follows. `tool_execution_end` itself
 *     has no clock field at all, and the start that used to carry one is
 *     DELETED from the seed by the same fold that appends the end
 *     (`frontend_state._fold_live_event`), so when a result is replayed the
 *     durable row that named the call is the only honest anchor left.
 *
 * `null` is a real answer, not a missing value to be defaulted: it says the
 * seed can only claim the row arrived at the viewer now.
 */
function seededClock(event: LiveEvent, state: TranscriptState): number | null {
	const stated = epochMs(event);
	if (stated !== null) return stated;
	const callId = seededCallId(event);
	if (!callId) return null;
	const anchoredAt = state.argsByCall.get(callId)?.anchoredAt;
	// `> 0`, for the reason `epochMs` refuses a non-positive epoch rather than
	// returning one: `applyHistoryPage` anchors a call at its entry's instant, so
	// an entry whose `ts` is missing or zero would anchor every call it names at
	// EPOCH 0 — and a settling frame dated 1970 is not a weak position, it is a
	// fabricated one, sorted to the HEAD of the conversation by `withTimeOrder`
	// the moment it paints. An unusable anchor is no anchor: the frame falls back
	// to the rule a call nothing states gets (refused when the turn is over).
	return typeof anchoredAt === "number" &&
		Number.isFinite(anchoredAt) &&
		anchoredAt > 0
		? anchoredAt
		: null;
}

/**
 * Whether a seeded frame's stated clock may place its row on the owner's side
 * of a held send — the seed's half of the tail block's closure rule.
 *
 * A SEED CAN DATE A ROW AND STILL NOT KNOW WHICH SIDE OF THE SEND IT IS ON.
 * The clock `seededClock` returns is honest about WHEN; it says nothing about
 * the wait, and the two are different questions (operator report, 2026-10-06:
 * a remote mid-turn join rendered the answer above the question). The one seed
 * row that may cross a held send is one anchored to a composing row ALREADY ON
 * SCREEN AT OR BEFORE THE FRONTIER — the journal in front of the send, the
 * seed's share of F1's justification:
 *
 *   - a frame that states its own start (`started_at_epoch`) is a RAW start:
 *     the call it names may be the one the held echo just launched, and its
 *     own instant cannot say which side of the send that is. It is admitted at
 *     that instant and joins the block while the hold stands;
 *   - a settle with no anchor ROW in hand is the same: the `anchoredAt` a
 *     live frame taught is an instant, not a row (`knownArgs` recovers from
 *     frames, and the frames carry no row id), and an instant is exactly what
 *     the block exists to distrust;
 *   - an anchor row the echo itself follows (its position past the frontier)
 *     sits INSIDE the block — it is the composing row of the echo's own turn —
 *     and a settle may not stand on a claim its anchor cannot make.
 *
 * `argsByCall.anchorId` is what makes the third check answerable; it is
 * recorded where the composing row and its calls are both in hand
 * (`applyHistoryPage`'s entry loop). WITH NO HOLD the frontier is `Infinity`
 * and `inTailBlock` is false for every row whatever this returns, so the
 * narrowing is invisible to every seed that lands over a settled transcript —
 * which is what keeps every existing seed path order-identical.
 */
function seededLiftable(event: LiveEvent, state: TranscriptState): boolean {
	// A frame that states its own time is a raw start: no row, no anchor.
	if (epochMs(event) !== null) return false;
	const callId = seededCallId(event);
	if (!callId) return false;
	const anchorId = state.argsByCall.get(callId)?.anchorId;
	if (typeof anchorId !== "string") return false;
	const anchor = state.index.get(anchorId);
	return anchor !== undefined && anchor <= pendingEchoFrontier(state.records);
}

/**
 * Whether a seeded frame states that its call's DICTATION is over.
 *
 * Both terminal compose endings are this: a verdict (`not_run_reason`, the call
 * will never run) and a finished dictation (`dictation_complete`, the call waits
 * to start). Neither is an announcement of something being written right now —
 * which is the only thing a reader's arrival can honestly date — and neither has
 * a start or end event, because the producer deliberately synthesises none (the
 * API server pairs tool records by id, so a synthetic start would claim the tool
 * ran). They are therefore the frames the placement rule below has to tell apart
 * from an ordinary announcement, and the ones a read-back must be sized for.
 */
function finishedDictationFrame(event: LiveEvent): boolean {
	if (event.type !== "tool_call_compose") return false;
	if (
		typeof event.not_run_reason === "string" &&
		event.not_run_reason.trim().length > 0
	)
		return true;
	return event.dictation_complete === true;
}

/**
 * Whether a frame SETTLES a call, which is the one tool frame with no clock.
 *
 * `tool_execution_start` states `started_at_epoch` and a compose frame's two
 * terminal endings are `finishedDictationFrame`'s business; a settled end states
 * neither a time nor `args`, so it can only be placed by something else — the
 * seed entry the runtime stamps with the call's start (new runtimes) or the
 * durable row that named the call (`argsByCall.anchoredAt`). Both are checked
 * before this predicate, which is only reached when the frame would CREATE a row
 * and `seededClock` has already said it states no time: refusing it costs a row
 * until the read-back names it, and painting it costs a row in the wrong place
 * that says nothing ran.
 *
 * A SEPARATE PREDICATE FROM `finishedDictationFrame`, and the placement rule
 * below refuses both for ONE reason: neither class states a time, so the row
 * must wait for a source that does. Two different frame kinds reach it — a
 * settled call and a call whose dictation ended — and a single predicate covering
 * both would have to say what they have in common, which is exactly this
 * sentence rather than a type test.
 */
function settlesACall(event: LiveEvent): boolean {
	return event.type === "tool_execution_end";
}

type FrontendTurn = Pick<
	CanonicalFrontendState,
	| "epoch"
	| "sequence"
	| "generation"
	| "streaming"
	| "activity_started_at"
	| "active_duration_s"
	| "pending_gate"
	| "live_events"
> & { last_turn_outcome?: unknown };

type TurnProjection = {
	sequence: number;
	generation: number;
	duration: number | null | undefined;
	outcome: string | undefined;
};

function frontendReportsIdle(frontend: FrontendTurn): boolean {
	return frontend.streaming === false && frontend.pending_gate == null;
}

export function isStaleTurnOwner(
	state: TranscriptState,
	epoch: string,
	sequence: number,
): boolean {
	const prior = state.turnAuthority;
	return Boolean(
		prior?.retiredOwners?.has(epoch) ||
			(prior?.projection &&
				prior.ownerEpoch === epoch &&
				sequence < prior.projection.sequence),
	);
}

function staleTurnProjection(
	state: TranscriptState,
	frontend: FrontendTurn,
	frame?: DeltaFrame,
): boolean {
	const prior = state.turnAuthority;
	const sameOwner = !prior?.ownerEpoch || prior.ownerEpoch === frontend.epoch;
	return (
		isStaleTurnOwner(state, frontend.epoch, frontend.sequence) ||
		beforeTurnFrame(frame, prior?.seen) ||
		beforeTurnFrame(frame, prior?.closed) ||
		(sameOwner && frontend.generation < state.generation)
	);
}

function recordTurnEnd(
	state: TranscriptState,
	generation: number,
	frame?: DeltaFrame,
	raw = false,
): TranscriptState {
	const prior = state.turnAuthority;
	const closedGeneration = Math.max(
		generation,
		prior?.projection?.generation ?? 0,
	);
	const generationFromSeed = raw ? undefined : prior?.generationFromSeed;
	if (
		prior?.closedGeneration === closedGeneration &&
		state.generation === generation &&
		prior.generationFromSeed === generationFromSeed &&
		!prior.detached &&
		(!frame || beforeTurnFrame(frame, prior.closed, true))
	)
		return state;
	return {
		...state,
		generation,
		turnAuthority: {
			...prior,
			detached: undefined,
			generationFromSeed,
			closed: advancedFrame(prior?.closed, frame),
			closedGeneration,
		},
	};
}

function successorLiveRows(frontend: FrontendTurn): Set<string> {
	const ids = new Set<string>();
	for (const data of frontend.live_events ?? []) {
		const event = data as LiveEvent;
		const id = seededRecordId(event);
		if (id === null) continue;
		if (
			event.type === "tool_execution_end" ||
			event.type === "message_end" ||
			(event.type === "tool_call_compose" && !opensTurnWork(event))
		) {
			ids.delete(id);
		} else if (
			opensTurnWork(event) &&
			event.type !== "tool_execution_update" &&
			event.type !== "tool_execution_user_action"
		) {
			ids.add(id);
		}
	}
	return ids;
}

function withoutLiveClaims(
	state: TranscriptState,
	turn: TurnIdentity,
	successor?: { ids: ReadonlySet<string>; generation: number },
): TranscriptState {
	let changed = false;
	const records = state.records.map((record): TranscriptRecord => {
		if (successor?.ids.has(record.id)) {
			// A raw start may have been folded with the departed owner's generation.
			if (
				record.kind === "tool" &&
				record.phase === "running" &&
				record.liveGeneration !== successor.generation
			) {
				changed = true;
				return freezeRecordDeep({
					...record,
					liveGeneration: successor.generation,
				});
			}
			return record;
		}
		if (record.kind === "tool" && record.phase !== "done") {
			changed = true;
			return freezeRecordDeep(unconfirmedTool(record, turn));
		}
		if (record.kind === "assistant" && record.streaming) {
			// No outcome, assembled text or widget receipt was delivered for this row.
			changed = true;
			const { inlineUi: _provisional, ...base } = record;
			return freezeRecordDeep({
				...base,
				streaming: false,
				truncated: record.truncated ?? "interrupted",
				inferredTurnEnd: turn,
			});
		}
		return record;
	});
	// Only values changed; neither a row id nor its position moved.
	return changed ? { ...state, records } : state;
}

/** A detached view paints neutral receipts; the actual fold can still resume. */
export function transcriptForPaint(state: TranscriptState): TranscriptState {
	if (!state.turnAuthority?.detached) return state;
	const neutral = withoutLiveClaims(state, turnIdentity(state));
	return neutral.compacting
		? { ...neutral, compacting: false, compactingSince: 0 }
		: neutral;
}

/** Read only an accepted warm owner projection, never a cold/attaching stand-in. */
function observeFrontendTurn(
	state: TranscriptState,
	frontend: FrontendTurn,
	frame?: DeltaFrame,
	resync = false,
): TranscriptState {
	if (
		!frontend.epoch ||
		!Number.isSafeInteger(frontend.generation) ||
		frontend.generation < 0 ||
		staleTurnProjection(state, frontend, frame)
	)
		return state;
	const prior = state.turnAuthority;
	const ownerChanged = Boolean(
		prior?.ownerEpoch && prior.ownerEpoch !== frontend.epoch,
	);
	const previous = ownerChanged ? undefined : prior?.projection;
	const projection: TurnProjection = {
		sequence: frontend.sequence,
		generation: frontend.generation,
		duration: frontend.active_duration_s,
		outcome:
			typeof frontend.last_turn_outcome === "string"
				? frontend.last_turn_outcome
				: undefined,
	};
	const advanced = !previous || projection.sequence > previous.sequence;
	const idle = frontendReportsIdle(frontend);
	// A physical pass can publish false/null while the same logical turn is
	// between calls. Only its emitted end increases banked work or changes the
	// prior outcome. Compare in the same owner AND generation: a new run carries
	// the old outcome, and a new owner can load a different banked total.
	const ended =
		idle &&
		advanced &&
		previous?.generation === projection.generation &&
		((typeof previous.duration === "number" &&
			Number.isFinite(previous.duration) &&
			typeof projection.duration === "number" &&
			Number.isFinite(projection.duration) &&
			projection.duration > previous.duration) ||
			(previous.outcome !== undefined &&
				previous.outcome !== projection.outcome &&
				(projection.outcome === "completed" ||
					projection.outcome === "aborted" ||
					projection.outcome === "error")));
	if (ownerChanged && prior?.ownerEpoch) {
		// A retained attach can relay the successor's raw starts before publishing
		// its full state. Only that accepted live seed can vouch for a row across
		// the sweep; generation numbers from the two owners are unrelated.
		const successor =
			resync && frontend.streaming === true
				? { ids: successorLiveRows(frontend), generation: frontend.generation }
				: undefined;
		const neutral = retireToolActionNotices(
			withoutLiveClaims(state, turnIdentity(state), successor),
		);
		return clearPendingInvocationStart({
			...neutral,
			generation: 0,
			compacting: false,
			compactingSince: 0,
			turnAuthority: {
				ownerEpoch: frontend.epoch,
				retiredOwners: new Set([
					...(prior.retiredOwners ?? []),
					prior.ownerEpoch,
				]),
				projection,
				seen: frame,
				closed: advancedFrame(prior.closed, frame),
			},
		});
	}
	let detached = prior?.detached;
	if (
		resync &&
		idle &&
		frontend.activity_started_at === null &&
		prior?.closedGeneration === undefined
	) {
		// After a full resync, a parked/idle clock can no longer vouch for a
		// running badge. Do NOT settle rows or consume the invocation marker.
		if (
			!detached ||
			(frame && (detached === true || !beforeTurnFrame(frame, detached, true)))
		)
			detached = frame ?? true;
	} else if (
		(frontend.streaming === true || frontend.pending_gate != null) &&
		advanced
	) {
		detached = undefined;
	}
	if (
		!ended &&
		prior?.ownerEpoch === frontend.epoch &&
		detached === prior.detached &&
		previous?.sequence === projection.sequence &&
		previous?.generation === projection.generation &&
		previous?.duration === projection.duration &&
		previous?.outcome === projection.outcome
	)
		return state;
	const next: TranscriptState = {
		...state,
		turnAuthority: {
			...prior,
			ownerEpoch: frontend.epoch,
			detached,
			projection,
		},
	};
	if (ended) {
		const generation = state.generation || frontend.generation;
		const turn = { generation, ownerEpoch: frontend.epoch };
		return clearPendingInvocationStart(
			retireToolActionNotices(
				recordTurnEnd(withoutLiveClaims(next, turn), generation, frame),
			),
		);
	}
	return detached && !prior?.detached ? retireToolActionNotices(next) : next;
}

/**
 * Seed the in-flight turn from a snapshot's `live_events`. Called after the
 * snapshot's history page has been applied so durable rows win.
 *
 * A SEEDED ROW MAY ONLY CLAIM A POSITION IT CAN JUSTIFY. The seed is defined by
 * the runtime as the bounded in-flight turn "a frontend that joins mid-turn
 * would otherwise miss", and this function is where that list becomes painted
 * rows — so this is where the claim gets checked:
 *
 *   - the list is capped at 100 SETTLED CALLS per turn
 *     (`frontend_state.LIVE_EVENT_END_ROWS_MAX`) while a single turn can run for
 *     hours (this harness's own sessions spend hours inside `wait`, and one such
 *     turn's 100 ends reached back past the 100-row page the snapshot carried);
 *     so the seed can name rows OLDER than the conversation's last row;
 *   - `live_events` is an in-flight projection, and modern owners clear it
 *     at both `agent_end` and idle refresh. A retained payload from an older
 *     producer can still contain stale starts/updates. An idle owner can carry
 *     a real verdict for history, but cannot vouch for a running row.
 *
 * Placement therefore follows the frame's own clock where one exists, and a
 * frame that would CREATE a row and states no time is refused outright when no
 * turn is in flight: its only remaining time is the viewer's arrival, and
 * appending it paints `wait`/`hub`/`task` rows from hours earlier under a
 * conversation whose last message is the one the reader expects to be last. AND
 * A FRAME THAT SETTLES A CALL IS REFUSED EVEN WITH A TURN IN FLIGHT, for the
 * same reason the dictation rule below gives: the in-flight exemption is a claim
 * about WORK, not about time, and a call that has ENDED is not work waiting for
 * the reader. Its position belongs to the durable record — the assistant row that
 * named it dates it (`argsByCall.anchoredAt`), or the runtime states when it
 * began on the retained end — and `tool_execution_end` carries neither a clock
 * nor `args`, so with neither in hand there is nothing left but the arrival,
 * which is the fabricated position this rule exists to refuse. Appending it is
 * exactly the report this closes: opening a session while its turn runs painted
 * the OPENING turn's eight `bash` calls, an hour and several completed turns
 * earlier, under the running call, each row showing its output's first line where
 * the command belongs — the seed reaches that far back for the reason above, so
 * the injected set is a rolling window over every turn the run has taken, not
 * over this one. A frame whose record is ALREADY painted is folded onto it
 * whatever the clock, because that settles a card the reader can see without
 * moving any row — so a viewer that PAINTED the seed live (the mid-turn join this
 * seed exists for) and then lost the transport keeps those rows where they were
 * painted; the guarantee here is about a frame that would create a row, not about
 * one that finds its row on screen.
 *
 * Refusing loses nothing, but it does not return everything at once: every row
 * such a seed names is durable on the backend and the client fires a read sized
 * for exactly these unlabelled calls (`reconcileLimit`), and that read is ONE
 * tail read — bounded, so a very long turn reaches deeper than it does. Measured
 * on the session this rule was written for (`f91fbda61750`, `reconcileLimit(67)
 * = 234` entries): the read spans journal lines 1244-1477 and therefore brings
 * back the naming rows of 43 of the 67 refused calls (QA, counting only the 62
 * it could locate, measured 41 of 62), while the older ones — an 8-hour turn's
 * earliest work — come back only through the reader's own `load older`. They are
 * not lost (the page stays `has_more`), but this does not promise them at once.
 *
 * AND A FRAME WHOSE DICTATION IS OVER IS REFUSED EVEN WITH A TURN IN FLIGHT,
 * because the in-flight exemption above is a claim about WORK, not about time. A
 * live clockless announcement is admitted mid-turn because it describes a call
 * being dictated RIGHT NOW: the viewer's arrival is a wrong number but a true
 * ordering, and the alternative is a mid-turn join that shows nothing at all.
 * Both settled-dictation endings say the opposite — the model has stopped writing
 * this call, so what happens next (a wait behind a sibling's execution group, a
 * start elsewhere in the batch, or nothing at all) is not at the reader's
 * arrival — and the reported abnormality is exactly what dating them there
 * produced: one `wait` turn's four never-run calls rode the persisted seed into
 * every conversation switch as live `composing` rows stuck for the whole
 * multi-hour wait. The call's durable row is the authority and the client paints
 * it IN PLACE when the durable read reaches it — with the record's own time,
 * which is the one thing these frames cannot state; that is why a refused frame's
 * call id is also named by `seedCallsMissingLabels`, so the read is sized to
 * reach it. The read is a bounded tail read, so a call older than its bound
 * returns through the reader's own `load older` rather than at once. Refusing
 * here and refusing when no turn is in flight are one rule with one reason — the
 * frame states no time, so the row must wait for a source that does — and the
 * settled call above is the third case of that same rule, which is why both
 * predicates sit in one `else if` clause. A frame
 * whose record is ALREADY painted is still folded, whatever the clock and
 * whatever it says: that settles a row the reader can see without moving any row,
 * and it is the path that paints a verdict on the row its own announcement left
 * on screen.
 */
export function applyLiveSeed(
	state: TranscriptState,
	frontend: CanonicalFrontendState,
	now = Date.now(),
	/**
	 * The snapshot frame's own cursor, when the caller has one. Every event the
	 * seed folds is applied AT that position: the seed states the turn as of the
	 * snapshot, so a row it mints or extends has, by construction, consumed the
	 * stream up to here — which is what lets a later receipt-replay frame with an
	 * older cursor be refused rather than appended (see `message_update`'s
	 * cursor gate).
	 */
	origin: DeltaFrame | null = null,
	{ ownerAuthority = true } = {},
): TranscriptState {
	const frame = origin ?? undefined;
	if (ownerAuthority && staleTurnProjection(state, frontend, frame))
		return state;
	const prior = state.turnAuthority;
	const ownerChanged =
		ownerAuthority &&
		Boolean(
			prior?.ownerEpoch &&
				frontend.epoch &&
				prior.ownerEpoch !== frontend.epoch,
		);
	const idle =
		ownerAuthority &&
		frontendReportsIdle(frontend) &&
		frontend.activity_started_at === null;
	const closedTurn =
		ownerAuthority &&
		!ownerChanged &&
		(beforeTurnFrame(frame, prior?.closed, true) ||
			(prior?.closedGeneration !== undefined &&
				frontend.generation <= prior.closedGeneration));
	let next = ownerAuthority
		? observeFrontendTurn(state, frontend, frame, true)
		: state;
	// If the owner projection was refused, its seed cannot fold under the old owner.
	if (ownerChanged && next === state) return state;
	const currentActionSeed =
		ownerChanged || frontend.generation >= state.generation;
	const inFlight =
		frontend.streaming === true && !closedTurn && !next.turnAuthority?.detached;
	if (
		inFlight &&
		ownerAuthority &&
		(next.generation === 0 ||
			next.turnAuthority?.closedGeneration !== undefined)
	) {
		next = {
			...next,
			generation: frontend.generation,
			turnAuthority: {
				...next.turnAuthority,
				closedGeneration: undefined,
				generationFromSeed: true,
			},
		};
	}
	// Reopen uses the owner's pending start + notice, not a cached instruction.
	// An older snapshot cannot withdraw or reassert a newer turn's notice.
	if (currentActionSeed) next = retireToolActionNotices(next);
	/*
	 * A compaction claim is not CARRIED across a seed, and this is the "a
	 * reconnect must not resurrect a claim" half of its reconciliation.
	 *
	 * The seed is the authoritative statement of which live facts are still true
	 * for this viewer, and the claim is a live-only fact like any other, so the
	 * seed retires it and the loop below re-asserts it only from an event the seed
	 * actually carries. REVIEW ROUND 1 (R4) asked which that is, and the answer
	 * is NONE TODAY, checked rather than assumed:
	 * `frontend_state.py::_fold_live_event` folds exactly the agent/message/tool
	 * kinds into `live_events` — every other kind leaves the list untouched — so a
	 * `compaction_start` is not in the seed, and a reconnect during a pass drops
	 * the rung while the pass keeps running. That is the SAFE direction, and it is
	 * worth stating rather than implying a replay that does not exist: the rung
	 * names work nobody can vouch for otherwise, and the pass's own end still
	 * paints its line when it arrives. Nothing here depends on the replay; the
	 * loop keeps it so a seed that ever does carry the event lands correctly.
	 */
	if (next.compacting)
		next = { ...next, compacting: false, compactingSince: 0 };
	if (inFlight && !prior?.detached) next = clearPendingInvocationStart(next);
	/*
	 * The settle-only mode, read from the SAME frontend this seed folds — the
	 * snapshot is where a viewer learns whether the owner runs the queued
	 * engine (`queuedAskEngineLive`), and the seed's frames then obey exactly
	 * the rules the live stream does: a composing ask mounts nothing, a marked
	 * end is dropped, a verdict frame paints.
	 */
	const queuedEngine = queuedAskEngineLive(frontend);
	/* A row was placed at a time the seed itself stated, so order by time. */
	let placed = false;
	const statedIds = new Set<string>();
	const seedStarts = new Set<string>();
	for (const data of frontend.live_events ?? []) {
		const event = data as LiveEvent;
		if (
			(idle ||
				closedTurn ||
				next.turnAuthority?.detached ||
				(!inFlight && next.turnAuthority?.closedGeneration !== undefined)) &&
			opensTurnWork(event)
		)
			continue;
		const actionCall = userActionCallId(event);
		if (
			actionCall !== null &&
			(!inFlight || !currentActionSeed || !seedStarts.has(actionCall))
		)
			continue;
		let clock = now;
		const id = seededRecordId(event);
		const current =
			id === null ? undefined : next.records[next.index.get(id) ?? -1];
		// A rollover seed can prove activity, not undo a receipt already on screen
		// (even the raw-start exception for a never-run tool is not seed evidence).
		if (
			ownerChanged &&
			opensTurnWork(event) &&
			((current?.kind === "tool" && current.phase === "done") ||
				(current?.kind === "assistant" && !current.streaming))
		)
			continue;
		if (id !== null && !current) {
			const stated = seededClock(event, next);
			if (stated !== null) {
				clock = stated;
				placed = true;
				// A stated clock is not a licence: only a row anchored to an
				// on-screen pre-echo row may cross a held send (see
				// `seededLiftable`).
				if (seededLiftable(event, next)) statedIds.add(id);
			} else if (
				settlesACall(event) ||
				finishedDictationFrame(event) ||
				!inFlight
			) {
				// No time on the frame, so the only instant left is this viewer's
				// arrival: refuse it rather than paint a row at a moment that belongs to
				// the reader. The doctrine above has every reason — the turn is over, or
				// the frame says the dictation finished, which means the call's execution
				// (queued, running elsewhere, or never) is not happening here.
				continue;
			}
		}
		// `seed: true` is what tells `message_update` that this delta is a REPLAY of a
		// window this viewer may have painted already, so a row with text of its own
		// keeps it rather than having an unplaceable chunk appended (see that case).
		// The snapshot's cursor rides along so a row the seed touches records the
		// position its text belongs to.
		next = applyEvent(next, event, clock, {
			seed: true,
			seedGeneration: next.generation || frontend.generation,
			queuedAskEngine: queuedEngine,
			...(origin ? { frame: origin } : {}),
		});
		if (
			event.type === "tool_execution_start" &&
			typeof event.tool_call_id === "string"
		) {
			seedStarts.add(event.tool_call_id);
		}
	}
	if (!placed) return next;
	// The rows this seed may place on the owner's side of a held send: only
	// those with an on-screen pre-echo anchor (`seededLiftable`); the rest keep
	// the block's arrival order until a page states them. A provisional row's
	// own durable row is still what ends its hold.
	const records = withTimeOrder(next.records, statedIds, next);
	return { ...next, records, index: withIndex(records) };
}

/** Warm full updates and replacements seed a successor just like a snapshot. */
export function applyFrontendTurn(
	state: TranscriptState,
	frontend: CanonicalFrontendState,
	now: number,
	frame: DeltaFrame,
	resync: boolean,
): TranscriptState {
	const owner = state.turnAuthority?.ownerEpoch;
	return resync &&
		frontend.streaming === true &&
		owner &&
		frontend.epoch &&
		owner !== frontend.epoch
		? applyLiveSeed(state, frontend, now, frame)
		: observeFrontendTurn(state, frontend, frame, resync);
}

/**
 * Seed-settled calls whose painted row cannot say what ran.
 *
 * WHAT IT TAKES TO LABEL ONE: the arguments live on the paired assistant row's
 * `tool_calls`, in the durable transcript. `knownArgs` recovers them from
 * whatever the transcript already holds; this names the calls it cannot, which
 * is the set a caller can still close by reading further back into history —
 * and the set it should pay a page for, since an unlabelled row renders nothing
 * but its output.
 *
 * `labelled` is every call id the transcript IN HAND can already answer for:
 * the session-wide `argsByCall` map (filled by live starts and by every durable
 * assistant row seen so far) plus whatever page is arriving with the seed. It
 * is passed in rather than read off a `TranscriptState` because the caller
 * decides the page and the seed together, and the state it must measure against
 * is the one BEFORE that page is applied — not one this module can see.
 *
 * WHY THE CALLER SIZES ITS PAGE FROM THIS rather than using a constant: the
 * seed retains at most `LIVE_EVENT_END_ROWS_MAX` (100) settled calls, each of
 * which costs about three durable entries (its assistant row, its result and the
 * round's `session_spend.v1` row — measured, see `RECONCILE_ENTRIES_PER_CALL`),
 * so `reconcileLimit` below turns this list into a tail that usually reaches
 * every one of them in one request, and the hook's walk pages further back for
 * the rest — paying for the ACTUAL gap beats both a fixed deeper page on every
 * join and leaving the rows labelled with nothing but their output.
 *
 * Oldest first, deduplicated, and only ids the seed actually settled: a call
 * still running has its start, which carries its own arguments.
 *
 * AND SO ARE THE CALLS A SETTLED-DICTATION FRAME NAMES. A compose frame whose
 * dictation is over (`finishedDictationFrame`) is the ONE announcement of a call
 * that has no start and no end — and, after the placement rule above, no seeded
 * row either: its durable row is the authority and the row must come from a
 * read. Leaving those ids out of this list made that promise half true: the
 * durable page the caller sizes from this list would not reach them at all, so a
 * never-run verdict vanished from the ledger and a queued call appeared only
 * when its start finally arrived. Naming them costs a page the caller was going
 * to read anyway, and a call whose row cannot be found spends its own bounded
 * attempts and is dropped like any other (`labelGapCandidates`).
 */
/**
 * When each call the seed settled first RAN, in epoch ms, by call id.
 *
 * THE WALK'S ONE HONEST FLOOR, and the reason it exists: a page whose OLDEST row
 * predates an unlabelled call's own start cannot still be missing that call's
 * assistant row — where its arguments live — whatever else the journal holds. That
 * is a fact about one call rather than about the turn it sits in, which is what
 * the turn-boundary rule (`pageOpensTurn`) is: on a journal that is ONE long turn
 * there is no boundary row to meet, and a call nothing can label then cost the
 * whole journal on every open (round 2, QA Q1 / reviewer R1: 4 requests and 409
 * rows where `origin/main` reads one page).
 *
 * WHY THE DIRECTION WORKS, corrected by round 3's R9. A tool's assistant row and
 * its result row are written TOGETHER, at the end of the round they belong to:
 * over 417,999 real pairs the result's `ts` minus the assistant's is a median of
 * 13.1 µs apart — 17.2 µs across the 25,707 calls that ran longer than a minute —
 * and NEVER negative. So an assistant row sits at or after its call's own start,
 * however long the call ran, which is the one direction this floor needs: a page
 * older than the start by more than the slack has already passed the row. (The
 * earlier comment here said the row was written "at or within a second of" the
 * start, which reads as if the row could come first.) The residual 1.369 s worst
 * case in the paragraph below is the derivation's own slop — `duration_s` measured
 * from a clock a hair later than the row's write — not the writer's ordering.
 *
 * MEASURED, NOT ASSUMED. Over 418,566 real assistant/result pairs across 3,000
 * journals in `~/.local-operator/sessions` (the assistant row's `ts` minus the
 * call's own start, `ts - provider_payload.duration_s`), the assistant row is
 * never more than 1.369 s EARLIER than the start it belongs to and only ONE pair
 * in the whole set is below -1 s; the median is 0.541 s LATER, because a row is
 * written as its round is recorded rather than when the tool begins.
 * `RECONCILE_START_SLACK_MS` is five seconds against that 1.369 s, and being
 * wrong costs one page (the row falls back to its stand-in, exactly as it does on
 * `origin/main`) rather than a wrong label.
 *
 * The unit conversion is the shared `epochMsFromSeconds` — the same helper the
 * frame's own `started_at_epoch` reader uses — so the two sides cannot disagree
 * about what a stated instant is.
 */
export function seedCallStarts(
	liveEvents: readonly Record<string, unknown>[] | null | undefined,
): Map<string, number> {
	const starts = new Map<string, number>();
	for (const event of liveEvents ?? []) {
		if (!event) continue;
		const frame = event as LiveEvent;
		if (!settlesACall(frame) && !finishedDictationFrame(frame)) continue;
		const callId = String(frame.tool_call_id ?? "");
		if (!callId) continue;
		const at = epochMs(frame);
		if (at !== null) starts.set(callId, at);
	}
	return starts;
}

/**
 * The calls whose frame says they are still WAITING: a compose with no reason.
 *
 * The ONE startless kind that does not refuse the floor, and the exception is the
 * whole point (round 6, R16). A `tool_call_compose` with no `not_run_reason` is a
 * call still at a gate: the backend keeps it in the seed until its own
 * `tool_execution_start` replaces it, its assistant row is written when the round
 * closes, so NO page can name it yet — refusing the floor for it buys pages that
 * cannot end the walk (round 4's R11 measured 1 read of 325 rows becoming 2 of 429,
 * and 1 of 331 becoming 3 of 500 on the row cap).
 *
 * Every OTHER startless call does refuse the floor, which is what R16 corrected:
 * round 5's rule let only a compose that STATES a verdict block it, so a settled
 * `tool_execution_end` carrying no clock — what a producer older than v0.57.0
 * sends, or a viewer that joined after the call started sees — was skipped. That
 * call DID run and a page can label it, and leaving the floor on cost it its label.
 * The cost is stated the way it was measured, because the two heads are easy to
 * swap: `7b5ee49d` (round 5) reads 2 pages / 217 rows and leaves the call
 * unlabelled, while ITS predecessor `f1ef98c4c` reads 3 / 324 and labels it — the
 * 3-read figure belongs to the head BEFORE the regression, not to the one that
 * introduced it (round 7, R19).
 */
export function seedWaitingComposes(
	liveEvents: readonly Record<string, unknown>[] | null | undefined,
): Set<string> {
	const waiting = new Set<string>();
	for (const event of liveEvents ?? []) {
		if (!event) continue;
		const frame = event as LiveEvent;
		if (frame.type !== "tool_call_compose") continue;
		const reason = frame.not_run_reason;
		if (typeof reason === "string" && reason.trim().length > 0) continue;
		const callId = String(frame.tool_call_id ?? "");
		if (callId) waiting.add(callId);
	}
	return waiting;
}

/**
 * How much earlier than a call's own start an assistant row may be journaled.
 *
 * Five seconds against a measured worst case of 1.369 s over 418,566 real pairs
 * (see `seedCallStarts`, which states the sample and the direction). Generous on
 * purpose: a wrongly early stop costs the page a row's label and nothing else,
 * while a wrongly late one pays the journal.
 */
export const RECONCILE_START_SLACK_MS = 5_000;

/**
 * When each orphan's own result row was journaled, in epoch ms, by call id.
 *
 * THE FLOOR'S SECOND KIND OF INSTANT, and the shape round 3's R6a measured. An
 * orphan is a call nothing ever named, found because a page's boundary fell between
 * an assistant row and its own result (`pageOrphanResults`) — so its assistant row
 * is the row immediately ABOVE that result, and the result's own `ts` is the
 * instant that stands in for the call's start: the page that holds the result row
 * holds the assistant row with it, and a page whose oldest row predates the result
 * by more than the slack cannot be that page.
 *
 * Without it the floor ended the walk a page early on that shape: the seed's own
 * targets were labelled by page one, the in-flight call's recent start set the
 * floor, and the orphan — whose assistant row was one row behind the page — stayed
 * painted with its output, which is Q4's defect. `f1ef98c4c` made 2 reads and
 * labelled it; the round-3 head made 1 and did not.
 *
 * A `ts` the row does not state is left out rather than defaulted: an orphan with
 * no instant leaves the floor to the walk's other exits.
 */
export function pageOrphanResultInstants(
	entries: DesktopHistoryPage["entries"],
	orphans: Iterable<string>,
): Map<string, number> {
	const wanted = new Set(orphans);
	const instants = new Map<string, number>();
	if (wanted.size === 0) return instants;
	for (const entry of entries) {
		if (entry.payload?.role !== "tool") continue;
		const callId = entry.payload.tool_call_id;
		if (typeof callId !== "string" || !wanted.has(callId)) continue;
		const ts = entry.ts;
		if (typeof ts !== "number" || !Number.isFinite(ts)) continue;
		instants.set(callId, Math.round(ts * 1000));
	}
	return instants;
}

/**
 * Whether a fetched page has read past every call still behind it.
 *
 * `starts` is `seedCallStarts` for the calls the walk is still looking for,
 * `orphanInstants` is `pageOrphanResultInstants` for the orphans it is still
 * chasing, and `entries` is the page it just read, whose OLDEST row is what
 * answers.
 *
 * A TARGET WITH NO STATED INSTANT REFUSES THE FLOOR unless the caller names it in
 * `startlessWaiting` as a call still waiting at a gate (`seedWaitingComposes`). Skipping EVERY
 * startless target let a co-target's instant set the floor alone and end the walk
 * before it: a `tool_call_compose` target is startless BY TYPE — the frame has no
 * clock field — so a settled call from the current round was enough to stop the
 * walk while a not-run call from an earlier one sat unlabelled behind it (measured:
 * 1 read and unlabelled against `f1ef98c4c`'s 3 reads and labelled).
 *
 * THE EXCEPTION IS ONE KIND, and R16 is why it is the exception rather than the
 * rule: a compose still WAITING at a gate cannot be labelled by any page yet, so
 * exempting it costs nothing, while every other startless call — a never-ran
 * compose WITH a reason, a blocked call, a settled end frame whose producer states
 * no clock — did run or did end, and a page may hold the row that labels it. The
 * caller narrows further with the walk's own behind set (`labelTargetsBehindIds`),
 * so a call of the round still running, newer than everything a page has named, is
 * not a target the floor is asked about (round 4's R11).
 */
export function pagePassedOldestStart(
	entries: DesktopHistoryPage["entries"],
	targets: Iterable<string>,
	starts: ReadonlyMap<string, number>,
	orphanInstants: ReadonlyMap<string, number> = new Map(),
	startlessWaiting: ReadonlySet<string> = new Set(),
): boolean {
	const oldestSeconds = entries[0]?.ts;
	if (typeof oldestSeconds !== "number" || !Number.isFinite(oldestSeconds))
		return false;
	let floor: number | null = null;
	for (const callId of targets) {
		const at = starts.get(callId);
		if (at === undefined) {
			// See the doc: every startless call refuses the floor but the kind the caller
			// names as still waiting, because no page can label that kind yet.
			if (startlessWaiting.has(callId)) continue;
			return false;
		}
		if (floor === null || at < floor) floor = at;
	}
	for (const at of orphanInstants.values()) {
		if (floor === null || at < floor) floor = at;
	}
	if (floor === null) return false;
	// The row's own unit conversion, spelled the way the rest of this file
	// converts a durable `ts` (`Math.round((entry.ts ?? 0) * 1000)`).
	const oldestMs = Math.round(oldestSeconds * 1000);
	return oldestMs <= floor - RECONCILE_START_SLACK_MS;
}

export function seedCallsMissingLabels(
	liveEvents: readonly Record<string, unknown>[] | null | undefined,
	labelled: ReadonlySet<string>,
): string[] {
	const missing: string[] = [];
	for (const event of liveEvents ?? []) {
		if (!event) continue;
		const frame = event as LiveEvent;
		if (!settlesACall(frame) && !finishedDictationFrame(frame)) continue;
		const callId = String(frame.tool_call_id ?? "");
		if (!callId || missing.includes(callId) || labelled.has(callId)) continue;
		missing.push(callId);
	}
	return missing;
}

/**
 * Which calls are still worth a read-back, and the rule that bounds them.
 *
 * ONE rule for both callers, because they answer the same question about
 * different candidate sets: the snapshot's seed names its unlabelled calls once
 * (`seedCallsMissingLabels`), and a round end re-asks about the ones that read
 * could not answer. Half of a seed is labelled by that first read; the rest
 * belong to the round still running, which only becomes durable at its own turn
 * end — so the retry is driven by those rounds and capped, or it becomes an
 * unbounded poll of the history endpoint.
 *
 * Capped PER CALL rather than per session: `maxAttempts` reads is what ONE
 * unlabelable call may cost, and the budget is spent across snapshots. Past it
 * the call has no arguments anywhere to find — a plan the harness rejected emits
 * no start and leaves no assistant row — and re-admitting it through a later
 * snapshot's seed would spend a history page per turn for the rest of the
 * conversation to learn nothing. That is why the caller keeps exhausted ids in
 * `outstanding` instead of forgetting them.
 */
export function labelGapCandidates(
	outstanding: ReadonlyMap<string, number>,
	candidateIds: Iterable<string>,
	labelled: ReadonlySet<string>,
	maxAttempts: number,
): string[] {
	const retries: string[] = [];
	const seen = new Set<string>();
	for (const callId of candidateIds) {
		if (seen.has(callId)) continue;
		seen.add(callId);
		if (labelled.has(callId)) continue;
		if ((outstanding.get(callId) ?? 0) >= maxAttempts) continue;
		retries.push(callId);
	}
	return retries;
}

/**
 * Durable journal entries to budget per unlabelled call, so the first label
 * read normally reaches the OLDEST one in a single request.
 *
 * AN ESTIMATE, MEASURED — not the seed's shape. This used to be 2 and was
 * described as exact (assistant row + tool row per call), but a real journal
 * also writes a `custom` `session_spend.v1` row per round, `session_state`
 * rows, prunes and the odd user/steering row, so the distance from the tail back
 * to a call's assistant row is not a fixed multiple. Measured read-only over
 * 1,357 real sessions under `~/.local-operator/sessions` (10,395 simulated joins:
 * seed = the turn's newest 100 calls, page = the newest 100 entries), the
 * per-missing-call depth past the page is p50 2.50, p75 2.88, p90 3.03, p95
 * 3.18, p99 4.23. At 2 one request covered 15.7% of joins; at 3.25 it covers
 * 96.4%, for a mean limit of 263 entries rather than 200. The rest is closed by
 * the goal-directed walk in `reconcileTail`, which pages back until every
 * target is labelled, so this ratio decides how many requests a join costs and
 * never whether the rows get their labels.
 *
 * The session in the report (`<session>`) needs 3.03: its turn repeats
 * assistant, tool, `session_spend.v1`, and at 2 its first read left 23 of 68
 * calls without a label.
 */
export const RECONCILE_ENTRIES_PER_CALL = 3.25;

/** The tail every reconcile asks for, and the app's ordinary history page. */
export const RECONCILE_TAIL_ENTRIES = 100;

/**
 * The backend's own ceiling for this page.
 *
 * `Query(default=100, ge=1, le=500)` on
 * `/v1/desktop/sessions/{id}/history`. Asking for more is a 422, not a bigger
 * page, so the arithmetic is clamped here rather than relying on the caller.
 */
export const RECONCILE_TAIL_MAX_ENTRIES = 500;

/**
 * The tail to read for a seed that named `missingCalls` unlabelled calls.
 *
 * Zero to fix means the ordinary tail, so the no-op case costs exactly what it
 * cost before this existed.
 */
export function reconcileLimit(missingCalls: number): number {
	if (missingCalls <= 0) return RECONCILE_TAIL_ENTRIES;
	// `ceil`: the ratio is fractional and the route takes an integer `limit`.
	return Math.min(
		RECONCILE_TAIL_MAX_ENTRIES,
		RECONCILE_TAIL_ENTRIES +
			Math.ceil(RECONCILE_ENTRIES_PER_CALL * missingCalls),
	);
}

/**
 * Which of `targets` a durable page names in an assistant row's `tool_calls`.
 *
 * The label walk's stop test: a call is labelled once the row that NAMED it is
 * in hand, because that is where its arguments live (`applyHistoryPage` copies
 * them into `argsByCall`). Pure so the hook's walk rule can be tested without a
 * transport.
 */
export function pageLabels(
	entries: DesktopHistoryPage["entries"],
	targets: ReadonlySet<string>,
): string[] {
	const found: string[] = [];
	if (targets.size === 0) return found;
	for (const entry of entries) {
		const calls = entry.payload?.tool_calls;
		if (!Array.isArray(calls)) continue;
		for (const call of calls as Record<string, unknown>[]) {
			if (call && typeof call.id === "string" && targets.has(call.id))
				found.push(call.id);
		}
	}
	return found;
}

/**
 * Whether a fetched page holds the row that OPENED the turn the seed is of.
 *
 * THE ABSOLUTE FLOOR OF A LABEL WALK, and the exit a walk that cannot win needs.
 * Every call a mid-turn snapshot's seed names belongs to the turn that is in
 * flight, so its assistant row — where its arguments live — was journaled at or
 * after that turn's opening user row. Reading past the opening row therefore
 * proves the rest of the walk is looking for rows the journal does not hold, and
 * the walk descends to the row/request bound for nothing: round 1's R1 measured
 * a join during a turn's first round paging to the 500-row bound (four reads,
 * 416 rows) where main read one page. This is the condition that stops it.
 *
 * WHY A `user` ROW IS THE TURN'S OWN START, measured rather than assumed: over
 * 400 real transcripts under `~/.local-operator/sessions` (914 user rows), 0 of
 * them sit in the middle of a call's life — no row with `role: "user"` has a
 * tool result after it whose assistant row is before it. A steer or a harness
 * notice lands between rounds, never inside one, so the FIRST user row met
 * walking back from the tail is the turn's opening row. A journal that never
 * grew one (a pruned head) simply never satisfies this, and the walk keeps its
 * other exits.
 */
export function pageOpensTurn(entries: DesktopHistoryPage["entries"]): boolean {
	return entries.some(
		(entry) => entry.payload?.role === "user" && !isAgentContextEntry(entry),
	);
}

/**
 * Calls a page holds the RESULT of while no assistant row in that same page
 * names them.
 *
 * A CALL THE SEED NEVER NAMED, and the row QA round 1 called out (Q4): a page's
 * boundary can fall between an assistant row and its own result, so the page
 * begins with a tool row whose arguments are one row older than the page — and
 * because nothing in the seed names that call it was never a walk target, so the
 * row painted its output where the command belongs. That is the very defect this
 * read exists to fix, one row away from being fixed, and it is worth one page:
 * the walk turns such a call into a target and its assistant row is read next.
 *
 * `known` is every call id the caller can already account for — the seed's own
 * calls (`every`), everything a fetched page has named (`found`) and the orphans
 * already collected — so an ordinary page, whose tool rows all have their
 * assistant rows beside them, produces nothing here.
 */
export function pageOrphanResults(
	entries: DesktopHistoryPage["entries"],
	known: ReadonlySet<string>,
): string[] {
	const named = new Set(known);
	for (const entry of entries) {
		const calls = entry.payload?.tool_calls;
		if (!Array.isArray(calls)) continue;
		for (const call of calls as Record<string, unknown>[]) {
			if (call && typeof call.id === "string") named.add(call.id);
		}
	}
	const orphans: string[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		if (entry.payload?.role !== "tool") continue;
		const callId = entry.payload.tool_call_id;
		if (typeof callId !== "string" || named.has(callId) || seen.has(callId))
			continue;
		seen.add(callId);
		orphans.push(callId);
	}
	return orphans;
}

/**
 * Whether the reconcile walk has read far enough to stop.
 *
 * TWO conditions, and both are required. The walk used to stop the moment a
 * fetched page CONNECTED to a painted row, which answers "is anything missing
 * between the page and the screen" — but the label gap is a different question:
 * the page has to reach back to the OLDEST unlabelled call's assistant row, and a
 * tail page connects long before that on any turn with more than a page of
 * calls. So:
 *
 *  - `connected`: the caller passes the CONJUNCTION of the walk's two seams
 *    (#876) — some fetched page overlapped the rows this batch painted, or none
 *    were painted; AND some fetched page reached back to the rows the pane HELD
 *    before the batch, or none were held. The second seam is what closed a
 *    reopen whose cached block sat disjoint from the snapshot's tail page: the
 *    first fetch overlaps the batch by construction, so a walk that stopped
 *    there stood down over exactly the hole it exists to find;
 *  - `unlabelled`: how many target calls no fetched page has named yet.
 *
 * The walk's other exits live in the loop, because they are facts about the
 * route or the bounds rather than about the goal: `!has_more`, the
 * `RECONCILE_WALK_MAX_ROWS` and `RECONCILE_WALK_MAX_REQUESTS` bounds. The two
 * label floors (`pageOpensTurn`, `pagePassedOldestStart` — the row past which
 * no seeded call of this turn can have its assistant row, and the instant past
 * which the OLDEST unlabelled call's own row cannot lie) are no longer exits of
 * their own: they zero the label debt, and the goal test above still has to
 * pass — a floor reached while the held seam is open keeps the walk reading for
 * the connection (#876).
 */
export function reconcileWalkDone(connected: boolean, unlabelled: number) {
	return connected && unlabelled === 0;
}

/**
 * The calls a seed names as STARTED, SETTLED or a stated verdict: the ids that
 * RETRACT an earlier announcement that the call was still waiting.
 *
 * The waiting set is per conversation and outlives the seed that filled it
 * (round 1, QA Q1), so it can only be right if every later statement about a
 * call updates it. Without this the set grew monotonically: a second pass of the
 * same conversation — or a seed that names one id twice — left a call exempt from
 * the floor that had since started and settled, so the walk stopped at the floor
 * and the call kept no label (round 7, R18, measured 2 reads of 217 rows where
 * the same shape reads 3 of 324 and labels it when the exemption is fresh).
 *
 * "Started" is `tool_execution_start`, "settled" is the one frame with no clock
 * (`settlesACall`), and a compose carrying a `not_run_reason` is the stated
 * verdict — the three ways a runtime says the call is no longer at a gate.
 */
export function seedSettledCalls(
	liveEvents: readonly Record<string, unknown>[] | null | undefined,
): Set<string> {
	const settled = new Set<string>();
	for (const event of liveEvents ?? []) {
		if (!event) continue;
		const frame = event as LiveEvent;
		const reason = frame.not_run_reason;
		const stated =
			frame.type === "tool_call_compose" &&
			typeof reason === "string" &&
			reason.trim().length > 0;
		if (
			frame.type !== "tool_execution_start" &&
			!settlesACall(frame) &&
			!stated
		)
			continue;
		const callId = String(frame.tool_call_id ?? "");
		if (callId) settled.add(callId);
	}
	return settled;
}

/**
 * How many label targets are still BEHIND everything read so far.
 *
 * `order` is the calls in journal order, oldest first — the seed's own order
 * (`seedCallsMissingLabels` over the whole seed), which holds the calls a page
 * already labelled as well as the targets. `found` is every call a durable page
 * READ FROM THE TAIL has named: the snapshot's own page and each page the walk
 * fetched. Reading is contiguous back from the tail, so once a call is found,
 * every target NEWER than it would have been inside what was read if it were
 * durable at all. Those are calls of the round still running (the round's
 * assistant row is written when the round closes), so no depth of reading finds
 * them now and the round-end retry is what labels them. Only targets OLDER than
 * the oldest found call are worth another page.
 *
 * Nothing found means nothing is known about where the targets sit, so all of
 * them count and the walk keeps reading — but only as far as the row that opened
 * the turn (`pageOpensTurn`) or the route's own bounds, never past them. Without
 * this rule a join during a round with finished calls would page to the 500-row
 * bound on every open, hunting rows that do not exist yet (round 1, R1).
 */
export function labelTargetsBehindIds(
	order: readonly string[],
	targets: ReadonlySet<string>,
	found: ReadonlySet<string>,
): string[] {
	// A target the seed no longer names was evicted from it by newer calls (a
	// round-end retry carries ids from an earlier snapshot's seed), so it is
	// older than everything in `order` and is behind whatever was read.
	const ordered = new Set(order);
	const behind: string[] = [];
	for (const id of targets)
		if (!ordered.has(id) && !found.has(id)) behind.push(id);
	for (const id of order) {
		if (found.has(id)) return behind;
		if (targets.has(id)) behind.push(id);
	}
	// No call in `order` was found: every target is still unaccounted for.
	return behind;
}

/**
 * How many label targets are still behind what has been read (`labelTargetsBehindIds`).
 *
 * Kept as a count because that is what `reconcileLimit` sizes a page from, and
 * derived from the ids so the two callers cannot come to disagree about which
 * targets are behind — round 4's R11 was a walk that used a narrower set for the
 * floor than for its own goal.
 */
export function labelTargetsBehind(
	order: readonly string[],
	targets: ReadonlySet<string>,
	found: ReadonlySet<string>,
): number {
	return labelTargetsBehindIds(order, targets, found).length;
}

/**
 * The rows a receipt gap leaves UNCERTAIN, kept and said to be uncertain.
 *
 * WHY THIS REPLACES THE DROP on the gap path. `dropLiveRecords` removes every
 * in-flight row, and on a mid-turn reconnect that is the operator-visible part of
 * the defect: the answer being written vanishes from the screen and comes back as
 * the tail the snapshot's seed carries, which is both a flicker and a silent
 * truncation. The rows are not wrong — they are all this viewer RECEIVED, and the
 * reducer's id-keyed merge already gives the snapshot's durable page authority
 * over every id it names — so the honest move is to keep them and mark the rows
 * whose continuity the gap broke.
 *
 * WHAT IS MARKED, and why exactly these: a STREAMING assistant row. Its text was
 * being written when the receipt broke, so the frames in the gap may have carried
 * deltas for it and nothing in a later frame can prove they did not. A settled
 * row is whole (a durable row, or the assembled `message_end` text) and the gap
 * cannot have taken anything from it. Tool rows are deliberately left unmarked:
 * their own last beat is re-stated by the snapshot's seed (`tool_execution_end`
 * replaces its start), so the call card is settled by the same frame that settles
 * its identity, while an assistant row has no such restatement until
 * `message_end`.
 *
 * A row already marked `"prefix"` KEEPS ITS MARK rather than being re-labelled.
 * That row's caption claims no text before its own first chunk reached this
 * viewer, which is still exactly true after a gap — the row really does not start
 * where the answer starts — and the gap adds a possible hole the caption does not
 * have to claim for the line to be honest. The one thing that would be false is
 * the other direction: saying a row's own earlier text is missing when it is on
 * screen, which is why the gap sentence is its own value (design round 1, D2).
 *
 * The in-flight compaction claim is still withheld, for the reason
 * `dropLiveRecords` gives: the pass is a live-only fact and a reconnect must not
 * inherit a claim from before the gap.
 */
export function markLiveRecordsTruncated(
	state: TranscriptState,
): TranscriptState {
	let next = clearPendingInvocationStart(
		state.compacting
			? { ...state, compacting: false, compactingSince: 0 }
			: state,
	);
	// A missing receipt may have ended the tool. Only the next seed can
	// establish that its request for action is still live.
	next = retireToolActionNotices(next);
	for (const record of state.records) {
		if (record.kind !== "assistant" || !record.streaming) continue;
		if (record.truncated) continue;
		next = upsert(next, { ...record, truncated: "interrupted" });
	}
	return next;
}

/** View-only clear: the painted rows go, the backend history is untouched. */
export function clearTranscript(
	state: TranscriptState,
	at: number = Date.now(),
): TranscriptState {
	if (
		state.records.length === 0 &&
		!state.profileHistoryPending?.length &&
		!state.hiddenAgentContextPage
	) {
		// Explicit clear also wins on an empty pane that has a read in flight.
		return { ...state, viewEpoch: state.viewEpoch + 1, clearedAt: at };
	}
	// `argsByCall` survives for the same reason it survives a `replace`: the
	// history this clears is still on the backend, and repainting it must not
	// lose the arguments the durable rows do not carry themselves.
	return {
		...EMPTY_TRANSCRIPT,
		generation: state.generation,
		turnAuthority: state.turnAuthority,
		// The in-flight pass is a BACKEND fact, not a painted one: clearing the view
		// does not stop a compaction, so the claim is carried rather than dropped —
		// which is also what the empty-transcript early return above already does.
		compacting: state.compacting,
		compactingSince: state.compactingSince,
		// The reset this counter exists for: a read scheduled against the previous
		// epoch must discard its page rather than repaint what `/clear` removed.
		viewEpoch: state.viewEpoch + 1,
		// The instant a cleared view is scoped by (see the field's own note).
		clearedAt: at,
		argsByCall: state.argsByCall,
	};
}

/**
 * Whether a durable entry is a compaction pass's own outcome row, optionally
 * scoped to the pass a read was scheduled for.
 *
 * `since` is a pass scope rather than a filter the caller re-derives: it is the
 * same instant `tailCarriesOutcome` compares against, so the row a cleared view
 * paints and the row the stop predicate is waiting for are the same pass by
 * construction. Without it, every pass's outcome row qualifies — which is how a
 * cleared view re-admitted the pre-clear ones (QA round 6, Q14).
 */
function isCompactionOutcome(
	entry: DesktopHistoryPage["entries"][number],
	clearedAt?: number,
): boolean {
	const outcome =
		entry.type === "compaction" ||
		(entry.type === "message" &&
			entry.payload?.custom_type === "compaction_refused");
	if (!outcome) return false;
	if (clearedAt === undefined) return true;
	return Math.round((entry.ts ?? 0) * 1000) >= clearedAt;
}

/** A token count as the settled line prints it: `41.0k`, `864`. */
function formatTokens(count: number): string {
	if (count < 1_000) return String(count);
	if (count < 1_000_000) return `${(count / 1_000).toFixed(1)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

/** Remove live-only records (no durable id) — used when a gap invalidates paint. */
/** Remove live-only records (no durable id).
 *
 * THE GAP NO LONGER CALLS THIS. A receipt gap keeps its live rows and marks the
 * streaming ones uncertain (`markLiveRecordsTruncated`) — erasing them was the
 * operator-visible half of the defect this branch fixes, because the answer being
 * written vanished and came back as the snapshot's tail. This function's one
 * remaining caller is the PAINT CACHE (`paint-cache.ts`'s in-flight filter), for
 * the reason stated there: a streaming row restored from a cache can never
 * advance, because the deltas that would advance it were consumed by the
 * previous mount.
 */
export function dropLiveRecords(state: TranscriptState): TranscriptState {
	/*
	 * The in-flight pass claim is LIVE-ONLY for the same reason those records are:
	 * a receipt gap means the app cannot see whether the pass is still running,
	 * and a reconnect must not inherit a claim from before the gap. Withheld
	 * rather than guessed — and NOT restored by the seed, which carries no
	 * `compaction_start` at all (review round 1, R4: `frontend_state.py::
	 * _fold_live_event` folds agent/message/tool kinds only), so a gap during a
	 * pass drops the rung while the pass runs on.
	 */
	const base = clearPendingInvocationStart(
		state.compacting
			? { ...state, compacting: false, compactingSince: 0 }
			: state,
	);
	return removeMatching(
		retireToolActionNotices(base),
		(record) =>
			(record.kind === "assistant" && record.streaming) ||
			(record.kind === "tool" && record.phase !== "done"),
	);
}

/**
 * The stamp a LOCALLY-minted row may carry: `now`, or the largest `ts` already
 * painted when the client's clock is behind it.
 *
 * WHY THIS EXISTS (operator report, 2026-09-26): "when sending a user message,
 * it seems to end up in an inconsistent place within the conversation history -
 * it shows up above an older message and then corrects after some time to its
 * proper position". The mechanism is the seam between two functions that are
 * each correct alone: the local echo is stamped with the CLIENT's `Date.now()`,
 * and every merge re-sorts the whole list by `ts` (`withTimeOrder`). A session
 * whose stamps come from a clock even fractions of a second AHEAD of the
 * client's - a remote owner, or any client whose clock trails - therefore sorts
 * the fresh echo BEFORE the newest painted row, above an older message, until
 * the owner's durable row (the same id, its own stamp) replaces it: the visible
 * "corrects after some time".
 *
 * The guarantee this keeps is the one the sort states: content in time order,
 * canonical rows authoritative. It changes only WHERE a locally-minted row sits
 * among rows already painted - never before them. A tie keeps the row after the
 * one it followed, because `withTimeOrder` breaks ties by position and a freshly
 * appended row holds the tail position; and the durable row still replaces this
 * one and sorts to its own canonical place, because the two share an id.
 */
function monotonicStamp(state: TranscriptState, now: number): number {
	let ts = now;
	for (const record of state.records) {
		if (record.ts > ts) ts = record.ts;
	}
	return ts;
}

/**
 * Paint the user's own message the instant it is admitted, before the owner
 * echoes it back.
 *
 * Keyed by the ADMISSION REQUEST UUID, which is the id the owner will give the
 * durable row: the request id becomes `command_id`, then `message_id`, then
 * `Message.user(..., id=message_id)`, then the durable `TranscriptEntry` id.
 * That is what makes this an ECHO rather than a duplicate — `upsert` replaces
 * it in place the moment the real row lands, which is the property this
 * module's own header describes ("user rows carry the request UUID, so an
 * optimistic echo and the owner's `message_start` coalesce for free"). Any
 * other key — a local uuid, a timestamp, an index — paints the message twice,
 * permanently.
 *
 * The row stays an ordinary `user` record; the temporary busy placement hint
 * expires at the owner's same-id message_start, before any eventual order proof.
 */
export function appendPendingUser(
	state: TranscriptState,
	id: string,
	text: string,
	images: TranscriptImage[],
	now = Date.now(),
	/**
	 * The document blocks the press already knows about (contract v1 §5). The
	 * composer uploads before admission, so the echo can paint the sent file card
	 * from the first frame instead of showing a bubble that grows a file when the
	 * owner's row coalesces onto it.
	 *
	 * Keep this after `now`: existing callers pass their own press timestamp.
	 */
	documents: TranscriptDocument[] = EMPTY_DOCUMENTS,
	/** Snapshot at the press, not a later, possibly idle, frontend frame. */
	busy?: boolean,
): TranscriptState {
	// The owner's row wins over a later echo for the same id: re-echoing would
	// otherwise overwrite reconciled content with the composer's original text.
	if (state.index.has(id)) return state;
	/*
	 * THE ECHO CARRIES THE SEAL TOO, and it must: the payload the composer submits
	 * is the payload the owner records, so this row and the durable one that
	 * replaces it differ by `local`/`provisional` and by nothing else — a row that
	 * painted the payload wall for the length of a send and then collapsed into a
	 * seal would be the same message shown as two shapes.
	 */
	const skill = skillOf(text);
	// The repair GET can learn this request's ordinal before the preceding
	// arrivals' ordinals. Give gapSafeCoordinates the same predecessor witness
	// that other live rows have, so the first fact cannot jump the send above
	// the unplaced history and out of the visible tail. Skip renderer-only ids,
	// reusable compose slots, and other held sends (the owner may deliver this
	// one before a still-queued draft).
	const predecessorId = sendPredecessor(state);
	// Callers with a real press know the mode even between tools. For an
	// older cached entry, only infer activity from the visible tail at paint,
	// never from a later frame which might already be a reply to this send.
	const tail = state.records.at(-1);
	const busyEcho =
		busy ??
		((tail?.kind === "assistant" && tail.streaming) ||
			(tail?.kind === "tool" && tail.phase !== "done") ||
			(tail?.kind === "user" && tail.busyEcho === true));
	const echoCandidates = paintedEchoIds(state);
	echoCandidates.push(id);
	return upsert(
		{ ...state, echoCandidates },
		{
			kind: "user",
			id,
			ts: monotonicStamp(state, now),
			...(predecessorId !== undefined
				? { sourceAdmissionAnchor: predecessorId }
				: {}),
			text,
			images,
			...(documents.length ? { documents } : {}),
			...(skill ? { skill } : {}),
			local: true,
			...(busyEcho ? { busyEcho: true } : {}),
			// Every echo holds its place until the owner states the row: "no rows
			// painted" was never the boundary (agent review round 1, F1/F3 — an
			// echo over painted rows, cached or live, faces the same unchecked
			// clock), so the hold is admission order against the merges that
			// carry rows (`withTimeOrder`'s tail block). `message_start` clears
			// `local` alone; the owner's stamped row ends the hold — and a page
			// window strictly beyond the pane releases its ranking early
			// (`releasedEchoes`), keeping `local` for delivery's sake.
			provisional: true,
		},
	);
}

/**
 * Remove a record only while it is still this app's own optimistic echo.
 *
 * The unknown-outcome case needs the distinction the echo's `local` flag exists
 * for: the app cannot tell from the id alone whether the row on screen is its own
 * unconfirmed echo or the owner's durable record of the same message, and the two
 * demand opposite answers - remove the first, treat the second as proof that the
 * message was delivered (see `admitChatDraft`).
 */
export function removeLocalRecord(
	state: TranscriptState,
	id: string,
): TranscriptState {
	const record = state.records[state.index.get(id) ?? -1];
	if (!record || record.kind !== "user" || !record.local) return state;
	return removeRecord(state, id);
}

/**
 * Drop one record by id, whoever painted it.
 *
 * The send path uses this for a row whose outcome is UNKNOWN, and it is safe there
 * for the reason `retractLocalEcho` exists beside it: a `local` row is this app's
 * own echo, so the message it paints is being handed back to the composer, and
 * leaving the echo would show one message twice. A durable row for the same id is
 * never removed this way - `retractLocalEcho` reports that case instead, and the
 * store treats it as delivery.
 */
export function removeRecord(
	state: TranscriptState,
	id: string,
): TranscriptState {
	return removeMatching(state, (record) => record.id === id);
}

let localNoteCounter = 0;

/** Append a renderer-local notice row (never durable, never replayed). */
export function appendLocalNote(
	state: TranscriptState,
	text: string,
	level: "info" | "warning" | "error",
	now = Date.now(),
): TranscriptState {
	localNoteCounter += 1;
	return upsert(state, {
		kind: "notice",
		id: `local:${now}:${localNoteCounter}`,
		ts: monotonicStamp(state, now),
		text,
		level,
	});
}

/**
 * Give a crash-recovered outcome a row, so it can be read at all.
 *
 * The normal settle path writes a `completion_attention` transcript entry and
 * `durableRecord` renders it. Crash recovery does not: `bootstrap_transcript`
 * republishes an `interrupted` completion from the `attention_started` journal
 * with anchor `completion-<token>`, and that entry never exists because the
 * turn that would have written it is exactly the one that died.
 *
 * Without a row carrying the anchor, the view finds nothing to hit-test and the
 * conversation stays unread forever while the user is looking straight at it —
 * self-healing only if some later turn completes, which for a finished
 * conversation may be never. The TUI already synthesizes this notice
 * (`tui/app.py::_poll_completion_attention`); this is the same guard for the
 * surface that decides what is renderable on desktop.
 *
 * `unseen` gates CREATION only. The row is itself ackable, so it acknowledges
 * itself within about half a second — and because the receipt writes only to the
 * store and never adds a transcript entry, nothing durable replaces it. Deriving
 * its continued existence from `unseen` therefore made "Interrupted" appear and
 * then vanish under the user, permanently: reopening the conversation the next
 * day showed no trace that the run was ever interrupted. It also disagreed with
 * the TUI, whose `_append_block(NoticeBlock)` survives the receipt, so the two
 * surfaces rendered different transcripts for the same conversation — the exact
 * divergence this feature exists to remove. `remembered` carries the anchors
 * already synthesized for the mounted conversation so the row's LIFETIME matches
 * the TUI's: reading an outcome marks it read, it does not delete it.
 */
export function withRecoveredOutcome(
	state: TranscriptState,
	attention:
		| {
				anchor_id?: string | null;
				kind?: string | null;
				unseen?: boolean;
				conversation_id?: string;
		  }
		| null
		| undefined,
	streaming: boolean,
	remembered?: Set<string>,
): TranscriptState {
	const anchor = attention?.anchor_id;
	const kind = attention?.kind;
	if (
		!anchor ||
		(kind !== "error" &&
			kind !== "interrupted" &&
			kind !== "closed" &&
			kind !== "retired") ||
		// Mirrors the TUI's retry guard: a historical failure must not be
		// inserted at the tail of a retry that is already running.
		streaming ||
		state.index.has(anchor) ||
		// Already read AND never shown here: the outcome was acknowledged on
		// another surface, so this conversation has no row to keep alive.
		(!attention?.unseen && !remembered?.has(anchor))
	)
		return state;
	remembered?.add(anchor);
	// Only the two outcomes the renderer words itself carry a re-resolvable
	// `copy`; closed/retired are the core's byte-identical constants.
	const copy: NoticeCopy | undefined =
		kind === "error"
			? { id: "stopped_with_error" }
			: kind === "interrupted"
				? { id: "interrupted" }
				: undefined;
	return upsert(state, {
		kind: "notice",
		id: anchor,
		// The recovered outcome has no timestamp of its own, so it sorts at the
		// tail where the durable rows it follows already are.
		ts: state.records.at(-1)?.ts ?? Date.now(),
		complete: true,
		text:
			kind === "closed"
				? CLOSED_OUTCOME_TEXT
				: kind === "retired"
					? RETIRED_OUTCOME_TEXT
					: noticeCopyText(copy as NoticeCopy),
		...(copy ? { copy } : {}),
		level:
			kind === "closed"
				? "info"
				: kind === "retired"
					? "warning"
					: kind === "error"
						? "error"
						: "warning",
	});
}
