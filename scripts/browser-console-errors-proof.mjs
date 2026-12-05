#!/usr/bin/env node
/**
 * Real-path proof and measurement for `console_errors`: the two integers a
 * driven page's error count rides on (`src/main/browser/log-capture.ts`
 * `ConsoleErrorCounts`, reported by `host.ts` `withCooperationNotes`).
 *
 * WHY a harness and not only the unit rows: the claims worth making are about
 * a real Chromium - that an exception thrown synchronously by a click handler
 * is counted before THAT click answers, that one thrown from a timer rides the
 * next result, that a navigation commit drops the page that was left - and a
 * fake debugger cannot falsify any of them. This boots the BUILT app headless,
 * talks to its real loopback `/rpc`, and prints what came back.
 *
 * WHAT IT PRINTS: counts, booleans, timings and fixture names. NEVER console
 * text - the point of the feature is that the text stays behind `logs`, and
 * the `no-strings` row plants a marker in the page's errors and fails if the
 * marker (or any string at all) reaches a result's `console_errors`.
 *
 *   (default)  the pass/fail rows on loopback fixtures
 *   --timing   where a throw N ms after the click is reported (this click or
 *              the next result), n per delay - the numbers behind "known limits"
 *   --pages    how often the key appears on ordinary sites: per page load and
 *              per click on a bounded sample of public pages, plus how many
 *              entries the ALREADY-RUNNING capture buffered per load. A site
 *              that cannot be reached is reported as skipped, not as a pass.
 *
 * Isolation is `browser-settle-proof.mjs`'s, for the reasons its header gives:
 * scratch HOME / config / logs / user-data, `--window-mode=headless`, no CMUX_
 * or LOP_ variables, notifications and telemetry off, the mock keychain, and
 * the app reaped by exact process group.
 *
 * Usage: node scripts/browser-console-errors-proof.mjs [--timing] [--pages]
 *          [--n 10] [--out <file.json>]
 * Needs a built app (`out/main/index.js`).
 */

import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withMockKeychain } from "./chrome-keychain.mjs";
import { withNotificationsOff } from "./notifications-off.mjs";
import { withTelemetryOff } from "./telemetry-off.mjs";

const ROOT = process.cwd();
const ELECTRON_BIN = createRequire(import.meta.url)("electron");
const flag = (name) => process.argv.includes(name);
const option = (name, fallback) => {
	const at = process.argv.indexOf(name);
	return at > -1 ? process.argv[at + 1] : fallback;
};
const N = Number(option("--n", "10"));
const SCRATCH = join(tmpdir(), `lo-console-errors-proof-${process.pid}`);
const HOME_DIR = join(SCRATCH, "home");
const CONFIG_DIR = join(SCRATCH, "config");
const USER_DATA = join(SCRATCH, "userdata");
const LOG_DIR = join(SCRATCH, "logs");
const REQUESTER = "session:proof";
/** Planted in every fixture error. If it ever shows up in a result outside a
 * deliberate `logs` read, page text reached the agent unasked. */
const MARKER = "PAGE-CONTROLLED-MARKER-7f3a";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (line) => console.log(line);
let failures = 0;
const rows = [];
function check(label, ok, detail = "") {
	if (!ok) failures += 1;
	rows.push({ label, ok, detail });
	say(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  ${detail}` : ""}`);
}

// ---- the fixtures ----------------------------------------------------------

/** What `#go` does on each fixture page. `d` is the page's own delay in ms. */
const CLICKS = {
	quiet: "document.getElementById('out').textContent = 'clicked';",
	throw: `throw new Error('${MARKER}');`,
	errors2: `console.error('${MARKER}'); console.error('second');`,
	rejection: `Promise.reject(new Error('${MARKER}'));`,
	assert: `console.assert(false, '${MARKER}');`,
	"warn-only": `console.warn('${MARKER}'); console.log('l'); console.info('i'); console.assert(true, 'fine');`,
	late: `setTimeout(() => { throw new Error('${MARKER}'); }, d);`,
	"late-error": `setTimeout(() => { console.error('${MARKER}'); }, d);`,
	"nav-away": `console.error('${MARKER} from the page being left'); location.href = '/landed-throws';`,
	flood: `for (let i = 0; i < 250; i += 1) console.error('${MARKER}', i); for (let i = 0; i < 150; i += 1) queueMicrotask(() => { throw new Error('${MARKER}'); });`,
};

