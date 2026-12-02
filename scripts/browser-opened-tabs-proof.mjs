#!/usr/bin/env node
/**
 * Real-path proof and measurement for `opened_tabs`: the three integers that
 * tell a driving session its page opened a tab, a popup window, or was refused
 * one (`src/main/browser/opened-tabs.ts`, reported by `host.ts`
 * `withCooperationNotes`, fed by the popup routing in `index.ts`).
 *
 * WHY a harness and not only the unit rows: every claim worth making is about
 * a real Chromium and the real routing - that a `target=_blank` click's child
 * exists before THAT click answers, that a bare `window.open` is a window and
 * a `noopener` one a tab, that a child a timer opens is not lost, that the
 * fifth tab from one page is refused. The host rows call `notePageOpened` by
 * hand; only this boots the BUILT app headless, clicks real links over its
 * real loopback `/rpc`, and reads what came back.
 *
 * WHAT IT PRINTS: counts, booleans, timings and fixture names. NEVER a child's
 * URL or title - the point of the feature is that they stay behind `tabs` -
 * and the `no-strings` row plants a marker in every child's URL and title and
 * fails if the marker (or any string at all) reaches a result's `opened_tabs`.
 *
 *   (default)  the pass/fail rows on loopback fixtures
 *   --glide    only the person-click-during-the-agent's-glide sweep (it also
 *              runs at the end of the default rows)
 *   --timing   per fixture, n runs: how long after the page's own click
 *              handler the child was requested, how long after it the click
 *              answered, and whether the count was on THAT click's result or
 *              the next - the measurement table in the pull request
 *
 * HOW THE CHILD'S TIME IS MEASURED without reading a log (the app's log lines
 * may quote URLs): the fixture's click handler writes `Date.now()` into the
 * child's own query string, and the fixture SERVER - same machine, same clock -
 * stamps the request when it arrives. Their difference is handler -> the
 * child's first request, which is routing plus the start of its load.
 *
 * Isolation is `browser-settle-proof.mjs`'s, for the reasons its header gives:
 * scratch HOME / config / logs / user-data, `--window-mode=headless`, no CMUX_
 * or LOP_ variables, notifications and telemetry off, the mock keychain, and
 * the app reaped by exact process group.
 *
 * Usage: node scripts/browser-opened-tabs-proof.mjs [--timing] [--glide] [--n 10]
 *          [--out <file.json>]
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
/** Runs per delay in the person-during-glide sweep (`--glide-n`). */
const N_GLIDE = Number(option("--glide-n", "5"));
const SCRATCH = join(tmpdir(), `lo-opened-tabs-proof-${process.pid}`);
const HOME_DIR = join(SCRATCH, "home");
const CONFIG_DIR = join(SCRATCH, "config");
const USER_DATA = join(SCRATCH, "userdata");
const LOG_DIR = join(SCRATCH, "logs");
const REQUESTER = "session:proof";
/** Planted in every child's URL and title. If it ever shows up in a result
 * outside a deliberate `tabs` read, page text reached the agent unasked. */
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

/** The child every fixture opens. `t` is `T`, the clock reading the click
 * handler took as it STARTED - so a child a timer opens later is still timed
 * from the click - and `k` the fixture's name; the marker is in the URL and
 * (served) in the title. */
const CHILD = `'/child?m=${MARKER}&k=' + K + '&i=' + (I++) + '&t=' + T`;

/** What `#go`'s click handler does on each fixture page. `d` is the page's own
 * delay in ms. Every one stamps the handler's time into what it opens. */
const CLICKS = {
	quiet: "document.getElementById('out').textContent = 'clicked';",
	// A bare `window.open` keeps its opener: a real popup WINDOW (`held`).
	"open-opener": `window.open(${CHILD});`,
	// `noopener`: an ordinary link by another spelling, so a TAB (`opened`).
	"open-noopener": `window.open(${CHILD}, '_blank', 'noopener');`,
	"open-timer": `setTimeout(() => window.open(${CHILD}, '_blank', 'noopener'), d);`,
	"open-timer-opener": `setTimeout(() => window.open(${CHILD}), d);`,
	three: `for (let n = 0; n < 3; n += 1) window.open(${CHILD}, '_blank', 'noopener');`,
	// One past the per-opener bound for an agent's tab (4): four tabs, one refusal.
	five: `for (let n = 0; n < 5; n += 1) window.open(${CHILD}, '_blank', 'noopener');`,
	// A scheme the policy refuses outright.
	"refused-scheme": `window.open('ftp://refused.invalid/${MARKER}');`,
	// Opened and closed again inside the same handler: not news.
	"open-close": `const w = window.open(${CHILD}); if (w) w.close();`,
	// Opens a tab AND navigates its own tab away.
	"open-and-nav": `window.open(${CHILD}, '_blank', 'noopener'); location.href = '/landed';`,
	// Twelve refusals in one click: the count saturates at 9.
	"refused-flood": `for (let n = 0; n < 12; n += 1) window.open('ftp://refused.invalid/${MARKER}');`,
};

