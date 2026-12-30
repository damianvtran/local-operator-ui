/**
 * Scoped identity for Google sign-in hosts only.
 *
 * WHY SCOPED TO GOOGLE AUTH HOSTS AND NOT GLOBAL:
 * - Globally, the host keeps its plain Chrome-shaped UA (`browserUserAgent()`):
 *   non-`Chrome` tokens broke Cloudflare challenges and WhatsApp/Teams sign-in.
 * - On `accounts.google.com` / `accounts.youtube.com`, Google's `GlifWebSignIn`
 *   Botguard flow rejects a browser whose UA claims `Chrome/<major>` while its
 *   client hints and `navigator.userAgentData` list `Chromium` instead. Presenting
 *   the runtime's native Electron UA on these auth hosts aligns both header
 *   `User-Agent` and `navigator.userAgent` consistently with Chromium's native
 *   client hints (which agree with Electron's UA), while `window.chrome`
 *   (`loadTimes`/`csi`/`app`) and native `navigator.credentials` (no main-world
 *   passkey shim wrapper) complete the surface. Measured to pass Google's trust
 *   check (Orca #36519, Freedom #1326, t3code #45883). Outside Google auth hosts
 *   nothing changes.
 */

export const GOOGLE_AUTH_HOSTS: ReadonlySet<string> = new Set([
	"accounts.google.com",
	"accounts.youtube.com",
]);

/** Whether `rawUrl` is an `https:` URL on a Google sign-in host. Never throws. */
export function isGoogleAuthUrl(rawUrl: string | null | undefined): boolean {
	if (typeof rawUrl !== "string" || !rawUrl) return false;
	try {
		const url = new URL(rawUrl);
		return (
			url.protocol === "https:" &&
			GOOGLE_AUTH_HOSTS.has(url.hostname.toLowerCase())
		);
	} catch {
		return false;
	}
}

/**
 * Whether a network request must present the native Electron UA on the wire so
 * its header and the requesting document's `navigator.userAgent` agree:
 * - `mainFrame` documents on Google auth hosts (their `navigator.userAgent` is
 *   switched by `applyGoogleAuthUserAgent`).
 * - Non-frame subresources (`xhr`, `script`, etc.) initiated by a Google auth
 *   document (which also runs with the Electron `navigator.userAgent`).
 * `subFrame` requests NEVER get a header rewrite: `webContents` UA overrides are
 * tab-scoped to the main document, so a subframe's `navigator.userAgent` stays the
 * tab's session UA while a rewritten `subFrame` header would carry Electron UA
 * (breaking embedded Google Identity Services iframes).
 */
export function shouldUseGoogleAuthIdentity(
	url: string,
	referrer?: string | null,
	resourceType?: string | null,
): boolean {
	if (resourceType === "subFrame") return false;
	if (isGoogleAuthUrl(url)) return true;
	return (
		resourceType !== "mainFrame" &&
		typeof referrer === "string" &&
		isGoogleAuthUrl(referrer)
	);
}

function platformSegment(platform: NodeJS.Platform): string {
	if (platform === "darwin") return "Macintosh; Intel Mac OS X 10_15_7";
	if (platform === "win32") return "Windows NT 10.0; Win64; x64";
	return "X11; Linux x86_64";
}

