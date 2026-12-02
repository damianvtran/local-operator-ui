#!/usr/bin/env node
/**
 * Measurement and before/after proof for the event-driven settle that replaced
 * the fixed 1.2 s wait after `click` and `press`
 * (`src/main/browser/actions/action-settle.ts`).
 *
 * WHAT IT PRINTS, per fixture class (never page content: timings, the class
 * name and the `navigated` flag only):
 *
 *   wall      the round trip of the real loopback `/rpc` call, n/median/p95/max
 *   label     how often `navigated` and the reported URL matched what the page
 *             went on to do (read back from the host AFTER the fixture's delay)
 *   settle    the host's own account of each wait, parsed from its log line
 *             (`[browser] settle ...`): which stage ended it and when the
 *             navigation or the last request was seen. This is where the
 *             constants in `action-settle.ts` come from.
 *
 * The fixtures are one loopback server: clicks and Enter presses that navigate
 * after 0/50/100/300/600/1000 ms on a timer, after a fetch/XHR/lazy script,
 * through a link, a form and `history.pushState`, and ones that only mutate the
 * DOM late. `--real` adds a bounded sample of public sites (same-origin links
 * and tabs only, each origin approved through the app's own consent path); a
 * site that cannot be reached is reported as skipped, not as a pass.
 *
 * `--presented` activates the agent's tab, clicks once, and samples the agent
 * pointer's own page state (`__lopPresence.measure()`, isolated world) every
 * 40 ms: the click burst must outlive the command that started it.
 *
 * Isolation is `browser-hover-press-proof.mjs`'s, for the reasons its header
 * gives: scratch HOME / config / logs / user-data, `--window-mode=headless`, no
 * CMUX_ or LOP_ variables, notifications and telemetry off, the mock keychain,
 * and the app reaped by exact process group.
 *
 * `--protection` is the gate and stale-ref rows described at `runProtection`.
 *
 * Usage: node scripts/browser-settle-proof.mjs [--n 20] [--press] [--real]
 *          [--presented] [--protection] [--only <class,class>] [--out <file.json>]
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
const N = Number(option("--n", "20"));
const ONLY = option("--only", "")
	.split(",")
	.filter((name) => name);
const SCRATCH = join(tmpdir(), `lo-settle-proof-${process.pid}`);
const HOME_DIR = join(SCRATCH, "home");
const CONFIG_DIR = join(SCRATCH, "config");
const USER_DATA = join(SCRATCH, "userdata");
const LOG_DIR = join(SCRATCH, "logs");
const REQUESTER = "session:proof";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (line) => console.log(line);

// ---- the fixtures ----------------------------------------------------------

/** What `#go` (click) and Enter in `#q` (press) do on each fixture page. `d` is
 * the page's own delay in ms, from the query string. */
const ACTIONS = {
	static: "",
	"sync-mut":
		"document.getElementById('out').textContent = String(Date.now());",
	"nav-sync": "location.href = '/landed';",
	"nav-timer": "setTimeout(() => { location.href = '/landed'; }, d);",
	// The same timer, to an origin the user never approved: `localhost` and
	// `127.0.0.1` are different origins that reach this one loopback server.
	"nav-out":
		"setTimeout(() => { location.href = 'http://localhost:' + location.port + '/landed-out?k=' + new URLSearchParams(location.search).get('k'); }, d);",
	"fetch-nav":
		"fetch('/slow?d=' + d).then(() => { location.href = '/landed'; });",
	"xhr-nav":
		"{ const x = new XMLHttpRequest(); x.open('GET', '/slow?d=' + d); x.onload = () => { location.href = '/landed'; }; x.send(); }",
	"spa-sync":
		"history.pushState({}, '', '/spa/next'); document.getElementById('out').textContent = 'route';",
	"spa-fetch":
		"fetch('/slow?d=' + d).then(() => { history.pushState({}, '', '/spa/next'); document.getElementById('out').textContent = 'route'; });",
	"spa-chunk":
		"import('/chunk.js?d=' + d + '&t=' + Date.now()).then(() => { history.pushState({}, '', '/spa/next'); document.getElementById('out').textContent = 'route'; });",
	"late-xhr":
		"document.getElementById('out').textContent = 'loading'; fetch('/slow?d=' + d).then(() => { document.getElementById('out').textContent = 'done ' + Date.now(); });",
	"late-timer":
		"setTimeout(() => { document.getElementById('out').textContent = 'done ' + Date.now(); }, d);",
	ticker:
		"setInterval(() => { document.getElementById('out').textContent = String(Date.now()); }, 40);",
};

