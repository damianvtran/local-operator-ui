// ExtensionManager lifecycle against a fake Electron session. The optional lane
// (EXTENSION_CRX = a genuine Chrome Web Store CRX of the official 1Password
// extension, obtained from the fixed store endpoint) drives the real verifier
// and extractor; the engine (loadExtension / service workers) is simulated.
// Ported from the single-vendor controller test; it never reads a profile.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rm,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const compiled = await build({
	stdin: {
		contents:
			'export * from "./src/main/browser/extensions/manager"; export { EXTENSION_STARTUP_DEADLINE_MS } from "./src/shared/browser-extensions";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "cjs",
	external: ["electron", "electron-chrome-extensions"],
	write: false,
});
const id = "aeblfdkhhhdcdjpifhhbdiojplfjncoa";
const scope = `chrome-extension://${id}/`;
const REAL = process.env.EXTENSION_CRX;
const realCrx = REAL ? await readFile(REAL) : null;

async function fixture(t) {
	const root = await mkdtemp(
		join(
			process.env.LOCAL_OPERATOR_SCRATCHPAD ?? tmpdir(),
			"extension-manager-test-",
		),
	);
	t.after(() => rm(root, { recursive: true, force: true }));
	const state = {
		consent: true,
		removeConsent: true,
		prompts: [],
		removals: [],
		nativePrompts: [],
		nativeAnswer: "allow",
		nativeDisconnects: [],
		mode: "success",
		focused: true,
		visible: true,
		foregroundHuman: false,
		show: "focus",
		loads: 0,
		removed: [],
		cleared: [],
		fetches: 0,
		changed: 0,
		windows: [],
		options: null,
		fetcher: async () => new Response("not a signed package"),
	};
	class Window extends EventEmitter {
		constructor(options) {
			super();
			this.options = options;
			this.visible = false;
			this.focused = false;
			this.destroyed = false;
			this.url = "";
			this.webContents = Object.assign(new EventEmitter(), {
				getURL: () => this.url,
				setWindowOpenHandler: (callback) => {
					this.windowOpen = callback;
				},
			});
			state.windows.push(this);
		}
		async loadURL(url) {
			this.url = url;
		}
		isDestroyed() {
			return this.destroyed;
		}
		isVisible() {
			return this.visible;
		}
		isFocused() {
			return this.focused;
		}
		isMinimized() {
			return false;
		}
		show() {
			this.visible = true;
			this.focused = true;
		}
		showInactive() {
			this.visible = true;
		}
		hide() {
			this.visible = false;
		}
		restore() {}
		focus() {
			this.focused = true;
		}
		moveTop() {}
		close() {
			this.destroyed = true;
			this.visible = false;
			this.emit("closed");
		}
	}
	class Adapter {
		constructor(options) {
			state.options = options;
			// The library internals the manager reaches (adapter.ts): Chrome's
			// per-tab popup resolution, onClicked dispatch, and the event router.
			state.clicks = [];
			state.events = [];
			state.listeners = new Map();
			this.api = {
				browserAction: {
					getPopupUrl: (_extensionId, tabId) => {
						state.popupTab = tabId;
						return state.popupOverride === undefined
							? `${scope}popup/index.html`
							: state.popupOverride || undefined;
					},
					activateClick: (details) => {
						state.clicks.push({ ...details });
						state.onClick?.(details);
					},
				},
			};
			this.ctx = {
				router: {
					listeners: state.listeners,
					// JSON: the vm realm's objects compare structurally here.
					sendEvent: (extensionId, name, details) =>
						state.events.push(
							JSON.parse(JSON.stringify({ extensionId, name, details })),
						),
				},
			};
		}
		selectTab(contents) {
			state.mirrorSelections = state.mirrorSelections ?? [];
			state.mirrorSelections.push(contents.id);
		}
		disconnectNativeHosts(extensionId, application) {
			state.nativeDisconnects.push([extensionId, application]);
			return 1;
		}
	}
	const workers = Object.assign(new EventEmitter(), {
		getInfoFromVersionID: () => ({ scope }),
		getAllRunning: () => (state.mode === "snapshot" ? { 1: { scope } } : {}),
		startWorkerForScope: async () => ({ scope }),
	});
	let loadStarted;
	const started = new Promise((yes) => {
		loadStarted = yes;
	});
	const loaded = new Map();
	const ses = {
		serviceWorkers: workers,
		clearStorageData: async (options) => {
			state.cleared.push({ ...options });
		},
		extensions: {
			removeExtension(extensionId) {
				state.removed.push(extensionId);
				loaded.delete(extensionId);
			},
			getExtension: (extensionId) => loaded.get(extensionId),
			async loadExtension(directory) {
				state.loads++;
				const manifest = JSON.parse(
					await readFile(join(directory, "manifest.json"), "utf8"),
				);
				loadStarted();
				queueMicrotask(() => {
					workers.emit("running-status-changed", {
						versionId: 1,
						runningStatus: "starting",
					});
					if (state.mode === "success")
						workers.emit("registration-completed", {}, { scope });
					if (state.mode === "failure")
						workers.emit("running-status-changed", {
							versionId: 1,
							runningStatus: "stopping",
						});
				});
				const extension = { id, manifest, path: directory };
				loaded.set(id, extension);
				return extension;
			},
		},
	};
	const module = { exports: {} };
	vm.runInNewContext(compiled.outputFiles[0].text, {
		module,
		exports: module.exports,
		process,
		Buffer,
		URL,
		performance,
		AbortController,
		AbortSignal,
		TextDecoder,
		TextEncoder,
		Response,
		setImmediate,
		clearImmediate,
		queueMicrotask,
		console,
		setTimeout: (fn, delay, ...args) => {
			state.deadline = { fn, delay };
			return setTimeout(fn, delay, ...args);
		},
		clearTimeout: (...args) => clearTimeout(...args),
		fetch: (...args) => {
			state.fetches++;
			return state.fetcher(...args);
		},
		require: (name) =>
			name === "electron"
				? {
						BrowserWindow: Window,
						screen: {
							getCursorScreenPoint: () => ({ x: 0, y: 0 }),
							getDisplayNearestPoint: () => ({
								workArea: { x: 0, y: 0, width: 1000, height: 1000 },
							}),
						},
					}
				: name === "electron-chrome-extensions"
					? { ElectronChromeExtensions: Adapter }
					: require(name),
	});
	const hooks = {
		root,
		backgroundThrottling: false,
		window: { isFocused: () => state.focused, isVisible: () => state.visible },
		get show() {
			return state.show;
		},
		confirmInstall: async (prompt) => {
			state.prompts.push(prompt);
			return state.consent;
		},
		confirmRemove: async (name) => {
			state.removals.push(name);
			return state.removeConsent;
		},
		confirmNativeHost: async (prompt) => {
			state.nativePrompts.push({ ...prompt });
			return typeof state.nativeAnswer === "function"
				? state.nativeAnswer(prompt)
				: state.nativeAnswer;
		},
		changed: () => state.changed++,
		createTab: async (url, active) => {
			if (!state.allowTabs) throw new Error("No test navigation");
			state.created = state.created ?? [];
			state.created.push({ url, active });
			return { id: 23 };
		},
		selectTab(contents) {
			state.selections = state.selections ?? [];
			state.selections.push(contents.id);
		},
		activeTab: () => ({ id: 100, isDestroyed: () => false }),
		removeTab() {},
		mayPresentExtensionPopup: () => state.foregroundHuman,
	};
	const manager = new module.exports.ExtensionManager(ses, hooks);
	// The module runs in a vm context: project its arrays into this realm so
	// deepStrictEqual compares structure, not cross-realm prototypes.
	const list = manager.list.bind(manager);
	manager.list = () => JSON.parse(JSON.stringify(list()));
	t.after(() => manager.dispose());
	return {
		manager,
		state,
		root,
		workers,
		ses,
		started,
		hooks,
		module,
		exports: module.exports,
	};
}
const stateFile = async (root) =>
	JSON.parse(await readFile(join(root, "state.json"), "utf8"));

