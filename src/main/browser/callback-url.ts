/**
 * Sign-in callback URLs, recognised so the browser's PERSISTED records never
 * keep their secrets.
 *
 * WHY THIS EXISTS: an OAuth/OIDC/SAML sign-in lands the tab on a callback such
 * as `https://app.example/callback?code=…&state=…` (or `#access_token=…`). The
 * live tab needs that URL to finish signing in, and nothing here touches it.
 * But three records outlive the tab - the suggestion history
 * (`browser-history.json`), the tab-restore file (`session.json`) and the
 * address field's suggestions - and each used to keep the query verbatim, so a
 * one-shot grant or a bearer token sat on disk and could be offered back while
 * typing. Those boundaries consult this module.
 *
 * ONE DEFINITION, NOT A SECOND ONE: the parameter sets and the "is this a
 * callback" rule are a port of the core runtime's
 * `local_operator/callback_url_redaction.py` (damianvtran/local-operator#4795),
 * which masks the same values in browser tool results. Keep the two in step:
 *   - ALWAYS_SENSITIVE names are credentials wherever they appear;
 *   - `code`, `state`, `nonce`, `session_state` are sensitive ONLY on a
 *     callback-shaped URL (an always-sensitive name present, or an opaque
 *     `code` of >= 16 chars beside `session_state`/`iss`/`client_info`, beside an
 *     opaque `state`, or under a sign-in path segment), so a shop's
 *     `?code=US&state=CA` stays an ordinary link;
 *   - `RelayState`, `SAMLRequest`, `redirect_uri`, `scope` carry no credential
 *     and are never masked.
 *
 * DELIBERATELY NOT A GLOBAL REDACTION LAYER: callers apply it at their own
 * persistence or suggestion boundary only. Every pattern is anchored at a
 * delimiter, so a long unbroken run (a `data:` URL, base64) is scanned once,
 * not once per offset - this runs on the main process.
 */

/** The marker the core runtime writes in place of a masked value
 * (`redaction_shapes.REDACTION_MARKER`). Spelled in two halves only so tooling
 * that scans source for the marker does not mistake this definition for a
 * masked secret. */
export const CALLBACK_REDACTION_MARKER = `[${"red"}acted]`;

/** Parameter names whose value is a credential wherever it appears in a URL.
 * Lowercased; compared case-insensitively. */
const ALWAYS_SENSITIVE = new Set([
	"access_token",
	"id_token",
	"refresh_token",
	"logout_token",
	"client_secret",
	"client_assertion",
	"assertion",
	"samlresponse",
	"samlart",
	"code_verifier",
	"oauth_token",
	"oauth_verifier",
	"token",
	"password",
	"passwd",
	"secret",
	"sig",
	"signature",
]);

/** Ordinary words that are a grant / replay binding only on a callback URL. */
const CALLBACK_SENSITIVE = new Set(["code", "state", "nonce", "session_state"]);

/** Companions that, next to an opaque `code`, make a URL an OAuth callback
 * (RFC 6749 `state`; OIDC `session_state`; RFC 9207 `iss`; Entra `client_info`).
 * `state` is handled separately: it counts only when it looks generated. */
const CODE_COMPANIONS_BUT_STATE = new Set([
	"session_state",
	"iss",
	"client_info",
]);

/** Path segments that name a sign-in landing page. */
const CALLBACK_PATH =
	/(?:^|[/._-])(?:callback|callbacks|redirect|oauth2?|oidc|auth|authorize|signin|sign-in|login|sso|acs|saml|cb)(?:$|[/._-])/i;

/** An authorization code is opaque and long; `?code=US` is a country code. */
const CODE_MIN_CHARS = 16;

/** A URL-ish token: a run without whitespace or wrapping delimiters that
 * contains `?` or `#`. No scheme is required - an untitled page's fallback
 * title can drop it. The lookbehind anchors a token at the START of a run;
 * unanchored, the scan was quadratic on a long run (core #4795). */
const URL_TOKEN = /(?<![^\s"'<>`])[^\s"'<>`]*[?#][^\s"'<>`]*/g;

/** One `name=value` pair, tried only right after a separator (sticky). */
const PAIR = /([A-Za-z0-9_.-]+)=([^&#;\s"'<>`()[\]{}]*)/y;

