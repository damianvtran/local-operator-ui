import { cn } from "@shared/lib/utils";
/**
 * Inline Markdown for generative-UI (inline UI) widget text.
 *
 * WHY THIS EXISTS. Widget strings are markdown source exactly like transcript
 * prose, but every widget printed them as plain text, so an agent's `` `places` ``
 * or `**bold**` arrived with its markers visible (operator report: a table
 * header reading "`places` mounted"). This is the ONE place a widget string
 * becomes styled text, and it runs the SAME pipeline the transcript uses
 * (`remark-parse` + the app's shared GFM wrapper, see `utils/remark-gfm.ts`)
 * and emits the SAME inline DOM `MarkdownRenderer` emits for those nodes:
 * `strong`, `em`, `del`, `<code dir="ltr">`, and an
 * `<a target="_blank" rel="noopener noreferrer">` for an http(s) link. Styling
 * is the transcript's own: `components/markdown.css` groups
 * `.lo-inline-markdown` with `.lo-markdown`'s inline rules.
 *
 * INLINE ONLY. Widget slots are compact (table cells, axis labels, captions),
 * not prose blocks: a block construct - fenced code, heading, list, quote,
 * table, HTML block, link definition - stays the literal authored text rather
 * than being laid out as a block. Inline HTML (`<script>`) stays visible text
 * too, as it does in the transcript (the renderer emits text nodes, never
 * `dangerouslySetInnerHTML`).
 *
 * WHAT STAYS RAW. This module never changes a payload: exports, sorting,
 * filtering, highlight matching and reply composition read the authored
 * strings as before; only the painted text is interpreted. Plain-text contexts
 * (aria labels, `title`, `alt`, live regions) ask for `inlinePlainText`, the
 * same mdast reduced to the characters a reader sees (`markdownToText`).
 *
 * WHY A CACHE. A 32 x 8 table is 256 cells and re-renders on every sort or
 * search keystroke, so a cell parses once per distinct string: `inlineLabel`
 * and the rendered node list are both memoised per source string, a string
 * with no markdown sigil never reaches the parser at all, and `InlineMarkdown`
 * is `memo`ised so unchanged cells skip rendering outright.
 */
import { Fragment, type ReactNode, memo } from "react";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { markdownToText } from "../utils/markdown-to-text";
import { remarkGfm } from "../utils/remark-gfm";

/**
 * One styled run of visible text. Flags are always present (never optional) so
 * the SVG/attrs/merge comparisons are a plain field comparison.
 */
export type InlineMarkdownRun = {
	/** Visible characters; every markdown marker is already gone. */
	text: string;
	bold: boolean;
	italic: boolean;
	strike: boolean;
	code: boolean;
	/** http(s) destination for HTML link text; absent on SVG and other schemes. */
	href?: string;
};

export type InlineLabel = {
	/** The authored markdown source, unchanged. */
	source: string;
	/** The visible characters: `inlinePlainText(source)`. */
	plain: string;
	runs: readonly InlineMarkdownRun[];
};

/**
 * One character class that can start inline markup in a widget string:
 * emphasis/strong/strike, inline code, link brackets, backslash escape,
 * inline HTML or angle-bracket autolink, an HTML entity (`remark-parse`
 * decodes those), and the `:`/`@` of a GFM autolink literal or email. The
 * `www.` literal has no sigil at all, so it gets its own trigger below. A
 * string with neither is text verbatim, so the common case - almost every
 * table cell - never pays for a parse.
 */
