/**
 * Contract and state-machine tests for `web_search` / `web_fetch` favicons:
 * - pure URL/origin extraction from tool args and settled search output
 * - `turn-collapse-model` `recentWebTarget` / `webActivityAtMs` facts
 * - duration-based hold + cooldown + min-dwell + challenger state machine
 * - `TabFaviconStore.peekOriginUrl` / `resolveOriginUrl` (SSRF policy, negative
 *   cache, coalescing, tab non-interference, disk persistence)
 * - `createSiteFaviconResolver` parallel batch fan-out + cache preference
 * - `registerDesktopIPC` sender gate + unconditional channel registration
 * - renderer `site-favicon-cache` batching, caching, and src validation
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { deflateSync } from "node:zlib";
import { build } from "esbuild";

const ROOT = process.cwd();
const ELECTRON_SPECIFIER_RE = /^electron$/;
const ANY_MODULE_RE = /.*/;
const LO_FAVICON_URL_RE = /^lo-favicon:\/\/[0-9a-f]{32}\/$/;
const CONTROLS_DENIED_RE = /This window cannot use desktop controls/;

function makeElectronStubPlugin(extraContents = "") {
	return {
		name: "mock-electron",
		setup(b) {
			b.onResolve({ filter: ELECTRON_SPECIFIER_RE }, () => ({
				path: "electron",
				namespace: "mock-electron",
			}));
			b.onLoad({ filter: ANY_MODULE_RE, namespace: "mock-electron" }, () => ({
				contents: `
						export const ipcMain = {
							handle: (name, handler) => globalThis.__webFaviconHandlers.set(name, handler),
							on: () => {},
							removeHandler: () => {},
						};
						export const shell = { openExternal: async () => {} };
						export const protocol = { handle: () => {}, registerSchemesAsPrivileged: () => {} };
						export const nativeImage = { createFromBuffer: () => { throw new Error("unused"); } };
						export const net = { request: () => { throw new Error("unused"); } };
						export const app = { on: () => {}, getPath: () => ${JSON.stringify(tmpdir())} };
						export const session = { defaultSession: null };
						${extraContents}
					`,
				loader: "js",
			}));
		},
	};
}

const alias = {
	"@features": `${ROOT}/src/renderer/src/features`,
	"@shared": `${ROOT}/src/renderer/src/shared`,
};

const pureBundle = await build({
	stdin: {
		contents: [
			'export * from "./src/shared/site-favicon";',
			'export * from "./src/main/site-favicons";',
			'export * from "./src/main/browser/tab-favicon";',
			'export * from "./src/renderer/src/features/chat/canonical/web-favicon-target";',
			'export * from "./src/renderer/src/features/chat/components/trace/site-favicon-hold";',
			'export * from "./src/renderer/src/features/chat/components/trace/site-favicon-cache";',
			'export { collapsePlan } from "./src/renderer/src/features/chat/canonical/turn-collapse-model";',
		].join("\n"),
		resolveDir: ROOT,
	},
	alias,
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});

const pureMod = await import(
	`data:text/javascript;base64,${Buffer.from(pureBundle.outputFiles[0].text).toString("base64")}`
);

globalThis.__webFaviconHandlers = new Map();
const ipcBundle = await build({
	stdin: {
		contents:
			'export { registerDesktopIPC } from "./src/main/desktop-ipc"; export { SITE_FAVICONS_RESOLVE_CHANNEL } from "./src/shared/site-favicon";',
		resolveDir: ROOT,
	},
	alias,
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	plugins: [makeElectronStubPlugin()],
});
const ipcMod = await import(
	`data:text/javascript;base64,${Buffer.from(ipcBundle.outputFiles[0].text).toString("base64")}`
);

const {
	SITE_FAVICONS_MAX_URLS,
	SITE_FAVICONS_RESOLVE_CHANNEL,
	parseSiteFaviconsResolveRequest,
	createSiteFaviconResolver,
	TabFaviconStore,
	faviconFetchPolicy,
	webTargetUrlsFromArgs,
	webTargetUrlsFromSearchOutput,
	isWebQueryToolName,
	collapsePlan,
	SITE_ICON_COOLDOWN_MS,
	SITE_ICON_MIN_DWELL_MS,
	SITE_ICON_SWITCH_SETTLE_MS,
	INITIAL_SITE_ICON_HOLD_STATE,
	stepSiteIconHold,
	requestSiteFavicon,
	peekSiteFaviconSrc,
	setSiteFaviconBridgeForTests,
	resetSiteFaviconCacheForTests,
	registerDesktopIPC,
} = { ...pureMod, ...ipcMod };

/* ------------------------------- fixtures -------------------------------- */

const scratchDirs = [];
function makeTempDir() {
	const dir = mkdtempSync(join(tmpdir(), "web-fav-"));
	scratchDirs.push(dir);
	return dir;
}
after(() => {
	for (const dir of scratchDirs) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// ignore cleanup races
		}
	}
	globalThis.__webFaviconHandlers = new Map();
});

