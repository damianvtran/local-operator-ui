/**
 * What a markdown link INSIDE a canvas document points at.
 *
 * A transcript anchor stands alone - there is no document around it - so
 * `classifyHref` can only name URLs and `file://` URLs and has to call every
 * relative token `other`. A canvas document is itself a file on disk, so a
 * relative destination has a root to resolve against: the document's own
 * directory. That root is the ONE rule this module adds; every other shape is
 * handed to `classifyHref` untouched, so a URL or a `file://` URL cannot mean
 * two different things on the two surfaces.
 *
 * THE RAW `href` ATTRIBUTE IS THE INPUT, never the anchor's `.href` property:
 * Chromium resolves that property against the renderer's own base URL, so
 * `brief.md` would arrive as `http://localhost/brief.md` and every relative link
 * in the canvas would be misclassified as an external URL.
 *
 * Pure and DOM-free, like `link-actions.ts`: the matrix (and this resolver)
 * are asserted directly in `scripts/canvas-markdown-links.test.mjs` rather than
 * read off a frame.
 */

import { type LinkTarget, classifyHref, decodeHrefPath } from "./link-actions";

/** A URI scheme, which is never a relative filesystem path. */
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * The two path roots the classifier resolves without guessing. A document path
 * has to be one of them for a relative destination to resolve against it: an
 * artifact's `artifact:<digest>` or a bare relative token names no directory.
 */
const ROOTED = /^(\/|~\/)/;

/**
 * A fragment- or query-only destination names a place IN the open document
 * (`#heading`), which this feature deliberately does not scroll to.
 */
const IN_DOCUMENT = /^[?#]/;

/**
 * Where a RELATIVE destination stops and its fragment or query begins: the first
 * `#` or `?`.
 *
 * The fragment/query is dropped from a relative link because it names a place
 * inside the destination FILE, not part of its path: `brief.md#part` is the
 * sibling `brief.md`, and leaving the suffix on produced a path no file has (a
 * false "No file at …/brief.md#part" strip, and an OS refusal on the press).
 * Only the relative branch strips it - a URL's fragment is the browser's
 * (`https://x/y#z` must stay whole), and `file://` and rooted paths keep the
 * classifier's answer untouched.
 */
const RELATIVE_SUFFIX = /[?#]/;

/**
 * The directory a relative href resolves against, or `null` when the document
 * path is not a rooted filesystem spelling.
 */
function directoryOf(documentPath: string | null | undefined): string | null {
	if (!documentPath || !ROOTED.test(documentPath)) return null;
	const cut = documentPath.lastIndexOf("/");
	// `/doc.md` has its slash at 0; `~/doc.md` at 1, leaving the `~` root itself.
	if (cut <= 0) return "/";
	const dir = documentPath.slice(0, cut);
	return dir === "~" ? "~" : dir;
}

/**
 * Collapse `.`, `..`, empty segments and duplicate slashes in a POSIX path.
 *
 * `..` stops at the root rather than climbing above it: `/a/../../b` is `/b`,
 * not a path in the parent of `/`. The `~` spelling is a root of its own here
 * because the probe and the openers expand it, so `~/a/../b` is `~/b`.
 */
function normalizePath(path: string): string {
	const tilde = path === "~" || path.startsWith("~/");
	const absolute = !tilde && path.startsWith("/");
	// The `~` root is a prefix, not a segment to keep beside the prefix below.
	const body = tilde ? path.slice(2) : path;
	const kept: string[] = [];
	for (const segment of body.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			if (kept.length > 0) kept.pop();
			continue;
		}
		kept.push(segment);
	}
	if (tilde) return kept.length > 0 ? `~/${kept.join("/")}` : "~";
	if (absolute) return `/${kept.join("/")}`;
	return kept.join("/");
}

/**
 * Translate an anchor's raw `href` and its document's path into the `LinkTarget`
 * the rest of the app acts on, or `null` when there is no href at all.
 *
 * The table this encodes:
 *
 * - `http(s)://…` -> `url` (the classifier's own answer);
 * - `file://…` on a local host -> `file` with the decoded path (the classifier's
 *   own answer; another host's share stays `other`, exactly as the transcript
 *   treats it);
 * - `~/…` and `/abs…` -> `file` (the probe and the openers expand the tilde);
 * - a relative destination -> `file` resolved against the document's directory
 *   and normalized, with percent-encoding undone once, fail-safe, the same way
 *   `file://` hrefs are decoded; a `#fragment` or `?query` on a relative
 *   destination is dropped first (`brief.md#part` is `brief.md`);
 * - a fragment (`#heading`), `mailto:`, any other scheme, or a relative
 *   destination with no resolvable document path -> `other`, left inert.
 */
export function resolveCanvasHref(
	href: string | null | undefined,
	documentPath: string | null | undefined,
): LinkTarget | null {
	if (!href) return null;
	if (IN_DOCUMENT.test(href)) return { kind: "other", target: href };
	if (SCHEME.test(href) || ROOTED.test(href)) return classifyHref(href);
	const base = directoryOf(documentPath);
	if (!base) return { kind: "other", target: href };
	/* `brief.md#part` / `brief.md?raw=1` name the file before the suffix. */
	const suffix = href.search(RELATIVE_SUFFIX);
	const destination = suffix === -1 ? href : href.slice(0, suffix);
	if (!destination) return { kind: "other", target: href };
	const relative = decodeHrefPath(destination);
	const joined = base === "/" ? `/${relative}` : `${base}/${relative}`;
	return { kind: "file", target: normalizePath(joined) };
}
