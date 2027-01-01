import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build, transformSync } from "esbuild";
import {
	isInsideAppBundle,
	pythonChildEnv,
	withoutInheritedPythonEnv,
} from "./python-child-env.mjs";

/**
 * Contract checks for the interpreter environment the app spawns python with.
 *
 * Why these cases: the app bundles a standalone CPython as an `extraResource`,
 * so the stdlib the backend venv runs on lives inside the code-sealed `.app`.
 * CPython writes `__pycache__/*.pyc` beside the sources it imports, and every
 * one of those writes breaks the signature ShipIt validates before an in-place
 * update - measured on the operator's installed 0.17.3: 308 `file added:` and 3
 * `file modified:` violations, all of them `.pyc`. `PYTHONPYCACHEPREFIX` is what
 * redirects those writes, and this is the test that it is actually set, that it
 * is never set to somewhere inside the bundle, and that nothing else in the
 * spawn environment is disturbed by setting it.
 *
 * Bundled from the shipped TypeScript in memory, the same way the update and
 * renderer contract tests do, so this is a test of the code that ships.
 */

const bundle = await build({
	stdin: {
		contents: 'export * from "./src/main/python-bytecode-cache";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const cache = await import(
	`data:text/javascript;base64,${Buffer.from(
		bundle.outputFiles[0].text,
	).toString("base64")}`
);
/**
 * The backend path decision, bundled the same way: which environment an instance
 * uses is what decides whether an unpackaged run can write into the packaged
 * app's bundle at all.
 */
const pathsBundle = await build({
	stdin: {
		contents: 'export * from "./src/main/backend/venv-paths";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const venvPaths = await import(
	`data:text/javascript;base64,${Buffer.from(
		pathsBundle.outputFiles[0].text,
	).toString("base64")}`
);
const {
	DEV_VENV_DIR_NAME,
	PACKAGED_VENV_DIR_NAME,
	VENV_PATH_ENV,
	isUnpreparedVenvPath,
	legacyEnvironmentReport,
	legacyEnvironmentsAllowAppUpdate,
	managedVenvPath,
	venvInterpreter,
} = venvPaths;

const {
	VENV_BYTECODE_GUARD_FILE,
	ensureVenvBytecodeGuard,
	PYTHON_BYTECODE_CACHE_DIR_NAME,
	pythonBytecodeCacheDir,
	venvBytecodeGuardSource,
	withPythonBytecodeCache,
} = cache;

/** The userData directory a packaged macOS run would hand in. */
const USER_DATA =
	"/Users/someone/Library/Application Support/local-operator-ui";

test("the cache directory is a child of userData, never of the bundle", () => {
	const dir = pythonBytecodeCacheDir(USER_DATA);
	assert.equal(dir, `${USER_DATA}/${PYTHON_BYTECODE_CACHE_DIR_NAME}`);

	// The property that matters, stated as a test rather than as a convention:
	// userData is outside the `.app` on every platform, which is why the cache
	// lives there rather than in the OS temp directory the app also owns.
	assert.ok(!dir.includes(".app"), `${dir} is not inside a bundle`);
});

test("the prefix is set when the environment has none", () => {
	const env = withPythonBytecodeCache({ PATH: "/usr/bin" }, USER_DATA);
	assert.equal(env.PYTHONPYCACHEPREFIX, pythonBytecodeCacheDir(USER_DATA));
});

test("every other variable survives, and the input is not mutated", () => {
	const original = {
		PATH: "/opt/homebrew/bin:/usr/bin",
		HOME: "/Users/someone",
		LOCAL_OPERATOR_DESKTOP_TOKEN: "token",
		PYTHONHASHSEED: "0",
	};
	const env = withPythonBytecodeCache(original, USER_DATA);
	assert.deepEqual(
		{
			...env,
			PYTHONPYCACHEPREFIX: undefined,
			PYTHONDONTWRITEBYTECODE: undefined,
		},
		{
			...original,
			PYTHONPYCACHEPREFIX: undefined,
			PYTHONDONTWRITEBYTECODE: undefined,
		},
	);
	assert.notEqual(env, original);
	assert.deepEqual(original, {
		PATH: "/opt/homebrew/bin:/usr/bin",
		HOME: "/Users/someone",
		LOCAL_OPERATOR_DESKTOP_TOKEN: "token",
		PYTHONHASHSEED: "0",
	});
});

test("the refusal is set beside the redirect, and overrides a stale falsy value", () => {
	// The two travel together because each answers a case the other does not: the
	// prefix decides where a write goes (so it fails open when the value is
	// relative, unwritable or dropped), and the flag means no write is attempted
	// at all. CPython was measured for the two falsy spellings - `0` and the empty
	// string - and both left `sys.dont_write_bytecode` False, which is exactly the
	// state a stray `export PYTHONDONTWRITEBYTECODE=0` in a shell rc would put
	// every python the app spawns into.
	for (const value of [undefined, "0", "", "  "]) {
		const env = withPythonBytecodeCache(
			{ PYTHONDONTWRITEBYTECODE: value },
			USER_DATA,
		);
		assert.equal(
			env.PYTHONDONTWRITEBYTECODE,
			"1",
			`an inherited ${JSON.stringify(value)} must not re-enable bytecode writes`,
		);
	}

	// And the flag alone is not the answer either: a prefix that points into a
	// bundle is replaced in the same call, so the pair is what a spawn receives
	// whichever way it is called.
	const env = withPythonBytecodeCache(
		{ PYTHONPYCACHEPREFIX: INSIDE_BUNDLE_PREFIX },
		USER_DATA,
	);
	assert.equal(env.PYTHONDONTWRITEBYTECODE, "1");
	assert.equal(env.PYTHONPYCACHEPREFIX, pythonBytecodeCacheDir(USER_DATA));
});

test("an undefined value in the environment is passed through, not dropped", () => {
	// `process.env` on Windows carries `=C:` style keys with undefined values, and
	// dropping one on the way into a spawn environment is a behaviour change in
	// the backend's PATH handling rather than a tidy-up.
	const env = withPythonBytecodeCache(
		{ PATH: "/usr/bin", OMITTED: undefined },
		USER_DATA,
	);
	assert.ok("OMITTED" in env);
	assert.equal(env.OMITTED, undefined);
});

test("a prefix the operator set outside a bundle is respected", () => {
	// They already solved this problem for themselves. Rewriting their value
	// would move their bytecode somewhere they did not ask for.
	const env = withPythonBytecodeCache(
		{ PYTHONPYCACHEPREFIX: "/Users/someone/pycache" },
		USER_DATA,
	);
	assert.equal(env.PYTHONPYCACHEPREFIX, "/Users/someone/pycache");
});

test("a prefix pointing inside a .app bundle is replaced", () => {
	// Reachable in practice, not hypothetical: the backend service sources the
	// operator's shell rc files, so one `export` there would otherwise be
	// inherited by every python the app spawns - and this is the value that
	// reproduces the bug the module exists to prevent.
	const inBundle = [
		"/Applications/Local Operator.app/Contents/Resources/python_aarch64/pycache",
		"/private/var/folders/x/T/Some.app/Contents/Resources/pycache",
	];
	for (const value of inBundle) {
		const env = withPythonBytecodeCache(
			{ PYTHONPYCACHEPREFIX: value },
			USER_DATA,
		);
		assert.equal(env.PYTHONPYCACHEPREFIX, pythonBytecodeCacheDir(USER_DATA));
	}

	// A directory merely named `.app`-ish is not a bundle, so it stays: the test
	// is on whole path segments, and a substring test would rewrite a path the
	// operator deliberately chose.
	const notABundle = withPythonBytecodeCache(
		{ PYTHONPYCACHEPREFIX: "/Users/someone/appcache" },
		USER_DATA,
	);
	assert.equal(notABundle.PYTHONPYCACHEPREFIX, "/Users/someone/appcache");
});

test("a relative prefix is replaced, because it resolves against the writer's cwd", () => {
	// The docstring always said the redirect "protects the bundle only while the
	// value is absolute"; the code kept such a value, and `insideAppBundle` could
	// not catch it because a relative path carries no `.app` segment. Measured on
	// this machine with the cwd inside a bundle's own python directory:
	//
	//   env -u PYTHONDONTWRITEBYTECODE PYTHONPYCACHEPREFIX=relcache \
	//     python3 -c "import encodings"
	//
	// wrote `<cwd>/relcache/opt/homebrew/.../__init__.cpython-314.pyc` - into the
	// very tree this module keeps bytecode out of. So every relative spelling is
	// replaced with the app's own cache directory, exactly like an in-bundle value.
	for (const value of [
		"relcache",
		"cache",
		"./relcache",
		"../pycache",
		"../Resources/python_aarch64/pycache",
	]) {
		const env = withPythonBytecodeCache(
			{ PYTHONPYCACHEPREFIX: value },
			USER_DATA,
		);
		assert.equal(
			env.PYTHONPYCACHEPREFIX,
			pythonBytecodeCacheDir(USER_DATA),
			value,
		);
	}
});

test("an empty or whitespace-only prefix is treated as unset", () => {
	// Measured, not assumed: a copy of the shipped 0.17.0 interpreter tree goes
	// from 3 `.pyc` to 20 with `PYTHONPYCACHEPREFIX=` and to 23 with
	// `PYTHONPYCACHEPREFIX=" "` - both write into the bundle, which an empty
	// value makes CPython fall back to. Preserving either would leave the bug in
	// place while looking like the operator's own setting.
	for (const value of ["", "  "]) {
		const env = withPythonBytecodeCache(
			{ PYTHONPYCACHEPREFIX: value },
			USER_DATA,
		);
		assert.equal(env.PYTHONPYCACHEPREFIX, pythonBytecodeCacheDir(USER_DATA));
	}
});

// ---------------------------------------------------------------------------
// The wiring, not the helper: the spawn sites, the belt, the shipped scripts
// ---------------------------------------------------------------------------
//
// Why these cases exist: the helper above is a pure function, and a green suite
// for a pure function says nothing about whether the app calls it. Measured
// (review R2): deleting the application from `backend-service.ts` left the whole
// desktop suite green - 447 of 447 - with the original bug fully restored, so
// the PR's central claim ("every process that can run the bundled interpreter
// gets the prefix") was the one thing untested. These cases bind the
// application: the environment each spawn is handed, the shell environment the
// loaders leave behind, and the defaults the shipped install scripts carry.

/**
 * The process's own copy of the value this module exists to prevent.
 *
 * A value pointing inside the bundle is not hypothetical: the backend service
 * sources the operator's shell rc files, so one stray `export` there reaches
 * every python the app runs. Using it as the seed here is what makes the
 * assertions below prove a *replacement* rather than a gap being filled.
 */
const INSIDE_BUNDLE_PREFIX =
	"/Applications/Local Operator.app/Contents/Resources/python_aarch64/pycache";

/** Temp paths the stubbed Electron `app.getPath` hands the bundled module. */
const PATHS = { home: null, userData: null, appData: null, temp: tmpdir() };

/**
 * The spawn environment is `scripts/python-child-env.mjs`, shared with every
 * other harness in this tree that starts a real interpreter. It moved out of
 * this file at review round 1: the incident's mechanism - a `PYTHON*` variable
 * inherited from the shell that runs the suite - was still live in three other
 * halves of the same `pnpm test:desktop` run, and a rule only one file keeps is
 * a rule the next file does not have. The cases below pin the helper's own
 * contract, and the enumeration at the bottom of this file pins every site in
 * `scripts/` that starts one.
 */
/**
 * The incident's own environment, for one deliberate spawn in this file.
 *
 * This is the fixture arm of the hostile-prefix case: a real interpreter handed
 * an inherited-prefix-shaped environment that points inside a bundle, which is
 * how 19 `.pyc` reached the operator's installed app. It exists so the case is
 * not vacuous - a fixture nothing ever writes to proves nothing about a spawn
 * that leaves it alone - and it is the file's ONE permitted way to name an
 * in-bundle prefix: the target is always a `Fake.app` built under the test's tmp
 * directory, never an installed application, and the spawn-site table below
 * names the single call site allowed to use it.
 */
function hostileFixtureEnv(bundleCacheDir) {
	return {
		...withoutInheritedPythonEnv(),
		PYTHONPYCACHEPREFIX: bundleCacheDir,
	};
}

/**
 * The property every prefix this suite asserts on has to hold.
 *
 * Not "the app's own cache directory": `withPythonBytecodeCache` deliberately
 * KEEPS an operator's absolute prefix that is outside every bundle, and an
 * agent shell already carries one - so the invariant the cases below assert is
 * the one the module exists for. The userData assertion belongs to the unit
 * cases above, where the input is a value the test itself wrote.
 */
function assertUsablePrefix(prefix, label) {
	if (typeof prefix !== "string" || prefix.length === 0) {
		throw new Error(`${label}: expected a prefix, got ${String(prefix)}`);
	}
	assert.ok(isAbsolute(prefix), `${label}: ${prefix} must be absolute`);
	assert.ok(
		!isInsideAppBundle(prefix),
		`${label}: ${prefix} is inside a bundle`,
	);
}

/** Every `.pyc` under `dir`, as paths relative to it, or `[]` if it is absent. */
function pycFilesUnder(dir) {
	const found = [];
	if (!existsSync(dir)) return found;
	const walk = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const child = join(current, entry.name);
			if (entry.isDirectory()) walk(child);
			else if (entry.name.endsWith(".pyc")) found.push(relative(dir, child));
		}
	};
	walk(dir);
	return found.sort();
}

/**
 * Resolve the app's own `?raw` script imports.
 *
 * The install scripts ship as strings Vite inlines (`./x.sh?raw`), so both
 * bundles here resolve that same specifier instead of re-reading the files: a
 * second copy of the text can agree with itself while the shipped one does not.
 */
const rawInstallScriptPlugin = {
	name: "raw-install-scripts",
	setup(builder) {
		builder.onResolve({ filter: /\.(sh|ps1)\?raw$/ }, (args) => ({
			path: resolve(args.resolveDir, args.path.replace(/\?raw$/, "")),
			namespace: "raw-install-script",
		}));
		builder.onLoad(
			{ filter: /.*/, namespace: "raw-install-script" },
			(args) => ({
				contents: readFileSync(args.path, "utf8"),
				loader: "text",
			}),
		);
	},
};

let mainProcessPromise = null;
let mainProcessBundleDir = null;
let installScriptsPromise = null;

/**
 * The shipped main-process modules that can run python - `backend-service`
 * (both spawn sites), `backend-installer` (the install script that creates the
 * venv) and `update-service` (the `pip show` / `pip install` probes) - bundled
 * together in memory with Electron stubbed instead of launched, the same
 * fixture shape `update-robustness.test.mjs` uses for the banner, because what
 * is under test is the environment a spawn is handed rather than a window.
 *
 * `spawn` is replaced by a recorder that starts nothing: these assertions must
 * never start a real backend on the operator's machine, and the options the
 * spawn is handed are the subject. `exec`, `execFile` and the rest stay real,
 * so the shell-environment loader and the update service's own probe run for
 * real against stubs rather than being simulated.
 */
async function loadMainProcess() {
	if (!mainProcessPromise) {
		mainProcessPromise = (async () => {
			PATHS.home = mkdtempSync(join(tmpdir(), "lo-bytecode-home-"));
			process.resourcesPath ??= join(PATHS.home, "resources");
			PATHS.userData = mkdtempSync(join(tmpdir(), "lo-bytecode-userdata-"));
			PATHS.appData = PATHS.userData;
			globalThis.__loTestPaths = PATHS;
			globalThis.__loSpawns = [];

			// The main-process graph reaches CJS dependencies (dotenv, zod), which
			// esbuild's ESM output cannot `require` without this shim.
			// The shim CJS dependencies need, plus one interception: the installer
			// reaches Electron through a bare `require("electron")` inside a method,
			// which esbuild's resolver never sees, so the runtime require has to be
			// pointed at the same stubbed module the graph got.
			const banner = {
				js: [
					'import { createRequire as __loCreateRequire } from "node:module";',
					"const __loRequire = __loCreateRequire(import.meta.url);",
					'const require = (id) => (id === "electron" && globalThis.__loElectronFixture ? globalThis.__loElectronFixture : __loRequire(id));',
					// Electron runs the main process as CJS, so the shipped modules use
					// `__dirname` freely; an ESM bundle has to define it. Nothing under
					// test reads through it - it names the installer window's own
					// preload and renderer files, which the BrowserWindow stub ignores.
					"const __dirname = process.cwd();",
					'const __filename = "";',
				].join(" "),
			};
			const electronFixture = `
				const paths = globalThis.__loTestPaths;
				export const app = {
					// A getter rather than a literal, so a test can put the app on the
					// other side of the seal's packaged/dev decision: the installer reads
					// this at construction, and the seal is gated on it.
					get isPackaged() {
						return globalThis.__loTestAppIsPackaged ?? true;
					},
					getPath: (name) => paths[name] ?? paths.userData,
					getVersion: () => "0.0.0-test",
					getName: () => "Local Operator",
					getAppPath: () => process.cwd(),
					whenReady: async () => {},
					on: () => app,
					once: () => app,
					quit: () => {},
					relaunch: () => {},
					/* Recorded: "the app left" is the answer the close handler owes a parked
					   run, and there is no other way to see it from here. */
					exit: (code) => { globalThis.__loExitCode = code; },
					isReady: () => true,
					commandLine: { appendSwitch: () => {} },
					setAsDefaultProtocolClient: () => true,
					requestSingleInstanceLock: () => true,
					releaseSingleInstanceLock: () => {},
				};
				/*
				 * RECORDED, not ignored (review R2-1). The setup window's Retry and its
				 * Cancel are ipcMain.on handlers, and a harness that swallows them can
				 * only assert that the channels exist - which is how a Retry that did
				 * nothing shipped twice, through two remediation rounds, while every test
				 * passed. Recording is inert for every other case: nothing here invokes a
				 * handler.
				 */
				export const ipcMain = {
					handle: () => {},
					on: (channel, handler) => { (globalThis.__loIpcHandlers ??= {})[channel] = handler; },
					once: () => {},
					removeHandler: () => {},
					removeAllListeners: () => {},
				};
				export class BrowserWindow {
					constructor() {
						/*
						 * The window's own listeners and everything it is sent are recorded:
						 * the failure state, the Retry's answer and the close handler are all
						 * observable only through this surface, and the two review rounds that
						 * found them broken did it by reading source.
						 */
						this.handlers = {};
						this.webContents = {
							send: (channel, payload) => { (globalThis.__loSent ??= []).push({ channel, payload }); },
							isDestroyed: () => false,
							on: () => {}, once: () => {}, setWindowOpenHandler: () => {},
						};
						(globalThis.__loWindows ??= []).push(this);
					}
					isDestroyed() { return false; }
					on(event, handler) { (this.handlers[event] ??= []).push(handler); return this; }
					once() { return this; }
					loadURL() {}
					loadFile() {}
					setMenuBarVisibility() {}
					show() {}
					showInactive() {}
					isMinimized() { return false; }
					focus() {}
					close() {}
					destroy() {}
					isVisible() { return false; }
					static getAllWindows() { return []; }
					static getFocusedWindow() { return null; }
				}
				export const dialog = {
					showMessageBox: async (options) => {
						(globalThis.__loDialogs ??= []).push(options);
						return { response: globalThis.__loDialogResponse ?? 0 };
					},
					showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
					showErrorBox: (title, content) => { (globalThis.__loErrorBoxes ??= []).push({ title, content }); },
				};
				export const shell = { openExternal: async () => {}, openPath: async () => {} };
				export const nativeTheme = { shouldUseDarkColors: false, on: () => {} };
				export const screen = { getPrimaryDisplay: () => ({ id: 1, size: { width: 100, height: 100 } }), getAllDisplays: () => [], on: () => {} };
				export const systemPreferences = { getMediaAccessStatus: () => "granted", askForMediaAccess: async () => true };
				export const desktopCapturer = { getSources: async () => [] };
				export const safeStorage = { isEncryptionAvailable: () => false, encryptString: () => Buffer.from(""), decryptString: () => "" };
				export class Notification { static isSupported() { return false; } show() {} }
				export const Menu = { setApplicationMenu: () => {}, buildFromTemplate: () => ({}) };
				export const session = { defaultSession: { webRequest: { onHeadersReceived: () => {} } } };
				/*
				 * The update service's pre-flight gate and its wake-armed check read
				 * these two, and a fixture without them fails the BUNDLE rather than a
				 * case ("No matching export"). net.isOnline answers reachable unless a
				 * case says otherwise through the same global the rest of the fixture
				 * uses; powerMonitor records its listener so nothing is dropped.
				 */
				export const net = { isOnline: () => globalThis.__loTestNetIsOnline ?? true };
				export const powerMonitor = {
					on: (event, handler) => {
						(globalThis.__loPowerMonitorHandlers ??= {})[event] = handler;
						return powerMonitor;
					},
				};
				globalThis.__loElectronFixture = { app, ipcMain, BrowserWindow, dialog, shell, nativeTheme, screen, systemPreferences, desktopCapturer, safeStorage, Notification, Menu, session, net, powerMonitor };
			`;
			// The child-process seam. Only `spawn` is replaced: `which
			// local-operator` and the shell-rc sourcing run for real (or, where the
			// test stubs a probe, are stubbed on the instance rather than here).
			const childProcessFixture = `
				import { createRequire as __loRecorderRequire } from "node:module";
				import { EventEmitter } from "node:events";
				const __loReal = __loRecorderRequire(import.meta.url)("node:child_process");
				export const spawn = (cmd, args, options) => {
					const child = new EventEmitter();
					child.pid = 4242;
					child.exitCode = null;
					child.signalCode = null;
					child.stdout = new EventEmitter();
					child.stderr = new EventEmitter();
					child.kill = (signal) => { child.signalCode = signal; queueMicrotask(() => child.emit("exit", null, signal)); return true; };
					child.unref = () => {};
					/* The child is handed back with the call, so a case can drive the flow
					   the app actually has: a real exit code, real stderr. */
					globalThis.__loSpawns.push({ cmd, args, options, child });
					return child;
				};
				export const exec = __loReal.exec;
				export const execFile = __loReal.execFile;
				export const execSync = __loReal.execSync;
				export const execFileSync = __loReal.execFileSync;
				export const spawnSync = __loReal.spawnSync;
				export const fork = __loReal.fork;
				export default { ...__loReal, spawn };
			`;
			const fixture = (contents) => ({ contents, loader: "js" });

			const bundle = await build({
				stdin: {
					contents:
						'export * from "./src/main/backend/backend-service"; export * from "./src/main/backend/backend-installer"; export * from "./src/main/update-service"; export { LAUNCHER_EXIT_DEADLINE_MS, createHeadlessFirstRunSetup, runHeadlessFirstRunAttempt } from "./src/main/window-mode"; export { LAUNCHER_PROBE_WORST_MS, INTERPRETER_RESOLUTION_WORST_MS } from "./src/main/backend/owned-serve-launch"; export { OWNED_RECORD_WINDOW_MS, PROBE_TIMEOUT_MS } from "./src/main/backend/discovery"; export { SHELL_PATH_TIMEOUT_MS, SHELL_PATH_ANSWER_GRACE_MS } from "./src/main/shell-path";',
					resolveDir: process.cwd(),
				},
				bundle: true,
				format: "esm",
				platform: "node",
				write: false,
				// The graph also reaches CJS dependencies (dotenv, zod), which
				// esbuild's ESM output cannot `require` without this shim.
				banner,
				plugins: [
					rawInstallScriptPlugin,
					{
						name: "electron-and-spawn-fixtures",
						setup(builder) {
							// Launch identity has real-child coverage in owned-serve-lifecycle;
							// this fixture measures the spawn environment, not installation.
							// A direct test export of the real timing constants is safe; only
							// the service's launch commands use this fake.
							builder.onResolve({ filter: /^\.\/owned-serve-launch$/ }, () => ({
								path: "launch",
								namespace: "owned-launch-fixture",
							}));
							builder.onLoad(
								{ filter: /.*/, namespace: "owned-launch-fixture" },
								() => ({
									loader: "js",
									contents: `
					export const consoleInterpreter = () => "/fixture/python";
					export const windowsInterpreterCandidates = async () => ["/fixture/python"];
					export const windowsPathInterpreterCandidates = async () => ["/fixture/python"];
					/*
					 * The launcher-usability verdict this fixture does not exercise: this
					 * file measures the spawn ENVIRONMENT, and a real answer would make
					 * the run depend on whether the machine has a global install (which
					 * is why CI and a developer's box could differ here). The negative
					 * answer is the one a machine with none gives, so the branch taken is
					 * the same everywhere.
					 */
					export const probeGlobalLauncher = async () => ({ usable: false, interpreter: null, reason: "this fixture does not run a global launcher" });
					export const ownedServeLaunch = async (interpreters, port, env) => ({ command: "bash", args: ["-c", 'exec "$@"', "owned-serve", interpreters[0], "-c", "from local_operator.cli import main; main()", "serve", "--port", String(port)], env });
				`,
								}),
							);

							builder.onResolve(
								{ filter: /^(electron|electron-updater|electron-log)$/ },
								(args) => ({ path: args.path, namespace: "fixture" }),
							);
							builder.onResolve({ filter: /^node:child_process$/ }, () => ({
								path: "child-process-recorder",
								namespace: "fixture",
							}));
							builder.onLoad({ filter: /.*/, namespace: "fixture" }, (args) => {
								if (args.path === "child-process-recorder") {
									return fixture(childProcessFixture);
								}
								if (args.path === "electron") {
									return fixture(electronFixture);
								}
								if (args.path === "electron-updater") {
									return fixture(`
										export const autoUpdater = {
											on: () => {}, once: () => {}, removeAllListeners: () => {},
											checkForUpdates: async () => null,
											downloadUpdate: async () => [],
											quitAndInstall: () => {},
											setFeedURL: () => {},
											autoDownload: false,
											autoInstallOnAppQuit: false,
											logger: null,
										};
										/*
										 * electron-updater re-exports this from builder-util-runtime, and
										 * the service constructs one per download. A fixture-sized
										 * mirror of its interface, like the autoUpdater above it - it
										 * exists so the module imports resolve when update-service is
										 * bundled here.
										 */
										export class CancellationToken {
											constructor() { this.cancelled = false; this.handlers = []; }
											onCancel(handler) { if (this.cancelled) handler(); else this.handlers.push(handler); }
											onCancelRequested(handler) { this.onCancel(handler); return { dispose: () => {} }; }
											cancel() {
												if (this.cancelled) return;
												this.cancelled = true;
												for (const handler of this.handlers.splice(0)) handler();
											}
										}
									`);
								}
								return fixture(`
									const logger = () => ({
										info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
										verbose: () => {}, silly: () => {},
										transports: {
											file: { resolvePath: () => "", level: "debug", format: "", maxSize: 0 },
											console: { level: "info" },
										},
									});
									const electronLog = logger();
									electronLog.create = () => logger();
									electronLog.initialize = () => {};
									export default electronLog;
								`);
							});
						},
					},
				],
			});

			mainProcessBundleDir = mkdtempSync(join(tmpdir(), "lo-bytecode-bundle-"));
			const file = join(mainProcessBundleDir, "backend-service.mjs");
			writeFileSync(file, bundle.outputFiles[0].text);
			// Imported from a real path rather than a `data:` URL: the spawn
			// recorder's `createRequire` needs an `import.meta.url` it can resolve.
			return await import(file);
		})();
	}
	return mainProcessPromise;
}

/**
 * The shipped install scripts, loaded through the app's own `?raw` import path.
 *
 * Why the specifier rather than `readFileSync` of the same file: what ships is
 * the string Vite inlines into the main bundle, and re-reading the file here
 * would be a second copy of the text that can agree while the shipped one does
 * not. Resolving `./macos-install-script.sh?raw` is the same edge the app's
 * `scripts/index.ts` uses.
 */
async function loadInstallScripts() {
	if (!installScriptsPromise) {
		installScriptsPromise = (async () => {
			const bundle = await build({
				stdin: {
					contents: 'export * from "./src/main/backend/scripts/index";',
					resolveDir: process.cwd(),
				},
				bundle: true,
				format: "esm",
				platform: "node",
				write: false,
				plugins: [rawInstallScriptPlugin],
			});
			return await import(
				`data:text/javascript;base64,${Buffer.from(
					bundle.outputFiles[0].text,
				).toString("base64")}`
			);
		})();
	}
	return installScriptsPromise;
}

/**
 * True when the script's own trace shows it resolved `VENV_PATH` to `path`.
 *
 * Bash's xtrace quotes an assignment whose value has spaces (`+ VENV_PATH='...'`),
 * which is every macOS path this test produces, so the assertion matches the
 * trace's spelling rather than the shell's source text.
 */
function venvAssignment(trace, path) {
	return trace
		.split("\n")
		.some(
			(line) =>
				line === `+ VENV_PATH='${path}'` || line === `+ VENV_PATH=${path}`,
		);
}

/**
 * Run the shipped macOS install script's own bytes under a real `/bin/bash -x`,
 * in a temp `HOME`, and hand back the trace.
 *
 * The script's default is an executable fact, not a string: running it is what
 * shows which directory a standalone run actually writes bytecode to. Nothing
 * of the operator's machine is touched - `HOME` is a temp directory, the install
 * script fetches nothing of its own any more (the FFmpeg download this rig used
 * to pre-place a file against is gone), and the interpreter is a stub that fails
 * at the venv probe, which the script only reaches after the default has been
 * applied.
 */
function runMacosInstallScript(scriptText, extraEnv) {
	const home = mkdtempSync(join(tmpdir(), "lo-install-script-home-"));
	const scriptPath = join(home, "macos-install-script.sh");
	writeFileSync(scriptPath, scriptText);

	const appDataDir = join(
		home,
		"Library",
		"Application Support",
		"Local Operator",
	);
	const pythonStub = join(home, "python3-stub");
	writeFileSync(
		pythonStub,
		'#!/bin/bash\nif [[ "$1" == "--version" ]]; then echo "Python 3.12.0"; exit 0; fi\nexit 1\n',
	);
	chmodSync(pythonStub, 0o755);

	const result = spawnSync("/bin/bash", ["-x", scriptPath], {
		env: pythonChildEnv({
			// The script's own pythons run under the temp home rather than under a
			// bundle, and the refusal rides along as the app sets it. `extraEnv` is
			// applied inside the helper, last, so a case can still unset the prefix
			// to measure the script's own default.
			prefix: join(home, "python-bytecode-cache"),
			extra: {
				HOME: home,
				[VENV_PATH_ENV]: join(home, "selected-environment"),
				PYTHON_BIN: pythonStub,
				...extraEnv,
			},
		}),
		encoding: "utf8",
	});
	return { ...result, home, appDataDir };
}

after(() => {
	for (const dir of [PATHS.home, PATHS.userData, mainProcessBundleDir]) {
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
	// biome-ignore lint/performance/noDelete: the harness reads these for PRESENCE (`globalThis.__loSpawns.length`), and this teardown exists to make them absent rather than present-and-empty - which is also what the tests that follow assert.
	delete globalThis.__loTestPaths;
	// biome-ignore lint/performance/noDelete: presence, not value - see above.
	delete globalThis.__loSpawns;
});

test("every backend spawn carries the prefix even with the shell-env load unresolved", async () => {
	const { BackendServiceManager } = await loadMainProcess();

	// The race, held open. `loadShellEnvironment()` is what writes `shellEnv`,
	// it is started un-awaited from the constructor, and `start()` has nothing
	// sequencing it - so a shell rc that takes seconds to source (nvm, pyenv,
	// conda init) leaves the first spawn reading the `{ ...process.env }` seed.
	// Withholding the platform load entirely is that state, made deterministic:
	// measured at 2000ms and 5000ms rc, the spawn got no prefix at all (review
	// R1).
	const withheld = () => new Promise(() => {});
	const originalLoad = BackendServiceManager.prototype.loadMacOSEnvironment;
	const originalPrefix = process.env.PYTHONPYCACHEPREFIX;
	const originalConfigDir = process.env.LOCAL_OPERATOR_CONFIG_DIR;
	BackendServiceManager.prototype.loadMacOSEnvironment = withheld;
	// And the seed carries a value pointing inside the bundle, because that is
	// what the spawn site has to correct rather than merely fill.
	process.env.PYTHONPYCACHEPREFIX = INSIDE_BUNDLE_PREFIX;
	/*
	 * A config root with nothing in it. The RECORD-backed half of discovery is
	 * isolated in this test by the `checkExistingBackend` stub below, NOT by this
	 * redirect: with that stub in place the class method never runs, so changing
	 * this value changes nothing about this test's execution - measured by
	 * deleting the line and re-running, which still passes. It is kept because the
	 * redirect, not a stub, is what keeps discovery real for any path that does
	 * reach it, and because it is how the record path was RULED OUT as this
	 * test's cause: with it set, `discoverDaemons()` reports `noRecordsAtAll:
	 * true, blocksSpawn: false` on a machine that publishes a live serve record,
	 * so a refusal could only have come from a gate that is not record-based.
	 *
	 * It did. The occupancy probe against the app's configured address is that
	 * gate, it is isolated below, and it is the measured reason this test went
	 * 34 pass / 1 fail for three runs of three on the operator's machine while
	 * passing in CI.
	 */
	process.env.LOCAL_OPERATOR_CONFIG_DIR = join(PATHS.home, "config");

	const managers = [];
	try {
		// Both spawn sites, in the order `start()` chooses between them.
		for (const globalInstall of [true, false]) {
			const label = globalInstall ? "global install" : "bundled venv";
			globalThis.__loSpawns.length = 0;

			const manager = new BackendServiceManager();
			managers.push(manager);
			// A dev worktree's `.env` sets VITE_DISABLE_BACKEND_MANAGER=true for
			// `pnpm dev`, and `dotenv` (override: true) has already put that into
			// `process.env`, so the manager is constructed spawn-denied. The subject
			// here is the spawn environment, so the permission is forced - naming the
			// property the code actually reads, which is why a local run and CI agree
			// only because both force it.
			manager.managerMaySpawn = true;
			// Stubbed on the instance, not at the module boundary: a real
			// `which local-operator` would pick the branch by what this machine
			// happens to have installed, and a real health probe would be a
			// request against whatever is listening on the app's port.
			manager.checkExistingBackend = async () => false;
			manager.checkLocalOperatorExists = async () => globalInstall;
			manager.resolveGlobalConsole = async () => "/fixture/local-operator";
			manager.checkHealth = async () => true;
			/*
			 * The spawn gate's OTHER source of truth, and the measured reason this
			 * test was red on the operator's machine while green in CI. `start()`
			 * asks two independent questions before it may spawn: the record-backed
			 * discovery the redirect above isolates, and
			 * `configuredOriginOccupancy()` - a real `/health` probe against
			 * `this.backendUrl`. The constructor derives that URL from
			 * `backendConfig.VITE_LOCAL_OPERATOR_API_URL`, a module-level singleton
			 * `backend/config.ts` evaluates at first import, so it stays
			 * `http://127.0.0.1:1111` whatever a test body writes into
			 * `process.env` afterwards. The operator's own `lop serve` daemon serves
			 * exactly that address, so the probe finds an occupant, the gate declines
			 * rather than spawning onto a bound port, and `start()` returns false
			 * without ever reaching a spawn. No config ROOT can isolate that: it is
			 * an address, not a record.
			 *
			 * Stubbed with the rest of this synthetic machine, for the reason the
			 * stubs above are: what answers on that address is a fact about the host,
			 * not about the code path under test. Nothing this test exists for is
			 * lost - both spawn sites below are still reached, and the spawn
			 * environment is still asserted at the spawn, unchanged.
			 */
			manager.configuredOriginOccupancy = async () => null;

			assert.equal(
				manager.shellEnv.PYTHONPYCACHEPREFIX,
				INSIDE_BUNDLE_PREFIX,
				`${label}: the withheld load is what makes this a race - shellEnv must still hold the unbelted seed`,
			);

			assert.equal(
				await manager.start(),
				true,
				`${label}: start() should report a started backend`,
			);

			assert.equal(
				globalThis.__loSpawns.length,
				1,
				`${label}: expected exactly one spawn, got ${JSON.stringify(
					globalThis.__loSpawns.map(({ cmd }) => cmd),
				)}`,
			);
			const [spawned] = globalThis.__loSpawns;
			const env = spawned.options.env;

			// Out-of-bundle installs (generations, managed-python, Homebrew, uv tools)
			// explicitly strip PYTHONPYCACHEPREFIX and PYTHONDONTWRITEBYTECODE so
			// CPython reads the install's pre-compiled __pycache__/*.pyc directly and
			// never inherits a hostile in-bundle prefix from shellEnv.
			assert.equal(
				"PYTHONPYCACHEPREFIX" in env,
				false,
				`${label}: out-of-bundle spawn must strip PYTHONPYCACHEPREFIX (even a hostile in-bundle seed)`,
			);
			assert.equal(
				"PYTHONDONTWRITEBYTECODE" in env,
				false,
				`${label}: out-of-bundle spawn must strip PYTHONDONTWRITEBYTECODE so generation .pyc files are used`,
			);
			// And when the spawn targets an interpreter inside a sealed .app bundle,
			// backendSpawnEnv still enforces both the out-of-bundle prefix and refusal
			// even while loadShellEnvironment is unresolved.
			const inBundleEnv = manager.backendSpawnEnv(
				"/Applications/Local Operator.app/Contents/Resources/python_aarch64/bin/python3",
			);
			assert.equal(
				inBundleEnv.PYTHONPYCACHEPREFIX,
				pythonBytecodeCacheDir(PATHS.userData),
				`${label}: in-bundle spawn must replace hostile prefix with userData cache`,
			);
			assert.ok(
				!inBundleEnv.PYTHONPYCACHEPREFIX.includes(".app"),
				`${label}: ${inBundleEnv.PYTHONPYCACHEPREFIX} is not outside every bundle`,
			);
			assert.equal(
				inBundleEnv.PYTHONDONTWRITEBYTECODE,
				"1",
				`${label}: in-bundle spawn must refuse bytecode writes`,
			);
			// Additive, never a replacement: the backend needs the operator's PATH
			// to reach gh and brew.
			assert.ok(
				env.PATH.endsWith(process.env.PATH),
				`${label}: PATH survives activation`,
			);
			assert.match(
				env.LOCAL_OPERATOR_DESKTOP_TOKEN,
				/^[0-9a-f]{64}$/,
				`${label}: the desktop token is still the rotated one`,
			);
			assert.notEqual(
				env,
				process.env,
				`${label}: the spawn gets its own object`,
			);
			if (process.platform !== "win32") {
				assert.equal(spawned.cmd, "bash", `${label}: the command is unchanged`);
				assert.match(
					spawned.args.join(" "),
					/from local_operator.cli import main; main\(\) serve --port/,
					`${label}: the command is unchanged`,
				);
			}
		}
	} finally {
		BackendServiceManager.prototype.loadMacOSEnvironment = originalLoad;
		if (originalConfigDir === undefined)
			// biome-ignore lint/performance/noDelete: an ABSENT variable is not an empty one; `process.env.X = undefined` stores the string "undefined"
			delete process.env.LOCAL_OPERATOR_CONFIG_DIR;
		else process.env.LOCAL_OPERATOR_CONFIG_DIR = originalConfigDir;
		// biome-ignore lint/performance/noDelete: an ABSENT variable is not an empty one; `process.env.X = undefined` stores the string "undefined"
		if (originalPrefix === undefined) delete process.env.PYTHONPYCACHEPREFIX;
		else process.env.PYTHONPYCACHEPREFIX = originalPrefix;
		for (const manager of managers) {
			manager.isRunning = false;
			await manager.stop();
		}
	}
});

test("the belt: shellEnv is corrected after the rc files have been sourced", async () => {
	const { BackendServiceManager } = await loadMainProcess();

	const originalHome = process.env.HOME;
	const originalPrefix = process.env.PYTHONPYCACHEPREFIX;
	// A synthetic rc that exports the value this module exists to prevent. It is
	// loaded by the shipped loader through a real `/bin/bash` - the loader finds
	// the first of its candidate files that exists, so the file name covers both
	// platforms this runs on - rather than by a stub of the loader, because the
	// loader is the thing that can inject the value.
	writeFileSync(
		join(PATHS.home, ".zshrc"),
		`export PYTHONPYCACHEPREFIX="${INSIDE_BUNDLE_PREFIX}"\n`,
	);
	writeFileSync(
		join(PATHS.home, ".bashrc"),
		`export PYTHONPYCACHEPREFIX="${INSIDE_BUNDLE_PREFIX}"\n`,
	);
	process.env.HOME = PATHS.home;
	// biome-ignore lint/performance/noDelete: an ABSENT variable is not an empty one; `process.env.X = undefined` stores the string "undefined"
	delete process.env.PYTHONPYCACHEPREFIX;

	const manager = new BackendServiceManager();
	try {
		await manager.loadShellEnvironment();
		assert.equal(
			manager.shellEnv.PYTHONPYCACHEPREFIX,
			pythonBytecodeCacheDir(PATHS.userData),
			"the shell environment must be corrected after the rc load, not leave the exported value",
		);
		assert.ok(
			!manager.shellEnv.PYTHONPYCACHEPREFIX.includes(".app"),
			"shellEnv must not point into a bundle",
		);
		assert.equal(
			manager.shellEnv.PYTHONDONTWRITEBYTECODE,
			"1",
			"and the refusal must be there for every reader of shellEnv, not only at the spawns",
		);
	} finally {
		process.env.HOME = originalHome;
		// biome-ignore lint/performance/noDelete: an ABSENT variable is not an empty one; `process.env.X = undefined` stores the string "undefined"
		if (originalPrefix === undefined) delete process.env.PYTHONPYCACHEPREFIX;
		else process.env.PYTHONPYCACHEPREFIX = originalPrefix;
		manager.isRunning = false;
		await manager.stop();
	}
});

test("the shipped install scripts default the prefix to the app's own cache directory", async () => {
	const { linuxInstallScript, macosInstallScript, windowsInstallScript } =
		await loadInstallScripts();

	// The app and a standalone run of a script must not disagree about where
	// bytecode goes, so the directory name asserted here is the app's own
	// constant rather than a second spelling of it.
	const dirName = PYTHON_BYTECODE_CACHE_DIR_NAME;

	assert.match(
		macosInstallScript,
		new RegExp(
			`:\\s*"\\$\\{PYTHONPYCACHEPREFIX:=\\$APP_DATA_DIR/${dirName}\\}"`,
		),
		"the macOS script must default the prefix itself",
	);
	assert.match(macosInstallScript, /^export PYTHONPYCACHEPREFIX$/m);
	assert.match(
		linuxInstallScript,
		new RegExp(
			`:\\s*"\\$\\{PYTHONPYCACHEPREFIX:=\\$\\{APP_DATA_DIR\\}/${dirName}\\}"`,
		),
		"the Linux script must default the prefix itself",
	);
	assert.match(linuxInstallScript, /^export PYTHONPYCACHEPREFIX$/m);
	assert.ok(
		windowsInstallScript.includes("if (-not $env:PYTHONPYCACHEPREFIX) {") &&
			windowsInstallScript.includes(
				`PYTHONPYCACHEPREFIX = "$AppDataDir\\\\${dirName}"`,
			),
		"the Windows script must default the prefix itself",
	);

	// The refusal half, in all three: a standalone run of a script has no app to
	// inherit an environment from, and the pythons it starts (venv creation, pip)
	// are the ones that compiled the operator's in-bundle cache in the field.
	// These run before the script's first python, so they are the whole guarantee
	// for a run nobody's app is managing.
	assert.match(
		macosInstallScript,
		/^export PYTHONDONTWRITEBYTECODE=1$/m,
		"the macOS script must refuse bytecode writes as well as redirecting them",
	);
	assert.match(
		linuxInstallScript,
		/^export PYTHONDONTWRITEBYTECODE=1$/m,
		"the Linux script must refuse bytecode writes as well as redirecting them",
	);
	assert.match(
		windowsInstallScript,
		/^\$env:PYTHONDONTWRITEBYTECODE = "1"$/m,
		"the Windows script must refuse bytecode writes as well as redirecting them",
	);

	// And the macOS default executed, since a match on the text says the line is
	// there rather than what it resolves to.
	const run = runMacosInstallScript(macosInstallScript, {
		PYTHONPYCACHEPREFIX: undefined,
	});
	try {
		const expected = pythonBytecodeCacheDir(run.appDataDir);
		const trace = run.stderr;
		// Bash's xtrace prints this assignment as the expanded argument of `:`,
		// so the line is read rather than pattern-matched to a `VAR=value`
		// spelling (measured: `+ : '<path>'`).
		// Every `: ` assignment in the trace, not the first: the script now defaults
		// two variables this way (the venv path and the prefix), and bash's xtrace
		// prints both as `+ : '<value>'`.
		const assignments = trace
			.split("\n")
			.filter((line) => line.startsWith("+ : "));
		assert.ok(
			assignments.some((line) => line.includes(expected)),
			`the default must resolve to ${expected}; assignment lines: ${assignments.join(" | ")}; trace head:\n${trace
				.split("\n")
				.slice(0, 14)
				.join("\n")}`,
		);
		assert.match(
			trace,
			/^\+ export PYTHONPYCACHEPREFIX$/m,
			"the script must export the prefix it defaulted, or the python it runs will not inherit it",
		);
		assert.match(
			trace,
			/^\+ export PYTHONDONTWRITEBYTECODE=1$/m,
			"and it must export the refusal with it, or the pythons it starts can still write into the tree",
		);
		assert.ok(
			!trace.includes(".app"),
			"the default must not resolve inside a bundle",
		);
	} finally {
		rmSync(run.home, { recursive: true, force: true });
	}

	// A value the app already set is kept, so the script and the app cannot end
	// up disagreeing when the script is run from the app rather than standalone.
	const appValue = "/Users/someone/pycache";
	const runWithValue = runMacosInstallScript(macosInstallScript, {
		PYTHONPYCACHEPREFIX: appValue,
	});
	try {
		const preset = runWithValue.stderr
			.split("\n")
			.filter((line) => line.startsWith("+ : "));
		assert.ok(
			preset.some((line) => line.includes(appValue)),
			`a prefix the app set must be the one the script uses; assignment lines: ${preset.join(" | ")}`,
		);
		assert.ok(
			!runWithValue.stderr.includes(dirName),
			"the script must not override the app's own prefix",
		);
	} finally {
		rmSync(runWithValue.home, { recursive: true, force: true });
	}
});

/**
 * Wait for the recorder to see a spawn, without awaiting the flow that makes
 * it: the flows below are driven for their spawn options, and the children are
 * recorded rather than run - so a promise that waits on a real exit would never
 * settle.
 */
async function waitForSpawn(timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (globalThis.__loSpawns.length > 0) return globalThis.__loSpawns[0];
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(
		`no spawn was recorded within ${timeoutMs}ms; the application is missing or the flow bailed earlier`,
	);
}

/**
 * The dev arm of the same handoff, which is the configuration that was measured
 * wrong: an unpackaged instance's install must build its own environment.
 *
 * QA could not run this path end to end - doing so writes into the operator's
 * shared app-support tree - so it is covered here instead: the value the spawn is
 * handed is `managedVenvPath`'s answer for an unpackaged instance, and it is not
 * the packaged name.
 */
test("an unpackaged instance hands the script its own environment, not the packaged app's", async () => {
	const { BackendInstaller } = await loadMainProcess();

	const resources = mkdtempSync(join(tmpdir(), "lo-resources-dev-venv-"));
	const hadResourcesPath = "resourcesPath" in process;
	const originalResourcesPath = process.resourcesPath;
	const originalPackaged = globalThis.__loTestAppIsPackaged;
	process.resourcesPath = resources;
	globalThis.__loTestAppIsPackaged = false;
	try {
		const installer = new BackendInstaller();
		const expected = managedVenvPath({
			platform: process.platform,
			home: PATHS.home,
			appDataPath: PATHS.userData,
			packaged: false,
		});
		assert.equal(
			installer.venvPath,
			expected,
			"the instance's own environment is the unpackaged one",
		);
		assert.notEqual(
			installer.venvPath,
			managedVenvPath({
				platform: process.platform,
				home: PATHS.home,
				appDataPath: PATHS.userData,
				packaged: true,
			}),
			"and it must differ from the packaged app's, or the split is not a split",
		);

		globalThis.__loSpawns.length = 0;
		installer.pythonPath = join(PATHS.home, "external-python");
		void installer.installEnvironment();
		const spawned = await waitForSpawn();
		assert.equal(
			spawned.options.env[VENV_PATH_ENV],
			expected,
			"the script must be told, since it cannot derive it: left to itself it builds the packaged name",
		);
	} finally {
		if (hadResourcesPath) process.resourcesPath = originalResourcesPath;
		// biome-ignore lint/performance/noDelete: an ABSENT property is not one set to `undefined`, and the installer reads this for presence (`"resourcesPath" in process`).
		else delete process.resourcesPath;
		// biome-ignore lint/performance/noDelete: this teardown records "no override", and `delete` says that in one word; the fixture's getter reads the value as `?? true`, so an absent property and an `undefined` one are alike and the rule's suggested rewrite would be equivalent.
		if (originalPackaged === undefined) delete globalThis.__loTestAppIsPackaged;
		else globalThis.__loTestAppIsPackaged = originalPackaged;
		rmSync(resources, { recursive: true, force: true });
		rmSync(
			join(
				tmpdir(),
				`install-backend-${process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux"}.${process.platform === "win32" ? "ps1" : "sh"}`,
			),
			{ force: true },
		);
	}
});

/**
 * The install scripts take the path the app resolved, and only the two that can
 * safely default (Linux, Windows) fall back to the packaged name when nobody's
 * app started them; macOS refuses instead, because its default is the environment
 * this split exists to keep a second instance out of.
 *
 * Why this is a case of its own: the venv split is only real if the script that
 * creates the environment agrees with the app about which environment it is. A
 * review measured the shipped macOS script building `.../local-operator-venv`
 * under a dev instance whose own answer was `.../local-operator-venv-dev`, i.e.
 * a dev run creating, pip-installing into and `rm -rf`ing the packaged app's
 * environment. The text half is checked because the ps1 cannot be executed here;
 * the macOS half is executed, because a match on the text says the line is there
 * rather than what the script resolves.
 */
test("the install scripts consume the resolved final environment path", async () => {
	const { linuxInstallScript, macosInstallScript, windowsInstallScript } =
		await loadInstallScripts();
	assert.ok(
		macosInstallScript.includes('VENV_PATH="$LOCAL_OPERATOR_VENV_PATH"'),
	);
	assert.ok(
		linuxInstallScript.includes('VENV_PATH="$LOCAL_OPERATOR_VENV_PATH"'),
	);
	assert.ok(
		windowsInstallScript.includes("$VenvPath = $env:LOCAL_OPERATOR_VENV_PATH"),
	);
	const unset = runMacosInstallScript(macosInstallScript, {
		[VENV_PATH_ENV]: undefined,
	});
	assert.notEqual(unset.status, 0);
	assert.match(unset.stderr, /Pass the resolved managed environment path/);
	const selected = join(
		PATHS.home,
		"managed-python",
		"dev",
		"environments",
		"selected-generation",
	);
	const supplied = runMacosInstallScript(macosInstallScript, {
		[VENV_PATH_ENV]: selected,
	});
	assert.ok(venvAssignment(supplied.stderr, selected));
});

test("the installer's script spawn carries the prefix into the venv it creates", async () => {
	const { BackendInstaller } = await loadMainProcess();

	const resources = mkdtempSync(join(tmpdir(), "lo-resources-"));
	// `process.resourcesPath` is Electron's, and the constructor reads it
	// unguarded; under plain node it has to be seeded, and nothing beneath it has
	// to exist because the resources path only has to be named here.
	const hadResourcesPath = "resourcesPath" in process;
	const originalResourcesPath = process.resourcesPath;
	process.resourcesPath = resources;
	const installer = new BackendInstaller();
	// Where the bundled interpreter the install script uses would be: this is the
	// spawn whose python writes into the sealed bundle if the environment is
	// wrong, which is why the script creates the venv from it.
	installer.pythonPath = join(resources, "python_aarch64", "bin", "python3");

	globalThis.__loSpawns.length = 0;
	try {
		// Not awaited: the child is recorded rather than run, so `install()` never
		// settles. What is under test is the environment handed to the spawn.
		installer.pythonPath = join(PATHS.home, "external-python");
		void installer.installEnvironment();
		const spawned = await waitForSpawn();
		const env = spawned.options.env;
		// The invariant, not "the test's temp userData": the operator's own shell may
		// already carry an absolute, outside-bundle prefix, and this builder keeps it
		// on purpose. What must hold whatever the caller carried is that some prefix
		// was set, that it is not inside a bundle, and that the refusal rides with it
		// (the "the value is the app's own when the operator has none" half is pinned
		// by the unit cases at the top of this file).
		assertUsablePrefix(
			env.PYTHONPYCACHEPREFIX,
			"the install script's own python must not write into the bundle",
		);
		assert.equal(env.ELECTRON_RESOURCE_PATH, resources);
		assert.equal(env.PYTHON_BIN, installer.pythonPath);
		assert.equal(
			env.PYTHONDONTWRITEBYTECODE,
			"1",
			"the script's own venv creation and pip runs are pythons we start",
		);
		assert.equal(
			env[VENV_PATH_ENV],
			installer.venvPath,
			"the script cannot derive the environment it may build and rm -rf; it is handed it",
		);
		assert.equal(
			env[VENV_PATH_ENV],
			managedVenvPath({
				platform: process.platform,
				home: PATHS.home,
				appDataPath: PATHS.userData,
				packaged: true,
			}),
			"and the value must be the app's own decision for this instance",
		);
	} finally {
		if (hadResourcesPath) process.resourcesPath = originalResourcesPath;
		// biome-ignore lint/performance/noDelete: an ABSENT property is not one set to `undefined`, and the installer reads this for presence (`"resourcesPath" in process`).
		else delete process.resourcesPath;
		rmSync(resources, { recursive: true, force: true });
		// `install()` writes its script into the OS temp directory; reclaim it.
		rmSync(
			join(
				tmpdir(),
				`install-backend-${process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux"}.${process.platform === "win32" ? "ps1" : "sh"}`,
			),
			{ force: true },
		);
	}
});

/** Hash every file under `dir`, so a seal can be shown not to change content. */
function hashTree(dir) {
	const digest = createHash("sha256");
	const walk = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true }).sort(
			(a, b) => a.name.localeCompare(b.name),
		)) {
			const child = join(current, entry.name);
			digest.update(child.slice(dir.length));
			if (entry.isDirectory()) walk(child);
			else digest.update(readFileSync(child));
		}
	};
	walk(dir);
	return digest.digest("hex");
}

