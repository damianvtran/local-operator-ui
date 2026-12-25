/**
 * Which URL hosts name the user's own machine or local network, as pure rules.
 *
 * ONE HOST TEST, SHARED BY BOTH SIDES OF THE BOUNDARY. The main process uses it
 * to refuse handing these hosts to the OS browser (`externalUrlVerdict` in
 * `src/main/window-guards.ts`), to scope the preview CSP (`isStaticServeRequest`)
 * and to contain child-frame navigation (`frameNavigationVerdict`). The renderer
 * uses the same test to recognise a LOCAL WEB LINK - a preview on
 * `http://localhost:3000`, say - and route it into the app's own browser tab
 * instead, so the user can review it side by side with the chat.
 *
 * WHY THE OS DOOR STILL REFUSES THEM. The vetted external door hands http(s) to
 * the user's own browser, and app content can pick the URL. Without the refusal,
 * app content could make the USER's browser issue requests at the loopback
 * daemon, a router console or a dev server - with the browser's cookies, outside
 * the app's trust model. That door is unchanged: a local or private host never
 * reaches `shell.openExternal`. What changed is that the renderer no longer
 * dead-ends those clicks: it opens them in the in-app browser, which is already
 * the surface that holds untrusted pages.
 *
 * Kept pure (strings in, a value out, nothing from Electron or the DOM) so both
 * processes can import it and the rule table is testable without a window.
 */

/** One dot-separated part of an IPv4 literal. */
const IPV4_PART = /^\d{1,3}$/;

/** The IPv4-mapped IPv6 prefix, with the rest of the literal captured. */
const IPV6_MAPPED_PREFIX = /^::ffff:(.+)$/;

/** A hostname's trailing root dot (as in `localhost.`). */
const TRAILING_DOT = /\.$/;

/**
 * True for a dotted-quad IPv4 literal inside a loopback or private range:
 * 0/8 (this network), 127/8 (loopback), 10/8, 172.16/12 and 192.168/16
 * (RFC1918), 169.254/16 (link-local).
 */
function isPrivateIpv4(host: string): boolean {
	const parts = host.split(".");
	if (parts.length !== 4) return false;
	const octets: number[] = [];
	for (const part of parts) {
		if (!IPV4_PART.test(part)) return false;
		const value = Number(part);
		if (value > 255) return false;
		octets.push(value);
	}
	const [a, b] = octets;
	if (a === 0 || a === 127) return true;
	if (a === 10) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 169 && b === 254) return true;
	return false;
}

/**
 * True for an IPv6 literal in ::/::1, ::ffff:<v4> (unwrapped), fe80::/10
 * (link-local) or fc00::/7 (unique-local). `host` is bracket-stripped and
 * lowercased; an unparseable literal refuses.
 */
function isPrivateIpv6(host: string): boolean {
	if (host === "::" || host === "::1") return true;
	const mapped = IPV6_MAPPED_PREFIX.exec(host);
	if (mapped) {
		const rest = mapped[1];
		if (rest.includes(".")) return isPrivateIpv4(rest);
		const groups = rest.split(":");
		if (groups.length === 2) {
			const hi = Number.parseInt(groups[0], 16);
			const lo = Number.parseInt(groups[1], 16);
			if (Number.isFinite(hi) && Number.isFinite(lo)) {
				return isPrivateIpv4(
					[hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join("."),
				);
			}
		}
		return true;
	}
	const first = Number.parseInt(host.split(":")[0] || "0", 16);
	if (!Number.isFinite(first)) return true;
	if ((first & 0xffc0) === 0xfe80) return true;
	if ((first & 0xfe00) === 0xfc00) return true;
	return false;
}

/**
 * Canonical form of a hostname for the local/private rules below: lowercased,
 * with a trailing root dot stripped (`localhost.` is the FQDN spelling of
 * `localhost`; the URL parser does not fold it, and the daemon answers it).
 * ONE normaliser, so the callers of `isLocalOrPrivateHost` cannot disagree
 * about a spelling (round-2 R-2).
 */
const canonicalHost = (hostname: string): string =>
	hostname.toLowerCase().replace(TRAILING_DOT, "");

/**
 * Whether a URL host names the user's own machine or their local network.
 *
 * THE ONE HOST TEST FOR ALL THE LOCAL RULES (round-2 R-2): the external door
 * (security review S-5), the preview CSP predicate (`isStaticServeRequest`), the
 * child-frame navigation rule (`frameNavigationVerdict`) and the renderer's
 * local-web-link router (`localWebUrl`) all call THIS function. Until the first
 * three did, the predicate and the frame rule held a literal three-name set
 * while the door held the family below, so spellings the daemon answers -
 * `localhost.`, `127.0.0.2`, `[::ffff:127.0.0.1]` - got no CSP and no frame
 * containment, and the containment story was "two functions happen to share a
 * constant" rather than a rule. One spelling family, one test: a false positive
 * can only ADD policy (a CSP on a response nothing loads as a document; a frame
 * allowance for a host that is still the user's own), while the other direction
 * is the bypass the rules exist to close.
 *
 * WHY THE OS DOOR HALF EXISTS (security review S-5): the vetted external door
 * hands http(s) to the user's own browser, and a renderer-side script picks the
 * URL. Without this, app content could make the USER's browser issue requests
 * at the loopback daemon, a router console or a dev server - with the browser's
 * cookies, outside the app's trust model. That door still refuses these targets;
 * a local web link the user clicks in the app is instead routed by the renderer
 * into the app's OWN browser (`localWebUrl` below), which is where untrusted
 * pages already live and never leaves the app.
 *
 * The WHATWG URL parser has already canonicalized the host when a verdict sees
 * it: `2130706433`, `0x7f.1` and `127.1` all arrive as `127.0.0.1`, so these
 * checks are over names, not spellings. A name that merely RESOLVES to loopback
 * (`lvh.me`, `localtest.me`) is deliberately NOT covered: resolution is neither
 * pure nor stable, and these rules are over names.
 */
export function isLocalOrPrivateHost(hostname: string): boolean {
	const host = canonicalHost(hostname);
	if (host === "localhost" || host.endsWith(".localhost")) return true;
	if (host.startsWith("[") && host.endsWith("]"))
		return isPrivateIpv6(host.slice(1, -1));
	return isPrivateIpv4(host);
}

/**
 * The normalized URL a local web link names, or null.
 *
 * A LINK A PERSON CLICKED IN THE APP that points at the user's own machine or
 * local network - a dev-server preview (`http://localhost:3000`), a router
 * console - and that the app can therefore open in its own browser. Only http(s)
 * without embedded credentials qualifies: another scheme is not a web page (and
 * the in-app browser refuses it anyway), and a credentialed URL is a different
 * link from its spelling. Everything else - public hosts, other schemes,
 * malformed input - answers null, and its caller keeps the existing paths (the
 * OS browser for public http(s), the existing refusal surface for the rest).
 */
export function localWebUrl(raw: string | null | undefined): string | null {
	if (typeof raw !== "string" || raw.length === 0) return null;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (url.username || url.password) return null;
	if (!url.hostname || !isLocalOrPrivateHost(url.hostname)) return null;
	return url.href;
}
