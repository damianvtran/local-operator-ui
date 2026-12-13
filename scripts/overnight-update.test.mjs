import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const scratchRoot = process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir();

const result = await build({
	stdin: {
		contents: `
		export * from './src/main/overnight-update-policy';
		export * from './src/main/overnight-update-preference';
		export * from './src/main/backend/desktop-idle-update';
		export * from './src/main/update-shipit';
		export { parsePendingInstallMarker } from './src/main/update-install';`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const {
	DesktopIdleUpdateChannel,
	STAY_CLOSED_SHIPIT_ELECTRON_VERSION,
	buildInstallerSpawn,
	isOvernightUpdateAllowed,
	overnightTargets,
	parsePendingInstallMarker,
	runOvernightCutover,
	shipItPathInBundle,
	shipItStatePlist,
	readOvernightUpdatePreference,
	writeOvernightUpdatePreference,
} = await import(
	`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
);

test("STAY_CLOSED_SHIPIT_ELECTRON_VERSION matches package.json Electron pins", async () => {
	const pkg = JSON.parse(await readFile("package.json", "utf8"));
	assert.equal(
		STAY_CLOSED_SHIPIT_ELECTRON_VERSION,
		pkg.optionalDependencies.electron,
		"STAY_CLOSED_SHIPIT_ELECTRON_VERSION must match optionalDependencies.electron",
	);
	assert.equal(
		STAY_CLOSED_SHIPIT_ELECTRON_VERSION,
		pkg.build.electronVersion,
		"STAY_CLOSED_SHIPIT_ELECTRON_VERSION must match build.electronVersion",
	);
	const updateServiceSource = await readFile(
		"src/main/update-service.ts",
		"utf8",
	);
	assert.equal(
		updateServiceSource.includes(`"${STAY_CLOSED_SHIPIT_ELECTRON_VERSION}"`),
		false,
		"update-service.ts must reference STAY_CLOSED_SHIPIT_ELECTRON_VERSION rather than hardcoding the literal",
	);
});

test("OS local hours, sustained inactivity and time awake are independent gates", () => {
	const baseline = {
		enabled: true,
		now: new Date(2026, 10, 25, 1),
		idleSeconds: 3600,
		secondsSinceMonitorStartOrWake: 3600,
	};
	assert.equal(isOvernightUpdateAllowed(baseline), true);
	for (const [name, change] of Object.entries({
		before: { now: new Date(2026, 10, 25, 0, 59) },
		after: { now: new Date(2026, 10, 25, 5) },
		disabled: { enabled: false },
		recentInput: { idleSeconds: 3599 },
		unknownInput: { idleSeconds: Number.NaN },
		recentWake: { secondsSinceMonitorStartOrWake: 3599 },
	}))
		assert.equal(
			isOvernightUpdateAllowed({ ...baseline, ...change }),
			false,
			name,
		);
});

test("only absence defaults on; atomic explicit false survives a new read", async (t) => {
	const directory = await mkdtemp(join(scratchRoot, "overnight-pref-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	assert.equal(readOvernightUpdatePreference(directory), true);
	assert.equal(writeOvernightUpdatePreference(directory, false), true);
	assert.equal(writeOvernightUpdatePreference(directory, "true"), false);
	assert.equal(readOvernightUpdatePreference(directory), false);
	await writeFile(
		join(directory, "automatic-overnight-updates.json"),
		'{"on":true}',
	);
	assert.equal(readOvernightUpdatePreference(directory), null);
});

test("app, backend and combined updates each stage before exactly one stop", async () => {
	for (const [app, backend, order] of [
		["2.0", null, ["app-stage", "stop", "native"]],
		[null, "3.0", ["backend-stage", "stop", "publish", "recover"]],
		["2.0", "3.0", ["app-stage", "backend-stage", "stop", "publish", "native"]],
	]) {
		const events = [];
		await runOvernightCutover(overnightTargets(app, backend), {
			allowed: () => true,
			stageApp: async () => {
				events.push("app-stage");
				return {};
			},
			publishBackend: async (_, allow) => {
				events.push("backend-stage");
				if (!(await allow())) return false;
				events.push("publish");
				return true;
			},
			stop: async () => {
				events.push("stop");
				return true;
			},
			installApp: () => {
				events.push("native");
				return true;
			},
			recover: async () => {
				events.push("recover");
			},
			discardApp: () => assert.fail("staged app was unexpectedly discarded"),
		});
		assert.deepEqual(events, order);
	}
	assert.equal(overnightTargets(undefined, "3.0"), null);
	assert.equal(overnightTargets("2.0", undefined), null);
});

for (const reason of [
	"unstaged",
	"activity-before-stop",
	"lost-receipt",
	"activity-after-stop",
	"native-unavailable",
]) {
	test(`overnight cutover defers for ${reason}`, async () => {
		let allowed = true;
		const events = [];
		await runOvernightCutover(overnightTargets("2.0", "3.0"), {
			allowed: () => allowed,
			stageApp: async () => (reason === "unstaged" ? null : {}),
			publishBackend: async (_, allow) => {
				if (reason === "activity-before-stop") allowed = false;
				if (!(await allow())) return false;
				events.push("publish");
				return true;
			},
			stop: async () => {
				events.push("stop");
				if (reason === "activity-after-stop") allowed = false;
				return reason !== "lost-receipt";
			},
			installApp: () => {
				events.push("native");
				return false;
			},
			recover: async () => {
				events.push("recover");
			},
			discardApp: () => {
				events.push("discard");
			},
		});
		assert.deepEqual(
			events,
			{
				unstaged: [],
				"activity-before-stop": ["discard"],
				"activity-after-stop": ["stop", "recover", "discard"],
				"lost-receipt": ["stop", "recover", "discard"],
				"native-unavailable": [
					"stop",
					"publish",
					"native",
					"recover",
					"discard",
				],
			}[reason],
		);
	});
}

test(
	"stay-closed installer never signals a slow quitting app and passes an explicit false native bit",
	{ skip: process.platform === "win32" },
	async (t) => {
		const directory = await mkdtemp(join(scratchRoot, "overnight-native-"));
		t.after(() => rm(directory, { force: true, recursive: true }));
		const target = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1000)"],
			{ stdio: "ignore" },
		);
		const closed = once(target, "exit");
		t.after(async () => {
			if (target.exitCode === null && target.signalCode === null) target.kill();
			await closed;
		});
		const logPath = join(directory, "install.log");
		const report = join(directory, "started");
		const statePath = join(directory, "state.plist");
		const fixturePath = join(directory, "shipit-fixture");
		const nativeInput = {
			bundleIdentifier: "org.fixture",
			targetBundlePath: "/unused/Fixture.app",
			updateBundlePath: "/unused/Staged.app",
		};
		const marker = parsePendingInstallMarker(
			JSON.stringify({
				targetVersion: "2.0",
				stayClosed: true,
				watchdogPid: null,
			}),
		);
		assert.equal(marker.stayClosed, true);
		assert.equal(marker.watchdogPid, null);
		assert.equal(
			shipItStatePlist(nativeInput).launchAfterInstallation,
			true,
			"manual keeps its behavior",
		);
		await writeFile(
			statePath,
			JSON.stringify(
				shipItStatePlist({ ...nativeInput, launchAfterInstallation: false }),
			),
		);
		await writeFile(
			fixturePath,
			'#!/bin/sh\n/bin/cat "$2" > "$FIXTURE_REPORT"\n',
			{ mode: 0o700 },
		);
		const launch = (appPid) => {
			const plan = buildInstallerSpawn({
				appPid,
				appExecPath: process.execPath,
				shipItPath: fixturePath,
				label: "fixture.ShipIt",
				statePath,
				logPath,
				allowForcedQuit: false,
				graceSeconds: { first: 0, second: 0 },
			});
			return once(
				spawn("/bin/sh", plan.args, {
					env: { ...plan.env, PATH: "/usr/bin:/bin", FIXTURE_REPORT: report },
					stdio: "ignore",
				}),
				"exit",
			);
		};
		assert.deepEqual(await launch(target.pid), [1, null]);
		assert.equal(target.exitCode, null);
		assert.equal(target.signalCode, null);
		await assert.rejects(readFile(report, "utf8"), { code: "ENOENT" });
		assert.match(
			await readFile(logPath, "utf8"),
			/unattended handoff deferred/,
		);
		target.kill();
		await closed;
		assert.deepEqual(await launch(target.pid), [0, null]);
		assert.equal(
			JSON.parse(await readFile(report, "utf8")).launchAfterInstallation,
			false,
		);
	},
);

const instance = "v".repeat(43);
const fixture = `
	const { Socket } = require('node:net');
	const [mode, id] = process.argv.slice(1);
	const control = new Socket({ fd: 3, readable: true, writable: true });
	const prefix = mode === 'old' ? 'desktop-idle-update-v0' : 'desktop-idle-update-v1';
	const pid = mode === 'wrong-pid' ? process.pid + 1 : process.pid;
	control.write(prefix + ' ' + pid + ' ' + id + '\\n', () => process.stdout.write('hello\\n'));
	control.on('error', () => process.exit(91));
	let calls = 0;
	control.on('data', (data) => {
		if (String(data) !== 'stop ' + id + '\\n') process.exit(92);
		if (mode === 'timeout') return;
		if (mode === 'defer' && calls++ === 0) return control.write('deferred owned-work\\n');
		if (mode === 'no-receipt') return process.exit(0);
		if (mode === 'signal') return process.kill(process.pid, 'SIGTERM');
		const receipt = 'accepted ' + (mode === 'wrong-receipt' ? 'x'.repeat(43) : id);
		if (mode === 'partial') return control.end(receipt, () => process.exit(0));
		if (mode === 'fragment') return control.write(receipt.slice(0, 12), () =>
			setImmediate(() => control.end(receipt.slice(12) + '\\n', () => process.exit(0))));
		control.end(receipt + '\\n', () => process.exit(mode === 'nonzero' ? 93 : 0));
	});`;

for (const [mode, expected] of Object.entries({
	ok: "stopped",
	defer: "stopped",
	fragment: "stopped",
	old: "unavailable",
	"wrong-pid": "unavailable",
	"wrong-receipt": "unavailable",
	"no-receipt": "unavailable",
	partial: "unavailable",
	nonzero: "unavailable",
	signal: "unavailable",
	timeout: "unavailable",
})) {
	test(
		`Node child fd 3: ${mode} → ${expected}`,
		{ skip: process.platform === "win32" },
		async (t) => {
			const child = spawn(process.execPath, ["-e", fixture, mode, instance], {
				env: { PATH: process.env.PATH },
				stdio: ["ignore", "pipe", "pipe", "pipe"],
			});
			const channel = DesktopIdleUpdateChannel.from(child);
			const closed = once(child, "close");
			t.after(async () => {
				if (child.exitCode === null && child.signalCode === null) child.kill();
				await closed;
			});
			assert.ok(channel);
			await once(child.stdout, "data");
			// Separate stdio pipes do not guarantee ordering. A hello that arrives
			// late can defer this tick; allow Node to deliver it before the test.
			if (mode !== "old" && mode !== "wrong-pid") {
				for (let i = 0; i < 10 && !channel.matches(instance); i++)
					await new Promise((resolve) => setImmediate(resolve));
				assert.equal(channel.matches(instance), true);
				assert.equal(channel.matches("x".repeat(43)), false);
			}
			if (mode === "defer")
				assert.equal(await channel.stop(instance, 2000), "deferred");
			assert.equal(
				await channel.stop(instance, mode === "timeout" ? 30 : 2000),
				expected,
			);
			assert.equal(channel.matches(instance), false);
		},
	);
}

test(
	"explicit-Quit gate matrix: a windowless tick without a private backend stages only, then a clean quit consumes it once",
	{ skip: process.platform !== "darwin" },
	async (t) => {
		const { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } =
			await import("node:fs");
		const { pathToFileURL } = await import("node:url");
		const dir = mkdtempSync(join(scratchRoot, "explicit-quit-matrix-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const bundlePath = join(dir, "Local Operator.app");
		mkdirSync(join(bundlePath, "Contents", "MacOS"), { recursive: true });
		const shipItPath = shipItPathInBundle(bundlePath);
		mkdirSync(dirname(shipItPath), { recursive: true });
		writeFileSync(shipItPath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

		// Bundle UpdateService to a temp .mjs file (not a huge data: URL) with
		// minimal Electron stubs to exercise handoffStagedUpdateForExplicitQuit().
		const outFile = join(dir, "update-service-matrix.mjs");
		await build({
			stdin: {
				contents: `
					export { UpdateService } from './src/main/update-service';
					export { autoUpdater } from 'electron-updater';
					export { acquireUpdateOperation, currentUpdateOperation } from './src/main/update-operation';
					export { readPendingInstallMarker, writePendingInstallMarker, clearPendingInstallMarker } from './src/main/update-install';
				`,
				resolveDir: process.cwd(),
			},
			bundle: true,
			format: "esm",
			platform: "node",
			outfile: outFile,
			banner: {
				js: 'import { createRequire as __loCreateRequire } from "node:module"; const require = __loCreateRequire(import.meta.url);',
			},
			plugins: [
				{
					name: "explicit-quit-matrix-stubs",
					setup(b) {
						const stub = (contents) => ({ contents, loader: "js" });
						b.onResolve(
							{
								filter:
									/^(electron|electron-updater|electron-log|electron-store)$/,
							},
							(args) => ({ path: args.path, namespace: "eq-stub" }),
						);
						b.onLoad({ filter: /.*/, namespace: "eq-stub" }, (args) => {
							if (args.path === "electron") {
								return stub(`
									export const app = {
										get isPackaged() { return globalThis.__loEqPackaged ?? true; },
										isInApplicationsFolder: () => globalThis.__loEqInApps ?? true,
										getPath: (name) => globalThis.__loEqPaths[name] ?? globalThis.__loEqPaths.userData,
										getVersion: () => globalThis.__loEqVersion ?? "0.68.6",
										getName: () => "Local Operator",
										getAppPath: () => globalThis.__loEqPaths.userData,
										whenReady: async () => {},
										on: () => app,
										once: () => app,
										removeListener: () => app,
										quit: () => { globalThis.__loEqQuits = (globalThis.__loEqQuits ?? 0) + 1; },
										relaunch: () => {},
										exit: () => {},
										isReady: () => true,
									};
									export const ipcMain = { handle: () => {}, on: () => {}, once: () => {}, removeHandler: () => {}, removeAllListeners: () => {} };
									export class BrowserWindow { static getAllWindows() { return []; } }
									export class Notification { static isSupported() { return false; } show() {} }
									export const autoUpdater = { on: () => autoUpdater, once: () => autoUpdater, removeListener: () => autoUpdater };
									export const dialog = { showMessageBox: async () => ({ response: 0 }) };
									export const shell = { openExternal: async () => {} };
									export const net = { isOnline: () => true };
									export const powerMonitor = {
										on: () => powerMonitor, removeListener: () => powerMonitor,
										getSystemIdleState: () => 'idle', getSystemIdleTime: () => 7200,
									};
								`);
							}
							if (args.path === "electron-updater") {
								return stub(`
									export class CancellationToken { cancel() {} }
									export const autoUpdater = {
										on: () => autoUpdater,
										once: () => autoUpdater,
										removeListener: () => autoUpdater,
										removeAllListeners: () => autoUpdater,
										listeners: () => [],
										checkForUpdates: async () => null,
										downloadUpdate: async () => [],
									};
								`);
							}
							if (args.path === "electron-log") {
								return stub(`
									const make = () => ({
										info: () => {},
										warn: () => {},
										error: () => {},
										debug: () => {},
										transports: { file: { level: "info", resolvePathFn: null }, console: { level: "info" } },
										create: () => make(),
									});
									export default make();
								`);
							}
							return stub("export default class Store { get() {} set() {} }");
						});
					},
				},
			],
		});
		globalThis.__loEqPaths = {
			home: dir,
			userData: dir,
			appData: dir,
			temp: dir,
		};
		const mod = await import(pathToFileURL(outFile).href);
		const prevElectron = Object.getOwnPropertyDescriptor(
			process.versions,
			"electron",
		);
		const setElectron = (v) =>
			Object.defineProperty(process.versions, "electron", {
				value: v,
				configurable: true,
			});
		t.after(() => {
			if (prevElectron)
				Object.defineProperty(process.versions, "electron", prevElectron);
			else Reflect.deleteProperty(process.versions, "electron");
			globalThis.__loEqPaths = undefined;
			globalThis.__loEqPackaged = undefined;
			globalThis.__loEqInApps = undefined;
			globalThis.__loEqVersion = undefined;
			globalThis.__loEqQuits = undefined;
		});

		const makeStaged = (rootName, targetVersion = "0.69.0") => {
			const stagingRoot = join(dir, rootName);
			const stagedAppPath = join(stagingRoot, "Local Operator.app");
			const statePath = join(stagingRoot, "ShipItState.plist");
			mkdirSync(stagedAppPath, { recursive: true });
			writeFileSync(statePath, "{}");
			return {
				targetVersion,
				intent: "stay-closed",
				artifactPath: join(dir, "update.zip"),
				incumbentBundlePath: bundlePath,
				incumbentVersion: "0.68.6",
				handoff: {
					stagingRoot,
					stagedAppPath,
					statePath,
					shipItPath,
					label: "com.localoperator.ui.ShipIt",
					logPath: join(stagingRoot, "shipit.log"),
				},
			};
		};

		const runCase = async (name, mutate) => {
			const caseDir = join(dir, `case-${name}`);
			mkdirSync(caseDir, { recursive: true });
			globalThis.__loEqPaths = {
				home: caseDir,
				userData: caseDir,
				appData: caseDir,
				temp: caseDir,
			};
			globalThis.__loEqPackaged = true;
			globalThis.__loEqInApps = true;
			globalThis.__loEqVersion = "0.68.6";
			globalThis.__loEqQuits = 0;
			setElectron(STAY_CLOSED_SHIPIT_ELECTRON_VERSION);
			const svc = new mod.UpdateService(null, undefined, {
				overnightWindowless: () => true,
				backgroundPrestageInitialDelayMs: 0,
			});
			svc.runningBundleProbe = () => bundlePath;
			svc.runningFromDiskImage = () => null;
			svc.startInstaller = (_handoff, stayClosed) => {
				assert.equal(stayClosed, true);
				return 5151;
			};
			svc.launchWatchdog = () =>
				assert.fail("explicit-Quit must never start a watchdog");
			svc.stagedQuitApp = makeStaged(`stage-${name}`);
			let releaseHeld = null;
			try {
				releaseHeld = (await mutate?.(svc, caseDir)) ?? null;
				const ok = svc.handoffStagedUpdateForExplicitQuit();
				const marker = mod.readPendingInstallMarker(caseDir);
				return {
					ok,
					marker,
					quits: globalThis.__loEqQuits,
					ownsRelaunch: svc.inFlightInstallOwnsRelaunch(),
					secondCall: svc.handoffStagedUpdateForExplicitQuit(),
				};
			} finally {
				releaseHeld?.();
				svc.dispose();
			}
		};

		// A pre-split environment survives for rollback. Only the old tree, not
		// the bundle name it shares with a modern install, can still be in use.
		const legacyHome = join(
			bundlePath,
			"Contents",
			"Resources",
			"python_aarch64",
			"bin",
		);
		const addLegacyVenv = (home) => {
			const venv = join(
				home,
				"Library",
				"Application Support",
				"Local Operator",
				"local-operator-venv",
			);
			mkdirSync(join(venv, "bin"), { recursive: true });
			writeFileSync(join(venv, "pyvenv.cfg"), `home = ${legacyHome}\n`);
			symlinkSync(join(legacyHome, "python3"), join(venv, "bin", "python3"));
		};

		mkdirSync(legacyHome, { recursive: true });
		// Negative controls
		for (const [name, mutate] of [
			["live-legacy-tree", (_s, d) => addLegacyVenv(d)],
			[
				"pref-false",
				(_s, d) => {
					writeOvernightUpdatePreference(d, false);
				},
			],
			[
				"pref-corrupt",
				(_s, d) => {
					writeFileSync(join(d, "automatic-overnight-updates.json"), "{bad");
				},
			],
			[
				"wrong-electron",
				() => {
					setElectron("45.2.0");
				},
			],
			[
				"not-in-apps",
				() => {
					globalThis.__loEqInApps = false;
				},
			],
			[
				"disk-image",
				(s) => {
					s.runningFromDiskImage = () =>
						"/Volumes/Installer/Local Operator.app";
				},
			],
			[
				"unpackaged",
				() => {
					globalThis.__loEqPackaged = false;
				},
			],
			[
				"prestage-in-flight",
				(s) => {
					s.backgroundPrestageInFlight = true;
				},
			],
			[
				"overnight-in-flight",
				(s) => {
					s.overnightInFlight = true;
				},
			],
			[
				"stage-not-idle",
				(s) => {
					s.updateStage = "downloading";
				},
			],
			[
				"watchdog-already-ensured",
				(s) => {
					s.inFlightQuitWatchdogEnsured = true;
				},
			],
			[
				"already-stay-closed",
				(s) => {
					s.overnightStayClosed = true;
				},
			],
			[
				"not-newer",
				(s) => {
					s.stagedQuitApp.targetVersion = "0.68.6";
				},
			],
			[
				"bundle-mismatch",
				(s) => {
					s.stagedQuitApp.incumbentBundlePath = "/Other/Local Operator.app";
				},
			],
			[
				"version-mismatch",
				(s) => {
					s.stagedQuitApp.incumbentVersion = "0.68.5";
				},
			],
			[
				"missing-staged-app",
				(s) => {
					rmSync(s.stagedQuitApp.handoff.stagedAppPath, {
						recursive: true,
						force: true,
					});
				},
			],
			[
				"missing-state",
				(s) => {
					rmSync(s.stagedQuitApp.handoff.statePath, { force: true });
				},
			],
			[
				"pending-marker-exists",
				(_s, d) => {
					mod.writePendingInstallMarker(d, {
						targetVersion: "0.69.0",
						artifactPath: "x",
						startedAt: new Date().toISOString(),
						watchdogPid: null,
						installerPid: 99,
					});
				},
			],
			["lease-busy", () => mod.acquireUpdateOperation("app")],
		]) {
			const res = await runCase(name, mutate);
			assert.equal(res.ok, false, `negative control ${name} must return false`);
			assert.equal(res.quits, 0, `${name} must not call app.quit()`);
		}

		// Happy path (must be last because it keeps the "overnight" lease until exit)
		rmSync(dirname(legacyHome), { recursive: true });
		mkdirSync(
			join(bundlePath, "Contents", "Resources", "python-runtime-seed"),
			{ recursive: true },
		);
		t.mock.timers.enable({
			apis: ["Date"],
			now: new Date(2026, 10, 25, 2).getTime(),
		});
		const previousResources = process.resourcesPath;
		process.resourcesPath = join(bundlePath, "Contents", "Resources");
		t.after(() => {
			process.resourcesPath = previousResources;
		});
		const happy = await runCase("obsolete-legacy-tree", async (svc, home) => {
			addLegacyVenv(home);
			svc.discardStagedQuitApp();
			svc.lastResume = performance.now() - 7_200_000;
			const actions = [];
			svc.backendService = {
				checkIsAutoUpdating: () => false,
				overnightUpdateInstance: () => null,
				setAutoUpdating: (v) => actions.push(["hold", v]),
				stopForOvernightUpdate: async () => actions.push("stop"),
			};
			svc.checkForBackendUpdates = async () => actions.push("backend check");
			svc.getLatestPypiVersion = async () => actions.push("PyPI");
			svc.freeBytesAt = () => 10 * 1024 ** 3;
			// Stub native signing/extraction but keep the real artifact check:
			// the service must verify downloaded bytes against the offered hash.
			svc.readBundleSeal = async () => ({ seal: { kind: "sealed" } });
			svc.inspectStagedSignature = async () => null;
			const artifact = join(home, "update.zip");
			const bytes = Buffer.from("synthetic artifact");
			const sha512 = createHash("sha512").update(bytes).digest("base64");
			const offer = {
				version: "0.69.0",
				files: [{ url: "update.zip", size: bytes.length, sha512 }],
			};
			mod.autoUpdater.checkForUpdates = async () => {
				actions.push("desktop check");
				return {
					isUpdateAvailable: true,
					versionInfo: offer,
					updateInfo: offer,
				};
			};
			mod.autoUpdater.downloadUpdate = async () => {
				actions.push("download");
				writeFileSync(artifact, bytes);
				return [artifact];
			};
			svc.stageInstallerHandoff = async (info, intent, options) => {
				actions.push([intent, options.zipPath]);
				return {
					kind: "staged",
					handoff: makeStaged("from-feed", info.version).handoff,
				};
			};
			writeOvernightUpdatePreference(home, false);
			await svc.checkScheduledUpdates();
			writeOvernightUpdatePreference(home, true);
			const release = mod.acquireUpdateOperation("backend");
			try {
				await svc.checkScheduledUpdates();
			} finally {
				release();
			}
			svc.suspended = true;
			await svc.checkScheduledUpdates();
			svc.suspended = false;
			mod.writePendingInstallMarker(home, {
				targetVersion: offer.version,
				artifactPath: artifact,
				startedAt: new Date().toISOString(),
				watchdogPid: null,
				installerPid: 99,
			});
			await svc.checkScheduledUpdates();
			mod.clearPendingInstallMarker(home);
			assert.deepEqual(
				actions,
				[],
				"disabled, busy, suspended or pending install must not even check",
			);
			await svc.checkScheduledUpdates();
			await svc.backgroundPrestagePromise;
			assert.deepEqual(actions, [
				"desktop check",
				"download",
				["stay-closed", artifact],
			]);
			assert.equal(svc.stagedQuitApp?.targetVersion, offer.version);
			assert.equal(mod.currentUpdateOperation(), null);
			assert.equal(mod.readPendingInstallMarker(home), null);
			assert.equal(globalThis.__loEqQuits, 0);
			svc.stopOvernightChecks();
		});
		assert.equal(
			happy.ok,
			true,
			"an absent interpreter tree cannot be lost in the swap",
		);
		assert.equal(
			happy.secondCall,
			false,
			"single-use: second call returns false",
		);
		assert.equal(happy.quits, 0, "explicit-Quit never calls app.quit()");
		assert.equal(happy.ownsRelaunch, true);
		assert.equal(happy.marker?.stayClosed, true);
		assert.equal(happy.marker?.watchdogPid, null);
		assert.equal(happy.marker?.installerPid, 5151);
		assert.equal(mod.currentUpdateOperation(), "overnight");
	},
);
