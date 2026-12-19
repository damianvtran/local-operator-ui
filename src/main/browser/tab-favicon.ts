/**
 * Main-owned tab favicon validation, sanitization, and per-tab store.
 *
 * WHY THIS LIVES IN MAIN WITH ZERO ELECTRON IMPORTS:
 * - The renderer must never fetch remote favicon URLs directly (that would
 *   relax CSP, leak credentials/cookies, or let untrusted pages probe local
 *   networks via renderer requests).
 * - Main fetches strictly same-origin HTTP(S) icons with `credentials: "omit"`
 *   and `redirect: "error"`, sniffs magic bytes and dimensions before decoding,
 *   rasterizes/scales to <=32x32 PNG via Electron's `nativeImage`, and projects
 *   only the sanitized `data:image/png;base64,...` string over `chromeState()`.
 * - Keeping the parser, sanitizer, and store pure TypeScript (zero Electron
 *   imports) lets esbuild contract tests exercise every security invariant
 *   without booting Electron.
 */

export const MAX_FAVICON_CANDIDATES = 16;
export const MAX_FAVICON_ATTEMPTS = 3;
export const MAX_FAVICON_URL_CHARS = 2048;
export const MAX_FAVICON_DATA_URL_CHARS = 262_144;
export const MAX_FAVICON_INPUT_BYTES = 131_072;
export const MAX_FAVICON_DIMENSION = 512;
export const TARGET_FAVICON_SIZE = 32;
export const MAX_FAVICON_OUTPUT_BYTES = 8_192;
export const MAX_ICO_ENTRIES = 64;
export const MAX_ICO_DIMENSION = 256;

const DATA_FAVICON_RE =
	/^data:image\/(png|jpeg|jpg|x-icon|vnd\.microsoft\.icon|ico);base64,([A-Za-z0-9+/]+={0,2})$/i;
const SVG_PATH_RE = /\.svgz?$/i;

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export type FaviconCandidate =
	| { kind: "data"; sourceUrl: string; bytes: Uint8Array }
	| { kind: "remote"; sourceUrl: string; origin: string };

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
	fetchBytes: (url: string, signal: AbortSignal) => Promise<Uint8Array | null>;
	decodeBuffer: (bytes: Uint8Array) => DecodedFaviconImage;
	decodeBitmap?: (
		bgra: Uint8Array,
		size: ImageDimensions,
	) => DecodedFaviconImage;
	isLive: () => boolean;
	currentUrl: () => string;
	onChange: () => void;
}

