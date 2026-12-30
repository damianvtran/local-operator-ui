import type { Reply } from "@shared/store/conversation-input-store";
import { v4 as uuidv4 } from "uuid";
import { notificationReplyDisplay } from "./notification-reply";

/*
 * One reply block, as `buildSendPayload` writes it: the markup at the START of
 * the payload, with block text that may span several lines.
 *
 * Two properties here are load-bearing, and the scan was wrong about both.
 *
 * DOTALL. `[\s\S]` rather than `.` because `.` never crosses a newline.
 * The quote path deliberately does not truncate (a quote is a claim about what
 * was said), so a quoted turn is routinely several paragraphs; with `.` nothing
 * matched, `remainingContent` was the whole payload, and the sent row painted
 * `<reply-to>...</reply-to>` as literal text at reading weight - the exact
 * defect this split exists to remove, in the common case rather than an edge.
 * The reader's own drag reaches the same scan by a second route:
 * `selection.toString()` carries the newline between two visual lines.
 *
 * THE ANCHOR. `buildSendPayload` is the only writer of this markup in the
 * product and it always PREFIXES it - one block per staged reply, newline
 * joined, then the typed words - so an occurrence anywhere else is not
 * transport. Matching the tag anywhere rewrote prose: an assistant answer (this
 * codebase's own sessions discuss this wire format) that recites
 * `<reply-to>x</reply-to>` had that text deleted from its body and re-painted
 * as a quote block labelled "Replying to", which is a rendering lie of the same
 * family. Reading only the leading run makes that impossible by construction
 * and loses nothing legitimate, including the echoed prompt the assistant row
 * documents - an echo of a payload is a leading run too.
 *
 * `\s*` after the anchor also eats the newline `buildSendPayload` joins stacked
 * blocks with, so a run of blocks stays one run however many are staged, and it
 * leaves leading blank lines outside the quote rather than inside it.
 *
 * Non-greedy, and anchored is not greedy: a quoted body that itself mentions
 * `<reply-to>` keeps those words. A literal `</reply-to>` inside a quoted body
 * is the format's own limit - the tag is not escapable, so the scan closes the
 * block at the first one - and it is pinned as that rather than papered over in
 * `scripts/message-quote.test.mjs`.
 *
 * Not global, so `exec` is not stateful here and no `lastIndex` survives a call;
 * the loop advances by slicing, which is the anchored scan's own measure of how
 * much of the string is transport.
 */
const REPLY_BLOCK = /^\s*<reply-to>([\s\S]*?)<\/reply-to>/;
const LEADING_BLANK_LINES = /^(?:[ \t]*(?:\r\n?|\n))+/;

const trimMarkdownReplyBody = (rest: string): string =>
	rest.trimEnd().replace(LEADING_BLANK_LINES, "");

/** Same Markdown body as parseReplies, without allocating render-only quote IDs. */
export const markdownReplyBody = (content: string): string =>
	trimMarkdownReplyBody(splitReplyPrefix(content).rest);

/**
 * The leading quote markup a payload carries, and the payload after it.
 *
 * The same boundary `parseReplies` splits on, exposed as a SPLIT rather than as
 * parsed replies for the callers that need the markup itself: a reader that
 * rebuilds the payload from what it read (the `$skill` row's own text, which a
 * re-send has to be able to re-assemble) needs the run verbatim, and a reader
 * that only wants the words takes `rest`.
 *
 * `prefix` keeps the whitespace BETWEEN stacked blocks — it is part of how
 * `buildSendPayload` writes the run — while `rest` keeps whatever whitespace
 * follows the last block, which is where the speaker's own words begin.
 */
export const splitReplyPrefix = (
	content: string,
): { prefix: string; rest: string } => {
	let rest = content;
	for (;;) {
		const match = REPLY_BLOCK.exec(rest);
		if (match === null) break;
		rest = rest.slice(match[0].length);
	}
	return { prefix: content.slice(0, content.length - rest.length), rest };
};

/**
 * The reply markup a payload carries, and the payload without it.
 *
 * Shared by the canonical transcript and the legacy `message-paper.tsx` path,
 * so this rule is what both of them render by.
 */
