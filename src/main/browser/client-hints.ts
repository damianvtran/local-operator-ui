import type { Session } from "electron";
import { withGoogleAuthUserAgent } from "./google-auth-identity";

/**
 * The browser tab's User-Agent Client Hints — the `Sec-CH-UA*` request headers —
 * made to agree with what the same tab's page already reads from
 * `navigator.userAgentData` and `navigator.userAgent`.
 *
 * WHY THIS EXISTS (operator report: Google sign-in answered the tab with
 * "Couldn't sign you in — This browser or app may not be secure"). The UA STRING
 * was already Chrome-shaped (`profile.ts` `browserUserAgent`), but a sign-in
 * risk check reads more than the string. Measured 2026-11-07 on a loopback page
 * that echoes request headers, Electron 45.1.0 / Chromium 156.0.8078.49 against
 * Google Chrome 156.0.8078.81 on the same machine:
 *
 *   surface                         this tab (live 0.52.1 + built main)  Chrome
 *   navigation Sec-CH-UA*           ABSENT (none at all)                  sent
 *   high-entropy after Accept-CH    never sent (Accept-CH ignored)        sent
 *   subresource Sec-CH-UA           "Not:A-Brand";v="8", "Chromium";v="156"  + "Google Chrome"
 *   navigator.userAgentData.brands  Not:A-Brand 8, Chromium 156           + Google Chrome 156
 *
 * So the defect is a browser that claims `Chrome/156` in its UA string and then
 * sends NO client hints on its document requests — a shape no real Chromium-based
 * browser has, and exactly the inconsistency a "is this a real browser" check is
 * built to notice. The cause is structural, not a setting: client hints on a
 * NAVIGATION are added by Chrome's browser-side `ClientHintsControllerDelegate`
 * (which also persists `Accept-CH`), and Electron's browser context has none; the
 * renderer adds the low-entropy trio to its own SUBRESOURCE requests, which is why
 * those carry it and documents do not. `session.setUserAgent` has no metadata
 * parameter, so nothing in Electron's API reaches either gap.
 *
 * WHY "Chromium" AND NOT "Google Chrome" — the measured constraint. The JS surface
 * (`navigator.userAgentData`, and the renderer's own subresource headers that
 * follow it) can only be changed by CDP `Emulation.setUserAgentOverride` with
 * `userAgentMetadata`, and only while a debugger is attached to that view
 * (measured: with the override set, JS brands and subresource headers gained
 * "Google Chrome" but navigation requests STILL carried no `Sec-CH-UA` — the CDP
 * route does not reach the missing delegate either). Claiming "Google Chrome" in
 * headers would therefore need a debugger attached to EVERY view in the
 * partition — human tabs, popups and restored tabs included — from before its
 * first request, and re-applied after DevTools takes the view; a tab where that
 * slipped would present headers and JS that disagree, which is the exact defect
 * being fixed. Presenting the engine's own identity instead — the brand list the
 * runtime already gives the page — is consistent on every view by construction,
 * because the only half that was missing (the browser-side headers) is supplied
 * here at the session's network layer, for every request any view makes. It is
 * also the truthful one: this IS Chromium, and a Chromium browser presents exactly
 * `Chrome/<major>.0.0.0` plus a `[GREASE, "Chromium"]` brand list.
 *
 * WHAT IS DELIBERATELY NOT DONE: no other-engine spoofing, no JS shims in the
 * page's world (a patched `navigator` is itself detectable), and no `Critical-CH`
 * restart — Chrome retries a navigation whose response lists critical hints it did
 * not send; this layer cannot restart a request, so an opted-in origin receives
 * high-entropy hints from its NEXT request onward. The opt-ins live in memory for
 * the process lifetime (Chrome persists them in prefs), so the first document
 * request after a restart behaves like a first visit.
 */

/** The facts the hints are composed from, injected so the composition is pure. */
export interface ClientHintFacts {
	/** `process.versions.chrome`, e.g. `156.0.8078.49`. */
	chromeVersion: string;
	/** `process.platform`. */
	platform: NodeJS.Platform;
	/** `process.arch`. */
	arch: string;
	/**
	 * The OS version as Chromium reports it in `platformVersion`: on macOS the
	 * product version (`process.getSystemVersion()`), on Linux the kernel release.
	 */
	platformVersion: string;
}

export interface BrandVersion {
	brand: string;
	version: string;
}

