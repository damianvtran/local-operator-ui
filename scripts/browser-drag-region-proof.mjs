#!/usr/bin/env node
/**
 * The page rect is never window drag region - measured on the BUILT app.
 *
 * THE REPORT (operator, desktop 0.67.0, macOS 27.2): in an agent-owned browser
 * tab he had walked to himself, physical clicks anywhere inside the page did
 * nothing, a physical double-click zoomed the window, and the agent's CDP
 * clicks on the same tab kept landing. That is what a point inside the
 * window's draggable region does, and Electron answers "is this point title
 * bar?" from the FIRST attached view that claims it, with no z-order
 * (`src/main/browser/page-drag-regions.ts` has the source lines). Two things can
 * put the page rect inside that region, and this run measures both on the app
 * that ships:
 *
 *   P2  THE SHELL. Does any `app-region: drag` rect of the app's own renderer
 *       reach the browser content rect? Per state: Browser route and the
 *       conversation's browser pane, sidebar expanded and collapsed, an ask
 *       open and closed, at two window sizes. Each state is read twice in one
 *       task - as shipped, and with the content element's `data-titlebar-no-drag`
 *       marker taken off for the read - so the table shows what the marker is
 *       doing rather than only that the answer is zero.
 *   P1  THE PAGE. A tab whose page declares `body { app-region: drag }` holds no
 *       region. (The unarmed control - the same page WITH a region - is in
 *       `browser-page-drag-regions-electron.test.mjs`, which can build a view
 *       without the rule; the app cannot.)
 *   P3  THE VIEW IS WHERE THE PAGE RECT IS: the presented tab's view is a child
 *       of the window's content view, visible, with bounds equal to the content
 *       element's rect - so the rect P2 asks about is the one a person clicks.
 *   IN  A press injected with `sendInputEvent` reaches a button on the tab's
 *       page. No regression in delivery; NOT the OS leg (it enters below the
 *       window's hit test).
 *
 * WHAT IT DOES NOT PROVE: that AppKit turns a hit inside the region into a drag
 * and a zoom. That needs a physical pointer on a visible, focused window, which
 * no rig on the operator's desktop may have. The region is computed from layout
 * the way Blink collects it and Electron folds it (`drag-region-probe.mjs`),
 * because Electron exposes no reader for the region it holds.
 *
 * THE BACKEND IS `asks-app-fixture.mjs`: a loopback HTTP fixture with two
 * synthetic sessions, one holding an open ask. Without it the app has no
 * conversation and the pane states cannot exist. Nothing replaces `window.api`,
 * the stores or the browser host.
 *
 * Isolation is the browser host proof's, for the same reasons: `HOME`,
 * `LOCAL_OPERATOR_CONFIG_DIR` and `LOCAL_OPERATOR_LOG_DIR` redirected, a scratch
 * `--user-data-dir`, `--window-mode=headless`, the mock keychain, telemetry and
 * notifications off, every `CMUX_*`/`LOP_*` variable removed, the app its own
 * process group and stopped by that group. The cwd is a scratch directory
 * because the app loads `.env` from it, and that is where the fixture's URL is
 * bound.
 *
 * Needs a build (`pnpm build`). Usage: node scripts/browser-drag-region-proof.mjs [--keep] [--json <path>]
 */

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
// The REAL Electron binary (see `browser-host-proof.mjs`): the pid held is the
// app's own, so stopping its group stops the app.
import electronPath from "electron";
import { ASK_SESSION_IDS, startAsksAppFixture } from "./asks-app-fixture.mjs";
import { withMockKeychain } from "./chrome-keychain.mjs";
import { DRAG_REGION_PROBE_SOURCE } from "./drag-region-probe.mjs";
import { isEntryPoint } from "./entry-point.mjs";
import { withNotificationsOff } from "./notifications-off.mjs";
import { withTelemetryOff } from "./telemetry-off.mjs";

const ROOT = process.cwd();
const SCRATCH = join(tmpdir(), `lo-drag-region-proof-${process.pid}`);
const DIRS = Object.fromEntries(
	["home", "config", "userdata", "logs", "cwd"].map((name) => [
		name,
		join(SCRATCH, name),
	]),
);
const CONTENT = '[data-tour-tag="browser-content"]';
/** The marker F2 puts on the content element; `styles/index.css` honours it. */
export const NO_DRAG_MARKER = "data-titlebar-no-drag";
/** The app's default size, and its minimum (`getMinimumSize()` reads 800x600):
 * the narrowest window a person can make. */