export const parseReplies = (
	content: string,
	{ markdown = false }: { markdown?: boolean } = {},
): { replies: Reply[]; remainingContent: string } => {
	const replies: Reply[] = [];
	let rest = content;

	for (;;) {
		// Anchored, so this cannot run past the transport prefix and start
		// consuming prose that happens to quote the tags.
		const match = REPLY_BLOCK.exec(rest);
		if (match === null) {
			break;
		}
		// This is the part of the match that is inside the tag
		replies.push({ id: uuidv4(), text: match[1] });
		rest = rest.slice(match[0].length);
	}

	// Whatever follows the run is the speaker's own words; the whitespace the
	// run left behind - the join newline, any blank line - is not content.
	// The first nonblank line's indentation can make it a code example.
	// Other callers (notably the composer) still want trimmed plain text.
	return {
		replies,
		remainingContent: markdown ? trimMarkdownReplyBody(rest) : rest.trim(),
	};
};

/**
 * Display-unit budget for an inline quote snippet (before the ellipsis when
 * truncated). Wide East Asian glyphs and emoji count as 2 units so CJK/emoji
 * quotes keep roughly the same rendered width as Latin ones.
 */
export const QUOTE_SNIPPET_BUDGET = 26;

const EXTENDED_PICTOGRAPHIC = /\p{Extended_Pictographic}/u;

function codePointDisplayUnits(char: string): number {
	const cp = char.codePointAt(0);
	if (cp === undefined) return 0;
	// Zero-width joiners and variation selectors do not consume visual width.
	if (cp === 0x200d || cp === 0xfe0e || cp === 0xfe0f) return 0;
	// Regional indicator symbols (flags) and pictographic emoji render wide.
	if ((cp >= 0x1f1e6 && cp <= 0x1f1ff) || EXTENDED_PICTOGRAPHIC.test(char)) {
		return 2;
	}
	// East Asian Wide and Fullwidth ranges (CJK, Hiragana, Katakana, Hangul).
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		cp === 0x2329 ||
		cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0x303e) ||
		(cp >= 0x3040 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x20000 && cp <= 0x2fffd) ||
		(cp >= 0x30000 && cp <= 0x3fffd)
	) {
		return 2;
	}
	return 1;
}

/**
 * Condense arbitrary quoted text into a single-line snippet for an inline chip.
 *
 * Literal right double quotation marks (`”`) are replaced with ASCII `"` so the
 * composer marker's closing delimiter (`”]`) can never appear inside a snippet.
 */
export function quoteSnippet(
	text: string,
	notification = notificationReplyDisplay(text),
): string {
	const collapsed = (notification?.title ?? text)
		.trim()
		.replace(/\s+/g, " ")
		.replace(/\u201D/g, '"');
	if (!collapsed) return "";
	const chars = Array.from(collapsed);
	let total = 0;
	for (const ch of chars) total += codePointDisplayUnits(ch);
	if (total <= QUOTE_SNIPPET_BUDGET) return collapsed;

	const limit = QUOTE_SNIPPET_BUDGET - 1;
	let used = 0;
	let out = "";
	for (const ch of chars) {
		const width = codePointDisplayUnits(ch);
		if (used + width > limit) break;
		out += ch;
		used += width;
	}
	// Never strand a trailing space or ZWJ immediately before the ellipsis.
	return `${out.replace(TRAILING_WS_OR_ZWJ_RE, "")}\u2026`;
}

export type InlineReplySegment =
	| { kind: "text"; text: string }
	| { kind: "quote"; text: string };

const TRAILING_WS_OR_ZWJ_RE = /[\s\u200D]+$/u;
const LEADING_HSPACE_RE = /^[ \t]+/;
const LEADING_NEWLINES_RE = /^\n+/;
const TRAILING_HSPACE_RE = /[ \t]+$/;

const REPLY_OPEN = "<reply-to>";
const REPLY_CLOSE = "</reply-to>";

/**
 * Scan a fenced code block starting at `lineStart` (`content[lineStart]` is the
 * start of a line). Returns the index immediately after the closing fence line
 * (or `content.length` if the fence runs to EOF), or `-1` if `lineStart` does
 * not open a CommonMark fence.
 */