function fixturePage(kind) {
	const body =
		kind === "link"
			? '<a id="go" href="/landed">go</a><input id="q">'
			: kind === "form"
				? '<form action="/landed"><input id="q" name="q" value="v"><button id="go">go</button></form>'
				: '<button id="go" type="button">go</button><input id="q"><p id="out">idle</p>';
	const act = ACTIONS[kind];
	const script =
		act === undefined
			? ""
			: `const d = Number(new URLSearchParams(location.search).get('d') || 0);
const act = () => { ${act} };
document.getElementById('go').addEventListener('click', act);
document.getElementById('q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); act(); } });`;
	return `<!doctype html><meta charset="utf-8"><title>settle ${kind}</title><body style="font:16px system-ui;padding:40px">${body}<script>${script}</script>`;
}

/** How many times the UNAPPROVED landing was actually requested, per sample
 * key: the fact "blocked before the fetch" is read from. */
const outHits = new Map();

function startSite() {
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const delay = Number(url.searchParams.get("d") || 0);
		if (url.pathname === "/landed-out") {
			const key = url.searchParams.get("k") ?? "";
			outHits.set(key, (outHits.get(key) ?? 0) + 1);
		}
		if (url.pathname === "/slow") {
			setTimeout(() => {
				res.writeHead(200, {
					"Content-Type": "application/json",
					"Cache-Control": "no-store",
				});
				res.end("{}");
			}, delay);
			return;
		}
		if (url.pathname === "/chunk.js") {
			setTimeout(() => {
				res.writeHead(200, {
					"Content-Type": "text/javascript",
					"Cache-Control": "no-store",
				});
				res.end("export const ready = true;");
			}, delay);
			return;
		}
		res.writeHead(200, {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
		});
		if (
			url.pathname === "/landed" ||
			url.pathname === "/landed-out" ||
			url.pathname === "/spa/next"
		) {
			res.end("<!doctype html><title>landed</title><p>landed</p>");
			return;
		}
		res.end(fixturePage(url.pathname.slice(1)));
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () =>
			resolve({ server, port: server.address().port }),
		);
	});
}

/** `[name, path, navigatesAfterMs | null, lands]`: when the page leaves (or
 * changes route) after the action, and where. `null` is a page that stays. */
const CLASSES = [
	["static", "/static", null],
	["sync-mut", "/sync-mut", null],
	["late-xhr-100", "/late-xhr?d=100", null],
	["late-xhr-300", "/late-xhr?d=300", null],
	["late-xhr-600", "/late-xhr?d=600", null],
	["late-xhr-1000", "/late-xhr?d=1000", null],
	["late-timer-300", "/late-timer?d=300", null],
	["ticker", "/ticker", null],
	["link", "/link", 0, "/landed"],
	["form", "/form", 0, "/landed"],
	["nav-sync", "/nav-sync", 0, "/landed"],
	["nav-timer-0", "/nav-timer?d=0", 0, "/landed"],
	["nav-timer-50", "/nav-timer?d=50", 50, "/landed"],
	["nav-timer-100", "/nav-timer?d=100", 100, "/landed"],
	["nav-timer-300", "/nav-timer?d=300", 300, "/landed"],
	["nav-timer-600", "/nav-timer?d=600", 600, "/landed"],
	["nav-timer-1000", "/nav-timer?d=1000", 1000, "/landed"],
	["fetch-nav-50", "/fetch-nav?d=50", 50, "/landed"],
	["fetch-nav-300", "/fetch-nav?d=300", 300, "/landed"],
	["fetch-nav-600", "/fetch-nav?d=600", 600, "/landed"],
	["fetch-nav-1000", "/fetch-nav?d=1000", 1000, "/landed"],
	["xhr-nav-300", "/xhr-nav?d=300", 300, "/landed"],
	["spa-sync", "/spa-sync", 0, "/spa/next"],
	["spa-fetch-100", "/spa-fetch?d=100", 100, "/spa/next"],
	["spa-fetch-600", "/spa-fetch?d=600", 600, "/spa/next"],
	["spa-chunk-300", "/spa-chunk?d=300", 300, "/spa/next"],
];