/**
 * Chromium's GREASEd brand list, reproduced from
 * `components/embedder_support/user_agent_utils.cc` (`GenerateBrandVersionList`
 * / `GetGreasedUserAgentBrandVersion`), seeded by the major version exactly as
 * Chromium seeds it. Reproduced rather than invented because the page reads the
 * runtime's own copy of this list from `navigator.userAgentData`, and the header
 * must say the same thing byte for byte; the drift check in `installClientHints`
 * compares this against the renderer's own subresource header at run time.
 *
 * Pinned against real values in `scripts/browser-client-hints.test.mjs`
 * (Chrome 120 `"Not_A Brand";v="8"`, Chrome 124 `"Not-A.Brand";v="99"` last,
 * Chromium 156 `"Not:A-Brand";v="8"` first, as measured here).
 */
export function greasedBrandList(
	major: number,
	full: string | null,
	extraBrand: string | null = null,
): BrandVersion[] {
	const chars = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
	const versions = ["8", "99", "24"];
	const grease = {
		brand: `Not${chars[major % chars.length]}A${chars[(major + 1) % chars.length]}Brand`,
		version: versions[major % versions.length],
	};
	const fullOf = (v: string) => (full === null ? v : `${v}.0.0.0`);
	const greased = { brand: grease.brand, version: fullOf(grease.version) };
	const chromium = { brand: "Chromium", version: full ?? String(major) };
	if (extraBrand === null) {
		const order = [
			[0, 1],
			[1, 0],
		][major % 2];
		const list: BrandVersion[] = [];
		list[order[0]] = greased;
		list[order[1]] = chromium;
		return list;
	}
	const orders = [
		[0, 1, 2],
		[0, 2, 1],
		[1, 0, 2],
		[1, 2, 0],
		[2, 0, 1],
		[2, 1, 0],
	];
	const order = orders[major % orders.length];
	const list: BrandVersion[] = [];
	list[order[0]] = greased;
	list[order[1]] = chromium;
	list[order[2]] = { brand: extraBrand, version: full ?? String(major) };
	return list;
}

/** Structured-header serialisation of a brand list: `"A";v="1", "B";v="2"`. */
export function brandHeader(list: BrandVersion[]): string {
	return list
		.map(({ brand, version }) => `"${brand}";v="${version}"`)
		.join(", ");
}

const quoted = (value: string) => `"${value}"`;

/** Chromium's `platform` names for the hints. */
function platformName(platform: NodeJS.Platform): string {
	if (platform === "darwin") return "macOS";
	if (platform === "win32") return "Windows";
	if (platform === "linux") return "Linux";
	return "Unknown";
}

/** Chromium's `architecture` hint: `arm`/`x86`, with bitness carried separately. */
function architecture(arch: string): string {
	return arch.startsWith("arm") ? "arm" : "x86";
}

/** `platformVersion` normalised to three dot-separated numbers, as Chromium sends. */
export function normalisePlatformVersion(raw: string): string {
	const parts = (raw.match(/\d+/g) ?? []).slice(0, 3);
	while (parts.length < 3) parts.push("0");
	return parts.join(".");
}

/**
 * Every hint this tab can send, keyed by lowercase header name.
 *
 * `lowEntropy` goes on every request to a potentially trustworthy URL, as Chrome
 * sends it; `highEntropy` only to an origin that asked for that hint by
 * `Accept-CH`.
 *
 * WINDOWS OMITS ONLY `sec-ch-ua-platform-version`: Chromium's Windows value is the
 * UniversalApiContract version, which nothing in Node reports, and a fabricated
 * value would be a new inconsistency rather than a fix. Everything else — the
 * low-entropy trio included, which is the part the defect was about — needs no
 * OS version, so Windows documents get it like every other platform (review
 * round 1, R1-3). An origin that asks for the platform version there gets no
 * answer, which is a smaller claim than Chrome's, never a different one.
 */
export function composeClientHints(facts: ClientHintFacts): {
	lowEntropy: Record<string, string>;
	highEntropy: Record<string, string>;
} | null {
	const full = facts.chromeVersion;
	const major = Number.parseInt(full.split(".")[0] ?? "", 10);
	if (!Number.isFinite(major) || major <= 0) return null;
	return {
		lowEntropy: {
			"sec-ch-ua": brandHeader(greasedBrandList(major, null)),
			"sec-ch-ua-mobile": "?0",
			"sec-ch-ua-platform": quoted(platformName(facts.platform)),
		},
		highEntropy: {
			"sec-ch-ua-full-version-list": brandHeader(greasedBrandList(major, full)),
			"sec-ch-ua-full-version": quoted(full),
			...(facts.platform === "win32"
				? {}
				: {
						"sec-ch-ua-platform-version": quoted(
							normalisePlatformVersion(facts.platformVersion),
						),
					}),
			"sec-ch-ua-arch": quoted(architecture(facts.arch)),
			"sec-ch-ua-bitness": quoted(facts.arch.endsWith("64") ? "64" : "32"),
			"sec-ch-ua-model": quoted(""),
			"sec-ch-ua-wow64": "?0",
			"sec-ch-ua-form-factors": quoted("Desktop"),
		},
	};
}