test("clean restore installs nothing; a cached CRX without a state entry is not consent", async (t) => {
	const { manager, state, root } = await fixture(t);
	await mkdir(join(root, id), { recursive: true });
	await writeFile(join(root, id, "official.crx"), "untrusted cached package");
	await manager.restore();
	assert.deepEqual(manager.list(), []);
	assert.equal(state.loads, 0);
	assert.equal(manager.storeStatus(id), "installable");
});

test("malformed state fails closed (not installed), never coerced into consent", async (t) => {
	const { manager, state, root } = await fixture(t);
	await writeFile(
		join(root, "state.json"),
		JSON.stringify({
			version: 1,
			extensions: { [id]: { enabled: "yes" }, "..": { enabled: true } },
		}),
	);
	await manager.restore();
	assert.deepEqual(manager.list(), []);
	assert.equal(state.loads, 0);
});

test("worker active:true and selectTab cannot replace the user's selected tab", async (t) => {
	const { state } = await fixture(t);
	state.allowTabs = true;
	await state.options.createTab({
		url: "https://example.test/welcome",
		active: true,
	});
	assert.equal(state.created[0].active, false);
	state.options.selectTab({ id: 23 });
	assert.deepEqual(state.selections ?? [], []);
	assert.deepEqual(state.mirrorSelections, [100]);
	// An unknown/not-installed extension's page never opens a window.
	await assert.rejects(
		state.options.createTab({
			url: `chrome-extension://${"b".repeat(32)}/x.html`,
		}),
	);
	assert.throws(() =>
		state.options.openActionPopup({
			extensionId: id,
			url: `${scope}popup.html`,
		}),
	);
	// No global switches any more: native messaging is a per-call predicate
	// (consent below), and notifications follow the manifest permission.
	assert.equal(state.options.allowNativeMessaging, undefined);
	assert.equal(state.options.allowNotifications, undefined);
	assert.equal(typeof state.options.authorizeNativeMessaging, "function");
	assert.equal(await state.options.requestPermissions(), false);
});

test("late native tab/window callbacks are harmless after host detach", async (t) => {
	const { manager, state } = await fixture(t);
	await manager.dispose();
	assert.doesNotThrow(() => state.options.selectTab({ id: 1 }));
	assert.doesNotThrow(() => state.options.removeTab({ id: 1 }));
	assert.doesNotThrow(() =>
		state.options.removeWindow({
			isDestroyed: () => true,
			close() {
				throw new Error("dead native window");
			},
		}),
	);
	assert.equal(await manager.installFromStore(id), "install_in_progress");
});

test("download and signature failures never show a dialog or leave files", async (t) => {
	const { manager, state, root } = await fixture(t);
	state.fetcher = async () => {
		throw new Error("SYNTHETIC-PRIVATE-DATA");
	};
	assert.equal(await manager.installFromStore(id), "install_error");
	state.fetcher = async () => new Response("unsigned");
	assert.equal(await manager.installFromStore(id), "install_error");
	assert.equal(state.loads, 0);
	assert.deepEqual(state.prompts, []);
	assert.deepEqual(
		(await readdir(root)).filter((name) => name !== "state.json"),
		[],
	);
	assert.equal(await manager.installFromStore(".."), "invalid_id");
});

