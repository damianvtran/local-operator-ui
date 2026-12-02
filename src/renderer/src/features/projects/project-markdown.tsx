/**
 * Markdown as the project detail renders it: the description and the update
 * bodies.
 *
 * WHY NOT `MarkdownRenderer` (the chat's): that component IS a transcript
 * renderer — credential citations, canvas link targets, path probes, math and
 * mermaid diagrams — and every one of those rules is about a CONVERSATION,
 * not about a project write-up. What is shared, deliberately, is the prose
 * itself: `markdown.css`'s `.lo-markdown` is this app's one markdown
 * treatment (that stylesheet is written for exactly this shape of caller —
 * bare react-markdown output with no element to hang a class on), so a
 * heading, a list or a code block here is styled by the same rules as an
 * answer in a transcript and a change lands on both surfaces.
 *
 * LINKS: http(s) and mailto anchors carry `target="_blank"`, which routes the
 * press through the window-open handler main installs
 * (`setWindowOpenHandler` → `shell.openExternal`), so a link opens in the
 * operator's browser and the app's own window never navigates away. Anything
 * else a document can link to — `/`-relative, `#`-anchor, bare paths — renders
 * as monospace TEXT: this surface has no canvas, no link grammar and no
 * file-opening vocabulary of its own, and a control that looks like a link but
 * does nothing is worse than a fragment that never claimed to be one.
 *
 * GFM, not CommonMark alone: update bodies are written by agents, and tables,
 * task lists and admonition-style blockquotes are part of what they write
 * (`remark-gfm`, the same plugin the transcript renderer carries).
 */

import { cn } from "@shared/lib/utils";
import type { FC } from "react";
import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { MarkdownTable } from "../chat/components/markdown-table";
import { remarkTableHtml } from "../chat/utils/remark-table-html";
import "../chat/components/markdown.css";
import { useCodeRequestsMap } from "../code-review/code-requests-context";
import {
	CodeRequestPill,
	resolveCodeRequestPill,
} from "../code-review/components/code-request-pill";

const EXTERNAL_HREF = /^(https?:|mailto:)/i;

const ProjectLink: NonNullable<Components["a"]> = ({ href, children }) => {
	const codeRequests = useCodeRequestsMap();
	if (typeof href === "string" && EXTERNAL_HREF.test(href)) {
		const pill = resolveCodeRequestPill(href, children, codeRequests);
		if (pill) {
			return (
				<CodeRequestPill href={href} parsed={pill.parsed} row={pill.row} />
			);
		}
		return (
			<a href={href} target="_blank" rel="noreferrer">
				{children}
			</a>
		);
	}
	/*
	 * The non-external arm deliberately keeps the label as TEXT rather than
	 * a dead control: the monospace face is this app's marker for machine
	 * voice, and a path is exactly that.
	 */
	return <span className="font-mono text-mono-sm">{children}</span>;
};

/**
 * The element map. Kept module-scope so a re-render does not hand react-markdown
 * a new components object (its processor is rebuilt when this identity moves —
 * `remark-linkify-targets.ts` measured that cost for the transcript; the rule
 * is the same here).
 */
const COMPONENTS: Components = {
	a: ProjectLink,
	/*
	 * The same scroll wrapper the transcript's maps use, from the one shared
	 * module (`markdown-table.tsx`) rather than a copy: a wide update table
	 * here must scroll inside its own box exactly as a chat answer's does, and
	 * the cell rules that make that necessary reach this surface through
	 * `markdown.css` (shared, as the file header says) while the wrapper is a
	 * rendered element the maps must each name.
	 */
	table: MarkdownTable,
};

export type ProjectMarkdownProps = {
	children: string;
	className?: string;
};

export const ProjectMarkdown: FC<ProjectMarkdownProps> = memo(
	({ children, className }) => (
		<div className={cn("lo-markdown", className)}>
			<ReactMarkdown
				remarkPlugins={[remarkGfm, remarkTableHtml]}
				components={COMPONENTS}
			>
				{children}
			</ReactMarkdown>
		</div>
	),
);