/**
 * The hint names an `Accept-CH` value asks for, lowercased; unknown names are
 * kept (they are simply never matched by `highEntropy`).
 */
export function parseAcceptCh(values: string[] | undefined): Set<string> {
	const names = new Set<string>();
	for (const value of values ?? []) {
		for (const part of value.split(",")) {
			const name = part.trim().toLowerCase();
			if (name) names.add(name);
		}
	}
	return names;
}

/**
 * `Permissions-Policy` directive names for high-entropy User-Agent Client Hints,
 * mapped to their lowercase HTTP header names.
 */
const PERMISSIONS_POLICY_CLIENT_HINTS: Readonly<Record<string, string>> = {
	"ch-ua-arch": "sec-ch-ua-arch",
	"ch-ua-bitness": "sec-ch-ua-bitness",
	"ch-ua-full-version": "sec-ch-ua-full-version",
	"ch-ua-full-version-list": "sec-ch-ua-full-version-list",
	"ch-ua-model": "sec-ch-ua-model",
	"ch-ua-platform-version": "sec-ch-ua-platform-version",
	"ch-ua-wow64": "sec-ch-ua-wow64",
	"ch-ua-form-factors": "sec-ch-ua-form-factors",
};

/** Parsed `Permissions-Policy` rules for client hints: lowercase `sec-ch-ua-*`
 * header name -> `"*"` (wildcard) or an allowlist of `"self"` / normalized
 * trustworthy origins. */
export type PermissionsPolicyClientHints = Map<string, "*" | Set<string>>;

const DICT_KEY_START = /^[A-Za-z*]$/;
const DICT_KEY_CHAR = /^[A-Za-z0-9_.*-]$/;
const TOKEN_CHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z:/]$/;

/** Normalize a quoted Permissions-Policy origin string to a trustworthy http(s)
 * origin, or null if malformed / non-trustworthy. */
function trustworthyPolicyOrigin(raw: string): string | null {
	if (!isPotentiallyTrustworthy(raw)) return null;
	try {
		const url = new URL(raw);
		if (url.protocol !== "https:" && url.protocol !== "http:") return null;
		return url.origin;
	} catch {
		return null;
	}
}

/** Skip RFC 8941 OWS (SP / HTAB). */
function skipOws(input: string, start: number): number {
	let i = start;
	while (i < input.length && (input[i] === " " || input[i] === "\t")) i += 1;
	return i;
}

/** Advance past the rest of a dictionary member (respecting quotes and parens)
 * to the next top-level `,` or end of string. Reports `unbalanced: true` when
 * EOF is reached while still inside quotes or parentheses so callers fail
 * closed instead of silently swallowing a trailing restricting directive. */
function skipToNextMember(
	input: string,
	start: number,
	initialParenDepth = 0,
): { next: number; unbalanced: boolean } {
	let i = start;
	let inQuotes = false;
	let parenDepth = initialParenDepth;
	while (i < input.length) {
		const ch = input[i];
		if (inQuotes) {
			if (ch === "\\") {
				if (i + 1 < input.length) {
					i += 2;
					continue;
				}
				i += 1;
				break;
			}
			if (ch === '"') inQuotes = false;
			i += 1;
			continue;
		}
		if (ch === '"') {
			inQuotes = true;
		} else if (ch === "(") {
			parenDepth += 1;
		} else if (ch === ")" && parenDepth > 0) {
			parenDepth -= 1;
		} else if (ch === "," && parenDepth === 0) {
			return { next: i + 1, unbalanced: false };
		}
		i += 1;
	}
	return { next: i, unbalanced: inQuotes || parenDepth > 0 };
}

/** Intersect two parsed allowlists for the same `ch-ua-*` directive so an
 * explicit restriction (`()`) always wins regardless of header ordering. */
function intersectPolicyAllowance(
	a: "*" | Set<string>,
	b: "*" | Set<string>,
): "*" | Set<string> {
	if (a === "*") return b === "*" ? "*" : new Set(b);
	if (b === "*") return new Set(a);
	const out = new Set<string>();
	for (const entry of a) {
		if (b.has(entry)) out.add(entry);
	}
	return out;
}

/** Whether a parsed directive rule grants any origin (`"*"` or non-empty set). */
function isPermissiveRule(rule: "*" | Set<string>): boolean {
	return rule === "*" || rule.size > 0;
}

/** Drop every permissive rule from `map`, retaining only explicit empty-set
 * restrictions so malformed syntax never weakens a restriction or leaks a grant. */
function dropPermissiveRules(map: PermissionsPolicyClientHints): void {
	for (const [key, rule] of [...map.entries()]) {
		if (isPermissiveRule(rule)) map.delete(key);
	}
}

/** Merge `rule` into `map`, intersecting duplicate directives so restricting
 * headers always take precedence over permissive ones. */