function fixturePage(kind) {
	const head = `<!doctype html><meta charset="utf-8"><title>opened ${kind}</title><body style="margin:0;font:16px system-ui">`;
	const script = (body) =>
		`<script>const K = ${JSON.stringify(kind)}; let I = 0; const d = Number(new URLSearchParams(location.search).get('d') || 0); ${body}</script>`;
	if (kind === "child")
		return `<!doctype html><meta charset="utf-8"><title>${MARKER} child</title><p>child</p>`;
	if (kind === "landed" || kind === "quiet-load")
		return `${head}<p id="out">${kind}</p>`;
	// The anchor is a fixed 240x80 block at the top-left corner so a pointer
	// event at (120, 40) lands on it whatever the fonts do.
	const block =
		'style="position:fixed;left:0;top:0;width:240px;height:80px;display:block;background:#ddd"';
	// The link an agent clicks, and - far from it - a button that does nothing,
	// for a person to press while the agent's click is on its way.
	if (kind === "link-and-inert")
		return `${head}<a id="go" ${block} target="_blank" rel="noopener" href="/child">go</a><button id="inert" type="button" style="position:fixed;left:600px;top:300px;width:240px;height:80px">inert</button>${script(
			`const a = document.getElementById('go'); a.addEventListener('click', () => { const T = Date.now(); a.href = ${CHILD}; });`,
		)}`;
	if (kind === "link" || kind === "link-noopener")
		return `${head}<a id="go" ${block} target="_blank"${kind === "link-noopener" ? ' rel="noopener"' : ""} href="/child">go</a>${script(
			`const a = document.getElementById('go'); a.addEventListener('click', () => { const T = Date.now(); a.href = ${CHILD}; });`,
		)}`;
	if (kind === "form-get" || kind === "form-post")
		return `${head}<form id="f" method="${kind === "form-post" ? "post" : "get"}" action="/child" target="_blank"><input type="hidden" name="m" value="${MARKER}"><input type="hidden" name="k" value="${kind}"><input type="hidden" id="t" name="t" value="0"><button id="go" type="submit" ${block}>go</button></form>${script(
			"document.getElementById('f').addEventListener('submit', () => { document.getElementById('t').value = String(Date.now()); });",
		)}`;
	return `${head}<button id="go" type="button" ${block}>go</button><p id="out" style="margin-top:100px">idle</p>${script(
		`document.getElementById('go').addEventListener('click', () => { const T = Date.now(); ${CLICKS[kind] ?? ""} });`,
	)}`;
}

/** Child requests the server saw: the handler's stamp and the arrival time. */
const childHits = [];

function startSite() {
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (url.pathname === "/favicon.ico") {
			res.writeHead(204);
			res.end();
			return;
		}
		const finish = (stamp, kind) => {
			if (url.pathname === "/child")
				childHits.push({
					kind,
					handlerAt: Number(stamp) || 0,
					arrivedAt: Date.now(),
				});
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
			});
			res.end(fixturePage(url.pathname.slice(1)));
		};
		if (req.method === "POST") {
			let body = "";
			req.on("data", (chunk) => {
				body += chunk;
			});
			req.on("end", () => {
				const form = new URLSearchParams(body);
				finish(form.get("t"), form.get("k"));
			});
			return;
		}
		finish(url.searchParams.get("t"), url.searchParams.get("k"));
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			resolve({ server, port: server.address().port });
		});
	});
}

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
			// An ABSOLUTE app path, and the mode named on the command line as well
			// as in the environment: a launch that is only switches boots Electron's
			// default app, and that one shows a window.
			ROOT,
			"--window-mode=headless",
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
			id: `opened-${method}-${Math.random()}`,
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
	"opened_tabs" in result ? JSON.stringify(result.opened_tabs) : null;