/** Pages whose errors happen at LOAD, so they belong to a `goto`'s result. */
const LOADS = {
	"landed-throws": `<p>landed</p><script>throw new Error('${MARKER}');</script>`,
	img404: '<img src="/missing.png" alt=""><p>one missing subresource</p>',
	favicon404:
		'<link rel="icon" href="/missing.ico"><p>a favicon that is not there</p>',
	"frame-same": '<iframe src="/child-throws"></iframe>',
	"child-throws": `<script>throw new Error('${MARKER}');</script>`,
};

function fixturePage(kind, crossOrigin) {
	if (kind === "frame-cross")
		return `<!doctype html><meta charset="utf-8"><title>console frame-cross</title><iframe src="${crossOrigin}/child-throws"></iframe>`;
	if (kind in LOADS)
		return `<!doctype html><meta charset="utf-8"><title>console ${kind}</title>${LOADS[kind]}`;
	const act = CLICKS[kind] ?? "";
	return `<!doctype html><meta charset="utf-8"><title>console ${kind}</title><body style="font:16px system-ui;padding:40px"><button id="go" type="button">go</button><p id="out">idle</p><script>
const d = Number(new URLSearchParams(location.search).get('d') || 0);
document.getElementById('go').addEventListener('click', () => { ${act} });
</script>`;
}

function startSite() {
	let port = 0;
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		// The default favicon request is answered, so a fixture is quiet unless it
		// asks for something missing itself: the rows below count exactly.
		if (url.pathname === "/favicon.ico") {
			res.writeHead(204);
			res.end();
			return;
		}
		if (url.pathname.startsWith("/missing")) {
			res.writeHead(404, { "Content-Type": "text/plain" });
			res.end("missing");
			return;
		}
		res.writeHead(200, {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
		});
		res.end(fixturePage(url.pathname.slice(1), `http://localhost:${port}`));
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			port = server.address().port;
			resolve({ server, port });
		});
	});
}

/** A bounded sample of public pages: one same-origin link each, with a
 * selector that has been stable for years. Skipped when missing today. */
const REAL_SITES = [
	{
		origin: "https://en.wikipedia.org",
		start: "https://en.wikipedia.org/wiki/Electron_(software_framework)",
		click: "#footer-places-about a",
	},
	{
		origin: "https://news.ycombinator.com",
		start: "https://news.ycombinator.com/",
		click: 'a[href="newest"]',
	},
	{
		origin: "https://developer.mozilla.org",
		start: "https://developer.mozilla.org/en-US/docs/Web/API/MutationObserver",
		click: 'a[href="/en-US/docs/Web/API/MutationObserver/disconnect"]',
	},
	{
		origin: "https://react.dev",
		start: "https://react.dev/learn",
		click: 'a[href="/learn/installation"]',
	},
	{
		origin: "https://www.python.org",
		start: "https://www.python.org/",
		click: 'a[href="/about/"]',
	},
	{
		origin: "https://github.com",
		start: "https://github.com/electron/electron",
		click: 'a[href="/electron/electron/issues"]',
	},
	// The noisier end of ordinary: ad- and tracker-heavy front pages, load only
	// (no selector on them has been stable enough to click by).
	{ origin: "https://www.bbc.com", start: "https://www.bbc.com/news" },
	{
		origin: "https://stackoverflow.com",
		start: "https://stackoverflow.com/questions",
	},
	{ origin: "https://www.amazon.com", start: "https://www.amazon.com/" },
	{
		origin: "https://www.theguardian.com",
		start: "https://www.theguardian.com/international",
	},
];

// ---- the app ---------------------------------------------------------------

let devtoolsPort = 0;

