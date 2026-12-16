import remarkParse from "remark-parse";
import { unified } from "unified";
import { ambiguousTargetsIn } from "../../utils/link-grammar";
import { remarkGfm } from "../../utils/remark-gfm";
import { remarkLinkifyTargets } from "../../utils/remark-linkify-targets";
import { containsRenderableMath } from "../markdown-math";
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

const questionMarkdown = unified()
	.use(remarkParse)
	.use(remarkGfm)
	.use(remarkLinkifyTargets);

/** A disclosure can stand in for one prose paragraph, not for formatting or links. */
export function askQuestionNeedsBody(content: string): boolean {
	const source = content.trim();
	if (source === "") return false;
	// Keep math that can render once KaTeX loads and targets that may only become
	// links after the mounted renderer probes for them (e.g. an extensionless path).
	if (containsRenderableMath(source) || ambiguousTargetsIn(source).length > 0)
		return true;
	// The linkifier mutates the parsed root in place. Pass the exact source as
	// the file, too: it reads offsets to distinguish a token from its context.
	const tree = questionMarkdown.parse(source);
	questionMarkdown.runSync(tree, source);
	const { children } = tree;
	const first = children[0];
	return (
		children.length !== 1 ||
		first?.type !== "paragraph" ||
		first.children.some((child) => child.type !== "text")
	);
}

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