const WIRE_SHAPE = /^\{"opened":\d,"held":\d,"refused":\d\}$/;
const counts = (opened, held, refused) =>
	JSON.stringify({ opened, held, refused });
const sum = (a, b) => {
	const [x, y] = [a, b].map((note) =>
		note ? JSON.parse(note) : { opened: 0, held: 0, refused: 0 },
	);
	return counts(x.opened + y.opened, x.held + y.held, x.refused + y.refused);
};

/** Every page target Chromium has, by the DevTools port: a link tab and a
 * popup window both appear here, which is how a `held` window - one `tabs`
 * never lists - is shown to exist at all. Counted, never printed. */
async function childTargets() {
	const list = await (
		await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)
	).json();
	return list.filter((t) => String(t.url).includes("/child")).length;
}

/**
 * A tab of this session's ON `path`. An `open` normally creates one there, but
 * the first after an approval hands back the tab the approval flow left
 * waiting, on the page IT was on (`adoptApprovalPickup`) - and a fixture run
 * on the wrong page clicks a button that does nothing and passes or fails for
 * no reason. So the landing is checked, and corrected with a `goto`.
 */
async function openOn(site, path) {
	const opened = await callOk("open", { url: `${site}${path}` });
	if (!String(opened.url ?? "").endsWith(path))
		await callOk("goto", { tab: opened.tab, url: `${site}${path}` });
	return opened.tab;
}

/**
 * One fixture on a FRESH opener tab (a link tab outlives the click, so reusing
 * an opener would carry the last fixture's children into the next one's cap).
 * Returns what the click said, what the next result said after `settleMs`,
 * what exists, and the timings; closes the opener, which takes its children.
 */
async function runOne(site, path, { settleMs = 700, before } = {}) {
	const tab = await openOn(site, path);
	if (before) await before(tab);
	const tabsBefore = (await callOk("tabs")).total;
	const hitsBefore = childHits.length;
	const sentAt = Date.now();
	const clicked = await callOk("click", { tab, selector: "#go" });
	const answeredAt = Date.now();
	await sleep(settleMs);
	const next = await callOk("read", { tab });
	const again = await callOk("read", { tab });
	const listed = await callOk("tabs");
	const targets = await childTargets();
	const hits = childHits.slice(hitsBefore);
	const out = {
		tab,
		click: noteOf(clicked),
		next: noteOf(next),
		again: noteOf(again),
		total: sum(noteOf(clicked), noteOf(next)),
		clickResult: clicked,
		linkTabs: listed.total - tabsBefore,
		windows: targets - (listed.total - tabsBefore),
		listed,
		// handler -> the child's first request, and handler -> the click's answer.
		childMs: hits.map((hit) => hit.arrivedAt - hit.handlerAt),
		answerMs: hits.length ? answeredAt - hits[0].handlerAt : null,
		requests: hits.length,
		// The whole `click` call as the session sees it, for the fixtures that
		// request no child (a refusal) and so have no handler stamp to time from.
		wallMs: answeredAt - sentAt,
	};
	return out;
}
const closeTab = (tab) => call("close", { tab });

// ---- an observation, not a gate -------------------------------------------

/**
 * What the HOST lets the driving session do with a link tab, asked the way a
 * real session asks: with an owner proof, a generation and an allocation id
 * (the rows above use the proof-less legacy path, which fences nothing). It
 * answers one question for whoever writes the agent-facing remedy - is the
 * host what stops an agent from driving the tab its click opened, or only the
 * session's own one-tab rule? Printed as codes; never a pass or a fail.
 */