interface TabFaviconEntry {
	dataUrl: string;
	origin: string;
	sourceUrl: string;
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

/**
 * Filter and rank untrusted `page-favicon-updated` entries in listed order.
 *
 * Accepts only strict base64 raster `data:` URLs (never SVG) and strictly
 * same-origin HTTP(S) URLs without embedded credentials or `.svg` paths.
 */
export function selectFaviconCandidates(
	favicons: unknown,
	pageUrl: string,
): FaviconCandidate[] {
	if (!Array.isArray(favicons) || favicons.length === 0) return [];
	const pageOrigin = originOf(pageUrl);
	const limit = Math.min(favicons.length, MAX_FAVICON_CANDIDATES);
	const candidates: FaviconCandidate[] = [];
	const seen = new Set<string>();

	for (let i = 0; i < limit; i++) {
		const raw = favicons[i];
		if (typeof raw !== "string" || raw.length === 0) continue;

		if (raw.slice(0, 5).toLowerCase() === "data:") {
			if (raw.length > MAX_FAVICON_DATA_URL_CHARS) continue;
			const match = DATA_FAVICON_RE.exec(raw);
			if (!match) continue;
			const payload = match[2];
			if (payload.length % 4 === 1) continue;
			// Reject before allocating when base64 length alone exceeds the byte cap.
			if (Math.floor((payload.length * 3) / 4) - 2 > MAX_FAVICON_INPUT_BYTES) {
				continue;
			}
			if (seen.has(raw)) continue;
			const decoded = Buffer.from(payload, "base64");
			if (
				decoded.byteLength === 0 ||
				decoded.byteLength > MAX_FAVICON_INPUT_BYTES
			) {
				continue;
			}
			seen.add(raw);
			candidates.push({
				kind: "data",
				sourceUrl: "data:",
				bytes: new Uint8Array(
					decoded.buffer,
					decoded.byteOffset,
					decoded.byteLength,
				),
			});
			continue;
		}

		if (pageOrigin === null) continue;
		if (raw.length > MAX_FAVICON_URL_CHARS) continue;

		let parsed: URL;
		try {
			parsed = new URL(raw);
		} catch {
			continue;
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
		if (parsed.username !== "" || parsed.password !== "") continue;
		if (parsed.origin !== pageOrigin) continue;
		if (SVG_PATH_RE.test(parsed.pathname)) continue;
		if (seen.has(parsed.href)) continue;

		seen.add(parsed.href);
		candidates.push({
			kind: "remote",
			sourceUrl: parsed.href,
			origin: pageOrigin,
		});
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
	// Chunk type at 12..15 must be "IHDR".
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
		// Start of scan or end of image reached before any frame header.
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

/**
 * Extract the best supported image payload from an ICO container.
 *
 * Bounds-checks EVERY directory entry before selecting anything, then prefers
 * the largest embedded PNG (<=256px) and falls back to the largest standard
 * uncompressed 32bpp BI_RGB DIB entry flipped to top-down BGRA.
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
		if (bitCount !== 32 || compression !== 0 || clrUsed !== 0) continue;
		if (dibWidth < 1 || dibWidth > MAX_ICO_DIMENSION) continue;
		if (dibHeight <= 0 || dibHeight % 2 !== 0) continue;
		const actualHeight = dibHeight / 2;
		if (actualHeight < 1 || actualHeight > MAX_ICO_DIMENSION) continue;

		const rowStride = dibWidth * 4;
		const pixelBytes = rowStride * actualHeight;
		if (40 + pixelBytes > entry.size) continue;

		const score =
			Math.max(dibWidth, actualHeight) * 1000 + dibWidth * actualHeight;
		if (score <= bestBitmapScore) continue;

		const bgra = new Uint8Array(pixelBytes);
		const pixelStart = entry.offset + 40;
		let hasNonZeroAlpha = false;
		for (let y = 0; y < actualHeight; y++) {
			const srcRow = pixelStart + (actualHeight - 1 - y) * rowStride;
			const dstRow = y * rowStride;
			bgra.set(bytes.subarray(srcRow, srcRow + rowStride), dstRow);
			if (!hasNonZeroAlpha) {
				for (let x = 3; x < rowStride; x += 4) {
					if (bgra[dstRow + x] !== 0) {
						hasNonZeroAlpha = true;
						break;
					}
				}
			}
		}

		// Legacy 32bpp ICOs sometimes leave all alpha bytes at 0 and rely on the
		// 1bpp AND mask immediately after the XOR bitmap.
		const andRowStride = Math.ceil(dibWidth / 32) * 4;
		const andBytes = andRowStride * actualHeight;
		if (!hasNonZeroAlpha && 40 + pixelBytes + andBytes <= entry.size) {
			const andStart = pixelStart + pixelBytes;
			for (let y = 0; y < actualHeight; y++) {
				const srcAndRow = andStart + (actualHeight - 1 - y) * andRowStride;
				const dstRow = y * rowStride;
				for (let x = 0; x < dibWidth; x++) {
					const maskByte = bytes[srcAndRow + (x >> 3)];
					const transparent = ((maskByte >> (7 - (x & 7))) & 1) === 1;
					bgra[dstRow + x * 4 + 3] = transparent ? 0x00 : 0xff;
				}
			}
		}

		// Electron's `nativeImage.createFromBitmap` expects premultiplied BGRA
		// pixels, whereas 32bpp ICO DIBs store straight (unpremultiplied) alpha.
		for (let dst = 0; dst < pixelBytes; dst += 4) {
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

/**
 * Validate, decode, downscale to <=targetSize, and re-encode untrusted image
 * bytes into a small safe `data:image/png;base64,...` string.
 */
export function sanitizeFaviconToDataUrl(
	bytes: Uint8Array,
	deps: SanitizeFaviconDeps,
): string | null {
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
	if (looksLikeMarkup(bytes)) return null;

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

		const encoded = Buffer.from(
			png.buffer,
			png.byteOffset,
			png.byteLength,
		).toString("base64");
		return `data:image/png;base64,${encoded}`;
	} catch {
		return null;
	}
}

/**
 * Per-tab sanitized favicon state with its own monotonic generation counter.
 *
 * WHY NOT `registry.epoch`: `did-navigate-in-page` bumps `registry.epoch` so
 * DOM refs invalidate on SPA route changes, whereas a tab's favicon belongs to
 * the document/origin and must survive in-page navigations.
 */
export class TabFaviconStore {
	private readonly entries = new Map<number, TabFaviconEntry>();
	private readonly generation = new Map<number, number>();
	private readonly inflight = new Map<number, AbortController>();

	private bumpGeneration(tabId: number): number {
		const active = this.inflight.get(tabId);
		if (active) {
			this.inflight.delete(tabId);
			active.abort();
		}
		const next = (this.generation.get(tabId) ?? 0) + 1;
		this.generation.set(tabId, next);
		return next;
	}

	/** Handle `page-favicon-updated` for a live tab. Never rejects. */
	async handleUrls(
		tabId: number,
		favicons: unknown,
		pageUrl: string,
		deps: TabFaviconHandleDeps,
	): Promise<void> {
		const capturedGen = this.bumpGeneration(tabId);
		const candidates = selectFaviconCandidates(favicons, pageUrl);
		if (candidates.length === 0) return;

		const pageOrigin = originOf(pageUrl);
		const existing = this.entries.get(tabId);
		const first = candidates[0];
		if (
			first.kind === "remote" &&
			existing &&
			existing.sourceUrl === first.sourceUrl &&
			existing.origin === first.origin
		) {
			return;
		}

		const controller = new AbortController();
		this.inflight.set(tabId, controller);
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
				let bytes: Uint8Array | null = null;
				if (candidate.kind === "data") {
					bytes = candidate.bytes;
				} else {
					if (originOf(deps.currentUrl()) !== candidate.origin) return;
					try {
						bytes = await deps.fetchBytes(
							candidate.sourceUrl,
							controller.signal,
						);
					} catch {
						bytes = null;
					}
					if (
						controller.signal.aborted ||
						this.generation.get(tabId) !== capturedGen ||
						!deps.isLive()
					) {
						return;
					}
					if (originOf(deps.currentUrl()) !== candidate.origin) return;
				}

				if (!bytes) continue;
				const dataUrl = sanitizeFaviconToDataUrl(bytes, {
					decodeBuffer: deps.decodeBuffer,
					decodeBitmap: deps.decodeBitmap,
				});
				if (!dataUrl) continue;

				if (
					controller.signal.aborted ||
					this.generation.get(tabId) !== capturedGen ||
					!deps.isLive()
				) {
					return;
				}
				if (
					candidate.kind === "remote" &&
					originOf(deps.currentUrl()) !== candidate.origin
				) {
					return;
				}

				const prev = this.entries.get(tabId);
				this.entries.set(tabId, {
					dataUrl,
					origin: pageOrigin ?? "",
					sourceUrl: candidate.kind === "remote" ? candidate.sourceUrl : "",
				});
				if (prev?.dataUrl !== dataUrl) {
					deps.onChange();
				}
				return;
			}
		} catch {
			// Never let an unexpected fetch/decode/live-check error become an
			// unhandled rejection on the main event loop.
		} finally {
			if (this.inflight.get(tabId) === controller) {
				this.inflight.delete(tabId);
			}
		}
	}

	/**
	 * Top-level navigation committed: always abort any in-flight icon fetch, and
	 * clear the stored icon whenever the tab moved to a different (or non-HTTP)
	 * origin. Returns true when a stored entry was removed.
	 */
	onNavigate(tabId: number, url: string): boolean {
		this.bumpGeneration(tabId);
		const existing = this.entries.get(tabId);
		if (!existing) return false;
		const nextOrigin = originOf(url);
		if (nextOrigin === null || nextOrigin !== existing.origin) {
			this.entries.delete(tabId);
			return true;
		}
		return false;
	}

	/** Renderer crashed: abort in-flight work and clear the stored icon. */
	onGone(tabId: number): boolean {
		this.bumpGeneration(tabId);
		return this.entries.delete(tabId);
	}

	/** Tab closed or destroyed: abort in-flight work and drop all per-tab state. */
	forget(tabId: number): void {
		const active = this.inflight.get(tabId);
		if (active) {
			this.inflight.delete(tabId);
			active.abort();
		}
		this.entries.delete(tabId);
		this.generation.delete(tabId);
	}

	get(tabId: number): string | undefined {
		return this.entries.get(tabId)?.dataUrl;
	}

	/** Spread-friendly projection helper: adds zero keys when absent. */
	viewFor(tabId: number): { favicon?: string } {
		const favicon = this.entries.get(tabId)?.dataUrl;
		return favicon ? { favicon } : {};
	}
}