function scanFencedCodeBlock(content: string, lineStart: number): number {
	let i = lineStart;
	let spaces = 0;
	while (i < content.length && content[i] === " " && spaces < 3) {
		i += 1;
		spaces += 1;
	}
	const marker = content[i];
	if (marker !== "`" && marker !== "~") return -1;
	let fenceLen = 0;
	while (i < content.length && content[i] === marker) {
		i += 1;
		fenceLen += 1;
	}
	if (fenceLen < 3) return -1;

	const lineEnd = content.indexOf("\n", i);
	const infoEnd = lineEnd === -1 ? content.length : lineEnd;
	// CommonMark: backtick fence info strings cannot contain backticks.
	if (marker === "`" && content.slice(i, infoEnd).includes("`")) return -1;
	if (lineEnd === -1) return content.length;

	let cursor = lineEnd + 1;
	while (cursor < content.length) {
		const nextNl = content.indexOf("\n", cursor);
		const endOfLine = nextNl === -1 ? content.length : nextNl;
		let j = cursor;
		let closeSpaces = 0;
		while (j < endOfLine && content[j] === " " && closeSpaces < 3) {
			j += 1;
			closeSpaces += 1;
		}
		let closeLen = 0;
		while (j < endOfLine && content[j] === marker) {
			j += 1;
			closeLen += 1;
		}
		if (closeLen >= fenceLen) {
			while (
				j < endOfLine &&
				(content[j] === " " || content[j] === "\t" || content[j] === "\r")
			) {
				j += 1;
			}
			if (j === endOfLine) {
				return nextNl === -1 ? content.length : nextNl + 1;
			}
		}
		if (nextNl === -1) break;
		cursor = nextNl + 1;
	}
	return content.length;
}

/**
 * Scan an inline code span starting at a backtick run at `pos`. Returns the
 * index immediately after the matching closing backtick run, or `-1` if no
 * matching closer exists before a blank-line paragraph break. A clipped
 * excerpt can run out before the closing ticks, just like a fenced block.
 */
function scanInlineCodeSpan(
	content: string,
	pos: number,
	truncated: boolean,
): number {
	let ticks = 0;
	while (pos + ticks < content.length && content[pos + ticks] === "`") {
		ticks += 1;
	}
	let cursor = pos + ticks;
	while (cursor < content.length) {
		// CommonMark inline code spans cannot cross a blank line.
		if (content[cursor] === "\n" && content[cursor + 1] === "\n") return -1;
		if (content[cursor] === "`") {
			let run = 0;
			while (cursor + run < content.length && content[cursor + run] === "`") {
				run += 1;
			}
			if (run === ticks) return cursor + run;
			cursor += run;
			continue;
		}
		cursor += 1;
	}
	return truncated ? content.length : -1;
}

/**
 * Parse `<reply-to>...</reply-to>` blocks anywhere in a user message while
 * leaving occurrences inside fenced code blocks and inline code spans verbatim.
 *
 * Unlike `parseReplies` (which is anchored to the leading prefix and stays the
 * authority for assistant rows and legacy callers), this supports interleaved
 * inline quotes placed before, between, and after prose.
 */
export function parseInlineReplies(
	content: string,
	{ truncated = false }: { truncated?: boolean } = {},
): InlineReplySegment[] {
	if (!content) return [];
	if (!content.includes(truncated ? "<" : REPLY_OPEN)) {
		return [{ kind: "text", text: content }];
	}

	const segments: InlineReplySegment[] = [];
	let plainStart = 0;
	let pos = 0;

	const flushPlain = (end: number) => {
		if (end <= plainStart) return;
		const text = content.slice(plainStart, end);
		const prev = segments[segments.length - 1];
		if (prev && prev.kind === "text") {
			prev.text += text;
		} else {
			segments.push({ kind: "text", text });
		}
	};

	while (pos < content.length) {
		if (pos === 0 || content[pos - 1] === "\n") {
			const fenceEnd = scanFencedCodeBlock(content, pos);
			if (fenceEnd !== -1) {
				pos = fenceEnd;
				continue;
			}
		}
		if (content[pos] === "`") {
			const codeEnd = scanInlineCodeSpan(content, pos, truncated);
			if (codeEnd !== -1) {
				pos = codeEnd;
				continue;
			}
			// Skip the unmatched backtick run as plain text so we don't re-scan
			// shorter prefixes of the same run.
			while (pos < content.length && content[pos] === "`") pos += 1;
			continue;
		}
		// A cut can leave just the start of the next opener, even a lone
		// `<`. Only drop a matching suffix outside protected code spans.
		if (
			truncated &&
			content[pos] === "<" &&
			REPLY_OPEN.startsWith(content.slice(pos))
		) {
			flushPlain(pos);
			return segments;
		}
		if (content.startsWith(REPLY_OPEN, pos)) {
			const bodyStart = pos + REPLY_OPEN.length;
			const closeIdx = content.indexOf(REPLY_CLOSE, bodyStart);
			if (closeIdx !== -1) {
				flushPlain(pos);
				segments.push({
					kind: "quote",
					text: content.slice(bodyStart, closeIdx),
				});
				pos = closeIdx + REPLY_CLOSE.length;
				plainStart = pos;
				continue;
			}
			// A bounded excerpt can end inside the quote or its closing tag.
			// Recover only here, AFTER the code guards; an unmatched opener in
			// a complete message is still literal text.
			if (truncated) {
				flushPlain(pos);
				const tail = content.lastIndexOf("<");
				const end =
					tail >= bodyStart && REPLY_CLOSE.startsWith(content.slice(tail))
						? tail
						: content.length;
				const text = content.slice(bodyStart, end);
				if (text.trim()) segments.push({ kind: "quote", text });
				return segments;
			}
		}
		pos += 1;
	}

	flushPlain(content.length);
	return segments;
}