test("cancelling a stalled download aborts it and permits a new attempt", async (t) => {
	const { manager, state } = await fixture(t);
	let downloading;
	const begun = new Promise((yes) => {
		downloading = yes;
	});
	state.fetcher = (_url, options) =>
		new Promise((_yes, no) => {
			options.signal.addEventListener("abort", () => no(new Error("aborted")), {
				once: true,
			});
			downloading();
		});
	const pending = manager.installFromStore(id);
	await begun;
	assert.equal(await manager.installFromStore(id), "install_in_progress");
	manager.cancel(id);
	assert.equal(await pending, "user_cancelled");
	state.fetcher = async () => new Response("unsigned");
	assert.equal(await manager.installFromStore(id), "install_error");
});

const real = { skip: !REAL };

test(
	"store install: verified manifest drives the dialog; Cancel leaves nothing on disk",
	real,
	async (t) => {
		const { manager, state, root } = await fixture(t);
		state.fetcher = async () => new Response(realCrx);
		state.consent = false;
		assert.equal(await manager.installFromStore(id), "user_cancelled");
		assert.equal(state.prompts.length, 1);
		const [prompt] = state.prompts;
		assert.equal(prompt.kind, "install");
		assert.equal(prompt.id, id);
		assert.ok(!prompt.name.startsWith("__MSG_"));
		assert.match(prompt.version, /^\d+(\.\d+){1,3}$/);
		// 1Password's verified manifest asks for every site: stated explicitly.
		assert.equal(prompt.access.allSites, true);
		assert.equal(state.loads, 0);
		assert.deepEqual(await readdir(root), []);
		assert.deepEqual(manager.list(), []);
	},
);

test(
	"store install → popup policy → disable keeps data → restart → enable asks again → remove clears",
	real,
	async (t) => {
		const rig = await fixture(t);
		const { manager, state, root } = rig;
		state.fetcher = async () => new Response(realCrx);
		assert.equal(await manager.installFromStore(id), "success");
		assert.equal(await manager.installFromStore(id), "already_installed");
		let [row] = manager.list();
		assert.equal(row.status, "enabled");
		assert.equal(row.allSites, true);
		assert.ok((await readdir(join(root, id))).includes("official.crx"));
		const saved = await stateFile(root);
		assert.equal(saved.extensions[id].enabled, true);
		assert.equal(saved.extensions[id].consented.allSites, true);
		assert.equal(manager.storeStatus(id), "enabled");

		// A worker's action popup without a foreground user tab opens nothing.
		const popup = row.hasPopup ? manager.list()[0] : null;
		assert.ok(popup, "official package declares an action popup");
		const popupUrl = state.windows.length;
		state.options.openActionPopup({
			extensionId: id,
			url: `${scope}popup/index.html`,
		});
		await new Promise((yes) => setImmediate(yes));
		assert.equal(state.windows.length, popupUrl);
		assert.equal(await manager.openPopup(id), true);
		const window = state.windows.at(-1);
		assert.ok(window.url.startsWith(scope));
		assert.equal(window.options.webPreferences.sandbox, true);
		assert.equal(window.options.webPreferences.contextIsolation, true);
		assert.equal(window.options.webPreferences.nodeIntegration, false);
		// Navigation is confined to the extension's own origin.
		let prevented = false;
		window.webContents.emit(
			"will-navigate",
			{
				preventDefault: () => {
					prevented = true;
				},
			},
			`chrome-extension://${"b".repeat(32)}/x`,
		);
		assert.equal(prevented, true);

		await writeFile(
			join(root, id, "extension-owned-marker"),
			"synthetic storage",
		);
		assert.equal(await manager.setEnabled(id, false), true);
		assert.equal(manager.list()[0].status, "disabled");
		assert.equal(window.isDestroyed(), true);
		assert.ok(state.removed.includes(id));
		assert.equal(
			await readFile(join(root, id, "extension-owned-marker"), "utf8"),
			"synthetic storage",
		);
		assert.deepEqual(state.cleared, []);

		const restarted = await fixture(t);
		// Same root: copy the durable state into the second rig.
		for (const name of ["state.json"])
			await writeFile(
				join(restarted.root, name),
				await readFile(join(root, name)),
			);
		await mkdir(join(restarted.root, id), { recursive: true });
		await writeFile(join(restarted.root, id, "official.crx"), realCrx);
		await restarted.manager.restore();
		assert.equal(restarted.manager.list()[0].status, "disabled");
		assert.equal(restarted.state.loads, 0);
		restarted.state.consent = false;
		assert.equal(await restarted.manager.setEnabled(id, true), false);
		assert.equal(restarted.state.prompts.at(-1).kind, "enable");
		assert.equal(restarted.manager.list()[0].status, "disabled");
		restarted.state.consent = true;
		assert.equal(await restarted.manager.setEnabled(id, true), true);
		assert.equal(restarted.manager.list()[0].status, "enabled");

		restarted.state.removeConsent = false;
		assert.equal(await restarted.manager.uninstall(id), false);
		assert.equal(restarted.manager.list().length, 1);
		restarted.state.removeConsent = true;
		assert.equal(await restarted.manager.uninstall(id), true);
		assert.deepEqual(restarted.manager.list(), []);
		assert.deepEqual(restarted.state.cleared, [
			{ origin: `chrome-extension://${id}` },
		]);
		assert.deepEqual(
			(await readdir(restarted.root)).filter((name) => name !== "state.json"),
			[],
		);
		assert.deepEqual((await stateFile(restarted.root)).extensions, {});
		row = null;
	},
);

