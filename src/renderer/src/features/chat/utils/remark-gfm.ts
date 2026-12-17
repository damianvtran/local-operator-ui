/**
 * Shared GFM plugin wrapper requiring double tildes (`~~...~~`) for
 * strikethrough across every markdown parser and renderer in the app.
 *
 * WHY `singleTilde: false`. Upstream `remark-gfm` defaults to
 * `{ singleTilde: true }` (GFM 6.5). In micromark's strikethrough tokenizer,
 * `(` and `$` are both classified as punctuation, so prose containing two
 * approximation tildes like `(~$205–$235/mo) ... (~$342–$372/mo)` pairs both
 * lone `~` characters as an opener/closer, strikes through every word between
 * them, and swallows both `~` glyphs. The same false positive hits home paths
 * (`Check ~/a and (~/b)`) and numeric ranges (`5~10ms ... 15~20ms`).
 *
 * Requiring double tildes (`~~...~~`) eliminates those false positives while
 * preserving explicit strikethrough (`~~deprecated~~`), GFM tables, task
 * lists, autolink literals, footnotes, and Canvas WYSIWYG round-trips. It also
 * aligns react-markdown / unified with every other parser in Local Operator:
 * `markdown-remend.ts`, CodeMirror's `@lezer/markdown`, and the TUI's
 * `rich.markdown`.
 */
import upstreamRemarkGfm, { type Options } from "remark-gfm";
import type { Processor } from "unified";

export const REMARK_GFM_OPTIONS = Object.freeze({
	singleTilde: false,
} satisfies Options);

export function remarkGfm(
	this: Processor,
	options?: Options | null | undefined,
): undefined {
	const mergedOptions: Options = options
		? {
				...options,
				singleTilde: options.singleTilde ?? REMARK_GFM_OPTIONS.singleTilde,
			}
		: REMARK_GFM_OPTIONS;
	return upstreamRemarkGfm.call(this, mergedOptions);
}