async function freePort() {
	const { createServer: create } = await import("node:net");
	return await new Promise((resolve) => {
		const server = create();
		server.listen(0, "127.0.0.1", () => {
			const port = server.address().port;
			server.close(() => resolve(port));
		});
	});
}

async function launchApp() {
	const env = withNotificationsOff({
		...process.env,
		HOME: HOME_DIR,
		LOCAL_OPERATOR_CONFIG_DIR: CONFIG_DIR,
		LOCAL_OPERATOR_LOG_DIR: LOG_DIR,
		LOCAL_OPERATOR_UI_WINDOW_MODE: "headless",
		VITE_DISABLE_BACKEND_MANAGER: "true",
	});
	withTelemetryOff(env);
	for (const key of Object.keys(env)) {
		if (key.startsWith("CMUX_") || key.startsWith("LOP_")) delete env[key];
	}
	devtoolsPort = await freePort();
	const child = spawn(
		ELECTRON_BIN,
		withMockKeychain([
			".",
			`--user-data-dir=${USER_DATA}`,
			`--remote-debugging-port=${devtoolsPort}`,
			"--password-store=basic",
		]),
		{ env, cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], detached: true },
	);
	// Drained, never printed: the app's own log lines may quote page URLs.
	child.stdout.resume();
	child.stderr.resume();
	return {
		stop: () =>
			new Promise((resolve) => {
				const killTree = (signal) => {
					try {
						process.kill(-child.pid, signal);
					} catch {
						/* group already gone */
					}
				};
				child.once("exit", resolve);
				killTree("SIGTERM");
				setTimeout(() => {
					killTree("SIGKILL");
					resolve();
				}, 5000);
			}),
	};
}

const stateFilePath = () => join(CONFIG_DIR, "run", "ui-browser", "host.json");

async function waitForState(timeoutMs = 120_000) {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		if (existsSync(stateFilePath())) {
			try {
				const parsed = JSON.parse(readFileSync(stateFilePath(), "utf8"));
				const health = await fetch(`http://127.0.0.1:${parsed.port}/health`);
				if (health.ok && (await health.json()).pid === parsed.pid)
					return parsed;
			} catch {
				/* staged write or host not listening yet */
			}
		}
		await sleep(250);
	}
	throw new Error(`no live host at ${stateFilePath()}`);
}

let state = null;

async function call(method, params = {}, requester = REQUESTER) {
	const response = await fetch(`http://127.0.0.1:${state.port}/rpc`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Bridge-Key": state.session_key,
		},
		body: JSON.stringify({
			id: `console-${method}-${Math.random()}`,
			method,
			params: { requester, ...params },
		}),
	});
	const json = await response.json().catch(() => null);
	return json?.ok
		? { ok: true, result: json.result }
		: { ok: false, error: json?.error ?? { status: response.status } };
}

async function callOk(method, params, requester) {
	const out = await call(method, params, requester);
	if (!out.ok)
		throw new Error(`${method} failed: ${JSON.stringify(out.error)}`);
	return out.result;
}

async function rendererEvaluate(expression) {
	const list = await (
		await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)
	).json();
	const page = list.find(
		(t) =>
			t.type === "page" &&
			t.url.startsWith("file:") &&
			t.url.includes("/renderer/index.html"),
	);
	if (!page) throw new Error("no renderer target");
	const socket = new WebSocket(page.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		socket.addEventListener("open", resolve, { once: true });
		socket.addEventListener("error", reject, { once: true });
	});
	try {
		return await new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error("renderer evaluate: no reply inside 15 s")),
				15_000,
			);
			socket.addEventListener("message", (event) => {
				const incoming = JSON.parse(event.data);
				if (incoming.id !== 1) return;
				clearTimeout(timer);
				if (incoming.error) reject(new Error(incoming.error.message));
				else resolve(incoming.result?.result?.value);
			});
			socket.send(
				JSON.stringify({
					id: 1,
					method: "Runtime.evaluate",
					params: { expression, awaitPromise: true, returnByValue: true },
				}),
			);
		});
	} finally {
		socket.close();
	}
}

