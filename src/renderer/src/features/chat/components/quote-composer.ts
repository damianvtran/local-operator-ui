/**
 * Inline composer quote markers: pure DOM/React-free logic for embedding,
 * navigating, editing, repairing, serializing, and resurrecting inline quotes
 * inside the native composer `<textarea>`.
 *
 * Mirrors `credential-capture.ts`'s architecture: the `<textarea>` holds a
 * non-breaking inline marker (`[Quote\u00A0#N:\u00A0“<nbspSnippet>”]`), the
 * backing full quote text stays in `conversation-input-store`'s `replies[]`
 * keyed by `index`, and `QuoteOverlay` + `QuoteChipLayer` paint an interactive
 * opaque chip over each unwrapped marker run.
 *
 * WHY NBSP + NON-BREAKING HYPHEN INSIDE MARKERS.
 * 1. Keeping every word break inside a marker non-breaking prevents a marker
 *    from splitting across lines mid-chip whenever there is room on a single
 *    line (so `QuoteChipLayer` gets one rect and paints the chip).
 * 2. `CREDENTIAL_MARKER` (`/\[Credential #(\d+), (\d+) chars\]/g`) matches
 *    ASCII spaces only, so quoting a credential marker produces NBSPs inside
 *    the snippet and can never collide with credential parsing.
 */

import { v4 as uuidv4 } from "uuid";
import { displayTextOf } from "../canonical/skill-row";
import { notificationReplyDisplay } from "../utils/notification-reply";
import {
	QUOTE_SNIPPET_BUDGET,
	parseInlineReplies,
	quoteSnippet,
} from "../utils/reply-utils";

export { QUOTE_SNIPPET_BUDGET, quoteSnippet };

export const QUOTE_NBSP = "\u00A0";
export const QUOTE_NBHYPHEN = "\u2011";
export const QUOTE_OPEN = "\u201C";
export const QUOTE_CLOSE = "\u201D";

/** Custom clipboard MIME carrying full backing replies alongside plain markers. */
export const QUOTE_CLIPBOARD_MIME = "application/x-lo-quotes";
/** Custom drag-and-drop MIME identifying an in-composer quote chip drag. */
export const QUOTE_DRAG_MIME = "application/x-lo-quote-drag";

/**
 * Keep notices distinct from quotes with the same title and index. Undo and
 * clipboard recovery look up the exact marker, including its kind.
 */
export const QUOTE_MARKER_PREFIX = `[Quote${QUOTE_NBSP}#`; // i18n: ignore locale-invariant internal textarea marker grammar hidden behind QuoteChip; localizing would break cross-locale draft binding and regex matching

const NOTICE_MARKER_PREFIX = `[Notice${QUOTE_NBSP}#`; // i18n: ignore locale-invariant internal marker grammar, shared by stored drafts and clipboard recovery
const hasQuoteMarker = (text: string) =>
	text.includes(QUOTE_MARKER_PREFIX) || text.includes(NOTICE_MARKER_PREFIX);

