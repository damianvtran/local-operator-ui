import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * The main window's host-power guards (UI security lane U-a), driven as RULES.
 *
 * `src/main/window-guards.ts` is pure by design, so the whole verdict table is
 * pinned here by execution without a window; `window-guards-electron.ts` is
 * driven against a fake `WebContents` / `Session` that records what was
 * installed, which proves the WIRING calls the rules and honours their answers.
 *
 * WHAT THESE TESTS ARE NOT: proof that Chromium enforces the sandbox or the CSP,
 * or that Electron emits `will-frame-navigate` for the cases below. That is
 * `scripts/window-guards-electron.test.mjs`, which runs a hostile document in
 * the pinned Electron binary. This file exists so a regression in the RULES is
 * caught in the 90-second desktop suite, which cannot start a window.
 */
const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/main/window-guards";',
			'export * from "./src/main/window-guards-electron";',
			'export * from "./src/main/supplement-mounts";',
			'export * from "./src/shared/supplement-frame-url";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const guards = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const APP_FILE =
	"file:///Applications/Local%20Operator.app/out/renderer/index.html";
const APP_DEV = "http://localhost:5173";
const MINI_FILE = APP_FILE.replace("index.html", "mini.html");
const TRUSTED = [APP_FILE, MINI_FILE];

// --- the door to the OS -----------------------------------------------------

test("the shared local/private host predicate is still exported from window-guards", () => {
	// It moved to `src/shared/local-host.ts` so the renderer's local-web-link
	// router asks the same question; window-guards re-exports it for existing
	// importers, and the three local rules (external door, preview CSP, frame
	// containment) still call it through this module.
	assert.equal(typeof guards.isLocalOrPrivateHost, "function");
	assert.equal(guards.isLocalOrPrivateHost("localhost"), true);
	assert.equal(guards.isLocalOrPrivateHost("localhost."), true);
	assert.equal(guards.isLocalOrPrivateHost("127.0.0.1"), true);
	assert.equal(guards.isLocalOrPrivateHost("[::1]"), true);
	assert.equal(guards.isLocalOrPrivateHost("example.com"), false);
});

test("only http(s) and mailto: reach the OS, as the PARSED href", () => {
	const ok = (raw, expected) => {
		const v = guards.externalUrlVerdict(raw);
		assert.equal(v.allowed, true, `${raw}: ${JSON.stringify(v)}`);
		assert.equal(v.url, expected ?? raw);
	};
	ok("https://example.com/a?b=c#d");
	ok("https://8.8.8.8/x");
	// 172.32.0.1 is outside 172.16/12; the range check must not reach it.
	ok("https://172.32.0.1/");
	ok("mailto:a@example.com?subject=hi");
	// The parsed href is what is handed over, not the caller's spelling.
	ok("  https://EXAMPLE.com  ", "https://example.com/");
});

test("everything else is refused, each by a named reason", () => {
	const refused = [
		["file:///etc/passwd", /scheme file:/],
		["smb://attacker/share", /scheme smb:/],
		["javascript:alert(1)", /scheme javascript:/],
		["data:text/html,<script>1</script>", /scheme data:/],
		["vscode://file/etc/passwd", /scheme vscode:/],
		["ircs://x", /scheme ircs:/],
		["xmpp:a@b", /scheme xmpp:/],
		["https://trusted.example@attacker.test/", /credentials/],
		["https://u:p@example.com/", /credentials/],
		["mailto:a@b.c?attach=/etc/passwd", /attachment/],
		["mailto:a@b.c?subject=x&attachment=/etc/passwd", /attachment/],
		["not a url", /not a URL/],
		["", /not a string/],
		[undefined, /not a string/],
		[{ href: "https://example.com" }, /not a string/],
		[`https://example.com/${"a".repeat(20000)}`, /too long/],
		// Loopback and private-network targets (security review S-5): the
		// user's browser must not be steered at local services.
		["http://127.0.0.1:1111/x", /loopback or private/],
		["http://127.1/", /loopback or private/],
		["http://2130706433/", /loopback or private/],
		["http://0x7f.0.0.1/", /loopback or private/],
		["http://0177.0.0.1/", /loopback or private/],
		["http://localhost/", /loopback or private/],
		["http://localhost.:9/", /loopback or private/],
		["http://sub.localhost/", /loopback or private/],
		["http://10.0.0.5/", /loopback or private/],
		["http://172.16.0.1/", /loopback or private/],
		["http://172.31.255.254/", /loopback or private/],
		["http://192.168.1.1/", /loopback or private/],
		["http://169.254.169.254/latest/meta-data", /loopback or private/],
		["http://0.0.0.0/", /loopback or private/],
		["https://[::1]:8443/x", /loopback or private/],
		["http://[::ffff:127.0.0.1]/x", /loopback or private/],
		["http://[fe80::1]/x", /loopback or private/],
		["http://[fd12:3456:789a::1]/x", /loopback or private/],
	];
	for (const [raw, reason] of refused) {
		const v = guards.externalUrlVerdict(raw);
		assert.equal(
			v.allowed,
			false,
			`${String(raw).slice(0, 60)} must be refused`,
		);
		assert.match(v.reason, reason);
	}
});