async function waitForRenderer() {
	for (let i = 0; i < 240; i += 1) {
		try {
			if (
				(await rendererEvaluate("typeof window.api?.browser?.state")) ===
				"function"
			)
				return;
		} catch {
			/* the renderer target is not up yet */
		}
		await sleep(250);
	}
	throw new Error("renderer never exposed window.api.browser");
}

/** Approve an origin the way the user does: through the app's own IPC. */
async function approve(origin) {
	const requested = await callOk("request_access", { url: origin });
	if (requested.state !== "allowed") {
		const pending = JSON.parse(
			await rendererEvaluate(
				"window.api.browser.state().then((s) => JSON.stringify(s.pendingConsent))",
			),
		);
		const entry = pending.find((c) => c.origin === origin);
		if (!entry) throw new Error(`no pending consent for ${origin}`);
		await rendererEvaluate(
			`window.api.browser.respondToConsent(${JSON.stringify(entry.entryId)}, "site").then((s) => JSON.stringify(s))`,
		);
	}
	await callOk("await_access", { url: origin });
}

// ---- reading a result ------------------------------------------------------

/** The key as it arrived, or null. Compared by its JSON so a row fails on any
 * extra key, any non-integer and any string - not only on wrong numbers. */
const noteOf = (result) =>
	"console_errors" in result ? JSON.stringify(result.console_errors) : null;
/** The next result, after giving the page `ms` to do what it was going to. */
const readAfter = async (read, ms) => {
	await sleep(ms);
	return await read();
};

const WIRE_SHAPE = /^\{"errors":\d{1,2},"exceptions":\d{1,2}\}$/;
const counts = (errors, exceptions) => JSON.stringify({ errors, exceptions });

// ---- the pass/fail rows ----------------------------------------------------