function crc32(buf) {
	let crc = 0xffffffff;
	for (const byte of buf) {
		crc ^= byte;
		for (let k = 0; k < 8; k++) {
			crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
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
function makePng(rgba = [45, 114, 210, 255]) {
	const width = 16;
	const height = 16;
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

/** Mock nativeImage-compatible decoder sufficient for sanitizeFavicon PNG. */
function makeDecoder() {
	const decodeBuffer = (bytes) => {
		if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50) {
			return {
				isEmpty: () => true,
				getSize: () => ({ width: 0, height: 0 }),
				resize() {
					return this;
				},
				toPNG: () => new Uint8Array(0),
			};
		}
		const w = 16;
		const h = 16;
		const make = (width, height) => ({
			isEmpty: () => false,
			getSize: () => ({ width, height }),
			resize: (next) => make(next.width, next.height),
			toPNG: () => makePng(),
		});
		return make(w, h);
	};
	return { decodeBuffer };
}

/* ------------------------ target URL extraction -------------------------- */

test("isWebQueryToolName matches canonical web tools only, never read/bash/browser", () => {
	assert.equal(isWebQueryToolName("web_search"), true);
	assert.equal(isWebQueryToolName(" Web_Fetch "), true);
	assert.equal(isWebQueryToolName("web_read"), true);
	assert.equal(isWebQueryToolName("read"), false);
	assert.equal(isWebQueryToolName("bash"), false);
	assert.equal(isWebQueryToolName("browser"), false);
	assert.equal(isWebQueryToolName("web_read_local"), false);
});

test("webTargetUrlsFromArgs extracts http(s) fetch/read urls and search site: operators only", () => {
	assert.deepEqual(
		webTargetUrlsFromArgs("web_fetch", {
			url: "https://www.wealthsimple.com/en-ca/learn/cdic",
			intent: "Reading CDIC failure FAQ",
		}),
		["https://www.wealthsimple.com/en-ca/learn/cdic"],
	);
	assert.deepEqual(
		webTargetUrlsFromArgs("web_fetch", {
			url: "spill://abc123",
		}),
		[],
	);
	assert.deepEqual(
		webTargetUrlsFromArgs("web_fetch", {
			url: "file:///etc/passwd",
		}),
		[],
	);
	// Non-web tools NEVER contribute URLs, even with URL-shaped args.
	assert.deepEqual(
		webTargetUrlsFromArgs("read", { path: "https://example.com/secret" }),
		[],
	);
	assert.deepEqual(
		webTargetUrlsFromArgs("bash", { command: "curl https://example.com" }),
		[],
	);
	// web_search site: operators (ports/paths rejected, scheme built https).
	assert.deepEqual(
		webTargetUrlsFromArgs("web_search", {
			query: "CDIC coverage site:cdic.ca site:canada.ca",
		}),
		["https://cdic.ca/", "https://canada.ca/"],
	);
	assert.deepEqual(
		webTargetUrlsFromArgs("web_search", {
			query: "site:localhost:3000 site:foo.com:8080 site:evil.com/path",
		}),
		[],
	);
	// Plain free-text search query does not invent a domain while running.
	assert.deepEqual(
		webTargetUrlsFromArgs("web_search", {
			query: "wealthsimple cdic insurance",
		}),
		[],
	);
});

test("webTargetUrlsFromSearchOutput extracts top source origins, dedupes, caps and tolerates junk", () => {
	const out = [
		"Provider: duckduckgo",
		"",
		"Sources:",
		"1. CDIC - Protection",
		"   https://www.cdic.ca/en/protection/faq.html",
		"   What is covered...",
		"2. CDIC second page (same origin -> deduped)",
		"   https://www.cdic.ca/en/about/who-we-are",
		"3. Canada Deposit Insurance",
		"   https://www.canada.ca/en/deposits.html,",
		"4. Other",
		"   https://other.example/path_(1)",
		"5. Bad scheme line https://",
	].join("\n");
	const urls = webTargetUrlsFromSearchOutput(out);
	assert.deepEqual(urls, [
		"https://www.cdic.ca/en/protection/faq.html",
		"https://www.canada.ca/en/deposits.html",
		"https://other.example/path_(1",
	]);
	assert.deepEqual(webTargetUrlsFromSearchOutput(null), []);
	assert.deepEqual(webTargetUrlsFromSearchOutput("not urls at all"), []);

	// Cap at 8 URLs even on a giant output; scan is bounded to 16k chars.
	const many = Array.from(
		{ length: 30 },
		(_, i) => `1. T\n   https://site${i}.example.com/page`,
	).join("\n");
	assert.equal(webTargetUrlsFromSearchOutput(many).length, 8);
});

/* ----------------------- turn-collapse-model facts ----------------------- */

let nextTs = 10_000_000;
function tRow(id, toolName, extra = {}, gap = "trace") {
	nextTs += 1_000;
	const ts = nextTs;
	return {
		record: {
			kind: "tool",
			id,
			toolName,
			phase: "done",
			isError: false,
			stopped: false,
			neverSent: false,
			notRunReason: null,
			startedAt: ts - 500,
			endedAt: ts,
			ts,
			args: {},
			output: null,
			...extra,
		},
		gap,
		closesTurn: false,
	};
}
function userRow(id) {
	nextTs += 1_000;
	const ts = nextTs;
	return {
		record: { kind: "user", id, ts, text: "hello" },
		gap: "turn",
		closesTurn: false,
	};
}

function factsFor(rows, live = true) {
	const plan = collapsePlan(rows, { live });
	const run = plan.runs.at(-1);
	assert.ok(run, "expected at least one run");
	const segmentWithTools = run.segments.find(
		(s) => s.facts.recentWebTarget !== null || s.facts.activeTool !== null,
	);
	return {
		turn: run.facts,
		segment: segmentWithTools?.facts ?? run.segments.at(-1)?.facts ?? run.facts,
		run,
	};
}

test("turn-collapse-model populates recentWebTarget from web_fetch args and ignores non-web URL args", () => {
	nextTs = 10_000_000;
	const rows = [
		userRow("u1"),
		tRow("w1", "web_fetch", {
			args: { url: "https://www.wealthsimple.com/cdic", intent: "Reading FAQ" },
			phase: "running",
			endedAt: null,
		}),
		tRow("r1", "read", { args: { path: "spill://abc" } }),
		tRow("b1", "bash", { args: { command: "curl https://evil.example" } }),
	];
	const { segment, turn } = factsFor(rows);
	assert.deepEqual(segment.recentWebTarget?.webTargetUrls, [
		"https://www.wealthsimple.com/cdic",
	]);
	assert.equal(typeof turn.webActivityAtMs, "number");
	assert.equal(
		turn.recentWebTarget !== null || segment.recentWebTarget !== null,
		true,
	);
});

test("turn-collapse-model web_search anchor uses site: while running and output origins when settled, skips error rows output", () => {
	nextTs = 20_000_000;
	const running = [
		userRow("u1"),
		tRow("s1", "web_search", {
			args: { query: "deposit insurance" },
			phase: "running",
			endedAt: null,
		}),
	];
	const { segment } = factsFor(running);
	assert.deepEqual(segment.recentWebTarget?.webTargetUrls, []);

	const settled = [
		userRow("u1"),
		tRow("s1", "web_search", {
			args: { query: "deposit insurance" },
			phase: "done",
			output:
				"Provider: x\n\nSources:\n1. CDIC\n   https://cdic.ca/en/faq\n   snippet",
		}),
	];
	const settledFacts = factsFor(settled);
	assert.deepEqual(
		settledFacts.segment.recentWebTarget?.webTargetUrls ??
			settledFacts.turn.recentWebTarget?.webTargetUrls,
		["https://cdic.ca/en/faq"],
	);

	const errored = [
		userRow("u1"),
		tRow("s1", "web_search", {
			args: { query: "deposit insurance" },
			phase: "done",
			isError: true,
			output: "Sources:\n1. Bad\n   https://attacker.example/page",
		}),
	];
	const errFacts = factsFor(errored);
	assert.deepEqual(
		errFacts.segment.recentWebTarget?.webTargetUrls ??
			errFacts.turn.recentWebTarget?.webTargetUrls,
		[],
	);
});

test("turn-collapse-model ordinal window expires anchor while webActivityAtMs survives, and collapsed_segment resets both", () => {
	nextTs = 30_000_000;
	const base = [
		userRow("u1"),
		tRow("w1", "web_fetch", {
			args: { url: "https://example.org/page" },
		}),
		tRow("r1", "read", { args: { path: "/tmp/a" } }),
		tRow("r2", "read", { args: { path: "/tmp/b" } }),
		tRow("r3", "read", { args: { path: "/tmp/c" } }),
		tRow("r4", "read", { args: { path: "/tmp/d" } }),
	];
	const { turn } = factsFor(base);
	assert.equal(turn.recentWebTarget, null);
	assert.equal(typeof turn.webActivityAtMs, "number");

	const collapsed = {
		record: {
			kind: "collapsed_segment",
			id: "cs1",
			ts: nextTs + 500,
			runKey: "r",
			segmentKey: "s",
			firstId: "w1",
			spanStartId: "w1",
			spanEndId: "r1",
			firstSeq: 1,
			lastSeq: 2,
			firstTs: nextTs - 100,
			lastTs: nextTs - 50,
			rowCount: 2,
			paintableCount: 2,
			afterAnswer: false,
			labelKind: null,
			internal: null,
			group: null,
			completed: true,
			sawWork: true,
			closesQuietly: true,
			stampTs: null,
			actionCount: 2,
			crossSessionActionCount: 0,
			actionBuckets: [{ name: "read", count: 2 }],
			failedCount: 0,
			workedSeconds: 1,
			crossSessionWorkedSeconds: 0,
			partial: false,
			complete: true,
			intents: [],
			receiptSender: null,
			media: [],
			mediaCount: 0,
			hydratedIds: [],
			continuationAfterId: null,
			remainingRows: 0,
		},
		gap: "trace",
		closesTurn: false,
	};
	const after = factsFor([
		userRow("u1"),
		collapsed,
		tRow("r9", "read", { args: { path: "/tmp/z" } }),
	]);
	for (const facts of [after.turn, after.segment]) {
		assert.equal(facts.recentWebTarget, null);
		assert.equal(facts.webActivityAtMs, null);
	}
});

/* ------------------------ hold state machine ----------------------------- */

function holdStep(prev, over = {}) {
	return stepSiteIconHold(prev, {
		nowMs: 100_000,
		active: true,
		targetUrls: ["https://cdic.ca/page"],
		activityAtMs: over.activityAtMs ?? over.nowMs ?? 100_000,
		webActive: false,
		...over,
	});
}

test("site-favicon-hold enters immediately, holds across interleaved bash/read within 12s, then fades out", () => {
	assert.equal(SITE_ICON_COOLDOWN_MS, 12_000);
	assert.equal(SITE_ICON_MIN_DWELL_MS, 4_000);
	assert.equal(SITE_ICON_SWITCH_SETTLE_MS, 600);

	const enter = holdStep(INITIAL_SITE_ICON_HOLD_STATE, { nowMs: 100_000 });
	assert.equal(enter.visibleOrigin, "https://cdic.ca");
	assert.equal(enter.state.origin, "https://cdic.ca");

	// t+3s: bash is active (webActive false, activityAtMs unchanged, urls empty
	// because anchor fell out of ordinal window) -> still held.
	const interleaved = holdStep(enter.state, {
		nowMs: 103_000,
		targetUrls: [],
		activityAtMs: 100_000,
		webActive: false,
	});
	assert.equal(interleaved.visibleOrigin, "https://cdic.ca");
	assert.ok(interleaved.nextTimerAtMs !== null);

	// t+11.9s: still held. t+12s: cooldown expired -> visibleOrigin null, origin cleared.
	const beforeExpiry = holdStep(enter.state, {
		nowMs: 111_999,
		targetUrls: [],
		activityAtMs: 100_000,
		webActive: false,
	});
	assert.equal(beforeExpiry.visibleOrigin, "https://cdic.ca");
	const expired = holdStep(enter.state, {
		nowMs: 112_000,
		targetUrls: [],
		activityAtMs: 100_000,
		webActive: false,
	});
	assert.equal(expired.visibleOrigin, null);
	assert.equal(expired.state.origin, null);
	assert.equal(expired.nextTimerAtMs, null);

	// New query long after expiry enters fresh cleanly.
	const later = holdStep(expired.state, {
		nowMs: 200_000,
		targetUrls: ["https://other.example/"],
		activityAtMs: 199_000,
	});
	assert.equal(later.visibleOrigin, "https://other.example");
});

test("site-favicon-hold stays held indefinitely during a 40s live web_fetch and exits immediately on group settle", () => {
	let state = INITIAL_SITE_ICON_HOLD_STATE;
	let r = holdStep(state, {
		nowMs: 1_000,
		webActive: true,
		targetUrls: ["https://wealthsimple.com/faq"],
	});
	state = r.state;
	for (let t = 11_000; t <= 41_000; t += 10_000) {
		r = holdStep(state, {
			nowMs: t,
			activityAtMs: 1_000, // stale start timestamp; webActive must refresh
			webActive: true,
			targetUrls: ["https://wealthsimple.com/faq"],
		});
		assert.equal(r.visibleOrigin, "https://wealthsimple.com");
		state = r.state;
	}
	// 5s after finish (webActive false) -> still held; 13s after finish -> gone.
	assert.equal(
		holdStep(state, {
			nowMs: 46_000,
			activityAtMs: 41_000,
			webActive: false,
			targetUrls: ["https://wealthsimple.com/faq"],
		}).visibleOrigin,
		"https://wealthsimple.com",
	);
	assert.equal(
		holdStep(state, {
			nowMs: 54_000,
			activityAtMs: 41_000,
			webActive: false,
			targetUrls: ["https://wealthsimple.com/faq"],
		}).visibleOrigin,
		null,
	);
	// Group settles -> immediate clear, no cooldown tail.
	const settled = holdStep(state, { nowMs: 42_000, active: false });
	assert.equal(settled.visibleOrigin, null);
	assert.equal(settled.state.origin, null);
	assert.equal(settled.nextTimerAtMs, null);
});

test("site-favicon-hold enforces min dwell (4s), challenger settle (600ms), and parallel anti-flap", () => {
	const initial = holdStep(INITIAL_SITE_ICON_HOLD_STATE, {
		nowMs: 10_000,
		activityAtMs: 10_000,
		webActive: true,
		targetUrls: ["https://a.example/"],
	});
	// At +2s parallel fetch B leads alone, but dwell (4s) blocks switch.
	const duringDwell = holdStep(initial.state, {
		nowMs: 12_000,
		activityAtMs: 12_000,
		webActive: true,
		targetUrls: ["https://b.example/"],
	});
	assert.equal(duringDwell.visibleOrigin, "https://a.example");
	assert.equal(duringDwell.nextTimerAtMs, 14_000);

	// Anti-flap: when A is still among candidate URLs, B never displaces A.
	const parallelBoth = holdStep(initial.state, {
		nowMs: 20_000,
		activityAtMs: 20_000,
		webActive: true,
		targetUrls: ["https://b.example/", "https://a.example/"],
	});
	assert.equal(parallelBoth.visibleOrigin, "https://a.example");
	// Even with B first, A in candidates keeps A.
	const bFirst = holdStep(initial.state, {
		nowMs: 20_000,
		activityAtMs: 20_000,
		webActive: true,
		targetUrls: ["https://b.example/", "https://a.example/"],
	});
	assert.equal(bFirst.visibleOrigin, "https://a.example");

	// After dwell, B alone leading starts 600ms challenger window.
	const t1 = holdStep(initial.state, {
		nowMs: 14_100,
		activityAtMs: 14_100,
		webActive: true,
		targetUrls: ["https://b.example/"],
	});
	assert.equal(t1.visibleOrigin, "https://a.example");
	assert.equal(t1.state.challenger, "https://b.example");
	assert.equal(t1.nextTimerAtMs, 14_700);

	// B still leading at +400ms -> still A.
	const t2 = holdStep(t1.state, {
		nowMs: 14_500,
		activityAtMs: 14_500,
		webActive: true,
		targetUrls: ["https://b.example/"],
	});
	assert.equal(t2.visibleOrigin, "https://a.example");

	// B still leading at +700ms -> switches to B (site-to-site crossfade).
	const t3 = holdStep(t2.state, {
		nowMs: 14_800,
		activityAtMs: 14_800,
		webActive: true,
		targetUrls: ["https://b.example/"],
	});
	assert.equal(t3.visibleOrigin, "https://b.example");
	assert.equal(t3.state.challenger, null);

	// Non-http candidates (spill://, file://) are canonicalized away safely.
	const nonHttp = holdStep(INITIAL_SITE_ICON_HOLD_STATE, {
		nowMs: 50_000,
		targetUrls: ["spill://abc", "file:///etc/passwd", "javascript:alert(1)"],
		activityAtMs: 50_000,
	});
	assert.equal(nonHttp.visibleOrigin, null);
});

/* -------------------- TabFaviconStore origin methods --------------------- */

test("resolveOriginUrl fetches cross-origin HTTPS only (blocks localhost/private/http network fetch), coalesces, persists and leaves tabs untouched", async () => {
	const filePath = join(makeTempDir(), "site-favicons.json");
	const store = new TabFaviconStore({ filePath });
	const calls = [];
	const deps = {
		fetchBytes: async (url, _signal, pageOrigin) => {
			calls.push({ url, pageOrigin });
			return makePng([200, 10, 20, 255]);
		},
		...makeDecoder(),
	};

	// SSRF checks: http, localhost, private IP, loopback IP all rejected before network.
	for (const bad of [
		"http://example.com/page",
		"https://localhost:8080/page",
		"https://127.0.0.1/page",
		"https://192.168.1.10/page",
		"spill://abc",
	]) {
		assert.equal(await store.resolveOriginUrl(bad, deps), null);
	}
	assert.equal(
		calls.length,
		0,
		"SSRF / non-https targets never hit fetchBytes",
	);
	assert.equal(
		faviconFetchPolicy("http://example.com/favicon.ico", null).ok,
		false,
	);
	assert.equal(
		faviconFetchPolicy("https://localhost/favicon.ico", null).ok,
		false,
	);

	// Concurrent same-origin requests share ONE fetch.
	const p1 = store.resolveOriginUrl("https://example.com/a", deps);
	const p2 = store.resolveOriginUrl("https://example.com/b", deps);
	const [u1, u2] = await Promise.all([p1, p2]);
	assert.equal(calls.length, 1, "concurrent same-origin calls coalesced");
	assert.equal(u1, u2);
	assert.match(u1, LO_FAVICON_URL_RE);
	// pageOrigin passed to fetchBytes is null (cross-origin DNS/SSRF enforcement).
	assert.equal(calls[0].pageOrigin, null);
	assert.equal(store.resolveFavicon(storeUrlKey(u1))?.contentType, "image/png");

	// Second call is served from origin cache without network.
	const u3 = await store.resolveOriginUrl("https://example.com/c", deps);
	assert.equal(u3, u1);
	assert.equal(calls.length, 1);

	// Tab entries unaffected.
	assert.deepEqual(store.viewFor(42), {});
	store.seedFromOriginCache(42, "https://example.com/tab");
	const tabView = store.viewFor(42);
	await store.resolveOriginUrl("https://other-origin.example/x", deps);
	assert.deepEqual(store.viewFor(42), tabView);
	assert.equal(store.resolveOriginUrl.length >= 1, true);

	// Disk persistence: flush and reload in a new store, peek with zero network.
	store.flush();
	const reloaded = new TabFaviconStore({ filePath });
	const peeked = reloaded.peekOriginUrl("https://example.com/anything");
	assert.ok(peeked?.startsWith("lo-favicon://"));
	const reloadedResolve = await reloaded.resolveOriginUrl(
		"https://example.com",
		deps,
	);
	assert.equal(reloadedResolve, peeked);
	assert.equal(calls.length, 2, "disk cache hit avoided network refetch");
});

function storeUrlKey(loFaviconUrl) {
	return new URL(loFaviconUrl).hostname;
}

test("negative cache suppresses immediate refetch for failed origins and expires after TTL", async () => {
	let now = 1_000_000;
	let calls = 0;
	const store = new TabFaviconStore({ now: () => now });
	const deps = {
		fetchBytes: async () => {
			calls += 1;
			return null;
		},
		...makeDecoder(),
	};
	assert.equal(
		await store.resolveOriginUrl("https://noicon.example", deps),
		null,
	);
	assert.equal(calls, 1);
	assert.equal(
		await store.resolveOriginUrl("https://noicon.example", deps),
		null,
	);
	assert.equal(calls, 1, "negative cache suppressed immediate refetch");
	// Abort signal honoured: pre-aborted caller never fetches.
	const ac = new AbortController();
	ac.abort();
	assert.equal(
		await store.resolveOriginUrl("https://fresh.example", deps, ac.signal),
		null,
	);
	assert.equal(calls, 1);
	now += 6 * 60_000; // past 5 min negative TTL
	await store.resolveOriginUrl("https://noicon.example", deps);
	assert.equal(calls, 2, "negative cache expiry allowed retry");
});

/* ----------------------- main batch resolver ----------------------------- */

test("site-favicon resolver validates input, fans out misses in parallel, prefers browserStore cache, and omits failures", async () => {
	// Invalid shapes never throw.
	const resolverInvalid = createSiteFaviconResolver({
		store: new TabFaviconStore(),
		fetchBytes: async () => {
			throw new Error("must not fetch on invalid input");
		},
		...makeDecoder(),
	});
	assert.deepEqual(await resolverInvalid.resolve(null), { icons: {} });
	assert.deepEqual(await resolverInvalid.resolve({ urls: "x" }), {
		icons: {},
	});
	assert.deepEqual(await resolverInvalid.resolve({ urls: [] }), {
		icons: {},
	});

	// Parse request cap check.
	assert.equal(
		parseSiteFaviconsResolveRequest({
			urls: Array.from({ length: 40 }, (_, i) => `https://s${i}.example`),
		}).urls.length,
		SITE_FAVICONS_MAX_URLS,
	);

	// Concurrency proof: 5 distinct origins all start fetchBytes BEFORE any resolves.
	const started = [];
	const pending = [];
	const N = 5;
	const store = new TabFaviconStore();
	const fetchBytes = (url) => {
		started.push(url);
		return new Promise((resolve) => {
			pending.push({ url, resolve });
		});
	};
	const resolver = createSiteFaviconResolver({
		store,
		fetchBytes,
		...makeDecoder(),
		deadlineMs: 3_000,
	});
	const urls = Array.from(
		{ length: N },
		(_, i) => `https://site${i}.example/page`,
	);
	// Include non-http and duplicates and extra beyond origin cap: only N valid unique origins.
	const batchPromise = resolver.resolve({
		urls: ["spill://not-web", "file:///etc/passwd", ...urls, urls[0]],
	});
	await new Promise((r) => setImmediate(r));
	assert.equal(
		started.length,
		N,
		`all ${N} fetchBytes calls started concurrently before any resolved (got ${started.length})`,
	);

	// Make site3 fail (resolve null); other 4 succeed.
	for (const item of pending) {
		item.resolve(
			item.url.includes("site3.") ? null : makePng([10, 120, 90, 255]),
		);
	}
	const result = await batchPromise;
	assert.equal(Object.keys(result.icons).length, N - 1);
	assert.equal(result.icons["https://site3.example"], undefined);
	for (let i = 0; i < N; i++) {
		if (i === 3) continue;
		const url = result.icons[`https://site${i}.example`];
		assert.ok(url && isSafeUrl(url), `resolved icon for site${i}`);
	}

	// Second batch: 4 positive cache hits + 1 negative hit -> zero new fetchBytes.
	started.length = 0;
	const second = await resolver.resolve({ urls });
	assert.equal(
		started.length,
		0,
		"cache hits and negative cache caused zero network",
	);
	assert.equal(Object.keys(second.icons).length, N - 1);

	// browserStore preference on pass-1 hit: browserStore has origin cached,
	// app store empty -> uses browserStore icon with zero fetch.
	const browserStore = new TabFaviconStore();
	let browserFetches = 0;
	await browserStore.resolveOriginUrl("https://browser-tab.example", {
		fetchBytes: async () => {
			browserFetches += 1;
			return makePng([5, 5, 200, 255]);
		},
		...makeDecoder(),
	});
	assert.equal(browserFetches, 1);
	const appStore = new TabFaviconStore();
	let appFetches = 0;
	const resolverWithBrowser = createSiteFaviconResolver({
		store: appStore,
		browserStore: () => browserStore,
		fetchBytes: async () => {
			appFetches += 1;
			return makePng();
		},
		...makeDecoder(),
	});
	const preferred = await resolverWithBrowser.resolve({
		urls: ["https://browser-tab.example/page"],
	});
	assert.equal(appFetches, 0);
	assert.equal(
		preferred.icons["https://browser-tab.example"],
		browserStore.peekOriginUrl("https://browser-tab.example"),
	);
});

function isSafeUrl(url) {
	return LO_FAVICON_URL_RE.test(url);
}

/* ------------------------- IPC sender gate ------------------------------- */

test("desktop IPC registers site-favicons channel unconditionally and enforces authorize before resolver", async () => {
	const CH = SITE_FAVICONS_RESOLVE_CHANNEL;
	assert.equal(typeof CH, "string");

	function setup({ withService = true, linkPreview = undefined } = {}) {
		globalThis.__webFaviconHandlers = new Map();
		const contents = {
			mainFrame: { url: "file:///app/index.html", top: null },
			on: () => {},
		};
		contents.mainFrame.top = contents.mainFrame;
		const owner = { webContents: contents, isDestroyed: () => false };
		const calls = [];
		const service = withService
			? {
					resolve: async (input) => {
						calls.push(input);
						return { icons: { "https://a.example": "lo-favicon://abc/" } };
					},
				}
			: undefined;
		// Positional params: 0 window, 1 expectedUrl, 2 request, 3..21 undefined
		// (19 slots), 22 siteFavicons. Pass linkPreview (index 19) explicitly.
		const filler = Array(13).fill(undefined);
		filler[10] = linkPreview; // 3 + 10 = 13 -> linkPreview slot
		registerDesktopIPC(
			() => owner,
			"file:///app/index.html",
			async () => ({ status: 200, body: {} }),
			...filler,
			service,
		);
		const admittedEvent = { sender: contents, senderFrame: contents.mainFrame };
		return {
			handler: globalThis.__webFaviconHandlers.get(CH),
			calls,
			admittedEvent,
		};
	}

	// Registered even with linkPreview undefined and service undefined.
	const none = setup({ withService: false, linkPreview: undefined });
	assert.equal(typeof none.handler, "function");
	assert.deepEqual(
		await none.handler(none.admittedEvent, { urls: ["https://a.example"] }),
		{
			icons: {},
		},
	);

	const ok = setup({ withService: true, linkPreview: null });
	assert.equal(typeof ok.handler, "function");
	const res = await ok.handler(ok.admittedEvent, {
		urls: ["https://a.example"],
	});
	assert.equal(res.icons["https://a.example"], "lo-favicon://abc/");
	assert.equal(ok.calls.length, 1);

	// Unadmitted sender is refused BEFORE the resolver is called.
	const badFrame = { url: "https://evil.example", top: null };
	badFrame.top = badFrame;
	assert.throws(
		() =>
			ok.handler(
				{ sender: {}, senderFrame: badFrame },
				{ urls: ["https://a.example"] },
			),
		CONTROLS_DENIED_RE,
	);
	assert.equal(
		ok.calls.length,
		1,
		"unadmitted sender never reached favicon resolver",
	);
});

/* --------------------- renderer favicon cache ---------------------------- */

test("renderer site-favicon-cache batches concurrent origins into one IPC call, caches positives, rejects unsafe URLs and caches negatives", async () => {
	resetSiteFaviconCacheForTests();
	const calls = [];
	setSiteFaviconBridgeForTests(async ({ urls }) => {
		calls.push(urls);
		const icons = {};
		for (const origin of urls) {
			if (origin === "https://bad.example") {
				icons[origin] = "https://evil.example/remote.ico"; // unsafe -> rejected
			} else if (origin === "https://good.example") {
				icons[origin] = "lo-favicon://11111111111111111111111111111111/";
			} else {
				icons[origin] = "lo-favicon://22222222222222222222222222222222/";
			}
		}
		return { icons };
	});

	try {
		const [a, b, a2] = await Promise.all([
			requestSiteFavicon("https://good.example"),
			requestSiteFavicon("https://bad.example"),
			requestSiteFavicon("https://good.example/page"),
		]);
		assert.equal(
			calls.length,
			1,
			"all concurrent origins batched into one IPC call",
		);
		assert.equal(calls[0].length, 2, "same origin requested twice deduped");
		assert.equal(a, "lo-favicon://11111111111111111111111111111111/");
		assert.equal(
			b,
			null,
			"remote https favicon URL rejected by isSafeFaviconSrc",
		);
		assert.equal(a2, a);
		assert.equal(peekSiteFaviconSrc("https://good.example"), a);

		// Cache hits do not call bridge again.
		const again = await requestSiteFavicon("https://good.example");
		assert.equal(again, a);
		assert.equal(calls.length, 1);
	} finally {
		resetSiteFaviconCacheForTests();
	}
});

test("turn-collapse-model keeps non-empty web target URLs across a parallel/running URL-less web_search and shows hold icon", () => {
	nextTs = 40_000_000;
	const fdicUrl = "https://www.fdic.gov/resources/deposit-insurance/";
	const rows = [
		userRow("u1"),
		tRow("w1", "web_fetch", {
			args: { url: fdicUrl, intent: "Reading FDIC FAQ" },
			phase: "running",
			endedAt: null,
		}),
		tRow("s1", "web_search", {
			args: { query: "Wealthsimple CDIC insurance" },
			phase: "running",
			endedAt: null,
		}),
	];
	const { segment } = factsFor(rows);
	assert.ok(segment.recentWebTarget, "expected recentWebTarget");
	assert.deepEqual(segment.recentWebTarget.webTargetUrls, [fdicUrl]);
	assert.equal(segment.activeTool?.toolName, "web_search");
	assert.deepEqual(segment.activeTool?.webTargetUrls, [fdicUrl]);

	// Mirror TurnSummary's merged candidate list + hold controller input.
	const merged = [
		...new Set([
			...(segment.activeTool?.webTargetUrls ?? []),
			...(segment.recentWebTarget?.webTargetUrls ?? []),
		]),
	];
	const hold = stepSiteIconHold(INITIAL_SITE_ICON_HOLD_STATE, {
		nowMs: nextTs + 1_000,
		active: true,
		targetUrls: merged,
		activityAtMs:
			segment.webActivityAtMs ?? segment.recentWebTarget.webActivityAtMs,
		webActive: true,
	});
	assert.equal(hold.visibleOrigin, "https://www.fdic.gov");

	// Once the free-text search settles with output URLs, those feed webTargetUrls.
	const settled = [
		userRow("u1"),
		tRow("s1", "web_search", {
			args: { query: "Wealthsimple CDIC insurance" },
			phase: "done",
			output:
				"Provider: x\n\nSources:\n1. CDIC\n   https://www.cdic.ca/en/protection\n   snippet",
		}),
	];
	const settledFacts = factsFor(settled);
	const settledTarget =
		settledFacts.segment.recentWebTarget ?? settledFacts.turn.recentWebTarget;
	assert.deepEqual(settledTarget?.webTargetUrls, [
		"https://www.cdic.ca/en/protection",
	]);

	// A later running URL-less web_search inherits the settled search's origins.
	const followUp = [
		...settled,
		tRow("s2", "web_search", {
			args: { query: "CDIC coverage limits" },
			phase: "running",
			endedAt: null,
		}),
	];
	const followFacts = factsFor(followUp);
	assert.deepEqual(followFacts.segment.activeTool?.webTargetUrls, [
		"https://www.cdic.ca/en/protection",
	]);
});

test("turn-collapse-model running URL-less web_search with no prior web URL keeps webTargetUrls empty", () => {
	nextTs = 50_000_000;
	const { segment } = factsFor([
		userRow("u1"),
		tRow("s1", "web_search", {
			args: { query: "Wealthsimple CDIC insurance" },
			phase: "running",
			endedAt: null,
		}),
	]);
	assert.equal(segment.activeTool?.toolName, "web_search");
	assert.deepEqual(segment.activeTool?.webTargetUrls, []);
	assert.deepEqual(segment.recentWebTarget?.webTargetUrls, []);
});

test("renderer site-favicon-cache caps IPC batches at SITE_FAVICONS_MAX_URLS without negative-caching overflow origins", async () => {
	resetSiteFaviconCacheForTests();
	const calls = [];
	setSiteFaviconBridgeForTests(async ({ urls }) => {
		calls.push(urls);
		// Mirror main's parseSiteFaviconsResolveRequest truncation behavior.
		const icons = {};
		for (const url of urls.slice(0, SITE_FAVICONS_MAX_URLS)) {
			const origin = new URL(url).origin;
			icons[origin] =
				`lo-favicon://${origin.length.toString(16).padStart(32, "0")}/`;
		}
		return { icons };
	});

	try {
		const origins = Array.from(
			{ length: 15 },
			(_, i) => `https://origin${i + 1}.example`,
		);
		const results = await Promise.all(
			origins.map((origin) => requestSiteFavicon(origin)),
		);

		assert.ok(calls.length >= 2, "expected multiple batches for 15 origins");
		for (const batch of calls) {
			assert.ok(
				batch.length > 0 && batch.length <= SITE_FAVICONS_MAX_URLS,
				`batch size ${batch.length} exceeds cap ${SITE_FAVICONS_MAX_URLS}`,
			);
		}
		assert.deepEqual(
			calls.flat().sort(),
			origins.slice().sort(),
			"every origin was actually sent to the bridge",
		);
		for (let i = 0; i < origins.length; i += 1) {
			assert.ok(results[i] !== null, `origin ${origins[i]} resolved non-null`);
			assert.equal(peekSiteFaviconSrc(origins[i]), results[i]);
		}

		// Origin 14 (overflow in the old single-batch code) is positively cached.
		const callsBefore = calls.length;
		const again14 = await requestSiteFavicon(origins[13]);
		assert.equal(again14, results[13]);
		assert.equal(
			calls.length,
			callsBefore,
			"cache hit does not re-query bridge",
		);
	} finally {
		resetSiteFaviconCacheForTests();
	}
});
