import { type FC, type ReactNode, createContext, useContext } from "react";
import type { InlineQuoteEntry } from "../utils/reply-utils";
import { QuoteChip } from "./quote-chip";
import { quoteIndexFromHref } from "./quote-citation-remark";

/**
 * Per-render provenance table of real `<reply-to>` blocks extracted from a
 * user message. Absent everywhere else (assistant rows, reasoning, streaming),
 * so a hand-typed `[fake](#lo-quote/0)` link can never spoof a quote chip.
 */
export const InlineQuotesContext = createContext<
	readonly InlineQuoteEntry[] | undefined
>(undefined);

type QuoteAnchorFallbackProps = {
	href?: string;
	title?: string;
	children?: ReactNode;
};

/**
 * Anchor override factory that upgrades verified `#lo-quote/<index>` links into
 * inline `<QuoteChip>` components and delegates every other link to `fallback`.
 *
 * Anti-spoofing provenance gate: renders a `<QuoteChip>` only when
 * `InlineQuotesContext` holds a quote at `index` AND both the link's text
 * (`children`) and `title` match `quote.snippet` and `quote.text` verbatim.
 */
export const quoteAwareAnchor =
	(fallback: FC<QuoteAnchorFallbackProps>): FC<QuoteAnchorFallbackProps> =>
	({ href, title, children }) => {
		const quotes = useContext(InlineQuotesContext);
		const index = quoteIndexFromHref(href);
		if (index !== null && quotes && quotes.length > 0) {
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
			<Fallback href={href} title={title}>
				{children}
			</Fallback>
		);
	};
