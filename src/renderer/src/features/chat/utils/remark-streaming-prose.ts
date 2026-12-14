import type { remark } from "remark";
import type { Processor } from "unified";

type Root = ReturnType<typeof remark.parse>;
type Paragraph = Extract<Root["children"][number], { type: "paragraph" }>;

// Only a single unindented prose line. The alphabet excludes every block and
// inline construct except stars and GFM's bare www. links (no /, @, & or <).
const PROSE_START = /^[\p{L}*]/u;
const OTHER = /[^\p{L}\p{N}\p{M} *.,!?;:'"()…‘’“”–—-]/u;
const AUTOLINK = /www\./i;
// Both runs must have just one role: space or start before the opener, space,
// punctuation or end after the closer, words inside. ANY other star (including
// a longer run or nesting) rejects the whole line, not just the unmatched part.
const STRONG_OR_STRAY =
	/(?<=^| )\*\*([a-zA-Z0-9]+(?: +[a-zA-Z0-9]+)*)\*\*(?=$|[ .,!?;:])|\*/g;

const point = (offset: number) => ({ line: 1, column: offset + 1, offset });
const position = (start: number, end: number) => ({
	start: point(start),
	end: point(end),
});

function prose(value: string): Root | undefined {
	if (
		!PROSE_START.test(value) ||
		value.endsWith(" ") ||
		OTHER.test(value) ||
		AUTOLINK.test(value)
	)
		return;

	const text = (start: number, end: number) => ({
		type: "text" as const,
		value: value.slice(start, end),
		position: position(start, end),
	});
	const children: Paragraph["children"] = [];
	let cursor = 0;
	for (const match of value.matchAll(STRONG_OR_STRAY)) {
		if (!match[1]) return;
		const start = match.index;
		const end = start + match[0].length;
		if (cursor < start) children.push(text(cursor, start));
		children.push({
			type: "strong",
			children: [text(start + 2, end - 2)],
			position: position(start, end),
		});
		cursor = end;
	}
	if (cursor < value.length) children.push(text(cursor, value.length));
	return {
		type: "root",
		children: [
			{ type: "paragraph", children, position: position(0, value.length) },
		],
		position: position(0, value.length),
	};
}

/**
 * Skip only tokenization. An underline arriving on the next line can turn the
 * whole paragraph into a heading, so recheck the full optimistic display on
 * every append or edit. ReactMarkdown still owns transforms, ink and keys.
 */
export function remarkStreamingProse(this: Processor) {
	const parse = this.parser;
	if (parse) this.parser = (value, file) => prose(value) ?? parse(value, file);
}