function mergePolicyRule(
	map: PermissionsPolicyClientHints,
	headerName: string,
	rule: "*" | Set<string>,
): void {
	const existing = map.get(headerName);
	if (existing === undefined) {
		map.set(headerName, rule === "*" ? "*" : new Set(rule));
		return;
	}
	map.set(headerName, intersectPolicyAllowance(existing, rule));
}

/** Parse one RFC 8941 quoted string starting at `"`, returning its unescaped
 * value and next index, or null on unterminated / invalid control chars. */
function readQuotedString(
	input: string,
	start: number,
): { value: string; next: number } | null {
	if (input[start] !== '"') return null;
	let i = start + 1;
	let out = "";
	while (i < input.length) {
		const ch = input[i];
		const code = ch.charCodeAt(0);
		if (ch === "\\") {
			if (i + 1 >= input.length) return null;
			const escaped = input[i + 1];
			if (escaped !== '"' && escaped !== "\\") return null;
			out += escaped;
			i += 2;
			continue;
		}
		if (ch === '"') return { value: out, next: i + 1 };
		if (code < 0x20 || code > 0x7e) return null;
		out += ch;
		i += 1;
	}
	return null;
}

/** Skip optional RFC 8941 `;key[=value]` parameters until one of the stop chars. */
function skipParameters(
	input: string,
	start: number,
	insideInnerList: boolean,
): { next: number; ok: boolean } {
	let i = start;
	while (i < input.length && input[i] === ";") {
		i = skipOws(input, i + 1);
		if (i >= input.length || !DICT_KEY_START.test(input[i])) {
			return { next: i, ok: false };
		}
		while (i < input.length && DICT_KEY_CHAR.test(input[i])) i += 1;
		if (i < input.length && input[i] === "=") {
			i += 1;
			if (i >= input.length) return { next: i, ok: false };
			if (input[i] === '"') {
				const parsed = readQuotedString(input, i);
				if (!parsed) return { next: i, ok: false };
				i = parsed.next;
			} else {
				const valueStart = i;
				while (
					i < input.length &&
					input[i] !== ";" &&
					input[i] !== "," &&
					input[i] !== " " &&
					input[i] !== "\t" &&
					(!insideInnerList || input[i] !== ")")
				) {
					i += 1;
				}
				if (i === valueStart) return { next: i, ok: false };
			}
		}
	}
	return { next: i, ok: true };
}

/**
 * Parse `Permissions-Policy` response headers (RFC 8941 Structured Headers
 * Dictionary) for the `ch-ua-*` high-entropy client hint directives.
 *
 * Supports `*` -> `"*"`, `()` -> empty `Set`, `(self "https://origin" ...)` ->
 * `Set` containing `"self"` and normalized trustworthy origins, plus bare
 * `self` / quoted origin items. Fails closed on malformed items or untrustworthy
 * origins so a broken policy never widens cross-origin delegation.
 */