test("openVettedExternal calls the OS only for an allowed URL, and answers with the outcome", async () => {
	const opened = [];
	const logs = [];
	const open = (url) => {
		opened.push(url);
	};
	assert.deepEqual(
		await guards.openVettedExternal("https://example.com", open, (m) =>
			logs.push(m),
		),
		{ ok: true },
	);
	// Round-2 R-4: the refusal reason travels to the caller, not just the log -
	// it is what the renderer shows a person.
	const refused = await guards.openVettedExternal(
		"file:///etc/passwd",
		open,
		(m) => logs.push(m),
	);
	assert.equal(refused.ok, false);
	assert.match(refused.reason, /scheme file:/);
	assert.deepEqual(opened, ["https://example.com/"]);
	assert.match(logs.join("\n"), /refused to open externally: scheme file:/);
	// An OS-level failure resolves the same failure shape.
	const failed = await guards.openVettedExternal(
		"https://example.com",
		() => Promise.reject(new Error("no handler")),
		(m) => logs.push(m),
	);
	assert.equal(failed.ok, false);
	assert.match(failed.reason, /could not open the URL: no handler/);
	assert.match(logs.join("\n"), /could not open the URL: no handler/);
});

// --- window.open --------------------------------------------------------------

test("sign-in providers still get the sandboxed popup; lookalikes do not", () => {
	const auth = [
		"https://accounts.google.com/o/oauth2/v2/auth?client_id=x",
		"https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
		"https://login.live.com/oauth20_authorize.srf",
		"https://sub.accounts.google.com/x",
		"storagerelay://https/localhost?id=auth1",
		"msauth://com.local-operator/callback",
	];
	for (const url of auth)
		assert.deepEqual(guards.popupVerdict(url), { action: "auth" }, url);

	// Round-2 S-7: `about:blank` is refused. It is the resolved form of
	// `window.open('javascript:…')` - measured on Electron 44.3.0 with handler
	// details identical to a plain blank open - so the old allowance minted an
	// auth-class window whose script body then ran.
	const blank = guards.popupVerdict("about:blank");
	assert.equal(blank.action, "deny");
	assert.match(blank.reason, /about:blank/);

	// Every one of these satisfied the substring test the old handler used.
	const lookalikes = [
		"https://accounts.google.com.attacker.test/",
		"https://attacker.test/?next=accounts.google.com",
		"https://attacker.test/storagerelay",
		"https://evilaccounts.google.com/",
		"https://microsoftonline.com.attacker.test/",
		// The right host with a non-default port is not the provider (S-2).
		"https://accounts.google.com:8443/x",
		"http://accounts.google.com/",
		"https://user:pw@accounts.google.com/",
	];
	for (const url of lookalikes) {
		const v = guards.popupVerdict(url);
		assert.notEqual(v.action, "auth", `${url} must not get an auth popup`);
	}
});

test("a non-auth window.open becomes a vetted external open or nothing", () => {
	assert.deepEqual(guards.popupVerdict("https://example.com/docs"), {
		action: "external",
		url: "https://example.com/docs",
	});
	assert.deepEqual(guards.popupVerdict("mailto:a@b.c"), {
		action: "external",
		url: "mailto:a@b.c",
	});
	for (const url of [
		"file:///etc/passwd",
		"smb://x/y",
		"javascript:alert(1)",
		"data:text/html,x",
		"ftp://example.com/",
		"",
	]) {
		const v = guards.popupVerdict(url);
		assert.equal(v.action, "deny", url);
		assert.ok(v.reason);
	}
});

test("a created sign-in popup may travel only its own hosts and relays", () => {
	const allowed = [
		"about:blank",
		"https://accounts.google.com/o/oauth2/v2/auth?client_id=x",
		"https://sub.accounts.google.com/x",
		"https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
		"storagerelay://https/localhost?id=auth1",
		"msauth://com.local-operator/callback",
		"msftauth://x",
	];
	for (const url of allowed)
		assert.deepEqual(
			guards.popupNavigationVerdict(url),
			{ allowed: true },
			url,
		);

	const denied = [
		["file:///etc/hosts", /file:/],
		["http://accounts.google.com/", /http:/],
		["https://attacker.test/", /https:/],
		["https://accounts.google.com.attacker.test/", /https:/],
		["https://accounts.google.com:8443/x", /https:/],
		["javascript:alert(1)", /javascript:/],
		["data:text/html,x", /data:/],
		["not a url", /not a URL/],
	];
	for (const [url, reason] of denied) {
		const v = guards.popupNavigationVerdict(url);
		assert.equal(v.allowed, false, url);
		assert.match(v.reason, reason);
	}
});

/** A fake `WebContents` recording what the guards installed. */
const fakeContents = () => {
	const listeners = new Map();
	let openHandler = null;
	return {
		on: (event, fn) =>
			listeners.set(event, [...(listeners.get(event) ?? []), fn]),
		setWindowOpenHandler: (fn) => {
			openHandler = fn;
		},
		emit: (event, payload) => {
			const e = { ...payload, defaultPrevented: false };
			e.preventDefault = () => {
				e.defaultPrevented = true;
			};
			for (const fn of listeners.get(event) ?? []) fn(e);
			return e;
		},
		open: (url) => openHandler({ url }),
		emitCreateWindow: (child, details = {}) => {
			for (const fn of listeners.get("did-create-window") ?? [])
				fn({ webContents: child }, details);
		},
		listened: (event) => (listeners.get(event) ?? []).length,
	};
};

