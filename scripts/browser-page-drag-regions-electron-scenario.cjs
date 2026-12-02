/**
 * The scenario `browser-page-drag-regions-electron.test.mjs` runs inside the real
 * Electron binary: pages that declare `app-region: drag`, in a view armed with
 * the SHIPPED rule and in an unarmed control view beside it.
 *
 * No window is ever shown: every `BrowserWindow` is `{ show: false, focusable:
 * false }` in the run's own user-data-dir, no Dock tile - one window for the
 * declared-region rows, one PER VIEW for the stored-region rows (`PDR_MODE=stored`,
 * see `storedRegionRun`). Each is `titleBarStyle: "hidden"` like the app's, so
 * Electron treats it as frameless and the regions are live.
 * Everything it learns is written as one JSON file for the test to assert on;
 * this file asserts nothing itself, so a failed expectation reads as a test
 * failure rather than as a crashed scenario.
 */
const { app, BrowserWindow, WebContentsView, dialog } = require("electron");
const http = require("node:http");
const fs = require("node:fs");

app.dock?.hide();

const OUT = process.env.PDR_OUT;
// An uncaught error in Electron's main process opens a native dialog on the
// screen of whoever is at the machine. A scenario must never do that.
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
	keepPageOutOfWindowDragRegions,
	PAGE_DRAG_REGION_RESET_CSS,
	PAGE_RESTYLE_SOURCE,
	DRAG_REGION_PROBE_SOURCE,
} = require(process.env.PDR_BUNDLE);
/** The host's isolated world (`actions/page.ts`), where the re-style runs. */
const ISOLATED_WORLD_ID = 999;

const NONCE = "pdr-nonce";
const page = (title, style, body, nonce = "") =>
	`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>` +
	`<style${nonce}>${style}</style></head><body>${body}</body></html>`;

/** A button that counts the clicks it receives, under whatever the page declares. */
const BUTTON =
	'<button id="b" style="position:fixed;left:100px;top:100px;width:200px;height:80px">press</button>' +
	"<script>window.__clicks=0;document.getElementById('b').addEventListener('click',()=>{window.__clicks+=1});</script>";

const PAGES = {
	// The report's shape, reduced: the whole page is one drag region.
	"/body-drag": page(
		"body drag",
		"html,body{margin:0;height:100%}p{margin:0}body{-webkit-app-region:drag}",
		`<p>text</p>${BUTTON}`,
	),
	// A header-style overlay: a fixed full-viewport child, body itself undeclared.
	"/fixed-drag": page(
		"fixed drag",
		"body{margin:0}#cover{position:fixed;inset:0;-webkit-app-region:drag}",
		`<div id="cover"></div>${BUTTON}`,
	),
	// Every way an author can outrank an ordinary rule, and the two places a
	// selector on `*` might be thought not to reach.
	"/hostile": page(
		"hostile",
		"body{margin:0}" +
			"#important{position:fixed;inset:0 50% 0 0;-webkit-app-region:drag !important}" +
			"#unprefixed{position:fixed;inset:0 0 50% 50%;app-region:drag}" +
			// Chromium 156's third spelling of the same declaration.
			"#windowdrag{position:fixed;inset:60% 60% 0 0;window-drag:move !important}" +
			'#pseudo::before{content:"";position:fixed;inset:50% 0 0 50%;-webkit-app-region:drag}',
		`<div id="important"></div><div id="unprefixed"></div><div id="windowdrag"></div><div id="pseudo"></div><div id="inline" style="position:fixed;inset:40% 40%;-webkit-app-region:drag !important"></div><div id="host"></div><script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML='<style>div{position:fixed;inset:0 0 80% 0;-webkit-app-region:drag}</style><div id=\"inner\"></div>';</script>${BUTTON}`,
	),
	// The page's own style is admitted by nonce and declares drag; nothing else is.
	"/csp": page(
		"csp",
		"html,body{margin:0;height:100%}body{-webkit-app-region:drag}",
		`<script nonce="${NONCE}">window.__violations=0;document.addEventListener('securitypolicyviolation',()=>{window.__violations+=1});</script>`,
		` nonce="${NONCE}"`,
	),
	"/frame-host": page(
		"frame host",
		"body{margin:0}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}",
		'<iframe id="f" src="/body-drag"></iframe>',
	),
	"/plain": page("plain", "body{margin:0}", `<p>plain</p>${BUTTON}`),
	"/plain2": page("plain 2", "body{margin:0}", "<p>another plain page</p>"),
	// A page that declares a region and is gone before a late sheet can land:
	// what a sign-in interstitial that redirects looks like to the tab.
	"/interstitial": page(
		"interstitial",
		"html,body{margin:0;height:100%}body{-webkit-app-region:drag}",
		"<p>redirecting</p><script>setTimeout(()=>location.replace('/plain'),400)</script>",
	),
	// THE RACE THE RE-STYLE EXISTS FOR: a shadow tree (and a closed one nested
	// in it) that declares a region and is STYLED by the page's own inline
	// script, i.e. before a sheet inserted one IPC after the commit can be
	// there. `transition: all` and the observers are what the re-style must
	// not disturb; `__early` says which side of the race this load fell on.
	"/shadow-early": page(
		"shadow early",
		"*{transition:all 1s}body{margin:0}",
		'<div id="host"></div><script>' +
			"window.__events=0;for(const type of ['transitionrun','transitionstart','transitionend','transitioncancel'])" +
			"document.addEventListener(type,()=>{window.__events+=1},true);" +
			"window.__records=0;new MutationObserver((records)=>{window.__records+=records.length})" +
			".observe(document,{subtree:true,childList:true,attributes:true,characterData:true});" +
			"const outer=document.getElementById('host').attachShadow({mode:'open'});" +
			'outer.innerHTML=\'<style>div{position:fixed;inset:0 0 80% 0;-webkit-app-region:drag}</style><div id="inner"></div><span id="nest"></span>\';' +
			"window.__closed=outer.querySelector('#nest').attachShadow({mode:'closed'});" +
			"window.__closed.innerHTML='<style>p{position:fixed;inset:80% 0 0 0;margin:0;-webkit-app-region:drag}</style><p id=\"deep\"></p>';" +
			"window.__early=getComputedStyle(outer.querySelector('#inner')).webkitAppRegion;" +
			"</script>",
	),
};