async function installedRig(t, mode, entry = {}) {
	const rig = await fixture(t);
	rig.state.mode = mode;
	await mkdir(join(rig.root, id), { recursive: true });
	await writeFile(join(rig.root, id, "official.crx"), realCrx);
	await writeFile(
		join(rig.root, "state.json"),
		JSON.stringify({
			version: 1,
			extensions: {
				[id]: {
					enabled: true,
					installedAt: 1,
					version: "8.12.44.33",
					name: "1Password",
					icon: null,
					// null = migrated consent, pinned to the verified manifest's
					// access on first load (so the rig matches the real package).
					consented: null,
					...entry,
				},
			},
		}),
	);
	return rig;
}

for (const mode of ["success", "snapshot"])
	test(
		`restore re-verifies the CRX and loads a fresh extraction: ${mode}`,
		real,
		async (t) => {
			const { manager, state, workers } = await installedRig(t, mode);
			// The manager's own readiness listener (QA Q3) is permanent; an
			// activation must leave nothing beyond it.
			const baseline = workers.listenerCount("running-status-changed");
			await manager.restore();
			assert.equal(manager.list()[0].status, "enabled");
			assert.equal(state.loads, 1);
			assert.equal(workers.listenerCount("registration-completed"), 0);
			assert.equal(workers.listenerCount("running-status-changed"), baseline);
		},
	);

test(
	"a worker that stops surfaces error:worker (loaded, not claimed working)",
	real,
	async (t) => {
		const { manager } = await installedRig(t, "failure");
		await manager.restore();
		const [row] = manager.list();
		assert.equal(row.status, "error");
		assert.equal(row.error, "worker");
	},
);

test(
	"a worker that never starts hits the measured deadline and reports error:worker",
	real,
	async (t) => {
		const rig = await installedRig(t, "hang");
		const restored = rig.manager.restore();
		await rig.started;
		await new Promise((yes) => setImmediate(yes));
		assert.equal(
			rig.state.deadline.delay,
			rig.exports.EXTENSION_STARTUP_DEADLINE_MS,
		);
		rig.state.deadline.fn();
		await restored;
		assert.equal(rig.manager.list()[0].error, "worker");
	},
);

test("a flipped CRX byte is error:verify and never loads", real, async (t) => {
	const { manager, state, root } = await installedRig(t, "success");
	const tampered = Buffer.from(realCrx);
	tampered[tampered.length - 1] ^= 1;
	await writeFile(join(root, id, "official.crx"), tampered);
	await manager.restore();
	assert.deepEqual(
		[manager.list()[0].status, manager.list()[0].error],
		["error", "verify"],
	);
	assert.equal(state.loads, 0);
});

test(
	"updates: equal version is refused; a newer one applies; more access waits for approval",
	real,
	async (t) => {
		const equal = await installedRig(t, "success");
		equal.state.fetcher = async () => new Response(realCrx);
		await equal.manager.restore();
		assert.deepEqual(
			{ ...(await equal.manager.checkUpdates()) },
			{ applied: 0, pending: 0, failed: 0 },
		);

		const older = await installedRig(t, "success", { version: "8.12.44.32" });
		older.state.fetcher = async () => new Response(realCrx);
		await older.manager.restore();
		assert.deepEqual(
			{ ...(await older.manager.checkUpdates()) },
			{ applied: 1, pending: 0, failed: 0 },
		);
		assert.equal(
			(await stateFile(older.root)).extensions[id].version,
			"8.12.44.33",
		);

		const narrower = await installedRig(t, "success", {
			version: "8.12.44.32",
			consented: { allSites: false, hosts: [], permissions: [] },
		});
		narrower.state.fetcher = async () => new Response(realCrx);
		await narrower.manager.restore();
		const loadsBefore = narrower.state.loads;
		assert.deepEqual(
			{ ...(await narrower.manager.checkUpdates()) },
			{ applied: 0, pending: 1, failed: 0 },
		);
		const [row] = narrower.manager.list();
		assert.equal(row.status, "needs-reconsent");
		assert.equal(row.pendingVersion, "8.12.44.33");
		assert.equal(row.version, "8.12.44.32");
		assert.equal(
			narrower.state.loads,
			loadsBefore,
			"old version keeps running",
		);
		assert.ok((await readdir(join(narrower.root, id))).includes("pending.crx"));
		// Approving shows the update dialog with the NEW access, then swaps.
		assert.equal(await narrower.manager.setEnabled(id, true), true);
		assert.equal(narrower.state.prompts.at(-1).kind, "update");
		assert.equal(narrower.state.prompts.at(-1).access.allSites, true);
		const after = narrower.manager.list()[0];
		assert.deepEqual(
			[after.status, after.version, after.pendingVersion],
			["enabled", "8.12.44.33", null],
		);
		assert.ok(
			!(await readdir(join(narrower.root, id))).includes("pending.crx"),
		);
	},
);

for (const [marker, expected] of [
	[true, "enabled"],
	[false, "disabled"],
	[null, null],
])
	test(
		`migration from the single-vendor layout keeps enabled=${marker}`,
		real,
		async (t) => {
			const { manager, root } = await fixture(t);
			await mkdir(join(root, "1password"), { recursive: true });
			await writeFile(join(root, "1password", "official.crx"), realCrx);
			await writeFile(
				join(root, "1password", "enabled.json"),
				JSON.stringify({ enabled: marker }),
			);
			await manager.restore();
			const rows = manager.list();
			if (expected === null) {
				assert.deepEqual(rows, []);
				return;
			}
			assert.equal(rows[0].status, expected);
			assert.deepEqual(
				await readdir(root).then((names) => names.includes("1password")),
				false,
			);
			if (marker)
				assert.equal(
					(await stateFile(root)).extensions[id].consented.allSites,
					true,
				);
		},
	);

// ---- PR #1821 round-1 remediation -------------------------------------------

