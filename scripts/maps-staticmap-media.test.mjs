import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { build } from "esbuild";

/**
 * S-4 / S-2 / S-6 / M2 transport boundary regression tests:
 * - `maps.staticmap` in `src/main/desktop-media.ts`: closed inner schema matching
 *   agent-server `MapsStaticMapRequest` (strict `.strict()` fields, center<->zoom
 *   pairing, >=1 marker/route/center, marker label regex & max 8, no `scale`/`format`
 *   /`url`), 16 KiB serialized body cap, streaming response reader capped at
 *   2,500,000 bytes (aborts/cancels chunked body BEFORE buffering unbounded bytes,
 *   refuses oversized Content-Length up front), exact `image/png` MIME essence and
 *   PNG 8-byte signature check.
 * - `location-api.ts`: `postLocationCancel` exact `{op:"location.cancel", session_id,
 *   request_id}` body (mapped by `desktopEndpoint` to `/v1/desktop/location-cancel`),
 *   `postLocationConsentUpdate` restricted to `network_approx`, `fetchStaticMapObjectUrl`
 *   validates body + byte cap BEFORE IPC and forces `image/png` Blob MIME.
 */

const mainBundle = await build({
	stdin: {
		contents: [
			'export { requestDesktopMediaOutcome, isStaticMapJsonWithinCap } from "./src/main/desktop-media";',
			'export { desktopEndpoint, desktopRequestSchema, mapsStaticMapRequestSchema } from "./src/shared/desktop-contract";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	logLevel: "silent",
	plugins: [
		{
			name: "electron-fixture",
			setup(b) {
				b.onResolve({ filter: /^electron$/ }, () => ({
					path: "electron",
					namespace: "fixture",
				}));
				b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
					contents:
						"export const app = { getPath: () => '/nonexistent' }; export const shell = {}; export const ipcMain = { handle() {}, on() {} }; export class BrowserWindow {} export class Notification {}",
					loader: "js",
				}));
			},
		},
	],
});

const mm = await import(
	`data:text/javascript;base64,${Buffer.from(mainBundle.outputFiles[0].text).toString("base64")}`
);

