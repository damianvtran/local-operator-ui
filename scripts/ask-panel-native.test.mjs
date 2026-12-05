import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { MOCK_KEYCHAIN_SWITCH } from "./chrome-keychain.mjs";

const ELECTRON_IMPORT = /^electron$/;
const ANY_MODULE = /.*/;
const PRODUCT_MAIN_IMPORT = /^\.\.\/\.\.\/\.\.\/src\/main\/index$/;
const NONCE_INPUT = /name="nonce" value="([a-f0-9-]+)"/;
const NO_CAPTURE_SURFACE = "Current display surface not available for capture";
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const CANDIDATE_REFERENCE =
	/ask-panel-native|openInertAskPanel|ASK_PANEL_CANDIDATE_ROOT/;
const TEST_OUTPUT = /dist|scripts/;
const INCLUDED_TEST_OUTPUT = /^(?!\!).*(dist|scripts)/;

// Exercise the actual broker and form against an Electron *contract double*.
// These events do not certify native input, the Chromium throttle, or pixels.
const doubles = { created: [], flags: new Set() };
let id = 100;
class Contents extends EventEmitter {
	id = id++;
	debugger = Object.assign(new EventEmitter(), {
		isAttached: () => this.driven,
	});
	driven = false;
	destroyed = false;
	mainFrame = {
		frameTreeNodeId: this.id,
		frameToken: `frame-${this.id}`,
		processId: this.id,
		detached: false,
		frames: [],
		parent: null,
		url: "about:blank",
	};
	loadURL(url) {
		this.emit("did-start-navigation", eventFor(this, { url, initiator: null }));
		this.mainFrame.url = url;
		this.emit("did-frame-navigate", {}, url, -1, "", true);
		return Promise.resolve();
	}
	capturePage() {
		return Promise.resolve({ isEmpty: () => false });
	}
	isDestroyed() {
		return this.destroyed;
	}
	isDevToolsOpened() {
		return false;
	}
	close() {
		this.destroyed = true;
		this.emit("destroyed");
	}
}

class View {
	webContents = new Contents();
	constructor({ webPreferences }) {
		this.preferences = webPreferences;
		this.webContents.session = webPreferences.session;
		doubles.created.push(this);
	}
	setVisible(visible) {
		this.visible = visible;
	}
	getVisible() {
		return this.visible;
	}
	setBounds(bounds) {
		this.bounds = bounds;
	}
}

