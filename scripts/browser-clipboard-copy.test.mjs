/**
 * Session permissions, Accept-Language formatting, the host-side clipboard arm
 * ledger, and the `copy` action that lets an agent copy without the value
 * entering a transcript.
 *
 * WHAT THESE TESTS ARE: the shipped TypeScript, bundled in memory with esbuild,
 * driven against a fake Session (so the two Electron permission handlers and
 * `setUserAgent` call are the ones the real install path registered), the
 * monotonic host-side arm ledger, and the electron stub's in-memory clipboard.
 *
 * EVERY TOKEN BELOW IS SYNTHETIC. Nothing here is a credential, and nothing here
 * prints one: the assertions about the receipt are about its SHAPE.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { Script, runInNewContext } from "node:vm";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/main/browser/profile";',
			'export * from "./src/main/browser/actions/clipboard-shim";',
			'export { copy } from "./src/main/browser/actions/page";',
			'export * from "./src/main/browser/protocol";',
			// The stub's own clipboard, so a test can read what the host wrote and can
			// make the write fail the way a locked clipboard does.
			'export { clipboard } from "electron";',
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
	installBrowserSessionHandlers,
	browserAcceptLanguages,
	browserUserAgent,
	armHostClipboardWrite,
	clearHostClipboardArm,
	consumeHostClipboardArm,
	limitHostClipboardArm,
	onHostClipboardArm,
	HumanClipboardActivations,
	allowAgentClipboardWrite,
	isHumanClipboardActivationKey,
	HUMAN_CLIPBOARD_ACTIVATION_WINDOW_MS,
	CLIPBOARD_ARM_WINDOW_MS,
	CLIPBOARD_SHIM_MAX_BYTES,
	copy,
	clipboard,
} = mod;

// Keep Electron EXTERNAL here: rehydrate real V8 cached data and execute its
// CommonJS wrapper without importModuleDynamically, as electron-vite's loader
// does. This is a loader contract test, not native Electron/OS clipboard proof.
const vmBundle = await build({
	stdin: {
		contents: [
			'export { copy } from "./src/main/browser/actions/page";',
			'export * from "./src/main/browser/actions/clipboard-shim";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "cjs",
	platform: "node",
	write: false,
	external: ["electron"],
});
const vmSource = `(function(require, module, exports) {${vmBundle.outputFiles[0].text}\n})`;
const vmCache = new Script(vmSource).createCachedData();
const compiled = new Script(vmSource, { cachedData: vmCache });
assert.equal(compiled.cachedDataRejected, false);
const vmClipboard = {
	text: "",
	writeText(text) {
		this.text = text;
	},
	readText() {
		return this.text;
	},
};
const nodeRequire = createRequire(import.meta.url);
let electronLoads = 0;
const vmModule = { exports: {} };
compiled.runInThisContext()(
	(name) => {
		if (name === "electron") {
			electronLoads++;
			return { clipboard: vmClipboard };
		}
		return nodeRequire(name);
	},
	vmModule,
	vmModule.exports,
);
assert.equal(electronLoads, 0, "loading the module must not resolve Electron");
const compiledApi = vmModule.exports;

// ---- Accept-Language & session user agent ---------------------------------

function fakeSession() {
	const handlers = {};
	const uaCalls = [];
	return {
		handlers,
		uaCalls,
		setUserAgent(ua, acceptLanguages) {
			uaCalls.push({ ua, acceptLanguages });
		},
		setPermissionRequestHandler(fn) {
			handlers.request = fn;
		},
		setPermissionCheckHandler(fn) {
			handlers.check = fn;
		},
		on() {},
		removeListener() {},
		webRequest: { onBeforeSendHeaders() {}, onHeadersReceived() {} },
	};
}

test("browserAcceptLanguages formats standard bare BCP-47 tags with no ;q= weights", () => {
	assert.equal(browserAcceptLanguages(), "en-US,en");
	assert.equal(browserAcceptLanguages("en-US"), "en-US,en");
	assert.equal(
		browserAcceptLanguages("en-US", ["en-CA"]),
		"en-US,en-CA,en",
		"base language follows grouped regional variants",
	);
	assert.equal(
		browserAcceptLanguages("en-US", ["en-us", "EN-CA", "fr-FR"]),
		"en-US,EN-CA,en,fr-FR,fr",
		"case-insensitive dedup preserves first casing and groups bases",
	);
	assert.equal(
		browserAcceptLanguages("en-US;q=0.9", ["fr-FR;q=0.8", "bad!tag", "123"]),
		"en-US,en,fr-FR,fr",
		"strips ;q= parameters and ignores malformed tags",
	);
	assert.equal(
		browserAcceptLanguages("en", ["en-US"]),
		"en,en-US",
		"does not duplicate an already-present base language",
	);
	assert.equal(
		browserAcceptLanguages("bad_tag", ["also;bad", ""]),
		"en-US,en",
		"falls back to en-US,en when no valid tags remain",
	);
	const capped = browserAcceptLanguages("en-US", [
		"fr-FR",
		"de-DE",
		"es-ES",
		"it-IT",
		"ja-JP",
	]);
	assert.equal(capped.split(",").length, 6, "capped at 6 tags");
	assert.ok(!capped.includes(";q="), "must never emit ;q= weights");
});

test("installBrowserSessionHandlers passes reduced UA and Accept-Language to setUserAgent", () => {
	const session = fakeSession();
	installBrowserSessionHandlers(session, { acceptLanguages: "en-US,en-CA,en" });
	assert.equal(session.uaCalls.length, 1);
	assert.equal(session.uaCalls[0].ua, browserUserAgent());
	assert.equal(session.uaCalls[0].acceptLanguages, "en-US,en-CA,en");

	const defaultSession = fakeSession();
	installBrowserSessionHandlers(defaultSession, {});
	assert.equal(defaultSession.uaCalls[0].acceptLanguages, "en-US,en");
});

// ---- the session's permission policy --------------------------------------

const HOST_VIEW_ID = 7;
const PAGE_URL = "https://app.gominerva.com/developers";
const view = { id: HOST_VIEW_ID, send: () => {} };

function install(overrides = {}) {
	const session = fakeSession();
	const seen = [];
	installBrowserSessionHandlers(session, {
		onPermissionRequested: (details) => seen.push(details),
		...overrides,
	});
	return { session, seen };
}

test("sensitive permissions remain denied on both handlers; safe Chromium defaults match Chrome", () => {
	const { session, seen } = install();
	const deniedPermissions = [
		"clipboard-read",
		"media",
		"geolocation",
		"fullscreen",
		"notifications",
		"midi",
		"hid",
		"usb",
		"serial",
		"display-capture",
		"persistent-storage",
		"top-level-storage-access",
		"unknown",
	];
	for (const permission of deniedPermissions) {
		const answers = [];
		session.handlers.request(view, permission, (v) => answers.push(v), {
			isMainFrame: true,
			requestingUrl: PAGE_URL,
		});
		assert.deepEqual(answers, [false], `REQUEST must deny ${permission}`);
		assert.equal(
			session.handlers.check(view, permission, PAGE_URL, {
				isMainFrame: true,
				requestingUrl: PAGE_URL,
			}),
			false,
			`CHECK must deny ${permission}`,
		);
	}

	// background-sync is allowed on both handlers in main frame and iframes.
	for (const isMainFrame of [true, false]) {
		const answers = [];
		session.handlers.request(view, "background-sync", (v) => answers.push(v), {
			isMainFrame,
			requestingUrl: PAGE_URL,
		});
		assert.deepEqual(answers, [true]);
		assert.equal(
			session.handlers.check(view, "background-sync", PAGE_URL, {
				isMainFrame,
				requestingUrl: PAGE_URL,
			}),
			true,
		);
	}

	// storage-access: check returns true in main frame only; cross-origin iframes
	// and ALL request asks remain denied so third-party cookies cannot unpartition.
	assert.equal(
		session.handlers.check(view, "storage-access", PAGE_URL, {
			isMainFrame: true,
			requestingUrl: PAGE_URL,
		}),
		true,
	);
	assert.equal(
		session.handlers.check(view, "storage-access", "https://third.example", {
			isMainFrame: false,
			requestingUrl: "https://third.example/frame",
		}),
		false,
	);
	const saReq = [];
	session.handlers.request(view, "storage-access", (v) => saReq.push(v), {
		isMainFrame: true,
		requestingUrl: PAGE_URL,
	});
	assert.deepEqual(saReq, [false]);

	// clipboard-sanitized-write: check returns true in main frame only, false in
	// iframes; request fails CLOSED when hooks.allowClipboardWrite is absent.
	assert.equal(
		session.handlers.check(view, "clipboard-sanitized-write", PAGE_URL, {
			isMainFrame: true,
			requestingUrl: PAGE_URL,
		}),
		true,
	);
	assert.equal(
		session.handlers.check(
			view,
			"clipboard-sanitized-write",
			"https://third.example",
			{
				isMainFrame: false,
				requestingUrl: "https://third.example/frame",
			},
		),
		false,
	);
	const cwReqAbsent = [];
	session.handlers.request(
		view,
		"clipboard-sanitized-write",
		(v) => cwReqAbsent.push(v),
		{ isMainFrame: true, requestingUrl: PAGE_URL },
	);
	assert.deepEqual(cwReqAbsent, [false], "fail closed without hook");
	assert.ok(seen.length > 0, "every ask is reported");
});

test("clipboard-sanitized-write request honours allowClipboardWrite for main frame only", () => {
	const allowedIds = new Set([HOST_VIEW_ID]);
	const { session } = install({
		allowClipboardWrite: (id) => allowedIds.has(id),
	});

	const mainAllowed = [];
	session.handlers.request(
		view,
		"clipboard-sanitized-write",
		(v) => mainAllowed.push(v),
		{ isMainFrame: true, requestingUrl: PAGE_URL },
	);
	assert.deepEqual(mainAllowed, [true]);

	// Cross-origin / child iframe is ALWAYS refused even if the view id is allowed.
	const subframeDenied = [];
	session.handlers.request(
		view,
		"clipboard-sanitized-write",
		(v) => subframeDenied.push(v),
		{ isMainFrame: false, requestingUrl: "https://embed.example/" },
	);
	assert.deepEqual(subframeDenied, [false]);

	// Disallowed view id is refused.
	const otherDenied = [];
	session.handlers.request(
		{ id: 999 },
		"clipboard-sanitized-write",
		(v) => otherDenied.push(v),
		{ isMainFrame: true, requestingUrl: PAGE_URL },
	);
	assert.deepEqual(otherDenied, [false]);
});

test("R1-4 & S1-5: clipboard-sanitized-write and storage-access fail closed when isMainFrame !== true or webContents is absent", () => {
	const { session } = install({
		allowClipboardWrite: () => true,
	});
	for (const badDetails of [{}, { isMainFrame: undefined }, undefined]) {
		assert.equal(
			session.handlers.check(
				view,
				"clipboard-sanitized-write",
				PAGE_URL,
				badDetails,
			),
			false,
			`check clipboard-sanitized-write must deny ${JSON.stringify(badDetails)}`,
		);
		assert.equal(
			session.handlers.check(view, "storage-access", PAGE_URL, badDetails),
			false,
			`check storage-access must deny ${JSON.stringify(badDetails)}`,
		);
		const reqAnswers = [];
		session.handlers.request(
			view,
			"clipboard-sanitized-write",
			(v) => reqAnswers.push(v),
			badDetails,
		);
		assert.deepEqual(
			reqAnswers,
			[false],
			`request clipboard-sanitized-write must deny ${JSON.stringify(badDetails)}`,
		);
	}
	// Missing WebContents must fail closed even if isMainFrame: true.
	assert.equal(
		session.handlers.check(null, "clipboard-sanitized-write", PAGE_URL, {
			isMainFrame: true,
		}),
		false,
	);
	assert.equal(
		session.handlers.check(null, "storage-access", PAGE_URL, {
			isMainFrame: true,
		}),
		false,
	);
	const nullWcReq = [];
	session.handlers.request(
		null,
		"clipboard-sanitized-write",
		(v) => nullWcReq.push(v),
		{ isMainFrame: true, requestingUrl: PAGE_URL },
	);
	assert.deepEqual(nullWcReq, [false]);
});

test("S1-1: HumanClipboardActivations and allowAgentClipboardWrite enforce single-use, live focus/presentation, no focus emulation, and key filtering", () => {
	const activations = new HumanClipboardActivations(
		HUMAN_CLIPBOARD_ACTIVATION_WINDOW_MS,
	);
	const detach = onHostClipboardArm((wcId) => activations.clear(wcId));
	try {
		const id = 88;
		clearHostClipboardArm(id);

		// Single-use consumption within 5 s when focused, active, presented, and not emulating focus.
		activations.record(id, 1_000);
		assert.equal(
			allowAgentClipboardWrite({
				webContentsId: id,
				windowFocused: true,
				isActiveTab: true,
				presented: true,
				emulatingFocus: false,
				humanActivations: activations,
				now: 5_999,
			}),
			true,
		);
		assert.equal(
			allowAgentClipboardWrite({
				webContentsId: id,
				windowFocused: true,
				isActiveTab: true,
				presented: true,
				emulatingFocus: false,
				humanActivations: activations,
				now: 6_000,
			}),
			false,
			"single-use activation cannot be reused",
		);

		// Expired activation (> 5 s) is refused.
		activations.record(id, 10_000);
		assert.equal(
			allowAgentClipboardWrite({
				webContentsId: id,
				windowFocused: true,
				isActiveTab: true,
				presented: true,
				emulatingFocus: false,
				humanActivations: activations,
				now: 15_001,
			}),
			false,
		);

		// Live checks: unfocused window, inactive tab, unpresented tab, or active
		// focus emulation MUST refuse even with a fresh activation.
		for (const [label, override] of [
			["unfocused window", { windowFocused: false }],
			["inactive tab", { isActiveTab: false }],
			["unpresented tab", { presented: false }],
			["active focus emulation", { emulatingFocus: true }],
		]) {
			activations.record(id, 20_000);
			assert.equal(
				allowAgentClipboardWrite({
					webContentsId: id,
					windowFocused: true,
					isActiveTab: true,
					presented: true,
					emulatingFocus: false,
					humanActivations: activations,
					now: 20_050,
					...override,
				}),
				false,
				label,
			);
			activations.clear(id);
		}

		// Blur / nav / owner-change (`clear`) and window-blur / tab-switch (`clearAll`) drop activations.
		activations.record(id, 30_000);
		activations.clear(id);
		assert.equal(activations.consume(id, 30_010), false);
		activations.record(id, 30_000);
		activations.record(id + 1, 30_000);
		activations.clearAll();
		assert.equal(activations.consume(id, 30_010), false);
		assert.equal(activations.consume(id + 1, 30_010), false);

		// Arming an agent click clears any prior human activation so a second
		// write cannot fall back to the stale human activation.
		activations.record(id, 40_000);
		armHostClipboardWrite(id);
		assert.equal(
			allowAgentClipboardWrite({
				webContentsId: id,
				windowFocused: true,
				isActiveTab: true,
				presented: true,
				emulatingFocus: false,
				humanActivations: activations,
				now: 40_050,
			}),
			true,
			"first write consumes agent arm",
		);
		assert.equal(
			allowAgentClipboardWrite({
				webContentsId: id,
				windowFocused: true,
				isActiveTab: true,
				presented: true,
				emulatingFocus: false,
				humanActivations: activations,
				now: 40_060,
			}),
			false,
			"second write cannot fall back to cleared human activation",
		);

		// Keyboard filter rejects non-keyDown, auto-repeat, Escape, and bare modifiers.
		for (const rejected of [
			{ type: "keyUp", key: "c" },
			{ type: "keyDown", key: "c", isAutoRepeat: true },
			{ type: "keyDown", key: "" },
			{ type: "keyDown", key: "Escape" },
			{ type: "keyDown", key: "Shift" },
			{ type: "keyDown", key: "Control" },
			{ type: "keyDown", key: "Alt" },
			{ type: "keyDown", key: "Meta" },
			{ type: "keyDown", key: "CapsLock" },
			{ type: "keyDown", key: "NumLock" },
			{ type: "keyDown", key: "ScrollLock" },
			{ type: "keyDown", key: "AltGraph" },
			{ type: "keyDown", key: "Fn" },
			{ type: "keyDown", key: "Super" },
			{ type: "keyDown", key: "Hyper" },
		]) {
			assert.equal(
				isHumanClipboardActivationKey(rejected),
				false,
				`reject ${JSON.stringify(rejected)}`,
			);
		}
		for (const accepted of [
			{ type: "keyDown", key: "c", isAutoRepeat: false },
			{ type: "keyDown", key: "Enter" },
			{ type: "keyDown", key: " " },
		]) {
			assert.equal(
				isHumanClipboardActivationKey(accepted),
				true,
				`accept ${JSON.stringify(accepted)}`,
			);
		}
	} finally {
		detach();
	}
});

test("an unknown WebContents and a startup probe are reported, not judged", () => {
	const { session, seen } = install();
	const requested = [];
	session.handlers.request(
		{ id: 999 },
		"clipboard-read",
		(v) => requested.push(v),
		{ isMainFrame: true, requestingUrl: PAGE_URL },
	);
	// The startup probes: no WebContents, no document, no URL.
	assert.equal(session.handlers.check(null, "media", "", {}), false);
	assert.deepEqual(requested, [false]);
	assert.equal(seen[0].webContentsId, 999);
	assert.equal(seen[0].source, "request");
	assert.equal(
		seen[1].webContentsId,
		-1,
		"a probe reports -1 rather than pretending to be a view",
	);
	assert.equal(seen[1].source, "check");
	assert.equal(seen[1].granted, false);
});

// ---- host-side clipboard arm ledger ---------------------------------------

test("main-world clipboard shim exports are retired; host-side arm ledger is single-use and bounded", async () => {
	assert.equal(mod.installClipboardShim, undefined);
	assert.equal(mod.clipboardShimSource, undefined);
	assert.equal(mod.CLIPBOARD_BINDING, undefined);
	assert.equal(mod.CLIPBOARD_ACK, undefined);
	assert.equal(mod.CLIPBOARD_SENTINEL, undefined);
	assert.equal(CLIPBOARD_ARM_WINDOW_MS, 2_000);
	assert.equal(CLIPBOARD_SHIM_MAX_BYTES, 1_048_576);

	const id = 77;
	clearHostClipboardArm(id);
	assert.equal(consumeHostClipboardArm(id), false, "unarmed refuses");

	// Single-use: first consume succeeds, second refuses.
	assert.equal(armHostClipboardWrite(id), true);
	assert.equal(consumeHostClipboardArm(id), true);
	assert.equal(consumeHostClipboardArm(id), false, "single-use arm is spent");

	// Non-positive window is refused.
	assert.equal(armHostClipboardWrite(id, 0), false);
	assert.equal(armHostClipboardWrite(id, -10), false);
	assert.equal(consumeHostClipboardArm(id), false);

	// Expiry: short window expires cleanly.
	assert.equal(armHostClipboardWrite(id, 15), true);
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(consumeHostClipboardArm(id), false, "expired arm refuses");

	// limitHostClipboardArm caps downwards only and never extends.
	armHostClipboardWrite(id, 5_000);
	limitHostClipboardArm(id, 20);
	limitHostClipboardArm(id, 60_000);
	await new Promise((r) => setTimeout(r, 45));
	assert.equal(consumeHostClipboardArm(id), false, "limit never extends");

	// clearHostClipboardArm drops an active arm immediately.
	armHostClipboardWrite(id, 5_000);
	clearHostClipboardArm(id);
	assert.equal(consumeHostClipboardArm(id), false);

	// Unknown view id is a no-op.
	limitHostClipboardArm(4242, 10);
	assert.equal(consumeHostClipboardArm(4242), false);
});

// ---- the copy action ------------------------------------------------------

const TOKEN = "SYNTHETIC-token-clipboard-shim-NOT-A-CREDENTIAL";

function fixture(html) {
	const dom = new JSDOM(html);
	const touched = [];
	const ctx = {
		registry: {
			guardRead: (_record, run) => run(),
			requireSurface(tab) {
				assert.equal(tab, "tab-1");
				return {
					tabId: 1,
					view: {
						webContents: {
							id: 1,
							executeJavaScriptInIsolatedWorld: async (_world, scripts) =>
								runInNewContext(scripts[0].code, {
									document: dom.window.document,
								}),
						},
					},
				};
			},
			touch(record) {
				touched.push(record.tabId);
			},
		},
	};
	return { dom, ctx, touched };
}

const sha = (text) =>
	createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);

test("a receipt describes the bytes and never carries them", async () => {
	clipboard.text = "";
	const { ctx, dom, touched } = fixture(
		`<main><h1>Create application</h1>
		 <p>Store application key</p>
		 <code id="app-key" class="key">  ${TOKEN}  </code></main>`,
	);
	const receipt = await copy(ctx, { tab: "tab-1", selector: "#app-key" });
	assert.deepEqual(receipt, {
		chars: TOKEN.length,
		sha256: sha(TOKEN),
		element: { tag: "code", id: "app-key", name: "" },
		verified: true,
	});
	assert.equal(clipboard.text, TOKEN, "the clipboard holds the element's text");
	assert.ok(
		!JSON.stringify(receipt).includes(TOKEN),
		"the receipt must never contain the text it describes",
	);
	assert.deepEqual(touched, [1], "a copy touches the tab it read");
	dom.window.close();
});

test("cached-data loader without a dynamic-import callback supports secure copy and arm ledger", async () => {
	const legacy = new Script('(async () => import("electron"))()');
	await assert.rejects(legacy.runInThisContext(), {
		code: "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING",
	});
	const { ctx, dom } = fixture(`<input id="compiled-key" value="${TOKEN}">`);
	try {
		const receipt = await compiledApi.copy(ctx, {
			tab: "tab-1",
			selector: "#compiled-key",
		});
		assert.equal(vmClipboard.text, TOKEN);
		assert.equal(receipt.verified, true);
		assert.equal(receipt.sha256, sha(TOKEN));
		assert.ok(!JSON.stringify(receipt).includes(TOKEN));
		assert.equal(compiledApi.consumeHostClipboardArm(99), false);
		assert.equal(compiledApi.armHostClipboardWrite(99), true);
		assert.equal(compiledApi.consumeHostClipboardArm(99), true);
		assert.equal(compiledApi.consumeHostClipboardArm(99), false);
	} finally {
		dom.window.close();
	}
});

test("a form field's value is copied and named in the receipt", async () => {
	clipboard.text = "";
	const { ctx, dom } = fixture(
		`<form><input id="app-key" name="applicationKey" value="${TOKEN}"></form>`,
	);
	const receipt = await copy(ctx, { tab: "tab-1", selector: "input#app-key" });
	assert.deepEqual(receipt, {
		chars: TOKEN.length,
		sha256: sha(TOKEN),
		element: { tag: "input", id: "app-key", name: "applicationKey" },
		verified: true,
	});
	assert.equal(clipboard.text, TOKEN);
	dom.window.close();
});

test("markup copies its trimmed textContent, not the indentation", async () => {
	clipboard.text = "";
	const { ctx, dom } = fixture(
		`<p id="wrapped">\n\t   hello\n\t   world\n\t </p>`,
	);
	const receipt = await copy(ctx, { tab: "tab-1", selector: "#wrapped" });
	assert.equal(
		clipboard.text,
		"hello\n\t   world",
		"only the edges are trimmed",
	);
	assert.equal(receipt.chars, Array.from(clipboard.text).length);
	assert.equal(receipt.sha256, sha(clipboard.text));
	dom.window.close();
});

test("missing, ambiguous and empty elements are typed refusals", async () => {
	clipboard.text = "untouched";
	const { ctx, dom } = fixture(
		`<div class="row" id="a">first</div><div class="row" id="b">second</div>
		 <p id="blank">   </p>`,
	);
	await assert.rejects(
		copy(ctx, { tab: "tab-1", selector: "#nope" }),
		(e) => e.code === "element_not_found" && /matched nothing/.test(e.message),
	);
	await assert.rejects(
		copy(ctx, { tab: "tab-1", selector: ".row" }),
		(e) =>
			e.code === "element_not_found" &&
			e.data.reason === "ambiguous_selector" &&
			e.data.count === 2 &&
			JSON.stringify(e.data.matches) ===
				JSON.stringify([
					{ tag: "div", id: "a", name: "" },
					{ tag: "div", id: "b", name: "" },
				]),
	);
	await assert.rejects(
		copy(ctx, { tab: "tab-1", selector: "#blank" }),
		(e) => e.code === "empty_element_text" && e.data.reason === "empty_text",
	);
	assert.equal(
		clipboard.text,
		"untouched",
		"a refusal must not disturb what the user already had",
	);
	dom.window.close();
});

test("a refused clipboard write is typed and names no text", async () => {
	clipboard.text = "";
	clipboard.failWrite = "The clipboard is not available";
	const { ctx, dom } = fixture(`<code id="app-key">${TOKEN}</code>`);
	try {
		await assert.rejects(
			copy(ctx, { tab: "tab-1", selector: "#app-key" }),
			(e) =>
				e.code === "clipboard_write_failed" &&
				e.data.reason === "clipboard_write_failed" &&
				/The clipboard is not available/.test(e.message) &&
				!e.message.includes(TOKEN) &&
				!JSON.stringify(e.data).includes(TOKEN),
		);
	} finally {
		clipboard.failWrite = null;
		dom.window.close();
	}
	assert.equal(clipboard.text, "");
});

test("copy needs a selector and never touches the page without one", async () => {
	const ctx = {
		registry: {
			requireSurface() {
				assert.fail("the page was touched without a selector");
			},
		},
	};
	for (const params of [{ tab: "tab-1" }, { tab: "tab-1", selector: "  " }]) {
		await assert.rejects(
			copy(ctx, params),
			(e) => e.code === "internal" && e.data.reason === "invalid_arguments",
		);
	}
});

test("an invalid selector is the caller's input error, not a host fault", async () => {
	const ctx = {
		registry: {
			guardRead: (_record, run) => run(),
			requireSurface: () => ({
				tabId: 1,
				view: {
					webContents: {
						executeJavaScriptInIsolatedWorld: async () => {
							throw new Error(
								"SyntaxError: Failed to execute 'querySelectorAll' on 'Document': '##' is not a valid selector.",
							);
						},
					},
				},
			}),
			touch() {},
		},
	};
	await assert.rejects(
		copy(ctx, { tab: "tab-1", selector: "##" }),
		(e) => e.code === "element_not_found" && /is not valid/.test(e.message),
	);
});

test("the method is on the wire and advertised as a capability", () => {
	assert.ok(mod.METHODS.includes("copy"));
	assert.ok(mod.HOST_CAPABILITIES.includes("copy"));
	assert.equal(mod.COMMAND_TIMEOUTS_S.copy, 20);
	assert.equal(mod.isMethod("copy"), true);
	assert.equal(mod.PROTO_VERSION, 1);
	assert.deepEqual(
		Object.keys({
			chars: 0,
			sha256: "",
			element: {},
			verified: true,
		}).sort(),
		["chars", "element", "sha256", "verified"],
	);
});