async function observeAdoption(site) {
	const owner = {
		owner_proof: "o".repeat(40),
		owner_generation: "opened-tabs-proof-g1",
	};
	const as = (allocation) => ({ ...owner, allocation_id: allocation });
	const code = (out) =>
		out.ok
			? "ok"
			: `${out.error?.code ?? "error"}${process.env.PROOF_DEBUG ? `: ${out.error?.message}` : ""}`;
	const observed = {};
	const opener = await call("open", { url: `${site}/link`, ...as("first") });
	if (!opener.ok) {
		say(`OBSERVE  owner-proof open refused (${code(opener)}); not observed`);
		rows.push({ label: "observe adoption", skipped: code(opener) });
		return;
	}
	const tab = opener.result.tab;
	if (!String(opener.result.url ?? "").endsWith("/link"))
		await call("goto", { tab, url: `${site}/link`, ...as("first") });
	const clicked = await call("click", { tab, selector: "#go", ...as("first") });
	observed.click = clicked.ok ? noteOf(clicked.result) : code(clicked);
	const listed = await call("tabs", { ...owner });
	const child = listed.ok
		? listed.result.tabs.find(
				(entry) => entry.tab !== tab && String(entry.url).includes("/child"),
			)
		: null;
	observed.listedInFull = !!child && !String(child.tab).endsWith("…");
	if (child) {
		// Driving it by its handle without adopting it first.
		observed.directRead = code(
			await call("read", { tab: child.tab, ...as("first") }),
		);
		// Adopting it under a SECOND allocation while still holding the opener.
		const adopted = await call("open", { tab: child.tab, ...as("second") });
		observed.adoptWhileHoldingOpener = code(adopted);
		observed.readAfterAdopt = code(
			await call("read", { tab: child.tab, ...as("second") }),
		);
		observed.openerStillDrivable = code(
			await call("read", { tab, ...as("first") }),
		);
		// An adopted link tab is the session's own: it outlives its opener.
		await call("close", { tab, ...as("first") });
		observed.adoptedSurvivesOpenerClose = code(
			await call("read", { tab: child.tab, ...as("second") }),
		);
		await call("close", { tab: child.tab, ...as("second") });
	} else {
		await call("close", { tab, ...as("first") });
	}
	say(
		`OBSERVE  link-tab adoption on the host wire, with owner proofs: ${JSON.stringify(observed)}`,
	);
	rows.push({ label: "observe adoption", observed });
}

// ---- the pass/fail rows ----------------------------------------------------