globalThis.__askPanelNativeTestElectron = {
	WebContentsView: View,
	app: { commandLine: { hasSwitch: (flag) => doubles.flags.has(flag) } },
	session: {
		defaultSession: {},
		fromPartition(name) {
			const partition = new EventEmitter();
			return Object.assign(partition, {
				name,
				isPersistent: () => false,
				setPermissionRequestHandler(handler) {
					this.request = handler;
				},
				setPermissionCheckHandler(handler) {
					this.check = handler;
				},
				webRequest: {
					onBeforeRequest(handler) {
						partition.before = handler;
					},
				},
			});
		},
	},
};
Contents.prototype.setWindowOpenHandler = function setWindowOpenHandler(
	handler,
) {
	this.popup = handler;
};
const electronContractDouble = {
	name: "electron-contract-double",
	setup(build) {
		build.onResolve({ filter: ELECTRON_IMPORT }, () => ({
			path: "electron",
			namespace: "double",
		}));
		build.onLoad({ filter: ANY_MODULE, namespace: "double" }, () => ({
			contents:
				"export const { WebContentsView, app, session } = globalThis.__askPanelNativeTestElectron;",
		}));
	},
};
const { outputFiles } = await build({
	stdin: {
		contents: `
		export { openInertAskPanel } from "./src/main/ask-panel-native";
		export { ASK_PANEL_NAVIGATION_SUBMIT } from "./src/main/ask-panel-form";
	`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	plugins: [electronContractDouble],
});
const { openInertAskPanel, ASK_PANEL_NAVIGATION_SUBMIT } = await import(
	`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);

function fixture() {
	const address = { sessionId: "synthetic-session", askId: "synthetic-ask" };
	const row = {
		session_id: address.sessionId,
		ask_id: address.askId,
		status: "open",
		delivered: false,
		created_at: 1,
		expires_at: 3,
		questions: [
			{
				id: "q",
				question: "Which synthetic choice?",
				options: [
					{ label: "Allow the fixture" },
					{ label: "Deny the fixture" },
				],
				multi: false,
				secret: false,
			},
		],
	};
	const owner = Object.assign(new EventEmitter(), {
		id: id++,
		webContents: new Contents(),
		isDestroyed: () => false,
		contentView: {
			children: [],
			getBounds: () => ({ width: 800, height: 600 }),
			addChildView(child) {
				this.children.push(child);
			},
			removeChildView(child) {
				this.children = this.children.filter((entry) => entry !== child);
			},
		},
	});
	const state = { reads: 0, now: 2 };
	const host = {
		async readAsks() {
			state.reads++;
			return { status: 200, body: { result: { asks: [row] } } };
		},
		async readSessions() {
			return {
				status: 200,
				body: { result: { sessions: [{ id: address.sessionId }] } },
			};
		},
		nowMs: () => state.now,
	};
	return { owner, address, host, row, state };
}

async function open(fix = fixture()) {
	const panel = await openInertAskPanel(fix.owner, fix.host, fix.address);
	assert.ok(panel, "one eligible panel mounted in the Electron double");
	const view = fix.owner.contentView.children.at(-1);
	const contents = view.webContents;
	const html = Buffer.from(contents.mainFrame.url.split(",")[1], "base64");
	const nonce = html.toString().match(NONCE_INPUT)?.[1];
	assert.ok(nonce);
	const url = `${ASK_PANEL_NAVIGATION_SUBMIT}?${new URLSearchParams({ nonce, choice: "0" })}`;
	return { ...fix, panel, view, contents, url, html };
}

function eventFor(contents, patch = {}) {
	const event = {
		url: "about:blank",
		isMainFrame: true,
		isSameDocument: false,
		frame: contents.mainFrame,
		initiator: contents.mainFrame,
		canceled: false,
		preventDefault() {
			this.canceled = true;
		},
	};
	return Object.assign(event, patch);
}

function submit({ contents, url }, patch = {}) {
	const event = eventFor(contents, { url, ...patch });
	contents.emit("did-start-navigation", event);
	contents.emit("will-frame-navigate", event);
	assert.equal(
		event.canceled,
		true,
		"even the admitted event must never navigate",
	);
}

function networkDecision(contents, url) {
	let decision;
	contents.session.before({ url }, (value) => {
		decision = value;
	});
	return decision;
}

const defaultSession =
	globalThis.__askPanelNativeTestElectron.session.defaultSession;

test("only the protected top frame can associate indices with the exact mounted form", async () => {
	const candidate = await open();
	const { panel, view, contents, owner, address, state, html, url } = candidate;
	const partition = contents.session;
	assert.equal(owner.contentView.children.length, 1);
	assert.deepEqual(view.bounds, { x: 0, y: 0, width: 800, height: 600 });
	assert.notEqual(partition, defaultSession);
	assert.ok(partition.name.startsWith("ask-panel-"));
	assert.equal(partition.isPersistent(), false);
	assert.deepEqual(view.preferences, {
		session: partition,
		sandbox: true,
		contextIsolation: true,
		nodeIntegration: false,
		webSecurity: true,
		allowRunningInsecureContent: false,
		javascript: false,
		devTools: false,
		webviewTag: false,
	});
	assert.deepEqual(contents.popup(), { action: "deny" });
	assert.equal(partition.check(), false);
	partition.request(null, "any", (allowed) => assert.equal(allowed, false));
	assert.equal(panel.document.contentsId, contents.id);
	assert.equal(panel.document.ownerId, owner.id);
	assert.equal(panel.document.frameToken, contents.mainFrame.frameToken);
	assert.equal(
		panel.document.sha256,
		createHash("sha256").update(html).digest("hex"),
	);
	assert.ok(await panel.capture());
	assert.match(
		html.toString(),
		new RegExp(`action="${ASK_PANEL_NAVIGATION_SUBMIT}" method="get"`),
	);
	assert.ok(html.toString().includes('http-equiv="Content-Security-Policy"'));
	assert.deepEqual(networkDecision(contents, url), { cancel: true });
	assert.deepEqual(networkDecision(contents, contents.mainFrame.url), {
		cancel: false,
	});

	// Renderer nav can have a speculative target host. Only the *target slot*
	// may be different; the initiating process/token/URL must still be the source.
	submit(candidate, {
		frame: { ...contents.mainFrame, frameToken: "speculative", url },
	});
	submit(candidate);
	const observation = await panel.observation;
	assert.deepEqual(observation, {
		document: panel.document,
		answer: {
			...address,
			act: "respond",
			answers: { q: ["Allow the fixture"] },
		},
	});
	assert.equal(
		state.reads,
		2,
		"one canonical read for mount and one for both attempts",
	);
	assert.equal(owner.contentView.children.length, 0);
	assert.equal(contents.isDestroyed(), true);
	assert.equal(await panel.capture(), null);
});

function replaceAndHide({ contents, view }) {
	contents.mainFrame.frameToken = "replaced-frame";
	view.setVisible(false);
}

for (const [failure, timing, mutate] of [
	["pre-bind", "before", replaceAndHide],
	["pre-visibility", "before", ({ view }) => view.setVisible(false)],
	["post-bind", "pending", replaceAndHide],
	["post-visibility", "pending", ({ view }) => view.setVisible(false)],
	[null, null, null],
]) {
	test(`broker capture: ${failure ?? "still bound"}`, async () => {
		const candidate = await open();
		const { panel, contents, owner } = candidate;
		const latch = Promise.withResolvers();
		const image = { isEmpty: () => false };
		const calls = [];
		const failures = [];
		contents.capturePage = (...args) => {
			calls.push(args);
			return latch.promise;
		};
		try {
			if (timing === "before") mutate(candidate);
			const pending = panel.capture((outcome) => failures.push(outcome));
			if (timing === "pending") mutate(candidate);
			latch.resolve(image);
			assert.equal(await pending, failure ? null : image);
			assert.deepEqual(failures, failure ? [failure] : []);
			assert.deepEqual(
				calls,
				timing === "before" ? [] : [[undefined, { stayHidden: true }]],
			);
		} finally {
			panel.close();
			assert.equal(await panel.observation, null);
			assert.equal(owner.contentView.children.length, 0);
			assert.equal(contents.isDestroyed(), true);
		}
	});
}

test("an identical navigation event on other contents cannot reach the private broker", async () => {
	const candidate = await open();
	const { panel, contents, state, url } = candidate;
	for (const partition of [defaultSession, { name: "foreign" }]) {
		const foreign = Object.assign(new Contents(), { session: partition });
		const event = eventFor(contents, { url });
		foreign.emit("did-start-navigation", event);
		foreign.emit("will-frame-navigate", event);
		assert.equal(
			event.canceled,
			false,
			"broker has no listener on the foreign contents",
		);
	}
	assert.equal(state.reads, 1);
	submit(candidate);
	assert.ok(
		await panel.observation,
		"foreign emits did not use the owned lease",
	);
});

test("missing, foreign, detached, subframe and uncommitted initiators fail with the right nonce", async (t) => {
	for (const [name, change] of [
		["main load", () => ({ initiator: null })],
		["subframe", (top) => ({ initiator: { ...top, parent: top } })],
		[
			"foreign frame",
			(top) => ({
				initiator: { ...top, frameTreeNodeId: top.frameTreeNodeId + 1 },
			}),
		],
		["detached frame", (top) => ({ initiator: { ...top, detached: true } })],
		[
			"different renderer",
			(top) => ({ initiator: { ...top, processId: top.processId + 1 } }),
		],
		[
			"different frame token",
			(top) => ({ initiator: { ...top, frameToken: "other" } }),
		],
		[
			"wrong displayed document",
			(top) => ({ initiator: { ...top, url: `${top.url}#other` } }),
		],
		["subframe destination", () => ({ isMainFrame: false })],
		[
			"wrong target slot",
			(top) => ({
				frame: { ...top, frameTreeNodeId: top.frameTreeNodeId + 1 },
			}),
		],
	]) {
		await t.test(name, async () => {
			const candidate = await open();
			submit(candidate, change(candidate.contents.mainFrame));
			assert.equal(await candidate.panel.observation, null);
			assert.equal(candidate.state.reads, 1);
		});
	}
});