/** The write CPython performs for a cache entry: a directory, then the .pyc. */
function writeCacheEntry(tree, relative) {
	const target = join(tree, relative);
	mkdirSync(target, { recursive: true });
	writeFileSync(join(target, "mod.cpython-312.pyc"), "bytecode");
}

/**
 * The access-control entries `path` carries, one string per `ls -le` line.
 *
 * `ls` is the only tool here that can see an ACE - `stat` cannot - which is why
 * the idempotence assertion goes through it rather than through a mode.
 */
function aceLines(path) {
	const run = spawnSync("/bin/ls", ["-led", path], { encoding: "utf8" });
	assert.equal(run.status, 0, `ls -le must report on ${path}: ${run.stderr}`);
	return run.stdout
		.split("\n")
		.filter((line) => /^\s*\d+:\s/.test(line))
		.map((line) => line.trim());
}

test("the installer never executes the macOS in-bundle seed", async () => {
	const { BackendInstaller } = await loadMainProcess();
	const installer = new BackendInstaller();
	if (process.platform === "darwin") assert.equal(installer.findPython(), null);
});

test("the update service's python probe guards in-bundle pythons and strips guards for out-of-bundle pythons", async () => {
	const { LocalOperatorStartupMode, UpdateService } = await loadMainProcess();

	const probeDir = mkdtempSync(join(tmpdir(), "lo-probe-python-"));
	const inBundleDir = join(
		probeDir,
		"Local Operator.app",
		"Contents",
		"Resources",
		"python_aarch64",
		"bin",
	);
	mkdirSync(inBundleDir, { recursive: true });
	const envReport = join(probeDir, "child-env.txt");
	const writeStub = (target) => {
		writeFileSync(
			target,
			`#!/bin/bash\nprintf '%s|%s' "\${PYTHONPYCACHEPREFIX:-}" "\${PYTHONDONTWRITEBYTECODE:-}" > '${envReport}'\necho "Name: local-operator"\necho "Version: 0.54.0"\n`,
		);
		chmodSync(target, 0o755);
	};
	const inBundleStub = join(inBundleDir, "python3");
	const outOfBundleStub = join(probeDir, "python3");
	writeStub(inBundleStub);
	writeStub(outOfBundleStub);

	const service = new UpdateService(
		{
			isDestroyed: () => false,
			webContents: { send: () => {}, isDestroyed: () => false },
		},
		{ getStartupMode: () => LocalOperatorStartupMode.APP_BUNDLED_VENV },
	);
	const interval = service.updateCheckInterval;
	try {
		// In-bundle python MUST receive an out-of-bundle prefix and refusal flag.
		assert.equal(
			await service.readBundledBackendVersion(inBundleStub),
			"0.54.0",
			"the in-bundle probe's output must still parse",
		);
		const [inBundlePrefix, inBundleFlag] = readFileSync(
			envReport,
			"utf8",
		).split("|");
		assertUsablePrefix(
			inBundlePrefix,
			"in-bundle python must carry a prefix outside every bundle",
		);
		assert.equal(
			inBundleFlag,
			"1",
			"in-bundle python must carry PYTHONDONTWRITEBYTECODE=1",
		);

		// Out-of-bundle python MUST strip both variables so pre-compiled .pyc is used.
		assert.equal(
			await service.readBundledBackendVersion(outOfBundleStub),
			"0.54.0",
			"the out-of-bundle probe's output must still parse",
		);
		const [outPrefix, outFlag] = readFileSync(envReport, "utf8").split("|");
		assert.equal(
			outPrefix,
			"",
			"out-of-bundle python must strip PYTHONPYCACHEPREFIX",
		);
		assert.equal(
			outFlag,
			"",
			"out-of-bundle python must strip PYTHONDONTWRITEBYTECODE",
		);
	} finally {
		if (interval) clearInterval(interval);
		rmSync(probeDir, { recursive: true, force: true });
	}
});