/** A bounded sample of public sites: same-origin links and tabs with ids that
 * have been stable for years. `nav` is what the target does, for the label
 * check only; a selector that is missing or ambiguous today is skipped. */
const REAL_SITES = [
	{
		origin: "https://en.wikipedia.org",
		start: "https://en.wikipedia.org/wiki/Electron_(software_framework)",
		targets: [
			["#footer-places-about a", true],
			["#footer-places-privacy a", true],
			["#footer-places-disclaimers a", true],
			["#ca-history a", true],
			["#ca-talk a", true],
			["#vector-main-menu-dropdown-checkbox", false],
			["#vector-page-tools-dropdown-checkbox", false],
		],
	},
	{
		origin: "https://news.ycombinator.com",
		start: "https://news.ycombinator.com/",
		targets: [
			['a[href="newest"]', true],
			['a[href="front"]', true],
			['a[href="newcomments"]', true],
			['a[href="ask"]', true],
			['a[href="show"]', true],
			['a[href="jobs"]', true],
		],
	},
	{
		origin: "https://developer.mozilla.org",
		start: "https://developer.mozilla.org/en-US/docs/Web/API/MutationObserver",
		targets: [
			['a[href="/en-US/docs/Web/API/MutationObserver/MutationObserver"]', true],
			['a[href="/en-US/docs/Web/API/MutationObserver/disconnect"]', true],
			['a[href="/en-US/docs/Web/API/MutationObserver/takeRecords"]', true],
		],
	},
	{
		origin: "https://react.dev",
		start: "https://react.dev/learn",
		targets: [
			['a[href="/learn/installation"]', true],
			['a[href="/learn/thinking-in-react"]', true],
			['a[href="/learn/describing-the-ui"]', true],
			['a[href="/learn/adding-interactivity"]', true],
		],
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
	const lines = [];
	let partial = "";
	const take = (chunk) => {
		partial += chunk.toString();
		const parts = partial.split("\n");
		partial = parts.pop() ?? "";
		lines.push(...parts);
	};
	child.stdout.on("data", take);
	child.stderr.on("data", take);
	return {
		lines,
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

async function call(method, params = {}) {
	const response = await fetch(`http://127.0.0.1:${state.port}/rpc`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Bridge-Key": state.session_key,
		},
		body: JSON.stringify({
			id: `settle-${method}-${Math.random()}`,
			method,
			params,
		}),
	});
	const json = await response.json().catch(() => null);
	return json?.ok
		? { ok: true, result: json.result }
		: { ok: false, error: json?.error ?? { status: response.status } };
}

async function callOk(method, params) {
	const out = await call(method, params);
	if (!out.ok)
		throw new Error(`${method} failed: ${JSON.stringify(out.error)}`);
	return out.result;
}

async function targets() {
	return await (
		await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)
	).json();
}

async function openSocket(target) {
	const socket = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		socket.addEventListener("open", resolve, { once: true });
		socket.addEventListener("error", reject, { once: true });
	});
	let nextId = 0;
	const pending = new Map();
	const events = [];
	socket.addEventListener("message", (event) => {
		const incoming = JSON.parse(event.data);
		if (incoming.id === undefined) {
			events.push(incoming);
			return;
		}
		const settle = pending.get(incoming.id);
		if (settle) {
			pending.delete(incoming.id);
			settle(incoming);
		}
	});
	return {
		events,
		send: (method, params = {}, timeoutMs = 15_000) =>
			new Promise((resolve, reject) => {
				const id = ++nextId;
				const timer = setTimeout(() => {
					pending.delete(id);
					reject(new Error(`${method}: no reply inside ${timeoutMs} ms`));
				}, timeoutMs);
				pending.set(id, (message) => {
					clearTimeout(timer);
					if (message.error)
						reject(new Error(`${method}: ${message.error.message}`));
					else resolve(message.result);
				});
				socket.send(JSON.stringify({ id, method, params }));
			}),
		close: () => socket.close(),
	};
}

