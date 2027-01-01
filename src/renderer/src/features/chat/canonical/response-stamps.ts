import { splitReplyPrefix } from "../utils/reply-utils";
import type { TranscriptRecord } from "./transcript-reducer";
import { paintsSomething } from "./transcript-rows";
import {
	collapsedTriggerOf,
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

export type ResponseStamp = "visible" | "reveal";

// The two captions display minutes. Keep both for a different minute (even
// across a one-second boundary), clock skew, or a larger exchange. Bound the
// text check before scanning for line breaks; never measure layout on scroll.
function repeatsUserTime(
	previous: TranscriptRecord | undefined,
	reply: Extract<TranscriptRecord, { kind: "assistant" }>,
): boolean {
	return (
		previous?.kind === "user" &&
		!previous.local &&
		previous.ts > 0 &&
		previous.ts <= reply.ts &&
		Math.floor(previous.ts / 60_000) === Math.floor(reply.ts / 60_000) &&
		previous.images.length === 0 &&
		!previous.documents?.length &&
		previous.text.length + reply.text.length < SUMMARY_CHARACTERS &&
		!previous.text.includes("\n") &&
		!reply.text.includes("\n")
	);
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

/** Skip balanced inline-link tails without parsing or revisiting a line. */
function withoutLinkTargets(source: string): string {
	const pieces: string[] = [];
	let keptFrom = 0;
	for (let start = source.indexOf("]("); start >= 0; ) {
		let depth = 1;
		let end = start + 2;
		for (; end < source.length; end++) {
			const char = source[end];
			if (char === "\n" || char === "\r") break;
			if (
				char === "\\" &&
				(source[end + 1] === "(" ||
					source[end + 1] === ")" ||
					source[end + 1] === "\\")
			) {
				end++;
				continue;
			}
			if (char === "(") depth++;
			if (char === ")" && --depth === 0) break;
		}
		if (depth === 0) {
			pieces.push(source.slice(keptFrom, start));
			keptFrom = end + 1;
		}
		// At an unclosed tail keep the original text, but don't retry every
		// nested "](" on that line: work stays linear even on malformed prose.
		start = source.indexOf("](", end + 1);
	}
	if (pieces.length === 0) return source;
	pieces.push(source.slice(keptFrom));
	return pieces.join("");
}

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
		const readable = withoutLinkTargets(
			body.replace(
				/<!--[\s\S]*?-->|<\/?[a-z][^<>]*>|^\s*\[[^\n\]]+\]:[^\n]*/gimu,
				"",
			),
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

const isUnconfirmedUser = (record: TranscriptRecord) =>
	record.kind === "user" && record.local === true;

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

function selectHandoverIds(
	records: readonly TranscriptRecord[],
	provenance: readonly TranscriptRecord[],
): Set<string> {
	// `local` means the owner hasn't accepted the send. An accepted user can
	// still be `provisional` while it waits for the owner's journal position.
	// An unconfirmed echo is neither a request nor a structural boundary.
	const source = provenance.some(isUnconfirmedUser)
		? provenance.filter((record) => !isUnconfirmedUser(record))
		: provenance;
	const closeIds = structuralCloseIds(source);
	const visible = records === provenance ? null : new Set(records);
	const ids = new Set<string>();
	let pending = false;
	let sawClose = false;
	let datedClose: string | undefined;
	const seal = (opensRequest = false) => {
		if (datedClose !== undefined) ids.add(datedClose);
		pending = opensRequest;
		sawClose = false;
		datedClose = undefined;
	};

	for (const record of source) {
		if (record.kind === "user" || isAnsweredAsk(record)) {
			// An answered Ask (not a timeout, dismissal or late answer) can
			// start a new direct exchange without another user-message row.
			seal(visible?.has(record) ?? true);
		} else if (
			isTerminalMarker(record) ||
			isQuietTurnClose(record) ||
			(record.kind === "collapsed_segment" && record.closesQuietly)
		) {
			seal();
		} else if (
			sawClose &&
			(record.kind === "ask_response" ||
				(record.kind === "collapsed_segment"
					? collapsedTriggerOf(record)
					: triggerOf(record)) !== null)
		) {
			// Work arriving before any close can still finish the request.
			// Once it has a close, a new trigger seals it (even a filtered or
			// condensed peer receipt); ambient updates can't take its clock.
			seal();
		} else if (
			pending &&
			record.kind === "assistant" &&
			closeIds.has(record.id) &&
			(visible?.has(record) ?? true) &&
			isFinalResponse(record) &&
			responseContent(record).hasBody
		) {
			sawClose = true;
			// A settled no-tool reply can supersede an earlier plan. A close
			// with no usable time still ends the span at the next trigger, but
			// cannot displace a dated reply. Partials are never closes.
			if (responseStampTime(record.ts) !== undefined) datedClose = record.id;
		}
	}
	seal();
	return ids;
}

/**
 * Presentation only, over the filtered history BEFORE paging. Hidden rows are
 * evidence of boundaries or work, not painted anchors. Elect handovers first
 * so that the final clock pass measures gaps from their actual positions,
 * rather than from a superseded reply. Size is cached only for settled rows.
 */
function selectResponseStamps(
	records: readonly TranscriptRecord[],
	provenance: readonly TranscriptRecord[],
): ReadonlyMap<string, ResponseStamp> {
	const handovers = selectHandoverIds(records, provenance);
	const stamps = new Map<string, ResponseStamp>();
	let anchor: number | undefined;
	for (let index = 0; index < records.length; index++) {
		const record = records[index];
		if (record.kind === "user") {
			const ts = responseStampTime(record.ts);
			if (ts !== undefined) anchor = Math.max(anchor ?? ts, ts);
		} else if (record.kind === "assistant" && isFinalResponse(record)) {
			const ts = responseStampTime(record.ts);
			if (ts === undefined) continue;
			const { hasBody, substantial } = responseContent(record);
			if (
				hasBody &&
				(handovers.has(record.id) ||
					substantial ||
					anchor === undefined ||
					ts - anchor >= STAMP_GAP_MS ||
					(ts > anchor && changesDay(anchor, ts)))
			) {
				stamps.set(
					record.id,
					repeatsUserTime(records[index - 1], record) ? "reveal" : "visible",
				);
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
	if (a === b) return true;
	if (a.length !== b.length) return false;
	// A plain indexed loop, not `every`: this runs once per streamed token over
	// the whole held window, and the common shape is a pointer-identical prefix
	// with only a live streaming tail replaced — a tight identity compare (the
	// same scan `projectTranscriptRows`' fast path makes) costs ~3us at 6,000
	// rows against ~50us for the callback form.
	for (let i = 0; i < a.length; i += 1) {
		const record = a[i];
		const next = b[i];
		if (record === next) continue;
		if (
			record.kind !== "assistant" ||
			!record.streaming ||
			next.kind !== "assistant" ||
			!next.streaming ||
			record.id !== next.id
		)
			return false;
	}
	return true;
}

/** One selector per pane. Token-only commits do not rerun the election. */
export function createResponseStampSelector() {
	let previous:
		| {
				records: readonly TranscriptRecord[];
				provenance: readonly TranscriptRecord[];
				stamps: ReadonlyMap<string, ResponseStamp>;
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