test("every python-running runCommand call site in the update service passes the guarded environment", () => {
	// The `pip install --upgrade` spawn reaches the same bundled interpreter as
	// the probe above, but it sits behind the whole update flow - the seal
	// pre-flight, the disk-space check and a backend stop - so this binds it at
	// the source instead of driving that flow to reach it. A call site that runs
	// python without `env: this.pythonSpawnEnv()` is the defect, and deleting the
	// `env:` from the pip run is exactly what review M1 and QA Q2 measured: the
	// probe's own spawned child is asserted above, so the two halves together
	// cover every python this file can start.
	const source = readFileSync(
		join(process.cwd(), "src/main/update-service.ts"),
		"utf8",
	).replace(/\r\n/g, "\n");

	// The declaration is a `runCommand(` too, and matching it would have this
	// case reading its own signature rather than a call site.
	const declaration = source.indexOf("function runCommand(");
	const calls = [];
	for (
		let at = source.indexOf("runCommand(");
		at !== -1;
		at = source.indexOf("runCommand(", at + 1)
	) {
		if (at === declaration + "function ".length) continue;
		let depth = 0;
		let end = at + "runCommand".length;
		for (; end < source.length; end++) {
			if (source[end] === "(") depth++;
			else if (source[end] === ")" && --depth === 0) break;
		}
		calls.push({
			at,
			line: source.slice(0, at).split("\n").length,
			text: source.slice(at, end + 1),
		});
	}

	// Which of them run python: the command handed in is the interpreter this app
	// ships, either by path or through the pip command builder - or, for the global
	// install's own `lop update` child, the resolved console script, which is that
	// install's interpreter by a shebang. `codesign` is the file's other call site
	// and wants the inherited environment, not this one. `verifyInstalledEnvironment`
	// runs `pythonPath` in isolated mode (`-I -B`) with its own clean allowlist env
	// wrapped directly in `withPythonBytecodeCache(..., home)`, so it is classified
	// and asserted separately below.
	const pythonCalls = calls.filter(
		({ text }) =>
			/pythonPath|pip\.command|consolePath/.test(text) &&
			!/probeScript/.test(text),
	);

	// Asserted rather than assumed, so a reorganisation cannot make this pass by
	// finding nothing: the probe, the pip install, the isolated verification probe,
	// the global install's update child and the update path's own `python -m venv`
	// are the ones that run python, beside the macOS `codesign`/`unzip` probes and
	// the installer list probe below.
	/*
	 * TEN total `runCommand` call sites:
	 * - 2 macOS bundle seal / designated-requirement probes (`SEAL_PROBE_TIMEOUT_MS`:
	 *   `readBundleSeal`'s `codesign --verify` and `readInstalledDesignatedRequirement`'s
	 *   `codesign --display -r-`)
	 * - 3 staged-artifact signature probes (`STAGED_SIGNATURE_PROBE_TIMEOUT_MS`:
	 *   two `unzip` calls and `codesign -d --entitlements`)
	 * - 5 Python-running sites (`probeInstallerList`, `installEnvironmentInto`'s
	 *   `python -m venv`, `verifyInstalledEnvironment`'s isolated `-I -B` probe,
	 *   `readBundledBackendVersion`'s `pip show`, and `runPipInstallCommand`'s pip
	 *   upgrade) — plus `runInOwnProcessGroup` below.
	 * None of the five macOS tool probes runs python, so they carry no `env:` guard
	 * and are asserted by name below rather than hiding inside a grown total.
	 */
	assert.equal(
		calls.length,
		10,
		`expected the file's ten runCommand call sites, found ${calls.length}`,
	);
	const sealProbeCalls = calls.filter(
		({ text }) =>
			/\/usr\/bin\/codesign/.test(text) &&
			/timeoutMs:\s*SEAL_PROBE_TIMEOUT_MS/.test(text),
	);
	assert.equal(
		sealProbeCalls.length,
		2,
		`expected the bundle seal and designated-requirement probes' two /usr/bin/codesign runCommand call sites, found ${sealProbeCalls.length}`,
	);
	assert.ok(
		sealProbeCalls.some(({ text }) => /"--verify"/.test(text)) &&
			sealProbeCalls.some(({ text }) => /"--display",\s*"-r-"/.test(text)),
		"expected both readBundleSeal (codesign --verify) and readInstalledDesignatedRequirement (codesign --display -r-) seal probes",
	);
	for (const call of sealProbeCalls)
		assert.doesNotMatch(
			call.text,
			/env:/,
			`the codesign seal and requirement probes spawn a macOS tool rather than python, so they inherit the environment: ${call.text.replace(/\s+/g, " ")}`,
		);
	const stagedSignatureCalls = calls.filter(({ text }) =>
		/STAGED_SIGNATURE_PROBE_TIMEOUT_MS/.test(text),
	);
	assert.equal(
		stagedSignatureCalls.length,
		3,
		`expected the staged-artifact probe's three runCommand call sites, found ${stagedSignatureCalls.length}`,
	);
	for (const call of stagedSignatureCalls)
		assert.doesNotMatch(
			call.text,
			/env:/,
			`the archive and signature probes spawn macOS tools rather than python, so they inherit the environment: ${call.text.replace(/\s+/g, " ")}`,
		);
	/*
	 * The installer list probe (`probeInstallerList`) runs python too - `uv` and `pipx`
	 * are python programs - but its command is a PARAMETER, so the text test above
	 * cannot classify it. It is asserted by name instead, and it carries the same
	 * guard for the same reason: the bytecode those tools write must not land in
	 * the installed app.
	 */
	const probeCalls = calls.filter(({ text }) =>
		/timeoutMs:\s*INSTALLER_PROBE_TIMEOUT_MS/.test(text),
	);
	assert.equal(
		probeCalls.length,
		1,
		`expected the installer-list probe's one runCommand call site, found ${probeCalls.length}`,
	);
	assert.match(
		probeCalls[0].text,
		/env:\s*this\.pythonSpawnEnv\([^)]*\)/,
		`the installer list probe must pass the guarded environment: ${probeCalls[0].text.replace(/\s+/g, " ")}`,
	);
	/*
	 * `python -m venv` also runs python with a command the text test cannot classify,
	 * like the probe above and for the same structural reason: `python -m venv` is
	 * handed the interpreter by `publishGeneration`, which is the only thing that
	 * knows the managed runtime it has just resolved. It is the app-owned update
	 * path creating the environment it will smoke - so it reaches the same runtime as
	 * everything else here, and it carries the same guard for the same reason.
	 */
	const venvCalls = calls.filter(({ text }) => /"-m",\s*"venv"/.test(text));
	assert.equal(
		venvCalls.length,
		1,
		`expected the update path's one environment-creating runCommand call site, found ${venvCalls.length}`,
	);
	assert.match(
		venvCalls[0].text,
		/env:\s*this\.pythonSpawnEnv\([^)]*\)/,
		`the update path's environment creation must pass the guarded environment: ${venvCalls[0].text.replace(/\s+/g, " ")}`,
	);
	/*
	 * The global install's own update child, which is a Python process this app
	 * still starts and still responsible for: it runs through `runInOwnProcessGroup`
	 * so an expired budget can stop the uv/pipx/pip the front end starts, and it
	 * carries the same guard plus the ONE addition it needs - the installer PATH its
	 * own lookup reads. Asserted here because the `runCommand` inventory above can no
	 * longer reach it.
	 */
	/*
	 * THE INDEX IS ASSERTED, not sliced blind (review round 9, N1). `indexOf` returns -1 on a
	 * miss, and `slice(-1)` then yields the file's LAST CHARACTER - so the old `length > 0`
	 * check passed on exactly the case it was written for, and the regex below only failed by
	 * the accident of that character not matching. A miss has to fail here, by name.
	 */
	const runnerAt = source.indexOf("runInOwnProcessGroup({");
	assert.ok(
		runnerAt >= 0,
		"the update child is not spawned by name: no `runInOwnProcessGroup({` call site in the update service, so this guard has nothing to read",
	);
	const runnerCall = source.slice(runnerAt);
	assert.match(
		runnerCall,
		/env:\s*\{\s*\.\.\.this\.pythonSpawnEnv\([^)]*\),\s*PATH:\s*updatePath\s*\}/,
		"the global install's update child must pass the guarded environment plus the installer PATH",
	);
	/*
	 * `verifyInstalledEnvironment` runs `pythonPath` in isolated mode (`-I -B`)
	 * against a freshly installed update environment before handing off to the
	 * full server smoke check. Unlike the other Python call sites here, it builds
	 * a clean allowlist environment (zero ambient `process.env` spread) and wraps
	 * it directly with `withPythonBytecodeCache(..., home)` right above
	 * `runCommand`. Assert the `-I -B` flags, the `env: isolatedEnv` hand-off,
	 * the `withPythonBytecodeCache(..., home)` binding, and the absence of any
	 * ambient `...process.env` spread.
	 */
	const verifyAt = source.indexOf("private async verifyInstalledEnvironment(");
	assert.ok(
		verifyAt >= 0,
		"expected `private async verifyInstalledEnvironment(` in src/main/update-service.ts",
	);
	const verifyProbeCalls = calls.filter(({ text }) => /probeScript/.test(text));
	assert.equal(
		verifyProbeCalls.length,
		1,
		`expected verifyInstalledEnvironment's one runCommand call site, found ${verifyProbeCalls.length}`,
	);
	assert.ok(
		verifyProbeCalls[0].at > verifyAt,
		"verifyInstalledEnvironment's runCommand call site must appear after its method declaration",
	);
	assert.match(
		verifyProbeCalls[0].text,
		/\[\s*"-I",\s*"-B",\s*"-c",\s*probeScript\s*\]/,
		`verifyInstalledEnvironment must run with ["-I", "-B", "-c", probeScript]: ${verifyProbeCalls[0].text.replace(/\s+/g, " ")}`,
	);
	assert.match(
		verifyProbeCalls[0].text,
		/env:\s*isolatedEnv\b/,
		`verifyInstalledEnvironment must pass its isolated bytecode-guarded environment: ${verifyProbeCalls[0].text.replace(/\s+/g, " ")}`,
	);
	const verifyPreamble = source.slice(verifyAt, verifyProbeCalls[0].at);
	assert.match(
		verifyPreamble,
		/const isolatedEnv = withPythonBytecodeCache\([\s\S]*?,\s*home(?:,\s*pythonPath)?,?\s*\);/,
		"verifyInstalledEnvironment must build isolatedEnv via withPythonBytecodeCache(..., home, pythonPath)",
	);
	assert.doesNotMatch(
		verifyPreamble,
		/\.\.\.process\.env/,
		"verifyInstalledEnvironment must not spread ambient process.env into isolatedEnv",
	);
	assert.equal(
		pythonCalls.length,
		2,
		`expected two python-running call sites, found ${pythonCalls.length}`,
	);
	const classifiedCalls = new Set([
		...sealProbeCalls,
		...stagedSignatureCalls,
		...probeCalls,
		...venvCalls,
		...verifyProbeCalls,
		...pythonCalls,
	]);
	assert.equal(
		classifiedCalls.size,
		calls.length,
		`expected all ${calls.length} runCommand call sites to be uniquely classified, classified ${classifiedCalls.size}`,
	);
	for (const { line, text } of pythonCalls) {
		/*
		 * The env has to BE the guarded one. Two spellings are accepted because only
		 * one of the three children can take it unmodified: the update child needs
		 * `PATH` set to the installer directories as well (its `lop update` reaches
		 * `uv` by bare name), so it SPREADS the guarded environment rather than
		 * passing it through - and a spread is still the guard, where a call site
		 * that built its own environment from `process.env` would not be.
		 */
		assert.match(
			text,
			/env:\s*(this\.pythonSpawnEnv\([^)]*\)|\{[^}]*\.\.\.this\.pythonSpawnEnv\([^)]*\))/,
			`the python spawn at src/main/update-service.ts:${line} must pass the guarded environment: ${text.replace(/\s+/g, " ")}`,
		);
	}
});

