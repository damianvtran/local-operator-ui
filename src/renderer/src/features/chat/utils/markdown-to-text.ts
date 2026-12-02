import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

/**
 * Markdown source reduced to the words a reader sees.
 *
 * WHY A PARSER RATHER THAN REGEX STRIPPING. The first version unwrapped inline
 * code before running emphasis passes, so identifiers such as `_init_` lost
 * their underscores and inline globs lost their asterisks; a spaced `*` in
 * prose (`2 * 3 * 4`) was read as emphasis. A markdown reader must preserve
 * every byte inside code, so the
 * plain-text form is derived from the same mdast the renderer sees: text nodes
 * are taken verbatim, inline/fenced code keeps its value, and emphasis/link
 * wrappers contribute only their children. The two menu items are different
 * promises; `Copy text` is prose, `Copy as Markdown` is the source.
 *
 * The walk is deliberately small and only names the block separators the
 * transcript's own markdown produces; an unknown node falls through to its
 * children rather than losing them.
 */
type MdNode = {
	type: string;
	value?: string;
	alt?: string | null;
	ordered?: boolean;
	start?: number | null;
	children?: MdNode[];
};

const markdown = unified().use(remarkParse).use(remarkGfm);

/** Inline content: text, code and inline HTML keep their bytes; wrappers add nothing. */
function inlineText(node: MdNode): string {
	switch (node.type) {
		case "text":
		case "inlineCode":
		case "html":
			return node.value ?? "";
		case "image":
			return node.alt ?? "";
		case "break":
			return "\n";
		default:
			return (node.children ?? []).map(inlineText).join("");
	}
}

/** A table as one line per row, cells separated by the same pipe a reader sees. */
function tableText(node: MdNode): string {
	return (node.children ?? [])
		.map((row) =>
			(row.children ?? []).map((cell) => inlineText(cell)).join(" | "),
		)
		.join("\n");
}

/** Indent every line of `text` for a list item's continuation. */
function indentLines(text: string, indent: string): string {
	return text
		.split("\n")
		.map((line) => (line.length > 0 ? indent + line : line))
		.join("\n");
}

/**
 * A list, with markers and depth.
 *
 * Numbers are CONTENT, not a delimiter: the reader sees `1.`, `2.` and a nested
 * level indented under its parent. Unordered items keep `- ` for the same
 * reason. A nested list is a child of its item, so it is emitted at depth + 1
 * without being re-indented twice.
 */
function listText(node: MdNode, depth: number): string {
	const ordered = node.ordered === true;
	const start = typeof node.start === "number" ? node.start : 1;
	const indent = "  ".repeat(depth);
	const lines: string[] = [];
	(node.children ?? []).forEach((item, index) => {
		const marker = ordered ? `${start + index}. ` : "- ";
		let emitted = false;
		for (const child of item.children ?? []) {
			if (child.type === "list") {
				const nested = listText(child, depth + 1);
				if (!emitted) {
					lines.push(`${indent}${marker.trimEnd()}`);
					emitted = true;
				}
				lines.push(nested);
				continue;
			}
			const text = blockText(child, depth);
			if (text.trim().length === 0) continue;
			const textLines = text.split("\n");
			if (!emitted) {
				lines.push(`${indent}${marker}${textLines[0] ?? ""}`);
				for (const line of textLines.slice(1)) {
					lines.push(line.length > 0 ? `${indent}  ${line}` : line);
				}
				emitted = true;
				continue;
			}
			lines.push(indentLines(text, `${indent}  `));
		}
		if (!emitted) lines.push(`${indent}${marker.trimEnd()}`);
	});
	return lines.join("\n");
}

/** One block-level node as plain text, without its own trailing separator. */
function blockText(node: MdNode, depth: number): string {
	switch (node.type) {
		case "paragraph":
		case "heading":
			return inlineText(node);
		case "code":
		case "html":
			return node.value ?? "";
		case "blockquote":
			return blocksText(node.children ?? [], depth);
		case "list":
			return listText(node, depth);
		case "table":
			return tableText(node);
		case "thematicBreak":
			return "";
		default:
			if (node.children) return blocksText(node.children, depth);
			return node.value ?? "";
	}
}

/** Block children separated by a blank line, empty blocks dropped. */
function blocksText(nodes: MdNode[], depth: number): string {
	return nodes
		.map((node) => blockText(node, depth))
		.filter((text) => text.trim().length > 0)
		.join("\n\n");
}

/** A disclosure's text can stand in for prose, but not for links or blocks. */
export function isPlainMarkdown(source: string): boolean {
	return markdown
		.parse(source)
		.children.every(
			(node) =>
				node.type === "paragraph" &&
				node.children.every((child) => child.type === "text"),
		);
}

export function markdownToText(source: string): string {
	return blocksText(
		(markdown.parse(source) as unknown as MdNode).children ?? [],
		0,
	).trim();
}
