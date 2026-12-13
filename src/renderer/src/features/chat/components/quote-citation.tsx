import { type ReactNode, createContext, useContext } from "react";
import type { Components } from "react-markdown";
import type { InlineQuoteEntry } from "../utils/reply-utils";
import { QuoteChip } from "./quote-chip";
import {
	INLINE_QUOTE_VERIFIED_ATTR,
	quoteIndexFromHref,
} from "./quote-citation-remark";

/**
 * Per-render provenance table of real `<reply-to>` blocks extracted from a
 * user message. Absent everywhere else (assistant rows, reasoning, streaming),
 * so a hand-typed `[fake](#lo-quote/0)` link can never spoof a quote chip.
 */
export const InlineQuotesContext = createContext<
	readonly InlineQuoteEntry[] | undefined
>(undefined);

type QuoteAnchorFallback = Exclude<Components["a"], string | undefined>;

/**
 * Anchor override factory that upgrades verified `#lo-quote/<index>` links into
 * inline `<QuoteChip>` components and delegates every other link to `fallback`.
 *
 * Anti-spoofing provenance gate: renders a `<QuoteChip>` only when
 * `remarkInlineQuotes` stamped the non-authorable `data-lo-quote-verified`
 * property on the node AND `InlineQuotesContext` holds a matching quote at
 * `index` whose `snippet` and `text` match `children` and `title` verbatim.
 *
 * Composed OUTSIDE `citationAwareAnchor` in `markdown-renderer.tsx` so the
 * `data-lo-quote-verified` prop injected by `remark-rehype` reaches this gate
 * directly rather than being stripped by an outer wrapper that forwards only
 * `{ href, title, children }`.
 */
export const quoteAwareAnchor =
	(fallback: QuoteAnchorFallback): Components["a"] =>
	(props) => {
		const { href, title, children } = props;
		const verified = (props as Record<string, unknown>)[
			INLINE_QUOTE_VERIFIED_ATTR
		];
		const quotes = useContext(InlineQuotesContext);
		const index = quoteIndexFromHref(href);
		if (verified === "true" && index !== null && quotes && quotes.length > 0) {
			const quote = quotes[index];
			const label =
				typeof children === "string"
					? children
					: children === null || children === undefined
						? ""
						: null;
			if (
				quote &&
				quote.index === index &&
				label === quote.snippet &&
				title === quote.text
			) {
				return (
					<QuoteChip
						mode="inline"
						snippet={quote.snippet}
						fullText={quote.text}
					/>
				);
			}
		}
		const Fallback = fallback;
		return (
			<Fallback node={props.node} href={href} title={title}>
				{children as ReactNode}
			</Fallback>
		);
	};
