import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import type { Element } from "hast";
import type { FC, ReactNode } from "react";
import type { Components } from "react-markdown";
import { unconfirmedChipLabel, unconfirmedHover } from "./credential-capture";
import { CredentialChip } from "./credential-chip";
import {
	type CitationRef,
	citationFromLink,
} from "./credential-citation-remark";

/*
 * THE TRANSCRIPT'S HALF OF THE CREDENTIAL CHIP: the rendered element, and the
 * anchor override that hands it the citation the remark plugin recognised.
 *
 * The plugin itself lives in `credential-citation-remark.ts`, and the split is
 * deliberate: that half is a pure function of the markdown tree and is driven by
 * `scripts/credential-capture.test.mjs` over real mdast trees, while this half is
 * the React element the frames photograph. Read that file's header for what the
 * operator reported and why the text never changes.
 */

/**
 * The chip one citation link renders as.
 *
 * THE THREE REGISTERS, from the segment the URL names. The operator's own words
 * for what a chip has to say — "the credential NAME" — are the stored register:
 * the name the model was told to use. The other two are the warning register
 * with their cause in the title, the same treatment the composer gives a
 * restored draft's marker (see `CREDENTIAL_NOT_STORED_ROLE`):
 *
 * - `unstored`, a citation the app wrote for a value that did not reach the
 *   store; and
 * - `unconfirmed`, a citation for an outcome the store never reported — this is
 *   the reading that remains when the app could not find out whether the write
 *   landed, and it is deliberately NOT drawn as the not-stored chip. The warning
 *   register is shared because both are "do not rely on this yet", which is the
 *   only thing the two have in common and the only thing a chip two words wide
 *   can say; the WORDS are what separate them, and the full sentence that
 *   separates them is in the title.
 *
 * THE ONE ASYMMETRY, and review round 1's D1 is why it is not one any more: the
 * `unconfirmed` sentence names the key it is about, so its chip carries the
 * reference too (`unconfirmedChipLabel`) — the same treatment the stored chip
 * gives its own reference — because a message may cite several credentials and the
 * transcript is the only surface left after the toast. See that function for the
 * measured cost, which is the stored chip's existing ceiling.
 *
 * NO CLEAR CONTROL, deliberately. A sent message cannot be un-sent: the
 * transcript is a record of what the model was given, and the credential store
 * on the runtime already holds the value under that name. An `x` here would have
 * to mean one of two things and both are wrong — delete a line from a record the
 * model has already read, which is a lie about what was said, or delete the key
 * from the session's store, which would silently break a bash call the agent may
 * be about to make from a different pane. What it would take to add one: a verb
 * that withdraws the credential from the session store AND reports back what the
 * model has already read, i.e. a conversation-store change rather than a render.
 * The composer's chip has one because there the reference has not been sent yet
 * and nothing else holds it.
 */
/**
 * The chip's own text, per register.
 *
 * The stored register's label IS its reference (the name the model was told to
 * use). The two warning registers share a face and are told apart by their words;
 * the unresolved one carries its reference as well, for the reason
 * `unconfirmedChipLabel` gives.
 */
const citationLabel = (citation: CitationRef): string => {
	if (citation.kind === "stored") return citation.key;
	if (citation.kind === "unconfirmed")
		return unconfirmedChipLabel(citation.key);
	return t("ui.chat.page_chrome.credential_not_stored");
};

/**
 * What the chip says on hover: the record, plus the operator's move where the
 * record is about a state the operator can still do something about (D2).
 *
 * The `title` is the citation sentence verbatim — what the model was given — and
 * for the two RESOLVED registers that is the whole of what a reader needs (a
 * stored key, or a value that did not survive). The unresolved register is the one
 * whose sentence ends by naming a verb only the AGENT has (`list_variables`), so
 * its title appends the move that works for the person reading the transcript.
 */
const citationTitle = (
	citation: CitationRef,
	sentence: string | undefined,
): string | undefined =>
	citation.kind === "unconfirmed" && sentence !== undefined
		? unconfirmedHover(sentence)
		: sentence;

export const CredentialCitationChip: FC<{
	citation: CitationRef;
	title?: string;
}> = ({ citation, title }) => {
	// The label is resolved at render, so the chip must follow a language switch
	// even when the markdown tree above it is memoised.
	useI18nLocale();
	return (
		<CredentialChip
			tone={citation.kind === "stored" ? "live" : "warning"}
			label={citationLabel(citation)}
			chars={citation.kind === "stored" ? citation.chars : null}
			title={citationTitle(citation, title)}
			// Inline flow, which is the whole requirement: a citation mid-sentence must
			// stay inside its paragraph. `align-middle` keeps the chip's box on the
			// text's own baseline band instead of lifting the line, and the leading is
			// the paragraph's.
			className="align-middle"
		/>
	);
};

/**
 * The props the override hands a link it does not recognise as a citation.
 *
 * Spelled here rather than imported as `Components["a"]`, because the caller's
 * anchor is the one implementation of a link in the app and it takes exactly
 * these: declaring the shape this file NEEDS is what lets `MarkdownAnchor`
 * (whose own props are narrower) be passed without a cast.
 */
type CitationFallbackProps = {
	node?: Element;
	href?: string;
	title?: string;
	children?: ReactNode;
};

/**
 * The citation a link carries, or `null` for every other link.
 *
 * The rule and its reason live in `citationFromLink` (QA round 1, Q1): the URL
 * alone is a shape a hand-written link can satisfy, so the link's own VISIBLE
 * TEXT has to be the citation the URL names. Only a plain string can be that -
 * `[**bold**](#lo-credential/…)` has no sentence to compare - so anything else
 * falls through to the ordinary anchor.
 */
const citationOfLink = (
	href: string | undefined,
	children: ReactNode,
): CitationRef | null => {
	if (typeof children === "string") return citationFromLink(href, children);
	if (children === null || children === undefined)
		return citationFromLink(href, "");
	return null;
};

/**
 * The `a` override that renders a citation and passes every other link through.
 *
 * A FACTORY RATHER THAN A COMPONENT, and the reason is `main`'s change, not this
 * one (`#311`, 2026-09-18): the renderer now has an anchor of its own
 * (`MarkdownAnchor`) that every link in the app renders through - file links, the
 * click decision, the drag-select refusal. A second `<a>` written here would be
 * exactly the "second implementation of one thing" the renderer's own comment
 * refuses, and the import cannot run the other way (the renderer imports THIS
 * module), so the caller passes its anchor in and this file stays the place the
 * citation rule lives.
 *
 * Called once at module scope by the renderer, for the reason that file states: a
 * component built inside a render hands react-markdown a new object every frame
 * and re-processes the whole document.
 */
export const citationAwareAnchor =
	(fallback: FC<CitationFallbackProps>): Components["a"] =>
	({ node, href, title, children }) => {
		const citation = citationOfLink(href, children);
		if (citation === null) {
			// Capitalised so JSX treats it as the component it is rather than as an
			// intrinsic tag: the caller's anchor IS the anchor, and this file does not
			// carry a second one.
			const Fallback = fallback;
			return (
				<Fallback node={node} href={href} title={title}>
					{children}
				</Fallback>
			);
		}
		return <CredentialCitationChip citation={citation} title={title} />;
	};
