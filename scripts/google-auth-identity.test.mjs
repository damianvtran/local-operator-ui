import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const require = createRequire(import.meta.url);

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/main/browser/google-auth-identity";',
			'export { installClientHints, composeClientHints } from "./src/main/browser/client-hints";',
			'export { AuthRequests, AUTH_REQUEST_MAX_AGE_MS } from "./src/main/browser/extensions/auth-request";',
			'export { WEBAUTHN_CHOOSER_TIMEOUT_MS } from "./src/main/webauthn";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		electron: join(process.cwd(), "scripts/browser-electron-stub.ts"),
	},
});
const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const {
	applyGoogleAuthUserAgent,
	googleAuthCommitUserAgentPlan,
	composeElectronUserAgent,
	isGoogleAuthUrl,
	nativeElectronUserAgent,
	shouldUseGoogleAuthIdentity,
	withGoogleAuthUserAgent,
	installClientHints,
	AUTH_REQUEST_MAX_AGE_MS,
	WEBAUTHN_CHOOSER_TIMEOUT_MS,
} = mod;

const {
	installChromeSurface,
} = require("../src/main/browser/chrome-surface.preload.js");

test("Google auth host recognition is exact, https-only and never broad", () => {
	assert.equal(
		isGoogleAuthUrl("https://accounts.google.com/v3/signin/identifier"),
		true,
	);
	assert.equal(isGoogleAuthUrl("https://accounts.google.com"), true);
	assert.equal(
		isGoogleAuthUrl("https://accounts.youtube.com/accounts/CheckConnection"),
		true,
	);
	for (const bad of [
		"http://accounts.google.com/v3/signin/identifier",
		"https://accounts.google.com.evil.example/",
		"https://evilaccounts.google.com/",
		"https://www.google.com/",
		"https://mail.google.com/",
		"https://accounts.youtube.com.evil.example/",
		"chrome-extension://abcdefg/",
		"about:blank",
		"not a url",
		"",
		null,
		undefined,
	]) {
		assert.equal(isGoogleAuthUrl(bad), false, String(bad));
	}
});

test("shouldUseGoogleAuthIdentity covers Google URLs and Google-initiated subresources only", () => {
	assert.equal(
		shouldUseGoogleAuthIdentity(
			"https://accounts.google.com/v3/signin/identifier",
			"",
			"mainFrame",
		),
		true,
	);
	// Top-level navigation AWAY from Google must not keep the auth UA.
	assert.equal(
		shouldUseGoogleAuthIdentity(
			"https://example.com/dashboard",
			"https://accounts.google.com/v3/signin/challenge",
			"mainFrame",
		),
		false,
	);
	assert.equal(
		shouldUseGoogleAuthIdentity(
			"https://www.gstatic.com/recaptcha/api.js",
			"https://accounts.google.com/",
			"script",
		),
		true,
	);
	assert.equal(
		shouldUseGoogleAuthIdentity(
			"https://example.com/api",
			"https://example.com/",
			"xhr",
		),
		false,
	);
});