export type InlineQuoteEntry = {
	index: number;
	text: string;
	snippet: string;
};

export const INLINE_QUOTE_SENTINEL_END = "\uE001";

function normalizeStrippedSegments(
	segments: readonly InlineReplySegment[],
): string {
	let out = "";
	let prevWasQuote = false;
	for (const segment of segments) {
		if (segment.kind === "quote") {
			prevWasQuote = true;
			continue;
		}
		let chunk = segment.text;
		if (prevWasQuote) {
			if (out === "" || out.endsWith("\n")) {
				// Leading quote(s) on the message or on a line: drop the separator
				// space or newline that immediately followed the removed block.
				chunk = chunk.replace(LEADING_HSPACE_RE, "");
				if (out === "" && chunk.startsWith("\n")) {
					chunk = chunk.replace(LEADING_NEWLINES_RE, "");
				}
			} else if (out.endsWith(" ") && chunk.startsWith(" ")) {
				chunk = chunk.slice(1);
			} else if (out.endsWith(" ") && chunk.startsWith("\n")) {
				out = out.slice(0, -1);
			}
			prevWasQuote = false;
		}
		out += chunk;
	}
	if (prevWasQuote) {
		out = out.replace(TRAILING_HSPACE_RE, "");
	}
	return out.trim();
}

/**
 * Extract inline `<reply-to>` blocks from a user message and replace each with
 * a collision-free private-use sentinel so `remarkInlineQuotes` can turn only
 * genuine quote blocks into inline `<QuoteChip>` elements inside the rendered
 * Markdown tree without touching code fences or inline code spans.
 */
export function extractInlineQuotes(
	content: string,
	options?: { truncated?: boolean },
): {
	markdown: string;
	quotes: InlineQuoteEntry[];
	plainBody: string;
	sentinelPrefix: string;
} {
	const segments = parseInlineReplies(content, options);
	const hasQuote = segments.some((segment) => segment.kind === "quote");
	if (!hasQuote) {
		// A cut first opener can leave only plain text. Use the scanned
		// segment, not the original input, or the fragment comes back.
		const markdown = segments[0]?.text ?? "";
		return {
			markdown,
			quotes: [],
			plainBody: markdown.trim(),
			sentinelPrefix: "",
		};
	}

	let sentinelPrefix = "\uE000LOQ:";
	let salt = 1;
	while (content.includes(sentinelPrefix)) {
		sentinelPrefix = `\uE000LOQ${salt}:`;
		salt += 1;
	}

	const quotes: InlineQuoteEntry[] = [];
	let markdown = "";
	for (const segment of segments) {
		if (segment.kind === "text") {
			markdown += segment.text;
		} else {
			const index = quotes.length;
			quotes.push({
				index,
				text: segment.text,
				snippet: quoteSnippet(
					segment.text,
					notificationReplyDisplay(segment.text, options?.truncated),
				),
			});
			markdown += `${sentinelPrefix}${index}${INLINE_QUOTE_SENTINEL_END}`;
		}
	}

	return {
		markdown,
		quotes,
		plainBody: normalizeStrippedSegments(segments),
		sentinelPrefix,
	};
}

/**
 * Remove all inline `<reply-to>...</reply-to>` blocks from a user message
 * (preserving fenced code blocks and inline code spans) and normalize the
 * whitespace left around each removed block.
 */
export function stripInlineReplies(content: string): string {
	const segments = parseInlineReplies(content);
	if (!segments.some((segment) => segment.kind === "quote")) return content;
	return normalizeStrippedSegments(segments);
}
