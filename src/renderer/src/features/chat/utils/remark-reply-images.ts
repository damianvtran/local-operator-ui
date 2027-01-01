import type { Data, Processor } from "unified";
import { extensionOf, fileKind } from "./file-kind";
import { classifyHref } from "./link-actions";

export function isLocalImagePath(path: string): boolean {
	return (
		!path.startsWith("//") && !path.includes("\\") && fileKind(path) === "image"
	);
}

const SPACE = 32;
const EXCLAMATION = 33;
const DOUBLE_QUOTE = 34;
const DOLLAR = 36;
const SINGLE_QUOTE = 39;
const OPEN = 40;
const CLOSE = 41;
const LEFT_ANGLE = 60;
const RIGHT_ANGLE = 62;
const LEFT_BRACKET = 91;
const BACKSLASH = 92;
const RIGHT_BRACKET = 93;
const BACKTICK = 96;

// CommonMark stops a bare destination at the first space. Recognize the
// additional spelling only where the inline parser can start an image: code,
// escapes and already parsed destinations never enter this tokenizer. Emit
// ordinary image tokens so source offsets, URL filtering and placement still
// belong to the same pipeline as for an angle-wrapped or encoded path.
type Syntax = NonNullable<Data["micromarkExtensions"]>[number];
const image: NonNullable<Syntax["text"]>[number] = {
	tokenize(effects, ok, nok) {
		let depth = 0;
		let spaced = false;
		let escaped = false;
		const destination: typeof ok = (code) => {
			// Defer titles to CommonMark before a `)` inside one can look
			// like the end of a path. A second image starts its own attempt.
			if (
				code === null ||
				code < SPACE ||
				code === BACKSLASH ||
				code === LEFT_ANGLE ||
				code === RIGHT_ANGLE ||
				(code === LEFT_BRACKET && this.previous === EXCLAMATION) ||
				(this.previous === SPACE &&
					(code === DOUBLE_QUOTE || code === SINGLE_QUOTE))
			)
				return nok(code);
			if (code === CLOSE && depth === 0) {
				if (!spaced) return nok(code);
				const path = this.sliceSerialize(effects.exit("chunkString"));
				// Require a raster suffix on the destination itself, not just
				// on a pathname left after normalizing a file URL.
				if (fileKind(path) !== "image") return nok(code);
				const link = classifyHref(path);
				if (
					link?.kind !== "file" ||
					!isLocalImagePath(link.target) ||
					extensionOf(link.target) === "svg"
				)
					return nok(code);
				effects.exit("resourceDestinationString");
				effects.consume(code);
				effects.exit("resource");
				effects.exit("image");
				return ok;
			}
			if (code === SPACE) spaced = true;
			if (code === OPEN) depth++;
			if (code === CLOSE) depth--;
			effects.consume(code);
			return destination;
		};
		const resource: typeof ok = (code) => {
			if (code !== OPEN) return nok(code);
			effects.enter("resource");
			effects.consume(code);
			effects.enter("resourceDestinationString");
			effects.enter("chunkString", { contentType: "string" });
			return destination;
		};
		let hasLabel = false;
		const label: typeof ok = (code) => {
			// The first `]` need not close a label containing code, HTML,
			// math or nested labels. Leave those to the full inline parser:
			// a destination-shaped literal must never select a local file.
			if (
				code === null ||
				code < SPACE ||
				(!escaped &&
					(code === BACKTICK || code === LEFT_ANGLE || code === DOLLAR)) ||
				code === LEFT_BRACKET ||
				(escaped && code === OPEN)
			)
				return nok(code);
			if (!escaped && code === RIGHT_BRACKET) {
				if (hasLabel) effects.exit("chunkText");
				effects.consume(code);
				effects.exit("label");
				return resource;
			}
			if (!hasLabel) effects.enter("chunkText", { contentType: "text" });
			hasLabel = true;
			escaped = !escaped && code === BACKSLASH;
			effects.consume(code);
			return label;
		};
		return (code) => {
			effects.enter("image");
			effects.consume(code);
			return (code) => {
				if (code !== LEFT_BRACKET) return nok(code);
				effects.enter("label");
				effects.consume(code);
				return label;
			};
		};
	},
};

const syntax: Syntax = { text: { [EXCLAMATION]: image } };

export function remarkReplyImages(this: Processor) {
	const data = this.data();
	data.micromarkExtensions ??= [];
	data.micromarkExtensions.push(syntax);
}