const QUOTE_MARKER_INDEX_RE = /\[(?:Quote|Notice)\u00A0#(\d+):/g;
const QUOTE_MARKER_RE =
	/\[(?:Quote|Notice)\u00A0#(\d+):\u00A0\u201C([^\u201D]*)\u201D\]/g;
const ENDS_WITH_WS_RE = /\s$/;

export type QuoteReply = {
	id: string;
	text: string;
	index?: number;
	sourceRecordId?: string;
};

export type IndexedQuoteReply = QuoteReply & { index: number };

export type QuoteSpan = {
	start: number;
	end: number;
	marker: string;
	reply: IndexedQuoteReply;
	snippet: string;
};

export type QuotePaintSegment =
	| { kind: "plain"; text: string }
	| { kind: "quote"; text: string; span: QuoteSpan };

export type TrackedSelection = {
	touched: boolean;
	start: number;
	end: number;
};

export type SelectionDirection = "forward" | "backward" | "none";

/**
 * Format the non-breaking inline marker placed into the composer `<textarea>`
 * for a backed quote reply.
 */
export function formatQuoteMarker(index: number, text: string): string {
	const notification = notificationReplyDisplay(text);
	const prefix = notification ? NOTICE_MARKER_PREFIX : QUOTE_MARKER_PREFIX;
	const snippet = quoteSnippet(text, notification);
	const nbspSnippet = snippet
		.replace(/ /g, QUOTE_NBSP)
		.replace(/-/g, QUOTE_NBHYPHEN);
	return `${prefix}${index}:${QUOTE_NBSP}${QUOTE_OPEN}${nbspSnippet}${QUOTE_CLOSE}]`; // i18n: ignore locale-invariant internal textarea marker grammar hidden behind QuoteChip; localizing would break cross-locale draft binding and regex matching
}

/**
 * Allocate the next unique 1-based quote index for a composer buffer + replies
 * list so two quotes with identical leading text always get distinct markers.
 */
export function nextQuoteIndex(
	buffer: string,
	replies: readonly Pick<QuoteReply, "index">[],
): number {
	let max = 0;
	for (const reply of replies) {
		if (
			typeof reply.index === "number" &&
			Number.isInteger(reply.index) &&
			reply.index > max
		) {
			max = reply.index;
		}
	}
	if (hasQuoteMarker(buffer)) {
		QUOTE_MARKER_INDEX_RE.lastIndex = 0;
		for (
			let match = QUOTE_MARKER_INDEX_RE.exec(buffer);
			match !== null;
			match = QUOTE_MARKER_INDEX_RE.exec(buffer)
		) {
			const idx = Number.parseInt(match[1], 10);
			if (Number.isFinite(idx) && idx > max) max = idx;
		}
		QUOTE_MARKER_INDEX_RE.lastIndex = 0;
	}
	return max + 1;
}

/**
 * Find every occurrence of a backed inline quote marker in `buffer`, sorted in
 * document order and guaranteed non-overlapping.
 *
 * Matches by exact `formatQuoteMarker(reply.index, reply.text)` so:
 * - copied/pasted duplicates of a quote chip are all found and backed;
 * - two quotes sharing identical leading characters stay distinct via `#N`;
 * - legacy unindexed replies (`index === undefined`) are never matched here.
 */
export function findQuoteSpans(
	buffer: string,
	replies: readonly QuoteReply[],
): QuoteSpan[] {
	if (replies.length === 0 || buffer.length === 0 || !hasQuoteMarker(buffer)) {
		return [];
	}

	const found: QuoteSpan[] = [];
	const seenMarkers = new Set<string>();
	for (const reply of replies) {
		if (typeof reply.index !== "number") continue;
		const indexedReply = reply as IndexedQuoteReply;
		const marker = formatQuoteMarker(indexedReply.index, indexedReply.text);
		if (seenMarkers.has(marker)) continue;
		seenMarkers.add(marker);
		const snippet = quoteSnippet(indexedReply.text);

		let from = 0;
		while (from < buffer.length) {
			const at = buffer.indexOf(marker, from);
			if (at === -1) break;
			found.push({
				start: at,
				end: at + marker.length,
				marker,
				reply: indexedReply,
				snippet,
			});
			from = at + marker.length;
		}
	}

	if (found.length <= 1) return found;

	found.sort((a, b) => a.start - b.start || b.end - a.end);
	const nonOverlapping: QuoteSpan[] = [];
	let cursor = 0;
	for (const span of found) {
		if (span.start < cursor) continue;
		nonOverlapping.push(span);
		cursor = span.end;
	}
	return nonOverlapping;
}

/**
 * Split `buffer` into alternating `plain` and `quote` runs for `QuoteOverlay`
 * and `QuoteChipLayer`.
 */
export function quotePaintPlan(
	buffer: string,
	spans: readonly QuoteSpan[],
): QuotePaintSegment[] {
	if (spans.length === 0) {
		return buffer.length > 0 ? [{ kind: "plain", text: buffer }] : [];
	}
	const out: QuotePaintSegment[] = [];
	let at = 0;
	for (const span of spans) {
		if (span.start < at) continue;
		if (span.start > at) {
			out.push({ kind: "plain", text: buffer.slice(at, span.start) });
		}
		out.push({
			kind: "quote",
			text: buffer.slice(span.start, span.end),
			span,
		});
		at = span.end;
	}
	if (at < buffer.length) {
		out.push({ kind: "plain", text: buffer.slice(at) });
	}
	return out;
}

/**
 * Replace every backed inline quote marker with `"_"` of identical length so
 * downstream sigil parsers (`/`, `@`, `$`) keep exact buffer offsets while
 * NBSPs and text inside a quoted snippet can never trigger a command, mention,
 * or skill expansion.
 *
 * Returns `buffer` by identity (O(1)) when `spans` is empty.
 */
export function maskQuoteMarkers(
	buffer: string,
	spans: readonly QuoteSpan[],
): string {
	if (spans.length === 0) return buffer;
	let out = "";
	let at = 0;
	for (const span of spans) {
		if (span.start < at) continue;
		if (span.start > at) out += buffer.slice(at, span.start);
		out += "_".repeat(span.end - span.start);
		at = span.end;
	}
	if (at < buffer.length) out += buffer.slice(at);
	return out;
}

export type QuotePlaceholderEntry = {
	placeholder: string;
	span: QuoteSpan;
};

/**
 * Replace every backed inline quote marker with a unique, collision-free,
 * identifier-safe placeholder of identical UTF-16 length (`LOQ<nonce>_<i>_...Z`).
 *
 * Used by `planForDraft` so slash planners (`whole`, `splice`, `reassemble`)
 * preserve exact caret offsets, never trigger sigils inside quoted text, and
 * can re-hydrate markers in ANY order (even when `reassemble` moves a later
 * line's `/btw` and its quote ahead of an earlier line's quote).
 */
export function buildQuotePlaceholders(
	buffer: string,
	spans: readonly QuoteSpan[],
): { masked: string; entries: QuotePlaceholderEntry[] } {
	if (spans.length === 0) return { masked: buffer, entries: [] };
	let nonce = 0;
	// i18n: ignore internal non-rendered slash-planner placeholder prefix
	let prefix = `_loq${nonce}_`;
	while (buffer.includes(prefix)) {
		nonce += 1;
		// i18n: ignore internal non-rendered slash-planner placeholder prefix
		prefix = `_loq${nonce}_`;
	}
	let masked = "";
	let at = 0;
	const entries: QuotePlaceholderEntry[] = [];
	for (let i = 0; i < spans.length; i += 1) {
		const span = spans[i];
		if (span.start < at) continue;
		if (span.start > at) masked += buffer.slice(at, span.start);
		const len = span.end - span.start;
		const head = `${prefix}${i}_`;
		let placeholder: string;
		if (head.length + 1 <= len) {
			placeholder = `${head}${"_".repeat(len - head.length - 1)}z`;
		} else {
			// Defensive fallback (real markers are >= 14 chars).
			placeholder = head.slice(0, len);
		}
		entries.push({ placeholder, span });
		masked += placeholder;
		at = span.end;
	}
	if (at < buffer.length) masked += buffer.slice(at);
	return { masked, entries };
}

/**
 * Order-independently re-hydrate quote placeholders created by
 * `buildQuotePlaceholders` back into either raw composer markers (`"marker"`)
 * or wire `<reply-to>...</reply-to>` blocks (`"reply-to"`).
 */
export function restoreQuotePlaceholders(
	text: string,
	entries: readonly QuotePlaceholderEntry[],
	mode: "marker" | "reply-to",
): string {
	if (entries.length === 0 || text.length === 0) return text;
	let out = text;
	for (const { placeholder, span } of entries) {
		if (!out.includes(placeholder)) continue;
		const replacement =
			mode === "reply-to"
				? `<reply-to>${span.reply.text}</reply-to>`
				: span.marker;
		out = out.split(placeholder).join(replacement);
	}
	return out;
}

/**
 * Compute the exact removal window `[removeStart, removeEnd)` for a single span
 * so adjacent horizontal whitespace collapses cleanly without stranding double
 * spaces or leading/trailing orphan spaces on a line.
 */
function removalWindowForSpan(
	buffer: string,
	start: number,
	end: number,
): { removeStart: number; removeEnd: number; caret: number } {
	const before = buffer.slice(0, start);
	const after = buffer.slice(end);
	if (before.endsWith(" ") && after.startsWith(" ")) {
		return { removeStart: start, removeEnd: end + 1, caret: start };
	}
	if ((before === "" || before.endsWith("\n")) && after.startsWith(" ")) {
		return { removeStart: start, removeEnd: end + 1, caret: start };
	}
	if (before.endsWith(" ") && (after === "" || after.startsWith("\n"))) {
		return { removeStart: start - 1, removeEnd: end, caret: start - 1 };
	}
	return { removeStart: start, removeEnd: end, caret: start };
}

/**
 * Remove all backed inline quote markers from `buffer` and normalize spaces at
 * each removal boundary. Used for `rawTypedText` (4th argument to
 * `onSendMessage`) so approval/ask ordinals ignore quoted content.
 */
export function stripQuoteMarkers(
	buffer: string,
	replies: readonly QuoteReply[],
): string {
	const spans = findQuoteSpans(buffer, replies);
	if (spans.length === 0) return buffer;
	let result = buffer;
	for (let i = spans.length - 1; i >= 0; i -= 1) {
		const span = spans[i];
		const { removeStart, removeEnd } = removalWindowForSpan(
			result,
			span.start,
			span.end,
		);
		result = result.slice(0, removeStart) + result.slice(removeEnd);
	}
	return result.trim() === "" ? "" : result;
}

/**
 * Find every syntactically complete quote or notification marker in
 * `buffer` (even without a backing reply list) so insertion and drag-drop never
 * splice one marker inside another.
 */
function rawMarkerRanges(buffer: string): { start: number; end: number }[] {
	if (!hasQuoteMarker(buffer)) return [];
	const out: { start: number; end: number }[] = [];
	QUOTE_MARKER_RE.lastIndex = 0;
	for (
		let match = QUOTE_MARKER_RE.exec(buffer);
		match !== null;
		match = QUOTE_MARKER_RE.exec(buffer)
	) {
		out.push({ start: match.index, end: match.index + match[0].length });
	}
	QUOTE_MARKER_RE.lastIndex = 0;
	return out;
}

/**
 * Insert an inline quote marker at the user's tracked collapsed cursor (or
 * append at the end if the field was untouched or holds a non-collapsed
 * selection, so highlighted draft text is never clobbered).
 */
export function insertQuoteAt(
	buffer: string,
	selection: TrackedSelection | null | undefined,
	reply: IndexedQuoteReply,
): { nextBuffer: string; nextCaret: number; marker: string } {
	const marker = formatQuoteMarker(reply.index, reply.text);
	let offset = buffer.length;
	if (selection?.touched && selection.start === selection.end) {
		offset = Math.max(0, Math.min(selection.start, buffer.length));
		// If the caret somehow landed strictly inside an existing quote marker,
		// snap past its right edge so we never split an existing marker.
		for (const range of rawMarkerRanges(buffer)) {
			if (offset > range.start && offset < range.end) {
				offset = range.end;
				break;
			}
		}
	}

	const before = buffer.slice(0, offset);
	const after = buffer.slice(offset);
	const lead = before.length > 0 && !ENDS_WITH_WS_RE.test(before) ? " " : "";
	const trail = after.startsWith(" ") ? "" : " ";
	const nextBuffer = `${before}${lead}${marker}${trail}${after}`;
	const nextCaret = before.length + lead.length + marker.length + 1;
	return { nextBuffer, nextCaret, marker };
}

/**
 * Atomic unmodified ArrowLeft / ArrowRight step across a backed quote chip.
 * Returns the target caret offset or `null` when native movement should run.
 */
export function quoteArrowTarget(
	spans: readonly QuoteSpan[],
	selStart: number,
	selEnd: number,
	key: "ArrowLeft" | "ArrowRight",
): number | null {
	if (spans.length === 0 || selStart !== selEnd) return null;
	if (key === "ArrowLeft") {
		for (const span of spans) {
			if (selStart > span.start && selStart <= span.end) return span.start;
		}
		return null;
	}
	for (const span of spans) {
		if (selStart >= span.start && selStart < span.end) return span.end;
	}
	return null;
}

/**
 * Atomic Shift+ArrowLeft / Shift+ArrowRight selection extension/contraction
 * across a backed quote chip, preserving the browser's selection direction.
 */
export function quoteShiftArrowTarget(
	spans: readonly QuoteSpan[],
	selStart: number,
	selEnd: number,
	direction: SelectionDirection,
	key: "ArrowLeft" | "ArrowRight",
): { start: number; end: number; direction: "forward" | "backward" } | null {
	if (spans.length === 0) return null;
	const anchor =
		selStart === selEnd
			? selStart
			: direction === "backward"
				? selEnd
				: selStart;
	const focus =
		selStart === selEnd
			? selStart
			: direction === "backward"
				? selStart
				: selEnd;

	let nextFocus: number | null = null;
	if (key === "ArrowLeft") {
		for (const span of spans) {
			if (focus > span.start && focus <= span.end) {
				nextFocus = span.start;
				break;
			}
		}
	} else {
		for (const span of spans) {
			if (focus >= span.start && focus < span.end) {
				nextFocus = span.end;
				break;
			}
		}
	}
	if (nextFocus === null) return null;
	return {
		start: Math.min(anchor, nextFocus),
		end: Math.max(anchor, nextFocus),
		direction: nextFocus < anchor ? "backward" : "forward",
	};
}

/**
 * Snap a caret that landed inside a backed quote chip to its nearest edge, or
 * expand a non-collapsed selection outward to cover any partially intersected
 * quote chip(s), preserving `direction`. Returns `null` if no adjustment needed.
 */
export function snapQuoteSelection(
	spans: readonly QuoteSpan[],
	selStart: number,
	selEnd: number,
	direction: SelectionDirection = "none",
): { start: number; end: number; direction: SelectionDirection } | null {
	if (spans.length === 0) return null;
	if (selStart === selEnd) {
		for (const span of spans) {
			if (selStart > span.start && selStart < span.end) {
				const edge =
					selStart - span.start < span.end - selStart ? span.start : span.end;
				return { start: edge, end: edge, direction };
			}
		}
		return null;
	}
	let nextStart = selStart;
	let nextEnd = selEnd;
	for (const span of spans) {
		if (nextStart > span.start && nextStart < span.end) {
			nextStart = span.start;
		}
		if (nextEnd > span.start && nextEnd < span.end) {
			nextEnd = span.end;
		}
	}
	if (nextStart === selStart && nextEnd === selEnd) return null;
	return { start: nextStart, end: nextEnd, direction };
}

/**
 * Find the backed quote span that a collapsed Backspace or Delete keystroke
 * should atomically remove.
 */
export function quoteDeleteSpan(
	spans: readonly QuoteSpan[],
	selStart: number,
	selEnd: number,
	key: "Backspace" | "Delete",
): QuoteSpan | null {
	if (spans.length === 0 || selStart !== selEnd) return null;
	if (key === "Backspace") {
		for (const span of spans) {
			if (selStart > span.start && selStart <= span.end) return span;
		}
		return null;
	}
	for (const span of spans) {
		if (selStart >= span.start && selStart < span.end) return span;
	}
	return null;
}

/**
 * Remove one quote span from `buffer`, collapsing doubled horizontal spaces
 * (`"a  b"` -> `"a b"`) and clearing lone leftover whitespace when the buffer
 * becomes whitespace-only.
 */
export function removeQuoteSpan(
	buffer: string,
	span: Pick<QuoteSpan, "start" | "end">,
): { nextBuffer: string; nextCaret: number } {
	const { removeStart, removeEnd, caret } = removalWindowForSpan(
		buffer,
		span.start,
		span.end,
	);
	const nextBuffer = buffer.slice(0, removeStart) + buffer.slice(removeEnd);
	if (nextBuffer.trim() === "") {
		return { nextBuffer: "", nextCaret: 0 };
	}
	return { nextBuffer, nextCaret: caret };
}

/**
 * Reposition a quote marker from `fromSpan` to `dropOffset` in `buffer`,
 * adjusting the target offset for the removed span and applying smart spacing.
 * Returns `null` when the drop is a no-op (e.g. dropped back onto itself).
 */
export function moveQuoteSpan(
	buffer: string,
	fromSpan: Pick<QuoteSpan, "start" | "end" | "marker">,
	dropOffset: number,
): { nextBuffer: string; nextCaret: number } | null {
	if (buffer.slice(fromSpan.start, fromSpan.end) !== fromSpan.marker) {
		return null;
	}
	const clampedDrop = Math.max(0, Math.min(dropOffset, buffer.length));
	if (clampedDrop >= fromSpan.start && clampedDrop <= fromSpan.end) {
		return null;
	}

	const { removeStart, removeEnd } = removalWindowForSpan(
		buffer,
		fromSpan.start,
		fromSpan.end,
	);
	const without = buffer.slice(0, removeStart) + buffer.slice(removeEnd);

	let adjusted: number;
	if (clampedDrop <= removeStart) {
		adjusted = clampedDrop;
	} else if (clampedDrop >= removeEnd) {
		adjusted = clampedDrop - (removeEnd - removeStart);
	} else {
		adjusted = removeStart;
	}
	adjusted = Math.max(0, Math.min(adjusted, without.length));

	// Never splice inside another quote marker.
	for (const range of rawMarkerRanges(without)) {
		if (adjusted > range.start && adjusted < range.end) {
			adjusted =
				adjusted - range.start < range.end - adjusted ? range.start : range.end;
			break;
		}
	}

	const before = without.slice(0, adjusted);
	const after = without.slice(adjusted);
	const lead = before.length > 0 && !ENDS_WITH_WS_RE.test(before) ? " " : "";
	const trail = after.startsWith(" ") ? "" : " ";
	const nextBuffer = `${before}${lead}${fromSpan.marker}${trail}${after}`;
	const nextCaret = before.length + lead.length + fromSpan.marker.length + 1;
	if (nextBuffer === buffer) return null;
	return { nextBuffer, nextCaret };
}

/**
 * Repair partial corruption of previously backed quote markers after an OS
 * shortcut (Option+Backspace, Ctrl+W) or autocorrect mutates part of a marker.
 *
 * Uses common-prefix/suffix diff against `prevBuffer` so intact markers and
 * cleanly whole-deleted markers are untouched, while any partially mutated
 * marker remnant is cleanly stripped instead of stranding raw `[Quote #N:...`
 * syntax in the composer.
 */
export function reconcileQuoteEdit(
	prevBuffer: string,
	prevReplies: readonly QuoteReply[],
	nextBuffer: string,
): { nextBuffer: string; repaired: boolean; caretHint?: number } {
	if (prevBuffer === nextBuffer) {
		return { nextBuffer, repaired: false };
	}
	const prevSpans = findQuoteSpans(prevBuffer, prevReplies);
	if (prevSpans.length === 0) {
		return { nextBuffer, repaired: false };
	}

	// Locate the single changed region [prevEditStart, prevEditEnd) ->
	// [nextEditStart, nextEditEnd) via common prefix/suffix scan.
	let prefix = 0;
	const minLen = Math.min(prevBuffer.length, nextBuffer.length);
	while (prefix < minLen && prevBuffer[prefix] === nextBuffer[prefix]) {
		prefix += 1;
	}
	let suffix = 0;
	const maxSuffix = minLen - prefix;
	while (
		suffix < maxSuffix &&
		prevBuffer[prevBuffer.length - 1 - suffix] ===
			nextBuffer[nextBuffer.length - 1 - suffix]
	) {
		suffix += 1;
	}
	const prevEditStart = prefix;
	const prevEditEnd = prevBuffer.length - suffix;
	const nextEditStart = prefix;
	const nextEditEnd = nextBuffer.length - suffix;

	// Collect surviving partial remnants in `nextBuffer` coordinates.
	const delta = nextBuffer.length - prevBuffer.length;
	const remnants: { start: number; end: number }[] = [];
	for (const span of prevSpans) {
		// Completely outside the edited region: untouched.
		if (span.end <= prevEditStart || span.start >= prevEditEnd) continue;
		// Completely deleted inside the edited region: no remnant left.
		if (prevEditStart <= span.start && span.end <= prevEditEnd) continue;
		// If this exact marker still survives intact at its original start or at
		// its edit-shifted start, the edit happened beside the chip (e.g. typing
		// `[` or pasting `[foo]` immediately before `[Quote #N: ...]`), not inside
		// it — common-prefix scanning simply stepped across shared leading chars.
		if (
			nextBuffer.startsWith(span.marker, span.start) ||
			(span.start + delta >= 0 &&
				nextBuffer.startsWith(span.marker, span.start + delta))
		) {
			continue;
		}

		const hasLeft = span.start < prevEditStart && prevEditStart < span.end;
		const hasRight = prevEditEnd > span.start && prevEditEnd < span.end;
		if (hasLeft && hasRight) {
			// Edit landed strictly inside one marker. If it was a pure deletion,
			// strip the whole broken marker; if text was inserted inside it, keep
			// the newly typed text and strip both broken halves around it.
			const rightEnd = nextEditEnd + (span.end - prevEditEnd);
			if (nextEditStart === nextEditEnd) {
				remnants.push({ start: span.start, end: rightEnd });
			} else {
				remnants.push({ start: span.start, end: nextEditStart });
				remnants.push({ start: nextEditEnd, end: rightEnd });
			}
		} else if (hasLeft) {
			remnants.push({ start: span.start, end: prevEditStart });
		} else if (hasRight) {
			remnants.push({
				start: nextEditEnd,
				end: nextEditEnd + (span.end - prevEditEnd),
			});
		}
	}

	if (remnants.length === 0) {
		return { nextBuffer, repaired: false };
	}

	// Remove remnants right-to-left so earlier indices stay valid.
	remnants.sort((a, b) => a.start - b.start);
	let repaired = nextBuffer;
	let caretHint: number | undefined;
	for (let i = remnants.length - 1; i >= 0; i -= 1) {
		const r = remnants[i];
		if (r.start >= r.end) continue;
		const removed = removeQuoteSpan(repaired, r);
		repaired = removed.nextBuffer;
		caretHint = removed.nextCaret;
	}
	return { nextBuffer: repaired, repaired: true, caretHint };
}

/**
 * Renumber any indexed replies in `incomingReplies` whose `#N` collides with
 * indices already present in `existingText` or `existingReplies`, rewriting
 * their markers in `incomingText` in one simultaneous pass.
 */
export function remapConflictingQuoteIndices<T extends QuoteReply>(
	incomingText: string,
	incomingReplies: readonly T[],
	existingText: string,
	existingReplies: readonly QuoteReply[],
): { text: string; replies: T[] } {
	if (incomingReplies.length === 0) {
		return { text: incomingText, replies: [] };
	}

	const used = new Set<number>();
	let maxIdx = 0;
	for (const r of existingReplies) {
		if (typeof r.index === "number" && r.index > 0) {
			used.add(r.index);
			if (r.index > maxIdx) maxIdx = r.index;
		}
	}
	if (hasQuoteMarker(existingText)) {
		QUOTE_MARKER_INDEX_RE.lastIndex = 0;
		for (
			let m = QUOTE_MARKER_INDEX_RE.exec(existingText);
			m !== null;
			m = QUOTE_MARKER_INDEX_RE.exec(existingText)
		) {
			const idx = Number.parseInt(m[1], 10);
			if (Number.isFinite(idx) && idx > 0) {
				used.add(idx);
				if (idx > maxIdx) maxIdx = idx;
			}
		}
		QUOTE_MARKER_INDEX_RE.lastIndex = 0;
	}
	for (const r of incomingReplies) {
		if (typeof r.index === "number" && r.index > maxIdx) maxIdx = r.index;
	}
	if (hasQuoteMarker(incomingText)) {
		QUOTE_MARKER_INDEX_RE.lastIndex = 0;
		for (
			let m = QUOTE_MARKER_INDEX_RE.exec(incomingText);
			m !== null;
			m = QUOTE_MARKER_INDEX_RE.exec(incomingText)
		) {
			const idx = Number.parseInt(m[1], 10);
			if (Number.isFinite(idx) && idx > maxIdx) maxIdx = idx;
		}
		QUOTE_MARKER_INDEX_RE.lastIndex = 0;
	}

	const markerReplacements = new Map<string, string>();
	const remappedReplies: T[] = [];
	for (const reply of incomingReplies) {
		if (typeof reply.index !== "number") {
			remappedReplies.push(reply);
			continue;
		}
		if (!used.has(reply.index)) {
			used.add(reply.index);
			remappedReplies.push(reply);
			continue;
		}
		maxIdx += 1;
		const nextIndex = maxIdx;
		used.add(nextIndex);
		const oldMarker = formatQuoteMarker(reply.index, reply.text);
		const newMarker = formatQuoteMarker(nextIndex, reply.text);
		markerReplacements.set(oldMarker, newMarker);
		remappedReplies.push({ ...reply, index: nextIndex });
	}

	if (markerReplacements.size === 0) {
		return { text: incomingText, replies: remappedReplies };
	}

	// Simultaneous single-pass replacement over all matched incoming spans so
	// swapping indices (e.g. #1 -> #2 while #2 exists) never double-rewrites.
	const spans = findQuoteSpans(incomingText, incomingReplies);
	if (spans.length === 0) {
		return { text: incomingText, replies: remappedReplies };
	}
	let out = "";
	let at = 0;
	for (const span of spans) {
		if (span.start > at) out += incomingText.slice(at, span.start);
		out += markerReplacements.get(span.marker) ?? span.marker;
		at = span.end;
	}
	if (at < incomingText.length) out += incomingText.slice(at);
	return { text: out, replies: remappedReplies };
}

/**
 * Convert a serialized send payload containing `<reply-to>...</reply-to>`
 * (leading or interleaved, including `$skill` payloads whose expanded skill
 * bodies must stay out of the composer box) back into an inline composer draft
 * `{ currentInput, replies }` with indexed quote markers at exact positions.
 */
export function payloadToInlineDraft(
	text: string,
	mintId: () => string = uuidv4,
): { currentInput: string; replies: IndexedQuoteReply[] } {
	const visible = displayTextOf(text);
	const segments = parseInlineReplies(visible);
	if (!segments.some((segment) => segment.kind === "quote")) {
		return { currentInput: visible, replies: [] };
	}

	let nextIdx = nextQuoteIndex(visible, []);
	const replies: IndexedQuoteReply[] = [];
	let currentInput = "";
	for (const segment of segments) {
		if (segment.kind === "text") {
			currentInput += segment.text;
		} else {
			const index = nextIdx;
			nextIdx += 1;
			const reply: IndexedQuoteReply = {
				id: mintId(),
				text: segment.text,
				index,
			};
			replies.push(reply);
			currentInput += formatQuoteMarker(index, segment.text);
		}
	}
	return { currentInput, replies };
}

/* -------------------------------------------------------------------------- */
/* Bounded per-conversation in-memory graveyard                               */
/* -------------------------------------------------------------------------- */

const QUOTE_GRAVEYARD_MAX_PER_CONVERSATION = 64;
const QUOTE_GRAVEYARD_MAX_CONVERSATIONS = 64;

type GraveyardEntry = {
	text: string;
	index: number;
	sourceRecordId?: string;
};

const quoteGraveyard = new Map<string, Map<string, GraveyardEntry>>();

/**
 * Remember indexed quote replies in a bounded per-conversation LRU graveyard so
 * Cut+Paste, Undo, and same-session ArrowUp history recall can resurrect their
 * full backing text when a marker reappears in the buffer.
 */
export function rememberQuoteGraveyard(
	conversationId: string,
	replies: readonly QuoteReply[],
): void {
	if (!conversationId || replies.length === 0) return;
	let bucket = quoteGraveyard.get(conversationId);
	if (!bucket) {
		if (quoteGraveyard.size >= QUOTE_GRAVEYARD_MAX_CONVERSATIONS) {
			const oldestConv = quoteGraveyard.keys().next().value;
			if (oldestConv !== undefined) quoteGraveyard.delete(oldestConv);
		}
		bucket = new Map();
		quoteGraveyard.set(conversationId, bucket);
	} else {
		// Refresh conversation recency.
		quoteGraveyard.delete(conversationId);
		quoteGraveyard.set(conversationId, bucket);
	}

	for (const reply of replies) {
		if (typeof reply.index !== "number") continue;
		const marker = formatQuoteMarker(reply.index, reply.text);
		if (bucket.has(marker)) bucket.delete(marker);
		bucket.set(marker, {
			text: reply.text,
			index: reply.index,
			...(reply.sourceRecordId !== undefined
				? { sourceRecordId: reply.sourceRecordId }
				: {}),
		});
		if (bucket.size > QUOTE_GRAVEYARD_MAX_PER_CONVERSATION) {
			const oldestMarker = bucket.keys().next().value;
			if (oldestMarker !== undefined) bucket.delete(oldestMarker);
		}
	}
}

/**
 * Resurrect any quote markers present in `buffer` that are missing from
 * `currentReplies` by looking them up in `conversationId`'s graveyard.
 *
 * Returns `currentReplies` by identity when nothing needed resurrection.
 */
export function resurrectQuotesFromGraveyard(
	conversationId: string,
	buffer: string,
	currentReplies: readonly QuoteReply[],
	mintId: () => string = uuidv4,
): QuoteReply[] {
	if (!conversationId || !hasQuoteMarker(buffer)) {
		return currentReplies as QuoteReply[];
	}
	const bucket = quoteGraveyard.get(conversationId);
	if (!bucket || bucket.size === 0) return currentReplies as QuoteReply[];

	const activeMarkers = new Set<string>();
	for (const reply of currentReplies) {
		if (typeof reply.index === "number") {
			activeMarkers.add(formatQuoteMarker(reply.index, reply.text));
		}
	}

	const resurrected: QuoteReply[] = [];
	const addedMarkers = new Set<string>();
	QUOTE_MARKER_RE.lastIndex = 0;
	for (
		let match = QUOTE_MARKER_RE.exec(buffer);
		match !== null;
		match = QUOTE_MARKER_RE.exec(buffer)
	) {
		const marker = match[0];
		if (activeMarkers.has(marker) || addedMarkers.has(marker)) continue;
		const entry = bucket.get(marker);
		if (!entry) continue;
		addedMarkers.add(marker);
		resurrected.push({
			id: mintId(),
			text: entry.text,
			index: entry.index,
			...(entry.sourceRecordId !== undefined
				? { sourceRecordId: entry.sourceRecordId }
				: {}),
		});
	}
	QUOTE_MARKER_RE.lastIndex = 0;

	if (resurrected.length === 0) return currentReplies as QuoteReply[];
	return [...currentReplies, ...resurrected];
}

/** Clear graveyard entries (intended for tests and conversation cleanup). */
export function clearQuoteGraveyard(conversationId?: string): void {
	if (conversationId === undefined) {
		quoteGraveyard.clear();
	} else {
		quoteGraveyard.delete(conversationId);
	}
}

/**
 * Filter `replies` down to legacy unindexed replies plus indexed replies whose
 * marker is still referenced in `buffer`. Returns `replies` by identity when
 * nothing changed.
 */
export function pruneOrphanedInlineReplies<T extends QuoteReply>(
	buffer: string,
	replies: readonly T[],
): T[] {
	if (replies.length === 0) return replies as T[];
	let dropped = false;
	const kept: T[] = [];
	for (const reply of replies) {
		if (typeof reply.index !== "number") {
			kept.push(reply);
			continue;
		}
		const marker = formatQuoteMarker(reply.index, reply.text);
		if (buffer.includes(marker)) {
			kept.push(reply);
		} else {
			dropped = true;
		}
	}
	return dropped ? kept : (replies as T[]);
}
