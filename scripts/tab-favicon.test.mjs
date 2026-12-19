/**
 * Unit tests for main-owned tab favicon selection, sniffing, sanitization, and
 * per-tab lifecycle (`src/main/browser/tab-favicon.ts`).
 *
 * Pure TypeScript bundled via esbuild — zero Electron launch required.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { build } from "esbuild";

const bundle = await build({
	stdin: {
		contents: 'export * from "./src/main/browser/tab-favicon";',
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const {
	MAX_FAVICON_CANDIDATES,
	MAX_FAVICON_DATA_URL_CHARS,
	MAX_FAVICON_INPUT_BYTES,
	MAX_FAVICON_OUTPUT_BYTES,
	TabFaviconStore,
	extractIcoImage,
	originOf,
	parseJpegDimensions,
	parsePngDimensions,
	sanitizeFaviconToDataUrl,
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
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // RGBA
	const rowLen = 1 + width * 4;
	const raw = Buffer.alloc(rowLen * height);
	for (let y = 0; y < height; y++) {
		const row = y * rowLen;
		raw[row] = 0; // filter None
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

/** Build a minimal 24-byte PNG header with arbitrary IHDR dimensions. */
function makePngHeader(width, height) {
	const buf = Buffer.alloc(24);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
	buf.writeUInt32BE(13, 8);
	buf.write("IHDR", 12, "ascii");
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	return new Uint8Array(buf);
}

/** Build a minimal JPEG byte stream containing an APP0 segment and an SOF marker. */
function makeJpeg(width, height, sofMarker = 0xc0) {
	// SOI (FF D8), APP0 (FF E0, len 4, 2 payload bytes), SOF (FF C0/C1/C2, len 11), EOI (FF D9)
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
		0x08, // precision
		(height >> 8) & 0xff,
		height & 0xff,
		(width >> 8) & 0xff,
		width & 0xff,
		0x01, // 1 component
		0x01,
		0x11,
		0x00,
		0xff,
		0xd9,
	]);
	return new Uint8Array(buf);
}

/** Build an ICO container holding one or more `{ width, height, payload }` entries. */
function makeIco(entries) {
	const headerSize = 6 + entries.length * 16;
	let totalSize = headerSize;
	for (const entry of entries) totalSize += entry.payload.byteLength;
	const out = Buffer.alloc(totalSize);
	out.writeUInt16LE(0, 0); // reserved
	out.writeUInt16LE(1, 2); // type = ICO
	out.writeUInt16LE(entries.length, 4);

	let offset = headerSize;
	for (let i = 0; i < entries.length; i++) {
		const { width, height, payload } = entries[i];
		const dir = 6 + i * 16;
		out[dir] = width === 256 ? 0 : width;
		out[dir + 1] = height === 256 ? 0 : height;
		out.writeUInt16LE(1, dir + 4); // planes
		out.writeUInt16LE(32, dir + 6); // bpp
		out.writeUInt32LE(payload.byteLength, dir + 8);
		out.writeUInt32LE(offset, dir + 12);
		Buffer.from(payload).copy(out, offset);
		offset += payload.byteLength;
	}
	return new Uint8Array(out);
}

/** Build an uncompressed 32bpp BI_RGB DIB payload (bottom-up rows) for an ICO entry. */
function make32bppDib(width, height, topDownRowsBgra) {
	const rowBytes = width * 4;
	const payload = Buffer.alloc(40 + rowBytes * height);
	payload.writeUInt32LE(40, 0); // biSize
	payload.writeInt32LE(width, 4);
	payload.writeInt32LE(height * 2, 8); // XOR + AND combined height
	payload.writeUInt16LE(1, 12); // planes
	payload.writeUInt16LE(32, 14); // bitCount
	payload.writeUInt32LE(0, 16); // BI_RGB
	// Store bottom-up in DIB payload.
	for (let y = 0; y < height; y++) {
		const srcRow = topDownRowsBgra[height - 1 - y];
		Buffer.from(srcRow).copy(payload, 40 + y * rowBytes);
	}
	return new Uint8Array(payload);
}

/** Mock NativeImage decoder honoring dimensions, resize, and real PNG output. */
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
			if (png) return wrap(png.width, png.height, [10, 20, 30, 255]);
			const jpg = parseJpegDimensions(bytes, 1024);
			if (jpg) return wrap(jpg.width, jpg.height, [40, 50, 60, 255]);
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

/* ---- URL & data-URL candidate selection ---------------------------------- */

