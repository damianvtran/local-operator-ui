/* Electron main half of extension-inline-autofill-proof.mjs.
 * Exercises the real bundled browser modules (TabEngagement, AuthRequests,
 * TabRegistry, CdpPool, PresenceController, HumanArbiter, actions/input,
 * actions/page, actions/tabs, extensionsAdapter, patched
 * electron-chrome-extensions) on real Electron with a loopback HTTP server and
 * an unpacked MV3 mock extension mimicking 1Password's closed-shadow
 * `/inline/menu/menu.html` and `/inline/modal/modal.html`. */
const { app, session, BrowserWindow, WebContentsView } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");

const root = process.env.INLINE_AUTOFILL_PROOF_ROOT;
const profile = path.join(root, "user-data");
const bundle = process.env.INLINE_AUTOFILL_PROOF_BUNDLE;

let phase = "bootstrap";
const output = (data) => console.log(JSON.stringify(data));
const mark = (next) => {
	phase = next;
	output({ phase });
};
const fail = (error) => {
	output({
		result: "FAIL",
		phase,
		category: error?.name ?? "Error",
		message: String(error?.message ?? "").slice(0, 400),
		stack: String(error?.stack ?? "")
			.split("\n")
			.slice(1, 5)
			.map((line) => line.trim()),
	});
	app.exit(1);
};
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);

app.setPath("userData", profile);
app.setPath("sessionData", path.join(root, "session-data"));
app.dock?.hide();
app.on("window-all-closed", () => {});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, label, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await predicate();
		if (value) return value;
		await sleep(40);
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

/** Write an unpacked MV3 mock extension mimicking 1Password's closed-shadow
 * inline autofill menu (`/inline/menu/menu.html`) and modal
 * (`/inline/modal/modal.html`), plus a service worker RPC for chrome.tabs and
 * chrome.webNavigation assertions. */
async function createMockExtension(dir) {
	await fs.mkdir(path.join(dir, "inline", "menu"), { recursive: true });
	await fs.mkdir(path.join(dir, "inline", "modal"), { recursive: true });
	await fs.writeFile(
		path.join(dir, "manifest.json"),
		JSON.stringify(
			{
				manifest_version: 3,
				name: "Mock 1Password Inline Proof",
				version: "1.0.0",
				permissions: ["tabs", "webNavigation"],
				host_permissions: ["http://127.0.0.1/*"],
				background: { service_worker: "background.js" },
				content_scripts: [
					{
						matches: ["http://127.0.0.1/*"],
						js: ["content.js"],
						run_at: "document_idle",
					},
				],
				web_accessible_resources: [
					{
						resources: [
							"inline/menu/menu.html",
							"inline/modal/modal.html",
							"probe.html",
						],
						matches: ["http://127.0.0.1/*"],
					},
				],
			},
			null,
			2,
		),
	);
	await fs.writeFile(
		path.join(dir, "background.js"),
		`
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
	if (!message || message.kind !== "probe") return;
	(async () => {
		try {
			if (message.op === "tabs.query") {
				const tabs = await chrome.tabs.query(message.arg || {});
				sendResponse({ ok: true, value: tabs.map((t) => ({ id: t.id, active: t.active, windowId: t.windowId, url: t.url })) });
				return;
			}
			if (message.op === "tabs.get") {
				const tab = await chrome.tabs.get(message.arg);
				sendResponse({ ok: true, value: tab ? { id: tab.id, active: tab.active, windowId: tab.windowId, url: tab.url } : null });
				return;
			}
			if (message.op === "webNavigation.getAllFrames") {
				const frames = await chrome.webNavigation.getAllFrames(message.arg);
				sendResponse({ ok: true, value: (frames || []).map((f) => ({ frameId: f.frameId, url: f.url })) });
				return;
			}
			sendResponse({ ok: false, error: "unknown op" });
		} catch (err) {
			sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
		}
	})();
	return true;
});
`,
	);
	await fs.writeFile(
		path.join(dir, "probe.html"),
		"<!doctype html><html><body>probe</body></html>",
	);
	await fs.writeFile(
		path.join(dir, "inline", "menu", "menu.html"),
		`<!doctype html><html><body style="margin:0;background:#fff"><div id="vault-menu">Synthetic Vault Item</div></body></html>`,
	);
	await fs.writeFile(
		path.join(dir, "inline", "modal", "modal.html"),
		`<!doctype html><html><body style="margin:0;background:#fff"><div id="vault-modal">Synthetic Modal</div></body></html>`,
	);
	// Content script mirrors 1Password's closed-shadow host elements:
	// - Focusing `#email` injects `<com-1password-menu>` with a CLOSED shadow root
	//   holding `<iframe src="chrome-extension://<id>/inline/menu/menu.html">` at
	//   fixed viewport rect (40, 120)-(280, 260).
	// - Custom events `op-open-modal` and `op-close-inline` let the proof open
	//   `<com-1password-modal>` and close inline UI deterministically.
	await fs.writeFile(
		path.join(dir, "content.js"),
		`
(() => {
	const menuUrl = chrome.runtime.getURL("inline/menu/menu.html");
	const modalUrl = chrome.runtime.getURL("inline/modal/modal.html");
	function mountClosedShadow(tag, url, rect) {
		document.querySelector(tag)?.remove();
		const host = document.createElement(tag);
		host.style.position = "fixed";
		host.style.left = rect.left + "px";
		host.style.top = rect.top + "px";
		host.style.width = rect.width + "px";
		host.style.height = rect.height + "px";
		host.style.zIndex = "2147483647";
		const shadow = host.attachShadow({ mode: "closed" });
		const iframe = document.createElement("iframe");
		iframe.src = url;
		iframe.style.width = rect.width + "px";
		iframe.style.height = rect.height + "px";
		iframe.style.border = "0";
		shadow.appendChild(iframe);
		document.documentElement.appendChild(host);
	}
	const email = document.getElementById("email");
	if (email) {
		email.addEventListener("focus", () => {
			mountClosedShadow("com-1password-menu", menuUrl, { left: 40, top: 120, width: 240, height: 140 });
		});
		email.addEventListener("mousedown", () => {
			mountClosedShadow("com-1password-menu", menuUrl, { left: 40, top: 120, width: 240, height: 140 });
		});
	}
	window.addEventListener("op-open-modal", () => {
		mountClosedShadow("com-1password-modal", modalUrl, { left: 320, top: 120, width: 240, height: 140 });
	});
	window.addEventListener("op-close-inline", () => {
		document.querySelector("com-1password-menu")?.remove();
		document.querySelector("com-1password-modal")?.remove();
	});
	document.documentElement.dataset.mock1pReady = "1";
})();
`,
	);
}