/** Composes Electron's native default UA from runtime versions (pure, testable). */
export function composeElectronUserAgent(input: {
	chromeVersion: string;
	electronVersion: string;
	platform?: NodeJS.Platform;
}): string {
	const chrome = input.chromeVersion || "0.0.0.0";
	const electron = input.electronVersion || "0.0.0";
	const platform = platformSegment(input.platform ?? process.platform);
	return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Electron/${electron} Safari/537.36`;
}

/**
 * The runtime's unmodified Electron user agent: Electron's own
 * `ContentBrowserClient` default formula (`Chrome/<full> Electron/<ver> Safari/537.36`,
 * matching the reduced `Chrome/<major>.0.0.0` difference by using the real full
 * Chromium build number Electron itself sends). Pure and Electron-import-free so
 * unit tests and header composition share one source.
 */
export function nativeElectronUserAgent(): string {
	return composeElectronUserAgent({
		chromeVersion: process.versions.chrome ?? "0.0.0.0",
		electronVersion: process.versions.electron ?? "0.0.0",
	});
}

function withUserAgentHeader(
	headers: Record<string, string>,
	userAgent: string,
): Record<string, string> {
	const next = { ...headers };
	const key =
		Object.keys(next).find((k) => k.toLowerCase() === "user-agent") ??
		"User-Agent";
	next[key] = userAgent;
	return next;
}

/**
 * Keeps the outgoing `User-Agent` header consistent with the document's
 * `navigator.userAgent`, preserving header casing and every other header:
 * - Google auth documents (`mainFrame`) and their non-frame subresources get
 *   native Electron UA (`electronUa` override or lazily computed default — never
 *   evaluated on non-matching requests).
 * - Non-Google `mainFrame` requests get `sessionUa` when provided, because Chromium
 *   snapshots outgoing main-frame headers BEFORE `did-start-navigation` clears a
 *   prior Google `webContents` UA override (otherwise the first navigation off
 *   Google sends a stale `Electron/` header next to a Chrome `navigator.userAgent`).
 * - Subframes and all other requests are returned unchanged (same reference when
 *   untouched, input object never mutated).
 */
export function withGoogleAuthUserAgent(
	url: string,
	referrer: string | null | undefined,
	resourceType: string | undefined,
	headers: Record<string, string>,
	sessionUa?: string,
	electronUa?: string,
): Record<string, string> {
	if (shouldUseGoogleAuthIdentity(url, referrer, resourceType)) {
		return withUserAgentHeader(
			headers,
			electronUa ?? nativeElectronUserAgent(),
		);
	}
	if (resourceType === "mainFrame" && sessionUa !== undefined) {
		return withUserAgentHeader(headers, sessionUa);
	}
	return headers;
}

/**
 * Applies the per-webContents UA override so `navigator.userAgent` agrees with the
 * `User-Agent` request header on Google auth documents and resets to the session
 * default (`""`) everywhere else. Safe to call on every main-frame navigation.
 */
export function applyGoogleAuthUserAgent(
	contents: {
		isDestroyed(): boolean;
		setUserAgent(userAgent: string): void;
	},
	url: string,
): void {
	try {
		if (contents.isDestroyed()) return;
		contents.setUserAgent(
			isGoogleAuthUrl(url) ? nativeElectronUserAgent() : "",
		);
	} catch {
		// A view torn down mid-navigation needs no UA update.
	}
}

/** What the navigation-commit path should do with the user-agent override.
 *
 *   apply        the committed document IS a Google auth host: arm the Electron
 *                UA now (this is what gives a Google page reached through a
 *                redirect its Electron `navigator.userAgent`).
 *   defer-reset  a non-Google document committed while the Electron override is
 *                still armed (the navigation began on a Google host and was
 *                redirected away, e.g. Google OAuth's 302 to the site's own
 *                callback). The reset must wait until the load has stopped:
 *                Chromium's `WebContentsImpl::SetUserAgentOverride` reloads the
 *                page (`ReloadType::BYPASSING_CACHE`) whenever the override
 *                changes while the frame tree is still loading and the visible
 *                entry was loaded with an override — and a fresh commit is still
 *                loading. Replaying a single-use OAuth callback URL that way is
 *                what turned Atlas/Okta sign-in into
 *                `access_denied / Social transaction expired`.
 *   none         nothing to change. */
export type GoogleAuthCommitUserAgentPlan = "apply" | "defer-reset" | "none";

/**
 * Pure decision for a main-frame commit. `currentUserAgent` is
 * `webContents.getUserAgent()`, which reports Electron's override string: the
 * session UA Electron seeds every new WebContents with
 * (`SetUserAgent(GetBrowserContext()->GetUserAgent())` in its constructor),
 * the override while one is set, and `""` after a reset (`setUserAgent("")`).
 * The session UA is Chrome-shaped and never equals the native Electron UA, so
 * equality with `nativeElectronUserAgent()` means exactly "the Google-auth
 * override is the one currently armed".
 */
export function googleAuthCommitUserAgentPlan(
	url: string,
	currentUserAgent: string,
): GoogleAuthCommitUserAgentPlan {
	if (isGoogleAuthUrl(url)) return "apply";
	return currentUserAgent === nativeElectronUserAgent()
		? "defer-reset"
		: "none";
}