// ---------------------------------------------------------------------------
// The app-managed venv: the pythons this app never spawns

/**
 * A venv on disk with one `site-packages`, built the way CPython's `venv`
 * module builds it.
 *
 * A directory tree rather than a real `python -m venv`: what is under test is
 * where the guard is written and what it says, and a real venv would add a
 * network-shaped dependency to a check about one file's placement. The
 * behavioural half - that CPython imports this file and honours it - is the
 * case after these, which runs a real interpreter.
 */
function makeVenv(layout = join("lib", "python3.12", "site-packages")) {
	const venvPath = mkdtempSync(join(tmpdir(), "lo-venv-"));
	mkdirSync(join(venvPath, layout), { recursive: true });
	return venvPath;
}

test("the guard is written into the venv's own site-packages", () => {
	const venvPath = makeVenv();
	try {
		const guard = ensureVenvBytecodeGuard(venvPath);
		const expected = join(
			venvPath,
			"lib",
			"python3.12",
			"site-packages",
			VENV_BYTECODE_GUARD_FILE,
		);
		assert.equal(guard.path, expected);
		assert.equal(guard.written, true, guard.reason);
		assert.equal(readFileSync(expected, "utf8"), venvBytecodeGuardSource());
		// The property, not the text: the file turns bytecode writing off, which
		// is what a process using this venv inherits whether or not it was this
		// app that started it.
		assert.match(
			readFileSync(expected, "utf8"),
			/^sys\.dont_write_bytecode = True$/m,
		);

		// Idempotent by content, because this runs at every start.
		const second = ensureVenvBytecodeGuard(venvPath);
		assert.equal(second.written, false);
		assert.match(second.reason, /already refuses bytecode writes/);
	} finally {
		rmSync(venvPath, { recursive: true, force: true });
	}
});

test("a venv without site-packages is reported, not created", () => {
	const venvPath = mkdtempSync(join(tmpdir(), "lo-venv-empty-"));
	try {
		const guard = ensureVenvBytecodeGuard(venvPath);
		assert.equal(guard.path, null);
		assert.equal(guard.written, false);
		assert.match(guard.reason, /no site-packages/);
		assert.deepEqual(
			readdirSync(venvPath),
			[],
			"nothing may be created in a venv that is not there yet",
		);
	} finally {
		rmSync(venvPath, { recursive: true, force: true });
	}
});

test("a sitecustomize.py that is not ours is left exactly as it is", () => {
	const venvPath = makeVenv();
	const theirs = join(
		venvPath,
		"lib",
		"python3.12",
		"site-packages",
		VENV_BYTECODE_GUARD_FILE,
	);
	const ownText = "print('the operator put this here')\n";
	writeFileSync(theirs, ownText);
	try {
		const guard = ensureVenvBytecodeGuard(venvPath);
		assert.equal(guard.written, false);
		assert.match(guard.reason, /is not ours/);
		assert.equal(
			readFileSync(theirs, "utf8"),
			ownText,
			"a file the app did not write must never be replaced, whatever it does",
		);
	} finally {
		rmSync(venvPath, { recursive: true, force: true });
	}
});

test("a previous revision's guard is refreshed rather than kept", () => {
	// The sentinel is what makes a stale guard ours to replace: a file carrying it
	// was written by this app, so keeping an old revision would leave the venv
	// running whatever that revision said.
	const venvPath = makeVenv();
	const theirs = join(
		venvPath,
		"lib",
		"python3.12",
		"site-packages",
		VENV_BYTECODE_GUARD_FILE,
	);
	writeFileSync(
		theirs,
		"# Local Operator bytecode guard. Do not edit; the app rewrites this file.\n",
	);
	try {
		const guard = ensureVenvBytecodeGuard(venvPath);
		assert.equal(guard.written, true, guard.reason);
		assert.equal(readFileSync(theirs, "utf8"), venvBytecodeGuardSource());
	} finally {
		rmSync(venvPath, { recursive: true, force: true });
	}
});