test("a direct main load or reload revokes, even if it has the real nonce or exact loaded URL", async () => {
	for (const destination of [(c) => c.url, (c) => c.contents.mainFrame.url]) {
		const candidate = await open();
		const { contents, panel, state } = candidate;
		// loadURL does not fire the cancelable renderer event on the native path.
		await contents.loadURL(destination(candidate));
		assert.equal(await panel.observation, null);
		assert.equal(state.reads, 1);
	}
});

test("session mismatch, replaced document and a covering sibling cannot be accepted", async () => {
	for (const change of [
		(c) => {
			c.contents.session = defaultSession;
		},
		(c) => {
			c.contents.mainFrame.url = "data:text/html,other";
		},
		(c) => {
			c.owner.contentView.addChildView({ other: true });
		},
	]) {
		const candidate = await open();
		change(candidate);
		assert.equal(await candidate.panel.capture(), null);
		submit(candidate);
		assert.equal(await candidate.panel.observation, null);
		assert.equal(candidate.state.reads, 1);
	}
});

test("changed or expired canonical reads and replay across new documents are refused", async () => {
	for (const change of [
		(c) => {
			c.row.questions[0].options.reverse();
		},
		(c) => {
			c.state.now = c.row.expires_at;
		},
	]) {
		const candidate = await open();
		change(candidate);
		submit(candidate);
		assert.equal(await candidate.panel.observation, null);
		assert.equal(candidate.state.reads, 2);
	}
	const first = await open();
	first.panel.close();
	await first.panel.observation;
	const second = await open();
	assert.notEqual(first.url, second.url);
	submit(second, { url: first.url });
	assert.equal(await second.panel.observation, null);
	assert.equal(second.state.reads, 1);
});

