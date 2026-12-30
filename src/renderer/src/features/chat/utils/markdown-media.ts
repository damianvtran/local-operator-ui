import remarkParse from "remark-parse";
import { unified } from "unified";
import { remarkGfm } from "./remark-gfm";

const parser = unified().use(remarkParse).use(remarkGfm).freeze();
const LANGUAGE_CLASS = /language-(\w+)/;

type MarkdownNode = {
	type: string;
	lang?: string | null;
	children?: readonly MarkdownNode[];
};

function isMediaNode(node: MarkdownNode): boolean {
	if (node.type === "image" || node.type === "imageReference") return true;
	if (node.type === "code") {
		return node.lang != null && isMermaidCodeClass(`language-${node.lang}`);
	}
	return node.children?.some(isMediaNode) ?? false;
}

export const isMermaidCodeClass = (className: string | undefined): boolean =>
	LANGUAGE_CLASS.exec(className ?? "")?.[1] === "mermaid";

/** Match the renderer's img and Mermaid code branches, not literal syntax. */
export function hasMarkdownMedia(source: string): boolean {
	if (
		!source.includes("![") &&
		!source.includes("```") &&
		!source.includes("~~~")
	) {
		return false;
	}
	return parser.parse(source).children.some(isMediaNode);
}