export function parsePermissionsPolicyClientHints(
	headers: string[] | undefined,
): PermissionsPolicyClientHints {
	const result: PermissionsPolicyClientHints = new Map();
	for (const header of headers ?? []) {
		const headerRules: PermissionsPolicyClientHints = new Map();
		let headerUnbalanced = false;
		let i = 0;
		const failDirective = (
			mappedHeader: string | undefined,
			recoveryStart: number,
		): boolean => {
			if (mappedHeader) {
				const existingHeaderRule = headerRules.get(mappedHeader);
				if (existingHeaderRule && isPermissiveRule(existingHeaderRule)) {
					headerRules.delete(mappedHeader);
				}
				const existingResultRule = result.get(mappedHeader);
				if (existingResultRule && isPermissiveRule(existingResultRule)) {
					result.delete(mappedHeader);
				}
			}
			const skipped = skipToNextMember(header, recoveryStart, 0);
			i = skipped.next;
			if (skipped.unbalanced) {
				headerUnbalanced = true;
				return true;
			}
			return false;
		};
		while (i < header.length) {
			i = skipOws(header, i);
			if (i >= header.length) break;
			if (header[i] === ",") {
				i += 1;
				continue;
			}
			const keyStart = i;
			if (!DICT_KEY_START.test(header[i])) {
				if (failDirective(undefined, keyStart)) break;
				continue;
			}
			while (i < header.length && DICT_KEY_CHAR.test(header[i])) i += 1;
			const key = header.slice(keyStart, i).toLowerCase();
			const mappedHeader = PERMISSIONS_POLICY_CLIENT_HINTS[key];
			if (i >= header.length || header[i] !== "=") {
				// Bare boolean member without `=`: fail closed for any recognized hint.
				if (failDirective(mappedHeader, i)) break;
				continue;
			}
			i += 1; // consume `=`
			const valueStart = i;
			if (!mappedHeader) {
				const skipped = skipToNextMember(header, valueStart, 0);
				i = skipped.next;
				if (skipped.unbalanced) {
					headerUnbalanced = true;
					break;
				}
				continue;
			}
			let rule: "*" | Set<string> | null = null;
			if (i < header.length && header[i] === "*") {
				i += 1;
				const afterParams = skipParameters(header, i, false);
				if (afterParams.ok) {
					i = skipOws(header, afterParams.next);
					if (i >= header.length || header[i] === ",") {
						rule = "*";
						if (header[i] === ",") i += 1;
					}
				}
			} else if (i < header.length && header[i] === "(") {
				i += 1;
				const origins = new Set<string>();
				let listOk = true;
				for (;;) {
					i = skipOws(header, i);
					if (i >= header.length) {
						listOk = false;
						break;
					}
					if (header[i] === ")") {
						i += 1;
						break;
					}
					if (header[i] === '"') {
						const parsed = readQuotedString(header, i);
						if (!parsed) {
							listOk = false;
							break;
						}
						i = parsed.next;
						const afterItem = skipParameters(header, i, true);
						if (!afterItem.ok) {
							listOk = false;
							break;
						}
						i = afterItem.next;
						const normalized = trustworthyPolicyOrigin(parsed.value);
						if (normalized) origins.add(normalized);
					} else {
						const tokenStart = i;
						while (i < header.length && TOKEN_CHAR.test(header[i])) i += 1;
						if (i === tokenStart) {
							listOk = false;
							break;
						}
						const token = header.slice(tokenStart, i);
						const afterItem = skipParameters(header, i, true);
						if (!afterItem.ok) {
							listOk = false;
							break;
						}
						i = afterItem.next;
						if (token === "self") origins.add("self");
					}
					if (
						i < header.length &&
						header[i] !== " " &&
						header[i] !== "\t" &&
						header[i] !== ")"
					) {
						listOk = false;
						break;
					}
				}
				if (listOk) {
					const afterList = skipParameters(header, i, false);
					if (afterList.ok) {
						i = skipOws(header, afterList.next);
						if (i >= header.length || header[i] === ",") {
							rule = origins;
							if (header[i] === ",") i += 1;
						}
					}
				}
			} else if (i < header.length && header[i] === '"') {
				const parsed = readQuotedString(header, i);
				if (parsed) {
					const afterParams = skipParameters(header, parsed.next, false);
					if (afterParams.ok) {
						i = skipOws(header, afterParams.next);
						if (i >= header.length || header[i] === ",") {
							const origins = new Set<string>();
							const normalized = trustworthyPolicyOrigin(parsed.value);
							if (normalized) origins.add(normalized);
							rule = origins;
							if (header[i] === ",") i += 1;
						}
					}
				}
			} else {
				const tokenStart = i;
				while (i < header.length && TOKEN_CHAR.test(header[i])) i += 1;
				const token = header.slice(tokenStart, i);
				if (token === "self") {
					const afterParams = skipParameters(header, i, false);
					if (afterParams.ok) {
						i = skipOws(header, afterParams.next);
						if (i >= header.length || header[i] === ",") {
							rule = new Set(["self"]);
							if (header[i] === ",") i += 1;
						}
					}
				}
			}
			if (rule !== null) {
				mergePolicyRule(headerRules, mappedHeader, rule);
			} else {
				// Malformed directive: recover from `valueStart` (before any consumed
				// `(`) so inner-list text can never be misparsed as top-level members.
				if (failDirective(mappedHeader, valueStart)) break;
			}
		}
		if (headerUnbalanced) {
			// Unbalanced `(` or `"` can swallow a trailing restriction (`ch-ua-*=()`).
			// Fail closed by discarding all permissive grants while keeping explicit
			// empty-set restrictions intact.
			dropPermissiveRules(headerRules);
			dropPermissiveRules(result);
		}
		for (const [mappedHeader, rule] of headerRules) {
			mergePolicyRule(result, mappedHeader, rule);
		}
	}
	return result;
}

/**
 * Compute the high-entropy client hints to attach for a request to `origin`
 * under top-level document `topOrigin`, combining the top-level origin's
 * `Accept-CH` opt-in with the document's `Permissions-Policy`.
 *
 * Matches Chrome semantics:
 * - Same-origin (`origin === topOrigin`): all hints in `optedIn` EXCEPT any
 *   hint whose `docPolicy` explicitly restricts it without `"self"`, `"*"`, or
 *   `origin`.
 * - Cross-origin (`origin !== topOrigin`): only hints in `optedIn` whose
 *   `docPolicy` explicitly permits `origin` (`"*"` or `Set.has(origin)`).
 */