async function runFixtures(site) {
	const tab = (await callOk("open", { url: `${site}/quiet` })).tab;
	const goto = (path) => callOk("goto", { tab, url: `${site}${path}` });
	const click = () => callOk("click", { tab, selector: "#go" });
	const read = () => callOk("read", { tab });

	// Capture is running before any `logs` call: nothing in this run has called
	// `logs` yet, and a load-time exception is already counted on the `goto`.
	const eager = await goto("/landed-throws");
	check(
		"capture is already running for a driven tab (no `logs` call first): a load-time exception is on the goto's result",
		noteOf(eager) === counts(0, 1),
		`goto -> ${noteOf(eager)}`,
	);

	check(
		"a quiet page load carries no key",
		noteOf(await goto("/quiet")) === null,
	);
	check("a quiet click carries no key", noteOf(await click()) === null);

	await goto("/throw");
	const thrown = await click();
	check(
		"a button whose handler throws: THAT click's result carries exceptions:1",
		noteOf(thrown) === counts(0, 1),
		`click -> ${noteOf(thrown)}`,
	);
	const afterThrown = await read();
	check(
		"drained by being reported: the next result carries nothing",
		noteOf(afterThrown) === null,
		`read -> ${noteOf(afterThrown)}`,
	);

	await goto("/errors2");
	const twice = await click();
	check(
		"console.error twice: errors:2, exceptions:0",
		noteOf(twice) === counts(2, 0),
		`click -> ${noteOf(twice)}`,
	);
	check("...and once only", noteOf(await read()) === null);

	// No string reaches the key. The click's whole result is searched for the
	// marker the page put in its errors, and the key must be the two integers
	// byte for byte; `logs` then shows the same text IS still reachable on
	// purpose, so the first half of this row is not vacuous.
	await goto("/errors2");
	const noStrings = await click();
	const wire = JSON.stringify(noStrings);
	check(
		"no page text on the result: the key is exactly two integers and the planted marker is absent",
		WIRE_SHAPE.test(noteOf(noStrings) ?? "") && !wire.includes(MARKER),
		`key ${noteOf(noStrings)}; marker in result: ${wire.includes(MARKER)}`,
	);
	await goto("/errors2");
	await click();
	const deliberate = await callOk("logs", { tab, level: "error" });
	check(
		"...while a deliberate `logs` read does return it (the text is one call away)",
		JSON.stringify(deliberate.entries).includes(MARKER),
		`entries ${deliberate.count}`,
	);

	await goto("/rejection");
	const rejected = await click();
	const rejectedLate = rejected.console_errors
		? null
		: await readAfter(read, 300);
	check(
		"an unhandled promise rejection is an uncaught exception",
		noteOf(rejected) === counts(0, 1) ||
			noteOf(rejectedLate ?? {}) === counts(0, 1),
		`click -> ${noteOf(rejected)}${rejectedLate ? `, next -> ${noteOf(rejectedLate)}` : ""}`,
	);

	await goto("/assert");
	const asserted = await click();
	check(
		"a failed console.assert is an error-level console call: errors:1",
		noteOf(asserted) === counts(1, 0),
		`click -> ${noteOf(asserted)}`,
	);

	await goto("/warn-only");
	const warned = await click();
	check(
		"warnings, logs, info and a passing assert are not errors: no key",
		noteOf(warned) === null,
		`click -> ${noteOf(warned)}`,
	);

	// The timer case: thrown 300 ms after the click, so it cannot be on a
	// result that answered before it happened. It rides the next one.
	await goto("/late?d=300");
	const early = await click();
	await sleep(700);
	const late = await read();
	check(
		"an exception thrown from a timer 300 ms after the click rides the NEXT result",
		noteOf(early) === null && noteOf(late) === counts(0, 1),
		`click -> ${noteOf(early)}, next read -> ${noteOf(late)}`,
	);

	// Navigation: the page the click LEFT logged an error on its way out; the
	// page it landed on throws at load. Only the second is the tab's current
	// document.
	await goto("/nav-away");
	const moved = await click();
	const settledOn = moved.console_errors ? moved : await readAfter(read, 500);
	check(
		"a click that navigates reports the page it landed on, not the one it left",
		noteOf(settledOn) === counts(0, 1),
		`click -> ${noteOf(moved)}${settledOn === moved ? "" : `, next read -> ${noteOf(settledOn)}`}`,
	);

	// The next four rows need a count that NO result has carried yet, so the
	// error is logged from a timer well after the click answered (400 ms; the
	// timing table is where "well after" comes from). A click that carried it
	// anyway would make the row vacuous, so that is a failure of the row.
	const lateError = async () => {
		await goto("/late-error?d=400");
		const answered = await click();
		if (noteOf(answered) !== null)
			check("precondition: the 400 ms error is not on the click", false);
		await sleep(800);
	};

	// A result that cannot carry the note must not eat it.
	await lateError();
	const listed = await callOk("tabs", {});
	const stillThere = await read();
	check(
		"counts survive a result that cannot carry them (`tabs`), and reach the next that can",
		!("console_errors" in listed) && noteOf(stillThere) === counts(1, 0),
		`tabs has key: ${"console_errors" in listed}, read -> ${noteOf(stillThere)}`,
	);

	// `logs` is the acknowledgement.
	await lateError();
	const ack = await callOk("logs", { tab });
	const afterAck = await read();
	check(
		"a `logs` read drains without reporting: no key on it, none on the next result",
		noteOf(ack) === null &&
			ack.entries.some((entry) => entry.level === "error") &&
			noteOf(afterAck) === null,
		`logs -> ${noteOf(ack)} (error entries ${ack.entries.filter((e) => e.level === "error").length}), read -> ${noteOf(afterAck)}`,
	);
	await lateError();
	const filtered = await callOk("logs", { tab, level: "warning" });
	check(
		"...unless its filter hid the errors (`level='warning'`): then it is told like any other result",
		noteOf(filtered) === counts(1, 0) &&
			filtered.entries.every((entry) => entry.level !== "error"),
		`logs level=warning -> ${noteOf(filtered)}, entries by level/source ${JSON.stringify(filtered.entries.map((entry) => `${entry.level}/${entry.source}`))}`,
	);

	// The session that does not drive the tab is told nothing and takes nothing.
	await lateError();
	const foreign = await call("read", { tab }, "session:someone-else");
	const mine = await read();
	check(
		"driving session only: another requester gets no key and drains nothing",
		!(foreign.ok && "console_errors" in foreign.result) &&
			noteOf(mine) === counts(1, 0),
		`other requester ok=${foreign.ok} key=${foreign.ok ? noteOf(foreign.result) : foreign.error?.code}, driver read -> ${noteOf(mine)}`,
	);

	await goto("/flood");
	const flooded = await click();
	await sleep(300);
	const floodRest = await read();
	check(
		'250 console.errors read 99 ("99 or more"), and 150 exceptions never exceed 99 on any result',
		flooded.console_errors?.errors === 99 &&
			[flooded, floodRest].every(
				(r) => !r.console_errors || WIRE_SHAPE.test(noteOf(r)),
			),
		`click -> ${noteOf(flooded)}, next -> ${noteOf(floodRest)}`,
	);

	const img = await goto("/img404");
	const imgLate = img.console_errors ? null : await readAfter(read, 500);
	check(
		"a missing subresource (404) is one browser-level error",
		noteOf(img) === counts(1, 0) || noteOf(imgLate ?? {}) === counts(1, 0),
		`goto -> ${noteOf(img)}${imgLate ? `, next -> ${noteOf(imgLate)}` : ""}`,
	);

	// Measured, not asserted: what a page with a missing favicon and what each
	// kind of child frame contribute. Reported under known limits.
	for (const path of ["/favicon404", "/frame-same", "/frame-cross"]) {
		const loaded = await goto(path);
		await sleep(800);
		const next = await read();
		say(
			`MEASURE  load ${path}: goto -> ${noteOf(loaded)}, next read -> ${noteOf(next)}`,
		);
		rows.push({
			label: `measure ${path}`,
			goto: noteOf(loaded),
			next: noteOf(next),
		});
	}

	// Tab close drops them: a second tab is left with unreported counts and
	// closed; the first tab's next result is not handed the dead tab's.
	const doomed = (await callOk("open", { url: `${site}/late-error?d=400` }))
		.tab;
	await callOk("click", { tab: doomed, selector: "#go" });
	await sleep(800);
	await callOk("close", { tab: doomed });
	await goto("/quiet");
	check(
		"a closed tab's unreported counts die with it",
		noteOf(await read()) === null,
	);
	await call("close", { tab });
}