async function runFixtures(site) {
	const quiet = await runOne(site, "/quiet");
	check(
		"a click that opens nothing carries no key",
		quiet.click === null && quiet.next === null,
	);
	await closeTab(quiet.tab);
	// Taken AFTER two open-and-close cycles: an `open` that follows an approval
	// picks up the tab the approval flow left waiting instead of creating one
	// (`openOn`), so the count before that is not the one this run returns to.
	await closeTab(await openOn(site, "/quiet"));
	const baseline = (await callOk("tabs")).total;

	// --- target=_blank: a real tab the agent's own `tabs` lists ---
	const link = await runOne(site, "/link");
	check(
		"a target=_blank link click: THAT click's result carries opened:1",
		link.click === counts(1, 0, 0),
		`click -> ${link.click}, next -> ${link.next}; link tabs +${link.linkTabs}, windows ${link.windows}, child requests ${link.requests}`,
	);
	check(
		"drained by being reported: the next two results carry nothing",
		link.next === null && link.again === null,
	);
	const wire = JSON.stringify(link.clickResult);
	check(
		"no page text on the result: the key is exactly three integers and the marker planted in the child's URL and title is absent",
		WIRE_SHAPE.test(link.click ?? "") && !wire.includes(MARKER),
		`key ${link.click}; marker in result: ${wire.includes(MARKER)}`,
	);
	const mine = link.listed.tabs.filter(
		(entry) => entry.tab !== link.tab && String(entry.url).includes("/child"),
	);
	check(
		"...while a deliberate `tabs` read does list the new tab, with its URL and title, to the driving session (the detail is one call away)",
		mine.length === 1 &&
			String(mine[0].url).includes(MARKER) &&
			String(mine[0].title).includes(MARKER) &&
			!String(mine[0].tab).endsWith("…"),
		`listed ${mine.length}, full handle ${mine.length ? !String(mine[0].tab).endsWith("…") : "n/a"}`,
	);
	// The remedy the note names: `goto` the listed URL in the tab already held.
	const followed = mine.length
		? await call("goto", { tab: link.tab, url: mine[0].url })
		: { ok: false };
	check(
		"the remedy works: `goto` the listed URL in the tab the session already drives",
		followed.ok && String(followed.result?.title).includes("child"),
	);
	await closeTab(link.tab);
	check(
		"closing the opener closes its unadopted link tab",
		(await callOk("tabs")).total === baseline,
		`tabs ${(await callOk("tabs")).total} vs baseline ${baseline}`,
	);
	await observeAdoption(site);

	const noopenerLink = await runOne(site, "/link-noopener");
	check(
		"a rel=noopener link is the same thing: opened:1 on the click",
		noopenerLink.click === counts(1, 0, 0),
		`click -> ${noopenerLink.click}`,
	);
	await closeTab(noopenerLink.tab);

	// --- window.open ---
	const noopener = await runOne(site, "/open-noopener");
	check(
		"window.open(url, '_blank', 'noopener') in a click handler is a tab: opened:1 on the click",
		noopener.click === counts(1, 0, 0) && noopener.linkTabs === 1,
		`click -> ${noopener.click}; link tabs +${noopener.linkTabs}`,
	);
	await closeTab(noopener.tab);

	const opener = await runOne(site, "/open-opener");
	check(
		"a bare window.open in a click handler keeps its opener, so it is a popup WINDOW: held:1 on the click, and `tabs` lists nothing new",
		opener.click === counts(0, 1, 0) &&
			opener.linkTabs === 0 &&
			opener.windows === 1,
		`click -> ${opener.click}; link tabs +${opener.linkTabs}, windows ${opener.windows}`,
	);
	await closeTab(opener.tab);

	// --- a timer, 300 ms after the click ---
	const timer = await runOne(site, "/open-timer?d=300");
	check(
		"window.open from a timer 300 ms after the click is not lost: it rides the NEXT result, once",
		timer.total === counts(1, 0, 0) && timer.again === null,
		`click -> ${timer.click}, next -> ${timer.next}`,
	);
	await closeTab(timer.tab);
	const timerOpener = await runOne(site, "/open-timer-opener?d=300");
	check(
		"...and so is a timer's opener-bearing popup (held)",
		timerOpener.total === counts(0, 1, 0) && timerOpener.again === null,
		`click -> ${timerOpener.click}, next -> ${timerOpener.next}`,
	);
	await closeTab(timerOpener.tab);

	// --- forms ---
	const formGet = await runOne(site, "/form-get");
	check(
		"a GET form with target=_blank is reported exactly once (which count is measured, not assumed)",
		[counts(1, 0, 0), counts(0, 1, 0)].includes(formGet.total) &&
			formGet.again === null,
		`click -> ${formGet.click}, next -> ${formGet.next}; link tabs +${formGet.linkTabs}, windows ${formGet.windows}`,
	);
	await closeTab(formGet.tab);
	const formPost = await runOne(site, "/form-post");
	check(
		"a POST form with target=_blank keeps the window path: held:1, and `tabs` lists nothing new",
		formPost.total === counts(0, 1, 0) && formPost.linkTabs === 0,
		`click -> ${formPost.click}, next -> ${formPost.next}; windows ${formPost.windows}`,
	);
	await closeTab(formPost.tab);

	// --- refusals ---
	const scheme = await runOne(site, "/refused-scheme");
	check(
		"a popup the policy refuses (scheme): refused:1 on the click, nothing created",
		scheme.click === counts(0, 0, 1) &&
			scheme.linkTabs === 0 &&
			scheme.windows === 0,
		`click -> ${scheme.click}, next -> ${scheme.next}`,
	);
	check(
		"the refused target's text is nowhere on the result",
		!JSON.stringify(scheme.clickResult).includes(MARKER),
	);
	await closeTab(scheme.tab);

	const three = await runOne(site, "/three");
	check(
		"a click that opens 3 tabs: opened:3, all on that click, none lost",
		three.total === counts(3, 0, 0) && three.linkTabs === 3,
		`click -> ${three.click}, next -> ${three.next}; link tabs +${three.linkTabs}`,
	);
	await closeTab(three.tab);

	const five = await runOne(site, "/five");
	check(
		"a click that asks for 5 tabs hits the per-opener bound: opened:4, refused:1",
		five.total === counts(4, 0, 1) && five.linkTabs === 4,
		`click -> ${five.click}, next -> ${five.next}; link tabs +${five.linkTabs}`,
	);
	await closeTab(five.tab);
	check(
		"...and closing that opener closes all four",
		(await callOk("tabs")).total === baseline,
	);

	const flood = await runOne(site, "/refused-flood");
	check(
		'12 refusals in one click read 9 ("9 or more"), still one digit',
		flood.click === counts(0, 0, 9) && WIRE_SHAPE.test(flood.click),
		`click -> ${flood.click}`,
	);
	await closeTab(flood.tab);

	// --- a popup closed again is not news ---
	const flicker = await runOne(site, "/open-close");
	check(
		"a popup the page opened and closed again in the same handler is not reported once it is gone",
		flicker.next === null && flicker.again === null && flicker.windows === 0,
		`click -> ${flicker.click}, next -> ${flicker.next}; windows ${flicker.windows}`,
	);
	await closeTab(flicker.tab);

	// --- a click that opens a tab AND navigates its own tab ---
	const nav = await runOne(site, "/open-and-nav");
	const landed = await callOk("read", { tab: nav.tab });
	check(
		"a click that opens a tab AND navigates the opener still reports the tab (not dropped by the commit)",
		nav.total === counts(1, 0, 0) &&
			String(landed.url ?? "").endsWith("/landed"),
		`click -> ${nav.click}, next -> ${nav.next}; opener landed: ${String(landed.url ?? "").endsWith("/landed")}`,
	);
	await closeTab(nav.tab);

	// --- a result that cannot carry it, and who is told ---
	// 600 ms: well past the click's own answer (see --timing), so the count is
	// waiting in the ledger when the results below are built.
	const waits = await openOn(site, "/open-timer?d=600");
	const early = await callOk("click", { tab: waits, selector: "#go" });
	await sleep(1300);
	const resumed = await callOk("open", { tab: waits });
	const foreign = await call("read", { tab: waits }, "session:someone-else");
	const told = await callOk("read", { tab: waits });
	check(
		"survives a result that cannot carry it (`open` resuming the tab), goes to the driving session only, and is still there for the driver",
		!("opened_tabs" in early) &&
			!("opened_tabs" in resumed) &&
			!(foreign.ok && "opened_tabs" in foreign.result) &&
			noteOf(told) === counts(1, 0, 0),
		`open -> ${noteOf(resumed)}, other requester ok=${foreign.ok} key=${foreign.ok ? noteOf(foreign.result) : foreign.error?.code}, driver read -> ${noteOf(told)}`,
	);
	await closeTab(waits);

	// --- `close` never carries it, and the opener's close drops it ---
	const doomed = await openOn(site, "/open-timer?d=600");
	await callOk("click", { tab: doomed, selector: "#go" });
	await sleep(1300);
	const bystander = await openOn(site, "/quiet");
	const closing = await callOk("close", { tab: doomed });
	const afterClose = await callOk("read", { tab: bystander });
	check(
		"a count waiting when the opener is closed is not put on the `close` result and dies with the opener (its link tab died with it too)",
		!JSON.stringify(closing).includes("opened_tabs") &&
			noteOf(afterClose) === null &&
			(await callOk("tabs")).total === baseline + 1,
		`close carries key: ${JSON.stringify(closing).includes("opened_tabs")}, another tab's next read -> ${noteOf(afterClose)}, tabs +${(await callOk("tabs")).total - baseline}`,
	);
	await closeTab(bystander);

	// --- a PERSON's click in the agent's tab ---
	// A real pointer press that is not the host's own: sent through the
	// DevTools port, which the host's CDP fence does not cover, so the arbiter
	// sees it exactly as it sees a person's mouse. Skipped, not passed, when
	// the page target cannot be reached that way.
	const coop = await openOn(site, "/link");
	await callOk("scroll", { tab: coop, direction: "top" });
	const pressed = await personClick("opened link", 120, 40);
	if (!pressed) {
		say(
			"SKIP  a person's click: the opener's page target was not reachable over the DevTools port",
		);
		rows.push({ label: "person click", skipped: true });
	} else {
		await sleep(700);
		const after = await callOk("read", { tab: coop });
		const tabsNow = (await callOk("tabs")).total;
		check(
			"a tab a PERSON's click opened from the agent's tab is not reported as the agent's; the agent is told a person clicked instead",
			noteOf(after) === null &&
				(after.human_activity?.clicks ?? 0) >= 1 &&
				tabsNow === baseline + 2,
			`read -> ${noteOf(after)}, human clicks ${after.human_activity?.clicks ?? 0}, tabs +${tabsNow - baseline}`,
		);
		// The agent acts again: from here the page's opens are its own.
		const own = await callOk("click", { tab: coop, selector: "#go" });
		check(
			"...and once the agent acts again, what the page opens is reported as usual",
			noteOf(own) === counts(1, 0, 0),
			`click -> ${noteOf(own)}`,
		);
	}
	await closeTab(coop);
	check(
		"every opener closed: no tab or popup of this run is left",
		(await callOk("tabs")).total === baseline && (await childTargets()) === 0,
		`tabs ${(await callOk("tabs")).total} vs ${baseline}, child targets ${await childTargets()}`,
	);
}