export function delegatedHintsFor(
	origin: string | null,
	topOrigin: string | null,
	optedIn: Set<string> | undefined,
	docPolicy: PermissionsPolicyClientHints | undefined,
): Set<string> | undefined {
	if (!origin || !topOrigin || !optedIn || optedIn.size === 0) return undefined;
	if (origin === topOrigin) {
		if (!docPolicy || docPolicy.size === 0) return optedIn;
		const allowed = new Set<string>();
		for (const hint of optedIn) {
			const rule = docPolicy.get(hint);
			if (
				rule === undefined ||
				rule === "*" ||
				rule.has("self") ||
				rule.has(origin)
			) {
				allowed.add(hint);
			}
		}
		return allowed.size > 0 ? allowed : undefined;
	}
	if (!docPolicy || docPolicy.size === 0) return undefined;
	const allowed = new Set<string>();
	for (const hint of optedIn) {
		const rule = docPolicy.get(hint);
		if (rule === "*" || rule?.has(origin)) {
			allowed.add(hint);
		}
	}
	return allowed.size > 0 ? allowed : undefined;
}

/** 127.0.0.0/8, which Chromium treats as loopback (potentially trustworthy). */
const LOOPBACK_V4 = /^127\.\d+\.\d+\.\d+$/;

/**
 * Chrome sends client hints only to potentially trustworthy URLs (HTTPS, WSS and
 * loopback), so the same rule here: hints over plain HTTP to a remote host would
 * be a shape Chrome never has.
 */
export function isPotentiallyTrustworthy(url: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol === "https:" || parsed.protocol === "wss:") return true;
	if (parsed.protocol !== "http:" && parsed.protocol !== "ws:") return false;
	const host = parsed.hostname;
	return (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host === "[::1]" ||
		LOOPBACK_V4.test(host)
	);
}

/** Header lookup in Electron's case-preserving header objects. */
function findHeader(
	headers: Record<string, string | string[]>,
	name: string,
): string | string[] | undefined {
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === name) return headers[key];
	}
	return undefined;
}

/** Collect all values for a response header across case-variant duplicate keys
 * (measured on Electron 45.1.0: `Permissions-Policy` and `permissions-policy`
 * appear as distinct keys in `details.responseHeaders`). */
function collectResponseHeaders(
	headers: Record<string, string[]> | undefined,
	lowerName: string,
): string[] | undefined {
	if (!headers) return undefined;
	const values: string[] = [];
	let found = false;
	for (const [key, entries] of Object.entries(headers)) {
		if (key.toLowerCase() !== lowerName) continue;
		found = true;
		if (Array.isArray(entries)) values.push(...entries);
		else if (typeof entries === "string") values.push(entries);
	}
	return found ? values : undefined;
}

const ATTACHMENT_DISPOSITION = /^\s*attachment(?:\s*;|$)/i;

/** Whether a `mainFrame` response actually commits a document rather than
 * redirecting (3xx), returning no content (204/205), failing (4xx/5xx), or
 * triggering a file download (`Content-Disposition: attachment`). */
function commitsMainDocument(details: {
	statusCode?: number;
	responseHeaders?: Record<string, string[]>;
}): boolean {
	if (typeof details.statusCode === "number") {
		if (
			details.statusCode < 200 ||
			details.statusCode >= 300 ||
			details.statusCode === 204 ||
			details.statusCode === 205
		) {
			return false;
		}
	}
	const disposition = collectResponseHeaders(
		details.responseHeaders,
		"content-disposition",
	);
	if (disposition?.some((value) => ATTACHMENT_DISPOSITION.test(value))) {
		return false;
	}
	return true;
}

/**
 * Add the hints a request is missing, without touching any the request already
 * carries (the renderer's own subresource `Sec-CH-UA` is the runtime's truth and
 * wins). Pure, so the per-request decision is testable without a session.
 */
export function withClientHints(
	url: string,
	headers: Record<string, string>,
	hints: NonNullable<ReturnType<typeof composeClientHints>>,
	optedIn: Set<string> | undefined,
): Record<string, string> {
	if (!isPotentiallyTrustworthy(url)) return headers;
	const next = { ...headers };
	const add = (name: string, value: string) => {
		if (findHeader(next, name) === undefined) next[name] = value;
	};
	for (const [name, value] of Object.entries(hints.lowEntropy))
		add(name, value);
	if (optedIn) {
		for (const [name, value] of Object.entries(hints.highEntropy)) {
			if (optedIn.has(name)) add(name, value);
		}
	}
	return next;
}

const originOf = (url: string): string | null => {
	try {
		return new URL(url).origin;
	} catch {
		return null;
	}
};

