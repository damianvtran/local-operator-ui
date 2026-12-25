/**
 * Main-owned tab favicon validation, SSRF policy, sanitization, 3-tier cache,
 * and origin-keyed persistent store.
 *
 * WHY THIS LIVES IN MAIN WITH ZERO ELECTRON IMPORTS:
 * - The renderer must never fetch remote favicon URLs directly (that would
 *   relax CSP, leak credentials/cookies, or let untrusted pages probe local
 *   networks via renderer requests).
 * - Main enforces a strict SSRF policy (same-origin HTTP(S) allowed except
 *   cloud metadata IPs; cross-origin restricted to HTTPS on port 443 to public
 *   hosts), sniffs magic bytes and dimensions before decoding, rasterizes
 *   PNG/JPEG/ICO/GIF/WebP to <=32x32 PNG or sanitizes static SVG, and projects
 *   only an opaque 46-byte `lo-favicon://<32-hex>/` URL over `chromeState()`.
 * - Keeping the policy, parsers, sanitizer, and store pure TypeScript (zero
 *   Electron imports) lets esbuild contract tests exercise every security,
 *   caching, and persistence invariant without booting Electron.
 */

import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { FAVICON_KEY_RE, buildFaviconUrl } from "../../shared/favicon-url";
import { readJson, writeJsonAtomic } from "./atomic-json";

export const MAX_FAVICON_CANDIDATES = 16;
export const MAX_FAVICON_ATTEMPTS = 5;
export const MAX_FAVICON_URL_CHARS = 2048;
export const MAX_FAVICON_DATA_URL_CHARS = 262_144;
export const MAX_FAVICON_INPUT_BYTES = 131_072;
export const MAX_FAVICON_DIMENSION = 512;
export const TARGET_FAVICON_SIZE = 32;
export const MAX_FAVICON_OUTPUT_BYTES = 8_192;
export const MAX_FAVICON_DIRECT_RASTER_BYTES = 32_768;
export const MAX_FAVICON_SVG_INPUT_BYTES = 65_536;
export const MAX_FAVICON_SVG_OUTPUT_BYTES = 16_384;
export const MAX_ICO_ENTRIES = 64;
export const MAX_ICO_DIMENSION = 256;
export const MAX_FAVICON_REDIRECTS = 3;

export const FAVICON_MEMORY_MAX_UNPINNED = 256;
export const FAVICON_MEMORY_MAX_BYTES = 4 * 1024 * 1024;
export const FAVICON_NEGATIVE_TTL_MS = 5 * 60_000;
export const FAVICON_NEGATIVE_MAX_ENTRIES = 256;

export const FAVICON_DISK_VERSION = 1;
export const FAVICON_DISK_MAX_ORIGINS = 500;
export const FAVICON_DISK_MAX_BYTES = 2 * 1024 * 1024;
export const FAVICON_DISK_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const FAVICON_DISK_WRITE_DEBOUNCE_MS = 1500;

