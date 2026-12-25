import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * The browser tab's client hints (`src/main/browser/client-hints.ts`). The
 * defect these pin: the tab claimed `Chrome/156` in its UA string and sent NO
 * `Sec-CH-UA*` on document requests, which no real Chromium browser does, and
 * Google's sign-in refused it as "may not be secure". The GREASE values are
 * pinned against headers real browsers sent, not against this module's own
 * output, because the header must match the runtime's `navigator.userAgentData`
 * byte for byte.
 */
const bundle = await build({
	stdin: {
		contents: 'export * from "./src/main/browser/client-hints";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	external: ["electron"],
	write: false,
});
const hints = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/** No brand other than the engine's own may appear in any hint. */
const OTHER_PRODUCT = /Google Chrome|Electron|LocalOperator/;

const MAC = {
	chromeVersion: "156.0.8078.49",
	platform: "darwin",
	arch: "arm64",
	platformVersion: "27.2.0",
};

test("GREASE reproduces the brand lists real browsers sent", () => {
	// Measured 2026-11-07: Electron 45.1.0's own subresource header / JS brands.
	assert.equal(
		hints.brandHeader(hints.greasedBrandList(156, null)),
		'"Not:A-Brand";v="8", "Chromium";v="156"',
	);
	// Measured the same day: Google Chrome 156.0.8078.81 on this machine.
	assert.equal(
		hints.brandHeader(hints.greasedBrandList(156, null, "Google Chrome")),
		'"Not:A-Brand";v="8", "Chromium";v="156", "Google Chrome";v="156"',
	);
	assert.equal(
		hints.brandHeader(
			hints.greasedBrandList(156, "156.0.8078.81", "Google Chrome"),
		),
		'"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.81", "Google Chrome";v="156.0.8078.81"',
	);
	// Published Chrome 120 and 124 headers: a different GREASE char, version and order.
	assert.equal(
		hints.brandHeader(hints.greasedBrandList(120, null, "Google Chrome")),
		'"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
	);
	assert.equal(
		hints.brandHeader(hints.greasedBrandList(124, null, "Google Chrome")),
		'"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
	);
});

test("the tab presents the engine's own identity, consistently", () => {
	const composed = hints.composeClientHints(MAC);
	assert.deepEqual(composed.lowEntropy, {
		"sec-ch-ua": '"Not:A-Brand";v="8", "Chromium";v="156"',
		"sec-ch-ua-mobile": "?0",
		"sec-ch-ua-platform": '"macOS"',
	});
	assert.equal(
		composed.highEntropy["sec-ch-ua-full-version-list"],
		'"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.49"',
	);
	assert.equal(composed.highEntropy["sec-ch-ua-arch"], '"arm"');
	assert.equal(composed.highEntropy["sec-ch-ua-bitness"], '"64"');
	assert.equal(composed.highEntropy["sec-ch-ua-platform-version"], '"27.2.0"');
	// No other brand is claimed anywhere.
	for (const value of Object.values({
		...composed.lowEntropy,
		...composed.highEntropy,
	})) {
		assert.doesNotMatch(value, OTHER_PRODUCT);
	}
});

test("Windows sends the low-entropy trio and omits only the platform version", () => {
	const win = hints.composeClientHints({
		...MAC,
		platform: "win32",
		arch: "x64",
	});
	assert.deepEqual(win.lowEntropy, {
		"sec-ch-ua": '"Not:A-Brand";v="8", "Chromium";v="156"',
		"sec-ch-ua-mobile": "?0",
		"sec-ch-ua-platform": '"Windows"',
	});
	assert.equal(win.highEntropy["sec-ch-ua-platform-version"], undefined);
	assert.equal(win.highEntropy["sec-ch-ua-arch"], '"x86"');
	assert.equal(win.highEntropy["sec-ch-ua-bitness"], '"64"');
});

test("a request gains only the hints it is missing, and only where Chrome sends them", () => {
	const composed = hints.composeClientHints(MAC);
	const doc = hints.withClientHints(
		"https://accounts.google.com/",
		{ "User-Agent": "ua" },
		composed,
		undefined,
	);
	assert.equal(doc["sec-ch-ua"], '"Not:A-Brand";v="8", "Chromium";v="156"');
	assert.equal(doc["sec-ch-ua-platform"], '"macOS"');
	assert.equal(doc["sec-ch-ua-arch"], undefined, "no opt-in, no high entropy");

	// The renderer's own header (any case) is the runtime's truth and wins.
	const sub = hints.withClientHints(
		"https://accounts.google.com/x",
		{ "Sec-CH-UA": "renderer" },
		composed,
		undefined,
	);
	assert.equal(sub["Sec-CH-UA"], "renderer");
	assert.equal(sub["sec-ch-ua"], undefined);

	const opted = hints.withClientHints(
		"https://accounts.google.com/",
		{},
		composed,
		hints.parseAcceptCh(["Sec-CH-UA-Arch, sec-ch-ua-full-version-list"]),
	);
	assert.equal(opted["sec-ch-ua-arch"], '"arm"');
	assert.ok(opted["sec-ch-ua-full-version-list"]);
	assert.equal(opted["sec-ch-ua-model"], undefined, "not asked for");

	// Chrome withholds hints from non-trustworthy URLs; loopback is trustworthy.
	assert.deepEqual(
		hints.withClientHints("http://example.com/", {}, composed, undefined),
		{},
	);
	for (const url of [
		"http://127.0.0.1:8080/",
		"http://localhost/",
		"http://app.localhost/",
		"wss://example.com/",
	]) {
		assert.ok(
			hints.withClientHints(url, {}, composed, undefined)["sec-ch-ua"],
			url,
		);
	}
});

/** A fake browser session with the two listeners captured. */
function installed(options) {
	const calls = [];
	const session = {
		webRequest: {
			onBeforeSendHeaders: (fn) => calls.push(["send", fn]),
			onHeadersReceived: (fn) => calls.push(["recv", fn]),
		},
	};
	const lines = [];
	const handle = hints.installClientHints(
		session,
		MAC,
		(l) => lines.push(l),
		options,
	);
	const recv = calls.find(([k]) => k === "recv")[1];
	const sendFn = calls.find(([k]) => k === "send")[1];
	const receive = (
		url,
		resourceType,
		accept,
		{
			webContentsId,
			permissionsPolicy,
			statusCode,
			contentDisposition,
			extraHeaders,
		} = {},
	) => {
		const responseHeaders = { ...(extraHeaders ?? {}) };
		if (accept !== undefined) responseHeaders["Accept-CH"] = [accept];
		if (permissionsPolicy !== undefined) {
			responseHeaders["Permissions-Policy"] = Array.isArray(permissionsPolicy)
				? permissionsPolicy
				: [permissionsPolicy];
		}
		if (contentDisposition !== undefined) {
			responseHeaders["Content-Disposition"] = Array.isArray(contentDisposition)
				? contentDisposition
				: [contentDisposition];
		}
		recv(
			{
				url,
				resourceType,
				webContentsId,
				statusCode,
				responseHeaders,
			},
			() => {},
		);
	};
	/** One request; `top` is the top-level document URL its frame reports. */
	const send = (
		url,
		resourceType,
		top,
		requestHeaders = {},
		{ webContentsId } = {},
	) => {
		let sent;
		sendFn(
			{
				url,
				resourceType,
				webContentsId,
				requestHeaders,
				frame: top ? { top: { url: top } } : null,
			},
			(r) => {
				sent = r.requestHeaders;
			},
		);
		return sent;
	};
	return { session, calls, lines, handle, receive, send };
}

const HE = "Sec-CH-UA-Platform-Version, Sec-CH-UA-Arch";
const GOOGLE = "https://accounts.google.com/v3/signin";

test("a top-level document opts its own origin in, and the next requests carry it", () => {
	const s = installed();
	s.receive(GOOGLE, "mainFrame", HE);
	const doc = s.send("https://accounts.google.com/next", "mainFrame", null);
	assert.equal(doc["sec-ch-ua-platform-version"], '"27.2.0"');
	assert.equal(doc["sec-ch-ua-arch"], '"arm"');
	assert.equal(doc["sec-ch-ua"], '"Not:A-Brand";v="8", "Chromium";v="156"');
	// Its own subresources, under it as top level, carry it too.
	const sub = s.send("https://accounts.google.com/x.js", "script", GOOGLE);
	assert.equal(sub["sec-ch-ua-arch"], '"arm"');
});

test("Accept-CH over plain http to a remote host is ignored", () => {
	const s = installed();
	s.receive("http://plain.example/", "mainFrame", HE);
	// Same host over https is a different origin and never opted in.
	const doc = s.send("https://plain.example/", "mainFrame", null);
	assert.equal(doc["sec-ch-ua-arch"], undefined);
	assert.ok(doc["sec-ch-ua"], "low entropy still goes to https");
});

test("Accept-CH on a subresource or iframe response opts nothing in", () => {
	const s = installed();
	s.receive("https://tracker.example/p.gif", "image", HE);
	s.receive("https://tracker.example/frame", "subFrame", HE);
	const doc = s.send("https://tracker.example/", "mainFrame", null);
	assert.equal(doc["sec-ch-ua-arch"], undefined);
	assert.equal(doc["sec-ch-ua-platform-version"], undefined);
});

test("an opted-in origin gets low entropy only when it is a third party", () => {
	const s = installed();
	s.receive(GOOGLE, "mainFrame", HE);
	// accounts.google.com embedded or fetched from another top-level site.
	for (const type of ["subFrame", "image", "xhr"]) {
		const third = s.send(
			"https://accounts.google.com/embed",
			type,
			"https://news.example/",
		);
		assert.equal(third["sec-ch-ua-arch"], undefined, type);
		assert.ok(third["sec-ch-ua"], type);
	}
	// And a third party under the opted-in top level gets low entropy only too.
	const pixel = s.send("https://tracker.example/p.gif", "image", GOOGLE);
	assert.equal(pixel["sec-ch-ua-arch"], undefined);
	assert.ok(pixel["sec-ch-ua"]);
	// No frame at all: unknown top level, so low entropy only.
	const orphan = s.send("https://accounts.google.com/y", "xhr", null);
	assert.equal(orphan["sec-ch-ua-arch"], undefined);
});

test("forget drops one origin's opt-in, or all of them", () => {
	const s = installed();
	s.receive(GOOGLE, "mainFrame", HE);
	s.receive("https://github.com/", "mainFrame", HE);
	hints.forgetClientHintOptIns(s.session, "https://accounts.google.com");
	assert.equal(
		s.send("https://accounts.google.com/", "mainFrame", null)["sec-ch-ua-arch"],
		undefined,
	);
	assert.equal(
		s.send("https://github.com/", "mainFrame", null)["sec-ch-ua-arch"],
		'"arm"',
	);
	s.handle.forget();
	assert.equal(
		s.send("https://github.com/", "mainFrame", null)["sec-ch-ua-arch"],
		undefined,
	);
	// Low entropy is not opt-in state and survives a forget.
	assert.ok(s.send("https://github.com/", "mainFrame", null)["sec-ch-ua"]);
});

test("the opt-in map is capped, dropping the oldest origin", () => {
	const s = installed();
	s.receive("https://first.example/", "mainFrame", HE);
	for (let i = 0; i < hints.MAX_OPTED_IN_ORIGINS; i++)
		s.receive(`https://o${i}.example/`, "mainFrame", HE);
	assert.equal(
		s.send("https://first.example/", "mainFrame", null)["sec-ch-ua-arch"],
		undefined,
	);
	assert.equal(
		s.send("https://o0.example/", "mainFrame", null)["sec-ch-ua-arch"],
		'"arm"',
	);
});

test("installClientHints owns both session header listeners and removes them", () => {
	const s = installed();
	// Drift: a runtime whose own brand list differs is reported once.
	s.send("https://a.example/", "image", "https://a.example/", {
		"sec-ch-ua": "other",
	});
	s.send("https://a.example/", "image", "https://a.example/", {
		"sec-ch-ua": "other",
	});
	assert.equal(s.lines.filter((l) => l.includes("drift")).length, 1);

	s.handle.detach();
	assert.deepEqual(
		s.calls.slice(-2).map(([, fn]) => fn),
		[null, null],
	);
	// A detached install is no longer reachable through the session.
	hints.forgetClientHintOptIns(s.session);
});

test("parsePermissionsPolicyClientHints parses RFC 8941 ch-ua-* directives and fails closed", () => {
	const parsed = hints.parsePermissionsPolicyClientHints([
		'ch-ua-arch=*, ch-ua-bitness=(), ch-ua-full-version=(self "https://partner.example:8443/path?x=1" "http://127.0.0.1:9000" "http://insecure.example" "not-a-url"), geolocation=(), other=("a,b"), ch-ua-model=(self "https://ok.example";p=1);q=2',
	]);
	assert.equal(parsed.get("sec-ch-ua-arch"), "*");
	assert.deepEqual([...parsed.get("sec-ch-ua-bitness")], []);
	assert.deepEqual([...parsed.get("sec-ch-ua-full-version")].sort(), [
		"http://127.0.0.1:9000",
		"https://partner.example:8443",
		"self",
	]);
	assert.deepEqual([...parsed.get("sec-ch-ua-model")].sort(), [
		"https://ok.example",
		"self",
	]);
	// Non-client-hint directives are ignored.
	assert.equal(parsed.has("geolocation"), false);
	assert.equal(parsed.has("other"), false);

	// All 8 supported ch-ua-* directives map to lowercase sec-ch-ua-* header names.
	const all8 = hints.parsePermissionsPolicyClientHints([
		"ch-ua-arch=*, ch-ua-bitness=*, ch-ua-full-version=*, ch-ua-full-version-list=*, ch-ua-model=*, ch-ua-platform-version=*, ch-ua-wow64=*, ch-ua-form-factors=*",
	]);
	assert.deepEqual([...all8.keys()].sort(), [
		"sec-ch-ua-arch",
		"sec-ch-ua-bitness",
		"sec-ch-ua-form-factors",
		"sec-ch-ua-full-version",
		"sec-ch-ua-full-version-list",
		"sec-ch-ua-model",
		"sec-ch-ua-platform-version",
		"sec-ch-ua-wow64",
	]);

	// Malformed items and `(*)` fail closed (never wildcard).
	const bad = hints.parsePermissionsPolicyClientHints([
		'ch-ua-arch=(*), ch-ua-bitness=bogus, ch-ua-model=("https://unterminated',
	]);
	assert.deepEqual([...bad.get("sec-ch-ua-arch")], []);
	assert.equal(bad.has("sec-ch-ua-bitness"), false);
	assert.equal(bad.has("sec-ch-ua-model"), false);
	assert.equal(hints.parsePermissionsPolicyClientHints(undefined).size, 0);
});

test("delegatedHintsFor enforces Chrome same-origin and cross-origin delegation semantics", () => {
	const opted = new Set([
		"sec-ch-ua-arch",
		"sec-ch-ua-bitness",
		"sec-ch-ua-platform-version",
	]);
	const policy = hints.parsePermissionsPolicyClientHints([
		'ch-ua-arch=(self "https://partner.example"), ch-ua-bitness=(), ch-ua-platform-version=*',
	]);
	// Same-origin gets optedIn minus hints restricted without `self` or `*`.
	assert.deepEqual(
		[
			...hints.delegatedHintsFor(
				"https://site.example",
				"https://site.example",
				opted,
				policy,
			),
		].sort(),
		["sec-ch-ua-arch", "sec-ch-ua-platform-version"],
	);
	// Cross-origin partner gets only explicitly delegated + wildcard opted-in hints.
	assert.deepEqual(
		[
			...hints.delegatedHintsFor(
				"https://partner.example",
				"https://site.example",
				opted,
				policy,
			),
		].sort(),
		["sec-ch-ua-arch", "sec-ch-ua-platform-version"],
	);
	// Unlisted third-party origin gets wildcard opted-in hints only.
	assert.deepEqual(
		[
			...hints.delegatedHintsFor(
				"https://other.example",
				"https://site.example",
				opted,
				policy,
			),
		],
		["sec-ch-ua-platform-version"],
	);
	// Delegated hint NOT in Accept-CH is never sent cross-origin.
	const policyExtra = hints.parsePermissionsPolicyClientHints([
		"ch-ua-model=*",
	]);
	assert.equal(
		hints.delegatedHintsFor(
			"https://partner.example",
			"https://site.example",
			opted,
			policyExtra,
		),
		undefined,
	);
});

test("installClientHints delegates ch-ua-* via mainFrame Permissions-Policy and clears on navigation/empty Accept-CH/forget", () => {
	const s = installed();
	const TOP = "https://site.example/page";
	const PARTNER = "https://partner.example/frame";
	const UNLISTED = "https://unlisted.example/frame";

	// First mainFrame response opts in and delegates ch-ua-arch to PARTNER.
	s.receive(TOP, "mainFrame", "Sec-CH-UA-Arch, Sec-CH-UA-Bitness", {
		webContentsId: 42,
		permissionsPolicy:
			'ch-ua-arch=(self "https://partner.example"), ch-ua-bitness=()',
	});

	// Very first cross-origin iframe request to PARTNER receives delegated arch only.
	const partnerReq = s.send(
		PARTNER,
		"subFrame",
		TOP,
		{},
		{ webContentsId: 42 },
	);
	assert.equal(partnerReq["sec-ch-ua-arch"], '"arm"');
	assert.equal(partnerReq["sec-ch-ua-bitness"], undefined);

	// Non-delegated iframe receives low-entropy only.
	const unlistedReq = s.send(
		UNLISTED,
		"subFrame",
		TOP,
		{},
		{ webContentsId: 42 },
	);
	assert.equal(unlistedReq["sec-ch-ua-arch"], undefined);
	assert.ok(unlistedReq["sec-ch-ua"]);

	// Same-origin subresource respects `ch-ua-bitness=()`.
	const sameSub = s.send(
		"https://site.example/app.js",
		"script",
		TOP,
		{},
		{ webContentsId: 42 },
	);
	assert.equal(sameSub["sec-ch-ua-arch"], '"arm"');
	assert.equal(sameSub["sec-ch-ua-bitness"], undefined);

	// Invariant S1-1: a subframe's own Accept-CH or Permissions-Policy is ignored.
	s.receive(UNLISTED, "subFrame", "Sec-CH-UA-Model", {
		webContentsId: 42,
		permissionsPolicy: "ch-ua-arch=*, ch-ua-model=*",
	});
	const stillUnlisted = s.send(
		UNLISTED,
		"subFrame",
		TOP,
		{},
		{ webContentsId: 42 },
	);
	assert.equal(stillUnlisted["sec-ch-ua-arch"], undefined);
	assert.equal(stillUnlisted["sec-ch-ua-model"], undefined);

	// Navigating mainFrame to a page without Permissions-Policy clears prior delegation.
	s.receive("https://site.example/plain", "mainFrame", undefined, {
		webContentsId: 42,
	});
	const partnerAfterNav = s.send(
		PARTNER,
		"subFrame",
		"https://site.example/plain",
		{},
		{ webContentsId: 42 },
	);
	assert.equal(partnerAfterNav["sec-ch-ua-arch"], undefined);

	// Empty Accept-CH clears the origin's remembered opt-in.
	s.receive("https://site.example/clear", "mainFrame", "", {
		webContentsId: 42,
	});
	const afterClear = s.send(
		"https://site.example/next",
		"mainFrame",
		null,
		{},
		{ webContentsId: 42 },
	);
	assert.equal(afterClear["sec-ch-ua-arch"], undefined);

	// forget(origin) clears both acceptCh and docPolicies for that origin.
	s.receive(TOP, "mainFrame", "Sec-CH-UA-Arch", {
		webContentsId: 42,
		permissionsPolicy: "ch-ua-arch=*",
	});
	s.handle.forget("https://site.example");
	const afterForget = s.send(
		PARTNER,
		"subFrame",
		TOP,
		{},
		{ webContentsId: 42 },
	);
	assert.equal(afterForget["sec-ch-ua-arch"], undefined);
});

test("R1-3 & S1-4: malformed inner-list recovery, unbalanced delimiters, mixed-case duplicate headers, and non-committing mainFrame responses fail closed", () => {
	// R1-3: error recovery inside an inner list must NOT misparse inner tokens as
	// top-level directives (`ch-ua-model=*` inside malformed `ch-ua-arch=(...)`).
	const innerBad = hints.parsePermissionsPolicyClientHints([
		"ch-ua-arch=(@bad, ch-ua-model=*, x)",
	]);
	assert.equal(innerBad.size, 0);

	// S1-4(a): unbalanced `(` or `"` in an unrelated member must fail closed and
	// never drop a trailing restricting `ch-ua-arch=()` while keeping an earlier `*`.
	assert.equal(
		hints.parsePermissionsPolicyClientHints([
			'ch-ua-arch=*, unrelated=("unterminated, ch-ua-arch=()',
		]).size,
		0,
	);
	assert.equal(
		hints.parsePermissionsPolicyClientHints([
			"ch-ua-arch=*, unrelated=(unclosed, ch-ua-arch=()",
		]).size,
		0,
	);
	assert.equal(
		hints.parsePermissionsPolicyClientHints([
			"ch-ua-arch=*",
			'unrelated=("unterminated, ch-ua-arch=()',
		]).size,
		0,
	);

	// S1-4(b): mixed-case duplicate `Permissions-Policy` and `Accept-CH` header
	// keys merge all values, and duplicate directives intersect so `()` wins in
	// either order.
	const s = installed();
	const TOP = "https://site.example/doc";
	const PARTNER = "https://partner.example/frame";
	s.receive(TOP, "mainFrame", undefined, {
		webContentsId: 9,
		statusCode: 200,
		extraHeaders: {
			"Accept-CH": ["Sec-CH-UA-Arch"],
			"accept-ch": ["Sec-CH-UA-Bitness"],
			"Permissions-Policy": ["ch-ua-arch=*, ch-ua-bitness=*"],
			"permissions-policy": ["ch-ua-arch=()"],
		},
	});
	const partner1 = s.send(PARTNER, "subFrame", TOP, {}, { webContentsId: 9 });
	assert.equal(
		partner1["sec-ch-ua-arch"],
		undefined,
		"restricted ch-ua-arch=() beats ch-ua-arch=*",
	);
	assert.equal(
		partner1["sec-ch-ua-bitness"],
		'"64"',
		"both Accept-CH case variants merged and unrestricted bitness delegated",
	);
	const same1 = s.send(
		"https://site.example/app.js",
		"script",
		TOP,
		{},
		{ webContentsId: 9 },
	);
	assert.equal(
		same1["sec-ch-ua-arch"],
		undefined,
		"same-origin also honours intersected ch-ua-arch=()",
	);

	// Reverse order: `()` first, `*` second still stays restricted!
	s.receive(TOP, "mainFrame", undefined, {
		webContentsId: 9,
		statusCode: 200,
		extraHeaders: {
			"permissions-policy": ["ch-ua-arch=()"],
			"Permissions-Policy": ["ch-ua-arch=*"],
		},
	});
	const partnerRev = s.send(PARTNER, "subFrame", TOP, {}, { webContentsId: 9 });
	assert.equal(partnerRev["sec-ch-ua-arch"], undefined);

	// S1-4(c): 302 redirect, 204, 205, and Content-Disposition: attachment on
	// mainFrame must NOT poison docPolicies or acceptCh for the committed doc.
	s.receive(TOP, "mainFrame", "Sec-CH-UA-Arch", {
		webContentsId: 10,
		statusCode: 200,
		permissionsPolicy: 'ch-ua-arch=(self "https://partner.example")',
	});
	for (const nonCommit of [
		{
			statusCode: 302,
			permissionsPolicy: "ch-ua-arch=*, ch-ua-model=*",
			accept: "Sec-CH-UA-Model",
		},
		{
			statusCode: 204,
			permissionsPolicy: "ch-ua-arch=*",
			accept: "Sec-CH-UA-Model",
		},
		{
			statusCode: 205,
			permissionsPolicy: "ch-ua-arch=*",
			accept: "Sec-CH-UA-Model",
		},
		{
			statusCode: 200,
			contentDisposition: 'attachment; filename="report.csv"',
			permissionsPolicy: "ch-ua-arch=*",
			accept: "Sec-CH-UA-Model",
		},
		{
			statusCode: 200,
			extraHeaders: { "content-disposition": ["ATTACHMENT"] },
			permissionsPolicy: "ch-ua-arch=*",
			accept: "Sec-CH-UA-Model",
		},
	]) {
		s.receive(TOP, "mainFrame", nonCommit.accept, {
			webContentsId: 10,
			statusCode: nonCommit.statusCode,
			contentDisposition: nonCommit.contentDisposition,
			extraHeaders: nonCommit.extraHeaders,
			permissionsPolicy: nonCommit.permissionsPolicy,
		});
	}
	// Still committed to original policy: PARTNER gets arch only, UNLISTED gets nothing, Model never opted in.
	const partnerStill = s.send(
		PARTNER,
		"subFrame",
		TOP,
		{},
		{ webContentsId: 10 },
	);
	assert.equal(partnerStill["sec-ch-ua-arch"], '"arm"');
	assert.equal(partnerStill["sec-ch-ua-model"], undefined);
	const unlistedStill = s.send(
		"https://unlisted.example/frame",
		"subFrame",
		TOP,
		{},
		{ webContentsId: 10 },
	);
	assert.equal(unlistedStill["sec-ch-ua-arch"], undefined);

	// Control: 200 with Content-Disposition: inline still commits normally.
	s.receive(TOP, "mainFrame", "Sec-CH-UA-Arch", {
		webContentsId: 10,
		statusCode: 200,
		contentDisposition: 'inline; filename="doc.html"',
		permissionsPolicy: "ch-ua-arch=()",
	});
	const partnerAfterInline = s.send(
		PARTNER,
		"subFrame",
		TOP,
		{},
		{ webContentsId: 10 },
	);
	assert.equal(partnerAfterInline["sec-ch-ua-arch"], undefined);
});

test("M1: with sessionUserAgent option non-Google mainFrame never leaks stale Electron UA on first nav off Google", () => {
	const sessionUa = "Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36";
	const stale =
		"Mozilla/5.0 Chrome/156.0.8078.49 Electron/45.1.0 Safari/537.36";
	const s = installed({ sessionUserAgent: sessionUa });
	try {
		const off = s.send(
			"http://127.0.0.1:8080/landing",
			"mainFrame",
			undefined,
			{ "User-Agent": stale, Accept: "text/html" },
		);
		assert.equal(off["User-Agent"], sessionUa);
		assert.equal(off.Accept, "text/html");
		assert.ok(!String(off["User-Agent"]).includes("Electron/"));

		const onGoogle = s.send(GOOGLE, "mainFrame", undefined, {
			"User-Agent": sessionUa,
		});
		assert.ok(String(onGoogle["User-Agent"]).includes("Electron/"));

		// SubFrame UA is never rewritten by sessionUserAgent.
		const sf = s.send(
			"https://accounts.google.com/gsi/button",
			"subFrame",
			"http://127.0.0.1:8080/",
			{ "User-Agent": sessionUa },
			{ webContentsId: 11 },
		);
		assert.equal(sf["User-Agent"], sessionUa);
	} finally {
		s.handle.detach();
	}
});