/**
 * The most origins whose `Accept-CH` opt-in is remembered at once (review round
 * 1, R1-5/S1-N2). Only top-level documents can opt in, so this is "distinct
 * sites the user opened this run"; past it the OLDEST opt-in is dropped, which
 * costs that site its high-entropy hints until its next document response
 * re-sends `Accept-CH` — the same as a first visit. A cap rather than "unbounded
 * on purpose" because the map lives for the process and a long-running app
 * should not grow without limit on anything a page controls.
 */
export const MAX_OPTED_IN_ORIGINS = 512;

/** What `installClientHints` hands back. */
export interface ClientHintsHandle {
	/** Remove both session listeners. */
	detach: () => void;
	/**
	 * Drop the remembered `Accept-CH` opt-ins: one origin's ("forget this site"),
	 * or all of them ("clear browsing data"). The opt-in is per-site state the
	 * site wrote, so it goes with the site's other data — Chrome clears its
	 * client-hint prefs with site data for the same reason (security round 1,
	 * S1-2): leaving it would let a site re-identify the user after a clear.
	 */
	forget: (origin?: string) => void;
}

/**
 * The installed handle per session, so `profile.ts`'s clear functions — which
 * are handed the Session, not the install — can reach `forget` without a second
 * parameter threaded through every caller. Weak, so a session that goes away
 * takes its entry with it.
 */
const installed = new WeakMap<object, ClientHintsHandle>();

/** `forget` for whatever `installClientHints` put on this session, if anything. */
export function forgetClientHintOptIns(
	browserSession: object,
	origin?: string,
): void {
	installed.get(browserSession)?.forget(origin);
}

/**
 * The top-level document's origin for a request, or null when it cannot be told.
 *
 * A `mainFrame` request IS the top-level document, so its own URL answers. For
 * everything else Electron hands the initiating `WebFrameMain` (`details.frame`),
 * whose `top` is the committed top-level document; the view's URL is the fallback
 * for a request Electron gives no frame for. Unknown means low-entropy only: a
 * hint withheld is always the safe direction.
 */
export function topLevelOrigin(details: {
	url: string;
	resourceType?: string;
	frame?: { top?: { url?: string } | null } | null;
	webContents?: { getURL?: () => string } | null;
}): string | null {
	if (details.resourceType === "mainFrame") return originOf(details.url);
	const top = details.frame?.top?.url || details.webContents?.getURL?.() || "";
	return top ? originOf(top) : null;
}

/**
 * Install the hints on the browser session (BROWSER_PARTITION only — the app's
 * own renderer is in the default session and never sees this).
 *
 * Session-level on purpose: every view in the partition — agent tabs, human tabs,
 * popups and restored tabs — makes its requests through this one network layer,
 * so there is no per-view wiring that a new kind of view could miss.
 *
 * `Accept-CH` FOLLOWS CHROME'S SCOPE, NOT THE RESPONSE'S (security round 1, S1-1;
 * review R1-2; QA Q1/Q2). Chrome honours `Accept-CH` only on a top-level document
 * response from a secure origin, and sends high-entropy hints to another origin
 * only when the top-level page delegates them by Permissions-Policy. Recording it
 * from any response let an embedded third party (a pixel, an ad frame) opt ITSELF
 * in and then read the hints back on every site it is embedded in — passive
 * cross-site fingerprinting, and an unpartitioned per-origin storage channel (the
 * set of hints it asked for is state it writes and reads back), neither of which
 * Chrome allows. So: only `mainFrame` responses opt in (and an empty `Accept-CH`
 * clears the origin's opt-in); high-entropy hints go to same-origin requests
 * unless restricted by the document's `Permissions-Policy`, and to cross-origin
 * subframes/subresources ONLY when the top-level document BOTH opted in via
 * `Accept-CH` AND explicitly delegated that `ch-ua-*` hint to the target origin
 * via its own `Permissions-Policy` header (cleared/replaced on every mainFrame
 * navigation and on `forget()`). Subframe `Accept-CH` and `Permissions-Policy`
 * headers are ignored (invariant S1-1).
 *
 * ONE LISTENER PER EVENT PER SESSION is Electron's rule for `webRequest`, so this
 * must stay the only `onBeforeSendHeaders`/`onHeadersReceived` caller on the
 * browser session (the default session's `guardPreviewResponses` is a different
 * session).
 */
