/**
 * Pure remark plugin that turns private-use inline quote sentinels produced by
 * `extractInlineQuotes` into internal `#lo-quote/<index>` link nodes inside
 * mdast `text` nodes (never touching `code` or `inlineCode` nodes).
 *
 * Mirrors `credential-citation-remark.ts`: kept DOM/React-free so unit tests
 * can run it over real mdast trees and assert anti-spoofing and code-span
 * preservation directly.
 */

import {
	INLINE_QUOTE_SENTINEL_END,
	type InlineQuoteEntry,
} from "../utils/reply-utils";
import type { MdastNode } from "./credential-citation-remark";

export const INLINE_QUOTE_HREF_PREFIX = "#lo-quote/";

/** Non-authorable hast attribute stamped exclusively by `remarkInlineQuotes`. */
export const INLINE_QUOTE_VERIFIED_ATTR = "data-lo-quote-verified";

type QuoteMdastNode = MdastNode & {
	data?: { hProperties?: Record<string, string> };
};

const QUOTE_INDEX_DIGITS = /^\d+$/;

export function quoteHref(index: number): string {
	return `${INLINE_QUOTE_HREF_PREFIX}${index}`;
}

export function quoteIndexFromHref(href: string | undefined): number | null {
	if (!href || !href.startsWith(INLINE_QUOTE_HREF_PREFIX)) return null;
	const rest = href.slice(INLINE_QUOTE_HREF_PREFIX.length);
	if (!QUOTE_INDEX_DIGITS.test(rest)) return null;
	return Number.parseInt(rest, 10);
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type RemarkInlineQuotesOptions = {
	quotes?: readonly InlineQuoteEntry[];
	sentinelPrefix?: string;
};

/**
 * Walk mdast `text` nodes and replace `${sentinelPrefix}<index>\uE001` tokens
 * with link nodes `#lo-quote/<index>` carrying `title: quote.text` and child
 * text `quote.snippet`. `code` and `inlineCode` nodes hold their source in
 * `value` with no `children`, so they are never visited or rewritten.
 */
export const remarkInlineQuotes =
	(options?: RemarkInlineQuotesOptions) =>
	(tree: MdastNode): void => {
		const quotes = options?.quotes;
		const sentinelPrefix = options?.sentinelPrefix;
		if (!quotes || quotes.length === 0 || !sentinelPrefix) return;

		const pattern = new RegExp(
			`${escapeRegExp(sentinelPrefix)}(\\d+)${escapeRegExp(INLINE_QUOTE_SENTINEL_END)}`,
			"g",
		);

		const walk = (node: MdastNode): void => {
			if (!node.children) return;
			const next: MdastNode[] = [];
			let replaced = false;

			for (const child of node.children) {
				if (
					child.type !== "text" ||
					typeof child.value !== "string" ||
					!child.value.includes(sentinelPrefix)
				) {
					walk(child);
					next.push(child);
					continue;
				}

				const source = child.value;
				pattern.lastIndex = 0;
				let cursor = 0;
				let matchedAny = false;

				for (
					let match = pattern.exec(source);
					match !== null;
					match = pattern.exec(source)
				) {
					const idx = Number.parseInt(match[1], 10);
					const quote = quotes[idx];
					if (!quote || quote.index !== idx) continue;
					matchedAny = true;
					if (match.index > cursor) {
						next.push({
							type: "text",
							value: source.slice(cursor, match.index),
						});
					}
					const linkNode: QuoteMdastNode = {
						type: "link",
						url: quoteHref(quote.index),
						title: quote.text,
						data: {
							hProperties: {
								[INLINE_QUOTE_VERIFIED_ATTR]: "true",
							},
						},
						children: [{ type: "text", value: quote.snippet }],
					};
					next.push(linkNode);
					cursor = match.index + match[0].length;
				}
				pattern.lastIndex = 0;

				if (!matchedAny) {
					next.push(child);
					continue;
				}
				replaced = true;
				if (cursor < source.length) {
					next.push({ type: "text", value: source.slice(cursor) });
				}
			}

			if (replaced) node.children = next;
		};

		walk(tree);
	};
