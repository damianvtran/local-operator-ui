import {
	MarkdownRenderer,
	type MarkdownStyleProps,
} from "../markdown-renderer";

const QUESTION_STYLE: MarkdownStyleProps = {
	fontSize: "var(--text-body)",
	lineHeight: "var(--text-body--line-height)",
};
const SETTLED_STYLE: MarkdownStyleProps = {
	fontSize: "var(--text-meta)",
	lineHeight: "var(--text-meta--line-height)",
};

/** Keep the ask's reading weight while using the normal per-block direction,
 * safe links and code overflow. Mount only in the body, not inside a trigger. */
export function AskQuestionMarkdown({
	content,
	muted = false,
}: {
	content: string;
	muted?: boolean;
}) {
	return (
		<MarkdownRenderer
			content={content}
			className={
				muted
					? "min-w-0 text-start [--md-ink:var(--lo-ink-muted)]"
					: "min-w-0 text-start font-medium"
			}
			styleProps={muted ? SETTLED_STYLE : QUESTION_STYLE}
		/>
	);
}
