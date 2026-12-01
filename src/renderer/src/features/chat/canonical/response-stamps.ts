import { splitReplyPrefix } from "../utils/reply-utils";
import type { TranscriptRecord } from "./transcript-reducer";
import { paintsSomething } from "./transcript-rows";
import {
	cyclesOf,
	isFinalResponse,
	isQuietTurnClose,
	isTerminalMarker,
	triggerOf,
} from "./turn-segments";

const STAMP_GAP_MS = 5 * 60_000;
// About two to four lines of prose, depending on script and column width. Count
// letters/numbers (not Markdown punctuation, whitespace or UTF-16 units), so
// wrapping, a long link destination or a quoted request cannot promote an update.
const SUMMARY_CHARACTERS = 240;

/** The journal uses zero for unknown time; negative time is not a UI anchor. */
export function responseStampTime(ts: number): number | undefined {
	return ts > 0 && !Number.isNaN(new Date(ts).getTime()) ? ts : undefined;
}

function changesDay(a: number, b: number): boolean {
	const from = new Date(a);
	const to = new Date(b);
	return (
		from.getDate() !== to.getDate() ||
		from.getMonth() !== to.getMonth() ||
		from.getFullYear() !== to.getFullYear()
	);
}

type ResponseContent = { hasBody: boolean; substantial: boolean };
const contentCache = new WeakMap<TranscriptRecord, ResponseContent>();

function responseContent(
	record: Extract<TranscriptRecord, { kind: "assistant" }>,
) {
	const cached = contentCache.get(record);
	if (cached) return cached;
	const body = splitReplyPrefix(record.text).rest.trim();
	// This is a size hint, not a second Markdown renderer. Ignore common source
	// transport (HTML/comment markup, link targets and reference definitions),
	// but count link labels and code as part of what the reader was handed.
	let substantial = false;
	if (body.length >= SUMMARY_CHARACTERS) {
		const readable = body.replace(
			/<!--[\s\S]*?-->|<\/?[a-z][^<>]*>|\]\([^\n]*?\)|^\s*\[[^\n\]]+\]:[^\n]*/gimu,
			"",
		);
		let count = 0;
		for (const _ of readable.matchAll(/[\p{L}\p{N}]/gu)) {
			if (++count < SUMMARY_CHARACTERS) continue;
			substantial = true;
			break;
		}
	}
	const result = { hasBody: body.length > 0, substantial };
	contentCache.set(record, result);
	return result;
}

const isAnsweredAsk = (record: TranscriptRecord) =>
	record.kind === "ask_response" && record.status === "answered";

function structuralCloseIds(records: readonly TranscriptRecord[]): Set<string> {
	const ids = new Set<string>();
	let start = 0;
	for (let i = 0; i <= records.length; i++) {
		const boundary = records[i];
		if (boundary && !isTerminalMarker(boundary) && !isAnsweredAsk(boundary))
			continue;
		// These durable boundaries prevent later, unrelated tool work from
		// recasting an already completed response as a lead-in.
		const span =
			start === 0 && i === records.length ? records : records.slice(start, i);
		for (const { closeIndex } of cyclesOf(span, paintsSomething))
			ids.add(span[closeIndex].id);
		start = i + 1;
	}
	return ids;
}

/**
 * Presentation only, over the chronological, filtered history BEFORE paging.
 * The caller supplies the painted record kinds: user and text-bearing assistant
 * rows pin outside collapsed spans. Tools/receipts can inform provenance but
 * cannot themselves spend a visible clock, however the folds are opened.
 *
 * A direct request remains pending through background receipts and lead-ins;
 * only a genuine final at a structural close or a terminal boundary clears
 * it. In particular, text-only narration before a step does not use up the
 * request. A new ambient cycle does not move the preceding cycle's close;
 * later replies earn their own clocks by substance or time separation, not
 * by inheriting the turn's answer mark. Body size is read once per immutable
 * settled record, never from a streaming frame.
 */
function selectResponseStamps(
	records: readonly TranscriptRecord[],
	provenance: readonly TranscriptRecord[] = records,
): ReadonlySet<string> {
	// A hidden peer receipt may still separate cycles; it cannot itself be
	// a painted time anchor. Use the source for evidence, the view for clocks.
	const closeIds = structuralCloseIds(provenance);
	const stamps = new Set<string>();
	let anchor: number | undefined;
	let pendingRequest = false;
	for (const record of records) {
		const trigger = triggerOf(record);
		if (trigger === "user" && record.kind === "user") {
			if (!record.local && !record.provisional) pendingRequest = true;
			const ts = responseStampTime(record.ts);
			if (ts !== undefined) anchor = Math.max(anchor ?? ts, ts);
		} else if (isAnsweredAsk(record)) {
			// The durable receipt distinguishes an answer from timeout, dismissal
			// and late answers (which may not have reached the agent).
			pendingRequest = true;
		} else if (
			isTerminalMarker(record) ||
			isQuietTurnClose(record) ||
			(record.kind === "collapsed_segment" && record.closesQuietly)
		) {
			pendingRequest = false;
		} else if (record.kind === "assistant" && isFinalResponse(record)) {
			const { hasBody, substantial } = responseContent(record);
			if (!hasBody) continue;
			const isHandover = pendingRequest && closeIds.has(record.id);
			if (isHandover) pendingRequest = false;
			const ts = responseStampTime(record.ts);
			if (ts === undefined) continue;
			if (
				isHandover ||
				substantial ||
				anchor === undefined ||
				ts - anchor >= STAMP_GAP_MS ||
				(ts > anchor && changesDay(anchor, ts))
			) {
				stamps.add(record.id);
				anchor = Math.max(anchor ?? ts, ts);
			}
		}
	}
	return stamps;
}

function sameStampFacts(
	a: readonly TranscriptRecord[],
	b: readonly TranscriptRecord[],
): boolean {
	return (
		a === b ||
		(a.length === b.length &&
			a.every((record, i) => {
				const next = b[i];
				return (
					record === next ||
					(record.kind === "assistant" &&
						record.streaming &&
						next.kind === "assistant" &&
						next.streaming &&
						record.id === next.id)
				);
			}))
	);
}

/** One selector per pane. Token-only commits do not rerun the election. */
export function createResponseStampSelector() {
	let previous:
		| {
				records: readonly TranscriptRecord[];
				provenance: readonly TranscriptRecord[];
				stamps: ReadonlySet<string>;
		  }
		| undefined;
	return (
		records: readonly TranscriptRecord[],
		provenance: readonly TranscriptRecord[],
	) => {
		if (
			previous &&
			sameStampFacts(previous.provenance, provenance) &&
			((records === provenance && previous.records === previous.provenance) ||
				sameStampFacts(previous.records, records))
		) {
			return previous.stamps;
		}
		const stamps = selectResponseStamps(records, provenance);
		previous = { records, provenance, stamps };
		return stamps;
	};
}