const apiBundle = await build({
	stdin: {
		contents:
			'export { fetchStaticMapObjectUrl, postLocationCancel, postLocationConsentUpdate, hasElectronLocationTransport, hasElectronMediaTransport } from "./src/renderer/src/shared/api/local-operator/location-api";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	logLevel: "silent",
	plugins: [
		{
			name: "desktop-api-spy",
			setup(b) {
				b.onResolve({ filter: /desktop-api$/ }, () => ({
					path: "desktop-api",
					namespace: "spy",
				}));
				b.onLoad({ filter: /.*/, namespace: "spy" }, () => ({
					contents: `
export const desktopMedia = async (req, bytes) => {
  globalThis.__dmCalls.push({ req, bytes });
  return globalThis.__dmImpl(req, bytes);
};
export const desktopRequest = async (req) => {
  globalThis.__drCalls.push(req);
  return globalThis.__drImpl(req);
};
export const desktopResult = async (req) => {
  globalThis.__drCalls.push(req);
  return globalThis.__drImpl(req);
};
`,
					loader: "js",
				}));
			},
		},
	],
});

const ma = await import(
	`data:text/javascript;base64,${Buffer.from(apiBundle.outputFiles[0].text).toString("base64")}`
);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function pngBytes(extra = 64) {
	return Buffer.concat([
		PNG_MAGIC,
		Buffer.from("IHDR\x00\x00\x00\x01"),
		Buffer.alloc(extra, 7),
	]);
}

const VALID_REQ = {
	size: "card",
	center: { lat: 43.6532, lng: -79.3832 },
	zoom: 14,
	markers: [{ lat: 43.6532, lng: -79.3832, color: "red", label: "A" }],
};

async function withServer(handler, fn) {
	const hits = [];
	const server = createServer((req, res) => {
		hits.push(req);
		handler(req, res);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const origin = `http://127.0.0.1:${server.address().port}`;
	try {
		await fn(origin, hits);
	} finally {
		server.closeAllConnections?.();
		server.close();
		await once(server, "close");
	}
}

test("S-4 schema: closed inner request rejects url/scale/format/extra keys, bad markers, center<->zoom pairing locally", () => {
	const schema = mm.mapsStaticMapRequestSchema;
	assert.equal(schema.safeParse(VALID_REQ).success, true);
	for (const bad of [
		{ ...VALID_REQ, url: "http://evil.test" },
		{ ...VALID_REQ, scale: 2 },
		{ ...VALID_REQ, format: "png" },
		{ ...VALID_REQ, extra: 1 },
		{ ...VALID_REQ, center: { lat: 43.65, lng: -79.38, z: 1 } },
		{ center: { lat: 43.65, lng: -79.38 } }, // center without zoom
		{ zoom: 14, markers: [{ lat: 1, lng: 2 }] }, // zoom without center
		{}, // no marker/route/center (staticmap_needs_marker_or_route)
		{ markers: Array.from({ length: 9 }, () => ({ lat: 1, lng: 2 })) },
		{ markers: [{ lat: 1, lng: 2, label: "ab" }] },
		{ markers: [{ lat: 1, lng: 2, label: "a" }] }, // lowercase not in /^[A-Z0-9]$/
		{ markers: [{ lat: 91, lng: 2 }] },
		{ markers: [{ lat: 1, lng: 2, url: "https://evil.test" }] },
		{
			route: {
				origin: { lat: 43.65 }, // lat without lng
				destination: { lat: 43.7, lng: -79.4 },
			},
		},
		{
			route: {
				origin: { lat: 43.65, lng: -79.4, place_id: "ChIJ1" }, // two kinds
				destination: { place_id: "ChIJ2" },
			},
		},
	]) {
		assert.equal(schema.safeParse(bad).success, false, JSON.stringify(bad));
	}
	// route alone is valid per Go validateStaticMapBody (no center -> no zoom allowed)
	assert.equal(
		schema.safeParse({
			size: "card",
			route: {
				origin: { place_id: "ChIJ1" },
				destination: { address: "1 King St W, Toronto" },
				travel_mode: "WALK",
			},
		}).success,
		true,
	);
	// 16 KiB byte cap boundary exact
	assert.equal(mm.isStaticMapJsonWithinCap("a".repeat(16_384)), true);
	assert.equal(mm.isStaticMapJsonWithinCap("a".repeat(16_385)), false);
});

test("S-2 / S-6 bridge schema: location.consent.update rejects device_gps & device_id; sessionFix rejects cancel_reason; location.provide removed; location.cancel intact", () => {
	for (const bad of [
		{ op: "location.consent.update", scope: "device_gps", enabled: true },
		{
			op: "location.consent.update",
			scope: "network_approx",
			enabled: true,
			device_id: "spoof",
		},
		{
			op: "location.consent.update",
			scope: "network_approx",
			enabled: true,
			extra: 1,
		},
	]) {
		assert.equal(mm.desktopRequestSchema.safeParse(bad).success, false);
	}
	assert.deepEqual(
		mm.desktopEndpoint(
			mm.desktopRequestSchema.parse({
				op: "location.consent.update",
				scope: "network_approx",
				enabled: false,
			}),
		),
		{
			path: "/v1/desktop/location-consent",
			method: "POST",
			body: { scope: "network_approx", enabled: false },
		},
	);
	const validFix = {
		op: "location.sessionFix",
		sessionId: "sess1",
		request_id: "r1",
		nonce: "a".repeat(64),
		lat: 43.65,
		lng: -79.38,
		accuracy_m: 10,
		recorded_at_ms: 1798326807708,
		source: "browser_geolocation",
	};
	assert.equal(
		mm.desktopRequestSchema.safeParse({
			...validFix,
			cancel_reason: "os_denied",
		}).success,
		false,
	);
	assert.equal(
		mm.desktopRequestSchema.safeParse({ ...validFix, nonce: undefined })
			.success,
		false,
	);
	assert.equal(
		mm.desktopRequestSchema.safeParse({
			op: "location.provide",
			session_id: "s",
			request_id: "r",
		}).success,
		false,
	);
	assert.deepEqual(
		mm.desktopEndpoint(
			mm.desktopRequestSchema.parse({
				op: "location.cancel",
				session_id: "sess-1",
				request_id: "req-1",
			}),
		),
		{
			path: "/v1/desktop/location-cancel",
			method: "POST",
			body: { session_id: "sess-1", request_id: "req-1" },
		},
	);
});

test("S-4 relay rejects invalid inner bodies over HTTP with zero server hits", async () => {
	await withServer(
		(_req, res) => {
			res.writeHead(200, { "content-type": "image/png" });
			res.end(pngBytes());
		},
		async (origin, hits) => {
			for (const reqBody of [
				{ ...VALID_REQ, url: "http://evil.test" },
				{ ...VALID_REQ, pad: "A".repeat(10 * 1024 * 1024) },
				{ ...VALID_REQ, scale: 2 },
				{ center: { lat: 43.65, lng: -79.38 } },
				JSON.parse(
					`{"size":"card","__proto__":{"x":1},"center":{"lat":1,"lng":2},"zoom":3}`,
				),
			]) {
				const out = await mm.requestDesktopMediaOutcome(
					{ op: "maps.staticmap", request: reqBody },
					null,
					origin,
					"s3cret",
				);
				assert.equal(out.response.kind, "error");
				assert.equal(out.answered, false);
			}
			assert.equal(
				hits.length,
				0,
				"server must receive zero requests for invalid bodies",
			);
		},
	);
});

test("S-4 relay happy path forwards valid JSON with bearer and returns normalized image/png bytes", async () => {
	const png = pngBytes(100);
	let seen = null;
	await withServer(
		(req, res) => {
			let body = "";
			req.on("data", (c) => {
				body += c;
			});
			req.on("end", () => {
				seen = {
					url: req.url,
					auth: req.headers.authorization,
					ct: req.headers["content-type"],
					body: JSON.parse(body),
				};
				res.writeHead(200, { "content-type": "Image/PNG; charset=binary" });
				res.end(png);
			});
		},
		async (origin) => {
			const out = await mm.requestDesktopMediaOutcome(
				{ op: "maps.staticmap", request: VALID_REQ },
				null,
				origin,
				"s3cret",
			);
			assert.equal(out.response.kind, "bytes");
			assert.equal(out.response.status, 200);
			assert.equal(out.response.mimeType, "image/png");
			assert.equal(Buffer.from(out.response.data).equals(png), true);
			assert.deepEqual(seen, {
				url: "/v1/desktop/maps/staticmap",
				auth: "Bearer s3cret",
				ct: "application/json",
				body: VALID_REQ,
			});
		},
	);
});

test("S-4 relay refuses non-PNG MIME and wrong magic bytes even with image/png header", async () => {
	let mode = "html";
	await withServer(
		(_req, res) => {
			if (mode === "html") {
				res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
				res.end("<html><body>not png</body></html>");
			} else if (mode === "svg") {
				res.writeHead(200, { "content-type": "image/svg+xml" });
				res.end("<svg xmlns='http://www.w3.org/2000/svg'></svg>");
			} else if (mode === "badmagic") {
				res.writeHead(200, { "content-type": "image/png" });
				res.end("NOT_A_PNG_MAGIC_BYTES_AT_ALL");
			} else if (mode === "short") {
				res.writeHead(200, { "content-type": "image/png" });
				res.end("PNG");
			} else {
				res.writeHead(402, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "insufficient_credit" }));
			}
		},
		async (origin) => {
			for (const m of ["html", "svg", "badmagic", "short"]) {
				mode = m;
				const out = await mm.requestDesktopMediaOutcome(
					{ op: "maps.staticmap", request: VALID_REQ },
					null,
					origin,
					"s3cret",
				);
				assert.equal(out.response.kind, "error", m);
				assert.equal(out.response.status, 502, m);
			}
			mode = "credit";
			const out = await mm.requestDesktopMediaOutcome(
				{ op: "maps.staticmap", request: VALID_REQ },
				null,
				origin,
				"s3cret",
			);
			assert.equal(out.response.kind, "error");
			assert.equal(out.response.status, 402);
		},
	);
});

test("S-4 relay Content-Length > 2.5 MB is refused immediately before buffering", async () => {
	let bytesWritten = 0;
	await withServer(
		(_req, res) => {
			res.writeHead(200, {
				"content-type": "image/png",
				"content-length": "4000000",
			});
			bytesWritten += res.write(pngBytes(65536));
		},
		async (origin) => {
			const out = await mm.requestDesktopMediaOutcome(
				{ op: "maps.staticmap", request: VALID_REQ },
				null,
				origin,
				"s3cret",
			);
			assert.equal(out.response.kind, "error");
			assert.equal(out.response.status, 502);
			assert.ok(
				bytesWritten < 65536 * 4,
				"never streamed megabytes on oversized Content-Length",
			);
		},
	);
});

test("S-4 relay chunked oversized stream (> 2.5 MB, no Content-Length) is cancelled early before buffering all bytes", async () => {
	const TOTAL_CHUNKS = 2000; // 2000 * 16 KiB ≈ 32 MiB attempted
	const CHUNK_SIZE = 16 * 1024;
	let chunksWritten = 0;
	let closedBeforeEnd = false;
	let finished = false;
	await withServer(
		(_req, res) => {
			res.writeHead(200, { "content-type": "image/png" });
			const big = Buffer.concat([PNG_MAGIC, Buffer.alloc(CHUNK_SIZE - 8, 1)]);
			res.on("close", () => {
				if (!finished && chunksWritten < TOTAL_CHUNKS) closedBeforeEnd = true;
			});
			const pump = () => {
				if (res.destroyed || res.writableEnded) return;
				if (chunksWritten >= TOTAL_CHUNKS) {
					finished = true;
					res.end();
					return;
				}
				chunksWritten++;
				res.write(big, () => {
					// pace writes so socket backpressure + client cancel can interleave
					setTimeout(pump, 0);
				});
			};
			pump();
		},
		async (origin) => {
			const out = await mm.requestDesktopMediaOutcome(
				{ op: "maps.staticmap", request: VALID_REQ },
				null,
				origin,
				"s3cret",
			);
			assert.equal(out.response.kind, "error");
			assert.equal(out.response.status, 502);
		},
	);
	// Allow the close event to settle on the server.
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(
		closedBeforeEnd,
		true,
		`server observed client abort mid-stream (chunksWritten=${chunksWritten}/${TOTAL_CHUNKS})`,
	);
	assert.ok(
		chunksWritten < TOTAL_CHUNKS,
		"server never finished streaming 32 MiB",
	);
});

test("location-api: postLocationCancel sends exact location.cancel body; consent update narrow; fetchStaticMapObjectUrl forces image/png and validates before IPC", async () => {
	globalThis.__dmCalls = [];
	globalThis.__drCalls = [];
	globalThis.__drImpl = async (req) => ({
		status: 200,
		body: { ok: true, op: req.op },
	});
	globalThis.__dmImpl = async () => ({
		status: 200,
		kind: "bytes",
		mimeType: "text/html", // mislabelled MIME from transport is NEVER trusted
		data: new Uint8Array(pngBytes(32)),
	});

	const createdBlobs = [];
	const origCreateObjectURL = URL.createObjectURL;
	URL.createObjectURL = (blob) => {
		createdBlobs.push(blob);
		return "blob:mock-static-map-1";
	};
	try {
		const cancelRes = await ma.postLocationCancel("sess-9", "req-9");
		assert.equal(cancelRes.status, 200);
		assert.deepEqual(globalThis.__drCalls.at(-1), {
			op: "location.cancel",
			session_id: "sess-9",
			request_id: "req-9",
		});

		await ma.postLocationConsentUpdate({
			scope: "network_approx",
			enabled: true,
		});
		assert.deepEqual(globalThis.__drCalls.at(-1), {
			op: "location.consent.update",
			scope: "network_approx",
			enabled: true,
		});

		const url = await ma.fetchStaticMapObjectUrl({
			size: "card",
			center: { lat: 43.65, lng: -79.38 },
			zoom: 14,
		});
		assert.equal(url, "blob:mock-static-map-1");
		assert.equal(createdBlobs.length, 1);
		assert.equal(
			createdBlobs[0].type,
			"image/png",
			"Blob MIME forced to image/png",
		);
		assert.deepEqual(globalThis.__dmCalls[0].req, {
			op: "maps.staticmap",
			request: { size: "card", center: { lat: 43.65, lng: -79.38 }, zoom: 14 },
		});

		// Invalid body (center without zoom) fails BEFORE calling desktopMedia.
		const beforeCount = globalThis.__dmCalls.length;
		await assert.rejects(() =>
			ma.fetchStaticMapObjectUrl({ size: "card", center: { lat: 1, lng: 2 } }),
		);
		assert.equal(
			globalThis.__dmCalls.length,
			beforeCount,
			"no IPC call on invalid body",
		);

		// Non-PNG magic from transport rejected in renderer defense-in-depth too.
		globalThis.__dmImpl = async () => ({
			status: 200,
			kind: "bytes",
			mimeType: "image/png",
			data: new Uint8Array(32).fill(65),
		});
		await assert.rejects(() =>
			ma.fetchStaticMapObjectUrl({
				markers: [{ lat: 1, lng: 2 }],
			}),
		);
	} finally {
		URL.createObjectURL = origCreateObjectURL;
	}
});

test("Phase-1 gating helpers reflect Electron preload bridge presence only", () => {
	const origWindow = globalThis.window;
	try {
		globalThis.window = {};
		assert.equal(ma.hasElectronLocationTransport(), false);
		assert.equal(ma.hasElectronMediaTransport(), false);
		globalThis.window = { api: { desktop: {} } };
		assert.equal(ma.hasElectronLocationTransport(), true);
		assert.equal(ma.hasElectronMediaTransport(), false);
		globalThis.window = { api: { desktop: { media: () => {} } } };
		assert.equal(ma.hasElectronMediaTransport(), true);
	} finally {
		globalThis.window = origWindow;
	}
});