const entryState = (entry) =>
	JSON.stringify({
		version: 1,
		extensions: {
			[id]: {
				enabled: false,
				installedAt: 1,
				version: "1.0.0.0",
				name: "Synthetic",
				icon: null,
				consented: { allSites: false, hosts: [], permissions: [] },
				...entry,
			},
		},
	});

test("U2: an update check that cannot download reports failed, never up to date", async (t) => {
	const { manager, state, root } = await fixture(t);
	await writeFile(join(root, "state.json"), entryState({}));
	await manager.restore();
	state.fetcher = async () => {
		throw new TypeError("fetch failed (offline)");
	};
	assert.deepEqual(
		{ ...(await manager.checkUpdates()) },
		{ applied: 0, pending: 0, failed: 1 },
	);
});

test("R1-2: a removal that lost the per-id race does not drop the winner's runtime", async (t) => {
	const { manager, state, root, ses } = await fixture(t);
	await writeFile(join(root, "state.json"), entryState({}));
	await manager.restore();
	// X: an update check holding the id until it is cancelled.
	state.fetcher = (_url, init) =>
		new Promise((_yes, no) =>
			init.signal.addEventListener("abort", () => no(new Error("aborted"))),
		);
	const x = manager.checkUpdates();
	await new Promise((yes) => setImmediate(yes));
	// U wins the id after X; its storage clear is held open.
	let release;
	ses.clearStorageData = () =>
		new Promise((yes) => {
			release = yes;
		});
	const u = manager.uninstall(id);
	const y = manager.uninstall(id);
	assert.equal(await y, false, "the loser removed nothing");
	assert.ok(
		manager.runtimes.has(id),
		"the in-flight winner's runtime survives the loser",
	);
	while (!release) await new Promise((yes) => setImmediate(yes));
	release();
	assert.equal(await u, true);
	assert.equal(manager.runtimes.has(id), false);
	assert.deepEqual({ ...(await x) }, { applied: 0, pending: 0, failed: 1 });
});

test(
	"R1-1: a newer in-consent update supersedes a parked one (no rollback on approve)",
	real,
	async (t) => {
		const rig = await installedRig(t, "success", {
			version: "8.12.44.31",
			pendingVersion: "8.12.44.32",
		});
		await writeFile(join(rig.root, id, "pending.crx"), realCrx);
		rig.state.fetcher = async () => new Response(realCrx);
		await rig.manager.restore();
		assert.deepEqual(
			{ ...(await rig.manager.checkUpdates()) },
			{ applied: 1, pending: 0, failed: 0 },
		);
		const saved = (await stateFile(rig.root)).extensions[id];
		assert.equal(saved.version, "8.12.44.33");
		assert.equal(saved.pendingVersion, undefined);
		assert.ok(!(await readdir(join(rig.root, id))).includes("pending.crx"));
		const [row] = rig.manager.list();
		assert.deepEqual([row.status, row.pendingVersion], ["enabled", null]);
	},
);

test(
	"Q3/U7: a worker that missed the deadline becomes ready on its own, and Retry reloads",
	real,
	async (t) => {
		const { manager, state, workers } = await installedRig(t, "failure");
		await manager.restore();
		assert.deepEqual(
			[manager.list()[0].status, manager.list()[0].error],
			["error", "worker"],
		);
		workers.emit("running-status-changed", {
			versionId: 1,
			runningStatus: "running",
		});
		assert.equal(manager.list()[0].status, "enabled");

		const again = await installedRig(t, "failure");
		await again.manager.restore();
		assert.equal(again.manager.list()[0].error, "worker");
		again.state.mode = "success";
		assert.equal(await again.manager.retry(id), true);
		assert.equal(again.manager.list()[0].status, "enabled");
		assert.equal(again.state.loads, 2);
		void state;
	},
);

test(
	"U1: extension tabs open as user tabs regardless of focus; refused windows wait for the user's next open",
	real,
	async (t) => {
		const { manager, state } = await fixture(t);
		state.fetcher = async () => new Response(realCrx);
		state.allowTabs = true;
		assert.equal(await manager.installFromStore(id), "success");
		// The app is not in front: no presentation grant.
		state.focused = false;
		state.foregroundHuman = false;
		const welcome = `${scope}app/app.html#/page/welcome`;
		await state.options.createTab({ url: welcome });
		await state.options.createTab({ url: `${scope}app/app.html#/second` });
		assert.deepEqual(state.created, [
			{ url: welcome, active: true },
			{ url: `${scope}app/app.html#/second`, active: false },
		]);
		// Another extension's page is never opened as this one's tab.
		await assert.rejects(
			state.options.createTab({
				url: `chrome-extension://${"b".repeat(32)}/x.html`,
			}),
		);
		const sign = `${scope}app/app.html#/page/signin`;
		const windows = state.windows.length;
		await assert.rejects(state.options.createWindow({ url: sign }));
		assert.equal(state.windows.length, windows);
		assert.equal(manager.list()[0].waitingPages, 1);
		for (let index = 0; index < 5; index++)
			await assert.rejects(
				state.options.createWindow({ url: `${sign}-${index}` }),
			);
		assert.equal(manager.list()[0].waitingPages, 3, "bounded queue");
		// The user's own Open presents the queued pages (newest three).
		assert.equal(await manager.openPopup(id), true);
		assert.deepEqual(
			state.created.slice(-3).map((tab) => tab.url),
			[`${sign}-2`, `${sign}-3`, `${sign}-4`],
		);
		assert.equal(state.created.at(-1).active, true);
		assert.equal(manager.list()[0].waitingPages, 0);
	},
);