function startFixtureServer() {
	return new Promise((resolve) => {
		const server = http.createServer((req, res) => {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			if (req.url === "/oauth") {
				res.end(
					`<!doctype html><html><head><title>OAuth Sign In</title></head><body><h1>OAuth Popup</h1><input id="oauth-email" type="email"></body></html>`,
				);
				return;
			}
			if (req.url === "/next") {
				res.end(
					"<!doctype html><html><head><title>Next Page</title></head><body><h1>Next Page</h1></body></html>",
				);
				return;
			}
			res.end(`<!doctype html><html><head><title>Loopback Login</title></head>
<body style="margin:0;width:1280px;height:720px;font-family:sans-serif">
	<h1 id="heading">Sign in</h1>
	<form id="login-form">
		<input id="email" type="email" autocomplete="username" style="position:fixed;left:40px;top:60px;width:240px;height:32px" />
		<input id="password" type="password" autocomplete="current-password" style="position:fixed;left:40px;top:300px;width:240px;height:32px" />
		<button id="outside-btn" type="button" style="position:fixed;left:500px;top:400px;width:160px;height:40px">Outside</button>
	</form>
	<div id="key-log" data-keys=""></div>
	<script>
		document.addEventListener("keydown", (e) => {
			const el = document.getElementById("key-log");
			el.dataset.keys = (el.dataset.keys ? el.dataset.keys + "," : "") + e.key;
		});
	</script>
</body></html>`);
		});
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			resolve({ server, origin: `http://127.0.0.1:${port}` });
		});
	});
}