test("selectFaviconCandidates accepts strict raster data URLs and rejects SVG, non-base64, and oversized data URLs", () => {
	const pngBytes = makePng(16, 16);
	const validData = `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`;
	const svgData = `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`;
	const nonBase64 = "data:image/png,not-base64";
	const tooLongChars = `data:image/png;base64,${"A".repeat(MAX_FAVICON_DATA_URL_CHARS)}`;
	const tooLargeDecoded = `data:image/png;base64,${Buffer.alloc(MAX_FAVICON_INPUT_BYTES + 1).toString("base64")}`;

	const picked = selectFaviconCandidates(
		[svgData, nonBase64, tooLongChars, tooLargeDecoded, 42, null, validData],
		"https://app.example/dashboard",
	);
	assert.equal(picked.length, 1);
	assert.equal(picked[0].kind, "data");
	assert.deepEqual(picked[0].bytes, pngBytes);
});

test("selectFaviconCandidates enforces same-origin HTTP(S), rejects credentials/other schemes/SVG, and bounds to 16 entries", () => {
	const pageUrl = "https://app.example:8443/home";
	const candidates = selectFaviconCandidates(
		[
			"https://other.example:8443/favicon.ico",
			"http://app.example:8443/favicon.ico",
			"https://user:pass@app.example:8443/favicon.png",
			"file:///etc/passwd",
			"javascript:alert(1)",
			"blob:https://app.example:8443/1234",
			"https://app.example:8443/icon.svg",
			"https://app.example:8443/icon.SVG?v=2",
			`https://app.example:8443/${"a".repeat(2040)}.png`,
			"https://app.example:8443/first.png",
			"https://app.example:8443/second.ico",
		],
		pageUrl,
	);
	assert.deepEqual(
		candidates.map((c) => c.sourceUrl),
		[
			"https://app.example:8443/first.png",
			"https://app.example:8443/second.ico",
		],
	);
	assert.equal(
		selectFaviconCandidate(["https://app.example:8443/first.png"], pageUrl)
			?.sourceUrl,
		"https://app.example:8443/first.png",
	);

	// Entries beyond index 15 are ignored even if valid.
	const padded = [
		...Array.from(
			{ length: MAX_FAVICON_CANDIDATES },
			(_, i) => `https://other.example/${i}.png`,
		),
		"https://app.example:8443/after-cap.png",
	];
	assert.deepEqual(selectFaviconCandidates(padded, pageUrl), []);
	assert.equal(originOf("about:blank"), null);
	assert.equal(originOf("file:///tmp/a.html"), null);
	assert.equal(originOf(pageUrl), "https://app.example:8443");
});

/* ---- binary sniffers & sanitizer ----------------------------------------- */

test("PNG and JPEG dimension sniffers accept valid images and reject >512, 0, or malformed payloads", () => {
	assert.deepEqual(parsePngDimensions(makePng(16, 24)), {
		width: 16,
		height: 24,
	});
	assert.equal(parsePngDimensions(makePngHeader(512, 512))?.width, 512);
	assert.equal(parsePngDimensions(makePngHeader(513, 16)), null);
	assert.equal(parsePngDimensions(makePngHeader(0, 16)), null);
	assert.equal(parsePngDimensions(new Uint8Array(10)), null);

	assert.deepEqual(parseJpegDimensions(makeJpeg(32, 48, 0xc0)), {
		width: 32,
		height: 48,
	});
	assert.deepEqual(parseJpegDimensions(makeJpeg(64, 64, 0xc2)), {
		width: 64,
		height: 64,
	});
	assert.equal(parseJpegDimensions(makeJpeg(513, 32)), null);
	assert.equal(parseJpegDimensions(makeJpeg(0, 32)), null);
	// JPEG with SOI + EOI and no SOF marker is rejected.
	assert.equal(
		parseJpegDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
		null,
	);
});

test("extractIcoImage picks largest PNG entry <=256, decodes 32bpp DIB bottom-up to top-down BGRA, and rejects malformed ICOs", () => {
	const png16 = makePng(16, 16);
	const png48 = makePng(48, 48);
	const multiIco = makeIco([
		{ width: 16, height: 16, payload: png16 },
		{ width: 48, height: 48, payload: png48 },
	]);
	const extractedPng = extractIcoImage(multiIco);
	assert.equal(extractedPng?.kind, "png");
	assert.equal(extractedPng?.width, 48);
	assert.equal(extractedPng?.height, 48);

	// 2x2 32bpp DIB ICO: row 0 (top) is blue BGRA=[255,0,0,255], row 1 (bottom) is red BGRA=[0,0,255,255].
	const topRow = [255, 0, 0, 255, 255, 0, 0, 255];
	const bottomRow = [0, 0, 255, 255, 0, 0, 255, 255];
	const dibIco = makeIco([
		{ width: 2, height: 2, payload: make32bppDib(2, 2, [topRow, bottomRow]) },
	]);
	const extractedDib = extractIcoImage(dibIco);
	assert.equal(extractedDib?.kind, "bitmap");
	assert.equal(extractedDib?.width, 2);
	assert.equal(extractedDib?.height, 2);
	assert.deepEqual(
		Array.from(extractedDib.bgra),
		[...topRow, ...bottomRow],
		"bottom-up DIB rows must be flipped to top-down BGRA",
	);

	// Truncated ICO entry offset+size out of bounds must be rejected.
	const truncated = multiIco.slice(0, multiIco.byteLength - 4);
	assert.equal(extractIcoImage(truncated), null);

	// Truncated 32bpp DIB payload (fewer bytes than header + pixels) is rejected.
	const badDib = makeIco([
		{
			width: 4,
			height: 4,
			payload: make32bppDib(4, 4, Array(4).fill(Array(16).fill(255))).slice(
				0,
				50,
			),
		},
	]);
	assert.equal(extractIcoImage(badDib), null);
});