/** Where a pair may begin: right after one of these. */
const PAIR_SEPARATOR = /[?#&;]/g;

/** The `?`/`#` that ends a URL's head (`isCallback`'s path check). */
const QUERY_OR_FRAGMENT = /[?#]/;

/** A `state` made of letters only - a form field, not a minted value. */
const LETTERS_ONLY = /^\p{L}+$/u;

/** Trailing punctuation that ends a sentence rather than a value. */
const TRAILING = ".,;:!?";

interface Pair {
	name: string;
	start: number;
	end: number;
}

/** The lowercased name and value span of each query/fragment pair. A pair
 * begins right after `?`, `#`, `&` or `;`; an `=` inside a value (base64
 * padding) is not a new pair, and positions inside a value already taken are
 * skipped, so the walk is linear. */
function pairs(token: string): Pair[] {
	const found: Pair[] = [];
	const q = token.indexOf("?");
	const h = token.indexOf("#");
	const start = q === -1 ? h : h === -1 ? q : Math.min(q, h);
	if (start === -1) return found;
	let consumed = start;
	PAIR_SEPARATOR.lastIndex = start;
	for (
		let separator = PAIR_SEPARATOR.exec(token);
		separator !== null;
		separator = PAIR_SEPARATOR.exec(token)
	) {
		if (separator.index < consumed) continue;
		PAIR.lastIndex = separator.index + 1;
		const match = PAIR.exec(token);
		if (match === null) continue;
		consumed = PAIR.lastIndex;
		const valueStart = PAIR.lastIndex - match[2].length;
		let valueEnd = PAIR.lastIndex;
		while (valueEnd > valueStart && TRAILING.includes(token[valueEnd - 1]))
			valueEnd -= 1;
		found.push({
			name: match[1].toLowerCase(),
			start: valueStart,
			end: valueEnd,
		});
	}
	return found;
}

/** A `state` that looks generated, not a form field (`state=CA`). */
function isOpaqueState(value: string): boolean {
	return value.length >= 8 && !LETTERS_ONLY.test(value);
}

/** The path of `scheme://host/path` (or `host/path`), without the host. */
function pathOf(head: string): string {
	const marker = head.indexOf("://");
	const withoutScheme = marker === -1 ? head : head.slice(marker + 3);
	const slash = withoutScheme.indexOf("/");
	return slash === -1 ? "" : withoutScheme.slice(slash);
}

function isCallback(token: string, found: Pair[]): boolean {
	const names = new Set(found.map((pair) => pair.name));
	for (const name of names) if (ALWAYS_SENSITIVE.has(name)) return true;
	const longestCode = Math.max(
		0,
		...found
			.filter((pair) => pair.name === "code")
			.map((pair) => pair.end - pair.start),
	);
	if (longestCode < CODE_MIN_CHARS) return false;
	for (const name of names)
		if (CODE_COMPANIONS_BUT_STATE.has(name)) return true;
	if (
		found.some(
			(pair) =>
				pair.name === "state" &&
				isOpaqueState(token.slice(pair.start, pair.end)),
		)
	)
		return true;
	const head = token.split(QUERY_OR_FRAGMENT, 1)[0];
	return CALLBACK_PATH.test(pathOf(head));
}

/** `[start, end)` of each value to mask in `token`. */
function sensitiveSpans(token: string): Array<[number, number]> {
	const found = pairs(token);
	if (found.length === 0) return [];
	const callback = isCallback(token, found);
	const spans: Array<[number, number]> = [];
	for (const { name, start, end } of found) {
		if (
			!ALWAYS_SENSITIVE.has(name) &&
			!(callback && CALLBACK_SENSITIVE.has(name))
		)
			continue;
		const value = token.slice(start, end);
		if (value.length === 0 || value === CALLBACK_REDACTION_MARKER) continue;
		spans.push([start, end]);
	}
	return spans;
}

/** Cheap gate: no `=` or no `?`/`#` means no pair can exist. */
function mayCarryPairs(text: string): boolean {
	return text.includes("=") && (text.includes("?") || text.includes("#"));
}

/**
 * Whether this URL (query OR fragment) carries a sign-in callback value or a
 * credential-named parameter. Persistence boundaries DROP such a URL rather
 * than storing a masked copy: a masked `?code=<marker>` is not a page anyone
 * can return to, so offering it as a suggestion would be a broken navigation,
 * and the stripped `/callback` alone is a dead end of the same kind.
 */
export function isCallbackUrl(url: string): boolean {
	if (!mayCarryPairs(url)) return false;
	return sensitiveSpans(url).length > 0;
}

/**
 * `text` with every callback/credential VALUE inside any URL-ish token
 * replaced by the marker; names, host, path and ordinary parameters stay
 * byte-identical. Text with nothing to mask is returned unchanged (same
 * string), so ordinary titles are untouched.
 *
 * For display text only (a page title that is, or contains, such a URL),
 * never for a URL that would be navigated to - see `isCallbackUrl`.
 */
export function maskCallbackText(text: string): string {
	if (!mayCarryPairs(text)) return text;
	let out = "";
	let last = 0;
	let changed = false;
	URL_TOKEN.lastIndex = 0;
	for (
		let token = URL_TOKEN.exec(text);
		token !== null;
		token = URL_TOKEN.exec(text)
	) {
		// A zero-width match cannot happen (`[?#]` is required), but guard the
		// loop anyway: a regex edit must not be able to spin the main process.
		if (token[0].length === 0) {
			URL_TOKEN.lastIndex += 1;
			continue;
		}
		const spans = sensitiveSpans(token[0]);
		if (spans.length === 0) continue;
		changed = true;
		for (const [start, end] of spans) {
			out += text.slice(last, token.index + start) + CALLBACK_REDACTION_MARKER;
			last = token.index + end;
		}
	}
	return changed ? out + text.slice(last) : text;
}

/** Whether `text` contains any URL-ish token `maskCallbackText` would mask. */
export function containsCallbackUrl(text: string): boolean {
	return maskCallbackText(text) !== text;
}

/** C0/C1 controls - the length prefixes and padding of a serialised blob. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control bytes is the point
const CONTROL_RUN = /[\u0000-\u001f\u007f-\u009f]+/g;

/**
 * Whether a Chromium page state (base64, otherwise opaque to this app) embeds
 * a callback URL. The serialised state carries an entry's URL AND ITS
 * REFERRER, so the page a callback led to can hold the callback's `?code=` in
 * its referrer even after the callback entry itself is dropped. Strings in it
 * are UTF-8 or UTF-16LE, so both decodings are scanned, with control bytes
 * read as separators.
 */
export function pageStateCarriesCallback(pageState: string): boolean {
	const bytes = Buffer.from(pageState, "base64");
	for (const encoding of ["latin1", "utf16le"] as const) {
		const text = bytes.toString(encoding).replace(CONTROL_RUN, " ");
		if (containsCallbackUrl(text)) return true;
	}
	return false;
}
