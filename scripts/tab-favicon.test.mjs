/**
 * Unit tests for main-owned tab favicon URL contract, `lo-favicon://` protocol
 * handler, SSRF policy, redirect + DNS checks, binary/SVG sniffing and
 * sanitization, and 3-tier `TabFaviconStore` caching & persistence.
 *
 * Pure TypeScript + mocked Electron protocol/session bundled via esbuild —
 * zero Electron launch required.
 */

import assert from "node:assert/strict";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { build } from "esbuild";

const ELECTRON_SPECIFIER_RE = /^electron$/;
const ANY_PATH_RE = /.*/;
const LO_FAVICON_URL_RE = /^lo-favicon:\/\/[0-9a-f]{32}\/$/;

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/shared/favicon-url";',
			'export * from "./src/main/browser/tab-favicon";',
			'export { FAVICON_SCHEME_ENTRY, FAVICON_SVG_CSP, handleFaviconProtocolRequest, installFaviconProtocol } from "./src/main/favicon-protocol";',
			'export { makeFaviconFetch } from "./src/main/browser/tab-favicon-electron";',
		].join("\n"),
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	plugins: [
		{
			name: "mock-electron",
			setup(b) {
				b.onResolve({ filter: ELECTRON_SPECIFIER_RE }, () => ({
					path: "electron",
					namespace: "mock-electron",
				}));
				b.onLoad({ filter: ANY_PATH_RE, namespace: "mock-electron" }, () => ({
					contents: [
						"export const protocol = { handle: () => {}, registerSchemesAsPrivileged: () => {} };",
						"export const nativeImage = { createFromBuffer: () => { throw new Error('unused'); }, createFromBitmap: () => { throw new Error('unused'); } };",
						"export const net = { request: () => { throw new Error('unused'); } };",
					].join("\n"),
					loader: "js",
				}));
			},
		},
	],
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const {
	FAVICON_MEMORY_MAX_BYTES,
	FAVICON_MEMORY_MAX_UNPINNED,
	FAVICON_NEGATIVE_TTL_MS,
	FAVICON_SCHEME,
	FAVICON_SCHEME_ENTRY,
	FAVICON_SVG_CSP,
	MAX_FAVICON_CANDIDATES,
	MAX_FAVICON_DATA_URL_CHARS,
	MAX_FAVICON_DIRECT_RASTER_BYTES,
	MAX_FAVICON_INPUT_BYTES,
	MAX_FAVICON_OUTPUT_BYTES,
	MAX_FAVICON_SVG_INPUT_BYTES,
	MAX_FAVICON_SVG_OUTPUT_BYTES,
	MAX_INLINE_FAVICON_DATA_URL_CHARS,
	TabFaviconStore,
	buildFaviconUrl,
	extractIcoImage,
	faviconFetchPolicy,
	handleFaviconProtocolRequest,
	isBlockedCrossOriginHost,
	isCloudMetadataIp,
	isSafeFaviconSrc,
	makeFaviconFetch,
	originOf,
	parseFaviconUrl,
	parseGifDimensions,
	parseJpegDimensions,
	parsePngDimensions,
	parseWebpDimensions,
	sanitizeFavicon,
	sanitizeFaviconToDataUrl,
	sanitizeSvgFavicon,
	selectFaviconCandidate,
	selectFaviconCandidates,
} = mod;