test("guardWindowOpen: auth keeps its options, external goes through the injected door, the rest is denied and reported", async () => {
	const contents = fakeContents();
	const external = [];
	const refused = [];
	const logs = [];
	const options = { width: 800, webPreferences: { sandbox: true } };
	guards.guardWindowOpen(
		contents,
		guards.popupVerdict,
		async (url) => {
			external.push(url);
			return { ok: true };
		},
		options,
		(m) => logs.push(m),
		(url, reason) => refused.push({ url, reason }),
	);
	assert.deepEqual(contents.open("https://accounts.google.com/o/oauth2/auth"), {
		action: "allow",
		overrideBrowserWindowOptions: options,
	});
	assert.deepEqual(contents.open("https://example.com/x"), { action: "deny" });
	assert.deepEqual(contents.open("file:///etc/passwd"), { action: "deny" });
	assert.deepEqual(
		contents.open("https://accounts.google.com.attacker.test/"),
		{
			action: "deny",
		},
	);
	assert.deepEqual(external, [
		"https://example.com/x",
		"https://accounts.google.com.attacker.test/",
	]);
	assert.match(logs.join("\n"), /denied window\.open: scheme file:/);
	// Round-2 R-4: a refusal is REPORTED (the renderer's toast), not only logged.
	assert.equal(refused.length, 1);
	assert.match(refused[0].url, /^file:/);
	assert.match(refused[0].reason, /scheme file:/);

	// An OS-level failure rides the same report: the press did nothing, too.
	const failing = fakeContents();
	const reported = [];
	guards.guardWindowOpen(
		failing,
		guards.popupVerdict,
		async () => ({
			ok: false,
			reason: "the OS could not open the URL: no handler",
		}),
		options,
		() => {},
		(url, reason) => reported.push({ url, reason }),
	);
	failing.open("https://example.com/x");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(reported.length, 1);
	assert.match(reported[0].reason, /no handler/);

	// The auth popup's own webContents gets its guard the moment it exists
	// (security review S-2): its navigation is vetted and nested windows are
	// denied outright.
	const popup = fakeContents();
	contents.emitCreateWindow(popup);
	assert.equal(popup.listened("will-frame-navigate"), 1);
	assert.equal(popup.listened("will-redirect"), 1);
	const strayed = popup.emit("will-frame-navigate", {
		url: "file:///etc/hosts",
		isMainFrame: true,
		isSameDocument: false,
	});
	assert.equal(strayed.defaultPrevented, true);
	assert.match(
		logs.join("\n"),
		/blocked main-frame navigation to file:\/\/\/etc\/hosts/,
	);
	const travelled = popup.emit("will-frame-navigate", {
		url: "https://accounts.google.com/o/oauth2/auth",
		isMainFrame: true,
		isSameDocument: false,
	});
	assert.equal(travelled.defaultPrevented, false);
	assert.deepEqual(popup.open("https://anything.test/"), { action: "deny" });
	assert.match(logs.join("\n"), /denied window\.open from the sign-in popup/);
});

// --- navigation ---------------------------------------------------------------

const nav = (url, isMainFrame, trusted = TRUSTED) =>
	guards.frameNavigationVerdict({ url, isMainFrame }, trusted);

test("the main frame may only show the app's own document", () => {
	assert.equal(nav(APP_FILE, true).allowed, true);
	assert.equal(nav(`${APP_FILE}#/chat/abc`, true).allowed, true);
	assert.equal(nav(MINI_FILE, true).allowed, true);
	assert.equal(nav(`${APP_DEV}/`, true, [APP_DEV]).allowed, true);
	for (const url of [
		"https://attacker.test/",
		"http://127.0.0.1:1111/v1/static/html?path=/tmp/x.html",
		"file:///etc/passwd",
		"file:///Applications/Local%20Operator.app/out/renderer/other.html",
		"data:text/html,x",
		"about:blank",
		"javascript:alert(1)",
		"http://localhost:5174/",
	]) {
		const v = nav(url, true, [APP_FILE, APP_DEV]);
		assert.equal(v.allowed, false, `main frame -> ${url}`);
	}
});

test("a child frame may be the PDF blob or the backend's static route, nothing else", () => {
	const uuid = "53b6d933-cf85-403b-8748-8fecd8431f90";
	for (const url of [
		`blob:file:///${uuid}#toolbar=0`,
		`blob:http://localhost:5173/${uuid}`,
		"http://127.0.0.1:1111/v1/static/html?path=%2Ftmp%2Fa.html",
		"http://localhost:54321/v1/static/html?path=x",
		"http://[::1]:1111/v1/static/html?path=x",
		// Round-2 R-2: one host test with the door - the alias spellings a loopback
		// (or local-network) daemon answers are framable too.
		"http://localhost.:1111/v1/static/html?path=x",
		"http://127.0.0.2:1111/v1/static/html?path=x",
		"http://[::ffff:127.0.0.1]:1111/v1/static/html?path=x",
		"http://10.0.0.20:1111/v1/static/html?path=x",
	]) {
		assert.equal(nav(url, false, [APP_FILE, APP_DEV]).allowed, true, url);
	}
	for (const url of [
		// Round-1 S-R1/S-R4: no data:/about: allowance for a child, ever.
		"about:blank",
		"about:srcdoc",
		"data:text/html;base64,PHNjcmlwdD4=",
		// The supplement mount scheme is not a child-frame allowance either: it
		// is admitted ONLY through its own one-shot permit (`guardNavigation`'s
		// pre-verdict rule), so a bare spelling without a permit is refused here.
		"lo-supplement://s/5ea1face0001/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		"https://attacker.test/",
		"http://127.0.0.1:1111/v1/auth/token",
		"http://127.0.0.1:1111/v1/staticevil",
		"http://127.0.0.1:1111/health",
		"http://attacker.test/v1/static/html?path=x",
		"file:///etc/passwd",
		`blob:https://attacker.test/${uuid}`,
		"blob:null/x",
		"javascript:alert(1)",
		"not a url",
	]) {
		assert.equal(nav(url, false, [APP_FILE]).allowed, false, `child -> ${url}`);
	}
	// A blob minted by the dev server is not the packaged app's.
	assert.equal(
		nav(`blob:http://localhost:5173/${uuid}`, false, [APP_FILE]).allowed,
		false,
	);
});

