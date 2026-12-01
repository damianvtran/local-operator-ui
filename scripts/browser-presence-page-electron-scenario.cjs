/**
 * The scenario `browser-presence-page-electron.test.mjs` runs inside the real
 * Electron binary: the shipped presence page program, in a real page.
 *
 * No window is ever shown: one `BrowserWindow({ show: false, focusable: false })`
 * in its own user-data-dir, no Dock tile. Everything it learns is written as one
 * JSON file for the test to assert on; this file asserts nothing itself, so a
 * failed expectation reads as a test failure rather than as a crashed scenario.
 */
const { app, BrowserWindow } = require("electron");
const http = require("node:http");
const fs = require("node:fs");

const { dialog } = require("electron");

app.dock?.hide();

const OUT = process.env.PP_OUT;
// AN UNCAUGHT ERROR IN ELECTRON'S MAIN PROCESS OPENS A NATIVE DIALOG, on the
// screen of whoever is at the machine, and then waits for them. A scenario must
// never do that: the box is disabled, and anything uncaught is written to the
// result file and ends the process.
dialog.showErrorBox = () => {};
const fail = (error) => {
	try {
		fs.writeFileSync(
			OUT,
			JSON.stringify({ errors: [String(error?.stack || error)] }),
		);
	} finally {
		app.exit(1);
	}
};
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);

const {
	PRESENCE_PAGE_SOURCE,
	PRESENCE_PAGE_CONFIG,
	PresenceController,
	HumanArbiter,
	presenceTexts,
} = require(process.env.PP_BUNDLE);
const INTENT = "SECRET-INTENT-9f2c open the billing page";

const CSP = "default-src 'none'; style-src 'none'";
const HOSTILE_STYLE =
	"html{font-size:62.5%;letter-spacing:.2em;text-transform:uppercase;direction:rtl}" +
	"body{margin:0;background:#fff;min-height:3000px}" +
	"header{position:sticky;top:0;height:60px;background:#0b0c0f;color:#fff}";

const page = (title, style, body) =>
	`<!doctype html><html><head><title>${title}</title>${style ? `<style>${style}</style>` : ""}</head><body>${body}</body></html>`;