test("sanitizeFaviconToDataUrl rejects SVG/HTML/GIF/WEBP, resizes >32 proportionally, and enforces <=8192 byte PNG output", () => {
	const decoder = makeFakeDecoder();

	for (const bad of [
		Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
		Buffer.from([
			0xef,
			0xbb,
			0xbf,
			0x20,
			0x0a,
			...Buffer.from("<?xml version='1.0'?><svg/>"),
		]),
		Buffer.from("<!doctype html><html></html>"),
		Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;"),
		Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 "),
	]) {
		assert.equal(
			sanitizeFaviconToDataUrl(new Uint8Array(bad), decoder),
			null,
			"non-allowlisted format must be rejected before decode",
		);
	}

	// 64x32 PNG resizes proportionally to 32x16.
	const wideUrl = sanitizeFaviconToDataUrl(makePng(64, 32), decoder);
	assert.ok(wideUrl?.startsWith("data:image/png;base64,"));
	assert.deepEqual(decoder.resizeCalls.at(-1), {
		width: 32,
		height: 16,
		quality: "best",
	});
	const wideDecoded = Buffer.from(
		wideUrl.slice("data:image/png;base64,".length),
		"base64",
	);
	assert.deepEqual(parsePngDimensions(new Uint8Array(wideDecoded)), {
		width: 32,
		height: 16,
	});

	// 48x96 JPEG resizes proportionally to 16x32.
	const tallUrl = sanitizeFaviconToDataUrl(makeJpeg(48, 96), decoder);
	assert.ok(tallUrl?.startsWith("data:image/png;base64,"));
	assert.deepEqual(decoder.resizeCalls.at(-1), {
		width: 16,
		height: 32,
		quality: "best",
	});

	// 32bpp DIB ICO passes through decodeBitmap.
	const dibIco = makeIco([
		{
			width: 2,
			height: 2,
			payload: make32bppDib(2, 2, [
				[255, 0, 0, 255, 255, 0, 0, 255],
				[0, 255, 0, 255, 0, 255, 0, 255],
			]),
		},
	]);
	const dibUrl = sanitizeFaviconToDataUrl(dibIco, decoder);
	assert.ok(dibUrl?.startsWith("data:image/png;base64,"));
	assert.equal(decoder.bitmapCalls.length, 1);

	// 32bpp DIB ICO semi-transparent and zero-alpha pixels are premultiplied for createFromBitmap.
	const semiTransparentDibIco = makeIco([
		{
			width: 2,
			height: 2,
			payload: make32bppDib(2, 2, [
				// top row: semi-transparent red [0, 0, 128, 128], fully transparent with non-zero RGB [200, 150, 100, 0]
				[0, 0, 128, 128, 200, 150, 100, 0],
				// bottom row: semi-transparent [255, 128, 64, 128], opaque [10, 20, 30, 255]
				[255, 128, 64, 128, 10, 20, 30, 255],
			]),
		},
	]);
	const semiUrl = sanitizeFaviconToDataUrl(semiTransparentDibIco, decoder);
	assert.ok(semiUrl?.startsWith("data:image/png;base64,"));
	assert.equal(decoder.bitmapCalls.length, 2);
	assert.deepEqual(
		Array.from(decoder.bitmapCalls[1].bgra),
		[0, 0, 64, 128, 0, 0, 0, 0, 128, 64, 32, 128, 10, 20, 30, 255],
	);

	// Output PNG > 8192 bytes is rejected.
	const oversizedOutput = makeFakeDecoder({
		overridePng: () => new Uint8Array(MAX_FAVICON_OUTPUT_BYTES + 1),
	});
	assert.equal(
		sanitizeFaviconToDataUrl(makePng(16, 16), oversizedOutput),
		null,
	);

	// Corrupted non-PNG output from toPNG() is rejected.
	const badOutput = makeFakeDecoder({
		overridePng: () => new Uint8Array(Buffer.from("not-a-png")),
	});
	assert.equal(sanitizeFaviconToDataUrl(makePng(16, 16), badOutput), null);
});