/* ---- synthetic binary builders ------------------------------------------- */

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(bytes) {
	let c = 0xffffffff;
	for (let i = 0; i < bytes.length; i++) {
		c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
	const typeBytes = Buffer.from(type, "ascii");
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	typeBytes.copy(out, 4);
	data.copy(out, 8);
	const crcBuf = Buffer.concat([typeBytes, data]);
	out.writeUInt32BE(crc32(crcBuf), 8 + data.length);
	return out;
}

/** Build a real valid RGBA PNG of the given dimensions. */
function makePng(width, height, rgba = [45, 114, 210, 255]) {
	const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const rowLen = 1 + width * 4;
	const raw = Buffer.alloc(rowLen * height);
	for (let y = 0; y < height; y++) {
		const row = y * rowLen;
		raw[row] = 0;
		for (let x = 0; x < width; x++) {
			raw[row + 1 + x * 4] = rgba[0];
			raw[row + 2 + x * 4] = rgba[1];
			raw[row + 3 + x * 4] = rgba[2];
			raw[row + 4 + x * 4] = rgba[3];
		}
	}
	return new Uint8Array(
		Buffer.concat([
			sig,
			pngChunk("IHDR", ihdr),
			pngChunk("IDAT", deflateSync(raw)),
			pngChunk("IEND", Buffer.alloc(0)),
		]),
	);
}

function makePngHeader(width, height) {
	const buf = Buffer.alloc(24);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
	buf.writeUInt32BE(13, 8);
	buf.write("IHDR", 12, "ascii");
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	return new Uint8Array(buf);
}

function makeJpeg(width, height, sofMarker = 0xc0) {
	const buf = Buffer.from([
		0xff,
		0xd8,
		0xff,
		0xe0,
		0x00,
		0x04,
		0x00,
		0x00,
		0xff,
		sofMarker,
		0x00,
		0x0b,
		0x08,
		(height >> 8) & 0xff,
		height & 0xff,
		(width >> 8) & 0xff,
		width & 0xff,
		0x01,
		0x01,
		0x11,
		0x00,
		0xff,
		0xd9,
	]);
	return new Uint8Array(buf);
}

function makeGif(width, height, version = "89a") {
	const buf = Buffer.alloc(14);
	buf.write(`GIF${version}`, 0, "ascii");
	buf.writeUInt16LE(width, 6);
	buf.writeUInt16LE(height, 8);
	buf[13] = 0x3b;
	return new Uint8Array(buf);
}

function makeWebpVp8(width, height) {
	const buf = Buffer.alloc(30);
	buf.write("RIFF", 0, "ascii");
	buf.writeUInt32LE(22, 4);
	buf.write("WEBP", 8, "ascii");
	buf.write("VP8 ", 12, "ascii");
	buf.writeUInt32LE(10, 16);
	buf[20] = 0x00; // keyframe
	buf[23] = 0x9d;
	buf[24] = 0x01;
	buf[25] = 0x2a;
	buf.writeUInt16LE(width & 0x3fff, 26);
	buf.writeUInt16LE(height & 0x3fff, 28);
	return new Uint8Array(buf);
}

function makeWebpVp8L(width, height) {
	const buf = Buffer.alloc(25);
	buf.write("RIFF", 0, "ascii");
	buf.writeUInt32LE(17, 4);
	buf.write("WEBP", 8, "ascii");
	buf.write("VP8L", 12, "ascii");
	buf.writeUInt32LE(5, 16);
	buf[20] = 0x2f;
	const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
	buf.writeUInt32LE(bits >>> 0, 21);
	return new Uint8Array(buf);
}

function makeWebpVp8X(width, height, flags = 0x00) {
	const buf = Buffer.alloc(30);
	buf.write("RIFF", 0, "ascii");
	buf.writeUInt32LE(22, 4);
	buf.write("WEBP", 8, "ascii");
	buf.write("VP8X", 12, "ascii");
	buf.writeUInt32LE(10, 16);
	buf[20] = flags;
	const w = width - 1;
	const h = height - 1;
	buf[24] = w & 0xff;
	buf[25] = (w >> 8) & 0xff;
	buf[26] = (w >> 16) & 0xff;
	buf[27] = h & 0xff;
	buf[28] = (h >> 8) & 0xff;
	buf[29] = (h >> 16) & 0xff;
	return new Uint8Array(buf);
}

function makeIco(entries) {
	const headerSize = 6 + entries.length * 16;
	let totalSize = headerSize;
	for (const entry of entries) totalSize += entry.payload.byteLength;
	const out = Buffer.alloc(totalSize);
	out.writeUInt16LE(0, 0);
	out.writeUInt16LE(1, 2);
	out.writeUInt16LE(entries.length, 4);

	let offset = headerSize;
	for (let i = 0; i < entries.length; i++) {
		const { width, height, payload, bpp = 32 } = entries[i];
		const dir = 6 + i * 16;
		out[dir] = width === 256 ? 0 : width;
		out[dir + 1] = height === 256 ? 0 : height;
		out.writeUInt16LE(1, dir + 4);
		out.writeUInt16LE(bpp, dir + 6);
		out.writeUInt32LE(payload.byteLength, dir + 8);
		out.writeUInt32LE(offset, dir + 12);
		Buffer.from(payload).copy(out, offset);
		offset += payload.byteLength;
	}
	return new Uint8Array(out);
}

function make32bppDib(width, height, topDownRowsBgra) {
	const rowBytes = width * 4;
	const payload = Buffer.alloc(40 + rowBytes * height);
	payload.writeUInt32LE(40, 0);
	payload.writeInt32LE(width, 4);
	payload.writeInt32LE(height * 2, 8);
	payload.writeUInt16LE(1, 12);
	payload.writeUInt16LE(32, 14);
	payload.writeUInt32LE(0, 16);
	for (let y = 0; y < height; y++) {
		const srcRow = topDownRowsBgra[height - 1 - y];
		Buffer.from(srcRow).copy(payload, 40 + y * rowBytes);
	}
	return new Uint8Array(payload);
}

function make24bppDib(
	width,
	height,
	topDownRowsBgr,
	topDownAndMaskRows = null,
) {
	const rowBytes = Math.ceil((width * 3) / 4) * 4;
	const andRowBytes = Math.ceil(width / 32) * 4;
	const total =
		40 + rowBytes * height + (topDownAndMaskRows ? andRowBytes * height : 0);
	const payload = Buffer.alloc(total);
	payload.writeUInt32LE(40, 0);
	payload.writeInt32LE(width, 4);
	payload.writeInt32LE(height * 2, 8);
	payload.writeUInt16LE(1, 12);
	payload.writeUInt16LE(24, 14);
	payload.writeUInt32LE(0, 16);
	for (let y = 0; y < height; y++) {
		const srcRow = topDownRowsBgr[height - 1 - y];
		Buffer.from(srcRow).copy(payload, 40 + y * rowBytes);
	}
	if (topDownAndMaskRows) {
		const andStart = 40 + rowBytes * height;
		for (let y = 0; y < height; y++) {
			const maskRow = topDownAndMaskRows[height - 1 - y];
			Buffer.from(maskRow).copy(payload, andStart + y * andRowBytes);
		}
	}
	return new Uint8Array(payload);
}

function makeFakeDecoder(options = {}) {
	const resizeCalls = [];
	const bitmapCalls = [];

	function wrap(width, height, rgba) {
		return {
			isEmpty: () => options.empty === true,
			getSize: () => ({ width, height }),
			resize: (next) => {
				resizeCalls.push(next);
				return wrap(next.width, next.height, rgba);
			},
			toPNG: () => {
				if (options.overridePng) return options.overridePng(width, height);
				return makePng(width, height, rgba);
			},
		};
	}

	return {
		resizeCalls,
		bitmapCalls,
		decodeBuffer: (bytes) => {
			const png = parsePngDimensions(bytes, 1024);
			if (png) {
				// Preserve colour distinction across synthetic PNG fixtures by hashing
				// all input bytes into deterministic RGB channels (the trailing IEND
				// chunk bytes are identical across every valid PNG).
				let hash = 2166136261;
				for (let i = 0; i < bytes.byteLength; i++) {
					hash = Math.imul(hash ^ bytes[i], 16777619) >>> 0;
				}
				return wrap(png.width, png.height, [
					hash & 0xff,
					(hash >>> 8) & 0xff,
					(hash >>> 16) & 0xff,
					255,
				]);
			}
			const jpg = parseJpegDimensions(bytes, 1024);
			if (jpg) return wrap(jpg.width, jpg.height, [40, 50, 60, 255]);
			const gif = parseGifDimensions(bytes, 1024);
			if (gif) return wrap(gif.width, gif.height, [70, 80, 90, 255]);
			const webp = parseWebpDimensions(bytes, 1024);
			if (webp) return wrap(webp.width, webp.height, [100, 110, 120, 255]);
			return {
				isEmpty: () => true,
				getSize: () => ({ width: 0, height: 0 }),
				resize: () => {
					throw new Error("resize called on empty image");
				},
				toPNG: () => new Uint8Array(0),
			};
		},
		decodeBitmap: (bgra, size) => {
			bitmapCalls.push({ bgra: new Uint8Array(bgra), size });
			return wrap(size.width, size.height, [
				bgra[2],
				bgra[1],
				bgra[0],
				bgra[3],
			]);
		},
	};
}

/** Build a lightweight mock Electron ClientRequest driven by a handler map. */
function makeMockNetRequestFactory(handler) {
	const calls = [];
	const factory = (options) => {
		const listeners = new Map();
		const headers = {};
		let aborted = false;
		let followed = false;
		const emit = (event, ...args) => {
			for (const fn of listeners.get(event) ?? []) {
				fn(...args);
			}
		};
		const req = {
			setHeader(name, value) {
				headers[name] = value;
			},
			on(event, fn) {
				const list = listeners.get(event) ?? [];
				list.push(fn);
				listeners.set(event, list);
				return req;
			},
			followRedirect() {
				followed = true;
			},
			abort() {
				if (aborted) return;
				aborted = true;
				emit("abort");
			},
			end() {
				const record = {
					options,
					headers,
					get aborted() {
						return aborted;
					},
					get followed() {
						return followed;
					},
				};
				calls.push(record);
				// Mimic Electron 45's Node Writable ClientRequest emitting `finish` and
				// `close` right after `req.end()` before the HTTP response arrives.
				emit("finish");
				emit("close");
				queueMicrotask(() => {
					if (aborted) return;
					const plan = handler(options.url, options, headers);
					if (!plan) {
						emit("error", new Error("network error"));
						return;
					}
					if (plan.redirect) {
						emit(
							"redirect",
							plan.status ?? 302,
							"GET",
							plan.redirect,
							plan.responseHeaders ?? {},
						);
						// Mimic Electron 45 cancelling manual redirects unless followRedirect() ran.
						if (!followed) {
							emit("error", new Error("Redirect was cancelled"));
						}
						return;
					}
					const respListeners = new Map();
					const respEmit = (event, ...args) => {
						for (const fn of respListeners.get(event) ?? []) {
							fn(...args);
						}
					};
					const response = {
						statusCode: plan.status ?? 200,
						headers: plan.headers ?? {},
						on(event, fn) {
							const list = respListeners.get(event) ?? [];
							list.push(fn);
							respListeners.set(event, list);
							return response;
						},
					};
					emit("response", response);
					if (aborted) return;
					const chunks =
						plan.chunks ?? (plan.body ? [Buffer.from(plan.body)] : []);
					for (const chunk of chunks) {
						if (aborted) return;
						respEmit("data", chunk);
					}
					if (!aborted) {
						respEmit("end");
					}
				});
			},
		};
		return req;
	};
	return { factory, calls };
}

/* ---- shared URL contract & protocol handler ------------------------------ */

test("favicon-url enforces strict lo-favicon://<32-hex>/ contract and safe src allowlist", () => {
	const key = "0123456789abcdef0123456789abcdef";
	const url = buildFaviconUrl(key);
	assert.equal(url, `${FAVICON_SCHEME}://${key}/`);
	assert.equal(parseFaviconUrl(url), key);
	assert.equal(isSafeFaviconSrc(url), true);

	for (const bad of [
		"",
		null,
		42,
		`lo-favicon://${key}`,
		`lo-favicon://${key}/extra`,
		`lo-favicon://${key}/?q=1`,
		`lo-favicon://${key}/#frag`,
		`lo-favicon://${key}:443/`,
		`lo-favicon://user@${key}/`,
		`lo-favicon://${key.toUpperCase()}/`,
		`LO-FAVICON://${key}/`,
		"lo-favicon://deadbeef/",
		"https://example.com/favicon.png",
		"data:image/svg+xml;base64,PHN2Zy8+",
		"data:image/png;base64,",
		`data:image/png;base64,${"A".repeat(MAX_INLINE_FAVICON_DATA_URL_CHARS)}`,
	]) {
		assert.equal(
			parseFaviconUrl(bad),
			null,
			`parseFaviconUrl must reject ${String(bad)}`,
		);
		assert.equal(
			isSafeFaviconSrc(bad),
			false,
			`isSafeFaviconSrc must reject ${String(bad)}`,
		);
	}

	const validInline = `data:image/png;base64,${Buffer.from(makePng(1, 1)).toString("base64")}`;
	assert.equal(isSafeFaviconSrc(validInline), true);
});

test("favicon-protocol serves 200 PNG/SVG with security headers and 400/404/405 refusals", async () => {
	assert.deepEqual(FAVICON_SCHEME_ENTRY, {
		scheme: "lo-favicon",
		privileges: {
			standard: true,
			secure: false,
			corsEnabled: false,
			bypassCSP: false,
		},
	});

	const pngBytes = makePng(16, 16);
	const svgBytes = new TextEncoder().encode(
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
	);
	const gifBytes = makeGif(16, 16);
	const webpBytes = makeWebpVp8L(16, 16);
	const pngKey = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	const svgKey = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
	const gifKey = "dddddddddddddddddddddddddddddddd";
	const webpKey = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
	const missingKey = "cccccccccccccccccccccccccccccccc";
	const entries = new Map([
		[pngKey, { contentType: "image/png", bytes: pngBytes }],
		[svgKey, { contentType: "image/svg+xml", bytes: svgBytes }],
		[gifKey, { contentType: "image/gif", bytes: gifBytes }],
		[webpKey, { contentType: "image/webp", bytes: webpBytes }],
	]);
	let currentStore = {
		resolveFavicon: (key) => entries.get(key) ?? null,
	};

	const postResp = handleFaviconProtocolRequest(
		{ method: "POST", url: buildFaviconUrl(pngKey) },
		() => currentStore,
	);
	assert.equal(postResp.status, 405);

	const badResp = handleFaviconProtocolRequest(
		{ method: "GET", url: "lo-favicon://not-a-32-hex-key/" },
		() => currentStore,
	);
	assert.equal(badResp.status, 400);

	const missResp = handleFaviconProtocolRequest(
		{ method: "GET", url: buildFaviconUrl(missingKey) },
		() => currentStore,
	);
	assert.equal(missResp.status, 404);

	const okPng = handleFaviconProtocolRequest(
		{ method: "GET", url: buildFaviconUrl(pngKey) },
		() => currentStore,
	);
	assert.equal(okPng.status, 200);
	assert.equal(okPng.headers.get("content-type"), "image/png");
	assert.equal(okPng.headers.get("x-content-type-options"), "nosniff");
	assert.equal(okPng.headers.get("content-security-policy"), FAVICON_SVG_CSP);
	assert.equal(okPng.headers.get("cache-control"), "no-store");
	assert.deepEqual(new Uint8Array(await okPng.arrayBuffer()), pngBytes);

	const okSvg = handleFaviconProtocolRequest(
		{ method: "GET", url: buildFaviconUrl(svgKey) },
		() => currentStore,
	);
	assert.equal(okSvg.status, 200);
	assert.equal(okSvg.headers.get("content-type"), "image/svg+xml");
	assert.equal(okSvg.headers.get("content-security-policy"), FAVICON_SVG_CSP);
	assert.deepEqual(new Uint8Array(await okSvg.arrayBuffer()), svgBytes);

	const okGif = handleFaviconProtocolRequest(
		{ method: "GET", url: buildFaviconUrl(gifKey) },
		() => currentStore,
	);
	assert.equal(okGif.status, 200);
	assert.equal(okGif.headers.get("content-type"), "image/gif");
	assert.equal(okGif.headers.get("x-content-type-options"), "nosniff");
	assert.equal(okGif.headers.get("content-security-policy"), FAVICON_SVG_CSP);
	assert.equal(okGif.headers.get("cache-control"), "no-store");
	assert.deepEqual(new Uint8Array(await okGif.arrayBuffer()), gifBytes);

	const okWebp = handleFaviconProtocolRequest(
		{ method: "GET", url: buildFaviconUrl(webpKey) },
		() => currentStore,
	);
	assert.equal(okWebp.status, 200);
	assert.equal(okWebp.headers.get("content-type"), "image/webp");
	assert.equal(okWebp.headers.get("x-content-type-options"), "nosniff");
	assert.equal(okWebp.headers.get("content-security-policy"), FAVICON_SVG_CSP);
	assert.equal(okWebp.headers.get("cache-control"), "no-store");
	assert.deepEqual(new Uint8Array(await okWebp.arrayBuffer()), webpBytes);

	// Cleared or uninitialized store fails closed with 404.
	currentStore = null;
	assert.equal(
		handleFaviconProtocolRequest(
			{ method: "GET", url: buildFaviconUrl(pngKey) },
			() => currentStore,
		).status,
		404,
	);
});

/* ---- SSRF policy, redirects & candidate selection ------------------------ */

test("faviconFetchPolicy allows same-origin HTTP(S) & cross-origin public HTTPS CDNs, blocks metadata/private/non-443", () => {
	assert.equal(isCloudMetadataIp("169.254.169.254"), true);
	assert.equal(isCloudMetadataIp("fd00:ec2::254"), true);
	assert.equal(isCloudMetadataIp("::ffff:169.254.169.254"), true);
	assert.equal(isCloudMetadataIp("metadata.google.internal"), true);
	assert.equal(isCloudMetadataIp("93.184.216.34"), false);

	// Same-origin local dev server is allowed.
	assert.deepEqual(
		faviconFetchPolicy(
			"http://127.0.0.1:3000/favicon.ico",
			"http://127.0.0.1:3000",
		),
		{ ok: true, crossOrigin: false },
	);
	// Cloud metadata is blocked EVEN on same-origin.
	for (const meta of [
		"http://169.254.169.254/latest/meta-data/",
		"http://[fd00:ec2::254]/favicon.ico",
		"http://[::ffff:169.254.169.254]/favicon.ico",
		"http://metadata.google.internal/favicon.ico",
	]) {
		assert.equal(
			faviconFetchPolicy(meta, originOf(meta)).ok,
			false,
			`cloud metadata must be blocked even same-origin: ${meta}`,
		);
	}

	// Cross-origin public HTTPS CDNs on default port 443 are allowed.
	for (const cdn of [
		"https://github.githubassets.com/favicons/favicon.svg",
		"https://www.gstatic.com:443/images/branding/product/1x/drive_2020q4_32dp.png",
		"https://aadcdn.msauth.net/shared/1.0/content/images/favicon_a_eupayfgghqiai7k9sol6lg2.ico",
	]) {
		assert.deepEqual(faviconFetchPolicy(cdn, "https://app.example"), {
			ok: true,
			crossOrigin: true,
		});
	}

	// Cross-origin HTTP, non-443 ports, credentials, localhost, private/link-local/CGNAT IPs are blocked.
	for (const blocked of [
		"http://cdn.example.com/favicon.png",
		"https://cdn.example.com:8443/favicon.png",
		"https://user:pass@cdn.example.com/favicon.png",
		"https://localhost/favicon.ico",
		"https://sub.localhost/favicon.ico",
		"https://printer.local/favicon.ico",
		"https://service.internal/favicon.ico",
		"https://127.0.0.1/favicon.ico",
		"https://10.0.0.1/favicon.ico",
		"https://172.16.0.1/favicon.ico",
		"https://192.168.1.1/favicon.ico",
		"https://169.254.1.1/favicon.ico",
		"https://100.64.0.1/favicon.ico",
		"https://0.0.0.0/favicon.ico",
		"https://[::1]/favicon.ico",
		"https://[::]/favicon.ico",
		"https://[fc00::1]/favicon.ico",
		"https://[fe80::1]/favicon.ico",
		"https://[::ffff:127.0.0.1]/favicon.ico",
		"file:///etc/passwd",
		"javascript:alert(1)",
	]) {
		assert.equal(
			faviconFetchPolicy(blocked, "https://app.example").ok,
			false,
			`must reject cross-origin/unsafe URL: ${blocked}`,
		);
	}
	assert.equal(isBlockedCrossOriginHost("github.githubassets.com"), false);
	assert.equal(isBlockedCrossOriginHost("127.0.0.1"), true);
	assert.equal(isBlockedCrossOriginHost("metadata.google.internal"), true);
});

test("makeFaviconFetch uses net.request manual redirects, enforces sticky cross-origin SSRF/DNS checks, and bounds stalled DNS by timeout", async () => {
	const pngBytes = makePng(16, 16);
	const mockSession = { tag: "browser-session" };
	const { factory, calls } = makeMockNetRequestFactory((url) => {
		if (url === "https://cdn.example.com/hop1") {
			return { status: 302, redirect: "https://cdn2.example.com/hop2" };
		}
		if (url === "https://cdn2.example.com/hop2") {
			return { status: 301, redirect: "/hop3" };
		}
		if (url === "https://cdn2.example.com/hop3") {
			return { status: 307, redirect: "https://cdn3.example.com/final.png" };
		}
		if (url === "https://cdn3.example.com/final.png") {
			return { status: 200, body: pngBytes };
		}
		if (url === "https://cdn.example.com/loop") {
			return { status: 302, redirect: "https://cdn.example.com/loop" };
		}
		if (url === "https://cdn.example.com/to-private") {
			return { status: 302, redirect: "https://127.0.0.1/secret.png" };
		}
		if (url === "https://cdn.example.com/to-metadata") {
			return {
				status: 302,
				redirect: "https://169.254.169.254/latest/meta-data/",
			};
		}
		if (url === "https://cdn.example.com/to-http") {
			return { status: 302, redirect: "http://cdn3.example.com/final.png" };
		}
		if (url === "http://127.0.0.1:3000/start-bounce") {
			return { status: 302, redirect: "https://cdn.example.com/bounce-back" };
		}
		if (url === "https://cdn.example.com/bounce-back") {
			return { status: 302, redirect: "http://127.0.0.1:3000/secret.png" };
		}
		if (url === "https://internal.corp/start-bounce") {
			return {
				status: 302,
				redirect: "https://cdn.example.com/bounce-internal",
			};
		}
		if (url === "https://cdn.example.com/bounce-internal") {
			return { status: 302, redirect: "https://internal.corp/secret.png" };
		}
		if (url === "https://cdn.example.com/too-big-header") {
			return {
				status: 200,
				headers: { "content-length": String(MAX_FAVICON_INPUT_BYTES + 1) },
				body: pngBytes,
			};
		}
		if (url === "https://cdn.example.com/too-big-stream") {
			return {
				status: 200,
				chunks: [Buffer.alloc(MAX_FAVICON_INPUT_BYTES), Buffer.alloc(1)],
			};
		}
		return { status: 404 };
	});
	const publicDns = async (hostname) => {
		if (hostname === "rebind.example.com" || hostname === "internal.corp") {
			return [{ address: "10.0.0.5" }];
		}
		return [{ address: "93.184.216.34" }];
	};
	const fetcher = makeFaviconFetch(mockSession, {
		dnsLookup: publicDns,
		requestFactory: factory,
	});

	// 3 redirect hops succeed via manual abort-and-revalidate (never followRedirect).
	const got = await fetcher(
		"https://cdn.example.com/hop1",
		new AbortController().signal,
		"https://app.example",
	);
	assert.deepEqual(got, pngBytes);
	assert.equal(calls.length, 4);
	for (const call of calls) {
		assert.equal(call.options.method, "GET");
		assert.equal(call.options.session, mockSession);
		assert.equal(call.options.redirect, "manual");
		assert.equal(call.options.credentials, "omit");
		assert.equal(call.options.useSessionCookies, false);
		assert.equal(call.options.cache, "force-cache");
		assert.equal(call.options.bypassCustomProtocolHandlers, true);
		assert.equal(call.followed, false, "must never call req.followRedirect()");
		assert.ok(call.headers.Accept?.includes("image/webp"));
	}

	// >3 redirect hops fail closed.
	calls.length = 0;
	const looped = await fetcher(
		"https://cdn.example.com/loop",
		new AbortController().signal,
		"https://app.example",
	);
	assert.equal(looped, null);
	assert.equal(calls.length, 4);

	// Redirect to private IP, cloud metadata, or HTTP downgrade fails before fetching target.
	for (const target of [
		"https://cdn.example.com/to-private",
		"https://cdn.example.com/to-metadata",
		"https://cdn.example.com/to-http",
	]) {
		calls.length = 0;
		assert.equal(
			await fetcher(
				target,
				new AbortController().signal,
				"https://app.example",
			),
			null,
			`must block redirect from ${target}`,
		);
		assert.deepEqual(
			calls.map((c) => c.options.url),
			[target],
		);
	}

	// Sticky cross-origin enforcement: once a same-origin request redirects to
	// a cross-origin CDN, redirecting back to same-origin HTTP/loopback or
	// same-origin private-DNS host is blocked.
	calls.length = 0;
	assert.equal(
		await fetcher(
			"http://127.0.0.1:3000/start-bounce",
			new AbortController().signal,
			"http://127.0.0.1:3000",
		),
		null,
		"must block cross-origin bounce-back to same-origin HTTP loopback",
	);
	assert.deepEqual(
		calls.map((c) => c.options.url),
		[
			"http://127.0.0.1:3000/start-bounce",
			"https://cdn.example.com/bounce-back",
		],
	);

	calls.length = 0;
	assert.equal(
		await fetcher(
			"https://internal.corp/start-bounce",
			new AbortController().signal,
			"https://internal.corp",
		),
		null,
		"must block cross-origin bounce-back to same-origin private-DNS host",
	);
	assert.deepEqual(
		calls.map((c) => c.options.url),
		[
			"https://internal.corp/start-bounce",
			"https://cdn.example.com/bounce-internal",
		],
	);

	// DNS resolving to private IP fails before issuing any HTTP request.
	calls.length = 0;
	const rebind = await fetcher(
		"https://rebind.example.com/icon.png",
		new AbortController().signal,
		"https://app.example",
	);
	assert.equal(rebind, null);
	assert.deepEqual(calls, []);

	// Oversized Content-Length header or streaming body aborts immediately.
	assert.equal(
		await fetcher(
			"https://cdn.example.com/too-big-header",
			new AbortController().signal,
			"https://app.example",
		),
		null,
	);
	assert.equal(
		await fetcher(
			"https://cdn.example.com/too-big-stream",
			new AbortController().signal,
			"https://app.example",
		),
		null,
	);

	// Stalled DNS lookup is cut short by timeoutMs rather than hanging forever.
	const stalledFetcher = makeFaviconFetch(mockSession, {
		timeoutMs: 40,
		dnsLookup: () => new Promise(() => {}),
		requestFactory: factory,
	});
	const start = Date.now();
	const timedOut = await stalledFetcher(
		"https://stalled.example.com/icon.png",
		new AbortController().signal,
		"https://app.example",
	);
	const elapsed = Date.now() - start;
	assert.equal(timedOut, null);
	assert.ok(
		elapsed < 500,
		`stalled DNS must abort promptly on timeout (took ${elapsed}ms)`,
	);
});

test("selectFaviconCandidates admits raster + SVG data URLs, cross-origin HTTPS CDNs, .svg paths, and appends /favicon.ico fallback", () => {
	const pngBytes = makePng(16, 16);
	const validPngData = `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`;
	const validSvgBase64 = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>').toString("base64")}`;
	const validSvgPlain = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8"/></svg>')}`;
	const tooBigSvg = `data:image/svg+xml;base64,${Buffer.alloc(MAX_FAVICON_SVG_INPUT_BYTES + 1, 0x61).toString("base64")}`;
	const tooLongChars = `data:image/png;base64,${"A".repeat(MAX_FAVICON_DATA_URL_CHARS)}`;
	const tooLargeDecoded = `data:image/png;base64,${Buffer.alloc(MAX_FAVICON_INPUT_BYTES + 1).toString("base64")}`;

	const picked = selectFaviconCandidates(
		[
			validPngData,
			validSvgBase64,
			validSvgPlain,
			tooBigSvg,
			tooLongChars,
			tooLargeDecoded,
			"https://github.githubassets.com/favicons/favicon.svg",
			"http://cdn.example.com/insecure.png",
			"https://localhost/blocked.png",
			"https://app.example:8443/icon.svg",
			42,
			null,
		],
		"https://app.example:8443/dashboard",
	);
	assert.equal(picked.length, 6);
	assert.equal(picked[0].kind, "data");
	assert.deepEqual(picked[0].bytes, pngBytes);
	assert.equal(picked[1].kind, "data");
	assert.equal(picked[2].kind, "data");
	assert.equal(
		picked[3].sourceUrl,
		"https://github.githubassets.com/favicons/favicon.svg",
	);
	assert.equal(picked[4].sourceUrl, "https://app.example:8443/icon.svg");
	assert.equal(picked[5].sourceUrl, "https://app.example:8443/favicon.ico");
	assert.equal(picked[5].fallback, true);

	// Deduplicates /favicon.ico if already declared.
	const withDeclaredFallback = selectFaviconCandidates(
		["https://app.example/favicon.ico"],
		"https://app.example/page",
	);
	assert.equal(withDeclaredFallback.length, 1);
	assert.equal(
		selectFaviconCandidate(
			["https://app.example/first.png"],
			"https://app.example/",
		)?.sourceUrl,
		"https://app.example/first.png",
	);

	// Respects MAX_FAVICON_CANDIDATES cap (ignores index 16), still appends /favicon.ico.
	const padded = [
		...Array.from(
			{ length: MAX_FAVICON_CANDIDATES },
			(_, i) => `http://blocked.example/${i}.png`,
		),
		"https://app.example:8443/after-cap.png",
	];
	assert.deepEqual(
		selectFaviconCandidates(padded, "https://app.example:8443/home").map(
			(c) => c.sourceUrl,
		),
		["https://app.example:8443/favicon.ico"],
	);

	assert.equal(originOf("about:blank"), null);
	assert.equal(originOf("file:///tmp/a.html"), null);
});

/* ---- binary & SVG sniffers / sanitizers ---------------------------------- */

test("PNG, JPEG, GIF, and WebP dimension sniffers accept valid images and reject >512, 0, or malformed payloads", () => {
	assert.deepEqual(parsePngDimensions(makePng(16, 24)), {
		width: 16,
		height: 24,
	});
	assert.equal(parsePngDimensions(makePngHeader(512, 512))?.width, 512);
	assert.equal(parsePngDimensions(makePngHeader(513, 16)), null);
	assert.equal(parsePngDimensions(makePngHeader(0, 16)), null);

	assert.deepEqual(parseJpegDimensions(makeJpeg(32, 48, 0xc0)), {
		width: 32,
		height: 48,
	});
	assert.deepEqual(parseJpegDimensions(makeJpeg(64, 64, 0xc2)), {
		width: 64,
		height: 64,
	});
	assert.equal(parseJpegDimensions(makeJpeg(513, 32)), null);
	assert.equal(
		parseJpegDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
		null,
	);

	assert.deepEqual(parseGifDimensions(makeGif(32, 32, "87a")), {
		width: 32,
		height: 32,
	});
	assert.deepEqual(parseGifDimensions(makeGif(16, 24, "89a")), {
		width: 16,
		height: 24,
	});
	assert.equal(parseGifDimensions(makeGif(0, 16)), null);
	assert.equal(parseGifDimensions(makeGif(513, 16)), null);

	assert.deepEqual(parseWebpDimensions(makeWebpVp8(32, 16)), {
		width: 32,
		height: 16,
	});
	assert.deepEqual(parseWebpDimensions(makeWebpVp8L(48, 48)), {
		width: 48,
		height: 48,
	});
	assert.deepEqual(parseWebpDimensions(makeWebpVp8X(64, 32)), {
		width: 64,
		height: 32,
	});
	assert.equal(parseWebpDimensions(makeWebpVp8X(513, 32)), null);
});

test("extractIcoImage handles PNG, 32bpp DIB, and 24bpp DIB with AND mask, and rejects malformed ICOs", () => {
	const multiIco = makeIco([
		{ width: 16, height: 16, payload: makePng(16, 16) },
		{ width: 48, height: 48, payload: makePng(48, 48) },
	]);
	const extractedPng = extractIcoImage(multiIco);
	assert.equal(extractedPng?.kind, "png");
	assert.equal(extractedPng?.width, 48);

	// 2x2 32bpp DIB ICO
	const topRow = [255, 0, 0, 255, 255, 0, 0, 255];
	const bottomRow = [0, 0, 255, 255, 0, 0, 255, 255];
	const dibIco = makeIco([
		{ width: 2, height: 2, payload: make32bppDib(2, 2, [topRow, bottomRow]) },
	]);
	const extractedDib = extractIcoImage(dibIco);
	assert.equal(extractedDib?.kind, "bitmap");
	assert.deepEqual(Array.from(extractedDib.bgra), [...topRow, ...bottomRow]);

	// 2x2 24bpp DIB ICO with AND mask making top-right pixel transparent (bit 1 = 0x40).
	const bgrTop = [10, 20, 30, 40, 50, 60];
	const bgrBottom = [70, 80, 90, 100, 110, 120];
	const dib24Ico = makeIco([
		{
			width: 2,
			height: 2,
			bpp: 24,
			payload: make24bppDib(2, 2, [bgrTop, bgrBottom], [[0x40], [0x00]]),
		},
	]);
	const extracted24 = extractIcoImage(dib24Ico);
	assert.equal(extracted24?.kind, "bitmap");
	assert.equal(extracted24?.width, 2);
	assert.equal(extracted24?.height, 2);
	assert.deepEqual(
		Array.from(extracted24.bgra),
		[10, 20, 30, 255, 0, 0, 0, 0, 70, 80, 90, 255, 100, 110, 120, 255],
	);

	// Truncated ICO rejected.
	assert.equal(
		extractIcoImage(multiIco.slice(0, multiIco.byteLength - 4)),
		null,
	);
});

test("sanitizeSvgFavicon admits safe static SVGs (including internal #fragment refs) and blocks active/external vectors", () => {
	const enc = (s) => new TextEncoder().encode(s);

	// Safe SVGs: with BOM, XML declaration, comments, internal gradient #fragment ref, nested <svg>
	const safeSvg =
		'\uFEFF<?xml version="1.0" encoding="UTF-8"?><!-- logo --><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="g"><stop offset="0%" stop-color="#0af"/></linearGradient></defs><rect width="32" height="32" fill="url(#g)"/><use href="#g"/></svg>';
	const out = sanitizeSvgFavicon(enc(safeSvg));
	assert.ok(out instanceof Uint8Array);
	const outText = new TextDecoder().decode(out);
	assert.ok(outText.startsWith("<svg"));
	assert.ok(!outText.includes("<!--"));
	assert.ok(!outText.includes("<?xml"));

	assert.ok(
		sanitizeSvgFavicon(
			enc('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"/>'),
		),
	);
	assert.ok(
		sanitizeSvgFavicon(
			enc(
				'<svg xmlns="http://www.w3.org/2000/svg"><svg><circle r="4"/></svg></svg>',
			),
		),
	);

	assert.ok(
		sanitizeSvgFavicon(
			enc(
				'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" data-name="Layer 1"><defs><linearGradient id="grad-1"><stop offset="0%" stop-color="#0af"/></linearGradient><circle id="shape" r="4"/></defs><style>.a{fill:#0af;}</style><rect class="a" style="fill:url(#grad-1);stroke:none" width="16" height="16"/><use href="#shape"/><use xlink:href="#shape"/></svg>',
			),
		),
		"legitimate static SVG with xmlns:xlink, defs, linearGradient, inline style, data-name, and internal #fragment refs must pass",
	);

	// Dangerous or malformed SVGs (including all Wave 1 adversarial bypasses) must be rejected.
	for (const bad of [
		"<!doctype html><html></html>",
		"<!DOCTYPE svg PUBLIC '-//W3C//DTD SVG 1.1//EN'><svg/>",
		"<!ENTITY xxe SYSTEM 'file:///etc/passwd'><svg/>",
		'<?xml-stylesheet type="text/xsl" href="evil.xsl"?><svg/>',
		'<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="evil.xsl"?><svg/>',
		"<svg><script>alert(1)</script></svg>",
		'<svg xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>',
		'<svg xmlns:é="http://www.w3.org/2000/svg"><é:script>alert(1)</é:script></svg>',
		"<svg onload='alert(1)'></svg>",
		'<svg><circle onclick="alert(1)"/></svg>',
		"<svg><foreignObject><div>hi</div></foreignObject></svg>",
		'<svg xmlns:s="http://www.w3.org/2000/svg"><s:foreignObject><div>hi</div></s:foreignObject></svg>',
		"<svg><iframe src='https://evil.test'/></svg>",
		'<svg xmlns:h="http://www.w3.org/1999/xhtml"><h:iframe src="https://evil.test"/></svg>',
		"<svg><embed src='https://evil.test'/></svg>",
		"<svg><object data='https://evil.test'/></svg>",
		"<svg><animate attributeName='x' to='10'/></svg>",
		'<svg xmlns:s="http://www.w3.org/2000/svg"><s:animate attributeName="x" to="10"/></svg>',
		"<svg><set attributeName='href' to='javascript:alert(1)'/></svg>",
		'<svg xmlns:s="http://www.w3.org/2000/svg"><s:set attributeName="fill" to="red"/></svg>',
		"<svg><a href='javascript:alert(1)'><rect/></a></svg>",
		"<svg><a href='https://evil.test/'><rect/></a></svg>",
		"<svg><image xlink:href='https://evil.test/x.png'/></svg>",
		"<svg><image href='data:image/png;base64,AAAA'/></svg>",
		'<svg xmlns:xl="http://www.w3.org/1999/xlink"><use xl:href="https://evil.test/x.svg#i"/></svg>',
		'<svg><use href="&#x68;ttps://evil.test/a.png"/></svg>',
		"<svg><feImage href='#a'/></svg>",
		'<svg xmlns:s="http://www.w3.org/2000/svg"><s:feImage href="#a"/></svg>',
		"<svg><style>@import url(https://evil.test/a.css);</style></svg>",
		"<svg><style>@imp<![CDATA[ort]]> url(https://evil.test/a.css);</style></svg>",
		"<svg><style><![CDATA[@import url(https://evil.test/a.css);]]></style></svg>",
		"<svg><style>rect { background: image-set('https://evil.test/a.png' 1x); }</style></svg>",
		"<svg><rect fill='url(https://evil.test/a.svg#g)'/></svg>",
		"<svg><rect fill='url(//evil.test/a.svg#g)'/></svg>",
		"<svg><rect fill='url(relative.svg#g)'/></svg>",
		"<svg><rect fill='&#x75;rl(https://evil.test/a.png)'/></svg>",
		"<svg><style>rect { \\75rl(https://evil.test/x); }</style></svg>",
		'<svg><rect style="fill:\\75 rl(https://evil.test/a.png)"/></svg>',
		'<svg><rect style="fill:&#x5c;75 rl(https://evil.test/a.png)"/></svg>',
		"<svg><a href='&#106;avascript:alert(1)'><rect/></a></svg>",
		"<svg>&#0;<rect/></svg>",
		`<svg>${"a".repeat(MAX_FAVICON_SVG_OUTPUT_BYTES + 10)}</svg>`,
	]) {
		assert.equal(
			sanitizeSvgFavicon(enc(bad)),
			null,
			`must reject dangerous/oversized SVG: ${bad.slice(0, 60)}`,
		);
	}

	// Null byte and invalid UTF-8 rejected.
	assert.equal(
		sanitizeSvgFavicon(
			new Uint8Array([0x3c, 0x73, 0x76, 0x67, 0x00, 0x2f, 0x3e]),
		),
		null,
	);
	assert.equal(
		sanitizeSvgFavicon(new Uint8Array([0x3c, 0xff, 0xfe, 0x3e])),
		null,
	);
});

test("sanitizeFavicon supports PNG, JPEG, GIF, WebP, ICO, and SVG with proportional <=32 resize", () => {
	const decoder = makeFakeDecoder();

	// Wide PNG resizes to 32x16.
	const wide = sanitizeFavicon(makePng(64, 32), decoder);
	assert.equal(wide?.contentType, "image/png");
	assert.deepEqual(decoder.resizeCalls.at(-1), {
		width: 32,
		height: 16,
		quality: "best",
	});
	assert.deepEqual(parsePngDimensions(wide.bytes), { width: 32, height: 16 });

	// GIF & WebP are validated and served directly with their sniffed MIME
	// (even when `decodeBuffer` returns empty, matching real Electron `nativeImage`).
	const emptyDecoder = {
		decodeBuffer: () => ({
			isEmpty: () => true,
			getSize: () => ({ width: 0, height: 0 }),
			resize: () => {
				throw new Error("unused");
			},
			toPNG: () => new Uint8Array(0),
		}),
	};
	const gifInput = makeGif(64, 64);
	const gifOut = sanitizeFavicon(gifInput, emptyDecoder);
	assert.equal(gifOut?.contentType, "image/gif");
	assert.deepEqual(gifOut?.bytes, gifInput);

	const webpInput = makeWebpVp8L(48, 24);
	const webpOut = sanitizeFavicon(webpInput, emptyDecoder);
	assert.equal(webpOut?.contentType, "image/webp");
	assert.deepEqual(webpOut?.bytes, webpInput);

	const vp8xStatic = makeWebpVp8X(32, 32, 0x10); // alpha only, not animated
	assert.equal(
		sanitizeFavicon(vp8xStatic, emptyDecoder)?.contentType,
		"image/webp",
	);

	// Animated VP8X WebP (flag bit 0x02) and >32 KiB direct GIF/WebP are rejected.
	const vp8xAnimated = makeWebpVp8X(32, 32, 0x02);
	assert.equal(
		sanitizeFavicon(vp8xAnimated, emptyDecoder),
		null,
		"animated VP8X WebP must be rejected",
	);
	const oversizedGif = new Uint8Array(MAX_FAVICON_DIRECT_RASTER_BYTES + 1);
	oversizedGif.set(makeGif(32, 32), 0);
	assert.equal(
		sanitizeFavicon(oversizedGif, emptyDecoder),
		null,
		"oversized GIF (>32 KiB) must be rejected",
	);
	const oversizedWebp = new Uint8Array(MAX_FAVICON_DIRECT_RASTER_BYTES + 1);
	oversizedWebp.set(makeWebpVp8L(32, 32), 0);
	assert.equal(
		sanitizeFavicon(oversizedWebp, emptyDecoder),
		null,
		"oversized WebP (>32 KiB) must be rejected",
	);

	// SVG returns sanitized image/svg+xml while sanitizeFaviconToDataUrl remains PNG-only.
	const svgBytes = new TextEncoder().encode(
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
	);
	const svgOut = sanitizeFavicon(svgBytes, decoder);
	assert.equal(svgOut?.contentType, "image/svg+xml");
	assert.equal(sanitizeFaviconToDataUrl(svgBytes, decoder), null);

	// Oversized PNG output rejected.
	const oversized = makeFakeDecoder({
		overridePng: () => new Uint8Array(MAX_FAVICON_OUTPUT_BYTES + 1),
	});
	assert.equal(sanitizeFavicon(makePng(16, 16), oversized), null);
});

/* ---- TabFaviconStore 3-tier cache, dedupe, fallback & persistence -------- */

test("TabFaviconStore handles lo-favicon keys, in-flight dedupe, negative cache TTL, fallback, and LRU eviction", async () => {
	let clock = 1_000_000;
	const store = new TabFaviconStore({ now: () => clock });
	const decoder = makeFakeDecoder();
	const pngA = makePng(16, 16, [10, 20, 200, 255]);
	const pngB = makePng(16, 16, [200, 30, 10, 255]);

	assert.deepEqual(store.viewFor(1), {});

	// Cross-tab in-flight dedupe: two tabs requesting the same CDN URL issue ONE fetch.
	let fetchCount = 0;
	let releaseFetch = () => {};
	const fetchBarrier = new Promise((resolve) => {
		releaseFetch = resolve;
	});
	let changes1 = 0;
	let changes2 = 0;
	const sharedFetch = async (url) => {
		fetchCount += 1;
		await fetchBarrier;
		return url.endsWith("cdn-a.png") ? pngA : null;
	};
	const p1 = store.handleUrls(
		1,
		["https://cdn.example.com/cdn-a.png"],
		"https://alpha.example/home",
		{
			fetchBytes: sharedFetch,
			decodeBuffer: decoder.decodeBuffer,
			decodeBitmap: decoder.decodeBitmap,
			isLive: () => true,
			currentUrl: () => "https://alpha.example/home",
			onChange: () => {
				changes1 += 1;
			},
		},
	);
	const p2 = store.handleUrls(
		2,
		["https://cdn.example.com/cdn-a.png"],
		"https://beta.example/home",
		{
			fetchBytes: sharedFetch,
			decodeBuffer: decoder.decodeBuffer,
			decodeBitmap: decoder.decodeBitmap,
			isLive: () => true,
			currentUrl: () => "https://beta.example/home",
			onChange: () => {
				changes2 += 1;
			},
		},
	);
	releaseFetch();
	await Promise.all([p1, p2]);

	assert.equal(fetchCount, 1, "concurrent tabs must share one in-flight fetch");
	assert.equal(changes1, 1);
	assert.equal(changes2, 1);
	const url1 = store.get(1);
	const url2 = store.get(2);
	assert.match(url1 ?? "", LO_FAVICON_URL_RE);
	assert.equal(
		url1,
		url2,
		"identical content reuses the same stable lo-favicon key",
	);

	// Tier 2 URL cache hit: a third tab skips network fetch entirely.
	await store.handleUrls(
		3,
		["https://cdn.example.com/cdn-a.png"],
		"https://gamma.example/home",
		{
			fetchBytes: async () => {
				fetchCount += 1;
				return pngA;
			},
			decodeBuffer: decoder.decodeBuffer,
			isLive: () => true,
			currentUrl: () => "https://gamma.example/home",
			onChange: () => {},
		},
	);
	assert.equal(fetchCount, 1, "Tier 2 sourceUrl cache hit must skip fetch");
	assert.equal(store.get(3), url1);

	// Negative cache: genuine failure skips retries for 5 minutes, then retries after TTL.
	let missingCalls = 0;
	const missingDeps = {
		fetchBytes: async () => {
			missingCalls += 1;
			return null;
		},
		decodeBuffer: decoder.decodeBuffer,
		isLive: () => true,
		currentUrl: () => "https://missing.example/",
		onChange: () => {},
	};
	await store.ensureOriginFallback(4, "https://missing.example/", missingDeps);
	assert.equal(missingCalls, 1);
	await store.ensureOriginFallback(4, "https://missing.example/", missingDeps);
	assert.equal(missingCalls, 1, "negative cache must suppress immediate retry");
	clock += FAVICON_NEGATIVE_TTL_MS + 1;
	await store.ensureOriginFallback(4, "https://missing.example/", missingDeps);
	assert.equal(missingCalls, 2, "expired negative entry must retry");

	// Aborted fetch must NOT poison negative cache.
	let abortCalls = 0;
	let releaseAbort = () => {};
	const abortGate = new Promise((resolve) => {
		releaseAbort = resolve;
	});
	const pendingAbort = store.handleUrls(
		5,
		["https://slow.example/icon.png"],
		"https://slow.example/a",
		{
			fetchBytes: async (_url, signal) => {
				abortCalls += 1;
				await abortGate;
				if (signal.aborted) return null;
				return pngB;
			},
			decodeBuffer: decoder.decodeBuffer,
			isLive: () => true,
			currentUrl: () => "https://slow.example/a",
			onChange: () => {},
		},
	);
	store.onNavigate(5, "https://other.example/");
	releaseAbort();
	await pendingAbort;
	assert.equal(abortCalls, 1);
	await store.handleUrls(
		5,
		["https://slow.example/icon.png"],
		"https://slow.example/b",
		{
			fetchBytes: async () => {
				abortCalls += 1;
				return pngB;
			},
			decodeBuffer: decoder.decodeBuffer,
			isLive: () => true,
			currentUrl: () => "https://slow.example/b",
			onChange: () => {},
		},
	);
	assert.equal(abortCalls, 2, "aborted fetch must not populate negative cache");
	assert.ok(store.get(5));

	// did-finish-load ensureOriginFallback resolves /favicon.ico when no declared icon exists,
	// and is a no-op once declared.
	let fallbackCalls = 0;
	await store.ensureOriginFallback(6, "https://bare.example/page", {
		fetchBytes: async (url) => {
			fallbackCalls += 1;
			return url === "https://bare.example/favicon.ico" ? pngB : null;
		},
		decodeBuffer: decoder.decodeBuffer,
		isLive: () => true,
		currentUrl: () => "https://bare.example/page",
		onChange: () => {},
	});
	assert.equal(fallbackCalls, 1);
	assert.ok(store.get(6));
	await store.ensureOriginFallback(6, "https://bare.example/page", {
		fetchBytes: async () => {
			fallbackCalls += 1;
			return pngB;
		},
		decodeBuffer: decoder.decodeBuffer,
		isLive: () => true,
		currentUrl: () => "https://bare.example/page",
		onChange: () => {},
	});
	assert.equal(fallbackCalls, 1, "already-resolved fallback must be a no-op");

	// Regression B1: ensureOriginFallback aborted by immediate page-favicon-updated
	// for the SAME /favicon.ico URL must never leave an aborted slot in inflightByUrl.
	let raceCalls = 0;
	let releaseFirst = () => {};
	const firstGate = new Promise((resolve) => {
		releaseFirst = resolve;
	});
	const raceTabId = 7;
	let raceChanges = 0;
	const raceDeps = {
		fetchBytes: async (_url, signal) => {
			raceCalls += 1;
			if (raceCalls === 1) {
				await firstGate;
				return signal.aborted ? null : pngA;
			}
			assert.equal(
				signal.aborted,
				false,
				"second fetch must use a fresh non-aborted signal",
			);
			return pngB;
		},
		decodeBuffer: decoder.decodeBuffer,
		isLive: () => true,
		currentUrl: () => "https://race.example/p",
		onChange: () => {
			raceChanges += 1;
		},
	};
	const pendingFallback = store.ensureOriginFallback(
		raceTabId,
		"https://race.example/p",
		raceDeps,
	);
	const declaredWin = store.handleUrls(
		raceTabId,
		["https://race.example/favicon.ico"],
		"https://race.example/p",
		raceDeps,
	);
	releaseFirst();
	await Promise.all([pendingFallback, declaredWin]);
	assert.equal(raceCalls, 2);
	assert.ok(
		store.get(raceTabId),
		"handleUrls racing ensureOriginFallback on /favicon.ico must populate favicon",
	);
	assert.equal(raceChanges, 1);

	// Regression m1: same-origin cache & in-flight entries must never satisfy a
	// cross-origin tab without running cross-origin fetch/DNS validation.
	const splitSeen = [];
	await store.handleUrls(
		8,
		["https://split.internal.test/icon.png"],
		"https://split.internal.test/dashboard",
		{
			fetchBytes: async (url, _signal, pageOrigin) => {
				splitSeen.push({ url, pageOrigin });
				return pngA;
			},
			decodeBuffer: decoder.decodeBuffer,
			isLive: () => true,
			currentUrl: () => "https://split.internal.test/dashboard",
			onChange: () => {},
		},
	);
	await store.handleUrls(
		9,
		["https://split.internal.test/icon.png"],
		"https://other-site.example/page",
		{
			fetchBytes: async (url, _signal, pageOrigin) => {
				splitSeen.push({ url, pageOrigin });
				// Cross-origin fetch fails DNS check -> returns null (and fallback fails too).
				return null;
			},
			decodeBuffer: decoder.decodeBuffer,
			isLive: () => true,
			currentUrl: () => "https://other-site.example/page",
			onChange: () => {},
		},
	);
	assert.deepEqual(
		splitSeen,
		[
			{
				url: "https://split.internal.test/icon.png",
				pageOrigin: "https://split.internal.test",
			},
			{
				url: "https://split.internal.test/icon.png",
				pageOrigin: "https://other-site.example",
			},
			{
				url: "https://other-site.example/favicon.ico",
				pageOrigin: "https://other-site.example",
			},
		],
		"cross-origin tab must NOT reuse same-origin Tier 2 URL cache",
	);
	assert.equal(
		store.get(9),
		undefined,
		"blocked cross-origin tab must not inherit same-origin cached favicon",
	);

	// Concurrent in-flight isolation: same-origin and cross-origin tabs for the
	// same URL must NOT coalesce onto the same in-flight slot.
	let releaseSplitInflight = () => {};
	const splitInflightGate = new Promise((resolve) => {
		releaseSplitInflight = resolve;
	});
	const inflightSeen = [];
	const pSameInflight = store.handleUrls(
		18,
		["https://split-live.internal.test/icon.png"],
		"https://split-live.internal.test/app",
		{
			fetchBytes: async (url, _signal, pageOrigin) => {
				inflightSeen.push({ url, pageOrigin });
				await splitInflightGate;
				return pngA;
			},
			decodeBuffer: decoder.decodeBuffer,
			isLive: () => true,
			currentUrl: () => "https://split-live.internal.test/app",
			onChange: () => {},
		},
	);
	const pCrossInflight = store.handleUrls(
		19,
		["https://split-live.internal.test/icon.png"],
		"https://untrusted.example/page",
		{
			fetchBytes: async (url, _signal, pageOrigin) => {
				inflightSeen.push({ url, pageOrigin });
				return null;
			},
			decodeBuffer: decoder.decodeBuffer,
			isLive: () => true,
			currentUrl: () => "https://untrusted.example/page",
			onChange: () => {},
		},
	);
	releaseSplitInflight();
	await Promise.all([pSameInflight, pCrossInflight]);
	assert.ok(
		inflightSeen.some(
			(e) =>
				e.url === "https://split-live.internal.test/icon.png" &&
				e.pageOrigin === "https://untrusted.example",
		),
		"cross-origin tab must issue its own fetch instead of joining same-origin inflight slot",
	);
	assert.ok(store.get(18));
	assert.equal(store.get(19), undefined);

	// onNavigate to cached origin seeds immediately with zero fetch.
	assert.equal(store.onNavigate(6, "https://alpha.example/settings"), true);
	assert.equal(store.get(6), url1);

	// Regression m3: newly inserted favicon must never be self-evicted even when
	// pinned tabs already exceed FAVICON_MEMORY_MAX_BYTES (4 MiB).
	const heavyStore = new TabFaviconStore();
	const padLen = 15_500;
	const heavyTabsNeeded = Math.ceil(FAVICON_MEMORY_MAX_BYTES / padLen) + 2;
	for (let i = 0; i < heavyTabsNeeded; i++) {
		const tag = `t${i}`;
		const payload = `<svg xmlns="http://www.w3.org/2000/svg"><desc>${tag}${"x".repeat(padLen - tag.length)}</desc></svg>`;
		const dataUrl = `data:image/svg+xml;base64,${Buffer.from(payload).toString("base64")}`;
		await heavyStore.handleUrls(
			5000 + i,
			[dataUrl],
			`https://heavy-${i}.example/`,
			{
				fetchBytes: async () => null,
				decodeBuffer: decoder.decodeBuffer,
				isLive: () => true,
				currentUrl: () => `https://heavy-${i}.example/`,
				onChange: () => {},
			},
		);
	}
	const lastHeavyUrl = heavyStore.get(5000 + heavyTabsNeeded - 1);
	assert.ok(
		lastHeavyUrl,
		"newly inserted entry must not be self-evicted when pinned memory > 4 MiB",
	);
	assert.ok(heavyStore.resolveFavicon(parseFaviconUrl(lastHeavyUrl)));

	// LRU eviction caps unpinned keys while keeping live pinned tab keys intact.
	const pinnedKey = parseFaviconUrl(store.get(1));
	assert.ok(pinnedKey);
	for (let i = 0; i < FAVICON_MEMORY_MAX_UNPINNED + 20; i++) {
		const svg = new TextEncoder().encode(
			`<svg xmlns="http://www.w3.org/2000/svg"><circle r="${i + 1}"/></svg>`,
		);
		const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
		await store.handleUrls(1000 + i, [dataUrl], `https://lru-${i}.example/`, {
			fetchBytes: async () => null,
			decodeBuffer: decoder.decodeBuffer,
			isLive: () => true,
			currentUrl: () => `https://lru-${i}.example/`,
			onChange: () => {},
		});
		store.forget(1000 + i);
	}
	assert.ok(
		store.resolveFavicon(pinnedKey),
		"live pinned tab favicon must never be evicted by LRU pressure",
	);
});

test("TabFaviconStore persists origin-only disk cache (0600), survives restart, handles corrupt files, and honors clear/clearOrigin", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lo-favicon-disk-"));
	const filePath = join(dir, "browser-favicons.json");
	const decoder = makeFakeDecoder();
	const pngBytes = makePng(16, 16, [12, 99, 180, 255]);
	const svgText =
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';

	try {
		const store1 = new TabFaviconStore({ filePath });
		await store1.handleUrls(
			10,
			[`data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`],
			"https://bank.example/accounts/secret?token=xyz#frag",
			{
				fetchBytes: async () => null,
				decodeBuffer: decoder.decodeBuffer,
				isLive: () => true,
				currentUrl: () => "https://bank.example/accounts/secret?token=xyz#frag",
				onChange: () => {},
			},
		);
		await store1.handleUrls(
			11,
			[`data:image/svg+xml;base64,${Buffer.from(svgText).toString("base64")}`],
			"https://docs.example/private/path?code=123",
			{
				fetchBytes: async () => null,
				decodeBuffer: decoder.decodeBuffer,
				isLive: () => true,
				currentUrl: () => "https://docs.example/private/path?code=123",
				onChange: () => {},
			},
		);
		await store1.handleUrls(
			12,
			[
				`data:image/webp;base64,${Buffer.from(makeWebpVp8L(24, 24)).toString("base64")}`,
			],
			"https://webp.example/page",
			{
				fetchBytes: async () => null,
				decodeBuffer: decoder.decodeBuffer,
				isLive: () => true,
				currentUrl: () => "https://webp.example/page",
				onChange: () => {},
			},
		);
		await store1.handleUrls(
			13,
			[
				`data:image/gif;base64,${Buffer.from(makeGif(16, 16)).toString("base64")}`,
			],
			"https://gif.example/page",
			{
				fetchBytes: async () => null,
				decodeBuffer: decoder.decodeBuffer,
				isLive: () => true,
				currentUrl: () => "https://gif.example/page",
				onChange: () => {},
			},
		);
		store1.flush();

		// Regression N1: identical origin bytes must skip redundant disk write.
		rmSync(filePath);
		await store1.handleUrls(
			10,
			[`data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`],
			"https://bank.example/other-path",
			{
				fetchBytes: async () => null,
				decodeBuffer: decoder.decodeBuffer,
				isLive: () => true,
				currentUrl: () => "https://bank.example/other-path",
				onChange: () => {},
			},
		);
		store1.flush();
		let existsAfterIdentical = true;
		try {
			statSync(filePath);
		} catch {
			existsAfterIdentical = false;
		}
		assert.equal(
			existsAfterIdentical,
			false,
			"re-saving identical origin bytes must skip redundant disk write",
		);
		// Re-write disk cache with changed bytes so subsequent restart checks read it.
		await store1.handleUrls(
			10,
			[
				`data:image/png;base64,${Buffer.from(makePng(16, 16, [13, 99, 180, 255])).toString("base64")}`,
			],
			"https://bank.example/updated",
			{
				fetchBytes: async () => null,
				decodeBuffer: decoder.decodeBuffer,
				isLive: () => true,
				currentUrl: () => "https://bank.example/updated",
				onChange: () => {},
			},
		);
		store1.flush();

		const rawText = readFileSync(filePath, "utf8");
		assert.equal(
			statSync(filePath).mode & 0o777,
			0o600,
			"browser-favicons.json must be mode 0600",
		);
		assert.ok(
			!rawText.includes("secret"),
			"disk cache must never store URL paths",
		);
		assert.ok(
			!rawText.includes("token="),
			"disk cache must never store queries",
		);
		assert.ok(
			!rawText.includes("code=123"),
			"disk cache must never store callback params",
		);
		const parsed = JSON.parse(rawText);
		assert.equal(parsed.version, 1);
		assert.deepEqual(parsed.entries.map((e) => e.origin).sort(), [
			"https://bank.example",
			"https://docs.example",
			"https://gif.example",
			"https://webp.example",
		]);

		// Cold restart loads persistent cache (PNG, SVG, WebP, GIF) and seeds restored tabs synchronously.
		const store2 = new TabFaviconStore({ filePath });
		assert.equal(
			store2.seedFromOriginCache(20, "https://bank.example/any"),
			true,
		);
		assert.equal(
			store2.seedFromOriginCache(21, "https://docs.example/any"),
			true,
		);
		assert.equal(
			store2.seedFromOriginCache(22, "https://webp.example/any"),
			true,
		);
		assert.equal(
			store2.seedFromOriginCache(23, "https://gif.example/any"),
			true,
		);
		const bankKey = parseFaviconUrl(store2.get(20));
		const docsKey = parseFaviconUrl(store2.get(21));
		const webpKey = parseFaviconUrl(store2.get(22));
		const gifKey = parseFaviconUrl(store2.get(23));
		assert.equal(store2.resolveFavicon(bankKey)?.contentType, "image/png");
		assert.equal(store2.resolveFavicon(docsKey)?.contentType, "image/svg+xml");
		assert.equal(store2.resolveFavicon(webpKey)?.contentType, "image/webp");
		assert.equal(store2.resolveFavicon(gifKey)?.contentType, "image/gif");

		// clearOrigin drops only bank.example synchronously on disk and in memory.
		assert.equal(store2.clearOrigin("https://bank.example"), true);
		assert.equal(store2.get(20), undefined);
		assert.equal(store2.resolveFavicon(bankKey), null);
		assert.ok(store2.get(21));
		const afterOriginDisk = JSON.parse(readFileSync(filePath, "utf8"));
		assert.deepEqual(afterOriginDisk.entries.map((e) => e.origin).sort(), [
			"https://docs.example",
			"https://gif.example",
			"https://webp.example",
		]);

		// clear drops everything synchronously on disk and in memory.
		assert.equal(store2.clear(), true);
		assert.equal(store2.get(21), undefined);
		assert.equal(store2.resolveFavicon(docsKey), null);
		assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")).entries, []);

		// Corrupt JSON and poisoned entries on disk never throw or admit bad data.
		writeFileSync(filePath, "{not valid json", "utf8");
		const storeCorrupt = new TabFaviconStore({ filePath });
		assert.equal(
			storeCorrupt.seedFromOriginCache(30, "https://bank.example/"),
			false,
		);

		writeFileSync(
			filePath,
			JSON.stringify({
				version: 1,
				entries: [
					{
						origin: "https://evil.example/with-path",
						contentType: "image/png",
						data: Buffer.from(pngBytes).toString("base64"),
						savedAt: Date.now(),
					},
					{
						origin: "https://xss.example",
						contentType: "image/svg+xml",
						data: Buffer.from("<svg><script>alert(1)</script></svg>").toString(
							"base64",
						),
						savedAt: Date.now(),
					},
					{
						origin: "https://anim-webp.example",
						contentType: "image/webp",
						data: Buffer.from(makeWebpVp8X(32, 32, 0x02)).toString("base64"),
						savedAt: Date.now(),
					},
					{
						origin: "https://commented-svg.example",
						contentType: "image/svg+xml",
						data: Buffer.from(
							'<?xml version="1.0"?><!-- strip me --><svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>',
						).toString("base64"),
						savedAt: Date.now(),
					},
				],
			}),
			"utf8",
		);
		chmodSync(filePath, 0o600);
		const storePoison = new TabFaviconStore({ filePath });
		assert.equal(
			storePoison.seedFromOriginCache(31, "https://evil.example/"),
			false,
		);
		assert.equal(
			storePoison.seedFromOriginCache(32, "https://xss.example/"),
			false,
		);
		assert.equal(
			storePoison.seedFromOriginCache(33, "https://anim-webp.example/"),
			false,
			"animated VP8X WebP poisoned on disk must be rejected",
		);
		// Regression m5: loadFromDisk must store trimmed/sanitized SVG bytes, not raw bytes.
		assert.equal(
			storePoison.seedFromOriginCache(34, "https://commented-svg.example/"),
			true,
		);
		const sanitizedDiskSvg = storePoison.resolveFavicon(
			parseFaviconUrl(storePoison.get(34)),
		);
		const sanitizedDiskSvgText = new TextDecoder().decode(
			sanitizedDiskSvg?.bytes ?? new Uint8Array(),
		);
		assert.ok(sanitizedDiskSvgText.startsWith("<svg"));
		assert.ok(
			!sanitizedDiskSvgText.includes("<!--"),
			"loadFromDisk must store sanitized SVG bytes without comments or XML decl",
		);
		assert.ok(!sanitizedDiskSvgText.includes("<?xml"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