test("native Electron UA formula and header rewrite preserve casing and all other headers", () => {
	const ua = composeElectronUserAgent({
		chromeVersion: "156.0.8078.49",
		electronVersion: "45.1.0",
		platform: "darwin",
	});
	assert.equal(
		ua,
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.49 Electron/45.1.0 Safari/537.36",
	);
	assert.equal(
		nativeElectronUserAgent(),
		composeElectronUserAgent({
			chromeVersion: process.versions.chrome ?? "0.0.0.0",
			electronVersion: process.versions.electron ?? "0.0.0",
		}),
	);
	assert.match(nativeElectronUserAgent(), / Electron\//);

	const headers = {
		"user-agent": "old-ua",
		Accept: "text/html",
		Referer: "https://accounts.google.com/",
	};
	const next = withGoogleAuthUserAgent(
		"https://accounts.google.com/",
		undefined,
		"mainFrame",
		headers,
		undefined,
		ua,
	);
	assert.equal(next["user-agent"], ua);
	assert.equal(
		"User-Agent" in next,
		false,
		"no duplicate case-variant User-Agent key",
	);
	assert.equal(next.Accept, "text/html");
	assert.equal(headers["user-agent"], "old-ua", "input object not mutated");

	const nonGoogle = { "User-Agent": "chrome-ua" };
	assert.equal(
		withGoogleAuthUserAgent(
			"https://web.whatsapp.com/",
			undefined,
			"mainFrame",
			nonGoogle,
		),
		nonGoogle,
		"non-Google headers returned untouched by reference when sessionUa omitted",
	);
});

test("installClientHints keeps ONE session hook and aligns Google auth UA while leaving non-Google headers alone", () => {
	const calls = {};
	const fakeSession = {
		webRequest: {
			onHeadersReceived(fn) {
				calls.headersReceived = fn;
			},
			onBeforeSendHeaders(fn) {
				calls.beforeSendHeaders = fn;
			},
		},
	};
	const handle = installClientHints(
		fakeSession,
		{
			chromeVersion: "156.0.8078.49",
			platform: "darwin",
			arch: "arm64",
			platformVersion: "27.3.0",
		},
		undefined,
	);
	const run = (details) => {
		let out = null;
		calls.beforeSendHeaders(details, (r) => {
			out = r;
		});
		return out?.requestHeaders ?? {};
	};
	const g = run({
		url: "https://accounts.google.com/v3/signin/identifier",
		resourceType: "mainFrame",
		referrer: "",
		requestHeaders: { "User-Agent": "session-default-ua" },
	});
	assert.equal(g["User-Agent"], nativeElectronUserAgent());
	assert.equal(g["sec-ch-ua"], '"Not:A-Brand";v="8", "Chromium";v="156"');

	const ng = run({
		url: "https://web.whatsapp.com/",
		resourceType: "mainFrame",
		referrer: "",
		requestHeaders: {
			"User-Agent": "Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36",
		},
	});
	assert.equal(ng["User-Agent"], "Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36");
	assert.equal(ng["sec-ch-ua"], '"Not:A-Brand";v="8", "Chromium";v="156"');
	handle.detach();
	assert.equal(calls.beforeSendHeaders, null);
});

test("applyGoogleAuthUserAgent sets native UA on Google auth docs and resets ('') elsewhere", () => {
	const set = [];
	const contents = {
		isDestroyed: () => false,
		setUserAgent: (ua) => set.push(ua),
	};
	applyGoogleAuthUserAgent(
		contents,
		"https://accounts.google.com/v3/signin/identifier",
	);
	applyGoogleAuthUserAgent(contents, "https://web.whatsapp.com/");
	applyGoogleAuthUserAgent(contents, "https://accounts.youtube.com/");
	assert.deepEqual(set, [
		nativeElectronUserAgent(),
		"",
		nativeElectronUserAgent(),
	]);

	const dead = {
		isDestroyed: () => true,
		setUserAgent: () => {
			throw new Error("must not be called on destroyed webContents");
		},
	};
	assert.doesNotThrow(() =>
		applyGoogleAuthUserAgent(dead, "https://accounts.google.com/"),
	);
});

test("googleAuthCommitUserAgentPlan defers the non-Google reset that would reload the committed document", () => {
	// A Google-host commit takes the Electron UA now, whatever is armed.
	assert.equal(
		googleAuthCommitUserAgentPlan(
			"https://accounts.google.com/v3/signin/accountchooser",
			"",
		),
		"apply",
	);
	assert.equal(
		googleAuthCommitUserAgentPlan(
			"https://accounts.google.com/v3/signin/accountchooser",
			nativeElectronUserAgent(),
		),
		"apply",
	);
	// THE OKTA CALLBACK CASE: the navigation started on accounts.google.com and
	// was redirected to auth.mongodb.com, so the Electron override is still armed
	// at commit. Clearing it synchronously makes Chromium reload the just-committed
	// URL (BYPASSING_CACHE) while it is still loading — a second GET of the
	// single-use /oauth2/v1/authorize/callback. It must be deferred instead.
	assert.equal(
		googleAuthCommitUserAgentPlan(
			"https://auth.mongodb.com/oauth2/v1/authorize/callback?code=one-time",
			nativeElectronUserAgent(),
		),
		"defer-reset",
	);
	// No Electron override armed (cleared at did-start-navigation, or the
	// webContents still on the session UA): nothing to change, never a set call
	// that could differ from the current override and reload the page.
	assert.equal(
		googleAuthCommitUserAgentPlan("https://web.whatsapp.com/", ""),
		"none",
	);
	assert.equal(
		googleAuthCommitUserAgentPlan(
			"https://web.whatsapp.com/",
			"Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36",
		),
		"none",
	);
});

test("installChromeSurface provides Chrome loadTimes/csi/app with non-zero monotonic timing and idempotence", () => {
	const timeOrigin = 1_700_000_000_000;
	const target = {
		performance: {
			timeOrigin,
			now: () => 2500,
			// Simulate zeroed deprecated `performance.timing` (cross-origin-isolated pages).
			timing: {
				navigationStart: 0,
				responseStart: 0,
				domContentLoadedEventEnd: 0,
				loadEventEnd: 0,
			},
			getEntriesByType: () => [],
		},
	};
	installChromeSurface(target);
	assert.deepEqual(Object.keys(target.chrome).sort(), [
		"app",
		"csi",
		"loadTimes",
	]);
	const lt = target.chrome.loadTimes();
	assert.equal(lt.requestTime, (timeOrigin - 80) / 1000);
	assert.ok(
		lt.requestTime < lt.startLoadTime,
		"requestTime precedes navigation start",
	);
	for (const key of [
		"requestTime",
		"startLoadTime",
		"commitLoadTime",
		"finishDocumentLoadTime",
		"finishLoadTime",
	]) {
		assert.ok(
			Number.isFinite(lt[key]) && lt[key] > 0,
			`${key} non-zero finite`,
		);
	}
	assert.ok(
		lt.requestTime <= lt.startLoadTime &&
			lt.startLoadTime <= lt.commitLoadTime &&
			lt.commitLoadTime <= lt.finishDocumentLoadTime &&
			lt.finishDocumentLoadTime <= lt.finishLoadTime,
		"loadTimes milestones are monotonic even with zeroed performance.timing",
	);
	const c = target.chrome.csi();
	assert.equal(c.startE, timeOrigin);
	assert.ok(c.onloadT >= c.startE && c.pageT === 2500);
	assert.equal(target.chrome.app.getIsInstalled(), false);
	let state = null;
	target.chrome.app.installState((s) => {
		state = s;
	});
	assert.equal(state, "not_installed");
	assert.equal(target.chrome.app.runningState(), "cannot_run");

	// Idempotent: keeps existing function references.
	const firstLoadTimes = target.chrome.loadTimes;
	installChromeSurface(target);
	assert.equal(target.chrome.loadTimes, firstLoadTimes);

	// Pre-existing Chrome loadTimes is left completely alone.
	const existing = () => "native";
	const hasChrome = {
		chrome: { loadTimes: existing },
		performance: target.performance,
	};
	installChromeSurface(hasChrome);
	assert.equal(hasChrome.chrome.loadTimes, existing);
	assert.equal("csi" in hasChrome.chrome, false);
});

test("AuthRequests max age exceeds the WebAuthn chooser's 60s default budget", () => {
	assert.ok(AUTH_REQUEST_MAX_AGE_MS > WEBAUTHN_CHOOSER_TIMEOUT_MS);
});

test("M2: subFrame User-Agent is never rewritten while Google mainFrame and Google subresources use Electron UA", () => {
	const electronUa = "ELECTRON_UA_FOR_TEST";
	const sessionUa = "SESSION_UA_FOR_TEST";
	const headers = { "User-Agent": sessionUa, Accept: "*/*" };

	for (const [url, referrer] of [
		[
			"https://accounts.google.com/gsi/button?type=standard",
			"https://example.com/",
		],
		[
			"https://accounts.google.com/v3/signin/identifier",
			"https://accounts.google.com/",
		],
		[
			"https://example.com/frame",
			"https://accounts.google.com/v3/signin/identifier",
		],
	]) {
		assert.equal(
			shouldUseGoogleAuthIdentity(url, referrer, "subFrame"),
			false,
			`subFrame never takes Google auth identity: ${url}`,
		);
		assert.equal(
			withGoogleAuthUserAgent(
				url,
				referrer,
				"subFrame",
				headers,
				sessionUa,
				electronUa,
			),
			headers,
			`subFrame header untouched by reference: ${url}`,
		);
	}

	// mainFrame on Google auth hosts -> Electron UA.
	assert.equal(
		withGoogleAuthUserAgent(
			"https://accounts.google.com/v3/signin/identifier",
			"",
			"mainFrame",
			headers,
			sessionUa,
			electronUa,
		)["User-Agent"],
		electronUa,
	);

	// Non-mainFrame, non-subFrame subresources from a Google auth referrer -> Electron UA.
	for (const type of ["xhr", "script", "image", "stylesheet"]) {
		assert.equal(
			withGoogleAuthUserAgent(
				"https://www.gstatic.com/recaptcha/api.js",
				"https://accounts.google.com/v3/signin/identifier",
				type,
				headers,
				sessionUa,
				electronUa,
			)["User-Agent"],
			electronUa,
			`${type} from Google auth referrer uses Electron UA`,
		);
	}

	// mainFrame to non-Google URL from Google referrer -> session UA, never Electron UA.
	assert.equal(
		withGoogleAuthUserAgent(
			"https://example.com/redirect",
			"https://accounts.google.com/",
			"mainFrame",
			headers,
			sessionUa,
			electronUa,
		)["User-Agent"],
		sessionUa,
	);
});

test("M1: non-Google mainFrame pins wire User-Agent to sessionUa and leaves other requests untouched", () => {
	const sessionUa = "Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36";
	const staleElectron =
		"Mozilla/5.0 Chrome/156.0.8078.49 Electron/45.1.0 Safari/537.36";

	// Lowercase header key preserved; input object never mutated.
	const lower = { "user-agent": staleElectron, Accept: "text/html" };
	const lowerNext = withGoogleAuthUserAgent(
		"http://127.0.0.1:1234/ua-page",
		"https://accounts.google.com/",
		"mainFrame",
		lower,
		sessionUa,
	);
	assert.equal(lowerNext["user-agent"], sessionUa);
	assert.equal(lowerNext.Accept, "text/html");
	assert.equal("User-Agent" in lowerNext, false);
	assert.equal(lower["user-agent"], staleElectron, "input headers not mutated");

	// Canonical header key preserved; no duplicate casing variant added.
	const upperNext = withGoogleAuthUserAgent(
		"https://example.com/",
		undefined,
		"mainFrame",
		{ "User-Agent": staleElectron },
		sessionUa,
	);
	assert.deepEqual(upperNext, { "User-Agent": sessionUa });

	// Without sessionUa non-Google mainFrame is returned untouched by reference.
	const noOpt = { "User-Agent": staleElectron };
	assert.equal(
		withGoogleAuthUserAgent(
			"https://example.com/",
			undefined,
			"mainFrame",
			noOpt,
		),
		noOpt,
	);

	// sessionUa never applies to subFrame or subresources.
	const sub = { "User-Agent": "SUB_UA" };
	assert.equal(
		withGoogleAuthUserAgent(
			"https://example.com/frame",
			undefined,
			"subFrame",
			sub,
			sessionUa,
		),
		sub,
	);
});

test("M1/M2 through installClientHints single hook: wire UA matches navigator UA after leaving Google and in subFrames", () => {
	const sessionUa = "Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36";
	const staleElectron =
		"Mozilla/5.0 Chrome/156.0.8078.49 Electron/45.1.0 Safari/537.36";
	const calls = {};
	const fakeSession = {
		webRequest: {
			onHeadersReceived(fn) {
				calls.headersReceived = fn;
			},
			onBeforeSendHeaders(fn) {
				calls.beforeSendHeaders = fn;
			},
		},
	};
	const handle = installClientHints(
		fakeSession,
		{
			chromeVersion: "156.0.8078.49",
			platform: "darwin",
			arch: "arm64",
			platformVersion: "27.3.0",
		},
		undefined,
		{ sessionUserAgent: sessionUa },
	);
	const run = (details) => {
		let out = null;
		calls.beforeSendHeaders(details, (r) => {
			out = r;
		});
		return out?.requestHeaders ?? {};
	};

	// On Google: wire UA == Electron UA == navigator.userAgent on Google.
	const onGoogle = run({
		url: "https://accounts.google.com/AccountChooser",
		resourceType: "mainFrame",
		referrer: "",
		requestHeaders: { "User-Agent": sessionUa },
	});
	assert.equal(onGoogle["User-Agent"], nativeElectronUserAgent());

	// Leaving Google: Chromium snapshots stale Electron UA into details -> wire pinned to session UA.
	const offGoogle = run({
		url: "http://127.0.0.1:1234/ua-page",
		resourceType: "mainFrame",
		referrer: "https://accounts.google.com/",
		requestHeaders: { "User-Agent": staleElectron, Accept: "text/html" },
	});
	assert.equal(offGoogle["User-Agent"], sessionUa);
	assert.equal(offGoogle.Accept, "text/html");
	assert.equal(
		offGoogle["sec-ch-ua"],
		'"Not:A-Brand";v="8", "Chromium";v="156"',
	);

	// Embedded GIS subFrame on non-Google page: header keeps session UA (matches iframe navigator.userAgent).
	const gsiSub = run({
		url: "https://accounts.google.com/gsi/button?type=standard",
		resourceType: "subFrame",
		referrer: "http://127.0.0.1:1234/gsi-host",
		requestHeaders: { "User-Agent": sessionUa },
	});
	assert.equal(gsiSub["User-Agent"], sessionUa);
	handle.detach();
});
