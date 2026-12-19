import { lookup } from "node:dns/promises";
import {
	net,
	type ClientRequestConstructorOptions,
	type NativeImage,
	type Session,
	nativeImage,
} from "electron";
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
const FAVICON_ACCEPT_HEADER =
	"image/png,image/jpeg,image/x-icon,image/vnd.microsoft.icon,image/webp,image/gif,image/svg+xml;q=0.9,*/*;q=0.1";

function wrapNativeImage(image: NativeImage): DecodedFaviconImage {
	return {
		isEmpty: () => image.isEmpty(),
		getSize: () => image.getSize(),
		resize: (options) => wrapNativeImage(image.resize(options)),
		toPNG: () => image.toPNG(),
	};
}

export interface FaviconClientResponse {
	statusCode: number;
	headers: Record<string, string | string[] | undefined>;
	on(event: "data", listener: (chunk: Buffer | Uint8Array) => void): unknown;
	on(event: "end", listener: () => void): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
	on(event: "aborted", listener: () => void): unknown;
}

export interface FaviconClientRequest {
	setHeader(name: string, value: string): void;
	on(
		event: "redirect",
		listener: (
			statusCode: number,
			method: string,
			redirectUrl: string,
			responseHeaders: Record<string, string[]>,
		) => void,
	): unknown;
	on(
		event: "response",
		listener: (response: FaviconClientResponse) => void,
	): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
	on(event: "abort", listener: () => void): unknown;
	abort(): void;
	end(): void;
}

export type FaviconRequestFactory = (
	options: ClientRequestConstructorOptions,
) => FaviconClientRequest;

export interface MakeFaviconFetchOptions {
	timeoutMs?: number;
	maxInputBytes?: number;
	maxRedirects?: number;
	dnsLookup?: (hostname: string) => Promise<ReadonlyArray<{ address: string }>>;
	requestFactory?: FaviconRequestFactory;
}

type HopOutcome =
	| { kind: "redirect"; redirectUrl: string }
	| { kind: "body"; bytes: Uint8Array };

function raceWithAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T | null> {
	if (signal.aborted) return Promise.resolve(null);
	return new Promise<T | null>((resolve, reject) => {
		const onAbort = (): void => {
			resolve(null);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				if (signal.aborted) {
					resolve(null);
				} else {
					reject(error);
				}
			},
		);
	});
}

function fetchSingleHop(
	currentUrl: string,
	browserSession: Session,
	maxInputBytes: number,
	signal: AbortSignal,
	requestFactory: FaviconRequestFactory,
): Promise<HopOutcome | null> {
	if (signal.aborted) return Promise.resolve(null);

	return new Promise<HopOutcome | null>((resolve) => {
		let settled = false;
		let req: FaviconClientRequest;

		const finish = (outcome: HopOutcome | null): void => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onAbort);
			resolve(outcome);
		};

		const safeAbort = (): void => {
			try {
				req.abort();
			} catch {
				// Ignore double-abort on already closed requests.
			}
		};

		const onAbort = (): void => {
			finish(null);
			safeAbort();
		};

		try {
			req = requestFactory({
				method: "GET",
				url: currentUrl,
				session: browserSession,
				redirect: "manual",
				credentials: "omit",
				useSessionCookies: false,
				cache: "force-cache",
				bypassCustomProtocolHandlers: true,
			});
		} catch {
			finish(null);
			return;
		}

		signal.addEventListener("abort", onAbort, { once: true });

		// Always keep an error listener attached even after settling so an
		// abort-induced error emitted by Electron's `net.request` after
		// cancelling a manual redirect never becomes an uncaught event.
		// NOTE: Do NOT settle on `req.on("close")` — in Electron 45, `ClientRequest`
		// extends Node's Writable stream and emits `finish` + `close` as soon as
		// `req.end()` flushes the empty GET body, BEFORE `redirect` or `response`
		// ever arrives from the network.
		req.on("error", () => {
			finish(null);
		});
		req.on("abort", () => {
			finish(null);
		});

		req.on("redirect", (_statusCode, _method, redirectUrl) => {
			if (settled) return;
			const trimmed = typeof redirectUrl === "string" ? redirectUrl.trim() : "";
			if (!trimmed) {
				finish(null);
				safeAbort();
				return;
			}
			// NEVER call `req.followRedirect()`: capture the target URL and
			// abort this hop so the outer loop re-runs `faviconFetchPolicy` and
			// cross-origin DNS checks before issuing the next hop.
			finish({ kind: "redirect", redirectUrl: trimmed });
			safeAbort();
		});

		req.on("response", (response) => {
			if (settled) return;
			if (response.statusCode !== 200) {
				finish(null);
				safeAbort();
				return;
			}
			const rawLength = response.headers["content-length"];
			const contentLength = (
				Array.isArray(rawLength) ? rawLength[0] : rawLength
			)?.trim();
			if (
				contentLength &&
				DIGITS_RE.test(contentLength) &&
				Number(contentLength) > maxInputBytes
			) {
				finish(null);
				safeAbort();
				return;
			}

			const chunks: Uint8Array[] = [];
			let total = 0;

			// Per Electron IncomingMessage contract, register `end` before `data`.
			response.on("end", () => {
				if (settled) return;
				if (signal.aborted || total === 0) {
					finish(null);
					return;
				}
				const result = new Uint8Array(total);
				let offset = 0;
				for (const chunk of chunks) {
					result.set(chunk, offset);
					offset += chunk.byteLength;
				}
				finish({ kind: "body", bytes: result });
			});
			response.on("error", () => {
				finish(null);
			});
			response.on("aborted", () => {
				finish(null);
			});
			response.on("data", (chunk) => {
				if (settled) return;
				if (signal.aborted) {
					finish(null);
					safeAbort();
					return;
				}
				if (!chunk || chunk.byteLength === 0) return;
				total += chunk.byteLength;
				if (total > maxInputBytes) {
					finish(null);
					safeAbort();
					return;
				}
				chunks.push(
					new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
				);
			});
		});

		try {
			req.setHeader("Accept", FAVICON_ACCEPT_HEADER);
			req.end();
		} catch {
			finish(null);
			safeAbort();
		}
	});
}