export const WINDOW_SIZES = [
	[1380, 900],
	[800, 600],
];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
function check(label, ok, detail) {
	if (!ok) failures += 1;
	console.log(
		`[${ok ? "PASS" : "FAIL"}] ${label}${detail ? `\n       ${detail}` : ""}`,
	);
}

/** A page with a button that counts its clicks; `/body-drag` also declares the
 * whole page a window drag region, the report's shape reduced to one line. */
function startSite() {
	const server = createServer((request, response) => {
		const drag = request.url.startsWith("/body-drag");
		response.writeHead(200, { "content-type": "text/html" });
		response.end(
			`<!doctype html><html><head><meta charset="utf-8"><title>${drag ? "drag" : "plain"} fixture</title><style>html,body{margin:0;height:100%}${drag ? "body{-webkit-app-region:drag}" : ""}</style></head><body><p style="margin:0">fixture</p><button id="b" style="position:fixed;left:40px;top:40px;width:160px;height:60px">press</button><script>window.__clicks=0;document.getElementById('b').addEventListener('click',()=>{window.__clicks+=1});</script></body></html>`,
		);
	});
	return new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () =>
			resolve({
				origin: `http://127.0.0.1:${server.address().port}`,
				close: () => new Promise((done) => server.close(done)),
			}),
		),
	);
}

/** One CDP socket, kept open: `Runtime.evaluate` by value, promises awaited. */
async function connect(webSocketUrl) {
	const socket = new WebSocket(webSocketUrl);
	await new Promise((resolve, reject) => {
		socket.addEventListener("open", resolve, { once: true });
		socket.addEventListener("error", reject, { once: true });
	});
	let nextId = 0;
	const pending = new Map();
	socket.addEventListener("message", (event) => {
		const message = JSON.parse(event.data);
		const settle = pending.get(message.id);
		if (!settle) return;
		pending.delete(message.id);
		settle(message);
	});
	const send = (method, params = {}) =>
		new Promise((resolve) => {
			const id = ++nextId;
			pending.set(id, resolve);
			socket.send(JSON.stringify({ id, method, params }));
		});
	return {
		send,
		async evaluate(expression) {
			const message = await send("Runtime.evaluate", {
				expression,
				awaitPromise: true,
				returnByValue: true,
			});
			if (message.error) throw new Error(`CDP: ${message.error.message}`);
			const details = message.result?.exceptionDetails;
			if (details)
				throw new Error(details.exception?.description ?? details.text);
			return message.result?.result?.value;
		},
		close: () => socket.close(),
	};
}

async function waitFor(label, read, timeoutMs = 30_000) {
	const started = Date.now();
	let last;
	for (;;) {
		try {
			last = await read();
			if (last) return last;
		} catch (error) {
			last = String(error);
		}
		if (Date.now() - started > timeoutMs)
			throw new Error(
				`timed out waiting for ${label} (last: ${JSON.stringify(last)})`,
			);
		await pause(200);
	}
}

async function freePort() {
	const server = createServer();
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	return port;
}

