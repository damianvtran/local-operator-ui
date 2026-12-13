/**
 * Pure, React-free, DOM-free parser and label resolution for inline session
 * mention links (`[Session Name](session://<session_id>)`).
 *
 * Shared cross-surface contract:
 *  - Scheme is case-insensitive (`session://`), while the captured ID keeps
 *    its exact spelling.
 *  - Session IDs must start with an ASCII alphanumeric character and contain
 *    only `[A-Za-z0-9_-]` up to 64 characters total. Slashes, dots, queries,
 *    fragments, percent-encoding, whitespace and control characters are all
 *    rejected so malformed `session:` destinations can never escape into
 *    external link handlers or URL path traversal.
 *  - Label precedence: live session title (`row.title` / wire `name`, trimmed
 *    non-empty) > markdown `[Label]` > `sessionId.slice(0, 8)`.
 */

/** Fast case-insensitive prefix check for valid-shaped `session://` links. */
export const SESSION_HREF_HINT = /^session:\/\//i;

/** Catches any `session:` scheme (including malformed ones without `//`). */
const SESSION_SCHEME_RE = /^session:/i;

/** Strict cross-surface session-mention href validator. */
const SESSION_HREF_RE = /^session:\/\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/i;

/**
 * True when `href` uses the `session:` scheme (valid or malformed), so anchor
 * renderers always intercept it and never fall through to `target="_blank"` /
 * `shell.openExternal`.
 */
export function isSessionScheme(href: string): boolean {
	return SESSION_SCHEME_RE.test(href.trim());
}

/**
 * Parse a `session://<session_id>` href and return the validated `session_id`,
 * or `null` if the scheme, separator, or ID fails validation.
 *
 * Does NOT trim surrounding whitespace: leading/trailing whitespace and
 * control characters are rejected identically to `LINK_URL_TRANSFORM`.
 */
export function parseSessionHref(href: string): string | null {
	const match = SESSION_HREF_RE.exec(href);
	return match ? match[1] : null;
}

/**
 * Recursively flatten plain text out of React markdown anchor children without
 * importing React, so even formatted labels like `[**Deploy** fix](session://id)`
 * produce a clean fallback label string.
 */
export function extractMentionLabelText(node: unknown): string {
	if (typeof node === "string") return node;
	if (typeof node === "number") return String(node);
	if (Array.isArray(node)) {
		let combined = "";
		for (const part of node) {
			combined += extractMentionLabelText(part);
		}
		return combined;
	}
	if (
		node !== null &&
		typeof node === "object" &&
		"props" in node &&
		node.props !== null &&
		typeof node.props === "object" &&
		"children" in node.props
	) {
		return extractMentionLabelText(
			(node.props as { children?: unknown }).children,
		);
	}
	return "";
}

/**
 * Resolve the display label for an inline session mention:
 * live title (`row.title`, or raw `row.name` if present) > markdown `[Label]` >
 * first 8 characters of `sessionId`.
 */
export function resolveSessionMentionLabel(
	row: { title?: string | null; name?: unknown } | null | undefined,
	fallbackLabel: string | null | undefined,
	sessionId: string,
): string {
	const liveTitle =
		typeof row?.title === "string" && row.title.trim() !== ""
			? row.title.trim()
			: typeof row?.name === "string" && row.name.trim() !== ""
				? row.name.trim()
				: "";
	if (liveTitle !== "") return liveTitle;
	const fallback =
		typeof fallbackLabel === "string" ? fallbackLabel.trim() : "";
	if (fallback !== "") return fallback;
	return sessionId.slice(0, 8);
}