test("an owned frame with malformed or extra fields cannot reach the canonical reread", async () => {
	for (const suffix of ["&choice=1", "&text=unshown", "#fragment"]) {
		const candidate = await open();
		submit(candidate, { url: `${candidate.url}${suffix}` });
		assert.equal(await candidate.panel.observation, null);
		assert.equal(candidate.state.reads, 1);
	}
});

// A single CJS bundle exercises the actual alternate entry and its broker in
// one main-process context. Only Electron and the regular app bootstrap are
// doubled: a stub lock records which paths the real entry hands to startup.
const candidateEntry = await build({
	stdin: {
		contents: `
			import "./scripts/fixtures/ask-panel-native-candidate/entry";
			export { openInertAskPanel } from "./src/main/ask-panel-native";
			// Return an array from the candidate's realm for its strict preload check.
			export const emptyPreloads = () => [];
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "cjs",
	platform: "node",
	write: false,
	plugins: [
		electronContractDouble,
		{
			name: "record-app-bootstrap",
			setup(build) {
				build.onResolve({ filter: PRODUCT_MAIN_IMPORT }, () => ({
					path: "product-main",
					namespace: "bootstrap",
				}));
				build.onLoad({ filter: ANY_MODULE, namespace: "bootstrap" }, () => ({
					contents:
						'import { app } from "electron"; app.requestSingleInstanceLock();',
				}));
			},
		},
	],
});

function candidateLaunch(t, options = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "lop-ask-panel-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const profile = join(root, "profile");
	const home = join(root, "home");
	for (const leaf of ["home", "config", "logs"]) {
		mkdirSync(join(root, leaf), { mode: 0o700 });
	}
	if (options.makeProfile) options.makeProfile(profile, home);
	else mkdirSync(profile, { mode: 0o700 });
	const argv = [
		"/qa-pinned/Electron",
		`${process.cwd()}/dist/ask-panel-native-candidate/main/index.js`,
		options.windowArg ?? "--window-mode=headless",
		MOCK_KEYCHAIN_SWITCH,
		...(options.extraArgv?.(profile) ?? []),
	];
	const backend = "http://127.0.0.1:43123";
	const env = Object.freeze({
		HOME: home,
		LOCAL_OPERATOR_CONFIG_DIR: join(root, "config"),
		LOCAL_OPERATOR_LOG_DIR: join(root, "logs"),
		LOCAL_OPERATOR_UI_ASK_PANEL_CANDIDATE_ROOT: root,
		LOCAL_OPERATOR_UI_ATTACH_BACKEND_URL: backend,
		LOCAL_OPERATOR_DESKTOP_TOKEN: "native-ask-fixture-abcd",
		VITE_LOCAL_OPERATOR_API_URL: backend,
		VITE_DISABLE_BACKEND_MANAGER: "true",
		LOCAL_OPERATOR_UI_TELEMETRY: "off",
		LOCAL_OPERATOR_NO_NOTIFICATIONS: "1",
		...options.env,
	});
	const calls = [];
	const paths = { userData: home, sessionData: home };
	const effective = options.effective ?? ["use-mock-keychain"];
	const { promise: finished, resolve: finish } = Promise.withResolvers();
	const app = Object.assign(new EventEmitter(), {
		exit: (code) => finish(code),
		quit: () => finish(0),
		isPackaged: false,
		isReady: () => options.ready === true,
		hasSingleInstanceLock: () => options.locked === true,
		commandLine: { hasSwitch: (flag) => effective.includes(flag) },
		setPath(name, value) {
			calls.push(["set", name, value]);
			if (name !== options.ignoredOverride) paths[name] = value;
		},
		getPath(name) {
			calls.push(["get", name, paths[name]]);
			return paths[name];
		},
		requestSingleInstanceLock() {
			calls.push(["lock", paths.userData, paths.sessionData]);
		},
	});
	const module = { exports: {} };
	const logs = [];
	function start() {
		// Node creates argv in the main realm; make its mock local to the VM
		// too, so strict equality tests Electron facts, not array prototypes.
		const program = `"use strict"; const process = Object.freeze({ ...launchProcess, argv: Object.freeze([...launchProcess.argv]) });\n${candidateEntry.outputFiles[0].text}`;
		runInNewContext(program, {
			__askPanelNativeTestElectron: {
				...globalThis.__askPanelNativeTestElectron,
				app,
			},
			module,
			require: createRequire(import.meta.url),
			__dirname: join(root, "main"),
			launchProcess: {
				versions: { electron: "double" },
				platform: "darwin",
				argv,
				env,
				cwd: () => root,
				getuid: () => statSync(root).uid,
				exit: (code) => {
					throw new Error(`process.exit(${code})`);
				},
			},
			console: { error: (message) => logs.push(message) },
			Buffer,
			URL,
			URLSearchParams,
			setImmediate,
		});
		return module.exports;
	}
	return { start, calls, logs, profile, root, app, finished };
}

const posixOnly = { skip: process.platform === "win32" };
test(
	"documented scratch launch binds both Electron paths before the app lock and reaches the broker",
	posixOnly,
	async (t) => {
		const { start, profile, calls, logs, app } = candidateLaunch(t);
		const { openInertAskPanel: openFromEntry } = start();
		assert.deepEqual(calls, [
			["set", "userData", profile],
			["set", "sessionData", profile],
			["get", "userData", profile],
			["get", "sessionData", profile],
			["lock", profile, profile],
		]);
		assert.equal(app.listenerCount("browser-window-created"), 1);
		assert.deepEqual(logs, []);
		const { owner, host, address, state } = fixture();
		const panel = await openFromEntry(owner, host, address);
		assert.ok(panel, "broker uses the same original argv and env as preflight");
		try {
			assert.equal(state.reads, 1);
			assert.equal(owner.contentView.children.length, 1);
		} finally {
			panel.close();
		}
		assert.equal(await panel.observation, null);
	},
);

// Drive the compiled fixture's registered callbacks, not a standalone log
// formatter: the same exception class must distinguish different invariants.
for (const [stage, errorClass, captureFailure, rejection] of [
	["owner-window", "ERR_ASSERTION"],
	["effective-profile", "ERR_ASSERTION"],
	["renderer-bootstrap", "ERR_ASSERTION"],
	["child-mount", "ERR_ASSERTION"],
	["child-frame", "ERR_ASSERTION"],
	["child-capture", "ERR_ASSERTION", "empty"],
	[
		"child-capture",
		"ERR_ASSERTION",
		"reject-no-surface",
		new Error(NO_CAPTURE_SURFACE),
	],
	[
		"child-capture",
		"ERR_ASSERTION",
		"reject",
		new Error(`${NO_CAPTURE_SURFACE}: synthetic private payload`),
	],
	["capture-write", "fixture_error"],
	["negative-nav", "ERR_ASSERTION"],
	["receipt-write", "fixture_error"],
	["success", null],
]) {
	const label = captureFailure ? `${stage} / ${captureFailure}` : stage;
	test(`candidate inspection: ${label}`, posixOnly, async (t) => {
		const { start, root, app, logs, finished } = candidateLaunch(t);
		const { emptyPreloads } = start();
		const { owner } = fixture();
		owner.isVisible = () => stage === "owner-window";
		owner.isFocusable = () => false;
		owner.isDestroyed = () => stage === "child-mount";
		const renderer =
			stage === "renderer-bootstrap" ? "wrong.html" : "index.html";
		owner.webContents.mainFrame.url = pathToFileURL(
			join(root, "renderer", renderer),
		).href;
		if (stage === "effective-profile") app.getPath = () => root;
		const png = join(root, "ask-panel-child.png");
		const receipt = join(root, "ask-panel-native-receipt.json");
		if (stage === "capture-write") writeFileSync(png, "existing");
		let captureCalls = 0;
		let childLoads = 0;
		owner.contentView.addChildView = function addChildView(view) {
			this.children.push(view);
			const contents = view.webContents;
			contents.session.getPreloadScripts = emptyPreloads;
			if (stage === "child-frame") {
				const setVisible = view.setVisible.bind(view);
				view.setVisible = (visible) => {
					setVisible(visible);
					// The broker already pinned the frame before showing the child.
					if (visible) contents.mainFrame.frameToken = "replaced-frame";
				};
			}
			contents.capturePage = async () => {
				captureCalls++;
				if (rejection) throw rejection;
				return {
					isEmpty: () => captureFailure === "empty",
					toPNG: () => Buffer.from("fake PNG"),
					getSize() {
						if (stage === "receipt-write") {
							throw Object.assign(new Error("synthetic private payload"), {
								code: "synthetic private code",
							});
						}
						return { width: 800, height: 600 };
					},
				};
			};
			const load = contents.loadURL.bind(contents);
			contents.loadURL = async (url) => {
				childLoads++;
				await load(url);
				// Model transport refusal after the real broker sees the event.
				if (
					(stage === "receipt-write" || stage === "success") &&
					url.startsWith(ASK_PANEL_NAVIGATION_SUBMIT)
				)
					throw new Error("fixture refusal");
			};
		};
		app.emit("browser-window-created", {}, owner);
		owner.webContents.emit("did-finish-load");
		assert.equal(await finished, errorClass ? 1 : 0);
		assert.deepEqual(
			logs,
			errorClass
				? [
						`[ask-panel-candidate] failed: ${stage} ${errorClass}`,
						...(captureFailure
							? [`[ask-panel-candidate] capture outcome: ${captureFailure}`]
							: []),
					]
				: [],
		);
		if (errorClass) {
			assert.equal(existsSync(receipt), false);
			if (captureFailure) {
				assert.equal(captureCalls, 1, "capture is not retried");
				assert.equal(childLoads, 1, "only the initial document loaded");
				assert.equal(existsSync(png), false);
			}
			if (stage === "capture-write")
				assert.equal(readFileSync(png, "utf8"), "existing");
		} else {
			assert.equal(captureCalls, 1);
			assert.equal(childLoads, 2, "initial load followed by the negative");
			assert.equal(readFileSync(png, "utf8"), "fake PNG");
			const result = JSON.parse(readFileSync(receipt, "utf8"));
			assert.equal(result.programmaticLoad, "refused");
			assert.equal(result.canonicalAskReads, 1);
			assert.equal(result.humanSubmit, "not exercised");
		}
	});
}

for (const [label, options] of [
	[
		"old required --user-data-dir",
		{ extraArgv: (path) => [`--user-data-dir=${path}`] },
	],
	[
		"Chromium-only profile switch",
		{ effective: ["use-mock-keychain", "user-data-dir"] },
	],
	[
		"Chromium-only debugger",
		{ effective: ["use-mock-keychain", "remote-debugging-pipe"] },
	],
	["driver environment", { env: { LOCAL_OPERATOR_UI_DEV_DRIVER: "1" } }],
	["normal window mode", { windowArg: "--window-mode=normal" }],
	["missing mock keychain", { effective: [] }],
	["missing profile", { makeProfile: () => {} }],
	["symlink profile", { makeProfile: (path, home) => symlinkSync(home, path) }],
	["profile is a file", { makeProfile: (path) => writeFileSync(path, "") }],
	[
		"shared profile",
		{
			makeProfile(path) {
				mkdirSync(path);
				chmodSync(path, 0o755);
			},
		},
	],
	["already ready", { ready: true }],
	["instance already locked", { locked: true }],
	["wrong effective userData", { ignoredOverride: "userData" }],
	["wrong effective sessionData", { ignoredOverride: "sessionData" }],
]) {
	test(
		`preflight refuses ${label} before the regular app bootstrap`,
		posixOnly,
		(t) => {
			const { start, calls, logs, app } = candidateLaunch(t, options);
			assert.throws(start, { message: "process.exit(2)" });
			assert(!calls.some(([action]) => action === "lock"));
			assert.equal(app.listenerCount("browser-window-created"), 0);
			assert.deepEqual(logs, [
				"[ask-panel-candidate] refused: isolated launch contract not met",
			]);
			if (!options.ignoredOverride) assert.deepEqual(calls, []);
		},
	);
}

test("launch and attached drivers are refused before any canonical read", async () => {
	const { owner, host, address, state } = fixture();
	const views = doubles.created.length;
	doubles.flags.add("remote-debugging-pipe");
	try {
		assert.equal(await openInertAskPanel(owner, host, address), null);
	} finally {
		doubles.flags.clear();
	}
	owner.webContents.driven = true;
	assert.equal(await openInertAskPanel(owner, host, address), null);
	assert.equal(state.reads, 0);
	assert.equal(doubles.created.length, views);
});

test("a driver or a new document appearing during the freshness read loses the lease", async () => {
	for (const mutate of [
		(c) => {
			c.contents.driven = true;
		},
		(c) => {
			c.contents.emit("did-navigate-in-page");
		},
	]) {
		const fix = fixture();
		const read = fix.host.readAsks;
		const latch = Promise.withResolvers();
		fix.host.readAsks = async () => {
			const response = await read();
			if (fix.state.reads === 2) await latch.promise;
			return response;
		};
		const candidate = await open(fix);
		submit(candidate);
		assert.equal(candidate.state.reads, 2);
		mutate(candidate);
		latch.resolve();
		assert.equal(await candidate.panel.observation, null);
	}
});

test("a second owner cannot stack a child while the first canonical read is pending", async () => {
	const first = fixture();
	const latch = Promise.withResolvers();
	const read = first.host.readAsks;
	first.host.readAsks = () => latch.promise.then(read);
	const opening = openInertAskPanel(first.owner, first.host, first.address);
	const second = fixture();
	assert.equal(
		await openInertAskPanel(second.owner, second.host, second.address),
		null,
	);
	assert.equal(second.state.reads, 0);
	latch.resolve();
	const panel = await opening;
	assert.ok(panel);
	panel.close();
	await panel.observation;
	const after = await open(second);
	assert.notEqual(after.contents.session, first.owner.webContents.session);
	after.panel.close();
	await after.panel.observation;
});

test("the ordinary build has no caller and packages only the normal out tree", () => {
	const sourceFiles = readdirSync("src", { recursive: true }).filter((file) =>
		SOURCE_FILE.test(file),
	);
	for (const file of sourceFiles) {
		if (file === "main/ask-panel-native.ts") continue;
		assert.doesNotMatch(
			readFileSync(join("src", file), "utf8"),
			CANDIDATE_REFERENCE,
			file,
		);
	}
	assert.doesNotMatch(
		readFileSync("electron.vite.config.js", "utf8"),
		CANDIDATE_REFERENCE,
	);
	const manifest = JSON.parse(readFileSync("package.json", "utf8"));
	assert.equal(manifest.main, "./out/main/index.js");
	assert.deepEqual(
		manifest.files.filter((entry) => TEST_OUTPUT.test(entry)),
		[],
	);
	assert.deepEqual(
		manifest.build.files.filter((entry) => INCLUDED_TEST_OUTPUT.test(entry)),
		[],
	);
});
