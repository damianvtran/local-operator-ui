/**
 * Pure copy/export helpers for inline data visuals: table serialisers
 * (Markdown, CSV, JSON), client-side row sorting/filtering, and the SVG -> PNG
 * export path.
 *
 * WHY A SEPARATE MODULE. The clipboard and canvas paths cannot run in the
 * jsdom test harness (no canvas, no clipboard), so everything that decides
 * WHAT gets copied or serialised lives here free of React and is pinned
 * directly by `scripts/inline-ui-actions.test.mjs`. The renderers only call
 * these functions and report success/failure through the shared copy toast.
 */

export type ExportCell = string | number | null | undefined;
export type SortDirection = "asc" | "desc";

const isBlank = (cell: ExportCell): boolean =>
	cell === null || cell === undefined;

/* ---------------------------------------------------------------- Markdown */

/** Escape one GFM table cell: pipes and line breaks would split the row. */
function markdownCell(cell: ExportCell): string {
	return String(cell ?? "")
		.replace(/\|/g, "\\|")
		.replace(/\r?\n/g, "<br>");
}

/**
 * Columns whose every non-blank cell is a number are right-aligned in the
 * rendered grid, its headers and exported Markdown. One inference keeps the
 * three in agreement.
 */
export function inferNumericColumns(
	columns: readonly string[],
	rows: readonly (readonly ExportCell[])[],
): boolean[] {
	return columns.map((_, index) => {
		let seen = false;
		for (const row of rows) {
			const cell = row[index];
			if (isBlank(cell)) continue;
			if (typeof cell !== "number") return false;
			seen = true;
		}
		return seen;
	});
}

/**
 * A GFM table with a header row, alignment row and escaped pipes. Columns
 * whose cells are all numbers (or explicitly flagged `numericColumns`) are
 * right-aligned; everything else is left-aligned.
 */
export function tableToMarkdown(
	columns: readonly string[],
	rows: readonly (readonly ExportCell[])[],
	numericColumns?: readonly boolean[],
): string {
	const numeric = numericColumns ?? inferNumericColumns(columns, rows);
	const line = (cells: readonly string[]) =>
		`| ${cells.map(markdownCell).join(" | ")} |`;
	const alignment = numeric.map((right) => (right ? "---:" : "---"));
	return [
		line(columns),
		`| ${alignment.join(" | ")} |`,
		...rows.map((row) =>
			line(columns.map((_, index) => String(row[index] ?? ""))),
		),
	].join("\n");
}

/* --------------------------------------------------------------------- CSV */