test("only Chromium's own PDF viewer may navigate its internal UUID child", () => {
	const viewer =
		"chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html";
	const target = viewer.replace(
		"index.html",
		"53b6d933-cf85-403b-8748-8fecd8431f90",
	);
	const allowed = {
		url: target,
		isMainFrame: false,
		parentUrl: viewer,
		initiatorUrl: viewer,
	};
	assert.equal(guards.frameNavigationVerdict(allowed, TRUSTED).allowed, true);
	for (const change of [
		{ isMainFrame: true },
		{ parentUrl: undefined },
		{ initiatorUrl: undefined },
		{ parentUrl: APP_FILE, initiatorUrl: APP_FILE },
		{ parentUrl: "blob:file:///unrelated", initiatorUrl: APP_FILE },
		{
			parentUrl: "http://localhost:1111/v1/static/html?path=x",
			initiatorUrl: viewer,
		},
		{ initiatorUrl: "https://attacker.test/" },
		{ parentUrl: `${viewer}?fake=1` },
		{
			url: target.replace(
				"mhjfbmdgcfjbbpaeojofohoefgiehjai",
				"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			),
		},
		{
			url: target.replace(
				"mhjfbmdgcfjbbpaeojofohoefgiehjai",
				"mhjfbmdgcfjbbpaeojofohoefgiehjai.attacker.test",
			),
		},
		{ url: viewer },
		{ url: `${target}?fake=1` },
		{ url: `${target}#fake` },
	]) {
		assert.equal(
			guards.frameNavigationVerdict({ ...allowed, ...change }, TRUSTED).allowed,
			false,
			JSON.stringify(change),
		);
	}
	const contents = fakeContents();
	guards.guardNavigation(
		contents,
		() => TRUSTED,
		() => {},
	);
	const event = {
		url: target,
		isMainFrame: false,
		isSameDocument: false,
		frame: { parent: { url: viewer } },
		initiator: { url: viewer },
	};
	assert.equal(
		contents.emit("will-frame-navigate", event).defaultPrevented,
		false,
	);
	assert.equal(
		contents.emit("will-frame-navigate", {
			...event,
			initiator: { url: APP_FILE },
		}).defaultPrevented,
		true,
	);
});

test("guardNavigation cancels a refused navigation and lets the rest through", () => {
	const contents = fakeContents();
	const logs = [];
	guards.guardNavigation(
		contents,
		() => TRUSTED,
		(m) => logs.push(m),
	);
	// Both events, because a vetted first request can still redirect.
	assert.equal(contents.listened("will-frame-navigate"), 1);
	assert.equal(contents.listened("will-redirect"), 1);

	const blocked = contents.emit("will-frame-navigate", {
		url: "https://attacker.test/",
		isMainFrame: true,
		isSameDocument: false,
	});
	assert.equal(blocked.defaultPrevented, true);
	assert.match(
		logs.join("\n"),
		/blocked main-frame navigation to https:\/\/attacker\.test\//,
	);

	const redirected = contents.emit("will-redirect", {
		url: "http://127.0.0.1:1111/v1/auth/token",
		isMainFrame: false,
		isSameDocument: false,
	});
	assert.equal(redirected.defaultPrevented, true);

	const reload = contents.emit("will-frame-navigate", {
		url: APP_FILE,
		isMainFrame: true,
		isSameDocument: false,
	});
	assert.equal(reload.defaultPrevented, false);

	// A HashRouter change is same-document: never a destination.
	const route = contents.emit("will-frame-navigate", {
		url: `${APP_FILE}#/settings`,
		isMainFrame: true,
		isSameDocument: true,
	});
	assert.equal(route.defaultPrevented, false);
});

test("the trusted list is read at event time, not captured at install time", () => {
	const contents = fakeContents();
	let trusted = [APP_FILE];
	guards.guardNavigation(
		contents,
		() => trusted,
		() => {},
	);
	const mini = { url: MINI_FILE, isMainFrame: true, isSameDocument: false };
	assert.equal(
		contents.emit("will-frame-navigate", mini).defaultPrevented,
		true,
	);
	trusted = TRUSTED;
	assert.equal(
		contents.emit("will-frame-navigate", mini).defaultPrevented,
		false,
	);
});

// --- the supplement frame's mount permit (memo §4.1) --------------------------

/*
 * The permit's OWN table, beside the guard wiring that consumes it: the arm/consume
 * semantics (byte-exact, one-shot, idempotent for a standing URL, eviction fails
 * closed) and every spelling the armable check must refuse. Round-1 R1 found the
 * permit had no test at all while its header cited this suite; this is the table
 * the header promises.
 */
test("the permit table refuses everything that is not the builder's own URL", () => {
	const mounts = new guards.SupplementFrameMounts();
	const url = guards.supplementMountUrl("5ea1face0001", "a".repeat(32));
	assert.equal(guards.isArmableMountUrl(url), true);
	for (const bad of [
		undefined,
		null,
		42,
		"",
		"not a url",
		"https://example.com/x",
		"data:text/html;base64,PHNjcmlwdD4=",
		"about:blank",
		"blob:null/x",
		// Uppercase ids: the shape is lowercase hex, and the round-trip check is
		// what makes that "exactly".
		`lo-supplement://s/5EA1FACE0001/${"a".repeat(32)}`,
		`lo-supplement://s/5ea1face0001/${"A".repeat(32)}`,
		// The host is the one constant segment.
		`lo-supplement://S/5ea1face0001/${"a".repeat(32)}`,
		`lo-supplement://s2/5ea1face0001/${"a".repeat(32)}`,
		// Wrong lengths, an extra (or missing) segment.
		`lo-supplement://s/5ea1face000/${"a".repeat(32)}`,
		`lo-supplement://s/5ea1face0001/${"a".repeat(31)}`,
		`lo-supplement://s/5ea1face0001/${"a".repeat(32)}/`,
		`lo-supplement://s/5ea1face0001/${"a".repeat(32)}//`,
		// Query, fragment, userinfo, port, percent-encoding.
		`lo-supplement://s/5ea1face0001/${"a".repeat(32)}?q=1`,
		`lo-supplement://s/5ea1face0001/${"a".repeat(32)}#f`,
		`lo-supplement://user@s/5ea1face0001/${"a".repeat(32)}`,
		`lo-supplement://s:8080/5ea1face0001/${"a".repeat(32)}`,
		`lo-supplement://s/5ea1face0001%2Fa/${"a".repeat(32)}`,
	]) {
		assert.equal(guards.isArmableMountUrl(bad), false, String(bad));
		assert.equal(mounts.arm(bad), false);
	}
	assert.equal(mounts.armedCount, 0);

	// The cap refuses before any parsing work.
	assert.equal(
		guards.isArmableMountUrl(`lo-supplement://s/${"a".repeat(600_000)}`),
		false,
	);

	// THE ONE-SHOT: byte-exact consumption, single use.
	assert.equal(mounts.arm(url), true);
	assert.equal(mounts.armedCount, 1);
	assert.equal(mounts.consume(`${url}#x`), false, "no prefix/fragment match");
	assert.equal(mounts.consume(`${url}/`), false);
	assert.equal(mounts.consume(url), true);
	assert.equal(
		mounts.consume(url),
		false,
		"one-shot: a second match is nothing",
	);
	assert.equal(mounts.armedCount, 0);

	// IDEMPOTENCE (round-1 R4): a second arm of a standing byte-identical URL
	// collapses onto one permit, so the StrictMode double-effect cannot leak
	// one; the single real navigation still consumes it.
	assert.equal(mounts.arm(url), true);
	assert.equal(mounts.arm(url), true);
	assert.equal(mounts.armedCount, 1);
	assert.equal(mounts.consume(url), true);
	assert.equal(mounts.armedCount, 0);

	// EVICTION fails CLOSED: past the cap the OLDEST permit is dropped, so the
	// navigation that needed it is denied — never an unbounded list.
	const digest = (i) => i.toString(16).padStart(32, "0");
	const urls = Array.from({ length: 65 }, (_, i) =>
		guards.supplementMountUrl("5ea1face0001", digest(i)),
	);
	for (const u of urls) assert.equal(mounts.arm(u), true);
	assert.equal(mounts.armedCount, 64);
	assert.equal(mounts.consume(urls[0]), false, "the oldest permit was evicted");
	assert.equal(mounts.consume(urls[64]), true, "the newest stands");
});

test("guardNavigation admits an armed mount exactly once, byte-for-byte", () => {
	const url = guards.supplementMountUrl(
		"5ea1face0001",
		"0123456789abcdef0123456789abcdef",
	);
	// Without a permit the scheme is refused like every other unknown child
	// destination — the permit is the ONLY door, not a scheme allowance.
	assert.equal(nav(url, false, [APP_FILE]).allowed, false);

	const contents = fakeContents();
	const mounts = new guards.SupplementFrameMounts();
	guards.guardNavigation(
		contents,
		() => TRUSTED,
		() => {},
		mounts,
	);
	const emit = (u) =>
		contents.emit("will-frame-navigate", {
			url: u,
			isMainFrame: false,
			isSameDocument: false,
		}).defaultPrevented;

	// Not armed: denied.
	assert.equal(emit(url), true);
	// Armed: the mount passes once, and the permit is consumed by it.
	assert.equal(mounts.arm(url), true);
	assert.equal(emit(url), false);
	assert.equal(
		mounts.armedCount,
		0,
		"the permit is consumed by the one navigation",
	);
	// ...and never again.
	assert.equal(emit(url), true);

	// A byte-different sibling spelling does not ride the permit.
	assert.equal(mounts.arm(url), true);
	for (const sibling of [
		`${url}#x`,
		`${url}?x=1`,
		url.replace("//s/", "//s2/"),
		`${url}/`,
		url.replace("lo-supplement:", "LO-SUPPLEMENT:"),
	]) {
		assert.equal(emit(sibling), true, sibling);
	}
	assert.equal(
		mounts.armedCount,
		1,
		"no sibling spelling may spend the permit",
	);
});

// --- permissions --------------------------------------------------------------

const ask = (permission, extra = {}) =>
	guards.permissionVerdict(
		{
			permission,
			isMainFrame: true,
			requestingUrl: APP_FILE,
			...extra,
		},
		TRUSTED,
	);

test("permissions: deny by default, grant only what the app's own documents use", () => {
	assert.equal(ask("media", { mediaTypes: ["audio"] }), true);
	assert.equal(ask("media", { mediaType: "audio" }), true);
	assert.equal(ask("clipboard-sanitized-write"), true);
	assert.equal(ask("fullscreen"), true);
	assert.equal(
		guards.permissionVerdict(
			{
				permission: "media",
				mediaTypes: ["audio"],
				isMainFrame: true,
				requestingUrl: MINI_FILE,
			},
			TRUSTED,
		),
		true,
	);

	assert.equal(ask("media", { mediaTypes: ["audio", "video"] }), false);
	assert.equal(ask("media", { mediaTypes: ["video"] }), false);
	assert.equal(ask("media", { mediaTypes: [] }), false);
	assert.equal(ask("media", { mediaType: "video" }), false);
	// Round-2 R-7: exhaustive - a check that reports no type at all is a session
	// that omitted the field, and `unknown` is device enumeration, which nothing
	// in this renderer does; both refuse rather than grant.
	assert.equal(ask("media", {}), false);
	assert.equal(ask("media", { mediaType: "unknown" }), false);
	for (const permission of [
		"clipboard-read",
		"geolocation",
		"notifications",
		"display-capture",
		"midi",
		"usb",
		"hid",
		"serial",
		"openExternal",
		"persistent-storage",
		"unknown",
		"",
	])
		assert.equal(ask(permission), false, permission);
});

test("geolocation stays refused in Electron even for the main frame of a trusted document", () => {
	// Pure-web `browser-location-listener` uses `navigator.geolocation` ONLY outside
	// Electron; Electron's own window/session permissions must stay closed.
	for (const requestingUrl of [
		APP_FILE,
		"file:///Applications/Local%20Operator.app/Contents/Resources/app.asar/out/renderer/index.html",
		"http://localhost:5173/",
	]) {
		assert.equal(
			guards.permissionVerdict(
				{ permission: "geolocation", isMainFrame: true, requestingUrl },
				[requestingUrl],
			),
			false,
			requestingUrl,
		);
	}
});

test("the voice page's rule: audio only, main frame only, the Gateway's exact origin", () => {
	const origin = "http://127.0.0.1:3101";
	const ask = (permission, extra = {}) =>
		guards.voicePagePermissionVerdict(
			{
				permission,
				requestingUrl: `${origin}/?desktop=orb&autoHideSeconds=0`,
				isMainFrame: true,
				...extra,
			},
			origin,
		);
	// The page's own ask: audio, from the gateway, in the main frame.
	assert.equal(ask("media", { mediaTypes: ["audio"] }), true);
	assert.equal(ask("media", { mediaType: "audio" }), true);
	for (const mediaTypes of [["video"], ["audio", "video"], []])
		assert.equal(ask("media", { mediaTypes }), false, String(mediaTypes));
	assert.equal(ask("media", { mediaType: "video" }), false);
	assert.equal(
		ask("media", { mediaType: "unknown" }),
		false,
		"device enumeration is not ours to grant",
	);
	// ONE permission: the page is third-party code, not one of our documents.
	for (const permission of [
		"clipboard-sanitized-write",
		"fullscreen",
		"geolocation",
		"notifications",
		"openExternal",
		"",
	])
		assert.equal(ask(permission), false, permission);
	assert.equal(
		ask("media", { mediaTypes: ["audio"], isMainFrame: false }),
		false,
		"a sub-frame hears nothing",
	);
	// The origin, exactly: another port, another host spelling, another scheme,
	// or an origin smuggled into the userinfo\/suffix.
	for (const requestingUrl of [
		"http://127.0.0.1:3102/",
		"http://localhost:3101/",
		"https://127.0.0.1:3101/",
		"http://127.0.0.1:3101.evil.test/",
		"http://evil.test/",
	])
		assert.equal(
			ask("media", { mediaTypes: ["audio"], requestingUrl }),
			false,
			requestingUrl,
		);
	// A document ON that origin is the page, however its path is spelled.
	assert.equal(
		ask("media", {
			mediaTypes: ["audio"],
			requestingUrl: `${origin}/anything`,
		}),
		true,
	);
	// A malformed gateway origin admits nothing at all.
	assert.equal(
		guards.voicePagePermissionVerdict(
			{
				permission: "media",
				mediaTypes: ["audio"],
				isMainFrame: true,
				requestingUrl: `${origin}/`,
			},
			"not a URL",
		),
		false,
	);
});

test("permissions: a sub-frame or a foreign document gets nothing, even the allowed ones", () => {
	assert.equal(
		ask("media", { mediaTypes: ["audio"], isMainFrame: false }),
		false,
	);
	assert.equal(ask("clipboard-sanitized-write", { isMainFrame: false }), false);
	// The sandboxed preview presents its loopback URL (or none).
	assert.equal(
		ask("media", {
			mediaTypes: ["audio"],
			requestingUrl: "http://127.0.0.1:1111/v1/static/html?path=x",
		}),
		false,
	);
	assert.equal(ask("clipboard-sanitized-write", { requestingUrl: "" }), false);
	assert.equal(
		ask("fullscreen", { requestingUrl: "https://attacker.test/" }),
		false,
	);
});

test("guardPermissions installs BOTH handlers and answers through the rule", () => {
	let request = null;
	let check = null;
	const ses = {
		setPermissionRequestHandler: (fn) => {
			request = fn;
		},
		setPermissionCheckHandler: (fn) => {
			check = fn;
		},
	};
	const logs = [];
	guards.guardPermissions(
		ses,
		() => TRUSTED,
		(m) => logs.push(m),
	);
	assert.ok(request, "request handler");
	assert.ok(
		check,
		"check handler: one without the other leaves an auto-approve path",
	);

	const answers = [];
	const details = (extra) => ({
		isMainFrame: true,
		requestingUrl: APP_FILE,
		...extra,
	});
	request(
		{},
		"media",
		(g) => answers.push(g),
		details({ mediaTypes: ["audio"] }),
	);
	request({}, "geolocation", (g) => answers.push(g), details({}));
	request(
		{},
		"media",
		(g) => answers.push(g),
		details({ mediaTypes: ["video", "audio"] }),
	);
	assert.deepEqual(answers, [true, false, false]);
	assert.equal(
		check({}, "media", APP_FILE, details({ mediaType: "audio" })),
		true,
	);
	assert.equal(check({}, "clipboard-read", APP_FILE, details({})), false);
	// Electron calls the check with no requestingUrl during startup probes.
	assert.equal(
		check({}, "media", "", { isMainFrame: true, mediaType: "audio" }),
		false,
	);
	assert.match(logs.join("\n"), /denied permission request geolocation/);
});

// --- the preview's response policy ---------------------------------------------

test("the whole static serve family gets the policy, however the path is spelled", () => {
	for (const url of [
		"http://127.0.0.1:1111/v1/static/html?path=%2Ftmp%2Fa.html",
		"http://localhost:9/v1/static/html",
		// Security review S-1's repro: the core routes on the DECODED path.
		"http://127.0.0.1:1111/v1/static/htm%6c?path=%2Ftmp%2Fa.html",
		// The other encoding shapes a literal compare misses.
		"http://127.0.0.1:1111/v1/static%2Fhtml?path=x",
		"http://127.0.0.1:1111/v1/st%61tic/html",
		"http://127.0.0.1:1111/v1/static/%2568tml",
		"http://127.0.0.1:1111/V1/STATIC/HTML",
		// Every sibling route inherits the policy: none can serve a scriptable
		// document unpoliced (the S-1 second door was the SVG-capable images
		// route).
		"http://127.0.0.1:1111/v1/static/images?path=x.svg",
		"http://127.0.0.1:1111/v1/static/videos?path=x.mp4",
		"http://127.0.0.1:1111/v1/static/audio?path=x.mp3",
		// A literal plus is a path character, not a space; still in the family.
		"http://127.0.0.1:1111/v1/static/htm+l",
		// Round-2 R-2: the SAME host test the door uses, so every alias spelling
		// of the machine the daemon answers gets the policy too.
		"http://localhost.:9/v1/static/html",
		"http://127.0.0.2:1111/v1/static/html",
		"http://0.0.0.0:1111/v1/static/html",
		"http://[::ffff:127.0.0.1]:1111/v1/static/html",
		"http://[::]:1111/v1/static/html",
		"http://10.0.0.5:1111/v1/static/html",
	])
		assert.equal(guards.isStaticServeRequest(url), true, url);
	for (const url of [
		"http://127.0.0.1:1111/v1/staticx/html",
		"http://127.0.0.1:1111/v1/static",
		"https://attacker.test/v1/static/html",
		"file:///v1/static/html",
		"nonsense",
	])
		assert.equal(guards.isStaticServeRequest(url), false, url);
});

test("the preview CSP closes the loopback daemon, frames, forms and <base>", () => {
	const csp = guards.PREVIEW_CSP;
	const directive = (name) =>
		csp
			.split(";")
			.map((d) => d.trim())
			.find((d) => d.startsWith(`${name} `));
	assert.equal(directive("default-src"), "default-src 'none'");
	assert.equal(directive("connect-src"), "connect-src https:");
	assert.equal(directive("form-action"), "form-action 'none'");
	assert.equal(directive("base-uri"), "base-uri 'none'");
	// A plain-http source anywhere would re-open the loopback daemon.
	assert.doesNotMatch(csp, /(^|[\s;])http:/);
	assert.doesNotMatch(csp, /127\.0\.0\.1|localhost|\*/);
	// Inline script is what generated previews are made of.
	assert.match(directive("script-src"), /'unsafe-inline'/);
	assert.equal(
		directive("frame-src"),
		undefined,
		"default-src 'none' covers frames",
	);
});

test("withPreviewPolicy ADDS to existing headers and never loosens a document's own CSP", () => {
	const bare = guards.withPreviewPolicy({ "content-type": ["text/html"] });
	assert.deepEqual(bare["Content-Security-Policy"], [guards.PREVIEW_CSP]);
	assert.deepEqual(bare["X-Content-Type-Options"], ["nosniff"]);
	assert.deepEqual(bare["content-type"], ["text/html"]);

	const own = guards.withPreviewPolicy({
		"content-security-policy": ["default-src 'self'"],
		"x-content-type-options": ["nosniff"],
	});
	// Two policies are both enforced by the browser: the result is never looser.
	assert.deepEqual(own["content-security-policy"], [
		"default-src 'self'",
		guards.PREVIEW_CSP,
	]);
	assert.equal(own["Content-Security-Policy"], undefined);
	assert.equal(own["X-Content-Type-Options"], undefined);
});

test("guardPreviewResponses rewrites only the preview route's headers", () => {
	let listener = null;
	guards.guardPreviewResponses({
		webRequest: {
			onHeadersReceived: (fn) => {
				listener = fn;
			},
		},
	});
	let answer = null;
	listener(
		{
			url: "http://127.0.0.1:1111/v1/static/html?path=x",
			responseHeaders: { a: ["b"] },
		},
		(r) => {
			answer = r;
		},
	);
	assert.deepEqual(answer.responseHeaders["Content-Security-Policy"], [
		guards.PREVIEW_CSP,
	]);
	// The encoded path and a sibling route both carry it now (S-1).
	listener(
		{
			url: "http://127.0.0.1:1111/v1/static/htm%6c?path=x",
			responseHeaders: {},
		},
		(r) => {
			answer = r;
		},
	);
	assert.deepEqual(answer.responseHeaders["Content-Security-Policy"], [
		guards.PREVIEW_CSP,
	]);
	listener(
		{
			url: "http://127.0.0.1:1111/v1/static/images?path=x.svg",
			responseHeaders: {},
		},
		(r) => {
			answer = r;
		},
	);
	assert.deepEqual(answer.responseHeaders["Content-Security-Policy"], [
		guards.PREVIEW_CSP,
	]);
	listener(
		{ url: "http://127.0.0.1:1111/health", responseHeaders: {} },
		(r) => {
			answer = r;
		},
	);
	assert.deepEqual(answer, {}, "every other response passes untouched");
});

// --- downloads -----------------------------------------------------------------

test("downloads: deny by default, keep only the app's own export blob", () => {
	const listeners = new Map();
	const ses = {
		on: (event, fn) =>
			listeners.set(event, [...(listeners.get(event) ?? []), fn]),
	};
	const logs = [];
	guards.guardDownloads(
		ses,
		() => TRUSTED,
		(m) => logs.push(m),
	);
	const fire = (itemUrl, initiatorUrl) => {
		const event = {
			defaultPrevented: false,
			preventDefault() {
				this.defaultPrevented = true;
			},
		};
		for (const fn of listeners.get("will-download") ?? [])
			fn(event, { getURL: () => itemUrl }, { getURL: () => initiatorUrl });
		return event.defaultPrevented;
	};
	// The app's exports (mermaid SVG, agent zip): a blob clicked from an app
	// document; still reaches the ordinary save dialog. Both of the app's
	// documents count (the dev-server spelling is trusted only when the launch
	// actually loaded it, which is what `trustedRendererDocuments` carries).
	assert.equal(fire("blob:file:///uuid-1234", APP_FILE), false);
	assert.equal(fire("blob:file:///uuid-1234", MINI_FILE), false);
	// Everything else is refused.
	assert.equal(fire("https://attacker.test/x.dmg", APP_FILE), true);
	assert.equal(fire("file:///etc/passwd", APP_FILE), true);
	assert.equal(fire("data:text/plain,x", APP_FILE), true);
	// A blob from a document that is not one of the app's is a foreign write.
	assert.equal(fire("blob:file:///uuid-1234", "https://attacker.test/"), true);
	assert.equal(fire("blob:file:///uuid-1234", ""), true);
	assert.match(logs.join("\n"), /blocked a download/);
});

// --- source pins: the wiring and the sandbox attribute -------------------------

const code = (path) =>
	readFileSync(path, "utf8")
		// Pin the CODE, not the prose that explains why the code is this way.
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, "");

