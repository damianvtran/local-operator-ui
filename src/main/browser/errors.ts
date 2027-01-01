import { BridgeCommandError } from "./vendor/driver/errors";

/**
 * The one typed failure this host raises, and the only way a command ends in an
 * error response.
 *
 * THE CLASS IS VENDORED, not re-implemented. `errors.ts` is one of the modules
 * design 12.2 shares with the extension — the same throw shape crossing the
 * same wire — so this file is a thin, host-named alias over the vendored copy
 * and the app's imports (`./errors`, `BrowserHostError`) are unchanged.
 *
 * WHY THE ALIAS MATTERS RATHER THAN A LOOKALIKE CLASS: `rpc.ts` recognises a
 * typed failure with `instanceof`. A second class here would fail that test for
 * every error raised inside a vendored module (a `deadline()` stall is the
 * everyday case), which would silently demote a typed error with its `data` to
 * a bare `internal` — the exact shape QA round 1 flagged as unreadable.
 *
 * `code` is deliberately NOT checked against `ERROR_CODES` at construction
 * time. The reason is the one the extension's own header documents: the
 * released session drops a frame whose code it does not know, so an unknown
 * code is a silent hang rather than a visible failure, and a dev-time throw
 * here would surface that as a crash in the app instead. `rpc.ts` downgrades an
 * unrecognised code to `internal` on the way out, which is the safe direction.
 */
export { BridgeCommandError as BrowserHostError };

/** Narrow an unknown throwable to a `data` discriminator without a cast. */
export function errorData(error: unknown): Record<string, unknown> {
	return error instanceof BridgeCommandError ? error.data : {};
}

/**
 * URL substring matcher for error text. Quoted `loadURL` failures
 * (`ERR_ABORTED (-3) loading '<url>'`) stop at the quote; bare URLs in prose
 * stop at whitespace or angle brackets.
 */
const URL_IN_ERROR_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;
const QUERY_OR_FRAGMENT_RE = /[?#]/;

/**
 * Reduce one URL to scheme + host (with non-default port, never userinfo) +
 * pathname, dropping the query and fragment ENTIRELY.
 *
 * Why drop rather than mask named keys: auth and OAuth URLs carry session,
 * device and state handles under provider-specific names (`dsh`, `client_info`,
 * opaque fragment tokens) that a name allowlist can never exhaust. Dropping
 * query and fragment together is deterministic, cannot leak a value through an
 * unlisted key, and leaves a clean URL (`https://accounts.google.com/v3/signin/
 * challenge/pwd`) that still says where navigation was headed.
 */
export function sanitizeUrlForError(raw: string): string {
	if (typeof raw !== "string" || !raw) return "";
	try {
		const url = new URL(raw);
		// `url.host` includes a non-default port and never includes userinfo.
		return `${url.protocol}//${url.host}${url.pathname || "/"}`;
	} catch {
		const cut = raw.search(QUERY_OR_FRAGMENT_RE);
		return cut >= 0 ? raw.slice(0, cut) : raw;
	}
}

/**
 * Strip query, fragment and userinfo from URLs embedded in an error string,
 * while leaving clean URLs (no query, fragment or userinfo) byte-identical.
 *
 * Used only on error strings and error payloads, never on success `url` fields
 * where an agent may legitimately need the page's query state.
 */
export function sanitizeErrorTextForUrls(text: string): string {
	if (typeof text !== "string" || !text.includes("://")) return text ?? "";
	return text.replace(URL_IN_ERROR_TEXT, (match) => {
		const trimmed = match.replace(/[\])}>]+$/g, "");
		const suffix = match.slice(trimmed.length);
		const schemeEnd = trimmed.indexOf("://") + 3;
		const rest = trimmed.slice(schemeEnd);
		const firstSlash = rest.indexOf("/");
		const authority = firstSlash >= 0 ? rest.slice(0, firstSlash) : rest;
		const hasQueryOrFragment = rest.includes("?") || rest.includes("#");
		if (!hasQueryOrFragment && !authority.includes("@")) return match;
		return sanitizeUrlForError(trimmed) + suffix;
	});
}
