import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	rmdirSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const RE_STUB_ELECTRON_MODS = /^(electron|electron-updater|electron-log)$/;
const RE_STUB_BACKEND_LOGGER = /^\.\/backend\/logger$/;
const RE_STUB_ALL = /.*/;
const RE_STUB_ELECTRON_ONLY = /^electron$/;
const RE_STUB_LOCAL_LOGGER_CONFIG = /^\.\/(logger|config)$/;
const RE_STUB_OWNED_SERVE_LAUNCH = /^\.\/owned-serve-launch$/;
const RE_CEILING_TIMEOUT_90S = /within 90 s of starting/;

const tempRoots = [];
function makeTempDir(prefix) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempRoots.push(dir);
	return dir;
}

after(() => {
	for (const dir of tempRoots) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort temp cleanup.
		}
	}
});

// ---------------------------------------------------------------------------
// Load shipped modules via esbuild (no copies of production logic).
// ---------------------------------------------------------------------------

const pureBundle = await build({
	stdin: {
		contents: [
			'export * from "./src/main/python-bytecode-cache";',
			'export * from "./src/main/update-shipit";',
			'export { parseRecord } from "./src/main/backend/discovery";',
			'export { servingInstallReadings } from "./src/main/backend-version-drift";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const pure = await import(
	`data:text/javascript;base64,${Buffer.from(pureBundle.outputFiles[0].text).toString("base64")}`
);

const {
	hasInBundlePythonRuntime,
	installerElsewhere,
	installerIsAlive,
	isInsideAppBundle,
	parseRecord,
	pruneStalePythonBytecodeCache,
	pythonBytecodeCacheDir,
	servingInstallReadings,
	stagingStatePath,
	updateStagingDir,
	updateStagingRoot,
	withPythonBytecodeCache,
} = pure;

// ---------------------------------------------------------------------------
// Fix 1: PYTHONPYCACHEPREFIX + PYTHONDONTWRITEBYTECODE scope & stale cleanup
// ---------------------------------------------------------------------------

test("Fix 1: isInsideAppBundle detects lexical, symlink, shebang, and pyvenv.cfg bundle targets", () => {
	const root = makeTempDir("lo-fix1-bundle-");
	const appPythonDir = join(
		root,
		"Local Operator.app",
		"Contents",
		"Resources",
		"python_aarch64",
		"bin",
	);
	mkdirSync(appPythonDir, { recursive: true });
	const inBundlePython = join(appPythonDir, "python3");
	writeFileSync(inBundlePython, "#!/bin/sh\necho ok\n");
	chmodSync(inBundlePython, 0o755);

	// 1. Lexical in-bundle path (works even for synthetic non-existent paths).
	assert.equal(
		isInsideAppBundle(
			"/Applications/Local Operator.app/Contents/Resources/python_aarch64/bin/python3",
		),
		true,
	);

	// 2. Out-of-bundle generation, managed-python, Homebrew, uv tools.
	for (const outside of [
		"/Users/someone/.local/share/lop/generations/g-20261231/bin/local-operator",
		"/Users/someone/.local/share/lop/current/tools/local-operator/bin/python",
		"/Users/someone/Library/Application Support/Local Operator/managed-python/environments/r1/bin/python",
		"/opt/homebrew/bin/python3",
		"/Users/someone/.local/share/uv/tools/local-operator/bin/python",
	]) {
		assert.equal(isInsideAppBundle(outside), false, outside);
	}

	// 3. Symlink outside .app pointing into .app.
	const symlinkPath = join(root, "link-python");
	symlinkSync(inBundlePython, symlinkPath);
	assert.equal(isInsideAppBundle(symlinkPath), true);
	assert.equal(
		isInsideAppBundle(symlinkPath, { resolveSymlinks: false }),
		false,
	);

	// 4. Console script outside .app whose shebang points into .app.
	const inBundleLauncher = join(root, "in-bundle-launcher");
	writeFileSync(
		inBundleLauncher,
		`#!${inBundlePython}\nfrom local_operator.cli import main\nmain()\n`,
	);
	assert.equal(isInsideAppBundle(inBundleLauncher), true);

	// 5. Legacy venv outside .app whose pyvenv.cfg home points into .app.
	const legacyVenvBin = join(root, "legacy-venv", "bin");
	mkdirSync(legacyVenvBin, { recursive: true });
	writeFileSync(
		join(root, "legacy-venv", "pyvenv.cfg"),
		`home = ${appPythonDir}\ninclude-system-site-packages = false\n`,
	);
	const legacyVenvPython = join(legacyVenvBin, "python");
	writeFileSync(legacyVenvPython, "#!/bin/sh\necho legacy\n");
	assert.equal(isInsideAppBundle(legacyVenvPython), true);

	// 6. Generation install with shebang + pyvenv.cfg pointing outside .app.
	const uvPythonBin = join(root, "uv-python", "bin");
	const genVenvBin = join(root, "generations", "g-1", "tools", "lop", "bin");
	mkdirSync(uvPythonBin, { recursive: true });
	mkdirSync(genVenvBin, { recursive: true });
	const genPython = join(genVenvBin, "python");
	writeFileSync(genPython, "#!/bin/sh\necho gen\n");
	writeFileSync(
		join(root, "generations", "g-1", "tools", "lop", "pyvenv.cfg"),
		`home = ${uvPythonBin}\n`,
	);
	const genLauncher = join(root, "generations", "g-1", "bin", "local-operator");
	mkdirSync(dirname(genLauncher), { recursive: true });
	writeFileSync(
		genLauncher,
		`#!${genPython}\nfrom local_operator.cli import main\nmain()\n`,
	);
	assert.equal(isInsideAppBundle(genPython), false);
	assert.equal(isInsideAppBundle(genLauncher), false);
});

test("Fix 1: withPythonBytecodeCache strips bytecode vars for out-of-bundle installs and guards in-bundle/unknown", () => {
	const userData = "/Users/someone/Library/Application Support/Local Operator";
	const inherited = {
		PATH: "/opt/homebrew/bin:/usr/bin",
		HOME: "/Users/someone",
		PYTHONPYCACHEPREFIX: pythonBytecodeCacheDir(userData),
		PYTHONDONTWRITEBYTECODE: "1",
		KEEP_UNDEFINED: undefined,
	};

	// Out-of-bundle generation: explicitly strips BOTH vars without mutating input.
	const outEnv = withPythonBytecodeCache(
		inherited,
		userData,
		"/Users/someone/.local/share/lop/generations/g-1/tools/local-operator/bin/python",
	);
	assert.equal("PYTHONPYCACHEPREFIX" in outEnv, false);
	assert.equal("PYTHONDONTWRITEBYTECODE" in outEnv, false);
	assert.equal(outEnv.PATH, inherited.PATH);
	assert.equal("KEEP_UNDEFINED" in outEnv, true);
	assert.equal(outEnv.KEEP_UNDEFINED, undefined);
	assert.equal(inherited.PYTHONDONTWRITEBYTECODE, "1");

	// In-bundle Python: guards both variables, replacing hostile in-bundle prefix.
	const inEnv = withPythonBytecodeCache(
		{
			...inherited,
			PYTHONPYCACHEPREFIX:
				"/Applications/Local Operator.app/Contents/Resources/pycache",
			PYTHONDONTWRITEBYTECODE: "0",
		},
		userData,
		"/Applications/Local Operator.app/Contents/Resources/python_aarch64/bin/python3",
	);
	assert.equal(inEnv.PYTHONPYCACHEPREFIX, pythonBytecodeCacheDir(userData));
	assert.equal(inEnv.PYTHONDONTWRITEBYTECODE, "1");

	// Unknown (omitted executablePath): fails safe by applying guard.
	const unknownEnv = withPythonBytecodeCache(
		{ PATH: "/usr/bin", PYTHONDONTWRITEBYTECODE: "0" },
		userData,
	);
	assert.equal(
		unknownEnv.PYTHONPYCACHEPREFIX,
		pythonBytecodeCacheDir(userData),
	);
	assert.equal(unknownEnv.PYTHONDONTWRITEBYTECODE, "1");

	// MINOR-1: Bare command names and relative paths fail safe and retain guards.
	for (const nonAbsolute of [
		"python3",
		"local-operator",
		"./python",
		"../bin/python",
	]) {
		const guarded = withPythonBytecodeCache(
			{ PATH: "/usr/bin", PYTHONDONTWRITEBYTECODE: "0" },
			userData,
			nonAbsolute,
		);
		assert.equal(
			guarded.PYTHONPYCACHEPREFIX,
			pythonBytecodeCacheDir(userData),
			`${nonAbsolute}: bare/relative executable must keep out-of-bundle prefix`,
		);
		assert.equal(
			guarded.PYTHONDONTWRITEBYTECODE,
			"1",
			`${nonAbsolute}: bare/relative executable must keep PYTHONDONTWRITEBYTECODE=1`,
		);
	}
});

test("Fix 1: hasInBundlePythonRuntime ignores seed dir and pruneStalePythonBytecodeCache safely prunes leaked cache", async () => {
	const root = makeTempDir("lo-fix1-prune-");
	const seedOnlyResources = join(root, "SeedOnly.app", "Contents", "Resources");
	mkdirSync(join(seedOnlyResources, "python-runtime-seed", "arm64"), {
		recursive: true,
	});
	assert.equal(hasInBundlePythonRuntime(seedOnlyResources), false);

	const legacyResources = join(root, "Legacy.app", "Contents", "Resources");
	mkdirSync(join(legacyResources, "python_aarch64"), { recursive: true });
	assert.equal(hasInBundlePythonRuntime(legacyResources), true);

	// Set up a leaked cache tree plus an outside symlink target that MUST NOT be deleted.
	const userData = join(root, "userData");
	const cacheDir = pythonBytecodeCacheDir(userData);
	const outsideProtected = join(root, "outside-protected");
	mkdirSync(outsideProtected, { recursive: true });
	writeFileSync(join(outsideProtected, "keep.txt"), "do not delete");

	mkdirSync(join(cacheDir, "Users", "damian", ".local", "share", "lop"), {
		recursive: true,
	});
	writeFileSync(
		join(cacheDir, "Users", "damian", ".local", "share", "lop", "mod.pyc"),
		"bytecode",
	);
	mkdirSync(join(cacheDir, "opt", "homebrew"), { recursive: true });
	writeFileSync(join(cacheDir, "opt", "homebrew", "lib.pyc"), "bytecode");
	symlinkSync(outsideProtected, join(cacheDir, "escape-link"));

	// Skips completely when in-bundle Python exists.
	const skipped = await pruneStalePythonBytecodeCache({
		userDataDir: userData,
		hasInBundlePython: () => true,
	});
	assert.equal(skipped.skippedReason, "in-bundle-python-present");
	assert.equal(skipped.removedEntries, 0);
	assert.equal(existsSync(cacheDir), true);

	// Respects abort signal.
	const abort = new AbortController();
	abort.abort();
	const aborted = await pruneStalePythonBytecodeCache({
		userDataDir: userData,
		hasInBundlePython: () => false,
		signal: abort.signal,
	});
	assert.equal(aborted.skippedReason, "aborted");
	assert.equal(aborted.removedEntries, 0);

	// MINOR-5: Empty or relative userDataDir safely no-ops without touching cwd.
	for (const badDir of ["", "   ", "relative/userdata", "./userdata"]) {
		const invalid = await pruneStalePythonBytecodeCache({
			userDataDir: badDir,
			hasInBundlePython: () => false,
		});
		assert.equal(invalid.skippedReason, "invalid-user-data-dir", badDir);
		assert.equal(invalid.removedEntries, 0, badDir);
	}

	// Bounded by maxEntries: removes 1 entry first, leaving the remaining 2.
	const bounded = await pruneStalePythonBytecodeCache({
		userDataDir: userData,
		hasInBundlePython: () => false,
		maxEntries: 1,
	});
	assert.equal(bounded.removedEntries, 1);
	assert.equal(bounded.remainingEntries, 2);

	// Subsequent pass removes the rest and removes the empty cacheDir, while
	// preserving the symlink's external target untouched.
	const finalPass = await pruneStalePythonBytecodeCache({
		userDataDir: userData,
		hasInBundlePython: () => false,
	});
	assert.equal(finalPass.removedEntries, 2);
	assert.equal(finalPass.remainingEntries, 0);
	assert.equal(existsSync(cacheDir), false);
	assert.equal(existsSync(join(outsideProtected, "keep.txt")), true);
});

// ---------------------------------------------------------------------------
// Fix 3(c): stagingStatePath sibling file avoids ENOTEMPTY on ShipIt rmdir
// ---------------------------------------------------------------------------

test("Fix 3(c): stagingStatePath sits beside stagingDir under updateStagingRoot so rmdir succeeds cleanly", () => {
	const root = makeTempDir("lo-fix3c-shipit-");
	const userData = join(root, "userData");
	const stagingRoot = updateStagingRoot(userData);
	const stagingDir = updateStagingDir({
		userDataDir: userData,
		version: "0.84.18",
		nonce: "deadbeef1234",
	});
	const statePath = stagingStatePath(stagingDir);
	assert.equal(statePath, `${stagingDir}.shipit-state.plist`);
	assert.equal(stagingStatePath(`${stagingDir}/`), statePath);
	assert.equal(dirname(statePath), stagingRoot);
	assert.equal(statePath.startsWith(`${stagingDir}/`), false);

	// Simulate ShipIt moving Local Operator.app out and calling rmdir(stagingDir):
	// because statePath is a sibling file, stagingDir is immediately empty (no ENOTEMPTY!).
	const stagedApp = join(stagingDir, "Local Operator.app");
	const targetApp = join(root, "Installed.app");
	mkdirSync(stagedApp, { recursive: true });
	writeFileSync(statePath, JSON.stringify({ updateBundleURL: stagedApp }));
	renameSync(stagedApp, targetApp);
	rmdirSync(stagingDir);
	assert.equal(existsSync(stagingDir), false);
	assert.equal(existsSync(statePath), true);

	// Liveness checks still recognise ShipIt argv referencing statePath under stagingRoot.
	const shipItPath =
		"/Applications/Local Operator.app/Contents/Frameworks/Squirrel.framework/Versions/Current/Resources/ShipIt";
	const cmdLine = `${shipItPath} com.local-operator.ShipIt ${statePath}`;
	assert.equal(
		installerIsAlive({
			pid: 4242,
			commandLine: cmdLine,
			shipItPath,
			stagingRoot,
		}),
		true,
	);
	assert.equal(
		installerElsewhere({
			processList: `/sbin/launchd\n${cmdLine}`,
			shipItPath,
			stagingRoot,
		}),
		true,
	);
});

// ---------------------------------------------------------------------------
// Fix 2 & Fix 3(a)+(b): UpdateService behavioral regression tests
// ---------------------------------------------------------------------------

async function loadUpdateServiceHarness(userData) {
	const sent = [];
	const logs = [];
	const ipcHandlers = Object.create(null);
	const updaterListeners = new Map();
	const autoUpdater = {
		autoDownload: false,
		autoInstallOnAppQuit: false,
		on(event, fn) {
			const list = updaterListeners.get(event) ?? [];
			list.push(fn);
			updaterListeners.set(event, list);
		},
		once(event, fn) {
			const wrapped = (...args) => {
				autoUpdater.removeListener(event, wrapped);
				fn(...args);
			};
			autoUpdater.on(event, wrapped);
		},
		removeListener(event, fn) {
			const list = updaterListeners.get(event) ?? [];
			updaterListeners.set(
				event,
				list.filter((item) => item !== fn),
			);
		},
		removeAllListeners(event) {
			if (event) updaterListeners.delete(event);
			else updaterListeners.clear();
		},
		async emitAsync(event, ...args) {
			for (const fn of [...(updaterListeners.get(event) ?? [])]) {
				await fn(...args);
			}
		},
		checkForUpdates: async () => null,
		downloadUpdate: async () => [],
		quitAndInstall: () => {},
		setFeedURL: () => {},
		logger: null,
	};

	const built = await build({
		stdin: {
			contents: [
				'export { UpdateService } from "./src/main/update-service";',
				'export { LocalOperatorStartupMode } from "./src/main/backend/backend-service";',
			].join("\n"),
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "cjs",
		platform: "node",
		write: false,
		plugins: [
			{
				name: "update-service-test-stubs",
				setup(b) {
					b.onResolve({ filter: RE_STUB_ELECTRON_MODS }, (args) => ({
						path: args.path,
						namespace: "stub",
					}));
					b.onResolve({ filter: RE_STUB_BACKEND_LOGGER }, () => ({
						path: "logger",
						namespace: "stub",
					}));
					b.onLoad({ filter: RE_STUB_ALL, namespace: "stub" }, (args) => {
						if (args.path === "electron") {
							return {
								loader: "js",
								contents: `
									export const app = {
										getVersion: () => "0.84.17",
										getPath: (name) => name === "userData" ? ${JSON.stringify(userData)} : ${JSON.stringify(userData)},
										isPackaged: true,
										isInApplicationsFolder: () => true,
										quit: () => { globalThis.__fixTestQuits.push("quit"); },
										once: () => {},
										removeListener: () => {},
									};
									export const ipcMain = {
										handle: (ch, fn) => { globalThis.__fixTestIpc[ch] = fn; },
										removeHandler: (ch) => { delete globalThis.__fixTestIpc[ch]; },
									};
									export const dialog = { showMessageBox: async () => ({ response: 0 }) };
									export const net = { isOnline: () => true };
									export const powerMonitor = {
										on: () => {},
										removeListener: () => {},
										getSystemIdleState: () => "active",
										getSystemIdleTime: () => 0,
									};
									export const shell = { openExternal: async () => {} };
									export const autoUpdater = { on: () => {}, removeListener: () => {} };
									export class Notification {
										static isSupported() { return false; }
										show() {}
									}
								`,
							};
						}
						if (args.path === "electron-updater") {
							return {
								loader: "js",
								contents: `
									export const autoUpdater = globalThis.__fixTestAutoUpdater;
									export class CancellationToken {
										constructor() { this.cancelled = false; this._handlers = []; }
										onCancel(fn) { if (this.cancelled) fn(); else this._handlers.push(fn); }
										onCancelRequested(fn) { this.onCancel(fn); return { dispose: () => {} }; }
										cancel() { this.cancelled = true; for (const fn of this._handlers.splice(0)) fn(); }
									}
								`,
							};
						}
						if (args.path === "electron-log") {
							return {
								loader: "js",
								contents: `
									const makeLogger = () => ({
										info(){}, warn(){}, error(){}, debug(){}, verbose(){}, silly(){},
										transports: { file: { level: "info", resolvePathFn: null, maxSize: 0, format: "" }, console: { level: "info" } },
									});
									const root = Object.assign(makeLogger(), { create: () => makeLogger() });
									export default root;
								`,
							};
						}
						return {
							loader: "js",
							contents: `
								export const LogFileType = { UPDATE_SERVICE: "update", BACKEND: "backend", INSTALLER: "installer" };
								export const logger = {
									info: (m) => globalThis.__fixTestLogs.push(String(m)),
									warn: (m) => globalThis.__fixTestLogs.push(String(m)),
									error: (m) => globalThis.__fixTestLogs.push(String(m)),
									getLogPath: () => ${JSON.stringify(join(userData, "update.log"))},
								};
							`,
						};
					});
				},
			},
		],
	});

	globalThis.__fixTestAutoUpdater = autoUpdater;
	globalThis.__fixTestIpc = ipcHandlers;
	globalThis.__fixTestLogs = logs;
	globalThis.__fixTestQuits = [];

	const mod = { exports: {} };
	new Function("require", "module", "exports", built.outputFiles[0].text)(
		createRequire(import.meta.url),
		mod,
		mod.exports,
	);
	const { UpdateService, LocalOperatorStartupMode } = mod.exports;
	const mainWindow = {
		isDestroyed: () => false,
		webContents: {
			isDestroyed: () => false,
			send: (channel, payload) => sent.push({ channel, payload }),
		},
	};
	return {
		UpdateService,
		LocalOperatorStartupMode,
		mainWindow,
		autoUpdater,
		ipcHandlers,
		sent,
		logs,
		quits: globalThis.__fixTestQuits,
	};
}

function createGenerationFixture(root, version) {
	const gen = join(root, "generations", `gen-${version}`);
	const venv = join(gen, "tools", "local-operator");
	const binDir = join(venv, "bin");
	const genBin = join(gen, "bin");
	const distInfo = join(
		venv,
		"lib",
		"python3.12",
		"site-packages",
		`local_operator-${version}.dist-info`,
	);
	mkdirSync(binDir, { recursive: true });
	mkdirSync(genBin, { recursive: true });
	mkdirSync(distInfo, { recursive: true });
	writeFileSync(
		join(distInfo, "METADATA"),
		`Metadata-Version: 2.1\nName: local-operator\nVersion: ${version}\n`,
	);
	writeFileSync(
		join(venv, "uv-receipt.toml"),
		'[tool]\nname = "local-operator"\n',
	);
	writeFileSync(join(venv, "pyvenv.cfg"), "home = /usr/bin\n");
	const cli = join(binDir, "local-operator");
	writeFileSync(
		cli,
		"#!/usr/bin/env python3\nfrom local_operator.cli import main\nmain()\n",
	);
	chmodSync(cli, 0o755);
	symlinkSync(cli, join(genBin, "local-operator"));
	return { gen, venv, cli };
}

test("Fix 2: parseRecord & servingInstallReadings preserve reloadable flag when present and omit when absent", () => {
	const base = {
		pid: 1234,
		host: "127.0.0.1",
		port: 1111,
		instance_id: "inst-1",
		version: "0.136.22",
		prefix: "/tmp/gen-1/tools/local-operator",
		install_kind: "uv-tool",
		desktop: true,
		claim_key: "",
		started_at: 100,
		heartbeat_at: 100,
	};
	const withoutFlag = parseRecord(base, "1234.json").record;
	assert.equal("reloadable" in withoutFlag, false);
	assert.equal("reloadable" in servingInstallReadings(withoutFlag), false);

	const nonReloadable = parseRecord(
		{ ...base, reloadable: false },
		"1234.json",
	).record;
	assert.equal(nonReloadable.reloadable, false);
	assert.equal(servingInstallReadings(nonReloadable).reloadable, false);

	const reloadable = parseRecord(
		{ ...base, reloadable: true },
		"1234.json",
	).record;
	assert.equal(reloadable.reloadable, true);
	assert.equal(servingInstallReadings(reloadable).reloadable, true);
});

test("Fix 2: owned healthy generation server with pending background rollover converges without restart, and falls back only when dead or non-reloadable", async () => {
	const root = makeTempDir("lo-fix2-owned-rollover-");
	const userData = join(root, "userData");
	mkdirSync(userData, { recursive: true });
	const genOld = createGenerationFixture(root, "0.136.22");
	const genNew = createGenerationFixture(root, "0.136.23");
	const currentLink = join(root, "current");
	symlinkSync(genOld.gen, currentLink);
	const globalCli = join(
		currentLink,
		"tools",
		"local-operator",
		"bin",
		"local-operator",
	);

	const buildPendingReport = (promotedGen) =>
		JSON.stringify({
			update_report: {
				schema: "update.report.v1",
				ok: true,
				install_version: "0.136.23",
				target: "0.136.23",
				serve: [
					{
						pid: 9999,
						from: "0.136.22",
						to: "0.136.22",
						moved: false,
						instance: "inst-old",
					},
				],
				daemons: [],
				rolling: {
					contract: "rolling-no-kill-v1",
					core_installed: true,
					serving_measured: true,
					promoted: { generation: promotedGen, version: "0.136.23" },
					now_current: { generation: promotedGen, version: "0.136.23" },
					services: [
						{
							pid: 9999,
							instance: "inst-old",
							serving_version: "0.136.22",
							loaded_root: genOld.venv,
							state: "pending",
						},
						{
							name: "serve pid 9999",
							state: "pending",
							reason: "move pending, retrying in the background",
						},
					],
				},
			},
		});

	async function runOwnedRolloverScenario({
		healthOk,
		reloadable,
		timeoutHealthOk,
		settleAfterUpdate,
	}) {
		// Reset `current` symlink to old generation before each run.
		rmSync(currentLink, { force: true });
		symlinkSync(genOld.gen, currentLink);

		const harness = await loadUpdateServiceHarness(userData);
		let restarts = 0;
		let currentRecord = {
			bootVersion: "0.136.22",
			instanceId: "inst-old",
			prefix: genOld.venv,
			installKind: "uv-tool",
			startedByApp: true,
			...(reloadable !== undefined ? { reloadable } : {}),
		};
		let healthAnswer = healthOk;
		const backend = {
			getStartupMode: () => harness.LocalOperatorStartupMode.GLOBAL_INSTALL,
			isUsingExternalBackend: () => false,
			checkIsAutoUpdating: () => false,
			setAutoUpdating: () => {},
			getStatusSnapshot: () => ({
				state: healthAnswer ? "attached" : "detached",
				owned: true,
			}),
			servingInstall: () => ({
				readings: currentRecord,
				owned: { owned: true, reason: "test-owned" },
			}),
			servingSessionFleet: async () => [],
			requestDesktop: async () => ({
				status: 200,
				body: { result: { runtimes: [] } },
			}),
			restart: async () => {
				restarts++;
				healthAnswer = true;
				currentRecord = {
					...currentRecord,
					bootVersion: "0.136.23",
					instanceId: "inst-restarted",
					prefix: genNew.venv,
				};
				return true;
			},
			start: async () => true,
		};

		const service = new harness.UpdateService(harness.mainWindow, backend, {
			quietReason: "test",
		});
		service.resolveLocalOperatorPath = () => globalCli;
		service.readRunningBackend = async () => ({
			version: currentRecord.bootVersion,
			prefix: currentRecord.prefix,
			installKind: "uv-tool",
		});
		service.getInstalledBackendVersion = async () => currentRecord.bootVersion;
		service.checkBackendHealth = async () => healthAnswer;
		service.waitForBackendVersion = async () => currentRecord.bootVersion;
		service.runGlobalUpdate = async () => {
			// Flip `current` symlink to the new generation just like `lop update` does.
			const tmpLink = join(root, `next-${Date.now()}-${Math.random()}`);
			symlinkSync(genNew.gen, tmpLink);
			renameSync(tmpLink, currentLink);
			return {
				exitCode: 0,
				stdout: buildPendingReport(genNew.gen),
				stderr: "",
				ran: true,
				groupPid: null,
				timedOut: false,
				groupStillRunning: false,
			};
		};
		try {
			const ok = await service.updateBackend("0.136.23");
			assert.equal(
				ok,
				true,
				JSON.stringify({ logs: harness.logs, sent: harness.sent }),
			);
			const completion = harness.sent.find(
				(e) => e.channel === "backend-update-completed",
			)?.payload;
			if (settleAfterUpdate) {
				currentRecord = {
					...currentRecord,
					bootVersion: "0.136.23",
					instanceId: "inst-new-reloaded",
					prefix: genNew.venv,
				};
				service.observeAttachedPromotion(false);
			} else if (timeoutHealthOk !== undefined) {
				healthAnswer = timeoutHealthOk;
				service.observeAttachedPromotion(true);
				// Allow async owned timeout handler to settle.
				await new Promise((r) => setTimeout(r, 25));
			}
			const notAvailable = harness.sent.findLast(
				(e) => e.channel === "backend-update-not-available",
			)?.payload;
			return {
				restarts,
				completion,
				notAvailable,
				attachedPromotion: service.attachedPromotion,
			};
		} finally {
			service.dispose();
		}
	}

	// Case A: Healthy owned server with pending rollover -> converges WITHOUT restart!
	const converged = await runOwnedRolloverScenario({
		healthOk: true,
		reloadable: true,
		settleAfterUpdate: true,
	});
	assert.equal(
		converged.restarts,
		0,
		"must never kill a healthy owned server during background rollover",
	);
	assert.equal(converged.completion?.converging, true);
	assert.equal(converged.completion?.restarted, false);
	assert.equal(converged.completion?.restartable, true);
	assert.equal(converged.notAvailable?.convergenceEnded, true);
	assert.equal(converged.notAvailable?.bootVersionVerified, true);
	assert.equal(converged.notAvailable?.runningVersion, "0.136.23");
	assert.equal(converged.attachedPromotion, null);

	// Case B: Unhealthy owned server (/health dead) -> falls back to backend.restart().
	const deadServer = await runOwnedRolloverScenario({
		healthOk: false,
		reloadable: true,
	});
	assert.equal(deadServer.restarts, 1, "dead server must fall back to restart");
	assert.equal(deadServer.completion?.converging, undefined);

	// Case C: Serve record explicitly reports reloadable: false -> falls back to backend.restart().
	const nonReloadable = await runOwnedRolloverScenario({
		healthOk: true,
		reloadable: false,
	});
	assert.equal(
		nonReloadable.restarts,
		1,
		"non-reloadable server must fall back to restart",
	);
	assert.equal(nonReloadable.completion?.converging, undefined);

	// Case D: Convergence grace expires while server is STILL healthy -> still zero kills!
	const expiredHealthy = await runOwnedRolloverScenario({
		healthOk: true,
		reloadable: true,
		timeoutHealthOk: true,
	});
	assert.equal(
		expiredHealthy.restarts,
		0,
		"timeout while healthy must not kill live sessions",
	);
	assert.equal(expiredHealthy.notAvailable?.convergenceEnded, true);
	assert.equal(expiredHealthy.notAvailable?.bootVersionVerified, false);

	// Case E: Convergence grace expires while server became UNHEALTHY -> restarts!
	const expiredUnhealthy = await runOwnedRolloverScenario({
		healthOk: true,
		reloadable: true,
		timeoutHealthOk: false,
	});
	assert.equal(
		expiredUnhealthy.restarts,
		1,
		"timeout while unhealthy must fall back to restart",
	);

	// MAJOR-1: Owned rollover emits `converging: true` synchronously BEFORE any
	// `convergenceEnded: true` observation can fire, and makes zero extra
	// `getInstalledBackendVersion()` round-trip between them.
	{
		rmSync(currentLink, { force: true });
		symlinkSync(genOld.gen, currentLink);
		const harness = await loadUpdateServiceHarness(userData);
		let versionReads = 0;
		const currentRecord = {
			bootVersion: "0.136.22",
			instanceId: "inst-old",
			prefix: genOld.venv,
			installKind: "uv-tool",
			startedByApp: true,
			reloadable: true,
		};
		const backend = {
			getStartupMode: () => harness.LocalOperatorStartupMode.GLOBAL_INSTALL,
			isUsingExternalBackend: () => false,
			checkIsAutoUpdating: () => false,
			setAutoUpdating: () => {},
			getStatusSnapshot: () => ({ state: "attached", owned: true }),
			servingInstall: () => ({
				readings: currentRecord,
				owned: { owned: true, reason: "test-owned" },
			}),
			servingSessionFleet: async () => [],
			requestDesktop: async () => ({
				status: 200,
				body: { result: { runtimes: [] } },
			}),
			restart: async () => true,
			start: async () => true,
		};
		const service = new harness.UpdateService(harness.mainWindow, backend, {
			quietReason: "test",
		});
		service.resolveLocalOperatorPath = () => globalCli;
		service.readRunningBackend = async () => ({
			version: currentRecord.bootVersion,
			prefix: currentRecord.prefix,
			installKind: "uv-tool",
		});
		service.getInstalledBackendVersion = async () => {
			versionReads++;
			return currentRecord.bootVersion;
		};
		service.checkBackendHealth = async () => true;
		service.runGlobalUpdate = async () => {
			const tmpLink = join(root, `next-order-${Date.now()}-${Math.random()}`);
			symlinkSync(genNew.gen, tmpLink);
			renameSync(tmpLink, currentLink);
			return {
				exitCode: 0,
				stdout: buildPendingReport(genNew.gen),
				stderr: "",
				ran: true,
				groupPid: null,
				timedOut: false,
				groupStillRunning: false,
			};
		};
		try {
			const ok = await service.updateBackend("0.136.23");
			assert.equal(ok, true);
			assert.equal(
				versionReads,
				0,
				"MAJOR-1: no extra getInstalledBackendVersion round-trip during owned rollover",
			);
			currentRecord.bootVersion = "0.136.23";
			currentRecord.instanceId = "inst-new";
			currentRecord.prefix = genNew.venv;
			service.observeAttachedPromotion(false);
			const completedIdx = harness.sent.findIndex(
				(e) =>
					e.channel === "backend-update-completed" &&
					e.payload?.converging === true,
			);
			const endedIdx = harness.sent.findIndex(
				(e) =>
					e.channel === "backend-update-not-available" &&
					e.payload?.convergenceEnded === true,
			);
			assert.ok(completedIdx >= 0 && endedIdx > completedIdx);
			assert.ok(
				harness.sent[endedIdx].payload.observationId >
					harness.sent[completedIdx].payload.observationId,
				"MAJOR-1: convergenceEnded observationId must strictly follow converging completion",
			);
		} finally {
			service.dispose();
		}
	}

	// MAJOR-2: handleOwnedPromotionTimeout emits terminal `convergenceEnded: true`
	// when checkBackendHealth() or backend.restart() throws, and NEVER calls
	// backend.restart() after dispose().
	for (const fault of [
		"restart-throws",
		"health-throws",
		"dispose-mid-health",
	]) {
		rmSync(currentLink, { force: true });
		symlinkSync(genOld.gen, currentLink);
		const harness = await loadUpdateServiceHarness(userData);
		let restarts = 0;
		const currentRecord = {
			bootVersion: "0.136.22",
			instanceId: "inst-old",
			prefix: genOld.venv,
			installKind: "uv-tool",
			startedByApp: true,
			reloadable: true,
		};
		const backend = {
			getStartupMode: () => harness.LocalOperatorStartupMode.GLOBAL_INSTALL,
			isUsingExternalBackend: () => false,
			checkIsAutoUpdating: () => false,
			setAutoUpdating: () => {},
			getStatusSnapshot: () => ({ state: "attached", owned: true }),
			servingInstall: () => ({
				readings: currentRecord,
				owned: { owned: true, reason: "test-owned" },
			}),
			servingSessionFleet: async () => [],
			requestDesktop: async () => ({
				status: 200,
				body: { result: { runtimes: [] } },
			}),
			restart: async () => {
				restarts++;
				if (fault === "restart-throws") {
					throw new Error("synthetic restart rejection");
				}
				return true;
			},
			start: async () => true,
		};
		const service = new harness.UpdateService(harness.mainWindow, backend, {
			quietReason: "test",
		});
		service.resolveLocalOperatorPath = () => globalCli;
		service.readRunningBackend = async () => ({
			version: currentRecord.bootVersion,
			prefix: currentRecord.prefix,
			installKind: "uv-tool",
		});
		service.checkBackendHealth = async () => true;
		service.runGlobalUpdate = async () => {
			const tmpLink = join(root, `next-m2-${Date.now()}-${Math.random()}`);
			symlinkSync(genNew.gen, tmpLink);
			renameSync(tmpLink, currentLink);
			return {
				exitCode: 0,
				stdout: buildPendingReport(genNew.gen),
				stderr: "",
				ran: true,
				groupPid: null,
				timedOut: false,
				groupStillRunning: false,
			};
		};
		try {
			assert.equal(await service.updateBackend("0.136.23"), true);
			if (fault === "restart-throws") {
				service.checkBackendHealth = async () => false;
				service.observeAttachedPromotion(true);
				await new Promise((r) => setTimeout(r, 25));
				assert.equal(restarts, 1);
				const ended = harness.sent.findLast(
					(e) => e.channel === "backend-update-not-available",
				)?.payload;
				assert.equal(
					ended?.convergenceEnded,
					true,
					"MAJOR-2: restart throw must still emit convergenceEnded: true",
				);
			} else if (fault === "health-throws") {
				service.checkBackendHealth = async () => {
					throw new Error("synthetic health check error");
				};
				service.observeAttachedPromotion(true);
				await new Promise((r) => setTimeout(r, 25));
				assert.equal(restarts, 0);
				const ended = harness.sent.findLast(
					(e) => e.channel === "backend-update-not-available",
				)?.payload;
				assert.equal(
					ended?.convergenceEnded,
					true,
					"MAJOR-2: health check throw must still emit convergenceEnded: true",
				);
			} else {
				let resolveHealth = null;
				service.checkBackendHealth = () =>
					new Promise((resolve) => {
						resolveHealth = resolve;
					});
				service.observeAttachedPromotion(true);
				await new Promise((r) => setTimeout(r, 10));
				service.dispose();
				resolveHealth(false);
				await new Promise((r) => setTimeout(r, 25));
				assert.equal(
					restarts,
					0,
					"MAJOR-2: dispose() while checkBackendHealth() is pending must never call backend.restart()",
				);
			}
		} finally {
			service.dispose();
		}
	}
});

test("Fix 3(a)+(b): manual background prestage reuse, single-flight join, abort, and preflight verification caches", async () => {
	const root = makeTempDir("lo-fix3ab-");
	const userData = join(root, "userData");
	mkdirSync(userData, { recursive: true });

	// Synthetic running bundle with Info.plist, _CodeSignature/CodeResources, and executable ShipIt.
	const bundlePath = join(root, "Local Operator.app");
	const infoPlist = join(bundlePath, "Contents", "Info.plist");
	const codeResources = join(
		bundlePath,
		"Contents",
		"_CodeSignature",
		"CodeResources",
	);
	const shipItPath = join(
		bundlePath,
		"Contents",
		"Frameworks",
		"Squirrel.framework",
		"Versions",
		"Current",
		"Resources",
		"ShipIt",
	);
	mkdirSync(dirname(codeResources), { recursive: true });
	mkdirSync(dirname(shipItPath), { recursive: true });
	writeFileSync(infoPlist, "<plist>v0.84.17</plist>");
	writeFileSync(codeResources, "<plist>sig-v1</plist>");
	writeFileSync(shipItPath, "#!/bin/sh\nexit 0\n");
	chmodSync(shipItPath, 0o755);

	// Synthetic zip artifact (non-.zip extension skips unzip subprocess cleanly while testing sha512 cache,
	// or stub inspectStagedSignature for .zip).
	const zipPath = join(root, "Local-Operator-0.84.18-arm64.zip");
	writeFileSync(zipPath, Buffer.from("synthetic-update-archive-bytes"));
	const crypto = await import("node:crypto");
	const sha512Of = (buf) =>
		crypto.createHash("sha512").update(buf).digest("base64");
	const makeInfo = (version, filePath) => {
		const data = readFileSync(filePath);
		return {
			version,
			path: filePath,
			files: [{ url: filePath, sha512: sha512Of(data), size: data.length }],
		};
	};

	const harness = await loadUpdateServiceHarness(userData);
	const prevPlatform = Object.getOwnPropertyDescriptor(process, "platform");
	const restorePlatform = () => {
		if (prevPlatform) {
			Object.defineProperty(process, "platform", prevPlatform);
		} else {
			Reflect.deleteProperty(process, "platform");
		}
	};
	// startManualBackgroundPrestage(), prepareAppInstall(), and canScheduleOvernight()
	// gate on darwin while test:desktop runs on Linux CI, and none of these assertions
	// rely on macOS-only binaries.
	Object.defineProperty(process, "platform", {
		value: "darwin",
		configurable: true,
	});
	let service;
	try {
		service = new harness.UpdateService(harness.mainWindow, null, {
			quietReason: null,
		});
		service.runningBundleProbe = () => bundlePath;
		service.runningFromDiskImage = () => null;
		service.freeBytesAt = () => 50 * 1024 * 1024 * 1024;
		service.inspectStagedSignature = async () => null;
		service.downloadedArtifactPath = zipPath;
		// ---- 3(b) Artifact verification cache ----
		let hashCalls = 0;
		const origSha512 = harness.UpdateService.sha512Base64;
		harness.UpdateService.sha512Base64 = async (p) => {
			hashCalls++;
			return origSha512(p);
		};
		try {
			const info = makeInfo("0.84.18", zipPath);
			assert.equal(await service.ensureStagedArtifactVerified(info), null);
			assert.equal(hashCalls, 1, "first verification hashes artifact once");

			// Second call with identical file stat + metadata hits cache (0 re-hashes!).
			assert.equal(await service.ensureStagedArtifactVerified(info), null);
			assert.equal(
				hashCalls,
				1,
				"unchanged artifact reuses cached verification",
			);

			// Low disk space invalidates cache and runs full check without false hit.
			service.freeBytesAt = () => 1024;
			const lowSpace = await service.ensureStagedArtifactVerified(info);
			assert.equal(lowSpace?.code, "insufficient-disk-space");
			assert.equal(hashCalls, 2);
			service.freeBytesAt = () => 50 * 1024 * 1024 * 1024;

			// After a failure, cache was invalidated so next call re-hashes cleanly.
			assert.equal(await service.ensureStagedArtifactVerified(info), null);
			assert.equal(hashCalls, 3);

			// Modifying the file invalidates cache immediately.
			writeFileSync(zipPath, Buffer.from("modified-update-archive-bytes-v2"));
			const infoV2 = makeInfo("0.84.18", zipPath);
			assert.equal(await service.ensureStagedArtifactVerified(infoV2), null);
			assert.equal(hashCalls, 4, "stat change must invalidate artifact cache");
		} finally {
			harness.UpdateService.sha512Base64 = origSha512;
		}

		// ---- 3(b) Installed bundle seal cache ----
		let sealProbes = 0;
		service.readBundleSeal = async () => {
			sealProbes++;
			return {
				seal: { kind: "sealed", detail: "valid on disk" },
				probe: { ran: true, exitCode: 0, stdout: "", stderr: "" },
			};
		};
		assert.equal(await service.probeInstalledBundleSeal("0.84.18"), null);
		assert.equal(sealProbes, 1, "first seal check invokes codesign once");
		assert.equal(await service.probeInstalledBundleSeal("0.84.18"), null);
		assert.equal(
			sealProbes,
			1,
			"unchanged Info.plist + CodeResources reuses cached seal verdict",
		);

		// Touching CodeResources (mtime/size change) invalidates cache immediately!
		writeFileSync(codeResources, "<plist>sig-v2-changed</plist>");
		const future = new Date(Date.now() + 5000);
		utimesSync(codeResources, future, future);
		assert.equal(await service.probeInstalledBundleSeal("0.84.18"), null);
		assert.equal(
			sealProbes,
			2,
			"CodeResources stat change must invalidate bundle seal cache",
		);

		// Never cache unavailable/unsealed verdicts.
		service.readBundleSeal = async () => {
			sealProbes++;
			return {
				seal: { kind: "unavailable", detail: "timed out" },
				probe: { ran: false, exitCode: null, stdout: "", stderr: "" },
			};
		};
		writeFileSync(infoPlist, "<plist>v0.84.17-touched</plist>");
		assert.equal(await service.probeInstalledBundleSeal("0.84.18"), null);
		assert.equal(sealProbes, 3);
		assert.equal(await service.probeInstalledBundleSeal("0.84.18"), null);
		assert.equal(sealProbes, 4, "unavailable seal result must never be cached");

		// MINOR-3: Legacy bundle carrying Contents/Resources/python_aarch64 MUST
		// bypass the incumbent seal cache so post-startup `.pyc` writes are caught.
		const legacyPyDir = join(
			bundlePath,
			"Contents",
			"Resources",
			"python_aarch64",
		);
		mkdirSync(legacyPyDir, { recursive: true });
		service.readBundleSeal = async () => {
			sealProbes++;
			return {
				seal: { kind: "sealed", detail: "valid on disk" },
				probe: { ran: true, exitCode: 0, stdout: "", stderr: "" },
			};
		};
		assert.equal(await service.probeInstalledBundleSeal("0.84.18"), null);
		assert.equal(sealProbes, 5);
		assert.equal(await service.probeInstalledBundleSeal("0.84.18"), null);
		assert.equal(
			sealProbes,
			6,
			"MINOR-3: legacy bundle with in-bundle Python must bypass incumbent seal cache",
		);
		rmSync(legacyPyDir, { recursive: true, force: true });

		// Restore sealed probe for 3(a) manual prestage tests.
		service.readBundleSeal = async () => ({
			seal: { kind: "sealed", detail: "valid on disk" },
			probe: { ran: true, exitCode: 0, stdout: "", stderr: "" },
		});

		// ---- 3(a) Manual background prestage: reuse + single-flight join + abort ----
		const info = makeInfo("0.84.18", zipPath);
		let stageCalls = 0;
		let releaseInFlightStage = null;
		let abortedCount = 0;

		const makeFakeHandoff = (nonce) => {
			const stagingRoot = updateStagingDir({
				userDataDir: userData,
				version: info.version,
				nonce,
			});
			const stagedAppPath = join(stagingRoot, "Local Operator.app");
			const statePath = stagingStatePath(stagingRoot);
			mkdirSync(stagedAppPath, { recursive: true });
			writeFileSync(
				statePath,
				JSON.stringify({ launchAfterInstallation: true }),
			);
			return {
				stagingRoot,
				stagedAppPath,
				shipItPath,
				statePath,
				label: "com.local-operator.ShipIt",
				logPath: join(root, "ShipIt_stderr.log"),
			};
		};

		service.stageInstallerHandoff = async (_info, _intent, opts) => {
			stageCalls++;
			const callNo = stageCalls;
			if (releaseInFlightStage) {
				await new Promise((resolve) => {
					const onAbort = () => {
						abortedCount++;
						resolve();
					};
					opts?.signal?.addEventListener("abort", onAbort, { once: true });
					releaseInFlightStage(() => {
						opts?.signal?.removeEventListener("abort", onAbort);
						resolve();
					});
				});
			}
			if (opts?.signal?.aborted) return { kind: "fallback" };
			return { kind: "staged", handoff: makeFakeHandoff(`run-${callNo}`) };
		};

		// Scenario 1: Prestage completes in background right after update-downloaded,
		// then Install Now reuses it immediately with ZERO duplicate extraction.
		await harness.autoUpdater.emitAsync("update-downloaded", info);
		assert.ok(service.manualPrestageInFlight || service.stagedManualApp);
		if (service.manualPrestageInFlight) {
			await service.manualPrestageInFlight.promise;
		}
		assert.equal(stageCalls, 1);
		assert.ok(
			service.stagedManualApp,
			"background manual prestage cached handoff",
		);
		const preparedReuse = await service.prepareAppInstall(info, "manual");
		assert.equal(
			stageCalls,
			1,
			"Install Now reused pre-staged app without re-extracting",
		);
		assert.ok(preparedReuse?.handoff);
		service.discardPreparedApp(preparedReuse.handoff);
		assert.equal(
			existsSync(preparedReuse.handoff.stagingRoot),
			false,
			"discardPreparedApp removes stagingRoot",
		);
		assert.equal(
			existsSync(preparedReuse.handoff.statePath),
			false,
			"discardPreparedApp removes sibling statePath",
		);

		// Scenario 2: User clicks Install Now MID-PRESTAGE -> joins the SAME in-flight promise!
		let finishStage = null;
		releaseInFlightStage = (done) => {
			finishStage = done;
		};
		await harness.autoUpdater.emitAsync("update-downloaded", info);
		assert.equal(stageCalls, 2);
		assert.ok(service.manualPrestageInFlight, "manual prestage is in flight");
		const clickPromise = service.prepareAppInstall(info, "manual");
		// Yield so prepareAppInstall enters the single-flight join wait.
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(
			stageCalls,
			2,
			"mid-prestage click must NOT spawn duplicate extraction",
		);
		finishStage();
		const preparedJoined = await clickPromise;
		assert.equal(
			stageCalls,
			2,
			"joined click completed using single extraction",
		);
		assert.ok(preparedJoined?.handoff);
		service.discardPreparedApp(preparedJoined.handoff);

		// Scenario 3: Superseded update aborts in-flight prestage cleanly via AbortSignal!
		releaseInFlightStage = () => {};
		await harness.autoUpdater.emitAsync("update-downloaded", info);
		assert.ok(service.manualPrestageInFlight);
		await harness.autoUpdater.emitAsync("update-not-available", {
			version: "0.84.17",
		});
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(
			abortedCount,
			1,
			"cancellation aborted in-flight manual prestage",
		);
		assert.equal(service.stagedManualApp, null);

		// Non-darwin safety: manual background prestage is a clean no-op on Linux.
		Object.defineProperty(process, "platform", {
			value: "linux",
			configurable: true,
		});
		try {
			const stagesBeforeLinux = stageCalls;
			service.startManualBackgroundPrestage(info);
			assert.equal(service.manualPrestageInFlight, null);
			assert.equal(stageCalls, stagesBeforeLinux);
		} finally {
			Object.defineProperty(process, "platform", {
				value: "darwin",
				configurable: true,
			});
		}

		// Scenario 4 (MAJOR-4): With automatic updates enabled (canScheduleOvernight
		// + automaticPreference=true + backgroundPrestageInitialDelayMs=0), emitting
		// `update-downloaded` runs AT MOST ONE stageInstallerHandoff (never concurrent
		// manual + stay-closed extractions), and clicking Install Now adopts the
		// stay-closed bundle and flips its state plist to launchAfterInstallation: true.
		const prevElectron = Object.getOwnPropertyDescriptor(
			process.versions,
			"electron",
		);
		Object.defineProperty(process.versions, "electron", {
			value: "45.1.0",
			configurable: true,
		});
		try {
			const autoRoot = makeTempDir("lo-fix3-major4-");
			const autoUserData = join(autoRoot, "userData");
			mkdirSync(autoUserData, { recursive: true });
			restorePlatform();
			let autoHarness;
			try {
				autoHarness = await loadUpdateServiceHarness(autoUserData);
			} finally {
				Object.defineProperty(process, "platform", {
					value: "darwin",
					configurable: true,
				});
			}
			const autoService = new autoHarness.UpdateService(
				autoHarness.mainWindow,
				null,
				{
					quietReason: null,
					overnightWindowless: () => false,
					backgroundPrestageInitialDelayMs: 0,
				},
			);
			autoService.runningBundleProbe = () => bundlePath;
			autoService.runningFromDiskImage = () => null;
			autoService.freeBytesAt = () => 50 * 1024 * 1024 * 1024;
			autoService.inspectStagedSignature = async () => null;
			autoService.downloadedArtifactPath = zipPath;
			autoService.bundleIdentifier = () => "com.local-operator";
			autoService.readBundleSeal = async () => ({
				seal: { kind: "sealed", detail: "valid on disk" },
				probe: { ran: true, exitCode: 0, stdout: "", stderr: "" },
			});
			let autoStageCalls = 0;
			let activeStages = 0;
			let peakConcurrentStages = 0;
			const intentsSeen = [];
			autoService.stageInstallerHandoff = async (stageInfo, intent) => {
				autoStageCalls++;
				activeStages++;
				peakConcurrentStages = Math.max(peakConcurrentStages, activeStages);
				intentsSeen.push(intent);
				await new Promise((r) => setTimeout(r, 15));
				activeStages--;
				const stagingRoot = updateStagingDir({
					userDataDir: autoUserData,
					version: stageInfo.version,
					nonce: `auto-${autoStageCalls}`,
				});
				const stagedAppPath = join(stagingRoot, "Local Operator.app");
				const statePath = stagingStatePath(stagingRoot);
				mkdirSync(stagedAppPath, { recursive: true });
				writeFileSync(
					statePath,
					JSON.stringify({
						bundleIdentifier: "com.local-operator",
						targetBundleURL: `file://${encodeURI(bundlePath)}/`,
						updateBundleURL: `file://${encodeURI(stagedAppPath)}/`,
						launchAfterInstallation: intent !== "stay-closed",
						useUpdateBundleName: true,
					}),
				);
				return {
					kind: "staged",
					handoff: {
						stagingRoot,
						stagedAppPath,
						shipItPath,
						statePath,
						label: "com.local-operator.ShipIt",
						logPath: join(autoRoot, "ShipIt_stderr.log"),
					},
				};
			};
			try {
				await autoHarness.autoUpdater.emitAsync("update-downloaded", info);
				if (autoService.backgroundPrestagePromise) {
					await autoService.backgroundPrestagePromise;
				}
				if (autoService.manualPrestageInFlight) {
					await autoService.manualPrestageInFlight.promise;
				}
				assert.equal(
					autoStageCalls,
					1,
					`MAJOR-4: automatic updates enabled must run at most ONE extraction (saw intents ${JSON.stringify(intentsSeen)})`,
				);
				assert.equal(
					peakConcurrentStages,
					1,
					"MAJOR-4: never run two concurrent extractions",
				);
				assert.deepEqual(intentsSeen, ["stay-closed"]);
				assert.ok(autoService.stagedQuitApp);

				// Clicking Install Now adopts the stay-closed staged app and flips ONLY
				// the sibling state plist to launchAfterInstallation: true (0 re-extraction!).
				const adopted = await autoService.prepareAppInstall(info, "manual");
				assert.equal(
					autoStageCalls,
					1,
					"MAJOR-4: manual Install Now adopted stay-closed bundle without re-extracting",
				);
				assert.ok(adopted?.handoff);
				const stateJson = JSON.parse(
					readFileSync(adopted.handoff.statePath, "utf8"),
				);
				assert.equal(
					stateJson.launchAfterInstallation,
					true,
					"MAJOR-4: adopted state plist must enable relaunch for manual Install Now",
				);
				autoService.discardPreparedApp(adopted.handoff);
			} finally {
				autoService.dispose();
			}
		} finally {
			if (prevElectron) {
				Object.defineProperty(process.versions, "electron", prevElectron);
			} else {
				Reflect.deleteProperty(process.versions, "electron");
			}
		}
	} finally {
		service?.dispose();
		restorePlatform();
	}
});

// ---------------------------------------------------------------------------
// Fix 4: Deduplicated startup --version probe & progress-aware readiness budget
// ---------------------------------------------------------------------------

async function loadBackendServiceHarness(home, probeImpl) {
	const built = await build({
		stdin: {
			contents: 'export * from "./src/main/backend/backend-service";',
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "cjs",
		platform: "node",
		write: false,
		plugins: [
			{
				name: "backend-service-fix4-stubs",
				setup(b) {
					b.onResolve({ filter: RE_STUB_ELECTRON_ONLY }, () => ({
						path: "electron",
						namespace: "stub",
					}));
					b.onResolve({ filter: RE_STUB_LOCAL_LOGGER_CONFIG }, (args) =>
						args.importer.endsWith("backend-service.ts")
							? { path: args.path, namespace: "stub" }
							: undefined,
					);
					if (probeImpl) {
						b.onResolve({ filter: RE_STUB_OWNED_SERVE_LAUNCH }, () => ({
							path: "owned-serve-launch",
							namespace: "stub",
						}));
					}
					b.onLoad({ filter: RE_STUB_ALL, namespace: "stub" }, (args) => {
						if (args.path === "electron") {
							return {
								loader: "js",
								contents: `export const app={getPath:()=>${JSON.stringify(home)},isPackaged:false}; export const dialog={showErrorBox:()=>{}};`,
							};
						}
						if (args.path === "./logger") {
							return {
								loader: "js",
								contents:
									'export const logger={info(){},warn(){},error(){}}; export const LogFileType={BACKEND:"backend"};',
							};
						}
						if (args.path === "./config") {
							return {
								loader: "js",
								contents:
									'export const backendConfig={VITE_DISABLE_BACKEND_MANAGER:"false",VITE_LOCAL_OPERATOR_API_URL:"http://127.0.0.1:0"};',
							};
						}
						return { loader: "js", contents: probeImpl };
					});
				},
			},
		],
	});
	const mod = { exports: {} };
	new Function("require", "module", "exports", built.outputFiles[0].text)(
		createRequire(import.meta.url),
		mod,
		mod.exports,
	);
	return mod.exports;
}

test("Fix 4(a): checkLocalOperatorExists coalesces concurrent and back-to-back startup probes and invalidates on stat/symlink change", async () => {
	const root = makeTempDir("lo-fix4a-");
	const binDir = join(root, "bin");
	mkdirSync(binDir, { recursive: true });
	const gen1Cli = join(root, "gen1-cli");
	const gen2Cli = join(root, "gen2-cli");
	writeFileSync(gen1Cli, "#!/bin/sh\necho 0.136.22\n");
	writeFileSync(gen2Cli, "#!/bin/sh\necho 0.136.23\n");
	const launcherLink = join(binDir, "local-operator");
	symlinkSync(gen1Cli, launcherLink);

	let probeCalls = 0;
	let releaseProbe = null;
	let nextVerdict = { usable: true, interpreter: null, version: "0.136.22" };
	globalThis.__fix4aProbe = async () => {
		probeCalls++;
		if (releaseProbe) {
			await new Promise((resolve) => {
				releaseProbe(resolve);
			});
		}
		return nextVerdict;
	};

	const { BackendServiceManager } = await loadBackendServiceHarness(
		root,
		`
			export const LAUNCHER_PROBE_WORST_MS = 1000;
			export const INTERPRETER_RESOLUTION_WORST_MS = 1000;
			export const probeGlobalLauncher = (...args) => globalThis.__fix4aProbe(...args);
			export const consoleInterpreter = (p) => p;
			export const ownedServeLaunch = async () => { throw new Error("unused"); };
			export const windowsInterpreterCandidates = async () => [];
			export const windowsPathInterpreterCandidates = async () => [];
		`,
	);

	const manager = new BackendServiceManager();
	manager.globalConsoleScript = () => launcherLink;
	try {
		// 1. Concurrent calls coalesce into ONE single-flight subprocess.
		let finish = null;
		releaseProbe = (resolve) => {
			finish = resolve;
		};
		const p1 = manager.checkLocalOperatorExists();
		const p2 = manager.checkLocalOperatorExists();
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(
			probeCalls,
			1,
			"concurrent startup calls must run only one probe",
		);
		finish();
		releaseProbe = null;
		assert.deepEqual(await Promise.all([p1, p2]), [true, true]);

		// 2. Immediate back-to-back call within TTL hits the cache (still 1 probe).
		assert.equal(await manager.checkLocalOperatorExists(), true);
		assert.equal(
			probeCalls,
			1,
			"back-to-back call within TTL must reuse positive verdict",
		);

		// 3. Flipping the symlink target to a new generation (even with identical size)
		// changes realpath and immediately invalidates the cache.
		rmSync(launcherLink, { force: true });
		symlinkSync(gen2Cli, launcherLink);
		assert.equal(await manager.checkLocalOperatorExists(), true);
		assert.equal(
			probeCalls,
			2,
			"symlink target change must invalidate cached verdict",
		);

		// 4. Negative verdict is NOT retained after settling.
		rmSync(launcherLink, { force: true });
		writeFileSync(launcherLink, "#!/bin/sh\nexit 1\n");
		nextVerdict = { usable: false, interpreter: null, reason: "boom" };
		assert.equal(await manager.checkLocalOperatorExists(), false);
		assert.equal(probeCalls, 3);
		nextVerdict = { usable: true, interpreter: null, version: "0.136.23" };
		assert.equal(await manager.checkLocalOperatorExists(), true);
		assert.equal(probeCalls, 4, "settled negative must re-probe on next call");

		// 5. MINOR-4: Rejected probe clears launcherVerdict so the next call re-probes.
		rmSync(launcherLink, { force: true });
		writeFileSync(launcherLink, "#!/bin/sh\necho 0.136.24\n");
		let rejectOnce = true;
		globalThis.__fix4aProbe = async () => {
			probeCalls++;
			if (rejectOnce) {
				rejectOnce = false;
				throw new Error("synthetic probe rejection");
			}
			return { usable: true, interpreter: null, version: "0.136.24" };
		};
		await assert.rejects(() => manager.checkLocalOperatorExists(), {
			message: "synthetic probe rejection",
		});
		assert.equal(probeCalls, 5);
		assert.equal(await manager.checkLocalOperatorExists(), true);
		assert.equal(
			probeCalls,
			6,
			"MINOR-4: rejected probe must clear cached launcherVerdict slot",
		);
	} finally {
		await manager.stop(false).catch(() => {});
	}
});

test("Fix 4(b): resolveReadinessBudgetMs and startOwned extend readiness while alive and making progress up to bounded ceiling", async () => {
	const root = makeTempDir("lo-fix4b-");

	// Spawn a lightweight Node script instead of Python so tests run fast everywhere
	// and never need a Python interpreter.
	const serverScript = join(root, "slow-boot-server.mjs");
	writeFileSync(
		serverScript,
		`
import { createServer } from "node:http";
const mode = process.env.SLOW_BOOT_MODE;
const port = Number(process.env.SLOW_BOOT_PORT);
if (mode === "crash") {
	process.exit(2);
}
if (mode === "progress-then-ready") {
	// Emit progress ticks; bind /health only after receiving SIGUSR1 or delay.
	let ticks = 0;
	const timer = setInterval(() => {
		ticks++;
		console.log("booting step " + ticks);
		if (ticks === 4) {
			clearInterval(timer);
			const srv = createServer((req, res) => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ status: "ok" }));
			});
			srv.listen(port, "127.0.0.1");
		}
	}, 20);
} else if (mode === "spam-never-ready") {
	setInterval(() => {
		console.log("still booting...");
	}, 15);
}
`,
	);

	const freePort = async () => {
		const srv = createServer();
		await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
		const { port } = srv.address();
		await new Promise((resolve) => srv.close(resolve));
		return port;
	};

	const {
		BackendServiceManager,
		READINESS_BUDGET_MS,
		READINESS_PROGRESS_CEILING_MS,
		resolveReadinessBudgetMs,
	} = await loadBackendServiceHarness(
		root,
		`
			export const LAUNCHER_PROBE_WORST_MS = 1000;
			export const INTERPRETER_RESOLUTION_WORST_MS = 1000;
			export const probeGlobalLauncher = async () => ({ usable: true, interpreter: null, version: "0.136.23" });
			export const consoleInterpreter = () => "/tmp/fake-python";
			export const windowsInterpreterCandidates = async () => [];
			export const windowsPathInterpreterCandidates = async () => [];
			export const ownedServeLaunch = async (_interpreters, port, env) => ({
				command: process.execPath,
				args: [${JSON.stringify(serverScript)}],
				env: { ...env, SLOW_BOOT_PORT: String(port) },
			});
		`,
	);

	// 1. Pure schedule unit assertions (including MINOR-2 coarse stepping).
	assert.equal(READINESS_BUDGET_MS, 30_000);
	assert.equal(READINESS_PROGRESS_CEILING_MS, 90_000);
	assert.equal(
		resolveReadinessBudgetMs({
			currentBudgetMs: 30_000,
			lastProgressAtWaitedMs: null,
		}),
		30_000,
		"silent child stays at 30 s budget",
	);
	assert.equal(
		resolveReadinessBudgetMs({
			currentBudgetMs: 30_000,
			lastProgressAtWaitedMs: 150,
		}),
		30_000,
		"MINOR-2: fast 150 ms boot progress does not spam budget extension past 30 s",
	);
	assert.equal(
		resolveReadinessBudgetMs({
			currentBudgetMs: 30_000,
			lastProgressAtWaitedMs: 20_000,
		}),
		50_000,
		"recent progress >= step extends budget to lastProgress + base",
	);
	assert.equal(
		resolveReadinessBudgetMs({
			currentBudgetMs: 80_000,
			lastProgressAtWaitedMs: 80_000,
		}),
		90_000,
		"extended budget never exceeds READINESS_PROGRESS_CEILING_MS",
	);

	const makeManager = async (mode) => {
		const port = await freePort();
		const m = new BackendServiceManager();
		m.managerMaySpawn = true;
		m.port = port;
		m.backendUrl = `http://127.0.0.1:${port}`;
		m.configuredUrl = m.backendUrl;
		m.shellEnv = { ...process.env, SLOW_BOOT_MODE: mode };
		m.checkExistingBackend = async () => false;
		m.configuredOriginOccupancy = async () => null;
		m.checkLocalOperatorExists = async () => true;
		m.resolveGlobalConsole = async () => "/tmp/fake-local-operator";
		m.registerOwnedDaemon = async () => {};
		m.startHealthCheck = () => {};
		return m;
	};

	// Accelerate ONLY readiness poll rungs (100, 250, 1000 ms) to 2 ms so we traverse
	// virtual 30 s -> 90 s schedules in milliseconds while keeping real child output real.
	const rungs = new Set([100, 250, 1000]);
	const realSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = (fn, ms, ...args) =>
		realSetTimeout(fn, rungs.has(ms) ? 2 : ms, ...args);

	const managers = [];
	try {
		// 2. Fast crash fails immediately without waiting out 30 s.
		const crashMgr = await makeManager("crash");
		managers.push(crashMgr);
		const crashStart = Date.now();
		assert.equal(await crashMgr.start(), false);
		assert.ok(Date.now() - crashStart < 2000, "crashing child fails fast");
		assert.equal(crashMgr.process, null);

		// 3. Slow-booting child that emits startup progress past 30 s virtual wait
		// and answers /health around ~40 s succeeds without getting SIGTERM'd!
		const slowMgr = await makeManager("progress-then-ready");
		managers.push(slowMgr);
		assert.equal(
			await slowMgr.start(),
			true,
			"alive child making startup progress past 30 s must succeed",
		);
		await slowMgr.stop(false);

		// 4. Child spamming output forever without answering /health is bounded at 90 s ceiling.
		const spamMgr = await makeManager("spam-never-ready");
		managers.push(spamMgr);
		assert.equal(await spamMgr.start(), false);
		assert.equal(spamMgr.process, null);
		const failureMsg =
			spamMgr.getStatusSnapshot().startup.failure?.message ?? "";
		assert.match(
			failureMsg,
			RE_CEILING_TIMEOUT_90S,
			`expected 90 s ceiling timeout message, got: ${failureMsg}`,
		);
	} finally {
		globalThis.setTimeout = realSetTimeout;
		for (const m of managers) {
			await m.stop(false).catch(() => {});
		}
	}
});