const CSV_NEEDS_QUOTES = /[",\r\n]/;
const CSV_QUOTE = /"/g;

/** RFC 4180: quote fields containing a comma, quote or line break. */
function csvField(cell: ExportCell): string {
	const text = String(cell ?? "");
	return CSV_NEEDS_QUOTES.test(text)
		? `"${text.replace(CSV_QUOTE, '""')}"`
		: text;
}

/** RFC 4180 CSV with header row and CRLF record separators. */
export function tableToCsv(
	columns: readonly string[],
	rows: readonly (readonly ExportCell[])[],
): string {
	return [
		columns.map(csvField).join(","),
		...rows.map((row) =>
			columns.map((_, index) => csvField(row[index])).join(","),
		),
	].join("\r\n");
}

/* -------------------------------------------------------------------- JSON */

/**
 * Unique object keys for a row of columns. Duplicate column names (and names
 * that already look generated) get a deterministic numeric suffix so every
 * cell survives: `Region`, `Region_2`, `Region_3`.
 */
export function uniqueColumnKeys(columns: readonly string[]): string[] {
	const used = new Set<string>();
	return columns.map((name, index) => {
		const base = name.length > 0 ? name : `column_${index + 1}`;
		let key = base;
		let suffix = 1;
		while (used.has(key)) {
			suffix += 1;
			key = `${base}_${suffix}`;
		}
		used.add(key);
		return key;
	});
}

/** Array of objects keyed by column name, missing cells become null. */
export function tableToJson(
	columns: readonly string[],
	rows: readonly (readonly ExportCell[])[],
): string {
	const keys = uniqueColumnKeys(columns);
	const records = rows.map((row) =>
		Object.fromEntries(keys.map((key, index) => [key, row[index] ?? null])),
	);
	return JSON.stringify(records, null, 2);
}

/* -------------------------------------------------------- Sort and filter */

function compareCells(a: ExportCell, b: ExportCell, locale: string): number {
	if (typeof a === "number" && typeof b === "number") {
		/* Comparison rather than subtraction: huge finite values overflow. */
		return a < b ? -1 : a > b ? 1 : 0;
	}
	return String(a ?? "").localeCompare(String(b ?? ""), locale, {
		numeric: true,
		sensitivity: "base",
	});
}

/**
 * Sort rows by one column: numbers numerically, strings with locale-aware
 * `localeCompare`, null/undefined always last (both directions) and ties kept
 * in their original order (stable).
 */
export function sortTableRows<T extends readonly ExportCell[]>(
	rows: readonly T[],
	column: number,
	direction: SortDirection,
	locale: string,
): T[] {
	return rows
		.map((row, index) => ({ row, index }))
		.sort((a, b) => {
			const left = a.row[column];
			const right = b.row[column];
			const leftBlank = isBlank(left);
			const rightBlank = isBlank(right);
			if (leftBlank && rightBlank) return a.index - b.index;
			if (leftBlank) return 1;
			if (rightBlank) return -1;
			const compared = compareCells(left, right, locale);
			if (compared !== 0) return direction === "asc" ? compared : -compared;
			return a.index - b.index;
		})
		.map(({ row }) => row);
}

/** Case-insensitive substring match across every column of each row. */
export function filterTableRows<T extends readonly ExportCell[]>(
	rows: readonly T[],
	query: string,
): T[] {
	const needle = query.trim().toLowerCase();
	if (needle.length === 0) return [...rows];
	return rows.filter((row) =>
		row.some((cell) =>
			String(cell ?? "")
				.toLowerCase()
				.includes(needle),
		),
	);
}

/* ----------------------------------------------------------- SVG and PNG */

/**
 * Presentation properties copied from `getComputedStyle` onto every exported
 * SVG node. Chart ink and type come from Tailwind classes and CSS variables,
 * which a standalone SVG document cannot resolve, so the computed values have
 * to be written into inline `style` attributes.
 */
export const SVG_EXPORT_STYLE_PROPERTIES = [
	"color",
	"fill",
	"fill-opacity",
	"fill-rule",
	"stroke",
	"stroke-width",
	"stroke-opacity",
	"stroke-dasharray",
	"stroke-dashoffset",
	"stroke-linecap",
	"stroke-linejoin",
	"opacity",
	"font-family",
	"font-size",
	"font-weight",
	"font-style",
	"letter-spacing",
	"text-anchor",
	"dominant-baseline",
	"paint-order",
	"visibility",
] as const;

const SVG_NAMESPACE = "http://www.w3.org/2000/svg"; // i18n: ignore XML namespace, never shown
const VIEWBOX_SPLIT = /[\s,]+/;
const SVG_WIDTH_RE = /width="([^"]+)"/;
const SVG_HEIGHT_RE = /height="([^"]+)"/;

export type SvgSerializeOptions = {
	/** Test seam; defaults to the global `getComputedStyle`. */
	getComputedStyle?: (element: Element) => CSSStyleDeclaration;
};