const INLINE_HINT = /[*_`~[\]\\<>&:@]/;
const AUTOLINK_LITERAL_HINT = /www\./i;

type MdNode = {
	type: string;
	value?: string;
	url?: string;
	alt?: string | null;
	children?: MdNode[];
};

type RunStyle = Omit<InlineMarkdownRun, "text">;

const PLAIN_STYLE: RunStyle = {
	bold: false,
	italic: false,
	strike: false,
	code: false,
};

const parser = unified().use(remarkParse).use(remarkGfm);

/**
 * The app's safe-href policy for a link in widget text: http(s) only, the one
 * kind `classifyHref` calls a `url`. Everything else - `javascript:`, `data:`,
 * local paths, relative tokens - is not link text at all and renders as prose.
 *
 * The regex is `classifyHref`'s `url` branch (`HTTP_HREF` in
 * `utils/link-actions.ts`) verbatim, inlined rather than imported: that module
 * pulls `link-grammar` and `viewer-routing` (and `@features` paths), and this
 * primitive is bundled by every bundle-based test that renders chat widgets
 * (team-bridge tests alias only `@shared`), so it must stay import-light.
 */
const HTTP_HREF = /^https?:\/\//i;

function safeHref(url: string | undefined): string | undefined {
	if (typeof url !== "string") return undefined;
	const href = url.trim();
	return HTTP_HREF.test(href) ? href : undefined;
}

function pushRun(out: InlineMarkdownRun[], text: string, style: RunStyle) {
	if (text.length === 0) return;
	const last = out[out.length - 1];
	if (
		last &&
		last.bold === style.bold &&
		last.italic === style.italic &&
		last.strike === style.strike &&
		last.code === style.code &&
		last.href === style.href
	) {
		last.text += text;
		return;
	}
	out.push({ ...style, text });
}

/**
 * The visible text of a node list as styled runs, following the same rules
 * `markdownToText`'s `inlineText` uses (text, code and inline HTML keep their
 * bytes; wrappers contribute only their children; an image contributes its
 * alt) so `runs.map(r => r.text).join("") === inlinePlainText(source)`.
 */
function collectRuns(
	nodes: MdNode[] | undefined,
	style: RunStyle,
	out: InlineMarkdownRun[],
) {
	for (const node of nodes ?? []) {
		switch (node.type) {
			case "text":
			case "html":
				pushRun(out, node.value ?? "", style);
				break;
			case "inlineCode":
				pushRun(out, node.value ?? "", { ...style, code: true });
				break;
			case "image":
				pushRun(out, node.alt ?? "", style);
				break;
			case "break":
				pushRun(out, "\n", style);
				break;
			case "strong":
				collectRuns(node.children, { ...style, bold: true }, out);
				break;
			case "emphasis":
				collectRuns(node.children, { ...style, italic: true }, out);
				break;
			case "delete":
				collectRuns(node.children, { ...style, strike: true }, out);
				break;
			case "link": {
				const href = safeHref(node.url);
				collectRuns(node.children, href ? { ...style, href } : style, out);
				break;
			}
			// `markdownToText` drops its label; keep the two projections equal.
			case "footnoteReference":
				break;
			default:
				if (node.children) collectRuns(node.children, style, out);
				else if (typeof node.value === "string")
					pushRun(out, node.value, style);
		}
	}
}

function literalLabel(source: string): InlineLabel {
	return {
		source,
		plain: source,
		runs: [{ ...PLAIN_STYLE, text: source }],
	};
}

function parseLabel(source: string): InlineLabel {
	if (!INLINE_HINT.test(source) && !AUTOLINK_LITERAL_HINT.test(source))
		return literalLabel(source);
	const tree = parser.parse(source) as unknown as { children?: MdNode[] };
	const blocks = tree.children ?? [];
	// A block construct has no block layout in a compact widget slot, so the
	// authored text stays literal rather than half-rendered as blocks.
	if (blocks.some((block) => block.type !== "paragraph"))
		return literalLabel(source);
	const runs: InlineMarkdownRun[] = [];
	const blocksWithText = blocks
		.map((block) => {
			const own: InlineMarkdownRun[] = [];
			collectRuns(block.children, PLAIN_STYLE, own);
			return own;
		})
		.filter((own) => own.some((run) => run.text.trim().length > 0));
	blocksWithText.forEach((own, index) => {
		if (index > 0) pushRun(runs, "\n\n", PLAIN_STYLE);
		for (const run of own) pushRun(runs, run.text, runStyle(run));
	});
	return { source, plain: markdownToText(source), runs };
}

/* The cache cap: comfortably over a screen's worth of table cells and labels,
   bounded so a long-lived session of distinct strings cannot grow forever. */
const CACHE_MAX = 1500;

function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
	const hit = cache.get(key);
	if (hit === undefined) return undefined;
	// Refresh recency: Map iterates in insertion order, so re-inserting the
	// hit keeps the eviction below genuinely least-recently-used.
	cache.delete(key);
	cache.set(key, hit);
	return hit;
}

function lruSet<K, V>(cache: Map<K, V>, key: K, value: V): V {
	if (cache.size >= CACHE_MAX) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, value);
	return value;
}

const labelCache = new Map<string, InlineLabel>();

/** The parsed inline label for `source` (cached; never mutates the source). */
export function inlineLabel(source: string): InlineLabel {
	const key = typeof source === "string" ? source : String(source ?? "");
	const cached = lruGet(labelCache, key);
	return cached ?? lruSet(labelCache, key, parseLabel(key));
}

/**
 * The visible characters of a widget string: markdown markers removed, code
 * and inline HTML kept verbatim. The plain-text projection for aria labels,
 * tooltips, alt text and live regions - and the text charts measure and
 * truncate.
 */
export function inlinePlainText(source: string): string {
	return inlineLabel(source).plain;
}

function runStyle(run: InlineMarkdownRun): RunStyle {
	return {
		bold: run.bold,
		italic: run.italic,
		strike: run.strike,
		code: run.code,
		...(run.href === undefined ? {} : { href: run.href }),
	};
}

function runsToNodes(
	runs: readonly InlineMarkdownRun[],
	withLinks: boolean,
): ReactNode {
	const nodes: ReactNode[] = [];
	let offset = 0;
	for (const run of runs) {
		// A run's key is its character offset in the visible text: the runs of
		// one label are fixed, so the offset is stable and unique among them.
		const key = offset;
		offset += run.text.length;
		if (!run.bold && !run.italic && !run.strike && !run.code && !run.href) {
			nodes.push(run.text);
			continue;
		}
		let node: ReactNode = run.code ? (
			// Same `dir="ltr"` the transcript's code override stamps: a code span
			// is always LTR content, even inside an RTL paragraph.
			<code dir="ltr">{run.text}</code>
		) : (
			run.text
		);
		if (run.strike) node = <del>{node}</del>;
		if (run.italic) node = <em>{node}</em>;
		if (run.bold) node = <strong>{node}</strong>;
		if (run.href && withLinks)
			node = (
				<a href={run.href} target="_blank" rel="noopener noreferrer">
					{node}
				</a>
			);
		nodes.push(<Fragment key={key}>{node}</Fragment>);
	}
	return nodes;
}

const anchorNodeCache = new Map<string, ReactNode>();
const textNodeCache = new Map<string, ReactNode>();

function inlineNodes(source: string, links: InlineMarkdownLinks): ReactNode {
	const label = inlineLabel(source);
	const cache = links === "anchor" ? anchorNodeCache : textNodeCache;
	const cached = lruGet(cache, label.source);
	if (cached !== undefined) return cached;
	return lruSet(
		cache,
		label.source,
		runsToNodes(label.runs, links === "anchor"),
	);
}

/** How a link run renders: a real anchor, or its styled text alone. */
export type InlineMarkdownLinks = "anchor" | "text";

/**
 * Widget text rendered as inline Markdown, matching `MarkdownRenderer`'s
 * inline DOM (`strong`, `em`, `del`, `code`, http(s) `a`) inside the
 * transcript's inline styling. The root is a `<bdi>` so a label authored in
 * another direction isolates exactly as the widgets' own `<bdi>` wrappers did.
 *
 * `links="text"` is for INTERACTIVE HOSTS - a button, a label, a clickable
 * card - where a nested `<a>` is invalid markup and a click would fire both
 * the link and the control (a table header's link sorted the column when the
 * reader clicked it). The link text still renders; only the anchor is dropped.
 */
export const InlineMarkdown = memo(function InlineMarkdown({
	text,
	className,
	title,
	links = "anchor",
}: {
	text: string;
	className?: string;
	/** Hover tooltip: a plain-text context, so callers pass `inlinePlainText`. */
	title?: string;
	links?: InlineMarkdownLinks;
}) {
	return (
		<bdi className={cn("lo-inline-markdown", className)} title={title}>
			{inlineNodes(text, links)}
		</bdi>
	);
});

/* -------------------------------------------------------------------- SVG */

/** Tailwind classes matching the transcript's inline rules for SVG `<tspan>`s. */
function runClassName(run: InlineMarkdownRun): string {
	return [
		run.bold && "font-semibold",
		run.italic && "italic",
		run.strike && "line-through",
		run.code && "font-mono",
	]
		.filter(Boolean)
		.join(" ");
}

function runsToSvg(runs: readonly InlineMarkdownRun[]): ReactNode {
	if (runs.length === 1 && !runClassName(runs[0])) return runs[0].text;
	const nodes: ReactNode[] = [];
	let offset = 0;
	for (const run of runs) {
		const key = offset;
		offset += run.text.length;
		const className = runClassName(run);
		nodes.push(
			className ? (
				<tspan key={key} className={className}>
					{run.text}
				</tspan>
			) : (
				<Fragment key={key}>{run.text}</Fragment>
			),
		);
	}
	return nodes;
}

/**
 * The children of an SVG `<text>` for a markdown label: styled `<tspan>` runs
 * (semibold for strong, italic for emphasis, line-through for strike, the
 * mono family for code) with the markers stripped. An SVG is not an HTML
 * surface, so a link renders as its text alone.
 */
export function inlineMarkdownSvg(source: string): ReactNode {
	return runsToSvg(inlineLabel(source).runs);
}