const DATA_RASTER_FAVICON_RE =
	/^data:image\/(png|jpeg|jpg|x-icon|vnd\.microsoft\.icon|ico|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/i;
const DATA_SVG_BASE64_RE =
	/^data:image\/svg\+xml(?:;[a-z0-9._-]+=[a-z0-9._-]+)*;base64,([A-Za-z0-9+/]+={0,2})$/i;
const DATA_SVG_PLAIN_RE =
	/^data:image\/svg\+xml(?:;[a-z0-9._-]+=[a-z0-9._-]+)*,(.*)$/i;
const BASE64_STRICT_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const CLOUD_METADATA_HOSTS = new Set([
	"metadata.google.internal",
	"metadata.goog",
]);

const XML_DECL_RE = /^<\?xml\s[^<>?]*\?>/i;
const XML_CDATA_OR_COND_RE = /<!\[/i;
const XML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const SVG_START_RE = /^<svg(?:\s|>|\/)/i;
const SVG_END_RE = /<\/svg>$/i;
const SVG_SELF_CLOSING_RE = /^<svg(?:\s[^<>]*)?\/>$/i;
const SVG_SAFE_FRAGMENT_RE = /^#[A-Za-z_][\w.-]*$/;

// Defense-in-depth SVG static-only denylist: optional XML namespace prefixes
// `(?:[^\s<>"'/=:]+:)?` (covering ASCII and Unicode XML NCNames) are matched
// on every forbidden element and dangerous attribute so `<s:script>`,
// `<s:animate>`, `<s:set>`, `<s:foreignObject>`, `<h:iframe>`, and `xl:href`
// cannot smuggle active or external behavior.
const SVG_DANGEROUS_PATTERNS: readonly RegExp[] = [
	/<!/,
	/<\?/,
	/<(?:[^\s<>"'/=:]+:)?(?:script|foreignobject|iframe|frame|frameset|embed|object|applet|param|audio|video|source|track|animate|animatemotion|animatetransform|set|discard|handler|listener|feimage|image|link|meta|base|form|input|button|textarea|select|a)(?=[\s/>]|$)/i,
	/(?:^|[\s/"'])(?:[^\s<>"'/=:]+:)?on[a-z]+\s*=/i,
	/(?:^|[\s/"'])(?:[^\s<>"'/=:]+:)?(?:src|srcset|action|formaction|poster|ping|data)\s*=/i,
	/javascript\s*:/i,
	/vbscript\s*:/i,
	/data\s*:/i,
	/@import\b/i,
	/@font-face\b/i,
	/@namespace\b/i,
	/image-set\s*\(/i,
	/expression\s*\(/i,
	/-moz-binding\b/i,
	/behavior\s*:/i,
];

const SVG_HREF_ATTR_RE =
	/(?:^|[\s/"'])(?:[^\s<>"'/=:]+:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]*))/gi;
const SVG_RAW_HREF_RE = /(?:^|[\s/"'])(?:[^\s<>"'/=:]+:)?href\s*=/gi;
const SVG_STYLE_OPEN_RE = /<(?:[^\s<>"'/=:]+:)?style(?:\s[^>]*)?(?<!\/)>/gi;
const SVG_STYLE_BLOCK_RE =
	/<(?:[^\s<>"'/=:]+:)?style(?:\s[^>]*)?>([\s\S]*?)<\/(?:[^\s<>"'/=:]+:)?style\s*>/gi;
const SVG_STYLE_ATTR_RE =
	/(?:^|[\s/"'])(?:[^\s<>"'/=:]+:)?style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]*))/gi;
const SVG_RAW_STYLE_ATTR_RE = /(?:^|[\s/"'])(?:[^\s<>"'/=:]+:)?style\s*=/gi;
const SVG_TAG_WITH_BACKSLASH_RE = /<[^>]*\\[^>]*>/;
const SVG_CSS_URL_RE = /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\s*\)/gi;
const SVG_RAW_CSS_URL_RE = /url\s*\(/gi;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

export type FaviconContentType =
	| "image/png"
	| "image/svg+xml"
	| "image/webp"
	| "image/gif";

export interface SanitizedFavicon {
	contentType: FaviconContentType;
	bytes: Uint8Array;
}

export type FaviconCandidate =
	| { kind: "data"; sourceUrl: string; bytes: Uint8Array }
	| {
			kind: "remote";
			sourceUrl: string;
			origin: string;
			crossOrigin?: boolean;
			fallback?: boolean;
	  };

export interface ImageDimensions {
	width: number;
	height: number;
}

export type ExtractedIcoImage =
	| { kind: "png"; bytes: Uint8Array; width: number; height: number }
	| { kind: "bitmap"; bgra: Uint8Array; width: number; height: number };

export interface DecodedFaviconImage {
	isEmpty(): boolean;
	getSize(): ImageDimensions;
	resize(options: {
		width: number;
		height: number;
		quality?: "good" | "better" | "best";
	}): DecodedFaviconImage;
	toPNG(): Uint8Array;
}

export interface SanitizeFaviconDeps {
	decodeBuffer: (bytes: Uint8Array) => DecodedFaviconImage;
	decodeBitmap?: (
		bgra: Uint8Array,
		size: ImageDimensions,
	) => DecodedFaviconImage;
	maxInputBytes?: number;
	maxDimension?: number;
	targetSize?: number;
	maxOutputBytes?: number;
}

export interface TabFaviconHandleDeps {
	fetchBytes: (
		url: string,
		signal: AbortSignal,
		pageOrigin?: string | null,
	) => Promise<Uint8Array | null>;
	decodeBuffer: (bytes: Uint8Array) => DecodedFaviconImage;
	decodeBitmap?: (
		bgra: Uint8Array,
		size: ImageDimensions,
	) => DecodedFaviconImage;
	isLive: () => boolean;
	currentUrl: () => string;
	onChange: () => void;
}

export interface TabFaviconStoreOptions {
	filePath?: string;
	now?: () => number;
	log?: (message: string) => void;
}

/**
 * Narrow fetch/decode slice needed to resolve an origin's favicon without a
 * browser tab (no `isLive`/`currentUrl`/`onChange` per-tab callbacks).
 */
export type FaviconOriginFetchDeps = Pick<
	TabFaviconHandleDeps,
	"fetchBytes" | "decodeBuffer" | "decodeBitmap"
>;

type TabFaviconSource = "declared" | "fallback" | "cache";

interface TabFaviconEntry {
	key: string;
	origin: string;
	sourceUrl: string;
	source: TabFaviconSource;
}

interface CachedFaviconRecord {
	key: string;
	contentType: FaviconContentType;
	bytes: Uint8Array;
	contentHash: string;
	sourceUrls: Set<string>;
	origins: Set<string>;
	savedAt: number;
}

interface DiskOriginRecord {
	contentType: FaviconContentType;
	bytes: Uint8Array;
	savedAt: number;
}

interface DiskFaviconDocument {
	version: number;
	entries: Array<{
		origin: string;
		contentType: FaviconContentType;
		data: string;
		savedAt: number;
	}>;
}

type InflightFetchOutcome =
	| { status: "ok"; favicon: SanitizedFavicon }
	| { status: "failed" }
	| { status: "aborted" };

interface InflightFetchSlot {
	controller: AbortController;
	waiters: number;
	promise: Promise<InflightFetchOutcome>;
}

/** Return the serialized origin for HTTP(S) URLs only; null for all other schemes. */
export function originOf(url: string): string | null {
	if (typeof url !== "string" || url.length === 0) return null;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return null;
		}
		return parsed.origin === "null" ? null : parsed.origin;
	} catch {
		return null;
	}
}

/* ---- IP & SSRF policy ---------------------------------------------------- */

const TRAILING_DOTS_RE = /\.+$/;
const IPV4_OCTET_RE = /^\d{1,3}$/;
const IPV6_HEX_GROUP_RE = /^[0-9a-f]{1,4}$/;

function normalizeHost(raw: string): string {
	return raw.trim().toLowerCase().replace(TRAILING_DOTS_RE, "");
}

function parseIpv4(raw: string): [number, number, number, number] | null {
	const parts = raw.split(".");
	if (parts.length !== 4) return null;
	const out: number[] = [];
	for (const part of parts) {
		if (!IPV4_OCTET_RE.test(part)) return null;
		const n = Number(part);
		if (n < 0 || n > 255) return null;
		out.push(n);
	}
	return [out[0], out[1], out[2], out[3]];
}

function parseIpv6(raw: string): Uint16Array | null {
	let text = raw.trim().toLowerCase();
	if (text.startsWith("[") && text.endsWith("]")) {
		text = text.slice(1, -1);
	}
	const zoneIdx = text.indexOf("%");
	if (zoneIdx !== -1) text = text.slice(0, zoneIdx);
	if (text.length === 0 || !text.includes(":")) return null;

	// Convert optional trailing dotted-quad IPv4 (`::ffff:169.254.169.254`).
	const lastColon = text.lastIndexOf(":");
	const tail = text.slice(lastColon + 1);
	if (tail.includes(".")) {
		const v4 = parseIpv4(tail);
		if (!v4) return null;
		const hi = ((v4[0] << 8) | v4[1]).toString(16);
		const lo = ((v4[2] << 8) | v4[3]).toString(16);
		text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
	}

	const halves = text.split("::");
	if (halves.length > 2) return null;
	const left = halves[0] === "" ? [] : halves[0].split(":");
	const right =
		halves.length === 2 ? (halves[1] === "" ? [] : halves[1].split(":")) : [];

	const totalExplicit = left.length + right.length;
	if (halves.length === 1 && totalExplicit !== 8) return null;
	if (halves.length === 2 && totalExplicit >= 8) return null;

	const groups = new Uint16Array(8);
	const parseGroup = (part: string): number | null => {
		if (!IPV6_HEX_GROUP_RE.test(part)) return null;
		return Number.parseInt(part, 16);
	};

	let idx = 0;
	for (const part of left) {
		const val = parseGroup(part);
		if (val === null) return null;
		groups[idx++] = val;
	}
	const missing = 8 - totalExplicit;
	idx += missing;
	for (const part of right) {
		const val = parseGroup(part);
		if (val === null) return null;
		groups[idx++] = val;
	}
	return groups;
}

function ipv4FromMappedIpv6(
	groups: Uint16Array,
): [number, number, number, number] | null {
	if (
		groups[0] === 0 &&
		groups[1] === 0 &&
		groups[2] === 0 &&
		groups[3] === 0 &&
		groups[4] === 0 &&
		groups[5] === 0xffff
	) {
		return [
			(groups[6] >> 8) & 0xff,
			groups[6] & 0xff,
			(groups[7] >> 8) & 0xff,
			groups[7] & 0xff,
		];
	}
	return null;
}

function isPrivateOrReservedIpv4(
	ip: [number, number, number, number],
): boolean {
	const [a, b] = ip;
	if (a === 0) return true; // 0.0.0.0/8
	if (a === 10) return true; // 10.0.0.0/8
	if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
	if (a === 127) return true; // 127.0.0.0/8 loopback
	if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
	if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
	if (a === 192 && b === 168) return true; // 192.168.0.0/16
	if (a >= 224) return true; // multicast & reserved/broadcast
	return false;
}

function isPrivateOrReservedIpv6(groups: Uint16Array): boolean {
	// :: (unspecified) and ::1 (loopback)
	if (
		groups[0] === 0 &&
		groups[1] === 0 &&
		groups[2] === 0 &&
		groups[3] === 0 &&
		groups[4] === 0 &&
		groups[5] === 0 &&
		groups[6] === 0 &&
		(groups[7] === 0 || groups[7] === 1)
	) {
		return true;
	}
	// IPv4-mapped IPv6 (::ffff:0:0/96) is always blocked for cross-origin icons.
	if (ipv4FromMappedIpv6(groups) !== null) return true;
	// NAT64 well-known prefix 64:ff9b::/96 wrapping a private IPv4 address.
	if (
		groups[0] === 0x0064 &&
		groups[1] === 0xff9b &&
		groups[2] === 0 &&
		groups[3] === 0 &&
		groups[4] === 0 &&
		groups[5] === 0
	) {
		return isPrivateOrReservedIpv4([
			(groups[6] >> 8) & 0xff,
			groups[6] & 0xff,
			(groups[7] >> 8) & 0xff,
			groups[7] & 0xff,
		]);
	}
	if ((groups[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
	if ((groups[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
	if ((groups[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
	return false;
}

/** True when `hostname` is an IPv4 or IPv6 literal (bracketed or bare). */
export function isIpLiteralHost(hostname: string): boolean {
	const clean = normalizeHost(hostname);
	if (!clean) return false;
	if (parseIpv4(clean) !== null) return true;
	if (clean.startsWith("[") || clean.includes(":")) {
		return parseIpv6(clean) !== null;
	}
	return false;
}

/**
 * True for cloud instance metadata endpoints (`169.254.169.254`,
 * `fd00:ec2::254`, `::ffff:169.254.169.254`, `metadata.google.internal`).
 * Blocked EVEN on same-origin fetches.
 */
export function isCloudMetadataIp(ip: string): boolean {
	const clean = normalizeHost(ip);
	if (!clean) return false;
	if (CLOUD_METADATA_HOSTS.has(clean)) return true;

	const v4 = parseIpv4(clean);
	if (v4) {
		return v4[0] === 169 && v4[1] === 254 && v4[2] === 169 && v4[3] === 254;
	}

	const v6 = parseIpv6(clean);
	if (v6) {
		const mapped = ipv4FromMappedIpv6(v6);
		if (mapped) {
			return (
				mapped[0] === 169 &&
				mapped[1] === 254 &&
				mapped[2] === 169 &&
				mapped[3] === 254
			);
		}
		// AWS IMDSv2 IPv6 endpoint: fd00:ec2::254
		if (
			v6[0] === 0xfd00 &&
			v6[1] === 0x0ec2 &&
			v6[2] === 0 &&
			v6[3] === 0 &&
			v6[4] === 0 &&
			v6[5] === 0 &&
			v6[6] === 0 &&
			v6[7] === 0x0254
		) {
			return true;
		}
	}
	return false;
}

/**
 * True when a resolved DNS IP address must be blocked for a cross-origin
 * favicon fetch (any loopback, private, link-local, ULA, CGNAT, metadata,
 * IPv4-mapped IPv6, or unparseable address).
 */
export function isBlockedResolvedIp(ip: string): boolean {
	const clean = normalizeHost(ip);
	if (!clean) return true;
	if (isCloudMetadataIp(clean)) return true;
	const v4 = parseIpv4(clean);
	if (v4) return isPrivateOrReservedIpv4(v4);
	const v6 = parseIpv6(clean);
	if (v6) return isPrivateOrReservedIpv6(v6);
	return true;
}

/**
 * True when `hostname` is forbidden as a cross-origin favicon host:
 * localhost, `*.localhost`, `*.local`, `*.internal`, cloud metadata hosts, or
 * loopback/private/link-local/ULA/CGNAT/unspecified/IPv4-mapped IP literals.
 */
export function isBlockedCrossOriginHost(hostname: string): boolean {
	const clean = normalizeHost(hostname);
	if (!clean) return true;
	if (isCloudMetadataIp(clean)) return true;
	if (
		clean === "localhost" ||
		clean.endsWith(".localhost") ||
		clean.endsWith(".local") ||
		clean.endsWith(".internal")
	) {
		return true;
	}
	const v4 = parseIpv4(clean);
	if (v4) return isPrivateOrReservedIpv4(v4);
	if (clean.startsWith("[") || clean.includes(":")) {
		const v6 = parseIpv6(clean);
		return v6 === null ? true : isPrivateOrReservedIpv6(v6);
	}
	return false;
}

/**
 * Decide whether main may fetch a remote favicon URL on behalf of `pageOrigin`.
 *
 * - Always rejects non-HTTP(S), embedded credentials, >2048 chars, and cloud
 *   metadata IPs/hosts (even same-origin).
 * - Same-origin (`parsed.origin === pageOrigin`): allows HTTP and HTTPS on any
 *   port so local/private dev servers continue to work.
 * - Cross-origin (e.g. CDN icons like `github.githubassets.com`): requires
 *   HTTPS on default port 443 and a public host (`!isBlockedCrossOriginHost`).
 */
export function faviconFetchPolicy(
	url: string,
	pageOrigin: string | null,
): { ok: true; crossOrigin: boolean } | { ok: false; reason: string } {
	if (
		typeof url !== "string" ||
		url.length === 0 ||
		url.length > MAX_FAVICON_URL_CHARS
	) {
		return { ok: false, reason: "invalid-url" };
	}
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return { ok: false, reason: "invalid-url" };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { ok: false, reason: "scheme" };
	}
	if (parsed.username !== "" || parsed.password !== "") {
		return { ok: false, reason: "credentials" };
	}
	if (parsed.origin === "null") {
		return { ok: false, reason: "origin" };
	}
	if (isCloudMetadataIp(parsed.hostname)) {
		return { ok: false, reason: "metadata" };
	}

	if (pageOrigin !== null && parsed.origin === pageOrigin) {
		return { ok: true, crossOrigin: false };
	}

	if (parsed.protocol !== "https:") {
		return { ok: false, reason: "cross-origin-scheme" };
	}
	if (parsed.port !== "" && parsed.port !== "443") {
		return { ok: false, reason: "cross-origin-port" };
	}
	if (isBlockedCrossOriginHost(parsed.hostname)) {
		return { ok: false, reason: "cross-origin-host" };
	}
	return { ok: true, crossOrigin: true };
}

/* ---- candidate selection ------------------------------------------------- */

function decodeDataCandidate(raw: string): Uint8Array | null {
	if (raw.length > MAX_FAVICON_DATA_URL_CHARS) return null;

	const rasterMatch = DATA_RASTER_FAVICON_RE.exec(raw);
	if (rasterMatch) {
		const payload = rasterMatch[2];
		if (payload.length % 4 === 1) return null;
		if (Math.floor((payload.length * 3) / 4) - 2 > MAX_FAVICON_INPUT_BYTES) {
			return null;
		}
		const decoded = Buffer.from(payload, "base64");
		if (
			decoded.byteLength === 0 ||
			decoded.byteLength > MAX_FAVICON_INPUT_BYTES
		) {
			return null;
		}
		return new Uint8Array(
			decoded.buffer,
			decoded.byteOffset,
			decoded.byteLength,
		);
	}

	const svgBase64Match = DATA_SVG_BASE64_RE.exec(raw);
	if (svgBase64Match) {
		const payload = svgBase64Match[1];
		if (payload.length % 4 === 1) return null;
		if (
			Math.floor((payload.length * 3) / 4) - 2 >
			MAX_FAVICON_SVG_INPUT_BYTES
		) {
			return null;
		}
		const decoded = Buffer.from(payload, "base64");
		if (
			decoded.byteLength === 0 ||
			decoded.byteLength > MAX_FAVICON_SVG_INPUT_BYTES
		) {
			return null;
		}
		return new Uint8Array(
			decoded.buffer,
			decoded.byteOffset,
			decoded.byteLength,
		);
	}

	const svgPlainMatch = DATA_SVG_PLAIN_RE.exec(raw);
	if (svgPlainMatch) {
		const rawPayload = svgPlainMatch[1];
		if (
			rawPayload.length === 0 ||
			rawPayload.length > MAX_FAVICON_SVG_INPUT_BYTES * 3
		) {
			return null;
		}
		let decodedText: string;
		try {
			decodedText = decodeURIComponent(rawPayload);
		} catch {
			return null;
		}
		const bytes = utf8Encoder.encode(decodedText);
		if (
			bytes.byteLength === 0 ||
			bytes.byteLength > MAX_FAVICON_SVG_INPUT_BYTES
		) {
			return null;
		}
		return bytes;
	}

	return null;
}

/**
 * Filter and rank untrusted `page-favicon-updated` entries in listed order.
 *
 * Accepts raster `data:` URLs (PNG, JPEG, ICO, GIF, WebP), SVG `data:` URLs
 * (base64 or percent-encoded, bounded to 64 KiB), and remote URLs passing
 * `faviconFetchPolicy(raw, pageOrigin)` (same-origin HTTP(S) or cross-origin
 * public HTTPS CDNs, including `.svg`). Appends `${pageOrigin}/favicon.ico` as
 * the final deduped remote candidate whenever `pageOrigin !== null` and allowed
 * by policy.
 */
export function selectFaviconCandidates(
	favicons: unknown,
	pageUrl: string,
): FaviconCandidate[] {
	if (!Array.isArray(favicons)) return [];
	const pageOrigin = originOf(pageUrl);
	const limit = Math.min(favicons.length, MAX_FAVICON_CANDIDATES);
	const candidates: FaviconCandidate[] = [];
	const seen = new Set<string>();

	for (let i = 0; i < limit; i++) {
		const raw = favicons[i];
		if (typeof raw !== "string" || raw.length === 0) continue;

		if (raw.slice(0, 5).toLowerCase() === "data:") {
			if (seen.has(raw)) continue;
			const bytes = decodeDataCandidate(raw);
			if (!bytes) continue;
			seen.add(raw);
			candidates.push({
				kind: "data",
				sourceUrl: "data:",
				bytes,
			});
			continue;
		}

		if (pageOrigin === null) continue;
		const policy = faviconFetchPolicy(raw, pageOrigin);
		if (!policy.ok) continue;

		let parsed: URL;
		try {
			parsed = new URL(raw);
		} catch {
			continue;
		}
		if (seen.has(parsed.href)) continue;

		seen.add(parsed.href);
		candidates.push({
			kind: "remote",
			sourceUrl: parsed.href,
			origin: pageOrigin,
			crossOrigin: policy.crossOrigin,
		});
	}

	if (pageOrigin !== null) {
		const fallbackUrl = `${pageOrigin}/favicon.ico`;
		if (!seen.has(fallbackUrl)) {
			const policy = faviconFetchPolicy(fallbackUrl, pageOrigin);
			if (policy.ok) {
				seen.add(fallbackUrl);
				candidates.push({
					kind: "remote",
					sourceUrl: fallbackUrl,
					origin: pageOrigin,
					crossOrigin: policy.crossOrigin,
					fallback: true,
				});
			}
		}
	}

	return candidates;
}

/** Convenience helper returning the first acceptable favicon candidate, if any. */
export function selectFaviconCandidate(
	favicons: unknown,
	pageUrl: string,
): FaviconCandidate | null {
	return selectFaviconCandidates(favicons, pageUrl)[0] ?? null;
}

/* ---- binary & SVG sniffers / sanitizers ---------------------------------- */

function hasPngMagic(bytes: Uint8Array): boolean {
	if (bytes.byteLength < PNG_MAGIC.length) return false;
	for (let i = 0; i < PNG_MAGIC.length; i++) {
		if (bytes[i] !== PNG_MAGIC[i]) return false;
	}
	return true;
}

function looksLikeMarkup(bytes: Uint8Array): boolean {
	let offset = 0;
	if (
		bytes.byteLength >= 3 &&
		bytes[0] === 0xef &&
		bytes[1] === 0xbb &&
		bytes[2] === 0xbf
	) {
		offset = 3;
	}
	while (offset < bytes.byteLength) {
		const b = bytes[offset];
		if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x0c) {
			offset++;
			continue;
		}
		break;
	}
	return offset < bytes.byteLength && bytes[offset] === 0x3c;
}

/** Validate PNG magic + IHDR dimensions without trusting a decoder first. */
export function parsePngDimensions(
	bytes: Uint8Array,
	maxDimension = MAX_FAVICON_DIMENSION,
): ImageDimensions | null {
	if (bytes.byteLength < 24 || !hasPngMagic(bytes)) return null;
	if (
		bytes[12] !== 0x49 ||
		bytes[13] !== 0x48 ||
		bytes[14] !== 0x44 ||
		bytes[15] !== 0x52
	) {
		return null;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const width = view.getUint32(16, false);
	const height = view.getUint32(20, false);
	if (
		width < 1 ||
		height < 1 ||
		width > maxDimension ||
		height > maxDimension
	) {
		return null;
	}
	return { width, height };
}

/** Validate JPEG magic and safely scan for SOF0/SOF1/SOF2 dimensions. */
export function parseJpegDimensions(
	bytes: Uint8Array,
	maxDimension = MAX_FAVICON_DIMENSION,
): ImageDimensions | null {
	if (
		bytes.byteLength < 4 ||
		bytes[0] !== 0xff ||
		bytes[1] !== 0xd8 ||
		bytes[2] !== 0xff
	) {
		return null;
	}
	let offset = 2;
	while (offset < bytes.byteLength) {
		if (bytes[offset] !== 0xff) return null;
		while (offset < bytes.byteLength && bytes[offset] === 0xff) {
			offset++;
		}
		if (offset >= bytes.byteLength) return null;
		const marker = bytes[offset++];
		if (
			marker === 0x00 ||
			marker === 0x01 ||
			marker === 0xd8 ||
			(marker >= 0xd0 && marker <= 0xd7)
		) {
			continue;
		}
		if (marker === 0xd9 || marker === 0xda) return null;
		if (offset + 2 > bytes.byteLength) return null;
		const segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
		if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) {
			return null;
		}
		if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
			if (segmentLength < 7) return null;
			const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
			const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
			if (
				width < 1 ||
				height < 1 ||
				width > maxDimension ||
				height > maxDimension
			) {
				return null;
			}
			return { width, height };
		}
		offset += segmentLength;
	}
	return null;
}

/** Validate GIF87a / GIF89a header and logical screen dimensions. */
export function parseGifDimensions(
	bytes: Uint8Array,
	maxDimension = MAX_FAVICON_DIMENSION,
): ImageDimensions | null {
	if (bytes.byteLength < 10) return null;
	if (
		bytes[0] !== 0x47 || // G
		bytes[1] !== 0x49 || // I
		bytes[2] !== 0x46 || // F
		bytes[3] !== 0x38 || // 8
		(bytes[4] !== 0x37 && bytes[4] !== 0x39) || // 7 or 9
		bytes[5] !== 0x61 // a
	) {
		return null;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const width = view.getUint16(6, true);
	const height = view.getUint16(8, true);
	if (
		width < 1 ||
		height < 1 ||
		width > maxDimension ||
		height > maxDimension
	) {
		return null;
	}
	return { width, height };
}

/** Validate RIFF WEBP container and VP8 / VP8L / VP8X dimensions. */
export function parseWebpDimensions(
	bytes: Uint8Array,
	maxDimension = MAX_FAVICON_DIMENSION,
): ImageDimensions | null {
	if (bytes.byteLength < 16) return null;
	// "RIFF" at 0..3 and "WEBP" at 8..11
	if (
		bytes[0] !== 0x52 ||
		bytes[1] !== 0x49 ||
		bytes[2] !== 0x46 ||
		bytes[3] !== 0x46 ||
		bytes[8] !== 0x57 ||
		bytes[9] !== 0x45 ||
		bytes[10] !== 0x42 ||
		bytes[11] !== 0x50
	) {
		return null;
	}
	const c0 = bytes[12];
	const c1 = bytes[13];
	const c2 = bytes[14];
	const c3 = bytes[15];
	if (c0 !== 0x56 || c1 !== 0x50 || c2 !== 0x38) return null; // "VP8"

	let width = 0;
	let height = 0;
	if (c3 === 0x20) {
		// "VP8 " lossy keyframe
		if (bytes.byteLength < 30) return null;
		if ((bytes[20] & 0x01) !== 0) return null; // must be keyframe
		if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
			return null;
		}
		width = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
		height = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
	} else if (c3 === 0x4c) {
		// "VP8L" lossless
		if (bytes.byteLength < 25) return null;
		if (bytes[20] !== 0x2f) return null;
		const bits =
			bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
		width = (bits & 0x3fff) + 1;
		height = ((bits >>> 14) & 0x3fff) + 1;
	} else if (c3 === 0x58) {
		// "VP8X" extended canvas dimensions
		if (bytes.byteLength < 30) return null;
		width = (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1;
		height = (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1;
	} else {
		return null;
	}

	if (
		width < 1 ||
		height < 1 ||
		width > maxDimension ||
		height > maxDimension
	) {
		return null;
	}
	return { width, height };
}

/**
 * Extract the best supported image payload from an ICO container.
 *
 * Bounds-checks EVERY directory entry before selecting anything, then prefers
 * the largest embedded PNG (<=256px) and falls back to the largest standard
 * uncompressed 32bpp or 24bpp BI_RGB DIB entry flipped to top-down premultiplied
 * BGRA.
 */
export function extractIcoImage(bytes: Uint8Array): ExtractedIcoImage | null {
	if (bytes.byteLength < 6) return null;
	if (
		bytes[0] !== 0x00 ||
		bytes[1] !== 0x00 ||
		bytes[2] !== 0x01 ||
		bytes[3] !== 0x00
	) {
		return null;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const count = view.getUint16(4, true);
	if (count < 1 || count > MAX_ICO_ENTRIES) return null;
	const dirEnd = 6 + count * 16;
	if (dirEnd > bytes.byteLength) return null;

	interface ParsedEntry {
		width: number;
		height: number;
		offset: number;
		size: number;
	}
	const entries: ParsedEntry[] = [];
	for (let i = 0; i < count; i++) {
		const entryOff = 6 + i * 16;
		const rawW = bytes[entryOff];
		const rawH = bytes[entryOff + 1];
		const width = rawW === 0 ? 256 : rawW;
		const height = rawH === 0 ? 256 : rawH;
		const size = view.getUint32(entryOff + 8, true);
		const offset = view.getUint32(entryOff + 12, true);
		if (
			size === 0 ||
			offset < dirEnd ||
			offset > bytes.byteLength ||
			size > bytes.byteLength - offset
		) {
			return null;
		}
		entries.push({ width, height, offset, size });
	}

	let bestPng: ExtractedIcoImage | null = null;
	let bestPngScore = -1;
	for (const entry of entries) {
		if (entry.width > MAX_ICO_DIMENSION || entry.height > MAX_ICO_DIMENSION) {
			continue;
		}
		const payload = bytes.subarray(entry.offset, entry.offset + entry.size);
		if (!hasPngMagic(payload)) continue;
		const dims = parsePngDimensions(payload, MAX_ICO_DIMENSION);
		if (!dims) continue;
		const score =
			Math.max(dims.width, dims.height) * 1000 + dims.width * dims.height;
		if (score > bestPngScore) {
			bestPngScore = score;
			bestPng = {
				kind: "png",
				bytes: payload,
				width: dims.width,
				height: dims.height,
			};
		}
	}
	if (bestPng) return bestPng;

	let bestBitmap: ExtractedIcoImage | null = null;
	let bestBitmapScore = -1;
	for (const entry of entries) {
		if (entry.size < 40) continue;
		const headerSize = view.getUint32(entry.offset, true);
		if (headerSize !== 40) continue;
		const dibWidth = view.getInt32(entry.offset + 4, true);
		const dibHeight = view.getInt32(entry.offset + 8, true);
		const bitCount = view.getUint16(entry.offset + 14, true);
		const compression = view.getUint32(entry.offset + 16, true);
		const clrUsed = view.getUint32(entry.offset + 32, true);
		if (
			(bitCount !== 32 && bitCount !== 24) ||
			compression !== 0 ||
			clrUsed !== 0
		) {
			continue;
		}
		if (dibWidth < 1 || dibWidth > MAX_ICO_DIMENSION) continue;
		if (dibHeight <= 0 || dibHeight % 2 !== 0) continue;
		const actualHeight = dibHeight / 2;
		if (actualHeight < 1 || actualHeight > MAX_ICO_DIMENSION) continue;

		const dstRowStride = dibWidth * 4;
		const dstPixelBytes = dstRowStride * actualHeight;
		const srcRowStride =
			bitCount === 32 ? dibWidth * 4 : Math.ceil((dibWidth * 3) / 4) * 4;
		const srcPixelBytes = srcRowStride * actualHeight;
		if (40 + srcPixelBytes > entry.size) continue;

		const score =
			Math.max(dibWidth, actualHeight) * 100_000 +
			dibWidth * actualHeight * 10 +
			(bitCount === 32 ? 1 : 0);
		if (score <= bestBitmapScore) continue;

		const bgra = new Uint8Array(dstPixelBytes);
		const pixelStart = entry.offset + 40;
		const andRowStride = Math.ceil(dibWidth / 32) * 4;
		const andBytes = andRowStride * actualHeight;

		if (bitCount === 32) {
			let hasNonZeroAlpha = false;
			for (let y = 0; y < actualHeight; y++) {
				const srcRow = pixelStart + (actualHeight - 1 - y) * srcRowStride;
				const dstRow = y * dstRowStride;
				bgra.set(bytes.subarray(srcRow, srcRow + srcRowStride), dstRow);
				if (!hasNonZeroAlpha) {
					for (let x = 3; x < dstRowStride; x += 4) {
						if (bgra[dstRow + x] !== 0) {
							hasNonZeroAlpha = true;
							break;
						}
					}
				}
			}

			// Legacy 32bpp ICOs sometimes leave all alpha bytes at 0 and rely on the
			// 1bpp AND mask immediately after the XOR bitmap.
			if (!hasNonZeroAlpha && 40 + srcPixelBytes + andBytes <= entry.size) {
				const andStart = pixelStart + srcPixelBytes;
				for (let y = 0; y < actualHeight; y++) {
					const srcAndRow = andStart + (actualHeight - 1 - y) * andRowStride;
					const dstRow = y * dstRowStride;
					for (let x = 0; x < dibWidth; x++) {
						const maskByte = bytes[srcAndRow + (x >> 3)];
						const transparent = ((maskByte >> (7 - (x & 7))) & 1) === 1;
						bgra[dstRow + x * 4 + 3] = transparent ? 0x00 : 0xff;
					}
				}
			}
		} else {
			// 24bpp BI_RGB: expand BGR to opaque BGRA, then apply the 1bpp AND mask
			// when present.
			const hasAndMask = 40 + srcPixelBytes + andBytes <= entry.size;
			const andStart = pixelStart + srcPixelBytes;
			for (let y = 0; y < actualHeight; y++) {
				const srcRow = pixelStart + (actualHeight - 1 - y) * srcRowStride;
				const srcAndRow = andStart + (actualHeight - 1 - y) * andRowStride;
				const dstRow = y * dstRowStride;
				for (let x = 0; x < dibWidth; x++) {
					const transparent =
						hasAndMask &&
						((bytes[srcAndRow + (x >> 3)] >> (7 - (x & 7))) & 1) === 1;
					const dst = dstRow + x * 4;
					if (transparent) {
						bgra[dst] = 0;
						bgra[dst + 1] = 0;
						bgra[dst + 2] = 0;
						bgra[dst + 3] = 0;
					} else {
						const src = srcRow + x * 3;
						bgra[dst] = bytes[src];
						bgra[dst + 1] = bytes[src + 1];
						bgra[dst + 2] = bytes[src + 2];
						bgra[dst + 3] = 0xff;
					}
				}
			}
		}

		// Electron's `nativeImage.createFromBitmap` expects premultiplied BGRA
		// pixels, whereas 32bpp ICO DIBs store straight (unpremultiplied) alpha.
		for (let dst = 0; dst < dstPixelBytes; dst += 4) {
			const a = bgra[dst + 3];
			if (a === 0) {
				bgra[dst] = 0;
				bgra[dst + 1] = 0;
				bgra[dst + 2] = 0;
			} else if (a < 255) {
				bgra[dst] = Math.round((bgra[dst] * a) / 255);
				bgra[dst + 1] = Math.round((bgra[dst + 1] * a) / 255);
				bgra[dst + 2] = Math.round((bgra[dst + 2] * a) / 255);
			}
		}

		bestBitmapScore = score;
		bestBitmap = {
			kind: "bitmap",
			bgra,
			width: dibWidth,
			height: actualHeight,
		};
	}

	return bestBitmap;
}

function isAnimatedWebp(bytes: Uint8Array): boolean {
	return (
		bytes.byteLength >= 30 &&
		bytes[12] === 0x56 &&
		bytes[13] === 0x50 &&
		bytes[14] === 0x38 &&
		bytes[15] === 0x58 &&
		(bytes[20] & 0x02) !== 0
	);
}

function hasForbiddenControlChar(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
			return true;
		}
	}
	return false;
}

function decodeNumericXmlEntities(text: string): string | null {
	let invalid = false;
	const decoded = text.replace(
		/&#(?:x([0-9a-f]+)|(\d+));?/gi,
		(_match, hex, dec) => {
			const codePoint = hex
				? Number.parseInt(hex, 16)
				: Number.parseInt(dec, 10);
			if (
				!Number.isFinite(codePoint) ||
				codePoint <= 0 ||
				codePoint > 0x10ffff ||
				(codePoint >= 0xd800 && codePoint <= 0xdfff) ||
				(codePoint < 0x20 &&
					codePoint !== 0x09 &&
					codePoint !== 0x0a &&
					codePoint !== 0x0d)
			) {
				invalid = true;
				return "";
			}
			try {
				return String.fromCodePoint(codePoint);
			} catch {
				invalid = true;
				return "";
			}
		},
	);
	if (invalid || hasForbiddenControlChar(decoded)) return null;
	return decoded;
}

function hasCssBackslashEscape(input: string): boolean {
	// Reject CSS hex/character escapes inside `<style>` elements (including
	// namespace-prefixed `<s:style>`), inline `style=...` attributes, and any
	// XML tag (which also covers SVG presentation attributes like `fill=...`).
	const rawStyleOpens = input.match(SVG_STYLE_OPEN_RE)?.length ?? 0;
	let matchedStyleBlocks = 0;
	SVG_STYLE_BLOCK_RE.lastIndex = 0;
	for (
		let m = SVG_STYLE_BLOCK_RE.exec(input);
		m !== null;
		m = SVG_STYLE_BLOCK_RE.exec(input)
	) {
		matchedStyleBlocks += 1;
		if ((m[1] ?? "").includes("\\")) return true;
	}
	if (matchedStyleBlocks !== rawStyleOpens) return true;

	const rawStyleAttrs = input.match(SVG_RAW_STYLE_ATTR_RE)?.length ?? 0;
	let parsedStyleAttrs = 0;
	SVG_STYLE_ATTR_RE.lastIndex = 0;
	for (
		let m = SVG_STYLE_ATTR_RE.exec(input);
		m !== null;
		m = SVG_STYLE_ATTR_RE.exec(input)
	) {
		parsedStyleAttrs += 1;
		const value = m[1] ?? m[2] ?? m[3] ?? "";
		if (value.includes("\\")) return true;
	}
	if (parsedStyleAttrs !== rawStyleAttrs) return true;

	return SVG_TAG_WITH_BACKSLASH_RE.test(input);
}

function hasOnlySafeFragmentRefs(input: string): boolean {
	// Every `href=` / `<prefix>:href=` must parse cleanly and target an internal
	// `#fragment` reference only (never external URLs, paths, or empty values).
	const rawHrefs = input.match(SVG_RAW_HREF_RE)?.length ?? 0;
	let parsedHrefs = 0;
	SVG_HREF_ATTR_RE.lastIndex = 0;
	for (
		let m = SVG_HREF_ATTR_RE.exec(input);
		m !== null;
		m = SVG_HREF_ATTR_RE.exec(input)
	) {
		parsedHrefs += 1;
		const value = (m[1] ?? m[2] ?? m[3] ?? "").trim();
		if (!SVG_SAFE_FRAGMENT_RE.test(value)) {
			return false;
		}
	}
	if (parsedHrefs !== rawHrefs) return false;

	// Every CSS `url(...)` must parse cleanly and target `#fragment` only.
	const rawUrls = input.match(SVG_RAW_CSS_URL_RE)?.length ?? 0;
	let parsedUrls = 0;
	SVG_CSS_URL_RE.lastIndex = 0;
	for (
		let m = SVG_CSS_URL_RE.exec(input);
		m !== null;
		m = SVG_CSS_URL_RE.exec(input)
	) {
		parsedUrls += 1;
		const value = (m[1] ?? m[2] ?? m[3] ?? "").trim();
		if (!SVG_SAFE_FRAGMENT_RE.test(value)) {
			return false;
		}
	}
	if (parsedUrls !== rawUrls) return false;

	return true;
}

/**
 * Validate and sanitize a static SVG favicon.
 *
 * Accepts bounded UTF-8 SVG documents (<=64 KiB input, <=16 KiB trimmed output)
 * with no null/control bytes, no CDATA or processing instructions, no active
 * scripting/event handlers/SMIL animations (including namespace-prefixed tags),
 * no CSS backslash escapes, and internal `#fragment` references only.
 */
export function sanitizeSvgFavicon(bytes: Uint8Array): Uint8Array | null {
	if (
		!(bytes instanceof Uint8Array) ||
		bytes.byteLength === 0 ||
		bytes.byteLength > MAX_FAVICON_SVG_INPUT_BYTES
	) {
		return null;
	}
	for (let i = 0; i < bytes.byteLength; i++) {
		const b = bytes[i];
		if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
			return null;
		}
	}

	let text: string;
	try {
		text = utf8Decoder.decode(bytes);
	} catch {
		return null;
	}

	if (text.startsWith("\uFEFF")) {
		text = text.slice(1);
	}
	text = text.trim();

	// Reject any CDATA or conditional section BEFORE stripping comments so
	// CDATA cannot split tokens or hide markup.
	if (XML_CDATA_OR_COND_RE.test(text)) {
		return null;
	}

	// Strip at most one leading XML declaration; any other processing instruction
	// (such as `<?xml-stylesheet ...?>`) is rejected by `SVG_DANGEROUS_PATTERNS`.
	if (XML_DECL_RE.test(text)) {
		text = text.replace(XML_DECL_RE, "").trim();
	}

	// Strip XML comments before structure/security checks so split tokens or
	// unclosed comments cannot smuggle payloads.
	text = text.replace(XML_COMMENT_RE, "").trim();
	if (text.includes("<!--") || text.includes("-->")) {
		return null;
	}

	if (!SVG_START_RE.test(text)) return null;
	if (!SVG_SELF_CLOSING_RE.test(text) && !SVG_END_RE.test(text)) {
		return null;
	}

	if (hasForbiddenControlChar(text)) return null;
	const entityDecoded = decodeNumericXmlEntities(text);
	if (entityDecoded === null) return null;

	for (const pattern of SVG_DANGEROUS_PATTERNS) {
		if (pattern.test(text) || pattern.test(entityDecoded)) {
			return null;
		}
	}
	if (hasCssBackslashEscape(text) || hasCssBackslashEscape(entityDecoded)) {
		return null;
	}
	if (
		!hasOnlySafeFragmentRefs(text) ||
		!hasOnlySafeFragmentRefs(entityDecoded)
	) {
		return null;
	}

	const encoded = utf8Encoder.encode(text);
	if (
		encoded.byteLength === 0 ||
		encoded.byteLength > MAX_FAVICON_SVG_OUTPUT_BYTES
	) {
		return null;
	}
	return encoded;
}

/**
 * Validate, decode/sanitize untrusted favicon bytes into a <=32x32 re-encoded
 * PNG (for PNG/JPEG/ICO), a bounded validated static WebP or GIF (served with
 * `nosniff` + sandbox CSP because Electron's `nativeImage.createFromBuffer`
 * only decodes PNG and JPEG), or a sanitized static SVG payload.
 */
export function sanitizeFavicon(
	bytes: Uint8Array,
	deps: SanitizeFaviconDeps,
): SanitizedFavicon | null {
	const maxInputBytes = deps.maxInputBytes ?? MAX_FAVICON_INPUT_BYTES;
	const maxDimension = deps.maxDimension ?? MAX_FAVICON_DIMENSION;
	const targetSize = deps.targetSize ?? TARGET_FAVICON_SIZE;
	const maxOutputBytes = deps.maxOutputBytes ?? MAX_FAVICON_OUTPUT_BYTES;

	if (
		!(bytes instanceof Uint8Array) ||
		bytes.byteLength === 0 ||
		bytes.byteLength > maxInputBytes
	) {
		return null;
	}

	if (looksLikeMarkup(bytes)) {
		const svgBytes = sanitizeSvgFavicon(bytes);
		return svgBytes ? { contentType: "image/svg+xml", bytes: svgBytes } : null;
	}

	// Electron's `nativeImage.createFromBuffer` only decodes PNG and JPEG.
	// Validated, bounded static WebP and GIF payloads are served directly over
	// `lo-favicon://` with their sniffed MIME, `nosniff`, and sandbox CSP so
	// Chromium's sandboxed `<img>` renders them natively across all platforms.
	if (parseGifDimensions(bytes, maxDimension)) {
		if (bytes.byteLength > MAX_FAVICON_DIRECT_RASTER_BYTES) return null;
		return { contentType: "image/gif", bytes: new Uint8Array(bytes) };
	}
	if (parseWebpDimensions(bytes, maxDimension)) {
		if (
			bytes.byteLength > MAX_FAVICON_DIRECT_RASTER_BYTES ||
			isAnimatedWebp(bytes)
		) {
			return null;
		}
		return { contentType: "image/webp", bytes: new Uint8Array(bytes) };
	}

	let image: DecodedFaviconImage;
	try {
		if (parsePngDimensions(bytes, maxDimension)) {
			image = deps.decodeBuffer(bytes);
		} else if (parseJpegDimensions(bytes, maxDimension)) {
			image = deps.decodeBuffer(bytes);
		} else {
			const ico = extractIcoImage(bytes);
			if (!ico) return null;
			if (ico.width > maxDimension || ico.height > maxDimension) return null;
			if (ico.kind === "png") {
				image = deps.decodeBuffer(ico.bytes);
			} else {
				if (!deps.decodeBitmap) return null;
				image = deps.decodeBitmap(ico.bgra, {
					width: ico.width,
					height: ico.height,
				});
			}
		}

		if (!image || image.isEmpty()) return null;
		const size = image.getSize();
		if (
			!Number.isFinite(size.width) ||
			!Number.isFinite(size.height) ||
			size.width < 1 ||
			size.height < 1 ||
			size.width > maxDimension ||
			size.height > maxDimension
		) {
			return null;
		}

		const longest = Math.max(size.width, size.height);
		if (longest > targetSize) {
			const scale = targetSize / longest;
			const width = Math.max(1, Math.round(size.width * scale));
			const height = Math.max(1, Math.round(size.height * scale));
			image = image.resize({ width, height, quality: "best" });
			if (!image || image.isEmpty()) return null;
		}

		const png = image.toPNG();
		if (
			!(png instanceof Uint8Array) ||
			png.byteLength === 0 ||
			png.byteLength > maxOutputBytes
		) {
			return null;
		}
		if (!parsePngDimensions(png, targetSize)) return null;

		return { contentType: "image/png", bytes: png };
	} catch {
		return null;
	}
}

/**
 * Convenience wrapper returning a `data:image/png;base64,...` string for
 * raster inputs (or `null` for non-PNG/invalid inputs).
 */
export function sanitizeFaviconToDataUrl(
	bytes: Uint8Array,
	deps: SanitizeFaviconDeps,
): string | null {
	const sanitized = sanitizeFavicon(bytes, deps);
	if (!sanitized || sanitized.contentType !== "image/png") return null;
	const encoded = Buffer.from(
		sanitized.bytes.buffer,
		sanitized.bytes.byteOffset,
		sanitized.bytes.byteLength,
	).toString("base64");
	return `data:image/png;base64,${encoded}`;
}

/* ---- 3-tier TabFaviconStore ---------------------------------------------- */

function hashFavicon(favicon: SanitizedFavicon): string {
	return createHash("sha256")
		.update(favicon.contentType)
		.update("\0")
		.update(favicon.bytes)
		.digest("hex");
}

function mintFaviconKey(): string {
	return randomBytes(16).toString("hex");
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) return false;
	for (let i = 0; i < a.byteLength; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

/**
 * Scope URL cache, negative cache, and in-flight dedupe keys by origin policy
 * so a same-origin tab's cached/in-flight icon for a split-horizon internal
 * host can never satisfy a cross-origin tab without cross-origin DNS checks.
 */
function scopedUrlCacheKey(
	sourceUrl: string,
	pageOrigin: string | null,
	crossOrigin?: boolean,
): string {
	const isCrossOrigin =
		crossOrigin ?? (pageOrigin === null || originOf(sourceUrl) !== pageOrigin);
	if (!isCrossOrigin && pageOrigin !== null) {
		return `same:${pageOrigin}\0${sourceUrl}`;
	}
	return `cross\0${sourceUrl}`;
}

function urlFromScopedKey(scopedKey: string): string {
	const sep = scopedKey.indexOf("\0");
	return sep === -1 ? scopedKey : scopedKey.slice(sep + 1);
}

function sameOriginFromScopedKey(scopedKey: string): string | null {
	if (!scopedKey.startsWith("same:")) return null;
	const sep = scopedKey.indexOf("\0");
	return sep === -1 ? null : scopedKey.slice(5, sep);
}

/**
 * Three-tier main-owned favicon store and `lo-favicon://` key registry:
 * - Tier 1: live per-tab entries (pinned against LRU eviction while open).
 * - Tier 2: bounded in-memory LRU (`<=256` unpinned entries, `<=4 MiB`),
 *   content-deduped `lo-favicon://<32-hex>/` keys, refcounted in-flight URL
 *   dedupe, and 5-minute negative cache (for genuine failures, never aborts).
 * - Tier 3: origin-keyed persistent disk cache (`browser-favicons.json`,
 *   `<=500` origins, `<=2 MiB` decoded bytes, mode 0600 atomic writes) for
 *   instant icons on restored tabs and revisited origins, aligned with privacy
 *   `clear()` and `clearOrigin(origin)`.
 *
 * WHY NOT `registry.epoch`: `did-navigate-in-page` bumps `registry.epoch` so
 * DOM refs invalidate on SPA route changes, whereas a tab's favicon belongs to
 * the document/origin and must survive in-page navigations.
 */
export class TabFaviconStore {
	private readonly entries = new Map<number, TabFaviconEntry>();
	private readonly generation = new Map<number, number>();
	private readonly tabControllers = new Map<number, AbortController>();

	private readonly byKey = new Map<string, CachedFaviconRecord>();
	private readonly byContentHash = new Map<string, string>();
	private readonly bySourceUrl = new Map<string, string>();
	private readonly byOrigin = new Map<string, string>();
	private readonly inflightByUrl = new Map<string, InflightFetchSlot>();
	private readonly inflightOrigin = new Map<string, Promise<string | null>>();
	private readonly negativeByUrl = new Map<string, number>();

	private readonly diskByOrigin = new Map<string, DiskOriginRecord>();
	private diskDecodedBytes = 0;
	private totalCachedBytes = 0;

	private readonly filePath: string | null;
	private readonly now: () => number;
	private readonly log?: (message: string) => void;
	private writeTimer: ReturnType<typeof setTimeout> | null = null;
	private dirtyDisk = false;

	constructor(options?: TabFaviconStoreOptions) {
		this.filePath = options?.filePath ?? null;
		this.now = options?.now ?? Date.now;
		this.log = options?.log;
		if (this.filePath) {
			this.loadFromDisk();
		}
	}

	private bumpGeneration(tabId: number): number {
		const active = this.tabControllers.get(tabId);
		if (active) {
			this.tabControllers.delete(tabId);
			active.abort();
		}
		const next = (this.generation.get(tabId) ?? 0) + 1;
		this.generation.set(tabId, next);
		return next;
	}

	private touchKey(key: string): CachedFaviconRecord | null {
		const record = this.byKey.get(key);
		if (!record) return null;
		this.byKey.delete(key);
		this.byKey.set(key, record);
		return record;
	}

	private pinnedKeySet(): Set<string> {
		const pinned = new Set<string>();
		for (const entry of this.entries.values()) {
			pinned.add(entry.key);
		}
		return pinned;
	}

	private deleteKeyRecord(key: string): void {
		const record = this.byKey.get(key);
		if (!record) return;
		this.byKey.delete(key);
		this.totalCachedBytes = Math.max(
			0,
			this.totalCachedBytes - record.bytes.byteLength,
		);
		if (this.byContentHash.get(record.contentHash) === key) {
			this.byContentHash.delete(record.contentHash);
		}
		for (const sourceUrl of record.sourceUrls) {
			if (this.bySourceUrl.get(sourceUrl) === key) {
				this.bySourceUrl.delete(sourceUrl);
			}
		}
		for (const origin of record.origins) {
			if (this.byOrigin.get(origin) === key) {
				this.byOrigin.delete(origin);
			}
		}
	}

	private evictMemoryIfNeeded(protectedKey?: string): void {
		const pinned = this.pinnedKeySet();
		if (protectedKey) {
			pinned.add(protectedKey);
		}
		let unpinnedCount = 0;
		for (const key of this.byKey.keys()) {
			if (!pinned.has(key)) unpinnedCount += 1;
		}
		if (
			unpinnedCount <= FAVICON_MEMORY_MAX_UNPINNED &&
			this.totalCachedBytes <= FAVICON_MEMORY_MAX_BYTES
		) {
			return;
		}
		for (const key of [...this.byKey.keys()]) {
			if (
				unpinnedCount <= FAVICON_MEMORY_MAX_UNPINNED &&
				this.totalCachedBytes <= FAVICON_MEMORY_MAX_BYTES
			) {
				break;
			}
			if (pinned.has(key)) continue;
			this.deleteKeyRecord(key);
			unpinnedCount -= 1;
		}
	}

	private isNegativelyCached(url: string): boolean {
		const expiresAt = this.negativeByUrl.get(url);
		if (expiresAt === undefined) return false;
		if (this.now() >= expiresAt) {
			this.negativeByUrl.delete(url);
			return false;
		}
		return true;
	}

	private recordNegative(url: string): void {
		this.negativeByUrl.delete(url);
		this.negativeByUrl.set(url, this.now() + FAVICON_NEGATIVE_TTL_MS);
		while (this.negativeByUrl.size > FAVICON_NEGATIVE_MAX_ENTRIES) {
			const oldest = this.negativeByUrl.keys().next().value;
			if (oldest === undefined) break;
			this.negativeByUrl.delete(oldest);
		}
	}

	private upsertDiskOrigin(origin: string, favicon: SanitizedFavicon): void {
		const prev = this.diskByOrigin.get(origin);
		if (
			prev &&
			prev.contentType === favicon.contentType &&
			bytesEqual(prev.bytes, favicon.bytes)
		) {
			return;
		}
		if (prev) {
			this.diskDecodedBytes = Math.max(
				0,
				this.diskDecodedBytes - prev.bytes.byteLength,
			);
			this.diskByOrigin.delete(origin);
		}
		const bytesCopy = new Uint8Array(favicon.bytes);
		this.diskByOrigin.set(origin, {
			contentType: favicon.contentType,
			bytes: bytesCopy,
			savedAt: this.now(),
		});
		this.diskDecodedBytes += bytesCopy.byteLength;

		while (
			this.diskByOrigin.size > FAVICON_DISK_MAX_ORIGINS ||
			this.diskDecodedBytes > FAVICON_DISK_MAX_BYTES
		) {
			const oldest = this.diskByOrigin.entries().next().value as
				| [string, DiskOriginRecord]
				| undefined;
			if (!oldest) break;
			this.diskByOrigin.delete(oldest[0]);
			this.diskDecodedBytes = Math.max(
				0,
				this.diskDecodedBytes - oldest[1].bytes.byteLength,
			);
		}
		this.scheduleDiskWrite();
	}

	private putSanitized(
		favicon: SanitizedFavicon,
		meta: { origin: string | null; sourceUrlKey?: string; persist?: boolean },
	): string {
		const contentHash = hashFavicon(favicon);
		let key = this.byContentHash.get(contentHash);
		let record = key ? this.touchKey(key) : null;

		if (!record) {
			key = mintFaviconKey();
			while (this.byKey.has(key)) {
				key = mintFaviconKey();
			}
			const bytesCopy = new Uint8Array(favicon.bytes);
			record = {
				key,
				contentType: favicon.contentType,
				bytes: bytesCopy,
				contentHash,
				sourceUrls: new Set(),
				origins: new Set(),
				savedAt: this.now(),
			};
			this.byKey.set(key, record);
			this.byContentHash.set(contentHash, key);
			this.totalCachedBytes += bytesCopy.byteLength;
		} else {
			record.savedAt = this.now();
		}

		if (meta.sourceUrlKey) {
			const prevUrlKey = this.bySourceUrl.get(meta.sourceUrlKey);
			if (prevUrlKey && prevUrlKey !== record.key) {
				this.byKey.get(prevUrlKey)?.sourceUrls.delete(meta.sourceUrlKey);
			}
			this.bySourceUrl.set(meta.sourceUrlKey, record.key);
			record.sourceUrls.add(meta.sourceUrlKey);
			this.negativeByUrl.delete(meta.sourceUrlKey);
		}

		if (meta.origin) {
			const prevOriginKey = this.byOrigin.get(meta.origin);
			if (prevOriginKey && prevOriginKey !== record.key) {
				this.byKey.get(prevOriginKey)?.origins.delete(meta.origin);
			}
			this.byOrigin.set(meta.origin, record.key);
			record.origins.add(meta.origin);
			if (meta.persist !== false) {
				this.upsertDiskOrigin(meta.origin, favicon);
			}
		}

		// Protect the newly inserted key from self-eviction before the caller
		// pins it in `this.entries` even when pinned tabs already exceed 4 MiB.
		this.evictMemoryIfNeeded(record.key);
		return record.key;
	}

	private buildDiskDocument(): DiskFaviconDocument {
		const entries: DiskFaviconDocument["entries"] = [];
		for (const [origin, record] of this.diskByOrigin.entries()) {
			entries.push({
				origin,
				contentType: record.contentType,
				data: Buffer.from(
					record.bytes.buffer,
					record.bytes.byteOffset,
					record.bytes.byteLength,
				).toString("base64"),
				savedAt: record.savedAt,
			});
		}
		return { version: FAVICON_DISK_VERSION, entries };
	}

	private writeDiskNow(): void {
		if (this.writeTimer !== null) {
			clearTimeout(this.writeTimer);
			this.writeTimer = null;
		}
		this.dirtyDisk = false;
		if (!this.filePath) return;
		const ok = writeJsonAtomic(this.filePath, this.buildDiskDocument());
		if (!ok) {
			this.log?.("[browser] favicon disk cache write failed");
		}
	}

	private scheduleDiskWrite(): void {
		if (!this.filePath) return;
		this.dirtyDisk = true;
		if (this.writeTimer !== null) return;
		this.writeTimer = setTimeout(() => {
			this.writeTimer = null;
			this.writeDiskNow();
		}, FAVICON_DISK_WRITE_DEBOUNCE_MS);
		this.writeTimer.unref?.();
	}

	private loadFromDisk(): void {
		if (!this.filePath) return;
		try {
			const st = statSync(this.filePath);
			if (!st.isFile() || st.size > FAVICON_DISK_MAX_FILE_BYTES) return;
		} catch {
			return;
		}
		const doc = readJson<unknown>(this.filePath);
		if (typeof doc !== "object" || doc === null) return;
		const record = doc as { version?: unknown; entries?: unknown };
		if (
			record.version !== FAVICON_DISK_VERSION ||
			!Array.isArray(record.entries)
		) {
			return;
		}

		for (const item of record.entries) {
			if (this.diskByOrigin.size >= FAVICON_DISK_MAX_ORIGINS) break;
			if (typeof item !== "object" || item === null) continue;
			const raw = item as {
				origin?: unknown;
				contentType?: unknown;
				data?: unknown;
				savedAt?: unknown;
			};
			if (typeof raw.origin !== "string") continue;
			const canonical = originOf(raw.origin);
			if (canonical === null || canonical !== raw.origin) continue;
			if (
				raw.contentType !== "image/png" &&
				raw.contentType !== "image/svg+xml" &&
				raw.contentType !== "image/webp" &&
				raw.contentType !== "image/gif"
			) {
				continue;
			}
			if (
				typeof raw.data !== "string" ||
				raw.data.length === 0 ||
				!BASE64_STRICT_RE.test(raw.data)
			) {
				continue;
			}
			if (typeof raw.savedAt !== "number" || !Number.isFinite(raw.savedAt)) {
				continue;
			}
			const decoded = Buffer.from(raw.data, "base64");
			const bytes = new Uint8Array(
				decoded.buffer,
				decoded.byteOffset,
				decoded.byteLength,
			);
			let validatedBytes: Uint8Array = bytes;
			if (raw.contentType === "image/png") {
				if (
					bytes.byteLength === 0 ||
					bytes.byteLength > MAX_FAVICON_OUTPUT_BYTES ||
					parsePngDimensions(bytes, TARGET_FAVICON_SIZE) === null
				) {
					continue;
				}
			} else if (raw.contentType === "image/svg+xml") {
				const sanitizedSvg = sanitizeSvgFavicon(bytes);
				if (!sanitizedSvg) continue;
				validatedBytes = sanitizedSvg;
			} else if (raw.contentType === "image/gif") {
				if (
					bytes.byteLength === 0 ||
					bytes.byteLength > MAX_FAVICON_DIRECT_RASTER_BYTES ||
					looksLikeMarkup(bytes) ||
					parseGifDimensions(bytes, MAX_FAVICON_DIMENSION) === null
				) {
					continue;
				}
			} else {
				if (
					bytes.byteLength === 0 ||
					bytes.byteLength > MAX_FAVICON_DIRECT_RASTER_BYTES ||
					looksLikeMarkup(bytes) ||
					parseWebpDimensions(bytes, MAX_FAVICON_DIMENSION) === null ||
					isAnimatedWebp(bytes)
				) {
					continue;
				}
			}
			if (
				this.diskDecodedBytes + validatedBytes.byteLength >
				FAVICON_DISK_MAX_BYTES
			) {
				continue;
			}
			const prev = this.diskByOrigin.get(canonical);
			if (prev) {
				this.diskDecodedBytes = Math.max(
					0,
					this.diskDecodedBytes - prev.bytes.byteLength,
				);
			}
			this.diskByOrigin.set(canonical, {
				contentType: raw.contentType,
				bytes: validatedBytes,
				savedAt: raw.savedAt,
			});
			this.diskDecodedBytes += validatedBytes.byteLength;
		}
	}

	/**
	 * Fetch and sanitize a remote favicon URL with policy-scoped cross-tab
	 * in-flight dedupe.
	 *
	 * Multiple tabs requesting the same URL under the same origin policy share
	 * ONE network fetch. Aborting one tab only cancels the shared fetch if no
	 * other tab is still waiting, evicting the slot BEFORE aborting so a
	 * synchronous replacement fetch (e.g. `page-favicon-updated` racing
	 * `did-finish-load` `/favicon.ico` fallback) never joins an aborted slot.
	 */
	private fetchRemoteDeduped(
		url: string,
		inflightKey: string,
		pageOrigin: string | null,
		callerSignal: AbortSignal,
		deps: FaviconOriginFetchDeps,
	): Promise<InflightFetchOutcome> {
		if (callerSignal.aborted) {
			return Promise.resolve({ status: "aborted" });
		}

		let slot = this.inflightByUrl.get(inflightKey);
		if (slot?.controller.signal.aborted) {
			this.inflightByUrl.delete(inflightKey);
			slot = undefined;
		}
		if (!slot) {
			const sharedController = new AbortController();
			const createdSlot: InflightFetchSlot = {
				controller: sharedController,
				waiters: 0,
				promise: Promise.resolve({ status: "aborted" }),
			};
			this.inflightByUrl.set(inflightKey, createdSlot);
			createdSlot.promise = (async (): Promise<InflightFetchOutcome> => {
				try {
					const bytes = await deps.fetchBytes(
						url,
						sharedController.signal,
						pageOrigin,
					);
					if (sharedController.signal.aborted) {
						return { status: "aborted" };
					}
					if (!bytes) {
						this.recordNegative(inflightKey);
						return { status: "failed" };
					}
					const sanitized = sanitizeFavicon(bytes, {
						decodeBuffer: deps.decodeBuffer,
						decodeBitmap: deps.decodeBitmap,
					});
					if (!sanitized) {
						this.recordNegative(inflightKey);
						return { status: "failed" };
					}
					return { status: "ok", favicon: sanitized };
				} catch (error) {
					const isAbort =
						sharedController.signal.aborted ||
						(error instanceof Error && error.name === "AbortError");
					if (isAbort) {
						return { status: "aborted" };
					}
					this.recordNegative(inflightKey);
					return { status: "failed" };
				} finally {
					if (this.inflightByUrl.get(inflightKey) === createdSlot) {
						this.inflightByUrl.delete(inflightKey);
					}
				}
			})();
			slot = createdSlot;
		}

		const activeSlot = slot;
		activeSlot.waiters += 1;

		return new Promise<InflightFetchOutcome>((resolve) => {
			let settled = false;
			const cleanup = (): void => {
				callerSignal.removeEventListener("abort", onCallerAbort);
			};
			const onCallerAbort = (): void => {
				if (settled) return;
				settled = true;
				cleanup();
				activeSlot.waiters = Math.max(0, activeSlot.waiters - 1);
				if (activeSlot.waiters === 0) {
					if (this.inflightByUrl.get(inflightKey) === activeSlot) {
						this.inflightByUrl.delete(inflightKey);
					}
					activeSlot.controller.abort();
				}
				resolve({ status: "aborted" });
			};
			callerSignal.addEventListener("abort", onCallerAbort, { once: true });

			void activeSlot.promise.then((outcome) => {
				if (settled) return;
				settled = true;
				cleanup();
				activeSlot.waiters = Math.max(0, activeSlot.waiters - 1);
				resolve(outcome);
			});
		});
	}

	private async resolveCandidatesForTab(
		tabId: number,
		candidates: readonly FaviconCandidate[],
		pageOrigin: string | null,
		capturedGen: number,
		deps: TabFaviconHandleDeps,
	): Promise<void> {
		const controller = new AbortController();
		this.tabControllers.set(tabId, controller);
		const attempts = Math.min(candidates.length, MAX_FAVICON_ATTEMPTS);

		try {
			for (let i = 0; i < attempts; i++) {
				if (
					controller.signal.aborted ||
					this.generation.get(tabId) !== capturedGen ||
					!deps.isLive()
				) {
					return;
				}
				const candidate = candidates[i];
				const nextSource: TabFaviconSource =
					candidate.kind === "remote" && candidate.fallback
						? "fallback"
						: "declared";

				if (candidate.kind === "remote") {
					if (originOf(deps.currentUrl()) !== candidate.origin) return;

					const urlCacheKey = scopedUrlCacheKey(
						candidate.sourceUrl,
						pageOrigin,
						candidate.crossOrigin,
					);

					// Tier 2 policy-scoped URL cache hit: skip network fetch entirely.
					const cachedKey = this.bySourceUrl.get(urlCacheKey);
					const cachedRecord = cachedKey ? this.touchKey(cachedKey) : null;
					if (cachedRecord) {
						if (pageOrigin) {
							const prevOriginKey = this.byOrigin.get(pageOrigin);
							if (prevOriginKey && prevOriginKey !== cachedRecord.key) {
								this.byKey.get(prevOriginKey)?.origins.delete(pageOrigin);
							}
							this.byOrigin.set(pageOrigin, cachedRecord.key);
							cachedRecord.origins.add(pageOrigin);
							this.upsertDiskOrigin(pageOrigin, {
								contentType: cachedRecord.contentType,
								bytes: cachedRecord.bytes,
							});
						}
						const prev = this.entries.get(tabId);
						this.entries.set(tabId, {
							key: cachedRecord.key,
							origin: pageOrigin ?? "",
							sourceUrl: candidate.sourceUrl,
							source: nextSource,
						});
						if (prev?.key !== cachedRecord.key) {
							deps.onChange();
						}
						return;
					}

					if (this.isNegativelyCached(urlCacheKey)) {
						continue;
					}

					const outcome = await this.fetchRemoteDeduped(
						candidate.sourceUrl,
						urlCacheKey,
						pageOrigin,
						controller.signal,
						deps,
					);
					if (
						controller.signal.aborted ||
						this.generation.get(tabId) !== capturedGen ||
						!deps.isLive()
					) {
						return;
					}
					if (originOf(deps.currentUrl()) !== candidate.origin) return;
					if (outcome.status !== "ok") continue;

					const key = this.putSanitized(outcome.favicon, {
						origin: pageOrigin,
						sourceUrlKey: urlCacheKey,
					});
					const prev = this.entries.get(tabId);
					this.entries.set(tabId, {
						key,
						origin: pageOrigin ?? "",
						sourceUrl: candidate.sourceUrl,
						source: nextSource,
					});
					if (prev?.key !== key) {
						deps.onChange();
					}
					return;
				}

				// Inline data: candidate
				const sanitized = sanitizeFavicon(candidate.bytes, {
					decodeBuffer: deps.decodeBuffer,
					decodeBitmap: deps.decodeBitmap,
				});
				if (!sanitized) continue;

				if (
					controller.signal.aborted ||
					this.generation.get(tabId) !== capturedGen ||
					!deps.isLive()
				) {
					return;
				}

				const key = this.putSanitized(sanitized, { origin: pageOrigin });
				const prev = this.entries.get(tabId);
				this.entries.set(tabId, {
					key,
					origin: pageOrigin ?? "",
					sourceUrl: "",
					source: "declared",
				});
				if (prev?.key !== key) {
					deps.onChange();
				}
				return;
			}
		} catch {
			// Never let an unexpected fetch/decode/live-check error become an
			// unhandled rejection on the main event loop.
		} finally {
			if (this.tabControllers.get(tabId) === controller) {
				this.tabControllers.delete(tabId);
			}
		}
	}

	/** Handle `page-favicon-updated` for a live tab. Never rejects. */
	async handleUrls(
		tabId: number,
		favicons: unknown,
		pageUrl: string,
		deps: TabFaviconHandleDeps,
	): Promise<void> {
		const candidates = selectFaviconCandidates(favicons, pageUrl);
		const pageOrigin = originOf(pageUrl);
		const existing = this.entries.get(tabId);
		const first = candidates[0];
		if (
			first &&
			first.kind === "remote" &&
			!first.fallback &&
			existing &&
			existing.source === "declared" &&
			existing.sourceUrl === first.sourceUrl &&
			existing.origin === first.origin &&
			this.byKey.has(existing.key)
		) {
			return;
		}

		const capturedGen = this.bumpGeneration(tabId);
		if (candidates.length === 0) return;

		await this.resolveCandidatesForTab(
			tabId,
			candidates,
			pageOrigin,
			capturedGen,
			deps,
		);
	}

	/**
	 * Called on `did-finish-load`: if the page never emitted a declared favicon
	 * (or only has a pre-seeded origin cache icon), try `${pageOrigin}/favicon.ico`
	 * so sites without `<link rel="icon">` still resolve their icon.
	 */
	async ensureOriginFallback(
		tabId: number,
		pageUrl: string,
		deps: TabFaviconHandleDeps,
	): Promise<void> {
		const pageOrigin = originOf(pageUrl);
		if (pageOrigin === null) return;

		const existing = this.entries.get(tabId);
		if (
			existing &&
			existing.origin === pageOrigin &&
			(existing.source === "declared" || existing.source === "fallback") &&
			this.byKey.has(existing.key)
		) {
			return;
		}
		// Never clobber an active declared `page-favicon-updated` fetch.
		if (this.tabControllers.has(tabId)) return;

		const fallbackUrl = `${pageOrigin}/favicon.ico`;
		const policy = faviconFetchPolicy(fallbackUrl, pageOrigin);
		if (!policy.ok) return;

		const capturedGen = this.bumpGeneration(tabId);
		await this.resolveCandidatesForTab(
			tabId,
			[
				{
					kind: "remote",
					sourceUrl: fallbackUrl,
					origin: pageOrigin,
					crossOrigin: policy.crossOrigin,
					fallback: true,
				},
			],
			pageOrigin,
			capturedGen,
			deps,
		);
	}

	/**
	 * Synchronously seed a tab's icon from the Tier 2/Tier 3 origin cache.
	 * Used on tab restore and cross-origin navigation so known sites show their
	 * favicon immediately on Frame 1 with zero network round-trip.
	 */
	seedFromOriginCache(tabId: number, url: string): boolean {
		const origin = originOf(url);
		if (origin === null) return false;
		const existing = this.entries.get(tabId);
		if (
			existing &&
			existing.origin === origin &&
			this.byKey.has(existing.key)
		) {
			return false;
		}

		const hotKey = this.byOrigin.get(origin);
		if (hotKey && this.touchKey(hotKey)) {
			this.entries.set(tabId, {
				key: hotKey,
				origin,
				sourceUrl: "",
				source: "cache",
			});
			return true;
		}

		const diskRecord = this.diskByOrigin.get(origin);
		if (diskRecord) {
			const key = this.putSanitized(
				{ contentType: diskRecord.contentType, bytes: diskRecord.bytes },
				{ origin, persist: false },
			);
			this.entries.set(tabId, {
				key,
				origin,
				sourceUrl: "",
				source: "cache",
			});
			return true;
		}

		return false;
	}

	/**
	 * Top-level navigation committed: abort any in-flight fetch for this tab,
	 * keep the current icon on same-origin navigations, or switch immediately to
	 * the destination origin's cached icon (or clear) on cross-origin/non-HTTP
	 * navigations. Returns true when the tab's projected favicon changed.
	 */
	onNavigate(tabId: number, url: string): boolean {
		this.bumpGeneration(tabId);
		const nextOrigin = originOf(url);
		const existing = this.entries.get(tabId);
		if (existing) {
			if (
				nextOrigin !== null &&
				nextOrigin === existing.origin &&
				this.byKey.has(existing.key)
			) {
				return false;
			}
			const prevKey = existing.key;
			this.entries.delete(tabId);
			this.seedFromOriginCache(tabId, url);
			const nextKey = this.entries.get(tabId)?.key ?? null;
			this.evictMemoryIfNeeded();
			return nextKey !== prevKey;
		}
		return this.seedFromOriginCache(tabId, url);
	}

	/** Renderer crashed: abort in-flight work and clear the stored icon. */
	onGone(tabId: number): boolean {
		this.bumpGeneration(tabId);
		const removed = this.entries.delete(tabId);
		if (removed) this.evictMemoryIfNeeded();
		return removed;
	}

	/** Tab closed or destroyed: abort in-flight work and drop per-tab state. */
	forget(tabId: number): void {
		const active = this.tabControllers.get(tabId);
		if (active) {
			this.tabControllers.delete(tabId);
			active.abort();
		}
		const removed = this.entries.delete(tabId);
		this.generation.delete(tabId);
		if (removed) this.evictMemoryIfNeeded();
	}

	/**
	 * Clear ALL cached favicons across memory, live tabs, negative cache, and
	 * disk (aligned with "Clear everything"). Returns true when any live tab's
	 * projected icon changed.
	 */
	clear(): boolean {
		const hadLiveEntries = this.entries.size > 0;
		for (const controller of this.tabControllers.values()) {
			controller.abort();
		}
		this.tabControllers.clear();
		for (const slot of this.inflightByUrl.values()) {
			slot.controller.abort();
		}
		this.inflightByUrl.clear();
		for (const tabId of this.generation.keys()) {
			this.generation.set(tabId, (this.generation.get(tabId) ?? 0) + 1);
		}
		this.entries.clear();
		this.byKey.clear();
		this.byContentHash.clear();
		this.bySourceUrl.clear();
		this.byOrigin.clear();
		this.negativeByUrl.clear();
		this.diskByOrigin.clear();
		this.diskDecodedBytes = 0;
		this.totalCachedBytes = 0;
		this.writeDiskNow();
		return hadLiveEntries;
	}

	/**
	 * Clear every favicon associated with `origin` across live tabs, memory
	 * caches, negative cache, and disk (aligned with "Forget this site").
	 * Returns true when any live tab's projected icon changed.
	 */
	clearOrigin(origin: string): boolean {
		const canonical = originOf(origin);
		if (canonical === null) return false;

		let liveChanged = false;
		for (const [tabId, entry] of [...this.entries.entries()]) {
			if (entry.origin === canonical) {
				this.bumpGeneration(tabId);
				this.entries.delete(tabId);
				liveChanged = true;
			}
		}

		const originKey = this.byOrigin.get(canonical);
		if (originKey) {
			this.byOrigin.delete(canonical);
			this.byKey.get(originKey)?.origins.delete(canonical);
		}

		const diskEntry = this.diskByOrigin.get(canonical);
		if (diskEntry) {
			this.diskByOrigin.delete(canonical);
			this.diskDecodedBytes = Math.max(
				0,
				this.diskDecodedBytes - diskEntry.bytes.byteLength,
			);
		}

		for (const [scopedKey, key] of [...this.bySourceUrl.entries()]) {
			if (
				sameOriginFromScopedKey(scopedKey) === canonical ||
				originOf(urlFromScopedKey(scopedKey)) === canonical
			) {
				this.bySourceUrl.delete(scopedKey);
				this.byKey.get(key)?.sourceUrls.delete(scopedKey);
			}
		}

		for (const scopedKey of [...this.negativeByUrl.keys()]) {
			if (
				sameOriginFromScopedKey(scopedKey) === canonical ||
				originOf(urlFromScopedKey(scopedKey)) === canonical
			) {
				this.negativeByUrl.delete(scopedKey);
			}
		}

		// Drop unpinned keys whose last owning origin was cleared (including
		// cross-origin CDN keys exclusively referenced by this origin).
		const pinned = this.pinnedKeySet();
		for (const [key, record] of [...this.byKey.entries()]) {
			record.origins.delete(canonical);
			if (!pinned.has(key) && record.origins.size === 0) {
				this.deleteKeyRecord(key);
			}
		}

		this.writeDiskNow();
		return liveChanged;
	}

	/**
	 * Synchronously read an origin's cached `lo-favicon://` URL from the hot
	 * origin cache or Tier 3 disk origin cache, with ZERO network access.
	 * Used by `web_search` / `web_fetch` header favicons for frame-1 hits.
	 */
	peekOriginUrl(rawUrlOrOrigin: string): string | null {
		const origin = originOf(rawUrlOrOrigin);
		if (origin === null) return null;
		const hotKey = this.byOrigin.get(origin);
		if (hotKey && this.touchKey(hotKey)) {
			return buildFaviconUrl(hotKey);
		}
		const diskRecord = this.diskByOrigin.get(origin);
		if (diskRecord) {
			const key = this.putSanitized(
				{ contentType: diskRecord.contentType, bytes: diskRecord.bytes },
				{ origin, persist: false },
			);
			return buildFaviconUrl(key);
		}
		return null;
	}

	/**
	 * Resolve an origin's `/favicon.ico` for a NON-TAB caller (e.g. `web_fetch`
	 * or `web_search` in the tool header) without touching any tab's entry,
	 * generation counter, or `tabControllers`.
	 *
	 * SECURITY: unlike tab fallback fetches (where the user already navigated a
	 * tab to `pageOrigin`, so same-origin localhost is intentional), a tool arg
	 * URL can point anywhere. This path ALWAYS applies cross-origin policy
	 * (`pageOrigin: null` to `faviconFetchPolicy`, `scopedUrlCacheKey`, and
	 * `fetchBytes`): HTTPS-only, default port, `isBlockedCrossOriginHost`, and
	 * per-hop resolved-IP DNS checks inside `makeFaviconFetch`. Plain `http:`
	 * origins may still hit `peekOriginUrl` from cache, never the network here.
	 */
	resolveOriginUrl(
		rawUrlOrOrigin: string,
		deps: FaviconOriginFetchDeps,
		callerSignal?: AbortSignal,
	): Promise<string | null> {
		const origin = originOf(rawUrlOrOrigin);
		if (origin === null || callerSignal?.aborted) {
			return Promise.resolve(null);
		}
		const cached = this.peekOriginUrl(origin);
		if (cached !== null) return Promise.resolve(cached);

		// Coalesce concurrent same-origin callers into one resolve loop so a
		// parallel batch naming the same origin never races duplicate requests.
		const existing = this.inflightOrigin.get(origin);
		if (existing) return existing;

		const run = (async (): Promise<string | null> => {
			const fallbackUrl = `${origin}/favicon.ico`;
			const policy = faviconFetchPolicy(fallbackUrl, null);
			if (!policy.ok) return null;

			const urlCacheKey = scopedUrlCacheKey(fallbackUrl, null, true);
			const cachedSourceKey = this.bySourceUrl.get(urlCacheKey);
			const cachedRecord = cachedSourceKey
				? this.touchKey(cachedSourceKey)
				: null;
			if (cachedRecord) {
				const key = this.putSanitized(
					{
						contentType: cachedRecord.contentType,
						bytes: cachedRecord.bytes,
					},
					{ origin, sourceUrlKey: urlCacheKey, persist: true },
				);
				return buildFaviconUrl(key);
			}
			if (this.isNegativelyCached(urlCacheKey)) return null;

			const controller = new AbortController();
			const onCallerAbort = (): void => controller.abort();
			if (callerSignal) {
				if (callerSignal.aborted) controller.abort();
				else {
					callerSignal.addEventListener("abort", onCallerAbort, {
						once: true,
					});
				}
			}
			try {
				const outcome = await this.fetchRemoteDeduped(
					fallbackUrl,
					urlCacheKey,
					null,
					controller.signal,
					deps,
				);
				if (outcome.status !== "ok" || controller.signal.aborted) {
					return null;
				}
				const key = this.putSanitized(outcome.favicon, {
					origin,
					sourceUrlKey: urlCacheKey,
					persist: true,
				});
				return buildFaviconUrl(key);
			} finally {
				callerSignal?.removeEventListener("abort", onCallerAbort);
			}
		})().finally(() => {
			if (this.inflightOrigin.get(origin) === run) {
				this.inflightOrigin.delete(origin);
			}
		});
		this.inflightOrigin.set(origin, run);
		return run;
	}

	/** Synchronously flush any pending debounced disk write (quit / host stop). */
	flush(): void {
		if (this.writeTimer !== null) {
			clearTimeout(this.writeTimer);
			this.writeTimer = null;
		}
		if (this.dirtyDisk) {
			this.writeDiskNow();
		}
	}

	/** Protocol handler lookup for `lo-favicon://<32-hex>/`. */
	resolveFavicon(key: string): SanitizedFavicon | null {
		if (typeof key !== "string" || !FAVICON_KEY_RE.test(key)) return null;
		const record = this.touchKey(key);
		if (!record) return null;
		return { contentType: record.contentType, bytes: record.bytes };
	}

	get(tabId: number): string | undefined {
		const entry = this.entries.get(tabId);
		if (!entry || !this.byKey.has(entry.key)) return undefined;
		return buildFaviconUrl(entry.key);
	}

	/** Spread-friendly projection helper: adds zero keys when absent. */
	viewFor(tabId: number): { favicon?: string } {
		const favicon = this.get(tabId);
		return favicon ? { favicon } : {};
	}
}
