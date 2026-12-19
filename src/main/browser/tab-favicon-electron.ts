import { lookup } from "node:dns/promises";
import { type NativeImage, type Session, nativeImage } from "electron";
import {
	type DecodedFaviconImage,
	type ImageDimensions,
	MAX_FAVICON_INPUT_BYTES,
	MAX_FAVICON_REDIRECTS,
	faviconFetchPolicy,
	isBlockedResolvedIp,
	isIpLiteralHost,
} from "./tab-favicon";

const FAVICON_FETCH_TIMEOUT_MS = 3000;
const DIGITS_RE = /^\d+$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function wrapNativeImage(image: NativeImage): DecodedFaviconImage {
	return {
		isEmpty: () => image.isEmpty(),
		getSize: () => image.getSize(),
		resize: (options) => wrapNativeImage(image.resize(options)),
		toPNG: () => image.toPNG(),
	};
}

export interface MakeFaviconFetchOptions {
	timeoutMs?: number;
	maxInputBytes?: number;
	maxRedirects?: number;
	dnsLookup?: (hostname: string) => Promise<ReadonlyArray<{ address: string }>>;
}

/**
 * Bound-and-isolated favicon fetcher backed by the browser's Electron Session.
 *
 * - `credentials: "omit"` avoids attaching cookies or auth headers.
 * - `redirect: "manual"` with up to `MAX_FAVICON_REDIRECTS` (3) hops re-validates
 *   `faviconFetchPolicy` and cross-origin DNS resolution on EVERY hop so an
 *   attacker cannot bounce a public CDN icon onto localhost, a LAN address, or
 *   cloud metadata endpoints.
 * - `bypassCustomProtocolHandlers: true` ensures only real HTTP(S) network
 *   responses are read.
 * - Streams chunks under a strict byte ceiling across a single 3s total timeout.
 */
export function makeFaviconFetch(
	session: Pick<Session, "fetch">,
	options?: MakeFaviconFetchOptions,
): (
	url: string,
	signal: AbortSignal,
	pageOrigin?: string | null,
) => Promise<Uint8Array | null> {
	const timeoutMs = options?.timeoutMs ?? FAVICON_FETCH_TIMEOUT_MS;
	const maxInputBytes = options?.maxInputBytes ?? MAX_FAVICON_INPUT_BYTES;
	const maxRedirects = options?.maxRedirects ?? MAX_FAVICON_REDIRECTS;
	const dnsLookup =
		options?.dnsLookup ??
		((hostname: string) => lookup(hostname, { all: true }));

	return async (url, signal, pageOrigin = null) => {
		if (signal.aborted) return null;
		const local = new AbortController();
		const onAbort = (): void => local.abort();
		signal.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => local.abort(), timeoutMs);

		try {
			let currentUrl = url;
			for (let hop = 0; hop <= maxRedirects; hop++) {
				if (local.signal.aborted) return null;
				const policy = faviconFetchPolicy(currentUrl, pageOrigin);
				if (!policy.ok) return null;

				if (policy.crossOrigin) {
					let hostname: string;
					try {
						hostname = new URL(currentUrl).hostname;
					} catch {
						return null;
					}
					if (!isIpLiteralHost(hostname)) {
						let addresses: ReadonlyArray<{ address: string }>;
						try {
							addresses = await dnsLookup(hostname);
						} catch {
							return null;
						}
						if (local.signal.aborted) return null;
						if (!Array.isArray(addresses) || addresses.length === 0) {
							return null;
						}
						for (const entry of addresses) {
							if (
								!entry ||
								typeof entry.address !== "string" ||
								isBlockedResolvedIp(entry.address)
							) {
								return null;
							}
						}
					}
				}

				const response = await session.fetch(currentUrl, {
					method: "GET",
					credentials: "omit",
					redirect: "manual",
					cache: "force-cache",
					bypassCustomProtocolHandlers: true,
					signal: local.signal,
					headers: {
						Accept:
							"image/png,image/jpeg,image/x-icon,image/vnd.microsoft.icon,image/webp,image/gif,image/svg+xml;q=0.9,*/*;q=0.1",
					},
				});

				if (REDIRECT_STATUSES.has(response.status)) {
					void response.body?.cancel().catch(() => {});
					if (hop >= maxRedirects) return null;
					const location = response.headers.get("location")?.trim();
					if (!location) return null;
					try {
						currentUrl = new URL(location, currentUrl).href;
					} catch {
						return null;
					}
					continue;
				}

				if (!response.ok || response.status !== 200) {
					void response.body?.cancel().catch(() => {});
					return null;
				}
				const contentLength = response.headers.get("content-length")?.trim();
				if (
					contentLength &&
					DIGITS_RE.test(contentLength) &&
					Number(contentLength) > maxInputBytes
				) {
					void response.body?.cancel().catch(() => {});
					return null;
				}
				const reader = response.body?.getReader();
				if (!reader) return null;

				const chunks: Uint8Array[] = [];
				let total = 0;
				try {
					for (;;) {
						if (local.signal.aborted) {
							await reader.cancel().catch(() => {});
							return null;
						}
						const { done, value } = await reader.read();
						if (done) break;
						if (!value || value.byteLength === 0) continue;
						total += value.byteLength;
						if (total > maxInputBytes) {
							await reader.cancel().catch(() => {});
							return null;
						}
						chunks.push(value);
					}
				} catch {
					await reader.cancel().catch(() => {});
					return null;
				}

				if (total === 0) return null;
				const result = new Uint8Array(total);
				let offset = 0;
				for (const chunk of chunks) {
					result.set(chunk, offset);
					offset += chunk.byteLength;
				}
				return result;
			}
			return null;
		} catch {
			return null;
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
		}
	};
}

/** Electron `nativeImage` decoder adapter for `sanitizeFavicon`. */
export function makeNativeImageDecoder(): {
	decodeBuffer: (bytes: Uint8Array) => DecodedFaviconImage;
	decodeBitmap: (
		bgra: Uint8Array,
		size: ImageDimensions,
	) => DecodedFaviconImage;
} {
	return {
		decodeBuffer: (bytes) =>
			wrapNativeImage(
				nativeImage.createFromBuffer(
					Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
				),
			),
		decodeBitmap: (bgra, size) =>
			wrapNativeImage(
				nativeImage.createFromBitmap(
					Buffer.from(bgra.buffer, bgra.byteOffset, bgra.byteLength),
					size,
				),
			),
	};
}
