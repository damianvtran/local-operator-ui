import { type NativeImage, type Session, nativeImage } from "electron";
import {
	type DecodedFaviconImage,
	type ImageDimensions,
	MAX_FAVICON_INPUT_BYTES,
} from "./tab-favicon";

const FAVICON_FETCH_TIMEOUT_MS = 3000;
const DIGITS_RE = /^\d+$/;

function wrapNativeImage(image: NativeImage): DecodedFaviconImage {
	return {
		isEmpty: () => image.isEmpty(),
		getSize: () => image.getSize(),
		resize: (options) => wrapNativeImage(image.resize(options)),
		toPNG: () => image.toPNG(),
	};
}

/**
 * Bound-and-isolated favicon fetcher backed by the browser's Electron Session.
 *
 * - `credentials: "omit"` avoids attaching cookies or auth headers.
 * - `redirect: "error"` prevents cross-origin redirect bounces after our
 *   same-origin URL check.
 * - `bypassCustomProtocolHandlers: true` ensures only real HTTP(S) network
 *   responses are read.
 * - Streams chunks under a strict byte ceiling so a hostile server cannot force
 *   an unbounded allocation.
 */
export function makeFaviconFetch(
	session: Pick<Session, "fetch">,
	options?: { timeoutMs?: number; maxInputBytes?: number },
): (url: string, signal: AbortSignal) => Promise<Uint8Array | null> {
	const timeoutMs = options?.timeoutMs ?? FAVICON_FETCH_TIMEOUT_MS;
	const maxInputBytes = options?.maxInputBytes ?? MAX_FAVICON_INPUT_BYTES;

	return async (url, signal) => {
		if (signal.aborted) return null;
		const local = new AbortController();
		const onAbort = (): void => local.abort();
		signal.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => local.abort(), timeoutMs);

		try {
			const response = await session.fetch(url, {
				method: "GET",
				credentials: "omit",
				redirect: "error",
				cache: "force-cache",
				bypassCustomProtocolHandlers: true,
				signal: local.signal,
				headers: {
					Accept:
						"image/png,image/jpeg,image/x-icon,image/vnd.microsoft.icon;q=0.9,*/*;q=0.1",
				},
			});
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
		} catch {
			return null;
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
		}
	};
}

/** Electron `nativeImage` decoder adapter for `sanitizeFaviconToDataUrl`. */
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