const server = http.createServer((request, response) => {
	const url = new URL(request.url, "http://127.0.0.1");
	const send = (html, headers = {}) => {
		response.writeHead(200, { "content-type": "text/html", ...headers });
		response.end(html);
	};
	if (url.pathname === "/csp")
		return send(page("csp", "", "<h1>Strict page</h1><p>Body text.</p>"), {
			"content-security-policy": CSP,
		});
	if (url.pathname === "/hostile")
		return send(
			page("hostile", HOSTILE_STYLE, "<header>dark header</header><p>x</p>"),
		);
	if (url.pathname === "/solid")
		return send(
			page(
				"solid",
				`html,body{margin:0;height:100%;background:#${url.searchParams.get("bg")}}`,
				"",
			),
		);
	if (url.pathname === "/frame-host")
		return send(
			page(
				"frame host",
				"body{margin:0}iframe{position:absolute;left:137px;top:211px;width:300px;height:120px;border:0}",
				'<iframe id="f" src="/frame"></iframe>',
			),
		);
	if (url.pathname === "/frame")
		return send(
			page(
				"frame",
				"body{margin:0}button{position:absolute;left:40px;top:30px;width:100px;height:40px}",
				'<button id="b">in frame</button>',
			),
		);
	response.writeHead(404);
	response.end();
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** One line per section on stderr, so a scenario that stalls says where. */
const step = (name) => process.stderr.write(`[presence-scenario] ${name}\n`);

const BASE = {
	active: true,
	leaving: false,
	fadeMs: 240,
	x: 70,
	y: 60,
	glyph: "dots",
	clickSeq: 0,
	moveMs: 0,
	raiseSeq: 1,
	scrollDirection: "down",
	executing: true,
	waiting: false,
	elapsedMs: 0,
	zoom: 1,
	hidden: false,
	locale: "en",
	intent: "",
	label: "Thinking\u2026",
	labelId: "thinking",
	thinking: "Thinking\u2026",
	thinkingElapsed: [{ t: "Thinking \u00b7 " }, { v: "duration" }],
	workingElapsed: [{ t: "Working \u00b7 " }, { v: "duration" }],
	intentElapsed: [{ v: "intent" }, { t: " \u00b7 " }, { v: "duration" }],
};

/** What page script can learn about the overlay, asked from the MAIN world. */
const MAIN_WORLD_PROBE = `(() => {
  const needle = ${JSON.stringify("SECRET-INTENT")};
  const label = "Clicking";
  const html = document.documentElement;
  const hosts = [...html.children].filter((e) => e.tagName === "DIV");
  const host = hosts[hosts.length - 1] || null;
  let serialized = "";
  try { serialized = html.getHTML({ serializableShadowRoots: true }); } catch (e) { serialized = "threw"; }
  const found = (text) => { try { const hit = window.find(text); const selected = String(getSelection()); getSelection().removeAllRanges(); return { hit, selected }; } catch (e) { return { hit: "threw", selected: "" }; } };
  const selectAll = (() => { try { document.execCommand("selectAll"); const text = String(getSelection()); getSelection().removeAllRanges(); return text; } catch (e) { return "threw"; } })();
  return {
    hostCount: hosts.length,
    hostAttributes: host ? host.getAttributeNames().sort() : [],
    hostChildren: host ? host.childNodes.length : -1,
    shadowRoot: host ? String(host.shadowRoot) : "no host",
    innerText: html.innerText.includes(needle),
    textContent: html.textContent.includes(needle),
    outerHTML: html.outerHTML.includes(needle),
    getHTML: serialized.includes(needle),
    findIntent: found(needle),
    findLabel: found(label),
    selectAll: selectAll.includes(needle) || selectAll.includes(label),
    isolatedGlobal: typeof globalThis.__lopPresence,
    hitAtPointer: (() => { const e = document.elementFromPoint(360, 220); return e ? e.tagName : null; })(),
  };
})()`;

app.whenReady().then(async () => {
	const out = { errors: [] };
	try {
		step("ready");
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const origin = `http://127.0.0.1:${server.address().port}`;
		const win = new BrowserWindow({
			show: false,
			focusable: false,
			width: 800,
			height: 600,
			useContentSize: true,
			webPreferences: { sandbox: true, contextIsolation: true },
		});
		const contents = win.webContents;
		const violations = [];
		contents.on("console-message", (event) => {
			const message = String(event.message ?? "");
			if (/Content Security Policy|Refused to/i.test(message))
				violations.push(message.slice(0, 160));
		});
		const send = (method, params) =>
			contents.debugger.sendCommand(method, params ?? {});
		const isolated = (code) =>
			contents.executeJavaScriptInIsolatedWorld(999, [{ code }]);
		const main = (code) => contents.executeJavaScript(code);
		// The same two-step the host uses: apply when installed, else install.
		const apply = async (patch) => {
			const data = JSON.stringify({ ...BASE, ...patch });
			const answer = await isolated(
				`(globalThis.__lopPresence ? globalThis.__lopPresence.apply(${data}) : "install")`,
			);
			if (answer !== "install") return answer;
			return isolated(
				`(${PRESENCE_PAGE_SOURCE})(${JSON.stringify(PRESENCE_PAGE_CONFIG)}).apply(${data})`,
			);
		};
		const measure = () => isolated("globalThis.__lopPresence.measure()");
		const load = async (path) => {
			await contents.loadURL(`${origin}${path}`);
			contents.setZoomFactor(contents.getZoomFactor());
		};
		const capture = async () => (await contents.capturePage()).toPNG();

		// ---- S1: CSP, isolation, and what page script can read -----------------
		step("S1: CSP, isolation, and what page script can read");
		await load("/csp");
		contents.setZoomFactor(1);
		// Attached only once a document exists: a command sent to a view that
		// has never loaded one is not answered.
		contents.debugger.attach("1.3");
		await send("DOM.enable");
		step("attached");
		const baseline = await capture();
		// Count every mutation page script could observe, from before the install.
		await main(
			`(() => { window.__seen = []; new MutationObserver((records) => { for (const r of records) window.__seen.push(r.type + ":" + (r.target.nodeName || "")); }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); })()`,
		);
		out.install = await apply({
			glyph: "arrow",
			x: 360,
			y: 220,
			intent: INTENT,
			labelId: "intent",
		});
		await wait(400);
		out.mutationsAtInstall = await main("window.__seen.slice()");
		out.styles = await measure();
		// Many more pushes: move, burst, glyph, label, hide, show.
		await apply({
			glyph: "arrow",
			x: 200,
			y: 150,
			clickSeq: 1,
			intent: INTENT,
			labelId: "intent",
		});
		await apply({
			glyph: "keys",
			x: 200,
			y: 150,
			clickSeq: 1,
			label: "Clicking",
			labelId: "clicking",
		});
		await apply({
			glyph: "keys",
			x: 200,
			y: 150,
			clickSeq: 1,
			hidden: true,
			label: "Clicking",
			labelId: "clicking",
		});
		out.hiddenState = (await measure()).hidden;
		out.hiddenEqualsBaseline = Buffer.compare(baseline, await capture()) === 0;
		await apply({
			glyph: "arrow",
			x: 360,
			y: 220,
			clickSeq: 1,
			label: "Clicking",
			labelId: "clicking",
		});
		await wait(300);
		out.shownDiffersFromBaseline =
			Buffer.compare(baseline, await capture()) !== 0;
		out.mutationsAfterPushes = await main("window.__seen.slice()");
		out.probeLabel = await main(MAIN_WORLD_PROBE);
		await apply({
			glyph: "arrow",
			x: 360,
			y: 220,
			clickSeq: 1,
			intent: INTENT,
			labelId: "intent",
		});
		await wait(200);
		out.probeIntent = await main(MAIN_WORLD_PROBE);
		out.cspViolations = violations.slice();

		// ---- self-healing, and giving up on a page that polices its DOM --------
		const removeHost = `(() => { const h = [...document.documentElement.children].filter((e) => e.tagName === "DIV").pop(); if (h) h.remove(); return Boolean(h); })()`;
		out.heal = { removed: await main(removeHost) };
		out.heal.afterOneRemoval = await apply({
			glyph: "arrow",
			x: 360,
			y: 220,
			clickSeq: 1,
		});
		out.heal.attached = (await measure()).attached;
		await main(removeHost);
		out.heal.afterSecondRemoval = await apply({
			glyph: "arrow",
			x: 360,
			y: 220,
			clickSeq: 1,
		});
		await main(removeHost);
		out.heal.afterThirdRemoval = await apply({
			glyph: "arrow",
			x: 360,
			y: 220,
			clickSeq: 1,
		});
		out.heal.hostCountAtEnd = await main(
			`[...document.documentElement.children].filter((e) => e.tagName === "DIV").length`,
		);

		// ---- geometry: hotspot on the point, pill inside the viewport ----------
		step("geometry: hotspot on the point, pill inside the viewport");
		out.geometry = [];
		for (const [width, height] of [
			[320, 480],
			[800, 600],
			[1280, 800],
		]) {
			win.setContentSize(width, height);
			await load("/hostile");
			await wait(150);
			const viewport = await isolated("({ w: innerWidth, h: innerHeight })");
			for (const [x, y] of [
				[8, 8],
				[viewport.w - 8, 8],
				[8, viewport.h - 8],
				[viewport.w - 8, viewport.h - 8],
			]) {
				for (const glyph of ["arrow", "keys"]) {
					await apply({
						glyph,
						x,
						y,
						intent:
							"Open the billing settings page and find the invoice download link",
						labelId: "intent",
						elapsedMs: 12_000,
					});
					await wait(450);
					const m = await measure();
					out.geometry.push({
						size: `${width}x${height}`,
						viewport,
						target: [x, y],
						glyph,
						hotspot: m.hotspot,
						pill: m.pill,
						pillText: m.pillText,
						side: m.side,
						v: m.v,
						fontSize: m.pillFontSize,
						letterSpacing: m.pillLetterSpacing,
						textTransform: m.pillTextTransform,
						direction: m.pillDirection,
					});
				}
			}
		}
		win.setContentSize(800, 600);

		// ---- the dark header over a light body ---------------------------------
		step("the dark header over a light body");
		await load("/hostile");
		await apply({ glyph: "arrow", x: 400, y: 30 });
		await wait(200);
		out.header = { over: (await measure()).scheme };
		await apply({ glyph: "arrow", x: 400, y: 300 });
		await wait(200);
		out.header.below = (await measure()).scheme;

		// ---- colour on the four solid grounds ----------------------------------
		step("colour on the four solid grounds");
		out.solids = [];
		for (const bg of ["ffffff", "7c7c7c", "7b7b7b", "0b0c0f"]) {
			await load(`/solid?bg=${bg}`);
			await apply({
				glyph: "arrow",
				x: 400,
				y: 300,
				label: "Clicking",
				labelId: "clicking",
			});
			await wait(250);
			const m = await measure();
			out.solids.push({
				bg,
				scheme: m.scheme,
				fill: m.fill,
				burst: m.burst,
				pillBackground: m.pillBackground,
				pillColor: m.pillColor,
			});
		}

		// ---- liveness: one loop family at a time; the burst's life -------------
		step("liveness and the burst");
		await load("/solid?bg=ffffff");
		out.liveness = {};
		for (const glyph of ["dots", "keys", "scroll", "arrow"]) {
			await apply({
				glyph,
				x: 400,
				y: 300,
				label: "Clicking",
				labelId: "clicking",
			});
			await wait(900);
			out.liveness[glyph] = (await measure()).running
				.filter((a) => a.infinite)
				.map((a) => a.target);
		}
		await apply({ glyph: "arrow", x: 400, y: 300, clickSeq: 20 });
		await wait(120);
		out.burst = { during: (await measure()).bursts };
		await apply({ glyph: "arrow", x: 400, y: 300, clickSeq: 21 });
		await wait(120);
		out.burst.replaced = (await measure()).bursts;
		await wait(PRESENCE_PAGE_CONFIG.burstTotalMs);
		out.burst.after = (await measure()).bursts;
		// Off the page: no glyph, so no loop keeps running under nothing.
		await apply({ active: false, glyph: "dots", x: 400, y: 300, clickSeq: 21 });
		// A window that is never shown produces a frame only when asked for one,
		// and the animation timeline advances on frames: the first capture starts
		// the fade on the timeline, the second samples it after its 240 ms.
		await capture();
		await wait(400);
		await capture();
		await wait(50);
		const off = await measure();
		out.off = {
			opacity: off.opacity,
			infinite: off.running.filter((a) => a.infinite).length,
			state: off.state,
			running: off.running,
		};

		// ---- reduced motion ----------------------------------------------------
		step("reduced motion");
		await send("Emulation.setEmulatedMedia", {
			features: [{ name: "prefers-reduced-motion", value: "reduce" }],
		});
		await load("/solid?bg=ffffff");
		out.reduced = {};
		out.reduced.answer = await apply({
			glyph: "arrow",
			x: 100,
			y: 100,
			clickSeq: 30,
		});
		await wait(50);
		await apply({ glyph: "arrow", x: 400, y: 300, moveMs: 200, clickSeq: 30 });
		out.reduced.jumped = (await measure()).hotspot;
		await apply({ glyph: "arrow", x: 400, y: 300, clickSeq: 31 });
		await wait(60);
		out.reduced.ack = await isolated(
			"(() => { const m = globalThis.__lopPresence.measure(); return { bursts: m.bursts, infinite: m.running.filter((a) => a.infinite).length }; })()",
		);
		await wait(400);
		out.reduced.afterAck = (await measure()).bursts;
		await apply({ glyph: "dots", x: 400, y: 300, clickSeq: 31 });
		await wait(100);
		out.reduced.dotsInfinite = (await measure()).running.filter(
			(a) => a.infinite,
		).length;
		await send("Emulation.setEmulatedMedia", { features: [] });

		// ---- liveness stagger: the delays the browser actually applies --------
		step("liveness stagger");
		await load("/solid?bg=ffffff");
		out.stagger = {};
		for (const glyph of ["dots", "keys"]) {
			await apply({ glyph, x: 300, y: 200 });
			await capture();
			await wait(80);
			const m = await measure();
			out.stagger[glyph] = m.delays.filter((entry) =>
				entry.target.split(" ").includes(glyph === "dots" ? "d" : "k"),
			);
		}
		// The dots -> arrow hand-off: how long each side of the cross-fade takes.
		await apply({ glyph: "arrow", x: 300, y: 200 });
		const arrowIn = (await measure()).glyphOpacity;
		await apply({ glyph: "dots", x: 300, y: 200 });
		const dotsIn = (await measure()).glyphOpacity;
		const durationOf = (list, name) =>
			list.find((entry) => entry.target.split(" ").includes(name))?.transition;
		out.glyphFade = {
			arrowIn: durationOf(arrowIn, "arrow"),
			dotsOut: durationOf(arrowIn, "dots"),
			dotsIn: durationOf(dotsIn, "dots"),
			arrowOut: durationOf(dotsIn, "arrow"),
		};

		// ---- what a page can observe of the agent's READS ---------------------
		// The real controller drives the real page here, so the count is of what
		// the host actually sends for a read and for an action - not of a state
		// this file made up.
		step("reads are not observable");
		await load("/solid?bg=ffffff");
		await main(
			`(() => { window.__toggles = []; for (const type of ["beforetoggle", "toggle"]) document.addEventListener(type, (event) => window.__toggles.push(type + ":" + event.newState), true); })()`,
		);
		const agentTab = { tabId: 1, owner: "agent", handedTo: null, nonce: "n" };
		const realClock = {
			now: () => Date.now(),
			setTimer: (fn, ms) => {
				const handle = setTimeout(fn, ms);
				return () => clearTimeout(handle);
			},
		};
		const controller = new PresenceController({
			arbiter: new HumanArbiter(realClock),
			now: realClock.now,
			setTimer: realClock.setTimer,
			rendering: () => true,
			zoomOf: () => 1,
			run: (_tab, code) => isolated(code),
			tab: () => agentTab,
			texts: presenceTexts,
			program: {
				source: PRESENCE_PAGE_SOURCE,
				config: JSON.stringify(PRESENCE_PAGE_CONFIG),
			},
			onChanged: () => {},
			debug: () => {},
		});
		const toggles = async () => {
			await wait(120);
			return main("window.__toggles.splice(0)");
		};
		const command = async (method, params) => {
			controller.begin(agentTab, method, params);
			if (method === "click") {
				await controller.moveTo(agentTab, { x: 200, y: 150 });
				controller.arrive(agentTab);
				controller.burst(agentTab);
			}
			await wait(60);
			controller.end(agentTab);
			await wait(60);
		};
		out.toggles = {};
		await command("click", { selector: "#a" });
		out.toggles.install = await toggles();
		out.toggles.topLayer = (await measure()).topLayer;
		for (let i = 0; i < 3; i += 1) await command("snapshot", {});
		out.toggles.threeSnapshots = await toggles();
		for (const method of ["read", "query", "screenshot", "styles"])
			await command(method, {});
		out.toggles.otherReads = await toggles();
		out.toggles.shownDuringReads = (await measure()).on;
		for (let i = 0; i < 3; i += 1) await command("click", { selector: "#a" });
		out.toggles.threeClicks = await toggles();
		controller.forget(agentTab.tabId);

		step("zoom");
		// ---- zoom: on-screen size is constant ----------------------------------
		out.zoom = [];
		for (const zoom of [0.5, 2]) {
			contents.setZoomFactor(zoom);
			await wait(300);
			await load("/solid?bg=ffffff");
			await apply({
				glyph: "arrow",
				x: 100,
				y: 80,
				zoom,
				label: "Clicking",
				labelId: "clicking",
			});
			await wait(500);
			const m = await measure();
			out.zoom.push({
				zoom,
				hotspot: m.hotspot,
				pillScreenHeight: m.pill.height * zoom,
				boxScreenWidth: m.box.width * zoom,
			});
		}
		contents.setZoomFactor(1);
		await wait(200);

		step("frame quads");
		// ---- S4: content quads of a node in an in-process child frame ----------
		await load("/frame-host");
		await wait(200);
		const node = await send("Runtime.evaluate", {
			expression: `document.getElementById("f").contentDocument.getElementById("b")`,
		});
		const quads = await send("DOM.getContentQuads", {
			objectId: node.result.objectId,
		});
		const q = quads.quads[0];
		out.frame = {
			centre: [
				(q[0] + q[2] + q[4] + q[6]) / 4,
				(q[1] + q[3] + q[5] + q[7]) / 4,
			],
			expected: [137 + 40 + 50, 211 + 30 + 20],
		};
	} catch (error) {
		out.errors.push(String(error?.stack || error));
	}
	fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
	server.close();
	app.exit(0);
});
