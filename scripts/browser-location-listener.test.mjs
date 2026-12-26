import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/**
 * Tests `browser-location-listener.ts` with mocked `navigator.permissions`,
 * `navigator.geolocation` and mocked `serve` transport — never a real browser
 * or real geolocation.
 */
const bundle = await build({
	stdin: {
		contents: [
			'export { runBrowserLocationCapture, evaluateBrowserLocationPrompt, hasElectronPreloadBridge, promptExpiryMs } from "./src/renderer/src/features/location/browser-location-listener";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	plugins: [
		{
			name: "stub-location-api",
			setup(b) {
				b.onResolve({ filter: /location-api$/ }, () => ({
					path: "location-api",
					namespace: "listener-stub",
				}));
				b.onLoad({ filter: /.*/, namespace: "listener-stub" }, () => ({
					contents:
						"export const postSessionLocation = async () => ({ status: 500 }); export const postLocationCancel = async () => ({ status: 200 });",
					loader: "js",
				}));
			},
		},
	],
	define: { "import.meta.env": "{}" },
});

const { runBrowserLocationCapture, hasElectronPreloadBridge, promptExpiryMs } =
	await import(
		`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
	);

const NOW = 1_798_000_000_000;
const NONCE = "c".repeat(64);
const REQ = "d".repeat(32);

const promptOf = (over = {}) => ({
	request_id: REQ,
	nonce: NONCE,
	target_surface: "web",
	target_device_id: null,
	expires_at_ms: NOW + 30_000,
	precision: "balanced",
	...over,
});

/** Builds mocked navigator + transport recording exact calls. */
function rig({ perm = "granted", geoMode = "ok", permThrows = false } = {}) {
	const calls = { permQueries: [], geoCalls: [], geoOptions: [], posts: [] };
	return {
		calls,
		deps: {
			now: () => NOW,
			queryPermissionState: async (name) => {
				calls.permQueries.push(name);
				if (permThrows) throw new Error("unsupported permissions query");
				return perm;
			},
			getCurrentPosition: (success, error, options) => {
				calls.geoCalls.push(options);
				calls.geoOptions.push(options);
				if (geoMode === "ok") {
					setTimeout(
						() =>
							success({
								coords: {
									latitude: 43.653225,
									longitude: -79.383186,
									accuracy: 11.4,
								},
								timestamp: NOW - 50,
							}),
						1,
					);
				} else if (geoMode === "denied") {
					setTimeout(() => error({ code: 1 }), 1);
				} else {
					setTimeout(() => error({ code: 3 }), 1);
				}
			},
			transport: async (sessionId, body) => {
				calls.posts.push({ sessionId, body: JSON.parse(JSON.stringify(body)) });
				return { status: 200 };
			},
		},
	};
}

test("Electron preload bridge presence blocks everything before any navigator access", async () => {
	assert.equal(hasElectronPreloadBridge({ api: { desktop: {} } }), true);
	assert.equal(hasElectronPreloadBridge({ electron: {} }), true);
	assert.equal(hasElectronPreloadBridge({}), false);
	assert.equal(hasElectronPreloadBridge(null), false);

	for (const isElectron of [true]) {
		const r = rig();
		const out = await runBrowserLocationCapture(
			{ sessionId: "s1", prompt: promptOf(), handled: new Set() },
			{ ...r.deps, isElectron },
		);
		assert.deepEqual(out, { outcome: "skipped_electron" });
		assert.equal(r.calls.permQueries.length, 0);
		assert.equal(r.calls.geoCalls.length, 0);
		assert.equal(r.calls.posts.length, 0);
	}
});

test("target_surface !== web is ignored (mobile/desktop/null never touched by browser listener)", async () => {
	for (const surface of ["mobile", "desktop", undefined, null, "WEB"]) {
		const r = rig();
		const out = await runBrowserLocationCapture(
			{
				sessionId: "s1",
				prompt: promptOf({ target_surface: surface }),
				handled: new Set(),
			},
			r.deps,
		);
		assert.equal(out.outcome, "skipped_ineligible");
		assert.equal(r.calls.permQueries.length, 0);
		assert.equal(r.calls.geoCalls.length, 0);
		assert.equal(r.calls.posts.length, 0);
	}
});

test("expired or unbounded prompts are never captured", async () => {
	assert.equal(promptExpiryMs({ expires_at: NOW / 1000 + 5 }), NOW + 5000);
	for (const p of [
		promptOf({ expires_at_ms: NOW - 1 }),
		promptOf({ expires_at_ms: undefined, expires_at: undefined }),
		promptOf({
			expires_at_ms: undefined,
			expires_at: new Date(NOW - 1000).toISOString(),
		}),
	]) {
		const r = rig();
		const out = await runBrowserLocationCapture(
			{ sessionId: "s1", prompt: p, handled: new Set() },
			r.deps,
		);
		assert.equal(out.outcome, "skipped_ineligible");
		assert.equal(out.reason, "expired_or_unbounded_prompt");
		assert.equal(r.calls.geoCalls.length, 0);
	}
});

test("permissions state denied: never calls getCurrentPosition, reports os_denied ONCE per (request_id, nonce)", async () => {
	const r = rig({ perm: "denied" });
	const handled = new Set();
	const first = await runBrowserLocationCapture(
		{ sessionId: "s1", prompt: promptOf(), handled },
		r.deps,
	);
	assert.deepEqual(first, { outcome: "os_denied", reported: true });
	assert.equal(r.calls.geoCalls.length, 0);
	assert.equal(r.calls.posts.length, 1);
	assert.deepEqual(r.calls.posts[0].body, {
		request_id: REQ,
		cancel_reason: "os_denied",
	});

	// Same (request_id, nonce) again — never re-prompts or re-posts.
	const second = await runBrowserLocationCapture(
		{ sessionId: "s1", prompt: promptOf(), handled },
		r.deps,
	);
	assert.deepEqual(second, { outcome: "skipped_duplicate" });
	assert.equal(r.calls.posts.length, 1);
	assert.equal(r.calls.geoCalls.length, 0);
});

test("granted/prompt posts exact 7-key browser fix body to session location route", async () => {
	for (const perm of ["granted", "prompt"]) {
		const r = rig({ perm });
		const out = await runBrowserLocationCapture(
			{
				sessionId: "s1",
				prompt: promptOf({ precision: "precise" }),
				handled: new Set(),
			},
			r.deps,
		);
		assert.deepEqual(out, { outcome: "fix_sent", status: 200 });
		assert.equal(r.calls.geoCalls.length, 1);
		assert.deepEqual(r.calls.geoOptions[0], {
			enableHighAccuracy: true,
			maximumAge: 45_000,
			timeout: 12_000,
		});
		assert.equal(r.calls.posts.length, 1);
		assert.equal(r.calls.posts[0].sessionId, "s1");
		const body = r.calls.posts[0].body;
		assert.deepEqual(Object.keys(body).sort(), [
			"accuracy_m",
			"lat",
			"lng",
			"nonce",
			"recorded_at_ms",
			"request_id",
			"source",
		]);
		assert.deepEqual(body, {
			request_id: REQ,
			nonce: NONCE,
			lat: 43.653225,
			lng: -79.383186,
			accuracy_m: 11.4,
			recorded_at_ms: NOW,
			source: "browser_geolocation",
		});
	}
});

test("balanced precision maps to enableHighAccuracy false", async () => {
	const r = rig({ perm: "granted" });
	await runBrowserLocationCapture(
		{
			sessionId: "s1",
			prompt: promptOf({ precision: "balanced" }),
			handled: new Set(),
		},
		r.deps,
	);
	assert.equal(r.calls.geoOptions[0].enableHighAccuracy, false);
});

test("unsupported permissions.query throws -> proceeds to getCurrentPosition once", async () => {
	const r = rig({ permThrows: true });
	const out = await runBrowserLocationCapture(
		{ sessionId: "s1", prompt: promptOf(), handled: new Set() },
		r.deps,
	);
	assert.equal(out.outcome, "fix_sent");
	assert.equal(r.calls.geoCalls.length, 1);
});

test("geolocation error PERMISSION_DENIED (1) reports os_denied once; timeout (3) cancels once without loop", async () => {
	const rDeny = rig({ perm: "granted", geoMode: "denied" });
	const outDeny = await runBrowserLocationCapture(
		{ sessionId: "s1", prompt: promptOf(), handled: new Set() },
		rDeny.deps,
	);
	assert.deepEqual(outDeny, { outcome: "os_denied", reported: true });
	assert.equal(rDeny.calls.geoCalls.length, 1);
	assert.deepEqual(
		rDeny.calls.posts.map((p) => p.body.cancel_reason),
		["os_denied"],
	);

	const rTimeout = rig({ perm: "granted", geoMode: "timeout" });
	const outTimeout = await runBrowserLocationCapture(
		{ sessionId: "s1", prompt: promptOf(), handled: new Set() },
		rTimeout.deps,
	);
	assert.equal(outTimeout.outcome, "capture_error");
	assert.equal(rTimeout.calls.geoCalls.length, 1);
	assert.equal(rTimeout.calls.posts.length, 1);
	assert.equal(rTimeout.calls.posts[0].body.cancel_reason, "cancelled");
});

test("concurrent StrictMode double-call before await resolves still captures ONCE", async () => {
	const r = rig({ perm: "granted" });
	const handled = new Set();
	const [a, b] = await Promise.all([
		runBrowserLocationCapture(
			{ sessionId: "s1", prompt: promptOf(), handled },
			r.deps,
		),
		runBrowserLocationCapture(
			{ sessionId: "s1", prompt: promptOf(), handled },
			r.deps,
		),
	]);
	const outcomes = [a.outcome, b.outcome].sort();
	assert.deepEqual(outcomes, ["fix_sent", "skipped_duplicate"]);
	assert.equal(r.calls.geoCalls.length, 1);
	assert.equal(r.calls.posts.length, 1);
});

test("409 stale_fix takes ONE fresh GPS fix with maximumAge 0 and retries once", async () => {
	const r = rig({ perm: "granted" });
	const postAttempts = [];
	let staleRemaining = 1;
	const fixedDeps = {
		...r.deps,
		getCurrentPosition: (success, _error, options) => {
			r.calls.geoCalls.push(options);
			const age = options.maximumAge;
			setTimeout(
				() =>
					success({
						coords: { latitude: 43.65, longitude: -79.38, accuracy: 8 },
						timestamp: NOW + age,
					}),
				1,
			);
		},
		transport: async (_sessionId, body) => {
			postAttempts.push(JSON.parse(JSON.stringify(body)));
			if (staleRemaining > 0) {
				staleRemaining -= 1;
				return { status: 409, body: { error: "stale_fix" } };
			}
			return { status: 200, body: { ok: true } };
		},
	};
	const out = await runBrowserLocationCapture(
		{
			sessionId: "s1",
			prompt: promptOf({ created_at_ms: NOW - 5000 }),
			handled: new Set(),
		},
		fixedDeps,
	);
	assert.deepEqual(out, { outcome: "fix_sent", status: 200 });
	assert.equal(r.calls.geoCalls.length, 2);
	assert.equal(r.calls.geoCalls[0].maximumAge, 45_000);
	assert.equal(r.calls.geoCalls[1].maximumAge, 0);
	assert.equal(postAttempts.length, 2);
	assert.equal(postAttempts[1].recorded_at_ms, NOW);

	// If retry ALSO returns stale_fix, never loop (at most 2 posts total).
	let n = 0;
	const r2 = rig({ perm: "granted" });
	const out2 = await runBrowserLocationCapture(
		{ sessionId: "s1", prompt: promptOf(), handled: new Set() },
		{
			...r2.deps,
			transport: async () => {
				n += 1;
				return { status: 409, body: { error: "stale_fix" } };
			},
		},
	);
	assert.equal(out2.outcome, "fix_failed");
	assert.equal(n, 2);
});

test("unmount/session change (shouldContinue false after permission read) aborts before capture", async () => {
	const r = rig({ perm: "granted" });
	const out = await runBrowserLocationCapture(
		{ sessionId: "s1", prompt: promptOf(), handled: new Set() },
		{ ...r.deps, shouldContinue: () => false },
	);
	assert.equal(out.outcome, "cancelled_stale");
	assert.equal(r.calls.geoCalls.length, 0);
	assert.equal(r.calls.posts.length, 0);
});