export function installClientHints(
	browserSession: Session,
	facts: ClientHintFacts,
	log?: (line: string) => void,
	options?: { sessionUserAgent?: string },
): ClientHintsHandle {
	const hints = composeClientHints(facts);
	if (!hints) {
		log?.(
			`[browser] client hints left to the runtime: no Chromium major in ${facts.chromeVersion}`,
		);
		return { detach: () => {}, forget: () => {} };
	}
	/** top-level origin -> hint names it asked for by `Accept-CH`, this process lifetime. */
	const acceptCh = new Map<string, Set<string>>();
	/** webContentsId -> top-level document's `Permissions-Policy` for `ch-ua-*` delegation. */
	const docPolicies = new Map<
		number,
		{ topOrigin: string; policy: PermissionsPolicyClientHints }
	>();
	let driftReported = false;

	browserSession.webRequest.onHeadersReceived((details, callback) => {
		if (details.resourceType === "mainFrame" && commitsMainDocument(details)) {
			const origin = originOf(details.url);
			const trustworthy = Boolean(
				origin && isPotentiallyTrustworthy(details.url),
			);
			const accept = collectResponseHeaders(
				details.responseHeaders,
				"accept-ch",
			);
			if (origin && trustworthy && accept !== undefined) {
				const parsed = parseAcceptCh(accept);
				acceptCh.delete(origin);
				// An empty `Accept-CH` header clears the origin's remembered opt-in.
				if (parsed.size > 0) {
					acceptCh.set(origin, parsed);
					if (acceptCh.size > MAX_OPTED_IN_ORIGINS) {
						const oldest = acceptCh.keys().next().value;
						if (oldest !== undefined) acceptCh.delete(oldest);
					}
				}
			}
			// Replace or clear this tab's document Permissions-Policy on every
			// document-committing mainFrame response so cross-origin delegation
			// never leaks across navigations and redirects/downloads cannot poison
			// the still-committed document.
			if (typeof details.webContentsId === "number") {
				docPolicies.delete(details.webContentsId);
				if (origin && trustworthy) {
					const permPolicy = collectResponseHeaders(
						details.responseHeaders,
						"permissions-policy",
					);
					if (permPolicy !== undefined) {
						const policy = parsePermissionsPolicyClientHints(permPolicy);
						if (policy.size > 0) {
							docPolicies.set(details.webContentsId, {
								topOrigin: origin,
								policy,
							});
							if (docPolicies.size > MAX_OPTED_IN_ORIGINS) {
								const oldest = docPolicies.keys().next().value;
								if (oldest !== undefined) docPolicies.delete(oldest);
							}
						}
					}
				}
			}
		}
		callback({});
	});

	browserSession.webRequest.onBeforeSendHeaders((details, callback) => {
		// Drift check: the renderer's own subresource header is the runtime's
		// brand list. If a future runtime changes the GREASE algorithm this module
		// reproduces, documents and subresources would disagree — say so once.
		if (!driftReported) {
			const own = findHeader(details.requestHeaders, "sec-ch-ua");
			if (typeof own === "string" && own !== hints.lowEntropy["sec-ch-ua"]) {
				driftReported = true;
				log?.(
					`[browser] client hints drift: runtime sends ${own}, host composes ${hints.lowEntropy["sec-ch-ua"]}`,
				);
			}
		}
		const origin = originOf(details.url);
		const top = topLevelOrigin(details);
		const optedIn = top ? acceptCh.get(top) : undefined;
		// A new mainFrame navigation starts a fresh document and is never
		// constrained by the departing document's Permissions-Policy.
		const docEntry =
			details.resourceType !== "mainFrame" &&
			typeof details.webContentsId === "number"
				? docPolicies.get(details.webContentsId)
				: undefined;
		const docPolicy =
			docEntry && docEntry.topOrigin === top ? docEntry.policy : undefined;
		const withHints = withClientHints(
			details.url,
			details.requestHeaders,
			hints,
			delegatedHintsFor(origin, top, optedIn, docPolicy),
		);
		// Google auth documents/subresources get native Electron UA on the wire to
		// match `navigator.userAgent` (`Chromium` `Sec-CH-UA*` brands agree with it);
		// non-Google mainFrame requests are pinned to sessionUserAgent so Chromium's
		// pre-navigation header snapshot cannot send a stale Electron UA on the
		// first navigation leaving Google. SubFrame UA is never rewritten.
		// This stays inside the ONE `onBeforeSendHeaders` listener this session allows.
		callback({
			requestHeaders: withGoogleAuthUserAgent(
				details.url,
				(details as { referrer?: string }).referrer,
				details.resourceType,
				withHints,
				options?.sessionUserAgent,
			),
		});
	});

	const handle: ClientHintsHandle = {
		detach: () => {
			browserSession.webRequest.onBeforeSendHeaders(null);
			browserSession.webRequest.onHeadersReceived(null);
			if (installed.get(browserSession) === handle)
				installed.delete(browserSession);
		},
		forget: (origin) => {
			if (origin === undefined) {
				acceptCh.clear();
				docPolicies.clear();
			} else {
				const key = originOf(origin);
				if (key) {
					acceptCh.delete(key);
					for (const [wcId, entry] of docPolicies) {
						if (entry.topOrigin === key) docPolicies.delete(wcId);
					}
				}
			}
		},
	};
	installed.set(browserSession, handle);
	return handle;
}