// ---- timing ----------------------------------------------------------------

/** Where a throw `d` ms after the click is reported. `sync` is the handler
 * itself throwing. */
async function runTiming(site) {
	const tab = (await callOk("open", { url: `${site}/quiet` })).tab;
	const out = [];
	for (const delay of ["sync", 0, 20, 50, 100, 150, 200, 300, 600]) {
		let onClick = 0;
		let onNext = 0;
		let lost = 0;
		const walls = [];
		for (let i = 0; i < N; i += 1) {
			await callOk("goto", {
				tab,
				url: delay === "sync" ? `${site}/throw` : `${site}/late?d=${delay}`,
			});
			const started = performance.now();
			const clicked = await callOk("click", { tab, selector: "#go" });
			walls.push(performance.now() - started);
			if (noteOf(clicked) === counts(0, 1)) {
				onClick += 1;
				continue;
			}
			await sleep((delay === "sync" ? 0 : delay) + 400);
			if (noteOf(await callOk("read", { tab })) === counts(0, 1)) onNext += 1;
			else lost += 1;
		}
		walls.sort((a, b) => a - b);
		const row = {
			delay,
			n: N,
			onClick,
			onNext,
			lost,
			clickWallMedianMs: Math.round(walls[Math.floor(walls.length / 2)]),
			clickWallMaxMs: Math.round(walls[walls.length - 1]),
		};
		out.push(row);
		say(
			`TIMING  throw ${String(delay).padStart(4)}${delay === "sync" ? "   " : " ms"}  on this click ${onClick}/${N}  on the next result ${onNext}/${N}  lost ${lost}  click wall median ${row.clickWallMedianMs} ms max ${row.clickWallMaxMs} ms`,
		);
	}
	await call("close", { tab });
	check(
		"timing: a synchronous throw is on its own click every time, and nothing is ever lost",
		out[0].onClick === N && out.every((row) => row.lost === 0),
	);
	return out;
}