/** Press and release the left button at (x, y) in the page whose title is
 * `title`, over the DevTools port. Returns false when no such target. */
async function personClick(title, x, y) {
	const list = await (
		await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)
	).json();
	const page = list.find((t) => t.title === title && t.webSocketDebuggerUrl);
	if (!page) return false;
	const socket = new WebSocket(page.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		socket.addEventListener("open", resolve, { once: true });
		socket.addEventListener("error", reject, { once: true });
	});
	let id = 0;
	const send = (method, params) =>
		new Promise((resolve, reject) => {
			id += 1;
			const mine = id;
			const timer = setTimeout(
				() => reject(new Error(`${method}: no reply inside 10 s`)),
				10_000,
			);
			const onMessage = (event) => {
				const incoming = JSON.parse(event.data);
				if (incoming.id !== mine) return;
				clearTimeout(timer);
				socket.removeEventListener("message", onMessage);
				if (incoming.error) reject(new Error(incoming.error.message));
				else resolve(incoming.result);
			};
			socket.addEventListener("message", onMessage);
			socket.send(JSON.stringify({ id: mine, method, params }));
		});
	try {
		const at = { x, y, button: "left", clickCount: 1 };
		await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
		await send("Input.dispatchMouseEvent", { type: "mousePressed", ...at });
		await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at });
		return true;
	} catch {
		return false;
	} finally {
		socket.close();
	}
}