test(
	"Q1: Remove deletes chrome.storage (Local/Sync Extension Settings); a reinstall starts empty",
	real,
	async (t) => {
		const { manager, state, ses, root } = await fixture(t);
		ses.storagePath = join(root, "..", `${root.split("/").at(-1)}-storage`);
		t.after(() => rm(ses.storagePath, { recursive: true, force: true }));
		state.fetcher = async () => new Response(realCrx);
		assert.equal(await manager.installFromStore(id), "success");
		const store = join(ses.storagePath, "Local Extension Settings", id);
		await mkdir(store, { recursive: true });
		await writeFile(join(store, "000003.log"), "QA_MARKER_7f3c");
		assert.equal(await manager.uninstall(id), true);
		await assert.rejects(readdir(store), { code: "ENOENT" });
		assert.equal(await manager.installFromStore(id), "success");
		await assert.rejects(readdir(store), { code: "ENOENT" });
	},
);

const settle = async (predicate, ms = 3000) => {
	const end = Date.now() + ms;
	while (!predicate() && Date.now() < end)
		await new Promise((yes) => setTimeout(yes, 20));
	return predicate();
};

test(
	"U1a: Open with no runtime popup (1Password, zero accounts) dispatches onClicked; the welcome tab comes forward",
	real,
	async (t) => {
		const { manager, state } = await fixture(t);
		state.fetcher = async () => new Response(realCrx);
		state.allowTabs = true;
		assert.equal(await manager.installFromStore(id), "success");
		manager.foregroundArmed.clear(); // isolate from the install's own arm
		// Negative control: the declared popup is still the runtime one → window.
		const windows = state.windows.length;
		assert.equal(await manager.openPopup(id), true);
		assert.equal(state.windows.length, windows + 1);
		assert.equal(state.popupTab, 100, "resolved for the user's active tab");
		assert.deepEqual(state.clicks, []);
		// action.setPopup({popup: ""}): Chrome's click becomes onClicked(tab).
		state.popupOverride = "";
		const welcome = `${scope}app/app.html#/page/welcome`;
		state.focused = false;
		state.onClick = () => void state.options.createTab({ url: welcome });
		assert.equal(await manager.openPopup(id), true);
		assert.deepEqual(state.clicks, [{ extensionId: id, tabId: 100 }]);
		assert.equal(state.windows.length, windows + 1, "no popup window");
		assert.ok(await settle(() => state.created?.length === 1));
		assert.deepEqual(state.created, [{ url: welcome, active: true }]);
		// A later, unprompted tab stays in the background.
		await state.options.createTab({ url: `${scope}app/app.html#/later` });
		assert.equal(state.created.at(-1).active, false);
		// Another extension's page as the "popup" is not opened: onClicked.
		state.popupOverride = `chrome-extension://${"b".repeat(32)}/x.html`;
		assert.equal(await manager.openPopup(id), true);
		assert.equal(state.clicks.length, 2);
		assert.equal(state.windows.length, windows + 1);
	},
);

test(
	"U1b: onInstalled {reason:install} is delivered once after a consented install, never re-fired on restart",
	real,
	async (t) => {
		const { manager, state, root } = await fixture(t);
		state.fetcher = async () => new Response(realCrx);
		// The worker's top-level addListener reaches main AFTER the load.
		setTimeout(
			() => state.listeners.set("runtime.onInstalled", [{ extensionId: id }]),
			300,
		);
		assert.equal(await manager.installFromStore(id), "success");
		assert.ok(await settle(() => state.events.length > 0));
		assert.deepEqual(state.events, [
			{
				extensionId: id,
				name: "runtime.onInstalled",
				details: { reason: "install" },
			},
		]);
		assert.equal(
			(await stateFile(root)).extensions[id].installEvent,
			undefined,
			"cleared once sent",
		);
		// Restart on the delivered state: nothing owed, nothing sent.
		const again = await installedRig(t, "success");
		again.state.listeners.set("runtime.onInstalled", [{ extensionId: id }]);
		await again.manager.restore();
		await new Promise((yes) => setTimeout(yes, 300));
		assert.deepEqual(again.state.events, []);
	},
);

test(
	"U1b: an onInstalled persisted but not yet sent (crash) is delivered on the next load, once",
	real,
	async (t) => {
		const rig = await installedRig(t, "success", {
			installEvent: { reason: "update", previousVersion: "8.11.0.1" },
		});
		rig.state.listeners.set("runtime.onInstalled", [{ extensionId: id }]);
		await rig.manager.restore();
		assert.ok(await settle(() => rig.state.events.length > 0));
		assert.deepEqual(
			rig.state.events.map((event) => event.details),
			[{ reason: "update", previousVersion: "8.11.0.1" }],
		);
		assert.equal(
			(await stateFile(rig.root)).extensions[id].installEvent,
			undefined,
		);
		assert.equal(await rig.manager.retry(id), true);
		await new Promise((yes) => setTimeout(yes, 200));
		assert.equal(rig.state.events.length, 1, "not re-fired by a reload");
	},
);

test(
	"R2-2: the foreground arm lapses and is dropped on unload",
	real,
	async (t) => {
		const { manager, state } = await fixture(t);
		state.fetcher = async () => new Response(realCrx);
		state.allowTabs = true;
		assert.equal(await manager.installFromStore(id), "success");
		const until = manager.foregroundArmed.get(id);
		assert.ok(until > Date.now() && until <= Date.now() + 30_000);
		// Lapsed (as if the extension waited past the window): background.
		manager.foregroundArmed.set(id, Date.now() - 1);
		await state.options.createTab({ url: `${scope}app/app.html#/late` });
		assert.deepEqual(state.created.at(-1).active, false);
		// Negative control: a live arm IS foreground.
		manager.foregroundArmed.set(id, Date.now() + 10_000);
		await state.options.createTab({ url: `${scope}app/app.html#/now` });
		assert.equal(state.created.at(-1).active, true);
		manager.foregroundArmed.set(id, Date.now() + 10_000);
		assert.equal(await manager.setEnabled(id, false), true);
		assert.equal(manager.foregroundArmed.has(id), false);
	},
);