async function rendererEvaluate(expression) {
	const page = (await targets()).find(
		(t) =>
			t.type === "page" &&
			t.url.startsWith("file:") &&
			t.url.includes("/renderer/index.html"),
	);
	if (!page) throw new Error("no renderer target");
	const session = await openSocket(page);
	try {
		const out = await session.send("Runtime.evaluate", {
			expression,
			awaitPromise: true,
			returnByValue: true,
		});
		return out?.result?.value;
	} finally {
		session.close();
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
	const requested = await callOk("request_access", {
		url: origin,
		requester: REQUESTER,
	});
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
	await callOk("await_access", { url: origin, requester: REQUESTER });
}

// ---- sampling --------------------------------------------------------------

function stats(values) {
	const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
	if (sorted.length === 0) return { n: 0 };
	const at = (q) =>
		sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
	return {
		n: sorted.length,
		median: Math.round(at(0.5)),
		p95: Math.round(at(0.95)),
		max: Math.round(sorted[sorted.length - 1]),
	};
}
const fmt = (s) =>
	s.n ? `n=${s.n} median=${s.median} p95=${s.p95} max=${s.max}` : "n=0";

async function currentUrl(tab) {
	const listed = await callOk("tabs", { requester: REQUESTER });
	return listed.tabs.find((t) => t.tab === tab)?.url ?? "";
}

/** One action and what became of it. `truth` is read from the host after the
 * page's own delay has passed, so a late navigation is seen whatever the
 * action's result said. */
async function sample(tab, verb, params, expectAfterMs) {
	const before = await currentUrl(tab);
	const started = performance.now();
	const out = await call(verb, { tab, ...params });
	const wall = performance.now() - started;
	if (!out.ok) return { wall, error: out.error?.code ?? "error" };
	const wait = (expectAfterMs ?? 0) + 700 - wall;
	if (wait > 0) await sleep(wait);
	const after = await currentUrl(tab);
	return {
		wall,
		navigated: out.result.navigated === true,
		reportedMoved: out.result.url !== before,
		truth: after !== before,
	};
}

function summarize(name, verb, samples, settleLines) {
	const good = samples.filter((s) => !s.error);
	const correct = good.filter((s) => s.navigated === s.truth).length;
	const urlRight = good.filter((s) => s.reportedMoved === s.truth).length;
	const row = {
		class: name,
		verb,
		wall: stats(good.map((s) => s.wall)),
		navigates: good.some((s) => s.truth),
		labelCorrect: `${correct}/${good.length}`,
		urlCorrect: `${urlRight}/${good.length}`,
		errors: samples.length - good.length,
		settle: settleLines,
	};
	say(
		`${verb.padEnd(5)} ${name.padEnd(16)} wall ${fmt(row.wall)}  navigated-label ${row.labelCorrect}  url ${row.urlCorrect}${row.errors ? `  errors ${row.errors}` : ""}`,
	);
	return row;
}

/** The host's own settle lines since `from`, as key=value records. */
function settleLinesSince(app, from) {
	return app.lines
		.slice(from)
		.filter((line) => line.includes("[browser] settle "))
		.map((line) =>
			Object.fromEntries(
				[...line.matchAll(/(\w+)=([^\s]+)/g)].map((m) => [m[1], m[2]]),
			),
		);
}

/** TEMPORARY-instrumentation lines (`[settle-trace] {json}`), when the build
 * under test prints them: the raw event timeline the constants were chosen
 * from. A build without the instrumentation prints none. */
function traceLinesSince(app, from) {
	return app.lines
		.slice(from)
		.filter((line) => line.includes("[settle-trace] "))
		.map((line) => {
			try {
				return JSON.parse(line.slice(line.indexOf("{")));
			} catch {
				return null;
			}
		})
		.filter(Boolean);
}

async function runFixtures(app, siteOrigin, verb) {
	const rows = [];
	const opened = await callOk("open", {
		url: `${siteOrigin}/static`,
		requester: REQUESTER,
	});
	const tab = opened.tab;
	for (const [name, path, navAfter] of CLASSES) {
		if (ONLY.length > 0 && !ONLY.includes(name)) continue;
		if (verb === "press" && name === "link") continue;
		const samples = [];
		const mark = app.lines.length;
		let n = N;
		for (let i = 0; i < n; i += 1) {
			await callOk("goto", { tab, url: `${siteOrigin}${path}` });
			samples.push(
				await sample(
					tab,
					verb,
					verb === "click"
						? { selector: "#go" }
						: { key: "Enter", selector: "#q" },
					navAfter,
				),
			);
			// A class that costs seconds per sample is not sampled N times: three
			// readings above 5 s say what there is to say about it.
			if (i === 2 && samples.every((s) => s.wall > 5_000)) n = 3;
		}
		const row = summarize(name, verb, samples, settleLinesSince(app, mark));
		row.traces = traceLinesSince(app, mark);
		rows.push(row);
	}
	await call("close", { tab });
	return rows;
}

async function runRealSites(app) {
	const rows = [];
	for (const site of REAL_SITES) {
		let tab = "";
		const samples = [];
		const mark = app.lines.length;
		let skipped = 0;
		try {
			await approve(site.origin);
			tab = (await callOk("open", { url: site.start, requester: REQUESTER }))
				.tab;
		} catch (error) {
			say(`real  ${site.origin}  SKIPPED: ${String(error).slice(0, 160)}`);
			rows.push({ class: site.origin, skipped: String(error).slice(0, 160) });
			continue;
		}
		for (let round = 0; round < 2; round += 1) {
			for (const [selector, nav] of site.targets) {
				const back = await call("goto", { tab, url: site.start });
				if (!back.ok) {
					if (skipped === 0)
						say(
							`real  ${site.origin}  first skip: goto ${JSON.stringify(back.error).slice(0, 120)}`,
						);
					skipped += 1;
					continue;
				}
				const got = await sample(tab, "click", { selector }, nav ? 1500 : 0);
				if (got.error && skipped === 0)
					say(
						`real  ${site.origin}  first skip: ${String(got.error).slice(0, 120)}`,
					);
				if (got.error) skipped += 1;
				else samples.push(got);
			}
		}
		const row = summarize(
			site.origin.replace("https://", ""),
			"click",
			samples,
			settleLinesSince(app, mark),
		);
		row.skipped = skipped;
		row.traces = traceLinesSince(app, mark);
		rows.push(row);
		await call("close", { tab });
	}
	return rows;
}

/** The click burst, as the page itself computes it, sampled past the command's
 * return. A foreign CDP session detaches the app's own attachment (see
 * `cdp.ts`), so it is opened only AFTER the click has answered; the app
 * re-attaches on its next action. */
async function runPresented(siteOrigin) {
	const opened = await callOk("open", {
		url: `${siteOrigin}/sync-mut`,
		requester: REQUESTER,
	});
	const tab = opened.tab;
	const ui = JSON.parse(
		await rendererEvaluate(
			"window.api.browser.state().then((s) => JSON.stringify(s.tabs.map((t) => ({ id: t.id ?? t.tabId, url: t.url }))))",
		),
	);
	const mine = ui.find((t) => String(t.url).includes("/sync-mut"));
	await rendererEvaluate(
		`window.api.browser.activateTab(${JSON.stringify(mine?.id)}).then(() => true)`,
	);
	// One warm-up click so the overlay is installed and the pointer has arrived.
	await callOk("click", { tab, selector: "#go" });
	await sleep(1500);
	const started = performance.now();
	const result = await callOk("click", { tab, selector: "#go" });
	const returnedAt = performance.now() - started;
	const target = (await targets()).find(
		(t) => t.type === "page" && t.url.includes("/sync-mut"),
	);
	const session = await openSocket(target);
	const readings = [];
	try {
		await session.send("Runtime.enable");
		await sleep(30);
		const contexts = session.events
			.filter((e) => e.method === "Runtime.executionContextCreated")
			.map((e) => e.params.context);
		let contextId = null;
		for (const context of contexts) {
			const probe = await session
				.send("Runtime.evaluate", {
					expression: "typeof globalThis.__lopPresence",
					contextId: context.id,
					returnByValue: true,
				})
				.catch(() => null);
			if (probe?.result?.value === "object") contextId = context.id;
		}
		if (contextId === null) {
			say("presented: no presence overlay in this tab (not rendering)");
			return { returnedAt, rendering: false };
		}
		while (performance.now() - started < 1_500) {
			const out = await session.send("Runtime.evaluate", {
				expression:
					"(() => { const m = globalThis.__lopPresence.measure(); return { bursts: m.bursts, opacity: m.opacity, state: m.state, on: m.on, attached: m.attached, hidden: m.hidden }; })()",
				contextId,
				returnByValue: true,
			});
			readings.push({
				t: Math.round(performance.now() - started),
				...out.result.value,
			});
			await sleep(40);
		}
	} finally {
		session.close();
	}
	const withBurst = readings.filter((r) => r.bursts > 0);
	const summary = {
		rendering: true,
		navigated: result.navigated,
		commandReturnedAtMs: Math.round(returnedAt),
		firstSampleAtMs: readings[0]?.t,
		burstLastSeenAtMs: withBurst.length
			? withBurst[withBurst.length - 1].t
			: null,
		burstGoneAtMs: readings.find((r) => r.t > 0 && r.bursts === 0)?.t ?? null,
		pointerOpacityMin: Math.min(...readings.map((r) => r.opacity)),
		pointerAttachedThroughout: readings.every((r) => r.attached),
		pointerHiddenEver: readings.some((r) => r.hidden === "1"),
		states: [...new Set(readings.map((r) => `${r.state}/${r.on}`))],
		samples: readings.length,
	};
	say(`presented: ${JSON.stringify(summary)}`);
	await call("close", { tab });
	return summary;
}

/**
 * The protection rows: an early answer must not shorten the window in which a
 * click's late navigation is decided BEFORE it is fetched, and must never hand
 * over a new document silently.
 *
 *   gate   a timer navigation to an UNAPPROVED origin 300/600/1000 ms after the
 *          click: the fixture server must never see the request. Also printed:
 *          where the tab is afterwards, what the next command is told, and
 *          whether `goto` takes the agent back. `+snapshot` takes a snapshot the moment the click
 *          answers (a read must not end the window). 1500 ms is the NEGATIVE
 *          CONTROL: past the window on every build, so the request IS seen —
 *          which is what shows the counter can count.
 *   stale  a timer navigation to the APPROVED origin after an answer that said
 *          `navigated: false`: a ref minted before it must be refused.
 */
async function runProtection(siteOrigin) {
	const rows = [];
	let serial = 0;
	const cases = [
		[300, false, 5],
		[600, false, 5],
		[1000, false, 5],
		[600, true, 5],
		[1500, false, 3],
	];
	for (const [delay, thenSnapshot, n] of cases) {
		const results = [];
		for (let i = 0; i < n; i += 1) {
			serial += 1;
			const key = `k${process.pid}-${serial}`;
			const opened = await callOk("open", {
				url: `${siteOrigin}/nav-out?d=${delay}&k=${key}`,
				requester: REQUESTER,
			});
			const tab = opened.tab;
			const before = await currentUrl(tab);
			const started = performance.now();
			const out = await call("click", { tab, selector: "#go" });
			const wall = performance.now() - started;
			let snapshot = "";
			if (thenSnapshot) {
				const read = await call("snapshot", { tab });
				snapshot = read.ok ? "ok" : (read.error?.code ?? "error");
			}
			await sleep(Math.max(0, delay + 900 - (performance.now() - started)));
			// Where the tab is afterwards, what the NEXT command is told, and
			// whether the agent can simply go back.
			const urlNow = await currentUrl(tab);
			const next = await call("snapshot", { tab });
			const back = await call("goto", { tab, url: before });
			results.push({
				wall,
				answer: out.ok
					? `navigated:${out.result.navigated}`
					: (out.error?.code ?? "error"),
				snapshot,
				fetched: outHits.get(key) ?? 0,
				tab:
					urlNow === before
						? "on the page it was on"
						: urlNow.includes("/landed-out")
							? "at the unapproved URL"
							: "elsewhere",
				next: next.ok ? "ok" : (next.error?.code ?? "error"),
				back: back.ok ? "ok" : (back.error?.code ?? "error"),
			});
			await call("close", { tab });
		}
		const row = {
			class: `gate nav-out-${delay}${thenSnapshot ? "+snapshot" : ""}`,
			n,
			answers: [...new Set(results.map((r) => r.answer))],
			wall: stats(results.map((r) => r.wall)),
			unapprovedDocumentFetched: results.filter((r) => r.fetched > 0).length,
			tabAfter: [...new Set(results.map((r) => r.tab))],
			nextCommand: [...new Set(results.map((r) => r.next))],
			gotoBack: [...new Set(results.map((r) => r.back))],
			snapshots: [...new Set(results.map((r) => r.snapshot))].filter((v) => v),
		};
		say(
			`${row.class.padEnd(26)} n=${n} answer=${row.answers.join("|")} wall median=${row.wall.median}  unapproved document fetched ${row.unapprovedDocumentFetched}/${n}  tab after: ${row.tabAfter.join("|")}  next command: ${row.nextCommand.join("|")}  goto back: ${row.gotoBack.join("|")}${row.snapshots.length ? `  snapshot=${row.snapshots.join("|")}` : ""}`,
		);
		rows.push(row);
	}
	// stale ref after an unattributed navigation
	const opened = await callOk("open", {
		url: `${siteOrigin}/nav-timer?d=600`,
		requester: REQUESTER,
	});
	const tab = opened.tab;
	const snap = await callOk("snapshot", { tab });
	const ref = /\b(e\d+)\b/.exec(
		JSON.stringify(snap)
			.split("\\n")
			.find((line) => line.includes("button")) ?? "",
	)?.[1];
	const first = await call("click", { tab, selector: "#go" });
	await sleep(1500);
	const stale = await call("click", { tab, ref });
	const next = await call("snapshot", { tab });
	const row = {
		class: "stale ref after nav-timer-600",
		ref: ref ?? null,
		clickAnswer: first.ok
			? `navigated:${first.result.navigated}`
			: first.error?.code,
		staleRefClick: stale.ok ? "ACCEPTED" : stale.error?.code,
		staleRefMessage: stale.ok ? "" : String(stale.error?.message).slice(0, 90),
		nextSnapshotOnLanded:
			next.ok && String(next.result.url).endsWith("/landed"),
	};
	say(`stale  ${JSON.stringify(row)}`);
	rows.push(row);
	await call("close", { tab });
	return rows;
}

async function main() {
	rmSync(SCRATCH, { recursive: true, force: true });
	for (const dir of [HOME_DIR, CONFIG_DIR, USER_DATA, LOG_DIR])
		mkdirSync(dir, { recursive: true });
	const site = await startSite();
	const siteOrigin = `http://127.0.0.1:${site.port}`;
	say(`scratch: ${SCRATCH}\nsite: ${siteOrigin}\nn per class: ${N}`);
	const app = await launchApp();
	const report = { n: N, rows: [] };
	try {
		state = await waitForState();
		await waitForRenderer();
		await rendererEvaluate(
			"window.api.browser.setContentRect({ x: 0, y: 0, width: 1280, height: 800 }).then((s) => JSON.stringify(s))",
		);
		await approve(siteOrigin);
		if (flag("--protection")) {
			report.rows.push(...(await runProtection(siteOrigin)));
		} else if (flag("--presented")) {
			report.presented = await runPresented(siteOrigin);
		} else if (flag("--real")) {
			report.rows.push(...(await runRealSites(app)));
		} else {
			report.rows.push(
				...(await runFixtures(
					app,
					siteOrigin,
					flag("--press") ? "press" : "click",
				)),
			);
		}
	} finally {
		site.server.close();
		await app.stop();
		const out = option("--out", "");
		if (out) writeFileSync(out, JSON.stringify(report, null, 1));
		rmSync(SCRATCH, { recursive: true, force: true });
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