// ---- a person's click while the agent's click is on its way -----------------

/**
 * The agent clicks a link; `afterMs` after that call is SENT, a person presses
 * an inert button elsewhere on the same page. With the tab presented, the
 * agent's click glides for up to 220 ms before it is dispatched, so the
 * person's press lands BETWEEN the command's admission and its dispatch - and
 * the press order is then person, agent: the tab is the agent's and must be
 * reported (agent review round 1, F1; before the fix it was told 0 of 20).
 *
 * `afterMs === null` is the control with no person. Returns how many of `n`
 * runs opened a tab and how many told the agent (on the click or the next
 * result), plus the click's wall time, which is what shows the glide ran.
 */
async function glideSweep(site, afterMs, n, { present = true } = {}) {
	let opened = 0;
	let told = 0;
	let pressed = 0;
	const walls = [];
	for (let i = 0; i < n; i += 1) {
		const tab = await openOn(site, "/link-and-inert");
		const tabId = Number(String(tab).split(":")[1]);
		if (present) {
			// A WATCHED tab: the view is shown and this is the tab in front, which
			// is what makes the presence pointer glide before the click.
			await rendererEvaluate(
				`window.api.browser.setViewVisible(true).then(() => window.api.browser.activateTab(${tabId})).then((s) => "ok")`,
			);
		}
		const before = (await callOk("tabs")).total;
		const sentAt = Date.now();
		const clicking = call("click", { tab, selector: "#go" });
		let person = Promise.resolve(false);
		if (afterMs !== null) {
			await sleep(afterMs);
			person = personClick("opened link-and-inert", 720, 340);
		}
		const [clicked, landed] = await Promise.all([clicking, person]);
		walls.push(Date.now() - sentAt);
		if (landed) pressed += 1;
		await sleep(500);
		const next = await callOk("read", { tab });
		if ((await callOk("tabs")).total - before === 1) opened += 1;
		const said = [clicked.ok ? noteOf(clicked.result) : null, noteOf(next)];
		if (said.includes(counts(1, 0, 0))) told += 1;
		await closeTab(tab);
	}
	if (present)
		await rendererEvaluate(
			'window.api.browser.setViewVisible(false).then(() => "ok")',
		);
	return { afterMs, n, opened, told, pressed, wallMedianMs: median(walls) };
}

/** The sweep as rows: every delay inside the glide must tell the agent every
 * time, and the controls say the rig itself is sound. */