// ---- desktop apps (native messaging consent) --------------------------------

const NATIVE_HOST = "com.1password.1password";
const nativeRequest = (overrides = {}) => ({
	extensionId: id,
	application: NATIVE_HOST,
	senderUrl: `${scope}background.js`,
	host: {
		name: NATIVE_HOST,
		description: "1Password BrowserSupport",
		path: "/Applications/1Password.app/Contents/Library/LoginItems/1Password Browser Helper.app/Contents/MacOS/1Password-BrowserSupport",
	},
	...overrides,
});

test(
	"native host: Allow persists in state.json, survives a restart, and lists on the details page",
	real,
	async (t) => {
		const rig = await installedRig(t, "success");
		await rig.manager.restore();
		const authorize = rig.state.options.authorizeNativeMessaging;
		assert.equal(await authorize(nativeRequest()), true);
		assert.equal(rig.state.nativePrompts.length, 1);
		assert.deepEqual(rig.state.nativePrompts[0], {
			extensionName: "1Password",
			host: NATIVE_HOST,
			description: "1Password BrowserSupport",
			path: nativeRequest().host.path,
		});
		// Granted: no second question.
		assert.equal(await authorize(nativeRequest()), true);
		assert.equal(rig.state.nativePrompts.length, 1);
		assert.deepEqual((await stateFile(rig.root)).extensions[id].nativeHosts, [
			{ name: NATIVE_HOST, description: "1Password BrowserSupport" },
		]);
		assert.deepEqual(rig.manager.list()[0].nativeHosts, [
			{ name: NATIVE_HOST, description: "1Password BrowserSupport" },
		]);
		// Restart: a new manager over the same root and session.
		await rig.manager.dispose();
		assert.equal(
			await authorize(nativeRequest()),
			false,
			"a detached manager answers forbidden",
		);
		const again = new rig.exports.ExtensionManager(rig.ses, rig.hooks);
		t.after(() => again.dispose());
		await again.restore();
		assert.equal(await authorize(nativeRequest()), true);
		assert.equal(rig.state.nativePrompts.length, 1, "no prompt after restart");
	},
);

test(
	"native host: refused without enablement, the manifest permission, or the extension's own sender — and never asked",
	real,
	async (t) => {
		const rig = await installedRig(t, "success");
		await rig.manager.restore();
		const authorize = rig.state.options.authorizeNativeMessaging;
		// Another extension's page borrowing this id.
		assert.equal(
			await authorize(
				nativeRequest({
					senderUrl: `chrome-extension://${"b".repeat(32)}/x.html`,
				}),
			),
			false,
		);
		// An unknown extension.
		assert.equal(
			await authorize(nativeRequest({ extensionId: "b".repeat(32) })),
			false,
		);
		assert.equal(rig.state.nativePrompts.length, 0);
		// Disabled: refused even with a stored grant.
		assert.equal(await authorize(nativeRequest()), true);
		assert.equal(await rig.manager.setEnabled(id, false), true);
		assert.equal(await authorize(nativeRequest()), false);
		assert.equal(rig.state.nativePrompts.length, 1);

		// Consent recorded at install without nativeMessaging: refused, unasked.
		const narrow = await installedRig(t, "success", {
			consented: { allSites: true, hosts: [], permissions: ["storage"] },
		});
		await narrow.manager.restore();
		assert.equal(
			await narrow.state.options.authorizeNativeMessaging(nativeRequest()),
			false,
		);
		assert.equal(narrow.state.nativePrompts.length, 0);
	},
);

test(
	"native host: concurrent requests share ONE dialog; Don't allow lasts the session and is listed with Ask again; an unavailable dialog is not a refusal",
	real,
	async (t) => {
		const rig = await installedRig(t, "success");
		await rig.manager.restore();
		const authorize = rig.state.options.authorizeNativeMessaging;
		let answer;
		rig.state.nativeAnswer = () =>
			new Promise((resolve) => {
				answer = resolve;
			});
		const pending = [
			authorize(nativeRequest()),
			authorize(nativeRequest()),
			authorize(nativeRequest()),
		];
		while (!answer) await new Promise((resolve) => setImmediate(resolve));
		answer("deny");
		assert.deepEqual(await Promise.all(pending), [false, false, false]);
		assert.equal(
			rig.state.nativePrompts.length,
			1,
			"one dialog for three requests",
		);
		// Remembered for the session: no prompt storm from a retry loop.
		assert.equal(await authorize(nativeRequest()), false);
		assert.equal(rig.state.nativePrompts.length, 1);
		// D2 (#1923 round 1): the refusal is visible on the details page.
		assert.deepEqual(rig.manager.list()[0].refusedHosts, [
			{ name: NATIVE_HOST, description: "1Password BrowserSupport" },
		]);
		// "Ask again" grants nothing: it only lets the next attempt reach the
		// native dialog again, whose answer still decides.
		const before = rig.state.changed;
		assert.equal(rig.manager.clearNativeRefusal(id, NATIVE_HOST), true);
		assert.ok(rig.state.changed > before);
		assert.deepEqual(rig.manager.list()[0].refusedHosts, []);
		assert.deepEqual(rig.manager.list()[0].nativeHosts, []);
		assert.equal(
			rig.manager.clearNativeRefusal(id, NATIVE_HOST),
			false,
			"nothing left to clear",
		);
		rig.state.nativeAnswer = "deny";
		assert.equal(await authorize(nativeRequest()), false);
		assert.equal(
			rig.state.nativePrompts.length,
			2,
			"asked again, refused again",
		);
		assert.equal(
			(await stateFile(rig.root)).extensions[id].nativeHosts,
			undefined,
		);
		// A different host is its own question; "unavailable" (window not
		// focused) refuses this call only.
		rig.state.nativeAnswer = "unavailable";
		const other = nativeRequest({ application: "com.example.other_host" });
		assert.equal(await authorize(other), false);
		assert.deepEqual(
			rig.manager.list()[0].refusedHosts.map((host) => host.name),
			[NATIVE_HOST],
			"an unavailable dialog is not listed as a refusal",
		);
		rig.state.nativeAnswer = "allow";
		assert.equal(await authorize(other), true);
		assert.equal(rig.state.nativePrompts.length, 4);
	},
);

