/**
 * The desktop's sign-in callback detector keeps the core runtime's definition.
 *
 * `src/main/browser/callback-url.ts` is a port of
 * `local_operator/callback_url_redaction.py` (damianvtran/local-operator#4795).
 * These rows are the core PR's own cases, so a drift between the two shows up
 * here rather than as a URL one side masks and the other persists. Synthetic
 * values only.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
	stdin: {
		contents: 'export * from "./src/main/browser/callback-url";',
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	logLevel: "silent",
});
const {
	CALLBACK_REDACTION_MARKER: MARK,
	isCallbackUrl,
	maskCallbackText,
	pageStateCarriesCallback,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const CODE = "SYNTHcodeQ7x9Lm2Vb8Np4Rt6Wz";

test("the marker is the core runtime's", () => {
	assert.equal(MARK, `[${"red"}acted]`);
});

test("always-sensitive names are callbacks wherever they appear, query or fragment", () => {
	for (const name of [
		"access_token",
		"id_token",
		"refresh_token",
		"logout_token",
		"client_secret",
		"client_assertion",
		"assertion",
		"SAMLResponse",
		"SAMLart",
		"code_verifier",
		"oauth_token",
		"oauth_verifier",
		"token",
		"password",
		"passwd",
		"secret",
		"sig",
		"signature",
	]) {
		assert.equal(isCallbackUrl(`https://x.test/p?${name}=SYNTHv`), true, name);
		assert.equal(
			isCallbackUrl(`https://x.test/p#${name}=SYNTHv`),
			true,
			`#${name}`,
		);
	}
});

test("code/state/nonce/session_state count only on a callback-shaped URL", () => {
	const yes = [
		`https://x.test/callback?code=${CODE}`,
		`https://x.test/oauth2/cb?code=${CODE}&state=abc`,
		`https://x.test/home?code=${CODE}&state=SYNTH5f3a9c1e`,
		`https://x.test/home?code=${CODE}&session_state=s`,
		`https://x.test/home?code=${CODE}&iss=https%3A%2F%2Fidp`,
		`https://x.test/home?code=${CODE}&client_info=e30`,
		`https://x.test/home#code=${CODE}&state=SYNTH5f3a9c1e`,
	];
	const no = [
		"https://shop.test/checkout?code=US&state=CA",
		"https://shop.test/promo?code=SUMMERSALE2026PROMO&state=CA",
		"https://x.test/issues?state=closed",
		"https://x.test/search?q=token+code",
		`https://x.test/home?code=${CODE}`,
		"https://x.test/callback?code=short&state=SYNTH5f3a9c1e",
		"https://x.test/sso?SAMLRequest=abc&RelayState=%2Fdash",
		"https://x.test/callback?redirect_uri=https%3A%2F%2Fa&scope=openid",
		"https://x.test/callback?code=&state=",
		"https://x.test/plain",
	];
	for (const url of yes) assert.equal(isCallbackUrl(url), true, url);
	for (const url of no) assert.equal(isCallbackUrl(url), false, url);
});

test("masking touches values only, keeps RelayState and ordinary text, and is a no-op on clean text", () => {
	assert.equal(
		maskCallbackText(
			"see https://sp.test/acs?SAMLResponse=SYNTHsaml&RelayState=%2Fdash.",
		),
		`see https://sp.test/acs?SAMLResponse=${MARK}&RelayState=%2Fdash.`,
	);
	assert.equal(
		maskCallbackText(
			`app.test/callback?code=${CODE}&state=SYNTHst8x&scope=openid`,
		),
		`app.test/callback?code=${MARK}&state=${MARK}&scope=openid`,
	);
	const clean = "Search ?q=shoes&page=2 - https://shop.test/x?code=US&state=CA";
	assert.equal(maskCallbackText(clean), clean);
	// Idempotent: an already-masked value is not re-masked.
	const once = maskCallbackText(`https://x.test/p?token=${"SYNTH"}v`);
	assert.equal(maskCallbackText(once), once);
});

test("a long unbroken run is scanned in linear time", () => {
	const run = `data:text/plain,${"A".repeat(200_000)}?${"b".repeat(200_000)} https://x.test/p?token=${"SYNTH"}long`;
	const started = performance.now();
	const masked = maskCallbackText(run);
	const elapsed = performance.now() - started;
	assert.ok(masked.endsWith(`token=${MARK}`));
	assert.ok(elapsed < 1000, `took ${elapsed.toFixed(0)} ms`);
});

test("page state: a callback in UTF-8 or UTF-16LE strings is found; a clean one is not", () => {
	const callback = `https://x.test/callback?code=${CODE}&state=SYNTH5f3a9c1e`;
	const frame = (value, encoding) => {
		const body = Buffer.from(value, encoding);
		const length = Buffer.alloc(4);
		length.writeUInt32LE(body.length);
		return Buffer.concat([
			length,
			body,
			Buffer.alloc((4 - (body.length % 4)) % 4),
		]);
	};
	const state = (encoding, ...values) =>
		Buffer.concat(values.map((value) => frame(value, encoding))).toString(
			"base64",
		);
	assert.equal(
		pageStateCarriesCallback(state("utf16le", "https://x.test/", callback)),
		true,
	);
	assert.equal(
		pageStateCarriesCallback(state("utf8", "https://x.test/", callback)),
		true,
	);
	assert.equal(
		pageStateCarriesCallback(
			state("utf16le", "https://shop.test/x?q=shoes&page=2"),
		),
		false,
	);
	assert.equal(pageStateCarriesCallback("not base64 at all!!"), false);
});