const server = http.createServer((request, response) => {
	const url = new URL(request.url, "http://127.0.0.1");
	const html = PAGES[url.pathname];
	if (!html) {
		response.writeHead(404);
		response.end();
		return;
	}
	const headers = { "content-type": "text/html" };
	if (url.pathname === "/csp")
		headers["content-security-policy"] =
			`default-src 'none'; style-src 'nonce-${NONCE}'; script-src 'nonce-${NONCE}'`;
	response.writeHead(200, headers);
	response.end(html);
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** One line per section on stderr, so a scenario that stalls says where. */
const step = (name) =>
	process.stderr.write(`[drag-regions-scenario] ${name}\n`);

const VIEWPORT = { x: 0, y: 0, width: 800, height: 600 };

/** One region update in Electron's debug log (`draggable_region_debugger.cc:150`). */
const UPDATE =
	/\[draggable-regions\] webContents (\d+): update #(\d+).*?renderer sent (\d+) region\(s\) \((\d+) drag, (\d+) no-drag\); hit-test region computed in .*?: (\d+) rect\(s\), bounds (\S+ \S+)/;

/**
 * THE REGION ELECTRON ACTUALLY HOLDS, per webContents, read from Electron's own
 * debug log (`ELECTRON_DEBUG_DRAGGABLE_REGIONS`, written to `PDR_LOG`).
 *
 * WHY A SECOND MODE. Every other row here computes the region a document
 * DECLARES, from layout. That cannot see the state review round 1 reproduced: a
 * tab whose pages all compute `none` and which is still title bar, because
 * Electron keeps the last region any document in it reported and a document
 * with no drag style reports nothing. The log is the only reader of what is
 * stored (`draggable_region_debugger.cc:150-157`: one line per update, with
 * the rect count and bounds of the hit-test region it computed).
 *
 * WHAT KEEPS IT OFF THE SCREEN. The debugger also owns an overlay widget, shown
 * only while the view's window is visible (`:231-263`); these windows are never
 * shown. ONE WINDOW PER VIEW, NEVER DETACHED: the reviewer measured the main
 * process spinning after a view was detached or hidden with the debugger on.
 *
 * A never-shown window produces no frames, and Blink reports regions from the
 * frame lifecycle, so each step forces one frame over CDP and then gives the
 * report time to cross to the browser process.
 */
async function storedRegionRun(base) {
	const LOG = process.env.PDR_LOG;
	/** Every update Electron logged for one webContents, oldest first. */
	const updates = (view) => {
		const id = String(view.webContents.id);
		const found = [];
		for (const line of fs.readFileSync(LOG, "utf8").split("\n")) {
			const match = UPDATE.exec(line);
			if (match && match[1] === id)
				found.push({
					update: Number(match[2]),
					drag: Number(match[4]),
					noDrag: Number(match[5]),
					rects: Number(match[6]),
					bounds: match[7],
				});
		}
		return found;
	};
	const make = () => {
		const win = new BrowserWindow({
			show: false,
			focusable: false,
			width: VIEWPORT.width,
			height: VIEWPORT.height,
			titleBarStyle: "hidden",
		});
		const view = new WebContentsView({
			webPreferences: {
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
			},
		});
		win.contentView.addChildView(view);
		view.setBounds(VIEWPORT);
		// Kept, so the window is not collected while its view is in use.
		view.ownerWindowForScenario = win;
		return view;
	};
	const frame = async (view) => {
		const session = view.webContents.debugger;
		if (!session.isAttached()) session.attach("1.3");
		await session.sendCommand("Page.captureScreenshot", {
			format: "png",
			captureBeyondViewport: false,
		});
	};
	/** What Electron holds for this view now: how many updates it has taken
	 * and the last one. `stored: null` is a webContents that never reported. */
	const read = async (view) => {
		await frame(view);
		await wait(350);
		await frame(view);
		await wait(150);
		const all = updates(view);
		const last = all.at(-1) ?? null;
		return {
			updates: all.length,
			stored: last && { rects: last.rects, bounds: last.bounds },
			lastReport: last && { drag: last.drag, noDrag: last.noDrag },
			everHeldARegion: all.some((entry) => entry.rects > 0),
		};
	};
	const load = async (view, path) => {
		await view.webContents.loadURL(base + path);
		return read(view);
	};
	const body = (view) =>
		view.webContents.executeJavaScript(
			"getComputedStyle(document.body).webkitAppRegion",
		);
	const arm = (view) =>
		keepPageOutOfWindowDragRegions(view.webContents, ISOLATED_WORLD_ID);
	/** The shipped function over a webContents whose calls can be bent: the
	 * insert delivered late, or one event never delivered. */
	const bent = (view, { delayMs = 0, without = null }) => {
		const contents = view.webContents;
		return {
			insertCSS: (css, options) =>
				wait(delayMs).then(() => contents.insertCSS(css, options)),
			executeJavaScriptInIsolatedWorld: (id, scripts) =>
				contents.executeJavaScriptInIsolatedWorld(id, scripts),
			on: (event, listener) =>
				event === without ? undefined : contents.on(event, listener),
			isDestroyed: () => contents.isDestroyed(),
			getURL: () => contents.getURL(),
		};
	};
	const result = {
		errors: [],
		versions: {
			electron: process.versions.electron,
			chrome: process.versions.chrome,
		},
		css: PAGE_DRAG_REGION_RESET_CSS,
	};

	// --- THE HEADLINE: a region outlives the document that declared it -------
	step("stored: unarmed");
	const unarmed = make();
	result.unarmed = {
		drag: await load(unarmed, "/body-drag"),
		plain: await load(unarmed, "/plain"),
		plainBody: await body(unarmed),
		plain2: await load(unarmed, "/plain2"),
	};

	step("stored: armed");
	const armed = make();
	arm(armed);
	result.armed = {};
	for (const path of [
		"/body-drag",
		"/plain",
		"/plain2",
		"/fixed-drag",
		"/hostile",
		"/csp",
		"/shadow-early",
	])
		result.armed[path] = await load(armed, path);

	// --- the race lost, and the document gone before the sheet lands --------
	// The insert is delivered 800 ms late (a proxy over the shipped function,
	// not a product path); the interstitial reports its drag body and
	// redirects at 400 ms. The late sheet then lands in the NEXT document.
	step("stored: late insert");
	const late = make();
	keepPageOutOfWindowDragRegions(
		bent(late, { delayMs: 800 }),
		ISOLATED_WORLD_ID,
	);
	const redirected = new Promise((resolve) =>
		late.webContents.on("did-navigate", (_event, url) => {
			if (url.endsWith("/plain")) resolve();
		}),
	);
	await late.webContents.loadURL(`${base}/interstitial`);
	await frame(late);
	await redirected;
	await wait(1300);
	result.lateInsert = {
		afterRedirect: await read(late),
		url: new URL(late.webContents.getURL()).pathname,
		next: await load(late, "/plain2").then(async (first) => {
			await wait(900);
			return (await read(late)) ?? first;
		}),
	};

	// --- a tab that already holds a region when it is armed ------------------
	step("stored: armed late");
	const preStale = make();
	const before = {
		drag: await load(preStale, "/body-drag"),
		plain: await load(preStale, "/plain"),
	};
	arm(preStale);
	await wait(300);
	result.armedLate = { before, afterArming: await read(preStale) };

	// --- a document that arrives with no commit ------------------------------
	const JS_URL = `javascript:'<!doctype html><html><head><style>html,body{margin:0;height:100%}body{-webkit-app-region:drag}</style></head><body><p>from a javascript: URL</p></body></html>'`;
	const viaJavascriptUrl = async (view) => {
		const events = [];
		for (const name of ["did-navigate", "dom-ready"])
			view.webContents.on(name, () => events.push(name));
		await view.webContents.loadURL(`${base}/plain`);
		events.length = 0;
		const ready = new Promise((resolve) =>
			view.webContents.once("dom-ready", resolve),
		);
		await view.webContents.executeJavaScript(
			`location.href = ${JSON.stringify(JS_URL)}; 0`,
		);
		await ready;
		await wait(300);
		return {
			events: [...events],
			text: await view.webContents.executeJavaScript(
				"document.body.textContent",
			),
			body: await body(view),
			...(await read(view)),
		};
	};
	step("stored: javascript url");
	const commitOnly = make();
	keepPageOutOfWindowDragRegions(
		bent(commitOnly, { without: "dom-ready" }),
		ISOLATED_WORLD_ID,
	);
	const shipped = make();
	arm(shipped);
	result.javascriptUrl = {
		commitOnly: await viaJavascriptUrl(commitOnly),
		shipped: await viaJavascriptUrl(shipped),
	};

	// --- a renderer that dies holding a region -------------------------------
	step("stored: crash");
	const crashed = make();
	const beforeCrash = await load(crashed, "/body-drag");
	const gone = new Promise((resolve) =>
		crashed.webContents.once("render-process-gone", resolve),
	);
	crashed.webContents.forcefullyCrashRenderer();
	await gone;
	// Armed with a dead renderer behind a non-empty URL: the immediate apply
	// has nobody to answer it and must be harmless.
	arm(crashed);
	const reloaded = new Promise((resolve) =>
		crashed.webContents.once("did-finish-load", resolve),
	);
	crashed.webContents.reload();
	await reloaded;
	await wait(300);
	result.crash = {
		before: beforeCrash,
		afterReload: await read(crashed),
		body: await body(crashed),
	};

	// --- WHY THE RULE HAS TWO HALVES: each alone, then both ------------------
	// Each view starts stale (an unarmed `/body-drag`), then gets one variant
	// of the sheet on every commit, and shows a plain page and a drag page.
	step("stored: variants");
	const [resetRule, rootRule] = PAGE_DRAG_REGION_RESET_CSS.split(" :root ");
	const VARIANTS = {
		resetOnly: resetRule,
		rootOnly: `:root ${rootRule}`,
		both: PAGE_DRAG_REGION_RESET_CSS,
	};
	result.variants = {};
	for (const [name, css] of Object.entries(VARIANTS)) {
		const view = make();
		const stale = await load(view, "/body-drag");
		view.webContents.on("did-navigate", () => {
			view.webContents.insertCSS(css, { cssOrigin: "user" }).catch(() => {});
		});
		result.variants[name] = {
			stale,
			plain: await load(view, "/plain"),
			dragPage: await load(view, "/body-drag"),
			dragPageBody: await body(view),
		};
	}

	fs.writeFileSync(OUT, JSON.stringify(result, null, 1));
	// NOT `app.exit()`: with the region debugger on, tearing the views down
	// leaves the main process spinning (measured here: the result was written
	// 24 s into the run and `app.exit(0)` had not returned 86 s later; the
	// reviewer saw the same spin after a detach). The raw exit skips Electron's
	// teardown, and nothing in this scratch profile needs flushing.
	process.reallyExit(0);
}

app.whenReady().then(async () => {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	if (process.env.PDR_MODE === "stored") return storedRegionRun(base);
	const win = new BrowserWindow({
		show: false,
		focusable: false,
		width: 1000,
		height: 800,
		titleBarStyle: "hidden",
	});
	const make = () => {
		const view = new WebContentsView({
			webPreferences: {
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
			},
		});
		win.contentView.addChildView(view);
		view.setBounds(VIEWPORT);
		return view;
	};
	const control = make();
	const armed = make();
	// Count what the shipped function asks Electron for, without replacing it.
	const inserts = [];
	const realInsert = armed.webContents.insertCSS.bind(armed.webContents);
	armed.webContents.insertCSS = (css, options) => {
		inserts.push({ css, options });
		return realInsert(css, options);
	};
	keepPageOutOfWindowDragRegions(armed.webContents, ISOLATED_WORLD_ID);

	const evaluate = (view, source) => view.webContents.executeJavaScript(source);
	const region = (view) =>
		evaluate(view, `${DRAG_REGION_PROBE_SOURCE}(null, null)`);
	const computed = (view, selector) =>
		evaluate(
			view,
			`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).webkitAppRegion`,
		);
	/** Wait for the NEXT finished load of a view that is about to navigate itself. */
	const nextLoad = (view) =>
		new Promise((resolve) =>
			view.webContents.once("did-finish-load", () => resolve()),
		);

	const result = {
		errors: [],
		versions: {
			electron: process.versions.electron,
			chrome: process.versions.chrome,
		},
		css: PAGE_DRAG_REGION_RESET_CSS,
		pages: {},
	};

	// --- each fixture, control beside armed ---------------------------------
	for (const path of ["/body-drag", "/fixed-drag", "/hostile", "/csp"]) {
		step(path);
		await Promise.all([
			control.webContents.loadURL(base + path),
			armed.webContents.loadURL(base + path),
		]);
		result.pages[path] = {
			control: await region(control),
			armed: await region(armed),
		};
	}
	result.cspViolations = {
		control: await evaluate(control, "window.__violations"),
		armed: await evaluate(armed, "window.__violations"),
	};

	// --- what the hostile page computes, element by element -----------------
	step("hostile values");
	await Promise.all([
		control.webContents.loadURL(`${base}/hostile`),
		armed.webContents.loadURL(`${base}/hostile`),
	]);
	const VALUES = `(() => {
		const read = (element, pseudo) => getComputedStyle(element, pseudo).webkitAppRegion;
		const q = (selector) => document.querySelector(selector);
		return {
			important: read(q("#important")),
			unprefixed: read(q("#unprefixed")),
			windowDrag: read(q("#windowdrag")),
			inline: read(q("#inline")),
			pseudoBefore: read(q("#pseudo"), "::before"),
			shadow: read(q("#host").shadowRoot.querySelector("#inner")),
			standardSpelling: getComputedStyle(q("#important")).getPropertyValue("app-region"),
		};
	})()`;
	result.hostileValues = {
		control: await evaluate(control, VALUES),
		armed: await evaluate(armed, VALUES),
	};

	// --- the value inherits (why the rule is on `*` and not on the root) ----
	step("inheritance");
	await Promise.all([
		control.webContents.loadURL(`${base}/body-drag`),
		armed.webContents.loadURL(`${base}/body-drag`),
	]);
	const family = async (view) => ({
		body: await computed(view, "body"),
		paragraph: await computed(view, "p"),
		button: await computed(view, "#b"),
	});
	result.inheritance = {
		control: await family(control),
		armed: await family(armed),
	};

	// --- what the page and an agent read can see of the rule ----------------
	step("visibility");
	const SURFACE = `(() => {
		const style = getComputedStyle(document.body);
		const values = {};
		for (const name of style) values[name] = style.getPropertyValue(name);
		return {
			styleSheets: document.styleSheets.length,
			adoptedStyleSheets: document.adoptedStyleSheets.length,
			nodes: document.querySelectorAll("*").length,
			html: document.documentElement.outerHTML,
			values,
		};
	})()`;
	const seenControl = await evaluate(control, SURFACE);
	const seenArmed = await evaluate(armed, SURFACE);
	result.invisible = {
		styleSheets: [seenControl.styleSheets, seenArmed.styleSheets],
		adoptedStyleSheets: [
			seenControl.adoptedStyleSheets,
			seenArmed.adoptedStyleSheets,
		],
		nodes: [seenControl.nodes, seenArmed.nodes],
		sameMarkup: seenControl.html === seenArmed.html,
		computedProperties: Object.keys(seenControl.values).length,
		// Over the UNION of names: a property only one side enumerates (a custom
		// property the rule had added, say) is a difference too.
		differingProperties: [
			...new Set([
				...Object.keys(seenControl.values),
				...Object.keys(seenArmed.values),
			]),
		].filter((name) => seenControl.values[name] !== seenArmed.values[name]),
	};

	// --- a person's input still lands (no regression; NOT the OS leg) -------
	// `sendInputEvent` enters at the renderer's input pipeline, below the
	// window's hit test, so it proves the rule does not disturb delivery. It
	// cannot prove the OS routes a physical press to the page: only the region
	// rows above speak to that.
	step("input");
	result.input = {};
	for (const [name, view] of [
		["control", control],
		["armed", armed],
	]) {
		await view.webContents.loadURL(`${base}/plain`);
		// A page in a never-shown window is `visibilityState: "hidden"` and takes
		// no input at all (measured: 0 mousedown without this, 1 with it). Focus
		// emulation makes the page read as shown and focused without the window
		// ever being ordered in, which is the only kind of focus a rig may ask for.
		view.webContents.debugger.attach("1.3");
		await view.webContents.debugger.sendCommand(
			"Emulation.setFocusEmulationEnabled",
			{ enabled: true },
		);
		let clicks = 0;
		for (let attempt = 0; attempt < 20 && clicks === 0; attempt++) {
			for (const type of ["mouseMove", "mouseDown", "mouseUp"])
				view.webContents.sendInputEvent({
					type,
					x: 200,
					y: 140,
					button: "left",
					clickCount: 1,
				});
			await wait(100);
			clicks = await evaluate(view, "window.__clicks");
		}
		result.input[name] = clicks > 0;
		view.webContents.debugger.detach();
	}

	// --- the rule follows the document, however it is replaced --------------
	step("navigations");
	const nav = {};
	inserts.length = 0;
	await armed.webContents.loadURL(`${base}/fixed-drag`);
	nav.loadUrl = (await region(armed)).dragArea;
	await armed.webContents.loadURL(`${base}/body-drag`);
	nav.secondLoadUrl = (await region(armed)).dragArea;
	// Back from a HOST navigation: Chromium skips history entries a page added
	// without a user gesture, so the traversal is made between two entries the
	// host created, and it lands on a page that declares a region.
	let loaded = nextLoad(armed);
	armed.webContents.navigationHistory.goBack();
	await loaded;
	nav.historyBack = (await region(armed)).dragArea;
	nav.historyBackUrl = new URL(armed.webContents.getURL()).pathname;
	loaded = nextLoad(armed);
	await evaluate(armed, "location.assign('/body-drag'); 0");
	await loaded;
	nav.pageNavigation = (await region(armed)).dragArea;
	nav.pageNavigationUrl = new URL(armed.webContents.getURL()).pathname;
	loaded = nextLoad(armed);
	armed.webContents.reload();
	await loaded;
	nav.reload = (await region(armed)).dragArea;
	nav.insertsForFiveDocuments = inserts.length;
	// A same-document navigation keeps the document, so it must not need (or
	// trigger) another insert.
	await evaluate(armed, "location.hash = '#same-document'; 0");
	await wait(150);
	nav.sameDocument = (await region(armed)).dragArea;
	nav.insertsAfterSameDocument = inserts.length;
	// `document.open()` replaces the content and keeps the Document.
	await evaluate(
		armed,
		"document.open();document.write('<style>html,body{margin:0;height:100%}body{-webkit-app-region:drag}</style><body><p>rewritten</p>');document.close(); 0",
	);
	await wait(150);
	nav.documentWrite = (await region(armed)).dragArea;
	nav.documentWriteValue = await computed(armed, "body");
	nav.insertOptions = inserts.map((entry) => entry.options);
	nav.insertedShippedCss = inserts.every(
		(entry) => entry.css === PAGE_DRAG_REGION_RESET_CSS,
	);
	result.navigations = nav;

	// --- has the sheet landed by the time the document is ready? ------------
	// Recorded, not asserted on its own: the insert follows the commit by one
	// IPC, and this says which side of `dom-ready` that lands on here.
	step("timing");
	const atDomReady = new Promise((resolve) =>
		armed.webContents.once("dom-ready", () =>
			resolve(computed(armed, "body").catch((error) => String(error))),
		),
	);
	await armed.webContents.loadURL(`${base}/body-drag`);
	result.valueAtDomReady = await atDomReady;

	// --- a shadow tree styled BEFORE the sheet lands ------------------------
	step("shadow race");
	const SHADOW = `(() => {
		const outer = document.getElementById("host").shadowRoot;
		return {
			early: window.__early,
			inner: getComputedStyle(outer.querySelector("#inner")).webkitAppRegion,
			deep: getComputedStyle(window.__closed.querySelector("#deep")).webkitAppRegion,
		};
	})()`;
	const SEEN = `(() => new Promise((resolve) => setTimeout(() => resolve({
		events: window.__events,
		records: window.__records,
		adopted: document.adoptedStyleSheets.length,
		lineBreak: getComputedStyle(document.body).lineBreak,
	}), 300)))()`;
	// (1) The gap itself, deterministically, in the UNARMED view: the page is
	// settled, then the shipped sheet goes in late. If `afterSheetOnly` ever
	// reads `none`, Blink re-matches shadow scopes by itself and the re-style
	// can be deleted.
	await control.webContents.loadURL(`${base}/shadow-early`);
	control.webContents.debugger.attach("1.3");
	await control.webContents.debugger.sendCommand(
		"Emulation.setFocusEmulationEnabled",
		{ enabled: true },
	);
	await wait(1200);
	const seenBefore = await evaluate(control, SEEN);
	await control.webContents.insertCSS(PAGE_DRAG_REGION_RESET_CSS, {
		cssOrigin: "user",
	});
	const afterSheetOnly = await evaluate(control, SHADOW);
	const regionSheetOnly = (await region(control)).dragArea;
	const restyled = await control.webContents.executeJavaScriptInIsolatedWorld(
		ISOLATED_WORLD_ID,
		[{ code: PAGE_RESTYLE_SOURCE }],
	);
	const afterRestyle = await evaluate(control, SHADOW);
	const regionRestyled = (await region(control)).dragArea;
	const seenAfter = await evaluate(control, SEEN);
	control.webContents.debugger.detach();
	// (2) The shipped path, as often as it takes to land on both sides of the
	// race: every load must end clean whichever side it fell on.
	const loads = [];
	for (let index = 0; index < 12; index++) {
		await armed.webContents.loadURL(`${base}/shadow-early?${index}`);
		await wait(40);
		loads.push({
			...(await evaluate(armed, SHADOW)),
			dragArea: (await region(armed)).dragArea,
		});
	}
	result.shadowRace = {
		afterSheetOnly,
		regionSheetOnly,
		restyled,
		afterRestyle,
		regionRestyled,
		seenBefore,
		seenAfter,
		loads,
	};

	// --- child frames: outside what Electron reads, and outside the rule ----
	step("frames");
	await Promise.all([
		control.webContents.loadURL(`${base}/frame-host`),
		armed.webContents.loadURL(`${base}/frame-host`),
	]);
	const frameValue = async (view) => {
		const frame = view.webContents.mainFrame.frames[0];
		return frame
			? frame.executeJavaScript(
					"getComputedStyle(document.body).webkitAppRegion",
				)
			: "(no frame)";
	};
	result.frames = {
		controlMain: (await region(control)).dragArea,
		armedMain: (await region(armed)).dragArea,
		controlFrameBody: await frameValue(control),
		armedFrameBody: await frameValue(armed),
	};

	fs.writeFileSync(OUT, JSON.stringify(result, null, 1));
	app.exit(0);
});