test(
	"native host: revoke drops the grant, closes live hosts and asks again; removal drops grants and refusals",
	real,
	async (t) => {
		const rig = await installedRig(t, "success");
		await rig.manager.restore();
		const authorize = rig.state.options.authorizeNativeMessaging;
		assert.equal(await authorize(nativeRequest()), true);
		const changed = rig.state.changed;
		assert.equal(rig.manager.revokeNativeHost(id, NATIVE_HOST), true);
		assert.ok(rig.state.changed > changed);
		assert.deepEqual(rig.state.nativeDisconnects, [[id, NATIVE_HOST]]);
		assert.equal(
			(await stateFile(rig.root)).extensions[id].nativeHosts,
			undefined,
		);
		assert.deepEqual(rig.manager.list()[0].nativeHosts, []);
		assert.equal(
			rig.manager.revokeNativeHost(id, NATIVE_HOST),
			false,
			"nothing left to revoke",
		);
		// D3 (#1923 round 1): Revoke is a session refusal too, so the
		// extension's reconnect timer does not bring the dialog straight back;
		// the row reads "Not allowed" with "Ask again".
		assert.equal(await authorize(nativeRequest()), false);
		assert.equal(rig.state.nativePrompts.length, 1, "revoked: not re-asked");
		assert.deepEqual(rig.manager.list()[0].refusedHosts, [
			{ name: NATIVE_HOST, description: "1Password BrowserSupport" },
		]);
		assert.equal(rig.manager.clearNativeRefusal(id, NATIVE_HOST), true);
		assert.equal(await authorize(nativeRequest()), true);
		assert.equal(rig.state.nativePrompts.length, 2, "Ask again: asked again");
		assert.deepEqual(rig.manager.list()[0].refusedHosts, []);

		// Removal: the grant goes with the entry, and so does a session refusal.
		rig.state.nativeAnswer = "deny";
		const other = nativeRequest({ application: "com.example.other_host" });
		assert.equal(await authorize(other), false);
		assert.equal(await rig.manager.uninstall(id), true);
		assert.equal((await stateFile(rig.root)).extensions[id], undefined);
		assert.equal(rig.manager.nativeDenied.size, 0);
		assert.equal(await authorize(nativeRequest()), false, "not installed");
	},
);

test("native host grants: malformed or hostile entries are dropped on read", async (t) => {
	const { root, manager } = await fixture(t);
	await writeFile(
		join(root, "state.json"),
		JSON.stringify({
			version: 1,
			extensions: {
				[id]: {
					enabled: false,
					installedAt: 1,
					version: "1.0",
					name: "x",
					icon: null,
					consented: null,
					nativeHosts: [
						{ name: "com.ok.host", description: "OK" },
						{ name: "com.ok.host", description: "duplicate" },
						{ name: "../../evil", description: "traversal" },
						{ name: "Upper.Case", description: "not Chrome's grammar" },
						"com.bare.string",
						{ name: "com.no.description" },
					],
				},
			},
		}),
	);
	await manager.restore();
	assert.deepEqual(manager.list()[0].nativeHosts, [
		{ name: "com.ok.host", description: "OK" },
		{ name: "com.no.description", description: "" },
	]);
});

test("S1-5: ExtensionManager presents popup window when mayPresentExtensionPopup() authorizes a focused OAuth popup while main window is unfocused", async (t) => {
	const { root, manager, state } = await fixture(t);
	manager.state.extensions[id] = {
		enabled: true,
		installedAt: 1,
		version: "1.0.0",
		name: "1Password",
		icon: null,
		consented: { permissions: [], hosts: [], allSites: false },
	};
	manager.runtimes.set(id, {
		status: "enabled",
		error: null,
		prepared: {
			id,
			version: "1.0.0",
			name: "1Password",
			manifest: {},
			dir: root,
			dispose: async () => {},
		},
		popupPath: "popup/index.html",
		optionsPath: null,
		operation: new AbortController(),
		pending: null,
		deferred: [],
	});

	// Main window is NOT focused (OS focus is in a focused OAuth popup window),
	// so `mayPresentExtensionPopup()` returns true under `show === "focus"`.
	state.focused = false;
	state.visible = true;
	state.show = "focus";
	state.foregroundHuman = true;
	const popupUrl = `${scope}popup/index.html`;
	const win = await state.options.createWindow({ url: popupUrl });
	assert.equal(
		win.isVisible(),
		true,
		"extension popup must present visibly when authorized by a focused OAuth popup",
	);
	assert.equal(win.isFocused(), true);
	win.close();

	// Under `show === "never"` (headless), popup stays hidden even if authorized.
	state.show = "never";
	const hiddenWin = await state.options.createWindow({ url: popupUrl });
	assert.equal(hiddenWin.isVisible(), false);
	hiddenWin.close();

	// With main unfocused AND `mayPresentExtensionPopup()` false, popup is refused.
	state.show = "focus";
	state.foregroundHuman = false;
	await assert.rejects(
		state.options.createWindow({ url: popupUrl }),
		/Extension popup requires the app's user action/,
	);
});