function numberAttribute(value: string | null | undefined): number | null {
	if (!value) return null;
	const parsed = Number.parseFloat(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Width/height from explicit attributes, else the viewBox. */
export function svgDimensions(svg: SVGSVGElement): {
	width: number;
	height: number;
} {
	const viewBox =
		svg.getAttribute("viewBox")?.trim().split(VIEWBOX_SPLIT) ?? [];
	const width =
		numberAttribute(svg.getAttribute("width")) ??
		numberAttribute(viewBox[2]) ??
		0;
	const height =
		numberAttribute(svg.getAttribute("height")) ??
		numberAttribute(viewBox[3]) ??
		0;
	return { width, height };
}

/**
 * Clone a rendered chart SVG into a self-contained document: every
 * descendant's computed paint/type styles are written inline, classes are
 * dropped (they mean nothing outside the app stylesheet), and explicit pixel
 * dimensions plus the SVG namespace are set on the root.
 */
export function serializeSvgForExport(
	svg: SVGSVGElement,
	options: SvgSerializeOptions = {},
): string {
	const readStyle =
		options.getComputedStyle ??
		(typeof getComputedStyle === "function"
			? (element: Element) => getComputedStyle(element)
			: null);
	if (!readStyle) throw new Error("svg-export-unavailable");
	const clone = svg.cloneNode(true) as SVGSVGElement;
	const originals: Element[] = [svg, ...Array.from(svg.querySelectorAll("*"))];
	const copies: Element[] = [clone, ...Array.from(clone.querySelectorAll("*"))];
	for (let index = 0; index < originals.length; index += 1) {
		const source = originals[index];
		const target = copies[index] as SVGElement | HTMLElement | undefined;
		if (!target?.style) continue;
		const computed = readStyle(source);
		for (const property of SVG_EXPORT_STYLE_PROPERTIES) {
			const value = computed.getPropertyValue(property);
			if (value) target.style.setProperty(property, value);
		}
		target.removeAttribute("class");
	}
	const { width, height } = svgDimensions(svg);
	clone.setAttribute("xmlns", SVG_NAMESPACE);
	if (width > 0) clone.setAttribute("width", String(width));
	if (height > 0) clone.setAttribute("height", String(height));
	if (typeof XMLSerializer !== "undefined") {
		return new XMLSerializer().serializeToString(clone);
	}
	return clone.outerHTML;
}

export type PngExportOptions = {
	width?: number;
	height?: number;
	/** CSS colour painted under the chart; omitted means transparent. */
	background?: string;
	/** Device-pixel scale; 2 by default for crisp copy on HiDPI screens. */
	scale?: number;
};

/**
 * Rasterise an SVG string to a PNG Blob at `scale`x. Throws when no canvas
 * exists (jsdom, a renderer without 2D canvas) or the SVG cannot be decoded,
 * so the caller can show its failure toast instead of copying nothing.
 */
export async function svgToPngBlob(
	svgMarkup: string,
	options: PngExportOptions = {},
): Promise<Blob> {
	if (typeof document === "undefined" || typeof Image === "undefined") {
		throw new Error("canvas-unavailable");
	}
	const parsedWidth = Number.parseFloat(
		SVG_WIDTH_RE.exec(svgMarkup)?.[1] ?? "",
	);
	const parsedHeight = Number.parseFloat(
		SVG_HEIGHT_RE.exec(svgMarkup)?.[1] ?? "",
	);
	const width =
		options.width ?? (Number.isFinite(parsedWidth) ? parsedWidth : 0);
	const height =
		options.height ?? (Number.isFinite(parsedHeight) ? parsedHeight : 0);
	if (width <= 0 || height <= 0) throw new Error("svg-size-unavailable");
	const scale = options.scale ?? 2;
	const canvas = document.createElement("canvas");
	canvas.width = Math.ceil(width * scale);
	canvas.height = Math.ceil(height * scale);
	const context = canvas.getContext("2d");
	if (!context || typeof canvas.toBlob !== "function") {
		throw new Error("canvas-unavailable");
	}
	const image = new Image();
	await new Promise<void>((resolve, reject) => {
		image.onload = () => resolve();
		image.onerror = () => reject(new Error("svg-decode-failed"));
		image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
	});
	context.scale(scale, scale);
	if (options.background) {
		context.fillStyle = options.background;
		context.fillRect(0, 0, width, height);
	}
	context.drawImage(image, 0, 0, width, height);
	return await new Promise<Blob>((resolve, reject) => {
		canvas.toBlob((blob) => {
			if (blob) resolve(blob);
			else reject(new Error("png-encode-failed"));
		}, "image/png");
	});
}

/** The figure's own ground colour, from the theme's CSS variables. */
export function resolveChartBackground(element: Element): string | undefined {
	if (typeof getComputedStyle !== "function") return undefined;
	const style = getComputedStyle(element);
	for (const token of ["--color-surface", "--color-canvas"]) {
		const value = style.getPropertyValue(token).trim();
		if (value) return value;
	}
	const background = style.backgroundColor.trim();
	return background &&
		background !== "transparent" &&
		background !== "rgba(0, 0, 0, 0)"
		? background
		: undefined;
}

export type SvgCopyOptions = PngExportOptions & {
	serialize?: SvgSerializeOptions;
};

/** Serialise the chart SVG to PNG at 2x and write it to the clipboard. */
export async function copySvgAsPng(
	svg: SVGSVGElement,
	options: SvgCopyOptions = {},
): Promise<void> {
	const markup = serializeSvgForExport(svg, options.serialize);
	const { width, height } = svgDimensions(svg);
	const blob = await svgToPngBlob(markup, {
		width: options.width ?? width,
		height: options.height ?? height,
		background: options.background ?? resolveChartBackground(svg),
		scale: options.scale ?? 2,
	});
	if (
		typeof navigator === "undefined" ||
		!navigator.clipboard?.write ||
		typeof ClipboardItem === "undefined"
	) {
		throw new Error("clipboard-unavailable");
	}
	await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

/** Write text to the system clipboard, failing loudly when unavailable. */
export async function copyTextToClipboard(text: string): Promise<void> {
	if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
		throw new Error("clipboard-unavailable");
	}
	await navigator.clipboard.writeText(text);
}