/* ---- TabFaviconStore lifecycle & concurrency ----------------------------- */

test("TabFaviconStore handles fallback candidates, dedupe, same-origin vs cross-origin navigation, stale fetch cancellation, onGone, and forget", async () => {
	const store = new TabFaviconStore();
	const decoder = makeFakeDecoder();
	const pngA = makePng(16, 16, [10, 20, 200, 255]);
	const pngB = makePng(16, 16, [200, 30, 10, 255]);

	assert.deepEqual(store.viewFor(7), {});
	assert.equal(Object.hasOwn(store.viewFor(7), "favicon"), false);

	let current = "https://site.test/page1";
	let changes = 0;
	const fetched = [];
	const baseDeps = {
		decodeBuffer: decoder.decodeBuffer,
		decodeBitmap: decoder.decodeBitmap,
		isLive: () => true,
		currentUrl: () => current,
		onChange: () => {
			changes += 1;
		},
	};

	// Candidate 0 returns SVG bytes despite .png URL; candidate 1 succeeds.
	await store.handleUrls(
		7,
		[
			"https://site.test/fake-svg.png",
			"https://site.test/real.png",
			"https://site.test/unused.png",
		],
		current,
		{
			...baseDeps,
			fetchBytes: async (url) => {
				fetched.push(url);
				if (url.endsWith("fake-svg.png")) {
					return new Uint8Array(Buffer.from("<svg/>"));
				}
				return pngA;
			},
		},
	);
	assert.deepEqual(fetched, [
		"https://site.test/fake-svg.png",
		"https://site.test/real.png",
	]);
	const firstIcon = store.get(7);
	assert.ok(firstIcon?.startsWith("data:image/png;base64,"));
	assert.deepEqual(store.viewFor(7), { favicon: firstIcon });
	assert.equal(changes, 1);

	// Re-emitting the same remote sourceUrl on the same origin skips fetch.
	fetched.length = 0;
	await store.handleUrls(7, ["https://site.test/real.png"], current, {
		...baseDeps,
		fetchBytes: async (url) => {
			fetched.push(url);
			return pngA;
		},
	});
	assert.deepEqual(fetched, []);
	assert.equal(changes, 1);

	// Re-emitting a different URL that produces the exact same dataUrl does not call onChange.
	await store.handleUrls(7, ["https://site.test/real-copy.png"], current, {
		...baseDeps,
		fetchBytes: async () => pngA,
	});
	assert.equal(changes, 1);

	// Same-origin navigation keeps stored favicon and aborts any in-flight fetch.
	let abortedSignal = null;
	let resolveStale = () => {};
	const pendingFetch = store.handleUrls(
		7,
		["https://site.test/slow.png"],
		current,
		{
			...baseDeps,
			fetchBytes: (_url, signal) => {
				abortedSignal = signal;
				return new Promise((resolve) => {
					resolveStale = () => resolve(pngB);
				});
			},
		},
	);
	current = "https://site.test/page2";
	assert.equal(store.onNavigate(7, current), false);
	assert.equal(abortedSignal?.aborted, true);
	resolveStale();
	await pendingFetch;
	assert.equal(
		store.get(7),
		firstIcon,
		"stale fetch after navigation discarded",
	);
	assert.equal(changes, 1);

	// Cross-origin navigation clears stored favicon and returns true.
	current = "https://other.test/";
	assert.equal(store.onNavigate(7, current), true);
	assert.equal(store.get(7), undefined);
	assert.deepEqual(store.viewFor(7), {});

	// Inline data URL works and is cleared by onGone and forget.
	const dataUrl = `data:image/png;base64,${Buffer.from(pngB).toString("base64")}`;
	await store.handleUrls(7, [dataUrl], current, {
		...baseDeps,
		fetchBytes: async () => {
			throw new Error("data URL must not call fetchBytes");
		},
	});
	assert.ok(store.get(7)?.startsWith("data:image/png;base64,"));
	assert.equal(changes, 2);
	assert.equal(store.onGone(7), true);
	assert.equal(store.onGone(7), false);
	assert.equal(store.get(7), undefined);

	// forget() aborts in-flight fetch and drops stored entry.
	let forgetSignal = null;
	let releaseForgotten = () => {};
	const forgotten = store.handleUrls(
		7,
		["https://other.test/icon.png"],
		current,
		{
			...baseDeps,
			fetchBytes: (_url, signal) => {
				forgetSignal = signal;
				return new Promise((resolve) => {
					releaseForgotten = () => resolve(pngA);
				});
			},
		},
	);
	store.forget(7);
	assert.equal(forgetSignal?.aborted, true);
	releaseForgotten();
	await forgotten;
	assert.equal(store.get(7), undefined);
	assert.equal(changes, 2);
});