app
	.whenReady()
	.then(async () => {
		const {
			AUTH_REQUEST_REFUSAL_REASON,
			AuthRequests,
			CdpPool,
			HumanArbiter,
			INLINE_AUTOFILL_DOCUMENTS,
			INLINE_MENU_DOCUMENTS,
			ISOLATED_WORLD_ID,
			PASSKEY_PROMPT_DOCUMENTS,
			PresenceController,
			TabEngagement,
			TabRegistry,
			click,
			closeTab,
			createActionPresence,
			extensionsAdapter,
			goto,
			hover,
			inlineAutofillProvider,
			isExtensionDocumentUrl,
			isInlineMenuDocument,
			press,
			providerDocumentInfo,
			read,
			refusesExtensionSubframe,
			screenshot,
			snapshot,
			surfaceToken,
			type,
		} = require(bundle);

		mark("setup");
		const { server, origin } = await startFixtureServer();
		const extDir = path.join(root, "mock-1password");
		await createMockExtension(extDir);

		const ses = session.fromPartition("persist:inline-autofill-proof");
		const binding = extensionsAdapter(ses);
		const loaded = await ses.extensions.loadExtension(extDir, {
			allowFileAccess: false,
		});
		const extId = loaded.id;
		// Register the mock extension's runtime Chromium ID in the shipped
		// provider maps so `providerDocumentInfo` and `isInlineMenuDocument`
		// exercise their real logic against the real loaded MV3 extension.
		INLINE_AUTOFILL_DOCUMENTS.set(extId, [
			"/inline/menu/menu.html",
			"/inline/modal/modal.html",
		]);
		INLINE_MENU_DOCUMENTS.set(extId, ["/inline/menu/menu.html"]);
		PASSKEY_PROMPT_DOCUMENTS.set(extId, [
			"/inline/notification/notification.html",
			"/inline/universal-sign-on/universal-sign-on.html",
		]);

		// Keep the window hidden (never takes operator focus), while tracking a
		// controllable simulated window focus flag so we can deterministically test
		// focused vs unfocused focus-acquiring click behavior in headless mode.
		const parent = new BrowserWindow({
			show: false,
			width: 1280,
			height: 720,
			webPreferences: {
				session: ses,
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
			},
		});
		let simulatedWindowFocused = true;

		const engagement = new TabEngagement();
		const cdp = new CdpPool();
		const refs = { registry: null, presenceController: null };

		const authRequests = new AuthRequests({
			log: () => {},
			hasProviderFrame: (webContentsId) => {
				const rec = refs.registry?.byWebContentsId(webContentsId);
				const wc = rec?.view.webContents;
				if (!wc || wc.isDestroyed()) return false;
				const main = wc.mainFrame;
				return main.framesInSubtree.some(
					(child) => child !== main && isExtensionDocumentUrl(child.url),
				);
			},
			hasInlineMenuFrame: (webContentsId) => {
				const rec = refs.registry?.byWebContentsId(webContentsId);
				const wc = rec?.view.webContents;
				if (!wc || wc.isDestroyed()) return false;
				const main = wc.mainFrame;
				return main.framesInSubtree.some(
					(child) => child !== main && isInlineMenuDocument(child.url),
				);
			},
			hasInlineAutofillFrame: (webContentsId) => {
				const rec = refs.registry?.byWebContentsId(webContentsId);
				const wc = rec?.view.webContents;
				if (!wc || wc.isDestroyed()) return false;
				const main = wc.mainFrame;
				return main.framesInSubtree.some(
					(child) =>
						child !== main && inlineAutofillProvider(child.url) !== null,
				);
			},
		});

		const views = new Map();
		const refusedNavs = [];
		const admittedNavs = [];

		const registry = new TabRegistry(
			(_options, tabId) => {
				const view = new WebContentsView({
					webPreferences: {
						session: ses,
						contextIsolation: true,
						nodeIntegration: false,
						sandbox: true,
					},
				});
				parent.contentView.addChildView(view);
				view.setBounds({ x: 0, y: 0, width: 1280, height: 720 });
				view.setVisible(false);
				view.webContents.setBackgroundThrottling(false);
				views.set(tabId, view);
				binding.adapter.addTab(view.webContents, parent);
				view.webContents.on("will-frame-navigate", (event) => {
					if (
						!refusesExtensionSubframe({
							isMainFrame: event.isMainFrame,
							url: event.url,
							owner: registry.get(tabId)?.owner,
						})
					)
						return;
					const providerDoc = !event.isMainFrame
						? providerDocumentInfo(event.url)
						: null;
					const windowFocused = !parent.isDestroyed() && simulatedWindowFocused;
					const record = registry.get(tabId);
					const activePresented =
						registry.activeTab?.tabId === tabId && record?.presented === true;
					if (windowFocused && activePresented) engagement.windowFocused(tabId);
					const takenOverActive =
						windowFocused &&
						activePresented &&
						record !== undefined &&
						refs.presenceController?.takenOver(record) === true;
					const agentActuating =
						cdp.isDispatchingInput(view.webContents.id) ||
						refs.presenceController?.isActuating(tabId) === true;
					if (
						!event.isMainFrame &&
						providerDoc &&
						authRequests.admit({
							webContentsId: view.webContents.id,
							tabId,
							url: event.url,
							engaged:
								(windowFocused && activePresented && engagement.has(tabId)) ||
								takenOverActive,
							pageEngaged:
								(windowFocused &&
									activePresented &&
									engagement.hasPageInteraction(tabId)) ||
								takenOverActive,
							agentActuating,
							isInstalled: (id) => id === extId,
							frame: event.frame,
							corroborated: false,
						})
					) {
						admittedNavs.push({ tabId, path: new URL(event.url).pathname });
						return;
					}
					event.preventDefault();
					refusedNavs.push({ tabId, path: new URL(event.url).pathname });
				});
				return view;
			},
			(tabId, wcId) => {
				authRequests.forget(wcId);
				engagement.clear(tabId);
				void cdp.detach(wcId).catch(() => {});
				const view = views.get(tabId);
				if (!view) return;
				if (!view.webContents.isDestroyed()) {
					binding.adapter.removeTab(view.webContents);
					view.webContents.close();
				}
				parent.contentView.removeChildView(view);
				views.delete(tabId);
			},
			() => {},
			(snapshotLayout) => {
				engagement.activated(
					snapshotLayout.activeTabId,
					snapshotLayout.presented,
				);
				const rec =
					snapshotLayout.activeTabId === null
						? null
						: registry.get(snapshotLayout.activeTabId);
				if (rec) binding.adapter.selectTab(rec.view.webContents);
			},
		);

		refs.registry = registry;
		registry.setAuthRequestGate(authRequests);
		cdp.setAuthRequestGate(authRequests);
		registry.setContentRect({ x: 0, y: 0, width: 1280, height: 720 });

		binding.hooks = {
			window: parent,
			createTab: async () => {
				throw new Error("unexpected createTab");
			},
			selectTab: (wc) => {
				const rec = registry.byWebContentsId(wc.id);
				if (rec?.owner === "user") registry.activate(rec.tabId);
			},
			activeTab: () => registry.activeTab?.view.webContents ?? null,
			removeTab: (wc) => {
				const rec = registry.byWebContentsId(wc.id);
				if (rec?.owner === "user") registry.destroy(rec.tabId);
			},
		};
		binding.mayActivateTab = () => false;

		const arbiter = new HumanArbiter(
			{
				now: () => Date.now(),
				setTimer: (fn, ms) => {
					const t = setTimeout(fn, ms);
					return () => clearTimeout(t);
				},
			},
			(tabId) => registry.get(tabId)?.nonce ?? null,
		);
		const evaluateInHostWorld = (tab, code) =>
			registry
				.get(tab.tabId)
				.view.webContents.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [
					{ code },
				]);
		const presenceController = new PresenceController({
			arbiter,
			now: () => Date.now(),
			setTimer: (fn, ms) => {
				const t = setTimeout(fn, ms);
				return () => clearTimeout(t);
			},
			rendering: () => false,
			zoomOf: () => 1,
			run: evaluateInHostWorld,
			tab: (tabId) => registry.get(tabId) ?? null,
			texts: () => ({
				locale: "en",
				label: "Agent",
				labelId: "idle",
				thinking: "Thinking",
				thinkingElapsed: "0s",
				workingElapsed: "0s",
				intentElapsed: "0s",
			}),
			program: { source: "", config: "{}" },
			onChanged: () => {},
			onActuation: (tabId) => engagement.agentActed(tabId),
			debug: () => {},
		});
		refs.presenceController = presenceController;
		const actionPresence = createActionPresence(
			presenceController,
			cdp,
			evaluateInHostWorld,
		);

		const ctx = {
			registry,
			cdp,
			presence: actionPresence,
			approvals: {
				originAllowed: () => true,
				documentAllowed: () => true,
				admit: () => ({ approved: () => true }),
				rememberDocument: () => {},
				forgetDocument: () => {},
			},
			log: () => {},
			onChanged: () => {},
		};

		// Unregistered hidden extension page to talk to the MV3 service worker via
		// `chrome.runtime.sendMessage` without polluting chrome.tabs/windows.
		const probeView = new WebContentsView({
			webPreferences: {
				session: ses,
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
			},
		});
		await probeView.webContents.loadURL(
			`chrome-extension://${extId}/probe.html`,
		);
		const swProbe = async (op, arg) => {
			const res = await probeView.webContents.executeJavaScript(
				`new Promise((resolve) => chrome.runtime.sendMessage(${JSON.stringify({ kind: "probe", op, arg })}, resolve))`,
			);
			if (!res?.ok) throw new Error(`swProbe(${op}) failed: ${res?.error}`);
			return res.value;
		};
		// Wait until MV3 service worker responds to probes.
		await waitUntil(async () => {
			try {
				await swProbe("tabs.query", {});
				return true;
			} catch {
				return false;
			}
		}, "MV3 service worker ready");

		async function loadLogin(record, url = `${origin}/login`) {
			await record.view.webContents.loadURL(url);
			await waitUntil(
				() =>
					record.view.webContents.executeJavaScript(
						`document.documentElement.dataset.mock1pReady === "1"`,
					),
				`mock 1Password content script ready on tab ${record.tabId}`,
			);
		}

		const hasCommittedSubframe = (wc, suffix) =>
			wc.mainFrame.framesInSubtree.some(
				(f) => f !== wc.mainFrame && f.url.endsWith(suffix),
			);

		// =========================================================================
		// SCENARIO 1: Background agent tab addTab leaves chrome.tabs.query({active:true}) on user tab
		// =========================================================================
		mark("scenario-1-bg-addtab");
		const userTab = registry.create({ owner: "user" });
		await loadLogin(userTab);
		const agentTab = registry.create({
			owner: "agent",
			sessionId: "session:proof",
		});
		await loadLogin(agentTab);
		const activeTabs = await swProbe("tabs.query", { active: true });
		assert.deepEqual(
			activeTabs.map((t) => t.id),
			[userTab.view.webContents.id],
			`Scenario 1: expected only user tab ${userTab.view.webContents.id} active, got ${JSON.stringify(activeTabs)}`,
		);
		output({
			scenario: 1,
			ok: true,
			activeTabIds: activeTabs.map((t) => t.id),
		});

		// =========================================================================
		// SCENARIO 2: Agent click/type cannot summon menu.html (unengaged + selected-only)
		// =========================================================================
		mark("scenario-2-agent-blocked");
		const agentToken = surfaceToken(agentTab);
		await cdp.attach(agentTab.view.webContents);

		async function runAgentActuation(method, fn, params) {
			await presenceController.admit(agentTab, method, params);
			presenceController.authorized(agentTab, method, params, true);
			try {
				return await fn(ctx, params);
			} finally {
				presenceController.finishActuation(params);
			}
		}

		refusedNavs.length = 0;
		admittedNavs.length = 0;
		// 2a. Unengaged agent tab: click + type on #email
		await runAgentActuation("click", click, {
			tab: agentToken,
			selector: "#email",
		});
		await runAgentActuation("type", type, {
			tab: agentToken,
			selector: "#email",
			text: "agent@example.test",
		});
		await sleep(250);
		assert.equal(
			hasCommittedSubframe(agentTab.view.webContents, "/inline/menu/menu.html"),
			false,
			"Scenario 2a: menu.html must not commit for unengaged agent click/type",
		);
		assert.equal(
			authRequests.promptPresent(agentTab.view.webContents.id),
			false,
		);
		assert.equal(
			authRequests.inlineMenuPresent(agentTab.view.webContents.id),
			false,
		);
		assert.ok(
			refusedNavs.some((n) => n.path === "/inline/menu/menu.html"),
			"Scenario 2a: will-frame-navigate must have actively refused menu.html",
		);

		// 2b. Tab-strip-only `selected()` (e.g., user watching agent tab): click/type STILL blocked!
		registry.activate(agentTab.tabId);
		engagement.selected(agentTab.tabId, true, true);
		assert.equal(engagement.has(agentTab.tabId), true);
		assert.equal(engagement.hasPageInteraction(agentTab.tabId), false);
		refusedNavs.length = 0;
		admittedNavs.length = 0;
		await runAgentActuation("click", click, {
			tab: agentToken,
			selector: "#email",
		});
		await sleep(250);
		assert.equal(
			hasCommittedSubframe(agentTab.view.webContents, "/inline/menu/menu.html"),
			false,
			"Scenario 2b: tab-strip selected() must not let agent click summon menu.html",
		);
		assert.equal(
			admittedNavs.length,
			0,
			"Scenario 2b: zero inline admissions under selected-only",
		);
		output({ scenario: 2, ok: true, refusedCount: refusedNavs.length });

		// =========================================================================
		// SCENARIO 3: Human press admits menu.html inside closed shadow root;
		// quarantine + allowed actions + viewForTab === null
		// =========================================================================
		mark("scenario-3-human-admit-and-quarantine");
		engagement.pagePressed(agentTab.tabId, {
			synthetic: false,
			primary: true,
			windowFocused: true,
			active: true,
			presented: true,
		});
		assert.equal(engagement.hasPageInteraction(agentTab.tabId), true);
		// Trigger `#email` focus as a human click into the input does.
		await agentTab.view.webContents.executeJavaScript(
			`document.getElementById("email").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`,
		);
		await waitUntil(
			() =>
				hasCommittedSubframe(
					agentTab.view.webContents,
					"/inline/menu/menu.html",
				),
			"menu.html committed inside closed shadow root",
		);
		assert.equal(
			authRequests.promptPresent(agentTab.view.webContents.id),
			true,
		);
		assert.equal(
			authRequests.inlineMenuPresent(agentTab.view.webContents.id),
			true,
		);
		assert.equal(
			authRequests.viewForTab(agentTab.tabId),
			null,
			"Scenario 3: inline menu never opens a ceremony or WAITING row",
		);
		// screenshot refused
		await assert.rejects(
			screenshot(ctx, { tab: agentToken }),
			(err) =>
				err.code === "owner_refused" &&
				err.data?.reason === AUTH_REQUEST_REFUSAL_REASON &&
				err.data?.action === "capture",
		);
		// hover inside menu rect (40,120)-(280,260) refused
		await assert.rejects(
			hover(ctx, { tab: agentToken, x: 120, y: 180 }),
			(err) =>
				err.code === "owner_refused" &&
				err.data?.reason === AUTH_REQUEST_REFUSAL_REASON &&
				err.data?.action === "input",
		);
		// hover outside menu rect (540, 420) allowed
		const outsideHover = await hover(ctx, { tab: agentToken, x: 540, y: 420 });
		assert.equal(outsideHover.x, 540);
		assert.equal(outsideHover.y, 420);
		// targetless press refused
		await assert.rejects(
			press(ctx, { tab: agentToken, key: "Enter" }),
			(err) =>
				err.code === "owner_refused" &&
				err.data?.reason === AUTH_REQUEST_REFUSAL_REASON &&
				err.data?.action === "key" &&
				/inline password-manager autofill menu/i.test(err.message),
		);
		// targeted press refused too!
		await assert.rejects(
			press(ctx, { tab: agentToken, key: "ArrowDown", selector: "#email" }),
			(err) =>
				err.code === "owner_refused" &&
				err.data?.reason === AUTH_REQUEST_REFUSAL_REASON &&
				err.data?.action === "key" &&
				/inline password-manager autofill menu/i.test(err.message),
		);
		// read & snapshot succeed while menu is open
		const readRes = await read(ctx, { tab: agentToken });
		assert.match(readRes.text, /Sign in/);
		const snapRes = await snapshot(ctx, { tab: agentToken });
		assert.ok(snapRes.snapshot.includes("Sign in"));
		// goto & close succeed while menu.html is open (verify on a dedicated sibling tab)
		const navCloseTab = registry.create({
			owner: "agent",
			sessionId: "session:proof",
		});
		await loadLogin(navCloseTab);
		registry.activate(navCloseTab.tabId);
		engagement.pagePressed(navCloseTab.tabId, {
			synthetic: false,
			primary: true,
			windowFocused: true,
			active: true,
			presented: true,
		});
		await navCloseTab.view.webContents.executeJavaScript(
			`document.getElementById("email").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`,
		);
		await waitUntil(
			() =>
				hasCommittedSubframe(
					navCloseTab.view.webContents,
					"/inline/menu/menu.html",
				),
			"menu.html committed on nav/close tab",
		);
		assert.equal(
			authRequests.conflict(navCloseTab.view.webContents.id, "navigate"),
			null,
		);
		assert.equal(
			authRequests.conflict(navCloseTab.view.webContents.id, "close"),
			null,
		);
		const navRes = await goto(
			ctx,
			{
				tab: surfaceToken(navCloseTab),
				url: `${origin}/next`,
			},
			"proof-goto",
		);
		assert.equal(navRes.url, `${origin}/next`);
		// Re-open menu on /login? Wait: close directly while menu.html is open on a fresh tab too
		await loadLogin(navCloseTab);
		engagement.pagePressed(navCloseTab.tabId, {
			synthetic: false,
			primary: true,
			windowFocused: true,
			active: true,
			presented: true,
		});
		await navCloseTab.view.webContents.executeJavaScript(
			`document.getElementById("email").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`,
		);
		await waitUntil(
			() =>
				hasCommittedSubframe(
					navCloseTab.view.webContents,
					"/inline/menu/menu.html",
				),
			"menu.html committed before close",
		);
		const closeRes = await closeTab(ctx, { tab: surfaceToken(navCloseTab) });
		assert.equal(closeRes.closed, surfaceToken(navCloseTab));
		registry.activate(agentTab.tabId);
		output({ scenario: 3, ok: true });

		// =========================================================================
		// SCENARIO 4: Closing menu.html restores screenshot and press
		// =========================================================================
		mark("scenario-4-close-restores");
		await agentTab.view.webContents.executeJavaScript(
			`window.dispatchEvent(new CustomEvent("op-close-inline"))`,
		);
		await waitUntil(
			() =>
				!hasCommittedSubframe(
					agentTab.view.webContents,
					"/inline/menu/menu.html",
				) && !authRequests.promptPresent(agentTab.view.webContents.id),
			"menu.html removed and quarantine cleared",
		);
		assert.equal(
			authRequests.inlineMenuPresent(agentTab.view.webContents.id),
			false,
		);
		const shotAfterClose = await screenshot(ctx, { tab: agentToken });
		assert.ok(
			typeof shotAfterClose.data === "string" &&
				shotAfterClose.data.length > 50,
			"Scenario 4: screenshot returns PNG bytes after menu closes",
		);
		await press(ctx, { tab: agentToken, key: "Enter", selector: "#email" });
		const keysLogged = await agentTab.view.webContents.executeJavaScript(
			`document.getElementById("key-log").dataset.keys`,
		);
		assert.match(keysLogged, /Enter/);
		output({
			scenario: 4,
			ok: true,
			screenshotBytes: shotAfterClose.data.length,
		});

		// =========================================================================
		// SCENARIO 5: Focus-acquiring click from unfocused window admits menu.html on first click
		// =========================================================================
		mark("scenario-5-focus-acquiring-click");
		simulatedWindowFocused = false;
		engagement.windowBlurred();
		assert.equal(engagement.hasPageInteraction(agentTab.tabId), false);
		// Primary press arrives BEFORE window focus.
		engagement.pagePressed(agentTab.tabId, {
			synthetic: false,
			primary: true,
			windowFocused: false,
			active: true,
			presented: true,
		});
		assert.equal(engagement.hasPageInteraction(agentTab.tabId), false);
		// Now OS activates the window as Blink focuses the `<input>` on mousedown
		// (BEFORE `pageReleased` ever arrives). `will-frame-navigate` runs
		// idempotent `engagement.windowFocused(tabId)`.
		simulatedWindowFocused = true;
		await agentTab.view.webContents.executeJavaScript(
			`document.getElementById("email").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`,
		);
		await waitUntil(
			() =>
				hasCommittedSubframe(
					agentTab.view.webContents,
					"/inline/menu/menu.html",
				),
			"menu.html admitted on first focus-acquiring click",
		);
		assert.equal(engagement.hasPageInteraction(agentTab.tabId), true);
		await agentTab.view.webContents.executeJavaScript(
			`window.dispatchEvent(new CustomEvent("op-close-inline"))`,
		);
		await waitUntil(
			() => !authRequests.promptPresent(agentTab.view.webContents.id),
			"scenario 5 cleanup",
		);
		output({ scenario: 5, ok: true });

		// =========================================================================
		// SCENARIO 6: Explicit takeOver admits menu.html + modal.html while
		// quarantining transient screenshot; resumeAgent preserves quarantine until closed
		// =========================================================================
		mark("scenario-6-takeover-and-resume");
		engagement.windowBlurred();
		assert.equal(engagement.hasPageInteraction(agentTab.tabId), false);
		assert.equal(presenceController.takeOver(agentTab), true);
		assert.equal(presenceController.takenOver(agentTab), true);
		await agentTab.view.webContents.executeJavaScript(
			`document.getElementById("email").dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); window.dispatchEvent(new CustomEvent("op-open-modal"));`,
		);
		await waitUntil(
			() =>
				hasCommittedSubframe(
					agentTab.view.webContents,
					"/inline/menu/menu.html",
				) &&
				hasCommittedSubframe(
					agentTab.view.webContents,
					"/inline/modal/modal.html",
				),
			"both menu.html and modal.html committed under takeOver",
		);
		// Transient screenshot refused while taken over with menu/modal open
		await assert.rejects(
			screenshot(ctx, { tab: agentToken }),
			(err) => err.data?.action === "capture",
		);
		// Resume agent while menu + modal are STILL open -> quarantine stays active!
		assert.equal(presenceController.resume(agentTab), true);
		assert.equal(presenceController.takenOver(agentTab), false);
		assert.equal(
			authRequests.promptPresent(agentTab.view.webContents.id),
			true,
		);
		await assert.rejects(
			screenshot(ctx, { tab: agentToken }),
			(err) => err.data?.action === "capture",
		);
		await assert.rejects(
			press(ctx, { tab: agentToken, key: "Enter", selector: "#email" }),
			(err) => err.data?.action === "key",
		);
		// Close inline frames -> screenshot and press succeed again
		await agentTab.view.webContents.executeJavaScript(
			`window.dispatchEvent(new CustomEvent("op-close-inline"))`,
		);
		await waitUntil(
			() => !authRequests.promptPresent(agentTab.view.webContents.id),
			"scenario 6 inline closed",
		);
		const shotAfterResumeClose = await screenshot(ctx, { tab: agentToken });
		assert.ok(shotAfterResumeClose.data.length > 50);
		await press(ctx, { tab: agentToken, key: "Escape", selector: "#email" });
		output({ scenario: 6, ok: true });

		// =========================================================================
		// SCENARIO 7: OAuth BrowserWindow popup resolves in chrome.tabs.get &
		// chrome.webNavigation.getAllFrames, and closing restores tabs.query({currentWindow:true})
		// =========================================================================
		mark("scenario-7-oauth-popup");
		const popup = new BrowserWindow({
			show: false,
			width: 500,
			height: 600,
			webPreferences: {
				session: ses,
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
			},
		});
		const popupContents = popup.webContents;
		const popupTabId = popupContents.id;
		const popupWindowId = popup.id;
		binding.adapter.addTab(popupContents, popup);
		popup.on("closed", () => {
			if (!popupContents.isDestroyed())
				binding.adapter.removeTab(popupContents);
		});
		await popupContents.loadURL(`${origin}/oauth`);
		// Simulate OS focus moving to the OAuth popup window (without stealing real focus)
		popup.emit("focus");
		const gotPopupTab = await swProbe("tabs.get", popupTabId);
		assert.equal(gotPopupTab.id, popupTabId);
		assert.equal(gotPopupTab.windowId, popupWindowId);
		assert.equal(gotPopupTab.url, `${origin}/oauth`);
		const popupFrames = await swProbe("webNavigation.getAllFrames", {
			tabId: popupTabId,
		});
		assert.ok(
			popupFrames.some((f) => f.frameId === 0 && f.url === `${origin}/oauth`),
			`Scenario 7: expected frame 0 at ${origin}/oauth, got ${JSON.stringify(popupFrames)}`,
		);
		// Close popup and verify currentWindow query recovers to the main window!
		const closedPromise = new Promise((resolve) =>
			popup.once("closed", resolve),
		);
		popup.close();
		await closedPromise;
		await sleep(100);
		const mainCurrentTabs = await swProbe("tabs.query", {
			currentWindow: true,
		});
		assert.ok(
			mainCurrentTabs.length >= 2 &&
				mainCurrentTabs.every((t) => t.windowId === parent.id),
			`Scenario 7: expected tabs.query({currentWindow:true}) to recover to main window ${parent.id}, got ${JSON.stringify(mainCurrentTabs)}`,
		);
		const mainCurrentActive = await swProbe("tabs.query", {
			currentWindow: true,
			active: true,
		});
		assert.deepEqual(
			mainCurrentActive.map((t) => t.id),
			[agentTab.view.webContents.id],
			`Scenario 7: expected main window active tab ${agentTab.view.webContents.id}, got ${JSON.stringify(mainCurrentActive)}`,
		);
		output({
			scenario: 7,
			ok: true,
			popupTabId,
			recoveredWindowId: parent.id,
			recoveredActiveTabId: mainCurrentActive[0]?.id,
		});

		// Teardown cleanly
		mark("teardown");
		await cdp.close();
		if (!probeView.webContents.isDestroyed()) probeView.webContents.close();
		registry.destroyAll();
		parent.close();
		server.close();
		process.stdout.write(`${JSON.stringify({ result: "PASS" })}\n`, () =>
			app.exit(0),
		);
	})
	.catch(fail);