test("a real CPython imports the guard and stops writing bytecode", (t) => {
	// The mechanism, measured rather than reasoned about: `site` imports
	// `sitecustomize` from a directory on `sys.path`, so a real interpreter run
	// with the guard's own bytes on `PYTHONPATH` reports `sys.dont_write_bytecode`
	// True and leaves no cache for the module it imports. The control run - the
	// same import without the guard - is asserted beside it, because a test that
	// cannot produce the write cannot prove it was prevented.
	//
	// The two runs differ in exactly ONE thing, the guard on `PYTHONPATH`, and
	// each states the whole environment it measures through `pythonChildEnv`: its
	// own scratch prefix, and `PYTHONDONTWRITEBYTECODE` absent in both so that the
	// refusal under test is the guard's rather than an inherited one. Spreading
	// `process.env` here was the difference between a green suite on CI and a red
	// one in an agent shell: measured on this machine, the inherited
	// `PYTHONDONTWRITEBYTECODE=1` made the control report `True` (so it could not
	// write) and the inherited `PYTHONPYCACHEPREFIX` decided where the guarded run
	// would have written - which in the field was inside the installed app.
	const scratch = mkdtempSync(join(tmpdir(), "lo-guard-real-"));
	const guardDir = join(scratch, "site-packages");
	const moduleDir = join(scratch, "modules");
	mkdirSync(guardDir, { recursive: true });
	mkdirSync(moduleDir, { recursive: true });
	writeFileSync(
		join(guardDir, VENV_BYTECODE_GUARD_FILE),
		venvBytecodeGuardSource(),
	);
	writeFileSync(join(moduleDir, "lo_probe_module.py"), "VALUE = 1\n");

	const probe = `import sys; sys.path.insert(0, ${JSON.stringify(moduleDir)}); import lo_probe_module; print(sys.dont_write_bytecode)`;
	// One call site per arm, so the spawn-site table below can name each one and
	// the environment it is handed.
	const control = spawnSync("python3", ["-c", probe], {
		encoding: "utf8",
		env: pythonChildEnv({
			prefix: join(scratch, "control-cache"),
			write: true,
		}),
	});
	if (control.error) {
		t.skip(`no python3 on PATH to measure with: ${control.error.message}`);
		return;
	}
	try {
		assert.equal(
			control.stdout.trim(),
			"False",
			`the control run must be able to write: ${control.stderr}`,
		);
		// The write has to be FINDABLE, or the guarded arm below would prove only
		// that a directory nobody wrote to has nothing in it. Under an explicit
		// prefix CPython mirrors the source path rather than writing
		// `modules/__pycache__`, so the assertion is "the control's bytecode landed
		// under the prefix this run chose", whichever shape the running interpreter
		// uses.
		const controlCache = pycFilesUnder(join(scratch, "control-cache"));
		assert.ok(
			controlCache.some((file) => file.includes("lo_probe_module")),
			`the control run must have written its bytecode under the prefix it was given, not somewhere else: ${JSON.stringify(controlCache)}`,
		);

		const guarded = spawnSync("python3", ["-c", probe], {
			encoding: "utf8",
			env: pythonChildEnv({
				prefix: join(scratch, "guarded-cache"),
				write: true,
				// The ONE difference between the arms.
				extra: { PYTHONPATH: guardDir },
			}),
		});
		assert.equal(
			guarded.stdout.trim(),
			"True",
			`the guard must be imported by site: ${guarded.stderr}`,
		);
		// Named for the module rather than "the prefix is empty": a fresh prefix
		// legitimately receives the stdlib caches the interpreter writes before
		// `site` imports `sitecustomize` (documented in the guard's own source), so
		// the property is that nothing cached THIS module anywhere.
		assert.deepEqual(
			pycFilesUnder(join(scratch, "guarded-cache")).filter((file) =>
				file.includes("lo_probe_module"),
			),
			[],
			"a process that imports the guard must write no bytecode for the module it imports, not merely somewhere else",
		);
		assert.equal(
			existsSync(join(moduleDir, "__pycache__")),
			false,
			"and nothing beside the source either",
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("a hostile PYTHONPYCACHEPREFIX cannot make this suite write into an app bundle", (t) => {
	// The field incident, as a test. On 2026-09-15 the ambient
	// `PYTHONPYCACHEPREFIX` on the operator's machine pointed inside the installed
	// app - `.../Local Operator.app/Contents/Resources/python_aarch64/pycache` -
	// and a control run from the case above spread it into the child, which wrote
	// 19 `.pyc` into the app. `codesign` then reported each as `file added:`, the
	// start-up heal could not recognise that layout, and the app told the operator
	// its copy "needs replacing".
	//
	// Two arms, and the first is what keeps the second honest: the fixture must be
	// a live write target, so the case asserts that a real interpreter pointed at
	// it writes there, then that this suite's own spawn environment leaves it
	// untouched. The fixture is built under this run's tmp directory ALWAYS: no
	// case may name `/Applications/Local Operator.app`, where a `.pyc` is a real
	// user's broken install rather than an assertion.
	const fake = mkdtempSync(join(tmpdir(), "lo-hostile-prefix-"));
	const app = join(fake, "Fake.app");
	const bundleCache = join(
		app,
		"Contents",
		"Resources",
		"python_aarch64",
		"pycache",
	);
	const moduleDir = join(fake, "modules");
	mkdirSync(bundleCache, { recursive: true });
	mkdirSync(moduleDir, { recursive: true });
	writeFileSync(join(moduleDir, "lo_probe_module.py"), "VALUE = 1\n");

	const probe = `import sys; sys.path.insert(0, ${JSON.stringify(moduleDir)}); import lo_probe_module; print(sys.pycache_prefix or '')`;

	// The ambient environment the incident ran under: a prefix inside the bundle,
	// and no refusal. Set on the real `process.env` rather than handed in as a
	// base, because inheriting it is the mechanism under test.
	const originalPrefix = process.env.PYTHONPYCACHEPREFIX;
	const originalRefusal = process.env.PYTHONDONTWRITEBYTECODE;
	try {
		process.env.PYTHONPYCACHEPREFIX = bundleCache;
		// biome-ignore lint/performance/noDelete: an ABSENT variable is not an empty one; `process.env.X = undefined` stores the string "undefined"
		delete process.env.PYTHONDONTWRITEBYTECODE;

		const control = spawnSync("python3", ["-c", probe], {
			encoding: "utf8",
			env: hostileFixtureEnv(bundleCache),
		});
		if (control.error) {
			t.skip(`no python3 on PATH to measure with: ${control.error.message}`);
			return;
		}
		assert.equal(
			control.stdout.trim(),
			bundleCache,
			`the fixture arm must resolve its prefix to the bundle, or it is not the incident's shape: ${control.stderr}`,
		);
		const written = pycFilesUnder(app);
		assert.ok(
			written.length > 0,
			`the fixture must be a live write target, or the arm below proves nothing: status=${control.status} stderr=${control.stderr}`,
		);
		// The mirror layout, which is what made the heal refuse: the prefix
		// directory, then the absolute source path minus its root - no
		// `__pycache__` anywhere, which is why `isPythonBytecodePath` had to stop
		// requiring one.
		assert.ok(
			written.some((file) => /lo_probe_module\.cpython-3\d+\.pyc$/.test(file)),
			`the write must land in the mirrored cache tree the incident produced: ${JSON.stringify(written)}`,
		);

		// Empty the fixture, then run the SAME import through this file's own spawn
		// environment while the hostile value is still ambient: exactly the two
		// conditions the field had, and the app must be untouched.
		rmSync(app, { recursive: true, force: true });
		mkdirSync(bundleCache, { recursive: true });

		const guarded = spawnSync("python3", ["-c", probe], {
			encoding: "utf8",
			env: pythonChildEnv(),
		});
		assert.equal(guarded.status, 0, `the spawn must run: ${guarded.stderr}`);
		// Asserted from the child's own report rather than from the object we handed
		// it: the value that matters is the one CPython resolved.
		const childPrefix = guarded.stdout.trim();
		assertUsablePrefix(
			childPrefix,
			"the suite's own spawn environment, as the child resolved it",
		);
		assert.notEqual(
			childPrefix,
			bundleCache,
			"an inherited in-bundle prefix must not survive into a spawn's environment",
		);
		assert.deepEqual(
			pycFilesUnder(app),
			[],
			`the suite's own spawn environment must leave the bundle untouched: ${JSON.stringify(pycFilesUnder(app))}`,
		);
	} finally {
		// biome-ignore lint/performance/noDelete: an ABSENT variable is not an empty one; `process.env.X = undefined` stores the string "undefined"
		if (originalPrefix === undefined) delete process.env.PYTHONPYCACHEPREFIX;
		else process.env.PYTHONPYCACHEPREFIX = originalPrefix;
		if (originalRefusal === undefined)
			// biome-ignore lint/performance/noDelete: an ABSENT variable is not an empty one; `process.env.X = undefined` stores the string "undefined"
			delete process.env.PYTHONDONTWRITEBYTECODE;
		else process.env.PYTHONDONTWRITEBYTECODE = originalRefusal;
		rmSync(fake, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// Every spawn site, enumerated

/**
 * `source` with comments blanked out, keeping every offset and newline.
 *
 * Needed because the scan below is textual: a `spawn (` inside a doc comment -
 * and this codebase has several, they are how these rules are explained - is
 * not a call site, and a table that demanded one would be asserting on prose.
 * Length-preserving so the line numbers it reports are the file's own.
 */
function blankComments(source) {
	let out = "";
	let i = 0;
	while (i < source.length) {
		const ch = source[i];
		const next = source[i + 1];
		if (ch === "/" && next === "/") {
			while (i < source.length && source[i] !== "\n") {
				out += " ";
				i += 1;
			}
			continue;
		}
		if (ch === "/" && next === "*") {
			out += "  ";
			i += 2;
			while (
				i < source.length &&
				!(source[i] === "*" && source[i + 1] === "/")
			) {
				out += source[i] === "\n" ? "\n" : " ";
				i += 1;
			}
			out += "  ";
			i += 2;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			out += ch;
			i += 1;
			while (i < source.length) {
				if (source[i] === "\\") {
					out += `${source[i]}${source[i + 1] ?? ""}`;
					i += 2;
					continue;
				}
				out += source[i];
				if (source[i] === ch) {
					i += 1;
					break;
				}
				i += 1;
			}
			continue;
		}
		out += ch;
		i += 1;
	}
	return out;
}

const CHILD_PROCESS_NAMES = [
	"spawn",
	"spawnSync",
	"exec",
	"execSync",
	"execFile",
	"execFileSync",
];

/** Every `.ts` under `src/main`, excluding test files. */
function mainProcessSources() {
	const files = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const child = join(dir, entry.name);
			if (entry.isDirectory()) walk(child);
			else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
				files.push(child);
			}
		}
	};
	walk(join(process.cwd(), "src", "main"));
	return files.sort();
}

/**
 * The local names a file can call this module's functions through, in every
 * shape a file in this tree actually uses:
 *
 * - an ESM named import, `import { spawnSync } from "node:child_process"`;
 * - an ESM namespace import, `import * as cp from "node:child_process"`;
 * - a destructured CommonJS require,
 *   `const { spawnSync } = require("node:child_process")`;
 * - a namespace CommonJS require, `const cp = require("node:child_process")`.
 *
 * Why all four rather than the ESM spelling alone (QA round 2, Q1): the harness
 * scan reads `.cjs`/`.js` files, and compiling to CommonJS *is* how those files
 * bind this module - so a scan that knew only `import` reported "no sites" for
 * exactly the files the widening was for. QA's repro: a `.cjs` doing
 * `const { spawnSync } = require("node:child_process")` and then spawning an
 * interpreter passed unflagged, while the identical call written chained
 * (`require(...).spawnSync(...)`) or imported failed by name. Both `require`
 * shapes are parsed from the raw text rather than the comment-blanked source,
 * matching the ESM parse below, because a harness that WRITES such a line into a
 * fixture string is still a file this scanner must read with its eyes open: the
 * cost of being wrong that way is an extra site to classify, and the cost of the
 * other way is a blind spot.
 */
function childProcessBindings(raw) {
	const named = new Set();
	const namespaces = new Set();
	const addDestructured = (bindings) => {
		for (const part of bindings.split(",")) {
			// `spawnSync: run` binds the LOCAL name, which is what a call site uses.
			const local = (part.includes(":") ? part.split(":")[1] : part).trim();
			if (local && /^[A-Za-z_$][\w$]*$/.test(local)) named.add(local);
		}
	};
	for (const match of raw.matchAll(
		/import\s*\{([^}]*)\}\s*from\s*"node:child_process"/g,
	)) {
		addDestructured(match[1]);
	}
	for (const match of raw.matchAll(
		/import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s*from\s*"node:child_process"/g,
	)) {
		namespaces.add(match[1]);
	}
	for (const match of raw.matchAll(
		/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\("node:child_process"\)/g,
	)) {
		addDestructured(match[1]);
	}
	for (const match of raw.matchAll(
		/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\("node:child_process"\)/g,
	)) {
		namespaces.add(match[1]);
	}
	return { named, namespaces };
}

/**
 * Every child-process call site in the shipping main-process sources, in file
 * order, with the balanced text of its argument list.
 *
 * What it counts: names bound from `node:child_process` in that file
 * (`childProcessBindings` above - named imports, a namespace import, a
 * destructured require, a namespace require), and the
 * `require("node:child_process").name(` spelling `index.ts` uses. `RegExp.exec`
 * is deliberately not a child process, so a `.exec(` whose receiver is anything
 * else is skipped — which is also why the receiver is checked rather than the
 * name alone.
 */
function findChildProcessSites(files = mainProcessSources()) {
	const sites = [];
	for (const file of files) {
		let raw;
		try {
			raw = readFileSync(file, "utf8");
		} catch (error) {
			/*
			 * A LISTED FILE THAT NO LONGER EXISTS HAS NO SITES. The harness lanes run
			 * concurrently inside one CI shard, and several of them build a transient
			 * esbuild bundle next to their own sources: the walk lists it, the lane
			 * that wrote it removes it, and the read lands on nothing. That is not a
			 * gap in the scan - the vanished file is a bundle of sources this file
			 * reads directly - so it is skipped. Any other read error is still a real
			 * failure and must not be swallowed.
			 */
			if (error?.code === "ENOENT") continue;
			throw error;
		}
		const source = blankComments(raw);
		const { named, namespaces } = childProcessBindings(raw);
		if (
			named.size === 0 &&
			namespaces.size === 0 &&
			!/require\("node:child_process"\)/.test(raw)
		) {
			continue;
		}
		const found = [];
		for (const name of CHILD_PROCESS_NAMES) {
			if (!named.has(name)) {
				const pattern = new RegExp(
					`require\\("node:child_process"\\)\\.${name}\\s*\\(`,
					"g",
				);
				for (const match of source.matchAll(pattern)) {
					found.push({ name, at: match.index + match[0].indexOf(name) });
				}
			} else {
				for (const match of source.matchAll(
					new RegExp(`(?<!\\.)\\b${name}\\s*\\(`, "g"),
				)) {
					found.push({ name, at: match.index });
				}
			}
			// A namespace binding is a third way to reach the same functions, and it is
			// how a `.cjs` file calls through one object it required once.
			for (const namespace of namespaces) {
				for (const match of source.matchAll(
					new RegExp(`\\b${namespace}\\.${name}\\s*\\(`, "g"),
				)) {
					found.push({ name, at: match.index });
				}
			}
		}
		found.sort((a, b) => a.at - b.at);
		const seen = {};
		for (const site of found) {
			seen[site.name] = (seen[site.name] ?? 0) + 1;
			let depth = 0;
			let end = source.indexOf("(", site.at);
			for (; end < source.length; end += 1) {
				if (source[end] === "(") depth += 1;
				else if (source[end] === ")") {
					depth -= 1;
					if (depth === 0) break;
				}
			}
			sites.push({
				file: relative(process.cwd(), file),
				line: raw.slice(0, site.at).split("\n").length,
				name: site.name,
				index: seen[site.name],
				text: raw.slice(source.indexOf("(", site.at) + 1, end),
			});
		}
	}
	return sites;
}

/**
 * The guarded environment a spawn has to pass, asserted on the call's own text.
 *
 * Not the only assertion about it: the cases above drive the three spawn classes
 * that run our interpreter and read the environment the child is actually given
 * (`backendSpawnEnv`, the install script's `env`, the update service's
 * `pythonSpawnEnv`). This is the coverage half - every site in the file, and a
 * new one fails for being absent rather than for what it does.
 */
const GUARDED_ENV =
	/withPythonBytecodeCache|backendSpawnEnv\(|pythonSpawnEnv\(/;

/**
 * A spawn that runs an interpreter this app ships, and the guard it must carry.
 */
function runsPython(file, name, index, env, why, binding) {
	return { file, name, index, kind: "python", env, why, binding };
}

/** A spawn that starts no interpreter, with the command it starts. */
function runsCommand(file, name, index, command, why) {
	return { file, name, index, kind: "command", command, why };
}

/**
 * A spawn whose command is the caller's, with the call sites that decide it.
 */
function passThrough(file, name, index, why) {
	return { file, name, index, kind: "passthrough", why };
}

/**
 * Every child-process spawn site in the main process, and what it must carry.
 *
 * Why a table the test walks rather than a case per site: the failure this file
 * exists to remove is a spawn site that forgets the guard, and the site that
 * forgets it is the one somebody adds next month. The scan above finds every
 * site; anything it finds that is not named here fails, so the table is the
 * place a new spawn has to be considered - either with the guarded environment
 * it passes, or with the reason no interpreter runs under it.
 *
 * The command rows are the second half of the same property: they assert the
 * command the call actually starts, so a row cannot go on claiming "no
 * interpreter here" after the command under it changed.
 */
const SPAWN_SITES = [
	runsCommand(
		"src/main/install-group-run.ts",
		"spawnSync",
		1,
		/"ps"/,
		"reads the group leader's start stamp, so a recycled pid cannot be mistaken for the installer this app started; `ps` is a system tool, not an interpreter",
	),
	runsCommand(
		"src/main/install-group-run.ts",
		"spawnSync",
		2,
		/invocation\.command/,
		"stops the updater's Windows process tree; invocation.command is taskkill with hidden window options, a system tool, not an interpreter",
	),
	passThrough(
		"src/main/install-group-run.ts",
		"spawn",
		1,
		"the process-group runner's child - the install's own updater. Its environment is deliberately the CALLER's, so the guard is asserted where the environment is built: `update-service.ts`'s run site must pass `{ ...this.pythonSpawnEnv(), PATH: updatePath }`, which the update service's own case checks by name.",
	),
	runsPython(
		"src/main/backend/managed-python.ts",
		"spawn",
		1,
		/env:\s*isolated/,
		"the owned backend-preparation smoke child; its env is the blocked allowlist bound to withPythonBytecodeCache",
		/const isolated = withPythonBytecodeCache\(/,
	),
	runsCommand(
		"src/main/backend/backend-installer.ts",
		"spawn",
		1,
		/"taskkill"/,
		"kills a stuck install process by pid; taskkill is a macOS/Windows tool, not an interpreter",
	),
	runsPython(
		"src/main/backend/backend-installer.ts",
		"spawn",
		2,
		/*
		 * A property SHORTHAND, not the word `env`.
		 *
		 * This row matched `/\benv\b/`, which `env: process.env` satisfies - so it
		 * asserted that the property was called `env` and would have stayed green for
		 * an unguarded spawn that handed the script the ambient environment (review
		 * R6). It now requires `env` to be passed as a bare shorthand, and the binding
		 * below requires that identifier to be the one `withPythonBytecodeCache`
		 * built, which is the pair the managed-python row above already uses.
		 */
		/(?:\{|,)\s*env\s*,/,
		"the install script, which creates the venv with the bundled interpreter and pips into it, so its `env` is built by `withPythonBytecodeCache` (asserted by the installer case above)",
		/const env: Record<string, string \| undefined> =\s*withPythonBytecodeCache\(/,
	),
	runsPython(
		"src/main/backend/backend-service.ts",
		"spawn",
		1,
		/*
		 * The plan's environment, not a `spawn` argument of its own.
		 *
		 * #180 collapsed this file's two serve spawns and its two taskkill spawns
		 * into this one call, which starts the plan `ownedServeLaunch` returned, so
		 * the environment arrives as the plan's field. The binding below is what
		 * keeps that a guard rather than a shape: the plan is handed the
		 * environment `backendSpawnEnv()` built, and that builder is where
		 * `withPythonBytecodeCache` is applied.
		 */
		/env:\s*launch\.env/,
		"the owned serve launch, whose plan carries the environment `this.backendSpawnEnv(targetExecutable)` built, whichever interpreter it admitted",
		/const env = this\.backendSpawnEnv\(/,
	),
	passThrough(
		"src/main/backend/owned-serve-launch.ts",
		"spawn",
		1,
		"the bounded interpreter probe: `command` is a candidate the resolution admitted and `env` is its caller's. It has two callers, and BOTH hand it a guarded environment: `ownedServeLaunch`, whose one caller - `backend-service.ts` - passes the environment `backendSpawnEnv()` built (asserted by the row above), and `probeGlobalLauncher`, whose caller hands `withPythonBytecodeCache(process.env, appDataPath)` because the launcher's interpreter imports `local_operator` too. The site itself never decides the environment it runs a probe under, which is what keeps those two guards the visible ones",
	),
	runsCommand(
		"src/main/backend/discovery.ts",
		"execFileSync",
		1,
		/"lsof"/,
		"reads WHICH pid holds a listening socket (`lsof -nP -iTCP:<port> -sTCP:LISTEN -t`) when an occupant never answered `/health` and so cannot name itself; `lsof` is that tool and starts no interpreter. The port is an integer this app parsed out of its own configured address, never a caller-supplied string",
	),
	runsCommand(
		"src/main/backend/discovery.ts",
		"execFileSync",
		2,
		/"\/bin\/ps"/,
		"reads one pid's PROCESS STATE (`ps -o state= -p <pid>`) to tell a zombie from a live daemon, which signal 0 cannot; `/bin/ps` is that tool and starts no interpreter",
	),
	runsCommand(
		"src/main/heif-preview.ts",
		"execFile",
		1,
		/^\s*"\/usr\/bin\/sips",\s*args,/,
		"queries dimensions and converts the private HEIF snapshot using macOS's native sips binary; execFile starts that literal executable directly, with no shell or Python interpreter",
	),
	// `index.ts` has no child-process site left: #180 removed every name and image
	// sweep (`pkill`, `killall`, `taskkill /im`, `xargs -r kill`, a `ps | grep`
	// pipeline) and replaced them with cleanup scoped to the child this app
	// spawned, so the rows that used to name those sites are gone with the calls
	// they described. The file is deliberately NOT exempted as a whole: the
	// scanner still walks it, so a new `spawn(pythonPath)` there fails this test
	// for being unlisted rather than hiding behind a file-level exemption.

	runsCommand(
		"src/main/shell-path.ts",
		"spawn",
		1,
		/shell,\s*\[\.\.\.args\]/,
		"the user's own login shell (`defaultShell(env)`, run as `-l -i -c`) asked to print `$PATH` between sentinels, so a console surface and the backend see the environment the user's terminal has. It runs no interpreter of ours: the command is `command printf` over `$PATH`, the startup files it sources are the user's own, and no guarded environment applies or is wanted here - the child is deliberately handed the launch environment, because the whole point is to read what THAT environment's shell would produce",
	),

	runsCommand(
		"src/main/update-install.ts",
		"execFileSync",
		1,
		/"where"/,
		"`resolveGlobalConsoleScript`'s Windows arm: `where` asks for the same console-script names the Unix arm resolves through `resolveCommandPath`, and `where` starts no interpreter",
	),
	passThrough(
		"src/main/update-service.ts",
		"execFile",
		1,
		"the update service's `runCommand`: it runs `codesign` (inherited environment, its own call sites below) and the installer list probes (`uv tool list`, `pipx list`), which pass `pythonSpawnEnv()` - asserted by the runCommand case above",
	),
	passThrough(
		"src/main/update-service.ts",
		"execFileSync",
		1,
		"`readCommandOutput`, used for /bin/ps and /usr/bin/defaults - no interpreter among its call sites",
	),
	runsCommand(
		"src/main/update-service.ts",
		"spawnSync",
		1,
		/jobProbe/,
		"asks launchd what ShipIt's install job is doing (running, registered, absent or unread); `jobProbe` is `/bin/launchctl` from `watchdogSignals`. This is the file's FIRST spawnSync because the probe moved out of the class to module scope, where the launch hold can reach it before any service exists (see `probeShipItInstallJobState`)",
	),
	runsCommand(
		"src/main/update-service.ts",
		"spawnSync",
		2,
		/\/usr\/bin\/osascript/,
		"raises the launch hold's notice through the channel the install's own messages use (`display notification`), synchronously so its exit status is the delivery record the log line carries; it starts no interpreter",
	),
	runsCommand(
		"src/main/update-service.ts",
		"spawnSync",
		3,
		/"\/bin\/launchctl"/,
		"removes ShipIt's launchd job",
	),
	passThrough(
		"src/main/update-service.ts",
		"spawn",
		1,
		"the update extraction (`runExtraction`): the command is `/usr/bin/ditto` by default and the caller's only in a test, and the argv is `update-shipit.ts`'s `extractionArguments`. No interpreter runs under it; it is spawned detached so the bound can take its whole process group down, and its environment is inherited because `ditto` reads nothing from ours",
	),
	runsCommand(
		"src/main/update-service.ts",
		"spawn",
		2,
		/plan\.script/,
		"the relaunch watchdog: a shell script that waits for the swap and starts the app again, or for the installer this app spawned to go. It runs no interpreter; the app it starts applies the guards to its own spawns, and the watchdog's `env` is the inherited one plus the plan's variables",
	),
	runsCommand(
		"src/main/update-service.ts",
		"spawn",
		3,
		/plan\.args/,
		"the installer spawner: a shell that waits - bounded and logged since the 2026-10-11 stall - for this process's pid to go and then `exec`s Apple's ShipIt. It runs no interpreter - the process it becomes is Apple's installer - and its `env` is the inherited one plus the plan's five variables (`update-shipit.ts`'s `buildInstallerSpawn`; the fifth is the app's own executable for the pre-signal identity check)",
	),
	passThrough(
		"src/main/webauthn.ts",
		"execFile",
		1,
		"the signature probe's runner: `file` is the parameter a test injects, and the only value the app itself passes is `/usr/bin/codesign` with an explicit argv (`-dv --verbose=4`, `-d --entitlements - --xml`). No interpreter, and no environment of its own: the child inherits this process's",
	),
	passThrough(
		"src/main/console/native-capacity.ts",
		"execFile",
		1,
		"the console host's native-capacity probe: the executable is `readNumber`'s parameter, and the app's own callers pass `/usr/sbin/sysctl` (its one real call site). A caller MAY hand it a caller-verified python (`nativeCapacityProbe(trustedPython)`), so this is a pass-through rather than a no-interpreter command — and it needs no bytecode guard because it never inherits an environment: its `env` is a FIXED minimal allowlist (`PATH`, `LANG`, `LC_ALL`), so no ambient `PYTHON*` variable can reach the child, and the python form runs `-I -S -c` (isolated, which also ignores `PYTHON*`) importing only the C extension `resource`, so it writes no `.pyc` anywhere",
	),
	runsCommand(
		"src/main/voice/qwen-rig.ts",
		"execFileSync",
		1,
		/"ps"/,
		"reads one recorded pid's process group and command line (`ps -o pgid=,command= -p <pid>`) so the voice rig reaps a leftover s2s group only when it is still the s2s this app started from this rig, not a recycled pid; `ps` is that tool and starts no interpreter",
	),
	runsCommand(
		"src/main/voice/qwen-rig.ts",
		"execFile",
		1,
		/^\s*file,\s*args,/,
		"the ONE async helper (`capture`) behind the footprint guard (§9 layer 3): it enumerates the s2s group with `ps -o pid= -g <pgid>` and sums it with `footprint -f bytes --noCategories <pids>`, the only reading that counts Metal/GPU buffers - `ps` RSS reports the CPU side only and the leak the budget guard exists for is Metal. ASYNC on purpose (review M4): the 5 s poll runs on the main thread. Neither tool starts an interpreter",
	),
	runsCommand(
		"src/main/computer-host.ts",
		"execFile",
		1,
		/^\s*"\/usr\/bin\/plutil",\s*\["-convert", "json", "-o", "-", plistPath\],/,
		"`readBinaryPlistJson` converts binary `Info.plist` files to JSON to resolve installed app names and bundle IDs; `/usr/bin/plutil` is a native macOS utility and runs no Python interpreter",
	),
	runsCommand(
		"src/main/computer-host.ts",
		"execFileSync",
		1,
		/^\s*command,\s*args,/,
		"`defaultExecRunner` backs `verifyMacosBundleSignature` (running `/usr/bin/codesign` with `--verify --deep --strict` and `-dvv` to validate the signed `Local Operator Computer.app` Swift bundle and extract its CDHash before atomic staging) and `defaultListPosixProcesses` / `queryDarwinProcessEnv` (running `/bin/ps` for macOS companion process discovery and environment verification); `/usr/bin/codesign` and `/bin/ps` are macOS system utilities and start no Python interpreter",
	),
	runsCommand(
		"src/main/computer-host.ts",
		"spawn",
		1,
		/^\s*"\/usr\/bin\/open",\s*openArgs,/,
		"launches the signed, staged macOS `Local Operator Computer.app` Swift bundle via LaunchServices (`/usr/bin/open -g -n -a <bundlePath> --env LOCAL_OPERATOR_COMPUTER_MANAGED=1 --args ...`) so macOS TCC attributes Accessibility/Input/Screen Recording permissions to the companion `.app` instead of the parent Electron process; `/usr/bin/open` starts the native Swift companion and never runs a Python interpreter",
	),
	runsCommand(
		"src/main/computer-host.ts",
		"spawn",
		2,
		/^\s*executablePath,\s*args,/,
		"spawns the native Local Operator Computer companion directly when not launching a macOS `.app` bundle (the compiled Rust binary on Windows/Linux, or an explicit standalone executable in unpackaged dev/tests); it runs the native companion binary directly and never starts a bundled Python interpreter",
	),
];

test("every child-process spawn site is enumerated, and the python ones carry the guards", () => {
	const sites = findChildProcessSites();
	// Asserted rather than assumed, so a scanner that silently stopped matching
	// cannot make this pass by finding nothing: one site per row is the table's
	// own count.
	assert.equal(
		sites.length > 0,
		true,
		"the scan found no child-process call sites at all, which means the scan is broken rather than that the app starts nothing",
	);

	// The other half of every python row, asserted once because there is one
	// builder: the shared environment has to set BOTH variables - the prefix
	// decides where a write goes, the flag is what refuses it - and a per-site
	// grep for a name would pass on a file that merely mentions it (review R6).
	const builder = readFileSync(
		join(process.cwd(), "src/main/python-bytecode-cache.ts"),
		"utf8",
	);
	assert.match(
		builder,
		/PYTHONPYCACHEPREFIX:\s*prefix/,
		"the guarded environment must set PYTHONPYCACHEPREFIX to the prefix it resolved",
	);
	assert.match(
		builder,
		/PYTHONDONTWRITEBYTECODE:\s*"1"/,
		"and PYTHONDONTWRITEBYTECODE, unconditionally: the spawns that reach it are the ones we start",
	);

	const key = (site) => `${site.file}#${site.name}#${site.index}`;
	const rows = new Map(SPAWN_SITES.map((row) => [key(row), row]));

	const unlisted = sites.filter((site) => !rows.has(key(site)));
	assert.deepEqual(
		unlisted.map(
			(site) =>
				`${site.file}:${site.line} ${site.name} #${site.index}: ${site.text.replace(/\s+/g, " ").trim().slice(0, 80)}`,
		),
		[],
		"every spawn site must be named in SPAWN_SITES - either with the guarded environment it passes (runsPython), or with the command it starts and the reason no interpreter runs under it (runsCommand/passThrough). A new site fails here on purpose: that is the site most likely to have forgotten the guard.",
	);

	const stale = SPAWN_SITES.filter(
		(row) => !sites.some((site) => key(site) === key(row)),
	);
	assert.deepEqual(
		stale.map(key),
		[],
		"SPAWN_SITES names a call site that is no longer there; remove the row with the call, so the table stays a description of the tree",
	);

	for (const site of sites) {
		const row = rows.get(key(site));
		const where = `${site.file}:${site.line} ${site.name} #${site.index}`;
		if (row.kind === "python") {
			assert.match(
				site.text,
				row.env,
				`${where} runs an interpreter we ship and must hand it the guarded environment (${row.why})`,
			);
			assert.match(
				readFileSync(join(process.cwd(), site.file), "utf8"),
				GUARDED_ENV,
				`${where} must build its environment with withPythonBytecodeCache (or the service's own wrapper): ${row.why}`,
			);
			if (row.binding) {
				assert.match(
					readFileSync(join(process.cwd(), site.file), "utf8"),
					row.binding,
					`${where} passes an environment that must be bound to the guarded builder: ${row.why}`,
				);
			}
		} else if (row.kind === "command") {
			assert.match(
				site.text,
				row.command,
				`${where} must still start the command its row names (${row.why})`,
			);
		}
	}
});

/**
 * The spawn sites in THIS file, and the environment each one is handed.
 *
 * Why the harness needs the same table as the tree it tests: on 2026-09-15 a
 * case in this file spread `process.env` into a real interpreter, the ambient
 * `PYTHONPYCACHEPREFIX` pointed inside the operator's installed app, and the
 * child wrote 19 `.pyc` into `/Applications/Local Operator.app`, which macOS then
 * reported as `file added:` violations. The suite has to be held to the rule it
 * asserts of the app, and a new spawn here is the site most likely to break it
 * silently - which is why an unlisted site fails rather than merely being noted.
 *
 * Each row states either the command it must still start, or the environment it
 * must state itself, or neither (a site whose call text is asserted to carry no
 * `env:` at all). The failure mode this table is about is a python spawn that
 * inherits: an `env: { ...process.env }` here would be green on CI, where the
 * ambient environment carries no `PYTHON*` variables at all, and destructive in
 * an agent shell, where it does.
 */
const SUITE_PATH = relative(process.cwd(), fileURLToPath(import.meta.url));

const SUITE_SPAWN_SITES = [
	{
		name: "spawnSync",
		index: 1,
		command: /\/bin\/bash/,
		env: /env:\s*pythonChildEnv\(/,
		why: "the shipped macOS install script, run under a real bash with the prefix and the refusal stated by pythonChildEnv; the script's own interpreter is a stub, and a case that wants the script's own default passes PYTHONPYCACHEPREFIX: undefined through the helper's extras",
	},
	{
		name: "spawnSync",
		index: 2,
		command: /\/bin\/ls/,
		env: null,
		why: "`ls -led` reads one path's access-control entries; it is not an interpreter and the row asserts the call carries no `env:` to inherit",
	},
	{
		name: "spawnSync",
		index: 3,
		command: /python3/,
		env: /env:\s*pythonChildEnv\(/,
		why: "the real-CPython control run: writes enabled, and its cache prefix is this test's own scratch directory",
	},
	{
		name: "spawnSync",
		index: 4,
		command: /python3/,
		env: /env:\s*pythonChildEnv\(/,
		why: "the same import with the guard on PYTHONPATH and the refusal still absent, so the guard is the only thing preventing the write",
	},
	{
		name: "spawnSync",
		index: 5,
		command: /python3/,
		env: /env:\s*hostileFixtureEnv\(/,
		why: "THE ONE DELIBERATE EXCEPTION: the fixture arm of the hostile-prefix case, which hands a real interpreter an in-bundle prefix so the case can prove the fixture is a live write target. Its target is always a Fake.app under this run's tmp directory, and the row exists so that a second spawn of this kind cannot appear unnoticed",
	},
	{
		name: "spawnSync",
		index: 6,
		command: /python3/,
		env: /env:\s*pythonChildEnv\(/,
		why: "the guarded arm of the same case: an ambient in-bundle prefix is stripped, and the bundle has to come back untouched",
	},
];

test("every spawn in this suite states its own python environment", () => {
	const sites = findChildProcessSites([fileURLToPath(import.meta.url)]);
	assert.ok(
		sites.length > 0,
		"the scan found no child-process call sites in this file at all, which means the scan is broken rather than that the suite starts nothing",
	);

	const key = (site) => `${site.name}#${site.index}`;
	const rows = new Map(SUITE_SPAWN_SITES.map((row) => [key(row), row]));
	for (const site of sites) {
		const id = key(site);
		assert.ok(
			rows.has(id),
			`${SUITE_PATH}:${site.line} ${site.name} #${site.index} is not in SUITE_SPAWN_SITES: ${site.text.replace(/\s+/g, " ").trim().slice(0, 120)}. A new spawn in the suite most likely inherits PYTHONPYCACHEPREFIX from the shell it runs in, which is how this file wrote bytecode into the operator's installed app - add a row stating its environment.`,
		);
	}
	const stale = SUITE_SPAWN_SITES.filter(
		(row) => !sites.some((site) => key(site) === key(row)),
	);
	assert.deepEqual(
		stale.map(key),
		[],
		"SUITE_SPAWN_SITES names a call site this file no longer has; remove the row with the call",
	);

	for (const site of sites) {
		const row = rows.get(key(site));
		const where = `${SUITE_PATH}:${site.line} ${site.name} #${site.index}`;
		if (row.command) {
			assert.match(
				site.text,
				row.command,
				`${where} must still start the tool its row names (${row.why})`,
			);
		}
		if (row.env) {
			assert.match(
				site.text,
				row.env,
				`${where} must state its own environment rather than inheriting one (${row.why})`,
			);
		} else {
			assert.doesNotMatch(
				site.text,
				/env:/,
				`${where} names no environment in its row, so it must pass none: an inherited environment here is the mechanism under test (${row.why})`,
			);
		}
	}
});

// ---------------------------------------------------------------------------
// The shared helper, and every harness site that must use it

/**
 * The helper's own contract, asserted here because every harness depends on it.
 *
 * This file's cases above exercise it through real spawns; these are the rules
 * themselves, so a change to the module has to face them directly rather than
 * only in the situations a case happens to construct. Every one of them was
 * live in the incident: an inherited prefix decided where a child wrote, an
 * inherited refusal stopped a control run writing at all, and a relative value
 * resolved against a cwd that was inside a bundle.
 */
test("the shared child-environment helper states the python variables it wants", () => {
	const ambient = {
		PATH: "/usr/bin",
		HOME: "/Users/someone",
		PYTHONPATH: "/somewhere/else",
		PYTHONHOME: "/somewhere/else/lib",
		PYTHONSTARTUP: "/somewhere/else/startup.py",
		PYTHONPYCACHEPREFIX: INSIDE_BUNDLE_PREFIX,
		PYTHONDONTWRITEBYTECODE: "1",
	};

	// The drop is the whole set, not the two this module sets: PYTHONPATH and
	// PYTHONHOME decide what a child imports and where its stdlib lives, which is
	// the same class of accident as the prefix.
	const stripped = withoutInheritedPythonEnv(ambient);
	assert.deepEqual(Object.keys(stripped).sort(), ["HOME", "PATH"]);
	assert.deepEqual(
		ambient.PYTHONPATH,
		"/somewhere/else",
		"the input is not mutated",
	);

	// A hostile ambient environment cannot survive into the child's own.
	const env = pythonChildEnv({ base: ambient });
	assert.equal(env.PYTHONPATH, undefined);
	assert.equal(env.PYTHONHOME, undefined);
	assert.equal(env.PATH, "/usr/bin", "everything else is passed through");
	assert.equal(env.PYTHONDONTWRITEBYTECODE, "1");
	assertUsablePrefix(env.PYTHONPYCACHEPREFIX, "the default prefix");

	// The two placements that reach a bundle are refused rather than replaced,
	// because a caller that named one has a bug this has to surface: silently
	// substituting a scratch directory would leave the caller believing its own
	// placement was used. `prefix` and a late `extra` are both checked, since the
	// extras are applied last and could otherwise smuggle one in.
	for (const [label, options] of [
		["a relative prefix", { prefix: "relcache" }],
		["an in-bundle prefix", { prefix: INSIDE_BUNDLE_PREFIX }],
		[
			"a relative prefix through extra",
			{ extra: { PYTHONPYCACHEPREFIX: "./relcache" } },
		],
		[
			"an in-bundle prefix through extra",
			{ extra: { PYTHONPYCACHEPREFIX: INSIDE_BUNDLE_PREFIX } },
		],
	]) {
		assert.throws(
			() => pythonChildEnv({ base: ambient, ...options }),
			/re|lative|inside a bundle/,
			label,
		);
	}

	// `write: true` states NO refusal, which is what lets a control run produce the
	// write it exists to produce; the key is absent rather than empty, because an
	// empty value is still a set variable to a shell that tests for one.
	const writing = pythonChildEnv({ base: ambient, write: true });
	assert.equal("PYTHONDONTWRITEBYTECODE" in writing, false);
	assertUsablePrefix(writing.PYTHONPYCACHEPREFIX, "the control run's prefix");

	// And an explicit `undefined` removes a key, which is how the install-script
	// case reaches "the script under test has to default the prefix itself".
	const scripted = pythonChildEnv({
		base: ambient,
		extra: { PYTHONPYCACHEPREFIX: undefined },
	});
	assert.equal("PYTHONPYCACHEPREFIX" in scripted, false);
});

/**
 * Every `.mjs`, `.cjs` or `.js` under `scripts/` and `bin/`, except this file.
 *
 * The two roots are the whole harness surface: `scripts/` is the proof harnesses,
 * evidence rigs and release gates, and `bin/` is the CLI shims those gates and the
 * shipped package run. The extensions are all three because a rig may be written
 * in any of them - measured at review round 2, 193 `.mjs`/`.cjs`/`.js` files under
 * `scripts/` and 4 under `bin/`, and the scan covered only the `.mjs` ones under
 * `scripts/` before that, which is a coverage claim wider than its coverage. There
 * is no interpreter in any non-`.mjs` file today, so that was a latent gap rather
 * than a live miss; widening it costs one predicate and closes it.
 *
 * This file is excluded because its own sites are pinned by the table above, with
 * the fixture arm among them; scanning it here too would need a second, weaker row
 * for the same call site.
 */
function harnessSources() {
	const here = fileURLToPath(import.meta.url);
	const files = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const child = join(dir, entry.name);
			if (entry.isDirectory()) walk(child);
			else if (/\.(mjs|cjs|js)$/.test(entry.name) && child !== here) {
				files.push(child);
			}
		}
	};
	for (const root of ["scripts", "bin"]) walk(join(process.cwd(), root));
	return files.sort();
}

/**
 * A python spawn in the harness tree, and how its environment is stated.
 *
 * `env` is matched against the call's own argument text (the helper called at
 * the site). `binding` is matched against the whole file, for the files that
 * build ONE environment and pass it at every site - the weaker of the two, so a
 * site that can assert inline does.
 */
const HARNESS_PYTHON_SPAWN_SITES = [
	{
		file: "scripts/model-uncertainty-native.mjs",
		name: "execFileSync",
		index: 2,
		binding:
			/export function modelBackendPythonEnv[\s\S]*?return pythonChildEnv\([\s\S]*?const env = modelBackendPythonEnv\(/,
		why: "production catalogue seed; shared boundary strips ambient Python variables and adds only the owned guard path",
	},
	{
		file: "scripts/model-uncertainty-native.mjs",
		name: "execFileSync",
		index: 3,
		binding:
			/export function modelBackendPythonEnv[\s\S]*?return pythonChildEnv\([\s\S]*?const env = modelBackendPythonEnv\(/,
		why: "read-only YAML durability probe; shared boundary strips ambient Python variables and adds only the owned guard path",
	},
	{
		file: "scripts/model-uncertainty-native.mjs",
		name: "spawn",
		index: 1,
		binding:
			/export function modelBackendPythonEnv[\s\S]*?return pythonChildEnv\([\s\S]*?const env = modelBackendPythonEnv\(/,
		why: "owned real-core server; shared boundary strips ambient Python variables and adds only the owned guard path",
	},
	{
		file: "scripts/model-uncertainty-native.test.mjs",
		name: "execFileSync",
		index: 4,
		env: /env:\s*pythonChildEnv\(/,
		why: "the pure Python delivery contracts use the canonical no-bytecode harness environment",
	},
	{
		file: "scripts/model-uncertainty-native.test.mjs",
		name: "execFileSync",
		index: 5,
		binding: /const guarded = modelBackendPythonEnv\(/,
		why: "hostile-prefix control executes the actual model backend environment builder against only an owned fake app and import marker",
	},
	{
		file: "scripts/browser-hover-press-proof.mjs",
		name: "spawn",
		index: 2,
		binding: /const env = pythonChildEnv\(\{/,
		why: "selection proof's real harness venv Python: isolated HOME/config, fresh bytecode cache with writes disabled, explicitly pinned PYTHONPATH, notifications and telemetry suppressed independently of the Electron child",
	},
	{
		file: "scripts/check-evidence.mjs",
		name: "spawnSync",
		index: 1,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "the flock guard, a real interpreter that holds the sweep's lease and then execs the node worker",
	},
	{
		file: "scripts/daemon-discovery-evidence.mjs",
		name: "spawn",
		index: 4,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "the fork-and-do-not-reap parent that keeps a real zombie alive for the pid-state probe",
	},
	{
		file: "scripts/daemon-discovery.test.mjs",
		name: "spawn",
		index: 2,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "the same zombie fixture, in the suite",
	},
	{
		file: "scripts/daemon-observation.test.mjs",
		name: "spawnSync",
		index: 1,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "resolving the interpreter its console-script fixtures name, so the launcher the decision runs is a real interpreter behind a real shebang rather than a script standing in for one",
	},
	{
		file: "scripts/evidence-run-guard.test.mjs",
		name: "spawnSync",
		index: 1,
		binding: /const env = pythonChildEnv\(\{/,
		why: "the lease contender; this file builds ONE environment (also with the CMUX_* scrub) and every site below passes it",
	},
	{
		file: "scripts/evidence-run-guard.test.mjs",
		name: "spawnSync",
		index: 4,
		binding: /const env = pythonChildEnv\(\{/,
		why: "the missing-command contender",
	},
	{
		file: "scripts/evidence-run-guard.test.mjs",
		name: "spawnSync",
		index: 5,
		binding: /const env = pythonChildEnv\(\{/,
		why: "the unavailable-fcntl host fixture, which runs the guard through runpy",
	},
	{
		file: "scripts/evidence-run-guard.test.mjs",
		name: "spawn",
		index: 1,
		binding: /const env = pythonChildEnv\(\{/,
		why: "the live lease holder",
	},
	{
		file: "scripts/evidence-run-guard.test.mjs",
		name: "spawn",
		index: 2,
		binding: /const env = pythonChildEnv\(\{/,
		why: "the dead-metadata contenders, which override HOME/TMPDIR on top of that env",
	},
	{
		file: "scripts/harvest-trace-order-fixture.mjs",
		name: "execFileSync",
		index: 1,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "the import probe that resolves WHICH interpreter can import the runtime; it starts the candidates this machine has, one of which is the installed app's copy",
	},
	{
		file: "scripts/harvest-trace-order-fixture.mjs",
		name: "execFileSync",
		index: 2,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "the runtime's own `read_transcript_page`, driven against the isolated session copy; this is the site review R1 / QA Q0 caught inheriting the ambient environment, and it was run on the operator's machine to produce the fixture",
	},
	{
		file: "scripts/app-icon-badge-scene.mjs",
		name: "execFileSync",
		index: 1,
		env: /env:\s*pythonChildEnv\(\{/,
		why: "the pinned core store writer uses the scene HOME/config/token via an explicitly sealed Python environment",
	},
	{
		file: "scripts/app-icon-badge-scene.mjs",
		name: "spawn",
		index: 1,
		env: /env:\s*pythonChildEnv\(\{/,
		why: "the pinned core server uses the same isolated scene environment and never inherits ambient Python bindings",
	},
	{
		file: "scripts/notifications-app-scene.mjs",
		name: "execFileSync",
		index: 1,
		env: /env:\s*pythonChildEnv\(\{/,
		why: "seeds and reads the notifications store through the PINNED core's own interpreter (the native scene's ground truth for which revision a read committed); its config dir is the scene's isolated one, passed through `extra`",
	},
	{
		file: "scripts/notifications-app-scene.mjs",
		name: "spawn",
		index: 1,
		env: /env:\s*pythonChildEnv\(\{/,
		why: "the pinned core's `local-operator serve` entry script, the native scene's backend; its HOME, config dir and desktop token are the scene's isolated ones, passed through `extra`",
	},
	{
		file: "scripts/owned-serve-lifecycle.test.mjs",
		name: "spawnSync",
		index: 1,
		binding: /const env = pythonChildEnv\(\{/,
		why: "resolves the reference interpreter this suite builds its fixture venv from",
	},
	{
		file: "scripts/owned-serve-lifecycle.test.mjs",
		name: "spawnSync",
		index: 3,
		binding: /const env = pythonChildEnv\(\{/,
		why: "`python -m venv` for the second claim's environment",
	},
	{
		file: "scripts/owned-serve-lifecycle.test.mjs",
		name: "spawnSync",
		index: 4,
		binding: /const env = pythonChildEnv\(\{/,
		why: "the venv interpreter's own `site` probe",
	},
	{
		file: "scripts/renderer-driver.mjs",
		name: "spawnSync",
		index: 2,
		env: /env:\s*pythonChildEnv\(\{\}\)/,
		why: "the conversation the U15 step's baseline read asks the terminal's own `read_pins` about, before anything is written (UX round 5, U15)",
	},
	{
		file: "scripts/renderer-driver.mjs",
		name: "spawnSync",
		index: 3,
		env: /env:\s*pythonChildEnv\(\{\}\)/,
		why: "the terminal's own writer PINNING a conversation this client's page does not carry - U15's own write (UX round 5, U15)",
	},
	{
		file: "scripts/renderer-driver.mjs",
		name: "spawnSync",
		index: 4,
		env: /env:\s*pythonChildEnv\(\{\}\)/,
		why: "the same writer UNPINNING it, because the check has to show the row LEAVES rather than being held by this client's memory (UX round 5, U15)",
	},
	{
		file: "scripts/renderer-driver.mjs",
		name: "spawnSync",
		index: 5,
		// This site binds its env from a local (`const env = pythonChildEnv({...})`), so the row
		// matches the BINDING rather than the call's `env:` argument: the U15 step's three spawns
		// sit above it and shifted it from #2 to #5 (QA round 6, Q6-1).
		binding: /const env = pythonChildEnv\(\{\}/,
		why: "the terminal's own `read_pins`, asked what the shared pin store holds after this app pinned from its own surface — the pins scene's `--tui-python` step",
	},
	{
		file: "scripts/renderer-driver.mjs",
		name: "spawnSync",
		index: 6,
		env: /env:\s*pythonChildEnv\(\{\}\)/,
		why: "the terminal's own `toggle_pin`, which is the write the TUI's `f10` makes — the cross-surface half of the same scene, and the only python this repository starts to WRITE a store rather than read one",
	},
	{
		file: "scripts/reload-reanchor-evidence.mjs",
		name: "execFileSync",
		/*
		 * #2 rather than #1: the reap's descendant walk calls `execFileSync("ps", …)`
		 * ABOVE this one, and the scan counts call sites in file order. A row's index
		 * moves when anything above it in the file is inserted, which is the reason
		 * each `why` here states what the call does rather than where it sits.
		 */
		index: 2,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "reads the version an installed build generation carries by running that generation's own interpreter; it is a REAL install tree under the operator's home rather than a fixture, so the environment is stated rather than inherited",
	},
	{
		file: "scripts/install-scripts-network.test.mjs",
		name: "spawnSync",
		index: 5,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "probes whether a host python3 interpreter is available before parsing and executing the install scripts' embedded verification probe",
	},
	{
		file: "scripts/install-scripts-network.test.mjs",
		name: "spawnSync",
		index: 6,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "syntax-checks the embedded verification Python probe extracted from the macOS, Linux, and Windows install scripts via ast.parse",
	},
	{
		file: "scripts/install-scripts-network.test.mjs",
		name: "spawnSync",
		index: 7,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "creates a scratch --without-pip venv for the real-path isolated-mode (-I -B) verification probe test",
	},
	{
		file: "scripts/install-scripts-network.test.mjs",
		name: "spawnSync",
		index: 8,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "queries sysconfig purelib inside the scratch venv with -I -B so the test writes its stub app and packaging shim into the right site-packages",
	},
	{
		file: "scripts/install-scripts-network.test.mjs",
		name: "spawnSync",
		index: 9,
		env: /env:\s*pythonChildEnv\(\{\s*extra:\s*\{\s*PYTHONPATH:\s*poisonDir\s*\}\s*\}\)/,
		why: "negative control running the extracted probe with -B (no -I) and an explicit poisoned PYTHONPATH to prove unisolated runs observe external .dist-info",
	},
	{
		file: "scripts/install-scripts-network.test.mjs",
		name: "spawnSync",
		index: 10,
		env: /env:\s*pythonChildEnv\(\{\s*extra:\s*\{\s*PYTHONPATH:\s*poisonDir\s*\}\s*\}\)/,
		why: "shipped -I -B invocation of the extracted probe under the same poisoned PYTHONPATH and CWD to prove isolated mode ignores external .dist-info",
	},
	{
		file: "scripts/managed-python.test.mjs",
		name: "execFileSync",
		index: 4,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "probes whether a host python3 interpreter is available before syntax-checking and running DEPENDENCY_PROBE",
	},
	{
		file: "scripts/managed-python.test.mjs",
		name: "execFileSync",
		index: 5,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "syntax-checks the shipped DEPENDENCY_PROBE Python source via ast.parse",
	},
	{
		file: "scripts/managed-python.test.mjs",
		name: "execFileSync",
		index: 6,
		env: /env:\s*pythonChildEnv\(\)/,
		why: "runs the shipped DEPENDENCY_PROBE against a scratch fake site-packages directory with broken and optional requirements",
	},
	{
		file: "scripts/submit-latency.test.mjs",
		name: "spawn",
		index: 1,
		env: /env:\s*pythonChildEnv\(\{/,
		why: "the supervisor that spawns the backend and reaps it; its cache goes to this process's own temp scratch and never under the run's config root, which the backend reads for its serve records",
	},
];

/**
 * The harness tree's half of the same rule, enumerated rather than trusted.
 *
 * Why this exists beside the table above: at review round 1 the incident's
 * mechanism was still live in three files this repository runs in the same
 * `pnpm test:desktop` pass - `check-evidence.mjs`, `daemon-discovery-evidence.mjs`
 * and the daemon suite's zombie fixture all handed a real interpreter an
 * inherited environment, and under the field's ambient shape that wrote 35 `.pyc`
 * into a fixture `.app` while the suite stayed green. A rule that only one file
 * keeps is a rule the next file does not have, so the check is a scan over both
 * harness roots, and a new python spawn in either fails here until it states its
 * environment.
 *
 * WHAT THE SCAN PROVES, EXACTLY (review round 2, R4; extended for QA round 2's
 * Q1), because the first version of this paragraph claimed more than the code
 * below it: it reads every `.mjs`/`.cjs`/`.js` file under `scripts/` and `bin/`,
 * resolves the four binding shapes a file can reach this module through (named
 * import, namespace import, destructured `require`, namespace `require` - see
 * `childProcessBindings`), and flags each child-process call site whose ARGUMENT
 * TEXT names a python - `python3`, the resolved `python`, a venv's `bin/python`, a
 * fixture's python stub.
 *
 * So the BINDING is no longer a blind spot and the COMMAND still is: a path built
 * at runtime (`spawn(resolveInterpreter())`, or a helper that hands back the
 * interpreter) names no python anywhere in the text, and no text scan can close
 * that. What bounds it is stated rather than assumed: `pythonChildEnv` is the only
 * environment builder in these trees that places a bytecode cache anywhere, so an
 * invisible site could only break the invariant by INHERITING an ambient prefix -
 * and that is measured at the suite level rather than argued, by running the whole
 * suite under an in-bundle ambient `PYTHONPYCACHEPREFIX` and counting what a
 * sentinel bundle gains (0 on this head; the commands and output are in PR #244's
 * body). A row that appears here is also read by a human when a new site shows up,
 * and every row names its reason.
 */
test("every python a harness names in its spawn states its own environment", () => {
	const all = findChildProcessSites(harnessSources());
	assert.ok(
		all.length > 0,
		"the scan found no child-process call sites under scripts/ or bin/ at all, which means the scan is broken rather than that the harnesses start nothing",
	);
	// The coverage the name claims is asserted rather than trusted: both roots are
	// read, and a non-`.mjs` file is among them - the 4 `.cjs`/`.js` files under
	// `scripts/` and the 4 `.js` shims under `bin/` are exactly what the first
	// version of this scan could not see (review round 2, R4).
	const scanned = harnessSources().map((file) => relative(process.cwd(), file));
	assert.ok(
		scanned.some((file) => file.startsWith("bin/")),
		`the scan must read bin/ as well as scripts/; it read ${scanned.length} files, none of them under bin/`,
	);
	assert.ok(
		scanned.some((file) => /\.(cjs|js)$/.test(file)),
		"the scan must read .cjs/.js files, not only .mjs",
	);

	const pythonSites = all.filter((site) => /python/i.test(site.text));
	assert.ok(
		pythonSites.length > 0,
		"the scan found no python-named spawn under scripts/ or bin/, which means its filter is broken rather than that the harnesses start none",
	);

	const key = (site) => `${site.file}#${site.name}#${site.index}`;
	const rows = new Map(
		HARNESS_PYTHON_SPAWN_SITES.map((row) => [key(row), row]),
	);
	for (const site of pythonSites) {
		assert.ok(
			rows.has(key(site)),
			`${site.file}:${site.line} ${site.name} #${site.index} names a python in its own argument text and is not in HARNESS_PYTHON_SPAWN_SITES: ${site.text.replace(/\s+/g, " ").trim().slice(0, 140)}. Build its environment with pythonChildEnv from scripts/python-child-env.mjs - an inherited PYTHONPYCACHEPREFIX is how a harness wrote 19 .pyc into the operator's installed app.`,
		);
	}
	assert.deepEqual(
		HARNESS_PYTHON_SPAWN_SITES.filter(
			(row) => !pythonSites.some((site) => key(site) === key(row)),
		).map(key),
		[],
		"HARNESS_PYTHON_SPAWN_SITES names a call site the scan no longer finds; remove the row with the call",
	);

	for (const site of pythonSites) {
		const row = rows.get(key(site));
		const where = `${site.file}:${site.line} ${site.name} #${site.index}`;
		assert.ok(
			row.env || row.binding,
			`${where} has a row that asserts nothing about its environment`,
		);
		if (row.env) {
			assert.match(
				site.text,
				row.env,
				`${where} must build its own environment with pythonChildEnv (${row.why})`,
			);
		} else {
			assert.match(
				readFileSync(join(process.cwd(), row.file), "utf8"),
				row.binding,
				`${where} passes an environment that must be bound to pythonChildEnv, not merely named (${row.why})`,
			);
		}
	}
});

/**
 * QA round 2, Q1: the widened file set is full of CommonJS, and the scan could
 * not see the binding those files use. Three arms rather than one, because the
 * finding was that one form failed while two passed - a test that exercised only
 * the failing one would not notice a regression back to "chained form only":
 *
 * 1. a clean `.cjs` that destructures the binding and starts a NON-interpreter
 *    must still be READ - the site is found, so the file is not skipped - and
 *    must not classify as a python;
 * 2. a python spawn written in the chained form fails by name;
 * 3. the identical call through the destructured binding fails by name.
 *
 * The fixtures are written under `tmpdir()` and read by the same
 * `findChildProcessSites` the harness scan uses, so this pins the scanner's teeth
 * rather than a second implementation of them. The last arm is the one that
 * matters most: before this, it found NOTHING, which is why the failure would
 * have been a silent pass rather than a red test.
 */
test("the scan reads the CommonJS require binding a `.cjs` harness uses", () => {
	const root = mkdtempSync(join(tmpdir(), "lo-scan-arms-"));
	const sitesIn = (name, body) => {
		const file = join(root, name);
		writeFileSync(file, body);
		return findChildProcessSites([file]);
	};

	// Arm 1 - the clean shape: destructured binding, non-interpreter command.
	const clean = sitesIn(
		"clean.cjs",
		'const { spawnSync } = require("node:child_process");\nspawnSync("/usr/bin/electron", ["."], { env: { ...process.env } });\n',
	);
	assert.equal(
		clean.length,
		1,
		`the destructured binding must be resolved before its command is classified: ${JSON.stringify(clean)}`,
	);
	assert.equal(/python/i.test(clean[0].text), false);

	// Arm 2 - the form that already failed by name.
	const chained = sitesIn(
		"chained.cjs",
		'require("node:child_process").spawnSync("python3", ["-c", "x"], { env: { ...process.env } });\n',
	);
	assert.equal(chained.length, 1);
	assert.match(chained[0].text, /python3/);

	// Arm 3 - QA's repro, which passed unflagged before this: the same call, one
	// binding shape away.
	const destructured = sitesIn(
		"destructured.cjs",
		'const { spawnSync } = require("node:child_process");\nspawnSync("python3", ["-c", "x"], { env: { ...process.env } });\n',
	);
	assert.equal(
		destructured.length,
		1,
		`the destructured arm must be read as one site: ${JSON.stringify(destructured)}`,
	);
	assert.match(destructured[0].text, /python3/);

	// Both halves of the fix have to hold together for a shipped shim to appear in
	// the real scan at all: the walk must read `.js` under `bin/`, and the parse
	// must resolve the destructured require that binds its `spawn`/`spawnSync`.
	const harness = findChildProcessSites(harnessSources());
	assert.ok(
		harness.some((site) => site.file.startsWith("bin/")),
		"the scan must find child-process sites in the `bin/` shims, which bind node:child_process by destructuring `require`",
	);
});

// ---------------------------------------------------------------------------
// Which interpreter environment an instance uses

/*
 * THE SCAN MUST SURVIVE A FILE THAT VANISHES BETWEEN LIST AND READ. Harness lanes
 * share one CI shard and several of them write a transient bundle under
 * `scripts/` and remove it again; `harnessSources()` can list such a file a
 * moment before its owner unlinks it. That is the shard-0 red this guards: the
 * read threw ENOENT and took the whole lane down. A directory where a source is
 * expected still has to fail - silently returning no sites would hide a scanner
 * that stopped reading anything.
 */
test("a listed file that vanished before the read is skipped, and a real read error still throws", () => {
	const root = mkdtempSync(join(tmpdir(), "lo-scan-vanish-"));
	try {
		const gone = join(root, "gone.cjs");
		writeFileSync(
			gone,
			'const { spawnSync } = require("node:child_process");\nspawnSync("python3", ["-c", "x"]);\n',
		);
		const kept = join(root, "kept.cjs");
		writeFileSync(
			kept,
			'const { spawnSync } = require("node:child_process");\nspawnSync("python3", ["-c", "x"]);\n',
		);
		// The list is taken while both exist; the unlink is the owner finishing.
		const listed = [gone, kept];
		rmSync(gone);
		const sites = findChildProcessSites(listed);
		assert.equal(
			sites.length,
			1,
			`the surviving file is still scanned: ${JSON.stringify(sites.map((site) => site.file))}`,
		);
		assert.equal(sites[0].file, relative(process.cwd(), kept));

		const notAFile = join(root, "a-directory.cjs");
		mkdirSync(notAFile);
		assert.throws(
			() => findChildProcessSites([notAFile]),
			/EISDIR/,
			"a non-ENOENT read error is a failure, not an empty scan",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a packaged and an unpackaged instance never share a venv", () => {
	for (const platform of ["darwin", "linux", "win32"]) {
		const input = { platform, home: PATHS.home, appDataPath: PATHS.userData };
		const packaged = managedVenvPath({ ...input, packaged: true });
		const dev = managedVenvPath({ ...input, packaged: false });
		assert.notEqual(packaged, dev);
		if (platform === "darwin") {
			// Nothing is published in this fixture, so both answers are the sentinel -
			// and it is spelled so a reader cannot mistake it for a directory
			// (review N3).
			assert.match(
				packaged,
				/managed-python[/]packaged[/]no-environment-selected$/,
			);
			assert.match(dev, /managed-python[/]dev[/]no-environment-selected$/);
			assert.ok(isUnpreparedVenvPath(packaged));
			assert.ok(isUnpreparedVenvPath(dev));
		} else {
			assert.ok(packaged.endsWith(PACKAGED_VENV_DIR_NAME));
			assert.ok(dev.endsWith(DEV_VENV_DIR_NAME));
			assert.ok(!isUnpreparedVenvPath(packaged));
		}
	}
});

test("the bundle a venv's interpreter resolves its stdlib from is read from pyvenv.cfg", () => {
	const home = mkdtempSync(join(tmpdir(), "lo-venv-bundle-"));
	const app = join(home, "Applications", "Local Operator.app");
	mkdirSync(join(app, "Contents", "Resources", "python_aarch64", "bin"), {
		recursive: true,
	});
	const venv = join(home, "venv");
	mkdirSync(venv, { recursive: true });
	writeFileSync(
		join(venv, "pyvenv.cfg"),
		[
			`home = ${join(app, "Contents", "Resources", "python_aarch64", "bin")}`,
			"include-system-site-packages = false",
			"version = 3.12.10",
			`executable = ${join(app, "Contents", "Resources", "python_aarch64", "bin", "python3.12")}`,
			"",
		].join("\n"),
	);
	try {
		// The field measurement, reproduced: this is what the operator's
		// app-managed venv says today, and it is why a dev instance's backend start
		// writes into the installed app.
		assert.deepEqual(venvInterpreter(venv), { kind: "bundled", bundle: app });

		// An unpackaged instance's own venv is built on the checkout's interpreter
		// tree: same tail, no bundle, nothing to repair from here.
		writeFileSync(
			join(venv, "pyvenv.cfg"),
			"home = /Users/someone/local-operator/resources/python_aarch64/bin\n",
		);
		assert.deepEqual(venvInterpreter(venv), { kind: "none" });

		// And a system or uv-managed python has no bundle behind it either.
		writeFileSync(join(venv, "pyvenv.cfg"), "home = /opt/homebrew/bin\n");
		assert.deepEqual(venvInterpreter(venv), { kind: "none" });

		// A bundle the venv names that is GONE is its own answer, not the same one as
		// "no bundle here": this is the operator's state today, and the start-up
		// repair names the path it could not find rather than staying silent (QA Q3).
		const gone = join(home, "Gone.app");
		writeFileSync(
			join(venv, "pyvenv.cfg"),
			`home = ${join(gone, "Contents", "Resources", "python", "bin")}\n`,
		);
		assert.deepEqual(venvInterpreter(venv), { kind: "missing", bundle: gone });
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
	assert.deepEqual(
		venvInterpreter(join(tmpdir(), "lo-venv-that-does-not-exist-xyz")),
		{ kind: "none" },
	);
});

/**
 * The wiring, not the guard: constructing the installer must put the guard in
 * the venv THIS instance will run, at start-up, because the installs already on
 * a disk were created before the guard existed.
 */
test("constructing the macOS installer does not edit a legacy venv", async () => {
	const { BackendInstaller } = await loadMainProcess();
	const legacy = join(
		PATHS.home,
		"Library",
		"Application Support",
		"Local Operator",
		"local-operator-venv",
		"lib",
		"python3.12",
		"site-packages",
	);
	mkdirSync(legacy, { recursive: true });
	const userGuard = join(legacy, "sitecustomize.py");
	writeFileSync(userGuard, "# unknown user work\n");
	new BackendInstaller();
	assert.equal(readFileSync(userGuard, "utf8"), "# unknown user work\n");
});

// ---------------------------------------------------------------------------
// What the rounds asked for, pinned where the copy lives

test("a missing interpreter tree permits a swap without changing the rollback venv", (t) => {
	const support = mkdtempSync(join(tmpdir(), "lo-legacy-readiness-"));
	t.after(() => rmSync(support, { recursive: true, force: true }));
	const resources = join(support, "Fixture.app", "Contents", "Resources");
	mkdirSync(join(resources, "python-runtime-seed"), { recursive: true });
	const oldTree = join(resources, "python_aarch64");
	const legacy = join(support, PACKAGED_VENV_DIR_NAME);
	const config = join(legacy, "pyvenv.cfg");
	const bytes = `home = ${join(oldTree, "bin")}\nversion = 3.12.10\n`;
	const python = join(legacy, "bin", "python3");
	const target = join(oldTree, "bin", "python3");
	mkdirSync(join(legacy, "bin"), { recursive: true });
	writeFileSync(config, bytes);
	symlinkSync(target, python);
	assert.deepEqual(venvInterpreter(legacy), {
		kind: "missing-tree",
		tree: oldTree,
	});
	assert.equal(legacyEnvironmentsAllowAppUpdate(support), true);
	const [line] = legacyEnvironmentReport(support);
	assert.ok(line.includes("interpreter tree that is no longer in the bundle"));
	assert.ok(line.includes(oldTree));

	// An obsolete packaged venv cannot mask a live or indeterminate dev venv.
	const dev = join(support, DEV_VENV_DIR_NAME);
	const devConfig = join(dev, "pyvenv.cfg");
	mkdirSync(dev);
	assert.equal(legacyEnvironmentsAllowAppUpdate(support), false);
	for (const text of [
		"",
		"home = relative",
		"home = /usr/bin\nhome = /other",
	]) {
		writeFileSync(devConfig, text);
		assert.equal(legacyEnvironmentsAllowAppUpdate(support), false);
	}
	writeFileSync(devConfig, "home = /usr/bin\n");
	assert.equal(legacyEnvironmentsAllowAppUpdate(support), true);
	const otherTree = join(resources, "python");
	writeFileSync(devConfig, `home = ${join(otherTree, "bin")}\n`);
	mkdirSync(join(otherTree, "lib"), { recursive: true });
	assert.equal(legacyEnvironmentsAllowAppUpdate(support), false);

	// ENOTDIR probing the tree is an error, not proof that it is gone.
	const broken = join(support, "Broken.app");
	mkdirSync(broken);
	writeFileSync(join(broken, "Contents"), "not a directory");
	writeFileSync(
		devConfig,
		`home = ${join(broken, "Contents", "Resources", "python", "bin")}\n`,
	);
	assert.equal(venvInterpreter(dev).kind, "unknown");
	assert.equal(legacyEnvironmentsAllowAppUpdate(support), false);
	assert.ok(
		legacyEnvironmentReport(support)[1].includes("could not be determined"),
	);
	assert.equal(readFileSync(config, "utf8"), bytes);
	assert.equal(readlinkSync(python), target);
});

test("the pre-split environments are reported from the paths that actually exist", (t) => {
	// Review R7: the start-up report was written for the environment an install
	// from before this change built, and it handed `managedVenvPath`'s answer to
	// `venvInterpreter`. On darwin that answer is either the post-split selection
	// venv - whose `pyvenv.cfg` names the external runtime by construction - or the
	// sentinel, so both iterations took the `continue` and nothing was ever logged
	// for the one state the function exists to describe.
	const home = mkdtempSync(join(tmpdir(), "lo-legacy-venv-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const support = join(
		home,
		"Library",
		"Application Support",
		"Local Operator",
	);
	const legacy = join(support, "local-operator-venv");
	mkdirSync(join(legacy, "bin"), { recursive: true });
	/*
	 * A fixture bundle INSIDE this temp directory, not the operator's installed
	 * app. The first version of this test named `/Applications/Local Operator.app`
	 * and asserted the "still built on the installed bundle" line - which exists on
	 * the machine it was written on and nowhere else, so it was asserting a
	 * property of that machine and would have failed on any runner (measured: it
	 * did, on `ubuntu-latest`). A fixture with an actual legacy interpreter
	 * directory makes the same assertion true anywhere. Nothing is executed.
	 */
	const bundle = join(home, "Fixture.app");
	const bundledBin = join(
		bundle,
		"Contents",
		"Resources",
		"python_aarch64",
		"bin",
	);
	mkdirSync(bundledBin, { recursive: true });
	writeFileSync(join(legacy, "pyvenv.cfg"), `home = ${bundledBin}\n`);

	// The input the old report used, for the record: neither answer resolves
	// anything, which is the whole bug.
	for (const packaged of [true, false]) {
		const answer = managedVenvPath({
			platform: "darwin",
			home,
			appDataPath: USER_DATA,
			packaged,
		});
		assert.notEqual(answer, legacy);
		assert.equal(venvInterpreter(answer).kind, "none", answer);
	}

	const lines = legacyEnvironmentReport(support);
	assert.equal(lines.length, 1);
	assert.match(lines[0], /pre-split environment at .*local-operator-venv/);
	// The fixture bundle from this temp directory, by its own path: the assertion
	// is about what `venvInterpreter` resolves, not about what this machine has
	// installed.
	assert.match(lines[0], /built on the interpreter inside .*Fixture\.app/);
	assert.ok(
		lines[0].includes(bundle),
		`the line must name the bundle the venv actually points at: ${lines[0]}`,
	);
	assert.match(lines[0], /left exactly as it is/);
	assert.equal(legacyEnvironmentsAllowAppUpdate(support), false);

	// The bundle gone is a DIFFERENT fact, and it is stated as one.
	const gone = join(home, "Gone.app");
	writeFileSync(
		join(legacy, "pyvenv.cfg"),
		`home = ${join(gone, "Contents", "Resources", "python_aarch64", "bin")}\n`,
	);
	const afterReplacement = legacyEnvironmentReport(support);
	assert.equal(afterReplacement.length, 1);
	assert.match(
		afterReplacement[0],
		/names an interpreter bundle that is not on disk/,
	);
	assert.ok(afterReplacement[0].includes(gone));
	assert.equal(legacyEnvironmentsAllowAppUpdate(support), true);

	// And a machine with no pre-split environment says nothing at all.
	assert.deepEqual(legacyEnvironmentReport(join(home, "elsewhere")), []);
});

test("the setup failure dialog says what happened before what was recorded", async () => {
	// Design D4: `detail: error.message` handed the user a raw internals string -
	// `Runtime directory escaped its managed root`, `ENOENT: … lstat '…'`. The
	// plain sentence now comes first, the app's own message follows under a label,
	// and the support root is named rather than whichever internal path failed.
	const { backendSetupFailureDetail } = await loadMainProcess();
	const support = "/Users/someone/Library/Application Support/Local Operator";

	const full = backendSetupFailureDetail(
		new Error(
			"ditto: /Users/x/Library/Application Support/Local Operator/managed-python/packaged/runtimes/.preparing-a/b: No space left on device",
		),
		support,
	);
	assert.match(full, /^What happened: This computer ran out of disk space/);
	assert.match(full, /The app recorded: ditto: /);
	assert.match(full, /Where its environment lives: .*managed-python$/);

	const concurrent = backendSetupFailureDetail(
		new Error("Another Local Operator instance is preparing its backend"),
		support,
	);
	assert.match(
		concurrent,
		/^What happened: Another copy of Local Operator is setting up/,
	);

	// Review N6: the two halves of the same bucket, so the correction is targeted
	// rather than a phrase dropped from a pattern. A backend that really did install
	// and then fail to start still reads that way - and `Backend preparation did not
	// complete.` does not, because `prepareManagedPython` throws it when the install
	// callback returned false, which is the install FAILING (a pip or network error)
	// rather than a completed install that will not come up. It fell through to the
	// generic cause, whose sentence is true of it.
	const smoke = backendSetupFailureDetail(
		new Error(
			"The prepared backend did not become healthy; the previous selection was preserved",
		),
		support,
	);
	assert.match(
		smoke,
		/^What happened: The backend was installed but did not start correctly/,
	);

	const preparation = backendSetupFailureDetail(
		new Error(
			"Backend preparation did not complete. Your previous environment and data were preserved.",
		),
		support,
	);
	assert.doesNotMatch(
		preparation,
		/^What happened: The backend was installed/,
		"nothing was installed, so the copy must not say it was",
	);
	assert.match(
		preparation,
		/^What happened: The backend could not be set up on this computer/,
	);
	assert.match(
		preparation,
		/The app recorded: Backend preparation did not complete/,
	);

	// An internal-sounding error is not shown as the user's situation, and the raw
	// string it came from is still there for the support thread.
	const internal = backendSetupFailureDetail(
		new Error("Runtime directory escaped its managed root"),
		support,
	);
	assert.doesNotMatch(internal.split("\n")[0], /escaped its managed root/);
	assert.match(
		internal,
		/The app recorded: Runtime directory escaped its managed root/,
	);
	assert.doesNotMatch(internal, /\.app/);
});

test("the macOS installer no longer claims to have chosen a Python directory", async () => {
	// Review N1: every run printed `Detected CPU architecture: arm64, using Python
	// directory name: python_aarch64` for an in-bundle search this script does not
	// perform - it installs from `PYTHON_BIN`. The line stated the opposite of how
	// the script finds Python.
	const { macosInstallScript } = await loadInstallScripts();
	assert.doesNotMatch(macosInstallScript, /PYTHON_DIR_NAME/);
	assert.doesNotMatch(macosInstallScript, /using Python directory name/);
	const run = runMacosInstallScript(macosInstallScript, {
		PYTHON_BIN: undefined,
	});
	assert.doesNotMatch(
		`${run.stdout}${run.stderr}`,
		/Detected CPU architecture/,
	);
	// The refusal it does make is untouched: the caller must say which interpreter.
	assert.equal(run.status, 1);
	assert.match(run.stderr, /Pass an external prepared Python executable/);
});

/**
 * ---------------------------------------------------------------------------
 * The setup window's decision machine.
 *
 * WHY THESE LIVE IN THIS FILE: it owns the only harness that builds the shipped
 * main-process graph in memory with a stubbed Electron, and two review rounds
 * found the Retry dead twice - by reading source, correctly, because no test
 * could reach an `ipcMain.on` handler. Recording those handlers, the window's
 * own payloads and its close listeners is the difference between "the channel
 * is wired" and "the button works".
 * ---------------------------------------------------------------------------
 */

/** Run `body` with `process.platform` reporting another platform. */
async function onPlatform(platform, body) {
	const original = process.platform;
	Object.defineProperty(process, "platform", {
		value: platform,
		configurable: true,
	});
	try {
		return await body();
	} finally {
		Object.defineProperty(process, "platform", {
			value: original,
			configurable: true,
		});
	}
}

async function waitFor(predicate, what, timeoutMs = 8000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = predicate();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`waited ${timeoutMs}ms for ${what}`);
}
/** A fresh fixture for one installer flow: no windows, no payloads, no spawns. */
function resetInstallerFixture(dialogResponse = 0) {
	globalThis.__loSpawns.length = 0;
	globalThis.__loSent = [];
	globalThis.__loIpcHandlers = {};
	globalThis.__loWindows = [];
	globalThis.__loDialogs = [];
	globalThis.__loErrorBoxes = [];
	globalThis.__loExitCode = undefined;
	globalThis.__loDialogResponse = dialogResponse;
}

test("a failure parks on a decision the window's Retry actually answers", async () => {
	/*
	 * THE DEFECT THIS EXISTS FOR (review R2-1, UX U2, two rounds). `install()`
	 * cleared `failureOnScreen` a microtask before it armed the wait, so the
	 * handler's guard read `false` on every real click: the button was live, wired
	 * and inert, with no log line, while `cancel-installation` beside it worked.
	 * Nothing in the tree could see it, because the handler was unreachable from a
	 * test - which is why this one drives the click rather than asserting the
	 * channel exists.
	 *
	 * The platform is faked because this host is macOS and the non-darwin arm is
	 * the whole path there (R2-3 rides along in the same flow: the second attempt
	 * succeeds, and a platform with no smoke probe must still reach `installed`).
	 */
	const { BackendInstaller } = await loadMainProcess();
	await onPlatform("linux", async () => {
		resetInstallerFixture();
		const installer = new BackendInstaller();
		installer.pythonPath = join(PATHS.home, "external-python");
		const finished = installer.install("inactive");

		const first = await waitForSpawn();
		// The script's own milestones, as the pipe delivers them: the phase the
		// failure names has to come from what the script said, not from a default.
		first.child.stdout.emit("data", "|LO1:environment\n|LO1:components\n");
		first.child.stderr.emit(
			"data",
			"ERROR: Failed to install local-operator package. Exit code: 1\n",
		);
		first.child.emit("exit", 1);

		const failure = await waitFor(
			() =>
				globalThis.__loSent.find(({ payload }) => payload.kind === "failed"),
			"the window to be told what failed",
		);
		assert.equal(
			failure.payload.failure.phase,
			"components",
			"on a platform whose last step is the package install, that is the phase that failed",
		);
		assert.equal(
			installer.failureOnScreen,
			true,
			"the failure is on screen and unanswered, which is what the Retry reads",
		);

		const retry = globalThis.__loIpcHandlers["retry-installation"];
		assert.equal(
			typeof retry,
			"function",
			"the window's Retry is not registered on the channel the preload sends",
		);
		globalThis.__loSent.length = 0;
		globalThis.__loSpawns.length = 0;
		retry();

		assert.equal(
			installer.failureOnScreen,
			false,
			"the click is the answer the flag was waiting for",
		);
		const cleared = globalThis.__loSent.at(-1);
		assert.equal(
			cleared?.payload.kind,
			"phase",
			"the panel must be told to drop the failure in the same tick as the click",
		);
		assert.equal(
			cleared?.payload.phase,
			"components",
			"and it re-states the phase, so nothing is invented on the way back",
		);

		const second = await waitForSpawn();
		/*
		 * The success path's own check, satisfied the way a real install satisfies
		 * it: the run verifies the venv's entry point before it settles, and a
		 * fixture that skips the executable would take the failure branch here and
		 * park again (which is what this test did until it was written out).
		 */
		const entry = join(installer.venvPath, "bin", "local-operator");
		mkdirSync(dirname(entry), { recursive: true });
		writeFileSync(entry, "#!/bin/sh\n");
		second.child.emit("exit", 0);

		assert.equal(
			await finished,
			true,
			"the successful retry resolves install(), so startup continues",
		);
		assert.ok(
			globalThis.__loSent.some(({ payload }) => payload.kind === "installed"),
			"a finished install reaches its terminal state on a platform with no smoke probe",
		);
		/*
		 * The log line the two reviews went looking for is not asserted here, and the
		 * reason is worth recording: electron-log's file transport is asynchronous and
		 * this harness never flushes it, so a line the app definitely wrote can be
		 * absent from the file for a whole run - which is exactly why two rounds had to
		 * read source to answer "did that click do anything". The answer is asserted
		 * where it is observable instead: the hold is answered, the panel is told to
		 * drop the failure, a second attempt really starts, and `install()` resolves.
		 */
	});
});

test("closing the window with a failure unanswered exits instead of parking the app", async () => {
	/*
	 * Review R2-2: both branches of the close handler were keyed on state that is
	 * false at that moment, so the window closed, the listeners came off with it,
	 * and `install()` stayed parked on a resolver nothing could reach - the process
	 * alive, windowless and unusable until it was force-quit. The hold is the state
	 * that is true there, so the hold is what the handler asks.
	 */
	const { BackendInstaller } = await loadMainProcess();
	await onPlatform("linux", async () => {
		resetInstallerFixture();
		const installer = new BackendInstaller();
		installer.pythonPath = join(PATHS.home, "external-python");
		void installer.install("inactive");

		const first = await waitForSpawn();
		first.child.stdout.emit("data", "|LO1:environment\n");
		first.child.stderr.emit("data", "ERROR: pip failed\n");
		first.child.emit("exit", 1);
		await waitFor(
			() =>
				globalThis.__loSent.find(({ payload }) => payload.kind === "failed"),
			"the failure to reach the window",
		);

		const window = globalThis.__loWindows.at(-1);
		const closeHandler = window?.handlers.close?.at(-1);
		assert.equal(
			typeof closeHandler,
			"function",
			"the setup window no longer listens for its own close",
		);
		// Not a real Event: this asserts which branch the handler takes, and the
		// window it would tear down is the fixture's.
		const event = { preventDefault: () => {} };
		closeHandler(event);
		assert.equal(
			globalThis.__loExitCode,
			0,
			"a window closed with the failure unanswered leaves the app rather than parking it",
		);
	});
});

test("closing the window mid-run asks the same question Cancel does", async () => {
	/*
	 * Design D16: the Cancel button asked before stopping the install and the close
	 * box - the easier one to hit in a non-resizable window with a title bar - did
	 * not. Both stop setup now, so both ask; and a declined confirmation has to
	 * leave the run exactly where it was, which is what `preventDefault` is for.
	 */
	const { BackendInstaller } = await loadMainProcess();
	await onPlatform("linux", async () => {
		resetInstallerFixture(0); // "Keep setting up"
		const installer = new BackendInstaller();
		installer.pythonPath = join(PATHS.home, "external-python");
		void installer.install("inactive");
		await waitForSpawn();

		const window = globalThis.__loWindows.at(-1);
		const closeHandler = window?.handlers.close?.at(-1);
		let prevented = false;
		closeHandler({
			preventDefault: () => {
				prevented = true;
			},
		});
		assert.equal(
			prevented,
			true,
			"a close during a run is a request, not a teardown",
		);
		const question = globalThis.__loDialogs.at(-1);
		assert.ok(
			question,
			"the close has to ask before it stops a running install",
		);
		assert.equal(
			question.buttons?.[1],
			"Quit without setup",
			"and it asks the question Cancel asks",
		);
		assert.equal(
			globalThis.__loExitCode,
			undefined,
			"declining the question leaves the install running",
		);
	});
});

test("a declined quit confirmation releases the app's quit state; a proceeding one does not", async () => {
	/*
	 * ROUND-1 FINDING F-1, on the shipped installer. This dialog is the ONE
	 * cancellation a running quit has — `app.quit()` stops when a window refuses
	 * its close — so its declined answer has to RELEASE the app's quit state, or
	 * every later second launch and Dock click is refused for the process's life
	 * although the app is serving (the F-1 defect). The accepted answer exits the
	 * process and must NOT release it: a quit that PROCEEDS keeps claiming the
	 * process, because the release belongs to the cancellation, not to the
	 * question. The state object itself is driven in `scripts/window-mode.test.mjs`
	 * (begin/cancel/answer, plus the source pins over this wiring); here the
	 * callback the app hands in is a spy, so the assertion is about WHICH answer
	 * calls it — the half a source pin cannot prove.
	 */
	const { BackendInstaller } = await loadMainProcess();
	await onPlatform("linux", async () => {
		// Declined: "Keep setting up". The quit aborts; the release fires once.
		resetInstallerFixture(0);
		const released = [];
		const installer = new BackendInstaller({
			onQuitCancelled: () => released.push(true),
		});
		installer.pythonPath = join(PATHS.home, "external-python");
		void installer.install("inactive");
		await waitForSpawn();

		const window = globalThis.__loWindows.at(-1);
		const closeHandler = window?.handlers.close?.at(-1);
		assert.equal(
			typeof closeHandler,
			"function",
			"the setup window no longer listens for its own close",
		);
		closeHandler({ preventDefault: () => {} });
		await waitFor(
			() => released.length === 1,
			"the declined answer to release the app's quit state",
		);
		assert.equal(
			released.length,
			1,
			"a cancelled quit lets go of the state exactly once",
		);
		assert.equal(
			globalThis.__loExitCode,
			undefined,
			"and the app keeps running, which is what the release is for",
		);

		// Accepted: "Quit without setup". The app leaves; the state is NOT
		// released — a quit that proceeds must keep claiming the process. The
		// FIRST dialog in this flow is the non-darwin consent prompt (only its
		// cancel, `response === 1`, leaves), so the accepted answer is armed only
		// after the spawn — once the close question is the next dialog read.
		resetInstallerFixture(0);
		const releasedOnAccept = [];
		const leaving = new BackendInstaller({
			onQuitCancelled: () => releasedOnAccept.push(true),
		});
		leaving.pythonPath = join(PATHS.home, "external-python");
		void leaving.install("inactive");
		await waitForSpawn();
		globalThis.__loDialogResponse = 1;
		const kills = [];
		const realKill = process.kill;
		process.kill = (pid, signal) => {
			kills.push([pid, signal]);
			return true;
		};
		try {
			globalThis.__loWindows.at(-1).handlers.close.at(-1)({
				preventDefault: () => {},
			});
			await waitFor(
				() => globalThis.__loExitCode !== undefined,
				"the accepted answer to leave the app",
			);
		} finally {
			process.kill = realKill;
		}
		assert.deepEqual(
			releasedOnAccept,
			[],
			"a quit that proceeds is never released: only the cancellation releases the state",
		);
		assert.equal(
			globalThis.__loExitCode,
			1,
			"and the app leaves on the accepted answer, as it promised",
		);
		assert.equal(kills.length, 1, "with the install child killed first");
	});
});

test("the click is authorised by the hold, not by the report flag", async () => {
	/*
	 * Review R3-3: the mutation matrix showed the round-2 guard alone stayed green
	 * against the case above, because in every reachable state the two flags agree -
	 * so nothing pinned the guard itself. This case makes them disagree on purpose:
	 * the report flag is cleared by hand, standing in for any other writer of it
	 * (`installEnvironment` clears it at the start of every attempt, `settleInstalled`
	 * at the end, and round 1's `install()` cleared it before the park), and the click
	 * must still start the second attempt. A guard reading that flag goes red here.
	 */
	const { BackendInstaller } = await loadMainProcess();
	await onPlatform("linux", async () => {
		resetInstallerFixture();
		const installer = new BackendInstaller();
		installer.pythonPath = join(PATHS.home, "external-python");
		const finished = installer.install("inactive");

		const first = await waitForSpawn();
		first.child.stdout.emit("data", "|LO1:environment\n|LO1:components\n");
		first.child.emit("exit", 1);
		await waitFor(
			() =>
				globalThis.__loSent.find(({ payload }) => payload.kind === "failed"),
			"the failure to reach the window",
		);
		assert.equal(installer.decisionPending, true);
		installer.failureOnScreen = false;

		globalThis.__loSpawns.length = 0;
		globalThis.__loIpcHandlers["retry-installation"]();
		const second = await waitForSpawn();
		assert.ok(second, "the retry must start on the hold's word alone");
		second.child.emit("exit", 0);
		const entry = join(installer.venvPath, "bin", "local-operator");
		mkdirSync(dirname(entry), { recursive: true });
		writeFileSync(entry, "#!/bin/sh\n");
		await finished;
	});
});

function firstRunFragment(start, end) {
	const source = readFileSync("src/main/index.ts", "utf8");
	const from = source.indexOf(start);
	const to = source.indexOf(end, from);
	assert.ok(from >= 0 && to > from, `startup fixture needs ${start}`);
	return source.slice(from, to);
}

// Keep both fixtures on the shipped cleanup decision: neither has opened a
// preview, so only the idle cleanup result is stubbed, not the quit guard.
function firstRunWillQuitFragment(end) {
	// The shipped will-quit block holds the quit on answers `before-quit` released
	// (`askAnswers.leaving()`). These fixtures only drive will-quit, so no Send is
	// ever waiting and the hold settles at once.
	return `const stopHeifPreviews = () => null;
		const askAnswers = { leaving: () => null };
		${firstRunFragment("\n\tconst previewCleanup =", end)}`;
}

// Keep startup and both quit deadlines under one clock. Stub the Electron
// boundary and backend promises, not the transitions that decide exit status.
async function driveFirstRunStart(t, start, launcherGone = false) {
	const fixture = await loadMainProcess();
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const deadline = firstRunFragment(
		"const QUIT_FAILSAFE_MARGIN_MS =",
		"const headlessFirstRunSetup =",
	);
	const retry = `${firstRunFragment("let startAttempts = 0;", "startAttempts++;")}startAttempts++; }`;
	const events = [];
	const code = transformSync(
		`
		const {
			LAUNCHER_EXIT_DEADLINE_MS, createHeadlessFirstRunSetup, runHeadlessFirstRunAttempt,
			LAUNCHER_PROBE_WORST_MS, INTERPRETER_RESOLUTION_WORST_MS, OWNED_STOP_WORST_MS,
			READINESS_POLL_INTERVAL_MS, READINESS_WALL_WORST_MS,
			SHELL_PATH_TIMEOUT_MS, SHELL_PATH_ANSWER_GRACE_MS, OWNED_RECORD_WINDOW_MS, PROBE_TIMEOUT_MS,
		} = fixture;
		${deadline}
		const windowLaunch = { mode: "headless" };
		const quitEvents = [];
		const quitState = { isQuitting: () => backendQuitPending };
		const backendService = {
			start, isOwnedCleanupComplete: () => false,
			stop: (restart) => {
				quitEvents.push(["stop", restart]);
				return new Promise(() => {});
			},
		};
		const logger = {
			info: (line) => {
				if (line.includes("deferring last-window quit")) events.push("deferred");
			},
			error() {},
		};
		const LogFileType = { BACKEND: "backend", INSTALLER: "installer" };
		const console = { log: (line) => quitEvents.push(line) };
		const scheduleReopenAtQuitTerminal = () => {};
		const app = {
			quit: () => {
				const event = { preventDefault: () => quitEvents.push("quit prevented") };
				${firstRunWillQuitFragment("\n});\n\n// Handle before-quit event")}
			},
			exit: (code) => quitEvents.push(["exit", code]),
		};
		${firstRunFragment("let headlessExitDeadline:", "/** The launcher watch,")}
		${firstRunFragment("const headlessFirstRunSetup =", "/*\n * REVIEW F3:")}
		const done = (async () => {
			if (launcherGone) {
				endHeadlessRun("launcher gone");
				return;
			}
			headlessFirstRunSetup.begin();
			headlessFirstRunSetup.windowClosed(false, false);
			${retry}
			if (backendStarted) headlessFirstRunSetup.settle("reachable");
			return backendStarted;
		})();
		return { done, events, quitEvents, attemptMs: HEADLESS_FIRST_RUN_ATTEMPT_MS,
			backoffMs: FIRST_RUN_START_BACKOFF_MS, timeoutMs: HEADLESS_FIRST_RUN_DEADLINE_MS,
			exitMs: LAUNCHER_EXIT_DEADLINE_MS };
	`,
		{ loader: "ts" },
	).code;
	return new Function("fixture", "start", "events", "launcherGone", code)(
		fixture,
		start,
		events,
		launcherGone,
	);
}

test("first-run watchdog leaves a permitted third backend start alive", async (t) => {
	let resolveAttempt;
	let attempts = 0;
	const fixture = await driveFirstRunStart(t, () => {
		attempts++;
		return new Promise((resolve) => {
			resolveAttempt = resolve;
		});
	});
	for (let i = 0; i < 2; i++) {
		// 29 s interpreter proof, 30 s readiness waits, then the loop's 2 s backoff.
		t.mock.timers.tick(59_000);
		resolveAttempt(false);
		await new Promise(setImmediate);
		t.mock.timers.tick(2_000);
		await new Promise(setImmediate);
	}
	assert.equal(attempts, 3);
	t.mock.timers.tick(26_000);
	assert.deepEqual(
		fixture.events,
		["deferred"],
		"third attempt still starting at 148 s",
	);
	resolveAttempt(true);
	assert.equal(await fixture.done, true);
	t.mock.timers.tick(fixture.timeoutMs);
	assert.deepEqual(
		fixture.events,
		["deferred"],
		"readiness disarmed the watchdog",
	);
});

test("all three slots can spend their full startup budget before the watchdog", async (t) => {
	let resolveAttempt;
	let attempts = 0;
	const { done, events, attemptMs, backoffMs, timeoutMs } =
		await driveFirstRunStart(t, () => {
			attempts++;
			return new Promise((resolve) => {
				resolveAttempt = resolve;
			});
		});
	t.diagnostic(
		`shipped timing: attempt=${attemptMs} ms, backoff=${backoffMs} ms, watchdog=${timeoutMs} ms`,
	);
	for (let i = 0; i < 3; i++) {
		assert.equal(attempts, i + 1);
		t.mock.timers.tick(attemptMs - 1);
		assert.deepEqual(events, ["deferred"]);
		resolveAttempt(i === 2);
		await new Promise(setImmediate);
		if (i < 2) {
			t.mock.timers.tick(backoffMs);
			await new Promise(setImmediate);
		}
	}
	assert.equal(await done, true);
	t.mock.timers.tick(timeoutMs);
	assert.deepEqual(events, ["deferred"]);
});

for (const launcherGone of [false, true]) {
	const reason = launcherGone
		? "launcher gone"
		: "headless first-run setup failed (start-failed)";
	const exitCode = launcherGone ? 0 : 1;
	test(`${reason}: stuck cleanup hard-exits once with status ${exitCode}`, async (t) => {
		let attempts = 0;
		const { done, events, quitEvents, attemptMs, exitMs } =
			await driveFirstRunStart(
				t,
				() => {
					attempts++;
					return new Promise(() => {});
				},
				launcherGone,
			);
		if (!launcherGone) {
			t.mock.timers.tick(attemptMs - 1);
			assert.deepEqual(events, ["deferred"]);
			assert.deepEqual(quitEvents, []);
			t.mock.timers.tick(1);
		}
		await done;
		assert.equal(attempts, launcherGone ? 0 : 1);
		const stalled = [
			`[window-mode] ${reason}; quitting`,
			"quit prevented",
			["stop", false],
		];
		assert.equal(exitMs, 10_000);
		t.mock.timers.tick(exitMs - 1);
		assert.deepEqual(quitEvents, stalled);
		t.mock.timers.tick(1);
		assert.deepEqual(quitEvents, [
			...stalled,
			`[window-mode] ${reason}; the quit did not finish within ${exitMs} ms, exiting`,
			["exit", exitCode],
		]);
	});
}

test("a failed hidden installer child settles without a Retry/Quit decision", async () => {
	const { BackendInstaller } = await loadMainProcess();
	await onPlatform("linux", async () => {
		resetInstallerFixture();
		const installer = new BackendInstaller();
		installer.pythonPath = join(PATHS.home, "external-python");
		let result;
		const finished = installer.install("never").then((value) => {
			result = value;
		});
		const first = await waitForSpawn();
		first.child.stdout.emit("data", "|LO1:components\n");
		first.child.emit("exit", 1);
		// Drain the failure continuation without ever sending renderer input.
		await new Promise(setImmediate);
		assert.equal(
			result,
			false,
			`failure must settle (decisionPending=${installer.decisionPending})`,
		);
		await finished;
		assert.equal(globalThis.__loDialogs.length, 0);
		assert.equal(installer.decisionPending, false);
		assert.equal(installer.preparationWindow, null);
		assert.equal(globalThis.__loExitCode, undefined, "the caller owns exit");
	});
});

test("a rejected macOS headless preparation reaches the app failure terminal", async () => {
	const { BackendInstaller, createHeadlessFirstRunSetup } =
		await loadMainProcess();
	await onPlatform("darwin", async () => {
		resetInstallerFixture();
		const installer = new BackendInstaller();
		// No seed exists in these scratch resources. The real prepareManagedPython
		// rejects after install() has created a live but invisible setup window.
		installer.managedOptions = () => ({
			support: join(PATHS.home, "missing-seed-support"),
			resources: join(PATHS.home, "missing-seed-resources"),
			packaged: true,
			arch: "arm64",
		});

		// Execute the shipped installer call, onFailure and cleanup-complete
		// terminal with fake Electron. Loading the whole index starts the app.
		const code = transformSync(
			`
			const windowLaunch = { mode: "headless", show: "never" };
			const HEADLESS_FIRST_RUN_DEADLINE_MS = 20_000;
			const quitState = { isQuitting: () => false };
			const LogFileType = { BACKEND: "backend", INSTALLER: "installer" };
			const logger = { info: (line) => events.push(line), error() {} };
			const console = { log() {} };
			const armHeadlessExitDeadline = () => {};
			const app = {
				quit: () => {
					const backendService = { isOwnedCleanupComplete: () => true };
					const event = { preventDefault() {} };
					${firstRunWillQuitFragment("\n\tevent.preventDefault();")}
				},
				exit: (code) => events.push(code),
			};
			${firstRunFragment("function endHeadlessRun(", "/** The launcher watch,")}
			${firstRunFragment("const headlessFirstRunSetup =", "let backendQuitPending")}
			return (async () => {
				${firstRunFragment("headlessFirstRunSetup.begin();", "// Windowed launch:")}
				assert.fail("the backend must not start after a failed install");
			})();
		`,
			{ loader: "ts" },
		).code;
		const events = [];
		const run = new Function(
			"backendInstaller",
			"createHeadlessFirstRunSetup",
			"events",
			"assert",
			code,
		);
		let finished = false;
		const startup = run(
			installer,
			createHeadlessFirstRunSetup,
			events,
			assert,
		).then(() => {
			finished = true;
		});
		await waitFor(
			() => finished || installer.decisionPending,
			"the installer failure to settle or wait for input",
		);
		assert.equal(
			finished,
			true,
			`setup must settle (decisionPending=${installer.decisionPending})`,
		);
		await startup;
		assert.equal(
			globalThis.__loWindows.length,
			1,
			"preparation rejected after creating the hidden window",
		);
		assert.equal(globalThis.__loDialogs.length, 0);
		assert.equal(globalThis.__loErrorBoxes.length, 0);
		assert.deepEqual(events, [
			"[window-mode] headless first-run setup failed (install-failed); quitting",
			1,
		]);
	});
});

test("a retry runs the same attempt the first run does", async () => {
	/*
	 * Review R3-1/R3-2 and UX U17, measured through the shipped graph: a retry used
	 * to be a second copy of the attempt path, entered from `retryFromWindow` while
	 * `install()` stayed parked - so `runActive` was false for its whole duration
	 * (Cancel stopped killing the child, the close box stopped asking) and the
	 * terminal hold never ran on the one success path a user reaches by clicking
	 * Retry. This drives a retry and asserts the three things the fold restores:
	 * Cancel kills during it, the close asks during it, and the finished state is
	 * held afterwards.
	 */
	const { BackendInstaller } = await loadMainProcess();
	await onPlatform("linux", async () => {
		resetInstallerFixture();
		const installer = new BackendInstaller();
		installer.pythonPath = join(PATHS.home, "external-python");
		const finished = installer.install("inactive");

		const first = await waitForSpawn();
		first.child.stdout.emit("data", "|LO1:environment\n");
		first.child.emit("exit", 1);
		await waitFor(
			() =>
				globalThis.__loSent.find(({ payload }) => payload.kind === "failed"),
			"the failure to reach the window",
		);
		globalThis.__loSpawns.length = 0;
		globalThis.__loIpcHandlers["retry-installation"]();
		const retry = await waitForSpawn();
		assert.equal(
			installer.runActive,
			true,
			"the retry's attempt is a run in flight, which is what Cancel and the close read",
		);

		// The close box, mid-retry: it must ask, the way it does during a first run.
		const window = globalThis.__loWindows.at(-1);
		let prevented = false;
		window.handlers.close.at(-1)({
			preventDefault: () => {
				prevented = true;
			},
		});
		assert.equal(
			prevented,
			true,
			"a close during a retry is a request, not a teardown",
		);
		assert.equal(
			globalThis.__loDialogs.at(-1)?.buttons?.[1],
			"Quit without setup",
			"and it asks the question Cancel asks",
		);

		// Cancel, mid-retry: the child is killed, which is what the dialog promises.
		const kills = [];
		const realKill = process.kill;
		process.kill = (pid, signal) => {
			kills.push([pid, signal]);
			return true;
		};
		try {
			globalThis.__loDialogResponse = 1; // "Quit without setup"
			await globalThis.__loIpcHandlers["cancel-installation"]();
		} finally {
			process.kill = realKill;
		}
		assert.deepEqual(
			kills,
			[[-retry.child.pid, "SIGTERM"]],
			"Cancel during a retry must kill the attempt's process group",
		);
		assert.equal(installer.attemptCancelled, true);
		assert.equal(
			globalThis.__loExitCode,
			1,
			"and the app leaves, as it promised",
		);
	});
});

test("a successful retry holds its finished state and does not ask to quit over it", async () => {
	/*
	 * UX U17 (the state is painted on both success paths) and U18 (the close during
	 * the hold must not raise "Quitting now stops it" over a panel that says "Setup
	 * complete."). The hold is asserted as a lower bound on elapsed time, which is
	 * the only observable this harness has for it.
	 */
	const { BackendInstaller } = await loadMainProcess();
	await onPlatform("linux", async () => {
		resetInstallerFixture();
		const installer = new BackendInstaller();
		installer.pythonPath = join(PATHS.home, "external-python");
		const finished = installer.install("inactive");

		const first = await waitForSpawn();
		first.child.stdout.emit("data", "|LO1:components\n");
		first.child.emit("exit", 1);
		await waitFor(
			() =>
				globalThis.__loSent.find(({ payload }) => payload.kind === "failed"),
			"the failure to reach the window",
		);
		globalThis.__loSpawns.length = 0;
		globalThis.__loIpcHandlers["retry-installation"]();
		const retry = await waitForSpawn();
		const entry = join(installer.venvPath, "bin", "local-operator");
		mkdirSync(dirname(entry), { recursive: true });
		writeFileSync(entry, "#!/bin/sh\n");
		const exitedAt = Date.now();
		retry.child.emit("exit", 0);

		await waitFor(
			() =>
				globalThis.__loSent.find(({ payload }) => payload.kind === "installed"),
			"the finished state to reach the window on the retry's own path",
		);
		/*
		 * Two dialogs by now and no more: the consent prompt and the non-darwin
		 * "Setup Complete" acknowledgement. The point of the count is the next
		 * assertion - that the close adds nothing to it.
		 */
		const dialogsBefore = globalThis.__loDialogs.length;
		assert.equal(dialogsBefore, 2);
		let prevented = false;
		globalThis.__loWindows.at(-1).handlers.close.at(-1)({
			preventDefault: () => {
				prevented = true;
			},
		});
		assert.equal(
			prevented,
			false,
			"a close over the finished state stops nothing",
		);
		assert.equal(
			globalThis.__loDialogs.length,
			dialogsBefore,
			"and it must not ask to quit over a run that has already succeeded",
		);
		assert.equal(globalThis.__loExitCode, undefined);

		assert.equal(await finished, true);
		assert.ok(
			Date.now() - exitedAt >= 1400,
			`the finished state must be held on the retry path too (held ${Date.now() - exitedAt}ms)`,
		);
	});
});

test("the backend spawn is handed no agent-shell markers, from a marked launch", async () => {
	const { BackendServiceManager } = await loadMainProcess();

	// The environment the app INHERITED, made to carry what an agent's `bash`
	// tool sets. This is the measured shape of the regression (operator,
	// 2026-10-13): the app was started from an agent's shell, seeded `shellEnv`
	// from `{ ...process.env }`, and spawned its backend with a copy - so the
	// `lop serve` backend stamped every session it minted, the operator's New
	// Chat included, `origin.json = {"origin": "agent-shell"}`, hiding it from
	// the sidebar, the phone list and the picker.
	const markerNames = [
		"LOCAL_OPERATOR_AGENT_SHELL",
		"LOCAL_OPERATOR_AGENT_MAY_DELEGATE",
		"LOCAL_OPERATOR_ALLOW_NESTED_SESSION",
	];
	const originals = new Map(
		markerNames.map((name) => [name, process.env[name]]),
	);
	for (const name of markerNames) process.env[name] = "1";
	const originalUnrelated = process.env.LO_MARKER_TEST_KEEP;
	process.env.LO_MARKER_TEST_KEEP = "kept";

	const withheld = () => new Promise(() => {});
	const originalLoad = BackendServiceManager.prototype.loadMacOSEnvironment;
	const originalConfigDir = process.env.LOCAL_OPERATOR_CONFIG_DIR;
	BackendServiceManager.prototype.loadMacOSEnvironment = withheld;
	process.env.LOCAL_OPERATOR_CONFIG_DIR = join(PATHS.home, "marker-config");

	const managers = [];
	try {
		for (const globalInstall of [true, false]) {
			const label = globalInstall ? "global install" : "bundled venv";
			globalThis.__loSpawns.length = 0;

			const manager = new BackendServiceManager();
			managers.push(manager);
			manager.managerMaySpawn = true;
			manager.checkExistingBackend = async () => false;
			manager.checkLocalOperatorExists = async () => globalInstall;
			manager.resolveGlobalConsole = async () => "/fixture/local-operator";
			manager.checkHealth = async () => true;
			manager.configuredOriginOccupancy = async () => null;

			assert.equal(
				await manager.start(),
				true,
				`${label}: start() should spawn`,
			);
			const [spawned] = globalThis.__loSpawns;
			const env = spawned.options.env;

			for (const name of markerNames) {
				assert.ok(
					!(name in env),
					`${label}: the backend spawn must not carry ${name}`,
				);
			}
			// The strip drops three names and nothing else: an unrelated variable
			// and the launching PATH both survive, which is the half a
			// "markers absent" assertion would miss.
			assert.equal(
				env.LO_MARKER_TEST_KEEP,
				"kept",
				`${label}: unrelated vars survive`,
			);
			assert.ok(
				env.PATH.endsWith(process.env.PATH),
				`${label}: PATH survives the strip`,
			);
		}
	} finally {
		BackendServiceManager.prototype.loadMacOSEnvironment = originalLoad;
		for (const [name, value] of originals) {
			// biome-ignore lint/performance/noDelete: an ABSENT variable is not an empty one; `process.env.X = undefined` stores the string "undefined"
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		if (originalUnrelated === undefined)
			// biome-ignore lint/performance/noDelete: an ABSENT variable is not an empty one; `process.env.X = undefined` stores the string "undefined"
			delete process.env.LO_MARKER_TEST_KEEP;
		else process.env.LO_MARKER_TEST_KEEP = originalUnrelated;
		if (originalConfigDir === undefined)
			// biome-ignore lint/performance/noDelete: an ABSENT variable is not an empty one; `process.env.X = undefined` stores the string "undefined"
			delete process.env.LOCAL_OPERATOR_CONFIG_DIR;
		else process.env.LOCAL_OPERATOR_CONFIG_DIR = originalConfigDir;
		for (const manager of managers) {
			manager.isRunning = false;
			await manager.stop();
		}
	}
});