// ---- ordinary pages --------------------------------------------------------

/** Per public page: the key on the load, on a read 3 s later (what arrived
 * after the load answered), on one click, and on a read 1.5 s after it - plus
 * how many entries the already-running capture buffered for the load, by
 * level. Counts only. */
async function runPages(fixtures) {
	const out = [];
	for (const site of REAL_SITES) {
		const name = site.origin.replace("https://", "");
		let tab = "";
		try {
			await approve(site.origin);
			// `open` takes http(s) only, so the tab starts on the quiet fixture.
			tab = (await callOk("open", { url: `${fixtures}/quiet` })).tab;
			const loaded = await callOk("goto", { tab, url: site.start });
			await sleep(3000);
			const lateLoad = await callOk("read", { tab });
			const buffered = await callOk("logs", { tab, limit: 200 });
			const byLevel = {};
			for (const entry of buffered.entries)
				byLevel[entry.level] = (byLevel[entry.level] ?? 0) + 1;
			const clicked = site.click
				? await call("click", { tab, selector: site.click })
				: { ok: false, error: { code: "no stable target" } };
			await sleep(1500);
			const lateClick = await callOk("read", { tab });
			const row = {
				site: name,
				load: noteOf(loaded),
				loadLate: noteOf(lateLoad),
				ringEntriesPerLoad: buffered.count,
				ringByLevel: byLevel,
				click: clicked.ok
					? noteOf(clicked.result)
					: `skipped (${clicked.error?.code})`,
				clickLate: noteOf(lateClick),
			};
			out.push(row);
			say(
				`PAGE  ${name.padEnd(24)} load ${row.load}  +3s ${row.loadLate}  ring/load ${row.ringEntriesPerLoad} ${JSON.stringify(byLevel)}  click ${row.click}  +1.5s ${row.clickLate}`,
			);
		} catch (error) {
			// The error's own message may quote a URL; the code is enough.
			const reason = String(error?.message ?? error).slice(0, 80);
			out.push({ site: name, skipped: reason });
			say(`PAGE  ${name.padEnd(24)} SKIPPED: ${reason}`);
		} finally {
			if (tab) await call("close", { tab });
		}
	}
	return out;
}

async function main() {
	rmSync(SCRATCH, { recursive: true, force: true });
	for (const dir of [HOME_DIR, CONFIG_DIR, USER_DATA, LOG_DIR])
		mkdirSync(dir, { recursive: true });
	const site = await startSite();
	const siteOrigin = `http://127.0.0.1:${site.port}`;
	say(`scratch: ${SCRATCH}\nsite: ${siteOrigin}`);
	const app = await launchApp();
	const report = { rows };
	try {
		state = await waitForState();
		await waitForRenderer();
		await rendererEvaluate(
			"window.api.browser.setContentRect({ x: 0, y: 0, width: 1280, height: 800 }).then((s) => JSON.stringify(s))",
		);
		await approve(siteOrigin);
		// The cross-origin child frame's own origin, so the measurement is of the
		// count and not of the origin gate refusing the frame.
		await approve(`http://localhost:${site.port}`);
		if (flag("--timing")) report.timing = await runTiming(siteOrigin);
		else if (flag("--pages")) report.pages = await runPages(siteOrigin);
		else await runFixtures(siteOrigin);
	} finally {
		site.server.close();
		await app.stop();
		const out = option("--out", "");
		if (out) writeFileSync(out, JSON.stringify(report, null, 1));
		rmSync(SCRATCH, { recursive: true, force: true });
	}
	say(failures ? `${failures} FAILED` : "all rows passed");
	if (failures) process.exitCode = 1;
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