test("html-preview frames its document with allow-scripts ALONE", () => {
	const src = code(
		"src/renderer/src/features/chat/components/canvas/html-preview.tsx",
	);
	assert.match(src, /export const PREVIEW_SANDBOX = "allow-scripts";/);
	assert.match(src, /sandbox=\{PREVIEW_SANDBOX\}/);
	// No literal sandbox attribute is left beside the constant to drift from it.
	assert.doesNotMatch(src, /sandbox="/);
	for (const token of [
		"allow-same-origin",
		"allow-forms",
		"allow-popups",
		"allow-top-navigation",
		"allow-modals",
		"allow-downloads",
	])
		assert.doesNotMatch(src, new RegExp(token), token);
});

test("the main process installs every guard, before the first load", () => {
	const src = code("src/main/index.ts");
	/*
	 * The main-window pin is a PATTERN, matching its mini-view siblings two
	 * lines below: this feature added `supplementMounts` as the guard's fourth
	 * argument and the formatter broke the call across lines, which the old
	 * exact-string pin read as the guard gone missing. The intent the pin exists
	 * for — the guard is called on the main window, before the first load —
	 * does not change with the call's line count.
	 */
	const MAIN_GUARD = /guardNavigation\(\s*mainWindow\.webContents/;
	for (const call of [
		"guardWindowOpen(",
		"guardPermissions(session.defaultSession",
		"guardPreviewResponses(session.defaultSession",
		"guardDownloads(session.defaultSession",
	])
		assert.ok(src.includes(call), `index.ts must call ${call}`);
	assert.match(
		src,
		MAIN_GUARD,
		"index.ts must call guardNavigation(mainWindow.webContents…",
	);
	/*
	 * The first-load pins are PATTERNS on the call, not one literal argument:
	 * the F2 hardening (da9f5a8318) routed the dev URL through
	 * `devRendererUrl(app.isPackaged)` so a packaged app ignores
	 * ELECTRON_RENDERER_URL, and the old exact `loadURL(process.env.…)` pin then
	 * found nothing (-1) and read as the guard coming after the load. Either
	 * branch can be the first load the window makes — `loadURL` in dev,
	 * `loadFile` packaged — so the guard must precede both, whatever they load.
	 */
	const FIRST_LOADS = {
		loadURL: /mainWindow\.loadURL\(/,
		loadFile: /mainWindow\.loadFile\(/,
	};
	const guardAt = src.search(MAIN_GUARD);
	for (const [name, pattern] of Object.entries(FIRST_LOADS)) {
		const loadAt = src.search(pattern);
		assert.ok(loadAt > 0, `index.ts must call mainWindow.${name}(`);
		assert.ok(
			guardAt > 0 && loadAt > guardAt,
			`the guard must precede the first load (mainWindow.${name})`,
		);
	}
	assert.ok(
		src.indexOf("setWindowOpenHandler") === -1,
		"the popup policy is guardWindowOpen's; a second handler here would be a second answer",
	);
	// Security review S-3: the mini view must carry both per-webContents
	// guards too.
	assert.match(src, /guardNavigation\(\s*quickSend\.window\.webContents/);
	assert.match(src, /guardWindowOpen\(\s*quickSend\.window\.webContents/);
});

test("the sign-in popup is guarded at creation, with the auth travel rules", () => {
	const src = code("src/main/window-guards-electron.ts");
	assert.match(src, /did-create-window/);
	assert.match(src, /guardPopupNavigation\(window\.webContents/);
});

test("shell.openExternal is reached only through the vetted door in the main window's paths", () => {
	const src = code("src/main/index.ts");
	const uses = [...src.matchAll(/shell\.openExternal\(([^)]*)\)/g)].map(
		(m) => m[1],
	);
	// The vetted door itself, the fixed "local-operator.com" menu item, and the
	// macOS microphone pane - a fixed constant with no input, so it is main's
	// own path rather than the renderer's door (plan §4).
	assert.deepEqual(
		uses.sort(),
		['"https://local-operator.com"', "MICROPHONE_SETTINGS_URL", "url"].sort(),
	);
	assert.match(
		src,
		/ipcMain\.handle\("open-external", async \(_, url\) => openExternalVetted\(url\)\);/,
	);
	// Round-2 R-4: the anchor half of a refusal is pushed to the window that
	// clicked; the handler above answers only its own caller.
	assert.match(src, /EXTERNAL_OPEN_REFUSED_CHANNEL/);
});