async function runGlide(site) {
	const out = [];
	const control = await glideSweep(site, null, N_GLIDE);
	out.push({ ...control, label: "no person" });
	check(
		"control, tab presented, no person: the agent's link click is told every time",
		control.opened === N_GLIDE && control.told === N_GLIDE,
		`opened ${control.opened}/${N_GLIDE}, told ${control.told}/${N_GLIDE}, click call median ${control.wallMedianMs} ms`,
	);
	for (const afterMs of [0, 40, 80, 120]) {
		const swept = await glideSweep(site, afterMs, N_GLIDE);
		out.push({
			...swept,
			label: `person ${afterMs} ms after the click is sent`,
		});
		check(
			`a person's click ${afterMs} ms after the agent's click is sent (inside its glide): the tab the agent's click opened is still told`,
			swept.opened === N_GLIDE &&
				swept.told === N_GLIDE &&
				swept.pressed === N_GLIDE,
			`opened ${swept.opened}/${N_GLIDE}, told ${swept.told}/${N_GLIDE}, person's press landed ${swept.pressed}/${N_GLIDE}, click call median ${swept.wallMedianMs} ms`,
		);
	}
	return out;
}

// ---- timing ----------------------------------------------------------------

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};

/** Per fixture, N runs: where the count landed and the two latencies. */
async function runTiming(site) {
	const out = [];
	const cases = [
		["target=_blank link", "/link"],
		["window.open noopener, in the handler", "/open-noopener"],
		["window.open with opener, in the handler", "/open-opener"],
		["form GET target=_blank", "/form-get"],
		["form POST target=_blank", "/form-post"],
		["3 tabs in one click", "/three"],
		["5 tabs in one click (bound 4)", "/five"],
		["refused scheme", "/refused-scheme"],
		["timer 0 ms, noopener", "/open-timer?d=0"],
		["timer 50 ms, noopener", "/open-timer?d=50"],
		["timer 100 ms, noopener", "/open-timer?d=100"],
		["timer 150 ms, noopener", "/open-timer?d=150"],
		["timer 300 ms, noopener", "/open-timer?d=300"],
		["timer 300 ms, with opener", "/open-timer-opener?d=300"],
		["timer 1000 ms, noopener", "/open-timer?d=1000"],
	];
	for (const [name, path] of cases) {
		const delay = Number(new URL(path, "http://x").searchParams.get("d") ?? 0);
		let onClick = 0;
		let onNext = 0;
		let lost = 0;
		const totals = new Set();
		const exists = new Set();
		const childMs = [];
		const answerMs = [];
		const wallMs = [];
		for (let i = 0; i < N; i += 1) {
			const run = await runOne(site, path, { settleMs: delay + 700 });
			if (run.click) onClick += 1;
			if (run.next) onNext += 1;
			if (!run.click && !run.next) lost += 1;
			totals.add(run.total);
			exists.add(`tabs +${run.linkTabs}, windows ${run.windows}`);
			for (const ms of run.childMs) childMs.push(ms);
			if (run.answerMs !== null) answerMs.push(run.answerMs);
			wallMs.push(run.wallMs);
			await closeTab(run.tab);
		}
		const row = {
			fixture: name,
			n: N,
			counts: [...totals].join(" | "),
			exists: [...exists].join(" | "),
			onClick,
			onNext,
			lost,
			childMedianMs: median(childMs),
			childMaxMs: childMs.length ? Math.max(...childMs) : null,
			answerMedianMs: median(answerMs),
			answerMaxMs: answerMs.length ? Math.max(...answerMs) : null,
			wallMedianMs: median(wallMs),
			wallMaxMs: Math.max(...wallMs),
		};
		out.push(row);
		say(
			`TIMING  ${name.padEnd(40)} n=${N}  counts ${row.counts}  exists ${row.exists}  on click ${onClick}  on next ${onNext}  lost ${lost}  child ${row.childMedianMs}/${row.childMaxMs} ms  answer ${row.answerMedianMs}/${row.answerMaxMs} ms  click call ${row.wallMedianMs}/${row.wallMaxMs} ms`,
		);
		// Refusals make no child request, so "lost" is judged on the count alone.
		check(`${name}: reported on every run, never lost`, lost === 0);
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
		if (flag("--timing")) report.timing = await runTiming(siteOrigin);
		else if (flag("--glide")) report.glide = await runGlide(siteOrigin);
		else {
			await runFixtures(siteOrigin);
			report.glide = await runGlide(siteOrigin);
		}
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