async function main() {
	const keep = process.argv.includes("--keep");
	const jsonAt = process.argv.indexOf("--json");
	const jsonPath = jsonAt === -1 ? null : process.argv[jsonAt + 1];
	if (!existsSync(join(ROOT, "out/main/index.js")))
		throw new Error(
			"no build: run `pnpm build` first (out/main/index.js is absent)",
		);
	for (const dir of Object.values(DIRS)) mkdirSync(dir, { recursive: true });

	const site = await startSite();
	const token = randomBytes(24).toString("hex");
	const fixture = await startAsksAppFixture({
		root: DIRS.config,
		port: 0,
		token,
	});
	// The app reads `.env` from its cwd with override: this is the binding to
	// the fixture, and why the cwd is not the checkout (a repo `.env` would win).
	writeFileSync(
		join(DIRS.cwd, ".env"),
		`VITE_LOCAL_OPERATOR_API_URL=${fixture.url}\nVITE_DISABLE_BACKEND_MANAGER=true\n`,
	);
	const env = withNotificationsOff({
		...process.env,
		HOME: DIRS.home,
		LOCAL_OPERATOR_CONFIG_DIR: DIRS.config,
		LOCAL_OPERATOR_LOG_DIR: DIRS.logs,
		LOCAL_OPERATOR_UI_WINDOW_MODE: "headless",
		LOCAL_OPERATOR_DESKTOP_TOKEN: token,
		VITE_DISABLE_BACKEND_MANAGER: "true",
	});
	withTelemetryOff(env);
	for (const key of Object.keys(env)) {
		if (key.startsWith("CMUX_") || key.startsWith("LOP_")) delete env[key];
	}
	const devtoolsPort = await freePort();
	const inspectPort = await freePort();
	const [width, height] = WINDOW_SIZES[0];
	const child = spawn(
		electronPath,
		withMockKeychain([
			ROOT,
			`--user-data-dir=${DIRS.userdata}`,
			`--remote-debugging-port=${devtoolsPort}`,
			// The main-process inspector: the only way to read the native view
			// tree (P3) and to address one webContents with `sendInputEvent`
			// without a product change (`browser-native-determination.mjs`).
			`--inspect=${inspectPort}`,
			"--window-mode=headless",
			`--window-size=${width}x${height}`,
			"--password-store=basic",
		]),
		{ env, cwd: DIRS.cwd, stdio: ["ignore", "pipe", "pipe"], detached: true },
	);
	const appLog = [];
	child.stdout.on("data", (chunk) => appLog.push(chunk.toString()));
	child.stderr.on("data", (chunk) => appLog.push(chunk.toString()));
	const stop = () =>
		new Promise((resolve) => {
			const killTree = (signal) => {
				try {
					process.kill(-child.pid, signal);
				} catch {
					/* the group is already gone */
				}
			};
			if (child.exitCode !== null || child.signalCode !== null) {
				killTree("SIGKILL");
				resolve();
				return;
			}
			child.once("exit", resolve);
			killTree("SIGTERM");
			setTimeout(() => {
				killTree("SIGKILL");
				resolve();
			}, 5000);
		});

	const rows = [];
	const report = {
		head: execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: ROOT,
			encoding: "utf8",
		}).trim(),
		sizes: WINDOW_SIZES,
		states: rows,
	};
	let renderer;
	let mainProcess;
	try {
		// ---- attach ---------------------------------------------------------
		const rendererTarget = await waitFor("the renderer target", async () => {
			const list = await (
				await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)
			).json();
			return list.find(
				(target) =>
					target.type === "page" && target.url.includes("/renderer/index.html"),
			);
		});
		renderer = await connect(rendererTarget.webSocketDebuggerUrl);
		const mainTarget = await waitFor("the main inspector", async () => {
			const list = await (
				await fetch(`http://127.0.0.1:${inspectPort}/json/list`)
			).json();
			return list[0];
		});
		mainProcess = await connect(mainTarget.webSocketDebuggerUrl);
		/** `process.mainModule.require`: a bare `require` is not defined in the
		 * inspector's context (measured in `browser-native-determination.mjs`). */
		const inMain = (body) =>
			mainProcess.evaluate(
				`(() => { const E = process.mainModule.require("electron"); const win = E.BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("/renderer/index.html")); ${body} })()`,
			);

		// Onboarding would cover the app with a dialog: say it is done, as the
		// asks producer does, and reload once.
		await renderer.send("Page.enable");
		await renderer.send("Page.addScriptToEvaluateOnNewDocument", {
			source:
				'localStorage.setItem("onboarding-storage",JSON.stringify({state:{isModalComplete:true,isTourComplete:true,currentStep:"create_agent"},version:0}));',
		});
		await renderer.send("Page.reload", { ignoreCache: false });
		await waitFor(
			"the renderer's browser bridge and the fixture's sessions",
			() =>
				renderer.evaluate(
					`typeof window.api?.browser?.state === "function" && document.querySelectorAll('[data-tour-tag="chat-session-row"]').length >= 1`,
				),
		);
		const windowFacts = JSON.parse(
			await inMain(
				"return JSON.stringify({ visible: win.isVisible(), focused: win.isFocused(), minimum: win.getMinimumSize() });",
			),
		);
		check(
			"the app's window is never shown and never focused",
			windowFacts.visible === false && windowFacts.focused === false,
			JSON.stringify(windowFacts),
		);

		// ---- an agent tab, opened the way an agent opens one -----------------
		const hostState = await waitFor("the browser host's state file", () => {
			const path = join(DIRS.config, "run", "ui-browser", "host.json");
			if (!existsSync(path)) return null;
			const parsed = JSON.parse(readFileSync(path, "utf8"));
			return parsed.port ? parsed : null;
		});
		const requester = `session:${ASK_SESSION_IDS[0]}`;
		const rpc = async (method, params) => {
			const response = await fetch(`http://127.0.0.1:${hostState.port}/rpc`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Bridge-Key": hostState.session_key,
				},
				body: JSON.stringify({ id: `drag-${method}`, method, params }),
			});
			const json = await response.json();
			if (!json.ok) throw new Error(`${method}: ${JSON.stringify(json)}`);
			return json.result;
		};
		const access = await rpc("request_access", { url: site.origin, requester });
		if (access.state !== "allowed") {
			await renderer.evaluate(
				`window.api.browser.state().then((s) => window.api.browser.respondToConsent(s.pendingConsent.find((c) => c.origin === ${JSON.stringify(site.origin)}).entryId, "site")).then(() => true)`,
			);
		}
		const opened = await rpc("open", {
			url: `${site.origin}/body-drag`,
			requester,
		});
		await rpc("goto", { tab: opened.tab, url: `${site.origin}/body-drag` });
		const tabId = await waitFor("the agent tab in the projection", async () => {
			const state = JSON.parse(
				await renderer.evaluate(
					"window.api.browser.state().then((s) => JSON.stringify(s.tabs))",
				),
			);
			return state.find(
				(tab) => tab.owner === "agent" && tab.url.endsWith("/body-drag"),
			)?.tabId;
		});
		console.log(
			`agent tab ${opened.tab} (tabId ${tabId}) -> ${site.origin}/body-drag`,
		);
		// A second conversation's tab, for the pane with NO ask waiting: the
		// fixture's second session holds none. A grant is per conversation, so
		// it is asked for again.
		const quietRequester = `session:${ASK_SESSION_IDS[1]}`;
		const quietAccess = await rpc("request_access", {
			url: site.origin,
			requester: quietRequester,
		});
		if (quietAccess.state !== "allowed") {
			await renderer.evaluate(
				`window.api.browser.state().then((s) => window.api.browser.respondToConsent(s.pendingConsent.find((c) => c.origin === ${JSON.stringify(site.origin)}).entryId, "site")).then(() => true)`,
			);
		}
		const quiet = await rpc("open", {
			url: `${site.origin}/plain`,
			requester: quietRequester,
		});
		await rpc("goto", { tab: quiet.tab, url: `${site.origin}/plain` });
		const quietTabId = await waitFor("the second agent tab", async () => {
			const state = JSON.parse(
				await renderer.evaluate(
					"window.api.browser.state().then((s) => JSON.stringify(s.tabs))",
				),
			);
			return state.find(
				(tab) => tab.owner === "agent" && tab.url.endsWith("/plain"),
			)?.tabId;
		});

		// ---- the reads ------------------------------------------------------
		const p2 = async (withoutMarker) =>
			renderer.evaluate(
				`${DRAG_REGION_PROBE_SOURCE}(${JSON.stringify(CONTENT)}, ${withoutMarker ? JSON.stringify(NO_DRAG_MARKER) : "null"})`,
			);
		/** Every rect the shell reports as `drag`, for the table: what the
		 * window's own drag surface IS in this state, wherever it lies. */
		const shellDragRects = () =>
			renderer.evaluate(`(() => [...document.querySelectorAll("*")]
				.filter((e) => getComputedStyle(e).webkitAppRegion === "drag" && getComputedStyle(e).display !== "inline" && !e.ownerSVGElement)
				.map((e) => { const r = e.getBoundingClientRect(); return { el: e.tagName.toLowerCase() + [...e.attributes].filter((a) => a.name.startsWith("data-titlebar") || a.name.startsWith("data-browser") || a.name === "data-tour-tag").map((a) => "[" + a.name + (a.value ? '="' + a.value + '"' : "") + "]").join(""), rect: [r.x, r.y, r.width, r.height].map(Math.round) }; })
				.filter((entry) => entry.rect[2] > 0 && entry.rect[3] > 0))()`);
		const contentRect = () =>
			renderer.evaluate(
				`(() => { const e = document.querySelector(${JSON.stringify(CONTENT)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height), marker: e.hasAttribute(${JSON.stringify(NO_DRAG_MARKER)}), suppressedBy: e.dataset.suppressedBy ?? null }; })()`,
			);
		const tabView = async () =>
			JSON.parse(
				await inMain(
					`const view = win.contentView.children.find((v) => v.webContents && v.webContents.getURL().startsWith(${JSON.stringify(site.origin)})); return JSON.stringify(view ? { attached: true, visible: view.getVisible(), bounds: view.getBounds(), id: view.webContents.id } : { attached: false });`,
				),
			);
		const sameRect = (a, b) =>
			a && b && ["x", "y", "width", "height"].every((key) => a[key] === b[key]);

		async function measure(size, where, detail) {
			// The presented view follows the content rect by one IPC and a layout
			// pass; wait for them to agree rather than sleeping.
			let rect;
			let view;
			await waitFor(
				`${where} (${detail}): the view on the content rect`,
				async () => {
					rect = await contentRect();
					view = await tabView();
					return (
						rect &&
						rect.width > 0 &&
						!rect.suppressedBy &&
						view.attached &&
						view.visible &&
						sameRect(rect, view.bounds)
					);
				},
				20_000,
			).catch(() => {});
			const shipped = await p2(false);
			const unmarked = await p2(true);
			const row = {
				size: `${size[0]}x${size[1]}`,
				where,
				detail,
				contentRect: rect,
				view,
				marker: rect?.marker ?? false,
				dragAreaShipped: shipped.dragArea,
				dragAreaWithoutMarker: unmarked.dragArea,
				claimsWithoutMarker: unmarked.claims,
				unmeasuredPseudoBoxes: shipped.unmeasuredPseudoBoxes,
				shellDragRects: await shellDragRects(),
			};
			rows.push(row);
			const label = `${row.size} ${where}, ${detail}`;
			check(
				`P3 ${label}: the tab's view is attached, visible and on the content rect`,
				Boolean(
					rect && view.attached && view.visible && sameRect(rect, view.bounds),
				),
				`content ${JSON.stringify(rect)} view ${JSON.stringify(view)}`,
			);
			check(
				`P2 ${label}: no shell drag region inside the page rect`,
				shipped.dragArea === 0 && row.marker === true,
				`shipped ${shipped.dragArea} px² of ${shipped.clipArea}; without the marker ${unmarked.dragArea} px²${
					unmarked.claims?.length
						? ` held by ${unmarked.claims.map((c) => `${c.element} ${JSON.stringify(c.rect)}`).join(", ")}`
						: ""
				}`,
			);
			return row;
		}

		const navigate = async (hash) => {
			await renderer.evaluate(`location.hash = ${JSON.stringify(hash)}; true`);
			await waitFor(`route ${hash}`, () =>
				renderer.evaluate(`location.hash.startsWith(${JSON.stringify(hash)})`),
			);
		};
		const sidebarButton = "[data-desktop-navigation] button";
		const sidebarWidth = () =>
			renderer.evaluate(
				`parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--workspace-sidebar-w")) || (document.querySelector("[data-workspace-sidebar], aside, nav")?.getBoundingClientRect().width ?? 0)`,
			);
		/** Press the app's own sidebar toggle and wait for the layout to move. */
		const toggleSidebar = async () => {
			const before = await contentRect();
			await renderer.evaluate(
				`document.querySelector(${JSON.stringify(sidebarButton)}).click(); true`,
			);
			await waitFor(
				"the sidebar toggle to move the content rect",
				async () => {
					const after = await contentRect();
					return after && before && after.x !== before.x;
				},
				10_000,
			).catch(() => {});
			await pause(400);
		};
		const activateAgentTab = (id = tabId) =>
			renderer.evaluate(
				`window.api.browser.activateTab(${id}, true).then(() => true)`,
			);
		const openConversation = async (index) => {
			await navigate("#/chat");
			await waitFor("the fixture's session row", () =>
				renderer.evaluate(
					`(() => { const row = [...document.querySelectorAll('[data-tour-tag="chat-session-row"]')].find((e) => e.textContent.includes("Synthetic CI session ${index + 1}")); if (!row) return false; (row.matches("button,a") ? row : row.querySelector("button,a") ?? row).click(); return true; })()`,
				),
			);
			await waitFor("the conversation", () =>
				renderer.evaluate(
					`location.hash.includes(${JSON.stringify(ASK_SESSION_IDS[index])})`,
				),
			);
		};
		const openBrowserPane = async () => {
			if (await contentRect()) return;
			await waitFor("the browser pane trigger", () =>
				renderer.evaluate(
					`(() => { const b = document.querySelector('[data-tour-tag="browser-pane-trigger"]'); if (!b) return false; b.click(); return true; })()`,
				),
			);
			await waitFor("the pane's content element", contentRect);
		};
		const askBadge = () =>
			renderer.evaluate(
				`Boolean(document.querySelector('[data-tour-tag="ask-pane-badge"]'))`,
			);
		const askOpen = () =>
			renderer.evaluate(
				`Boolean(document.querySelector('[data-tour-tag="close-asks-button"]'))`,
			);

		for (const size of WINDOW_SIZES) {
			await inMain(
				`win.setSize(${size[0]}, ${size[1]}); return JSON.stringify(win.getSize());`,
			);
			await waitFor(`window ${size.join("x")}`, () =>
				renderer.evaluate(
					`innerWidth === ${size[0]} && innerHeight === ${size[1]}`,
				),
			);

			// -- the Browser route: tabs in the titlebar (#2228) --------------
			await navigate("#/browser");
			await waitFor("the route's content element", contentRect);
			await activateAgentTab();
			const routeExpanded = await measure(
				size,
				"Browser route",
				"sidebar expanded",
			);
			if (size === WINDOW_SIZES[0]) {
				// THE READ HAS BITE, AND THE MARKER DOES WHAT IT IS THERE FOR. A
				// shell drag surface is put over the page rect for one read each
				// way: laid out BEFORE the content element (where every real one
				// is - the lane, the headers) the marker subtracts it and its
				// absence does not; laid out AFTER, nothing subtracts it, which is
				// the one arrangement the rule in AGENTS.md forbids.
				const planted = async (position) => {
					await renderer.evaluate(
						`(() => { const r = document.querySelector(${JSON.stringify(CONTENT)}).getBoundingClientRect(); const e = document.createElement("div"); e.id = "drag-proof-plant"; e.setAttribute("data-titlebar-drag", ""); e.style.cssText = "position:fixed;pointer-events:none;left:" + r.x + "px;top:" + r.y + "px;width:" + r.width + "px;height:" + r.height + "px"; document.body.${position}(e); return true; })()`,
					);
					const reads = { shipped: await p2(false), unmarked: await p2(true) };
					await renderer.evaluate(
						`document.getElementById("drag-proof-plant").remove(); true`,
					);
					return reads;
				};
				const before = await planted("prepend");
				const after = await planted("append");
				report.negativeControl = {
					before: [before.shipped.dragArea, before.unmarked.dragArea],
					after: [after.shipped.dragArea, after.unmarked.dragArea],
					clipArea: before.shipped.clipArea,
				};
				check(
					"negative control: a planted shell drag rect over the page rect is seen, and the marker subtracts it",
					before.unmarked.dragArea === before.unmarked.clipArea &&
						before.shipped.dragArea === 0 &&
						after.shipped.dragArea === after.shipped.clipArea,
					`laid out before the content element: ${before.shipped.dragArea} px² shipped, ${before.unmarked.dragArea} without the marker; ` +
						`laid out after it: ${after.shipped.dragArea} px² shipped (of ${after.shipped.clipArea})`,
				);
			}
			await toggleSidebar();
			const routeCollapsed = await measure(
				size,
				"Browser route",
				"sidebar collapsed",
			);
			check(
				`${size.join("x")} Browser route: collapsing the sidebar moved the page rect`,
				routeExpanded.contentRect?.x !== routeCollapsed.contentRect?.x,
				`x ${routeExpanded.contentRect?.x} -> ${routeCollapsed.contentRect?.x}`,
			);
			await toggleSidebar();

			// -- the conversation's browser pane, an ask waiting ---------------
			await openConversation(0);
			// The route's own content element is still mounted for a moment after
			// the hash changes, and the drawer opens on the conversation's own
			// schedule: wait for the drawer rather than for a fixed time.
			await waitFor("the asks drawer", askOpen, 6_000).catch(() => {});
			if (!(await askOpen())) {
				// A conversation re-opens the pane it last showed: the second
				// window size finds the browser pane, so the drawer is asked for.
				await renderer.evaluate(
					`document.querySelector('[data-tour-tag="ask-pane-trigger"]')?.click(); true`,
				);
				await waitFor("the asks drawer", askOpen, 10_000).catch(() => {});
			}
			await waitFor(
				"the content element to unmount",
				async () => (await contentRect()) === null,
				10_000,
			).catch(() => {});
			// THE ASKS DRAWER AND THE BROWSER PANE ARE ONE SLOT. With the drawer
			// open there is no page rect at all - and the tab's view must not be
			// in the window, or the page would sit under a card that hides it.
			const drawerOpen = await askOpen();
			const underDrawer = { rect: await contentRect(), view: await tabView() };
			check(
				`${size.join("x")} conversation, asks drawer open: no page rect, and the tab's view is not in the window`,
				drawerOpen && underDrawer.rect === null && !underDrawer.view.attached,
				`drawer open: ${drawerOpen}; content element: ${JSON.stringify(underDrawer.rect)}; view: ${JSON.stringify(underDrawer.view)}`,
			);
			await openBrowserPane();
			await activateAgentTab();
			const waiting = await askBadge();
			check(
				`${size.join("x")} conversation: opening the pane closed the drawer, and the ask is still waiting`,
				!(await askOpen()) && waiting,
				`drawer open: ${await askOpen()}; ask badge: ${waiting}`,
			);
			await measure(size, "conversation pane", "ask waiting, sidebar expanded");
			await toggleSidebar();
			await measure(
				size,
				"conversation pane",
				"ask waiting, sidebar collapsed",
			);
			await toggleSidebar();

			// -- and a conversation with no ask at all ------------------------
			await openConversation(1);
			await waitFor(
				"the first conversation's pane to go",
				async () => {
					const view = await tabView();
					return !view.attached || !(await contentRect());
				},
				4_000,
			).catch(() => {});
			await pause(600);
			await openBrowserPane();
			await activateAgentTab(quietTabId);
			check(
				`${size.join("x")} second conversation: no ask is waiting`,
				!(await askBadge()) && !(await askOpen()),
				`drawer open: ${await askOpen()}; ask badge: ${await askBadge()}`,
			);
			await measure(size, "conversation pane", "no ask, sidebar expanded");
		}
		void sidebarWidth;

		// ---- P1: the page's own declaration, on the app's real tab view ------
		const pageRegion = JSON.parse(
			await inMain(
				`const contents = E.webContents.getAllWebContents().find((c) => c.getURL().endsWith("/body-drag")); return contents.executeJavaScript(${JSON.stringify(`(() => { const r = ${DRAG_REGION_PROBE_SOURCE}(null, null); r.body = getComputedStyle(document.body).webkitAppRegion; r.root = getComputedStyle(document.documentElement).webkitAppRegion; r.declared = [...document.styleSheets].some((s) => [...s.cssRules].some((rule) => rule.cssText.includes("app-region"))); return JSON.stringify(r); })()`)});`,
			),
		);
		report.pageRegion = pageRegion;
		check(
			"P1: a tab page that declares `body { app-region: drag }` claims nothing in the app, and reports",
			pageRegion.declared === true &&
				pageRegion.body === "none" &&
				pageRegion.dragArea === 0 &&
				pageRegion.dragRects === 0 &&
				// The root's one `no-drag` rect is what makes the document REPORT,
				// so the region Electron holds for the tab is overwritten with an
				// empty one (`browser-page-drag-regions-electron.test.mjs` reads
				// that from Electron's own log; this app run cannot - the region
				// debugger spins the main process when a view is detached, which
				// is how this app presents and hides tabs).
				pageRegion.noDragRects === 1 &&
				pageRegion.root === "no-drag",
			`declared in the page's sheet: ${pageRegion.declared}; computed on body: ${pageRegion.body}, on the root: ${pageRegion.root}; ` +
				`draggable ${pageRegion.dragArea} px² of ${pageRegion.clipArea}; rects reported: ${pageRegion.dragRects} drag, ${pageRegion.noDragRects} no-drag`,
		);

		// ---- a person's press, injected: delivery, not the OS leg ------------
		const clicks = await inMain(
			`const contents = E.webContents.getAllWebContents().find((c) => c.getURL().endsWith("/body-drag"));
			return (async () => {
				let clicks = 0;
				for (let attempt = 0; attempt < 20 && clicks === 0; attempt++) {
					for (const type of ["mouseMove", "mouseDown", "mouseUp"])
						contents.sendInputEvent({ type, x: 120, y: 70, button: "left", clickCount: 1 });
					await new Promise((resolve) => setTimeout(resolve, 150));
					clicks = await contents.executeJavaScript("window.__clicks");
				}
				return clicks;
			})();`,
		);
		report.injectedClicks = clicks;
		check(
			"an injected press reaches the page's button (delivery only - it enters below the window's hit test)",
			clicks > 0,
			`button click count: ${clicks}`,
		);

		// ---- a document that arrives with no commit (review round 1) ---------
		// A `javascript:` URL returning markup replaces the Document and fires
		// no `did-navigate`; the tab must treat it all the same.
		const viaJavascriptUrl = JSON.parse(
			await inMain(
				`const contents = E.webContents.getAllWebContents().find((c) => c.getURL().endsWith("/body-drag"));
				return (async () => {
					const events = [];
					for (const name of ["did-navigate", "dom-ready"]) contents.on(name, () => events.push(name));
					await contents.executeJavaScript(${JSON.stringify(`location.href = ${JSON.stringify("javascript:'<!doctype html><html><head><title>js url</title><style>html,body{margin:0;height:100%}body{-webkit-app-region:drag}</style></head><body><p>from a javascript: URL</p></body></html>'")}; 0`)});
					let seen = null;
					for (let attempt = 0; attempt < 30; attempt++) {
						await new Promise((resolve) => setTimeout(resolve, 150));
						seen = await contents.executeJavaScript('({ text: document.body.textContent, body: getComputedStyle(document.body).webkitAppRegion, root: getComputedStyle(document.documentElement).webkitAppRegion })');
						if (seen.text === "from a javascript: URL" && seen.body === "none") break;
					}
					return JSON.stringify({ events, ...seen });
				})();`,
			),
		);
		report.javascriptUrl = viaJavascriptUrl;
		check(
			"a `javascript:` URL document, which commits nothing, claims nothing either",
			viaJavascriptUrl.text === "from a javascript: URL" &&
				!viaJavascriptUrl.events.includes("did-navigate") &&
				viaJavascriptUrl.body === "none" &&
				viaJavascriptUrl.root === "no-drag",
			`events: ${JSON.stringify(viaJavascriptUrl.events)}; computed on body: ${viaJavascriptUrl.body}, on the root: ${viaJavascriptUrl.root}`,
		);
	} finally {
		renderer?.close();
		mainProcess?.close();
		await stop();
		await fixture.close();
		await site.close();
		writeFileSync(join(SCRATCH, "app.log"), appLog.join(""));
		if (jsonPath) writeFileSync(jsonPath, JSON.stringify(report, null, 1));
	}

	// ---- the table ----------------------------------------------------------
	console.log(
		"\n| window | state | page rect | drag px² shipped | drag px² without the marker | view = rect |",
	);
	console.log("| --- | --- | --- | --- | --- | --- |");
	for (const row of rows) {
		const rect = row.contentRect;
		console.log(
			`| ${row.size} | ${row.where}, ${row.detail} | ${rect ? `${rect.x},${rect.y} ${rect.width}x${rect.height}` : "-"} | ${row.dragAreaShipped} | ${row.dragAreaWithoutMarker} | ${row.view?.attached && row.view.visible && rect && ["x", "y", "width", "height"].every((key) => rect[key] === row.view.bounds[key]) ? "yes" : "NO"} |`,
		);
	}
	console.log(
		`\n${failures === 0 ? "PASS" : "FAIL"}: ${failures} failed check(s)`,
	);
	if (keep) console.log(`scratch kept at ${SCRATCH}`);
	else rmSync(SCRATCH, { recursive: true, force: true });
	process.exitCode = failures === 0 ? 0 : 1;
}

if (isEntryPoint(import.meta.url)) {
	main().catch((error) => {
		console.error(error);
		process.exit(1);
	});
}