/**
 * Bound-and-isolated favicon fetcher backed by Electron's `net.request`.
 *
 * WHY `net.request` INSTEAD OF `session.fetch`:
 * - In Electron 45, `session.fetch(..., { redirect: "manual" })` rejects with
 *   `Error: Redirect was cancelled` on any 3xx status instead of returning an
 *   opaque-redirect response, breaking sites that redirect `/favicon.ico` or
 *   CDN icon URLs. `net.request` with `redirect: "manual"` emits the `redirect`
 *   event with the target URL so we can abort the hop and re-validate every
 *   hop under `faviconFetchPolicy` + cross-origin DNS checks.
 * - `credentials: "omit"` and `useSessionCookies: false` prevent attaching
 *   browser session cookies or HTTP auth headers.
 * - Once any hop leaves `pageOrigin`, cross-origin enforcement stays sticky for
 *   all subsequent hops so a remote server cannot bounce back to a same-origin
 *   private host or downgrade to HTTP.
 * - Races cross-origin DNS lookups against the shared 3s timeout / abort signal
 *   and streams response chunks under a strict byte ceiling.
 */
export function makeFaviconFetch(
	browserSession: Session,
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
	const requestFactory: FaviconRequestFactory =
		options?.requestFactory ?? ((reqOpts) => net.request(reqOpts));

	return async (url, signal, pageOrigin = null) => {
		if (signal.aborted) return null;
		const local = new AbortController();
		const onAbort = (): void => local.abort();
		signal.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => local.abort(), timeoutMs);

		try {
			let currentUrl = url;
			let effectivePageOrigin: string | null = pageOrigin;
			for (let hop = 0; hop <= maxRedirects; hop++) {
				if (local.signal.aborted) return null;
				const policy = faviconFetchPolicy(currentUrl, effectivePageOrigin);
				if (!policy.ok) return null;

				if (policy.crossOrigin) {
					// Keep cross-origin enforcement sticky across remaining hops so a
					// cross-origin server cannot redirect back to a private same-origin
					// host or downgrade to HTTP.
					effectivePageOrigin = null;
					let hostname: string;
					try {
						hostname = new URL(currentUrl).hostname;
					} catch {
						return null;
					}
					if (!isIpLiteralHost(hostname)) {
						let addresses: ReadonlyArray<{ address: string }> | null;
						try {
							addresses = await raceWithAbort(
								dnsLookup(hostname),
								local.signal,
							);
						} catch {
							return null;
						}
						if (local.signal.aborted || addresses === null) return null;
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

				const hopOutcome = await fetchSingleHop(
					currentUrl,
					browserSession,
					maxInputBytes,
					local.signal,
					requestFactory,
				);
				if (!hopOutcome) return null;
				if (hopOutcome.kind === "body") {
					return hopOutcome.bytes;
				}
				if (hop >= maxRedirects) return null;
				try {
					currentUrl = new URL(hopOutcome.redirectUrl, currentUrl).href;
				} catch {
					return null;
				}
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
