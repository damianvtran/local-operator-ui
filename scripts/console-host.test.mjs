/**
 * Contract tests for the console host's main-process core.
 *
 * The shipped TypeScript is bundled in memory with esbuild — the same harness
 * `browser-host.test.mjs` uses — so what runs here is the code that ships, driven
 * against real filesystem state and real loopback HTTP.
 *
 * WHAT THESE TESTS ARE NOT: proof that a terminal works. The pty is a fake and the
 * window is a fake, so nothing here has ever spawned a real shell or photographed a
 * real pane. That is the host proof rig's job (`scripts/console-host-proof.mjs`),
 * and this file exists so a regression in the RULES — the caps, the byte log's
 * offsets, the grid's ownership, the failure taxonomy, the retention modes — is
 * caught without booting an app.
 *
 * The four measured facts these tests pin, each with the reason it is a test rather
 * than a comment:
 *   - the headless emulator parses ASYNCHRONOUSLY, so a read answered without
 *     `whenIdle` is a read one chunk behind (see `src/main/console/emulator.ts`);
 *   - the exec bit on `spawn-helper` is 0644 in the published tarball, so the mode
 *     is asserted and healed rather than assumed;
 *   - a hidden window's first `capturePage` can come back blank, so the capture
 *     retries exactly once;
 *   - the byte log's two numbers (a 4 MiB window under a 16 MiB ceiling) are a
 *     windowed trim, not a per-byte one.
 */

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
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { consoleWiringDrift } from "./console-wiring.mjs";

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/main/console/registry";',
			// The pending local draft's owner: the fence below is spelled with the same
			// constant the pane and main use, not with a literal typed into a test.
			'export * from "./src/shared/console-owner";',
			// Harness-only export for separately leased interop calibration.
			"export const consoleHarnessRequire = require;",
			'export * from "./src/main/console/byte-log";',
			'export * from "./src/main/console/emulator";',
			'export * from "./src/main/console/osc133";',
			'export * from "./src/main/console/keys";',
			'export * from "./src/main/console/host";',
			// The capture paths' own judgement of a frame (Q-6/Q-7): the predicate both
			// paths ask, exported from the module that owns it rather than restated here.
			'export * from "./src/main/console/capture";',
			// The capture document's URL derivation (code review round 1, B1): the dev
			// origin and the built file URL are different shapes, and only one of them
			// is a suffix replacement.
			'export * from "./src/main/console/capture-url";',
			'export * from "./src/main/console/history";',
			'export * from "./src/main/console/protocol";',
			'export * from "./src/main/console/dispatch";',
			'export * from "./src/main/console/pty";',
			'export * from "./src/main/console/ipc";',
			// The entry point itself, for the one thing only it can be asked: that a grid
			// change is BROADCAST to the renderer (§8.2 step 2(c)), which is wiring rather
			// than a rule and lives in `startConsoleHost`.
			'export * from "./src/main/console/index";',
			// The wire, and the record. `rpc.ts` is here so the console methods are
			// driven through the REAL endpoint — the same envelope, the same key check,
			// the same dispatch the app runs — rather than through a direct call into
			// the dispatcher.
			'export * from "./src/main/browser/protocol";',
			'export * from "./src/main/browser/rpc";',
			'export * from "./src/main/browser/state-file";',
			// The error class the refusals must be instances of, so `rpc.ts`'s
			// `instanceof` narrowing is what the tests exercise.
			'export { BrowserHostError } from "./src/main/browser/errors";',
			// The window class as well as the handler registry: the capture view creates its
			// own window, and a test that cannot reach it cannot assert the grid it was
			// sized from (code review round 1, B2).
			'export { BrowserWindow, ipcMain } from "electron";',
		].join("\n"),
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	// YAML's Node build is CommonJS and requires node:process. Match the
	// existing updater harness's real createRequire bridge; a data: import's
	// import.meta.url cannot itself be passed to Node's createRequire.
	banner: {
		js: 'import { createRequire as __consoleCreateRequire } from "node:module"; const require = __consoleCreateRequire(process.cwd() + "/package.json");',
	},
	// Only `console/ipc.ts` reaches Electron as a VALUE (`ipcMain`), and the stub
	// models exactly that plus a handler registry a test can invoke. Everything else
	// in this bundle imports Electron as types, which is erased.
	// Only the native load boundary is faked for the startup rollback cell. The
	// production host/history/registry/IPC run, and ordinary cells keep the real
	// loader behavior. No engine or native PTY is launched by this opt-in seam.
	plugins: [
		{
			name: "console-startup-native-boundary",
			setup(plugin) {
				// Read-only before/after comparison: an isolated receipt may supply
				// the exact frozen host blob without rewriting any worktree source.
				plugin.onLoad({ filter: /console\/host\.ts$/ }, ({ path }) =>
					process.env.CONSOLE_ROOT_BEFORE_SOURCE
						? {
								contents: readFileSync(
									process.env.CONSOLE_ROOT_BEFORE_SOURCE,
									"utf8",
								),
								loader: "ts",
								resolveDir: dirname(path),
							}
						: undefined,
				);
				plugin.onLoad({ filter: /console\/pty\.ts$/ }, ({ path }) => ({
					contents: `${readFileSync(path, "utf8").replace(
						"export function loadNodePty(",
						"function loadRealNodePty(",
					)}
export function loadNodePty() {
 if (globalThis.__consoleRootFakeNative) return { ok: true, module: {}, helper: { healed: false } };
 return loadRealNodePty();
}
`,
					loader: "ts",
				}));
				// Observe a genuine production xterm acquisition, not a replacement
				// emulator. Faults below happen only AFTER that resource exists.
				plugin.onLoad({ filter: /console\/emulator\.ts$/ }, ({ path }) => ({
					contents: `${readFileSync(path, "utf8").replace(
						"export function createXtermEmulator(",
						"function createRealXtermEmulator(",
					)}
export function createXtermEmulator(options: Parameters<typeof createRealXtermEmulator>[0]) {
 // Reject before acquisition: throwing from the observer after acquisition
 // would manufacture a hidden test-only leak rather than exercise the caller.
 if (globalThis.__consoleAllocationEmulatorFailure) throw new Error("labelled emulator construction failure");
 const emulator = createRealXtermEmulator(options);
 globalThis.__consoleRootObserveEmulator?.(emulator);
 return emulator;
}
`,
					loader: "ts",
				}));
			},
		},
	],
	alias: {
		electron: join(process.cwd(), "scripts/browser-electron-stub.ts"),
	},
});
// Same sourceURL pattern as onboarding-i18n-contract.test.mjs: change frame
// display only, not the executed code, error type, function or line positions.
const compiledSource = `${bundle.outputFiles[0].text}\n//# sourceURL=console-host.test.bundle.mjs\n`;
const moduleUrl = `data:text/javascript;base64,${Buffer.from(compiledSource).toString("base64")}`;
let mod;
try {
	mod = await import(moduleUrl);
} catch (error) {
	// Initialization errors can still mention the native URL before sourceURL
	// takes effect. Preserve and rethrow the actual error, not a success stub;
	// replace only this exact payload, retaining frame/function/line suffixes.
	if (error instanceof Error) {
		error.message = error.message.replaceAll(
			moduleUrl,
			"console-host.test.bundle.mjs",
		);
		if (typeof error.stack === "string")
			error.stack = error.stack.replaceAll(
				moduleUrl,
				"console-host.test.bundle.mjs",
			);
	}
	throw error;
}
const {
	ConsoleRegistry,
	MAX_AGENT_SURFACES_PER_SESSION,
	MAX_SURFACES_PER_APP,
	SURFACE_PREFIX,
	parseSurface,
	redactSurface,
	ByteLog,
	RETAIN_BYTES,
	CEILING_BYTES,
	createXtermEmulator,
	Osc133Scanner,
	NAMED_KEYS,
	encodeNamedKey,
	ConsoleHost,
	clampGrid,
	surfaceEnvironment,
	defaultShell,
	resolveCwd,
	wrapBracketedPaste,
	cropToWindow,
	DEFAULT_COLS,
	DEFAULT_ROWS,
	MIN_COLS,
	MAX_COLS,
	hasTerminalContent,
	ConsoleCaptureView,
	BrowserWindow,
	consoleCaptureUrlFor,
	LIVE_PENDING_MAX_BYTES,
	MAX_INPUT_BYTES,
	CLOSE_GRACE_MS,
	QUIT_SIGNAL_GRACE_MS,
	QUIT_EXIT_CAPTURE_MS,
	ConsoleHistory,
	fileStem,
	historyRoot,
	logPath,
	sidecarPath,
	HISTORY_FILE_MODE,
	HISTORY_DIR_MODE,
	HISTORY_ROTATE_BYTES,
	PERSIST_FLUSH_MS,
	PERSIST_FLUSH_BYTES,
	broadcastConsoleState,
	CONSOLE_METHODS,
	CONSOLE_ERROR_CODES,
	DRAFT_CONSOLE_OWNER,
	CONSOLE_COMMAND_TIMEOUTS_S,
	dispatchConsole,
	isConsoleDispatchMethod,
	METHODS,
	ERROR_CODES,
	PROTO_VERSION,
	COMMAND_TIMEOUTS_S,
	startRpcServer,
	RPC_PATH,
	KEY_HEADER,
	BrowserStateWriter,
	stateFilePath,
	BrowserHostError,
	registerConsoleIpc,
	unregisterConsoleIpc,
	startConsoleHost,
	CONSOLE_REQUIRED_OPTIONS,
	CONSOLE_DEFAULTED_OPTIONS,
	CONSOLE_IPC_CHANNELS,
	CONSOLE_PUSH_CHANNELS,
	ensureSpawnHelperExecutable,
	forksSpawnHelper,
	helperStatus,
	nativeDirs,
	unpackedPath,
	ipcMain,
} = mod;

const scratchDirs = [];
function scratch(prefix = "console-host-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
}

/** An isolated config root, so nothing here can reach the operator's own. */
function isolatedEnv(configDir, extra = {}) {
	return { ...shadowEnv(), LOCAL_OPERATOR_CONFIG_DIR: configDir, ...extra };
}

/** A stand-in for the process environment, with the two markers whose STRIPPING is
 * under test present and obviously not the app's own. */
function shadowEnv() {
	return {
		PATH: "/usr/bin:/bin",
		SHELL: "/bin/zsh",
		HOME: "/tmp/not-the-real-home",
		CMUX_WORKSPACE_ID: "workspace-that-must-not-cross",
		CMUX_SURFACE_ID: "surface-that-must-not-cross",
		LOP_SESSION_ID: "session-that-must-not-cross",
		TERM: "dumb",
	};
}

/**
 * A fake pty with the pty seam's shape.
 *
 * It records what it was asked to do and can be driven to emit, which is what makes
 * the host's rules testable without a shell: the order of the log, the record and
 * the subscribers is a property of `consume`, and a real process would only make
 * the same assertions slower and less deterministic.
 */
class FakePty {
	constructor(options) {
		this.options = options;
		this.pid = 4242 + FakePty.counted++;
		this.dataListeners = [];
		this.exitListeners = [];
		this.written = [];
		this.resizes = [];
		this.signals = [];
		/** Set by `kill` so a test can see the escalation path. */
		this.killed = false;
	}

	static counted = 0;

	onData(listener) {
		this.dataListeners.push(listener);
	}

	onExit(listener) {
		this.exitListeners.push(listener);
	}

	write(data) {
		this.written.push(data);
	}

	resize(cols, rows) {
		this.resizes.push({ cols, rows });
	}

	kill(signal = "SIGTERM") {
		this.signals.push(signal);
	}

	/** The pty emitted these bytes. */
	emit(text) {
		for (const listener of this.dataListeners) listener(text);
	}

	/** The process ended, optionally by a signal (node-pty's shape). */
	exit(code, signal) {
		for (const listener of this.exitListeners)
			listener({ exitCode: code, signal });
	}
}

/**
 * What the pty was asked to write, as text.
 *
 * The seam hands over BYTES for anything that arrived as bytes (a UTF-8 decode
 * followed by node-pty's own UTF-8 encode cannot round-trip every payload), so an
 * assertion about what a program receives decodes what was written rather than
 * comparing a string the seam no longer carries. A string entry is the create-time
 * `input`, which node-pty encodes itself.
 */
function writtenText(pty) {
	return pty.written.map((entry) =>
		typeof entry === "string" ? entry : Buffer.from(entry).toString("utf8"),
	);
}

function makeHost({
	env = shadowEnv(),
	history = null,
	now,
	spawn,
	policy,
	nativeCapacity,
	onExit,
} = {}) {
	const registry = new ConsoleRegistry({ policy });
	const spawned = [];
	const host = new ConsoleHost(registry, {
		nativeCapacity,
		window: () => null,
		log: () => {},
		history,
		env,
		now,
		onExit,
		spawn: (options) => {
			const pty = spawn ? spawn(options) : new FakePty(options);
			spawned.push({ pty, options });
			return pty;
		},
	});
	return { host, registry, spawned };
}

const ticks = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

before(() => {
	// Nothing global to set up: every test makes its own trees. The hook exists so
	// the file's teardown has a counterpart and a future fixture has one place to go.
	assert.ok(CONSOLE_METHODS.length > 0);
});

after(() => {
	for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ registry */

// Regression discriminator: exit changes process admission, not durable surface
// identity. Retained completion must not prevent a different owner starting work.
test("console harness Node builtin interop retains genuine failure semantics", () => {
	assert.equal(mod.consoleHarnessRequire("node:process"), process);
	assert.throws(
		() => mod.consoleHarnessRequire("node:__console_harness_missing_builtin__"),
		(error) =>
			error instanceof Error && error.code === "ERR_UNKNOWN_BUILTIN_MODULE",
	);
});

test("retained exits do not consume live capacity for the 33rd surface", () => {
	const { host, spawned } = makeHost();
	try {
		for (let index = 0; index < 32; index++) {
			host.create({
				sessionId: `exit-owner-${index}`,
				origin: "agent",
				retain: true,
			});
			spawned[index].pty.exit(0);
		}
		assert.equal(host.list().length, 32);
		const next = host.create({ sessionId: "next-owner", origin: "agent" });
		assert.ok(next.surface.startsWith("con:"));
	} finally {
		host.dispose(false);
	}
});

test("console modeled capacity admits 48 default grids and refuses budget overflow without spawning", () => {
	const { host, spawned } = makeHost();
	try {
		for (let index = 0; index < 48; index++)
			host.create({ sessionId: `user-${index}`, origin: "user" });
		assert.equal(spawned.length, 48);
		const sample = host.resources();
		assert.equal(sample.resources.ptys, 48);
		assert.equal(sample.resources.emulator_cells, 48 * 100 * 5030);
		assert.ok(
			sample.resources.modeled_managed_bytes <
				sample.resource_caps.modeled_managed_bytes,
		);
		assert.equal(sample.resources.fd_available, null);
		for (let index = 48; index < 64; index++) {
			try {
				host.create({ sessionId: `user-${index}`, origin: "user" });
			} catch (error) {
				assert.equal(error.code, "tab_limit");
				assert.equal(error.data.scope, "resources");
				assert.equal(host.resources().resources.ptys, spawned.length);
				const expected = Math.floor(
					(768 * 1048576 - 64 * 1048576) / (4 * 1048576 + 100 * 5030 * 16),
				);
				assert.equal(spawned.length, expected);
				assert.ok(spawned.length > 48 && spawned.length < 64);
				return;
			}
		}
		assert.fail("resource guard failed to reject oversized fleet");
	} finally {
		host.dispose(false);
	}
});

// These acceptance cases are intentionally unproven until separately admitted.
// Fill through the production allocator rather than choosing a convenient fake
// budget/count; one finite emitter or one pinned replay distinguishes the user
// resource carve-out from a mere slot reservation without a fleet-sized flood.
function fillReservedAgentShare(host) {
	const base = host.resources().resources.modeled_managed_bytes;
	const agents = [];
	let unitBytes = null;
	let refusal = null;
	for (let index = 0; index < host.registry.policy.maxLive; index++) {
		try {
			agents.push(
				host.create({
					sessionId: `reserved-agent-${index}`,
					origin: "agent",
					retain: true,
				}),
			);
			if (unitBytes === null)
				unitBytes = host.resources().resources.modeled_managed_bytes - base;
		} catch (error) {
			if (error.code !== "tab_limit") throw error;
			refusal = error;
			break;
		}
	}
	assert.ok(agents.length > 0 && unitBytes > 0);
	assert.equal(
		refusal?.data.scope,
		"resources",
		"default agent share must stop at the actual prospective resource gate",
	);
	const reserved = host.registry.policy.userReserved;
	const sample = host.resources();
	assert.ok(
		sample.resources.modeled_managed_bytes + reserved * unitBytes <=
			sample.resource_caps.modeled_managed_bytes,
	);
	return { agents, reserved, unitBytes };
}

function createPromisedUsers(host, reserved) {
	const created = [];
	let refusal = null;
	for (let index = 0; index < reserved; index++) {
		try {
			created.push(
				host.create({
					sessionId: `reserved-user-${index}`,
					origin: "user",
					retain: true,
				}),
			);
		} catch (error) {
			if (error.code !== "tab_limit") throw error;
			refusal = error;
			break;
		}
	}
	return { created, refusal };
}

const retainedDigest = (path) =>
	createHash("sha256").update(readFileSync(path)).digest("hex");

function assertPromisedUsers(host, reserved, result) {
	assert.equal(
		result.created.length,
		reserved,
		JSON.stringify({
			contract: "user resource reservation",
			promised: reserved,
			admitted: result.created.length,
			refusal: result.refusal && {
				code: result.refusal.code,
				scope: result.refusal.data?.scope,
			},
			modeled_bytes: host.resources().resources.modeled_managed_bytes,
			modeled_ceiling: host.resources().resource_caps.modeled_managed_bytes,
		}),
	);
}

test("console reserved user resources survive one finite retained agent emitter", async () => {
	const root = historyRoot(scratch());
	const history = new ConsoleHistory(root);
	const { host, registry, spawned } = makeHost({ history });
	try {
		const { agents, reserved, unitBytes } = fillReservedAgentShare(host);
		const sample = host.resources();
		const slack =
			sample.resource_caps.modeled_managed_bytes -
			sample.resources.modeled_managed_bytes -
			reserved * unitBytes;
		assert.ok(
			slack >= 0 && slack < RETAIN_BYTES,
			"precondition: one bounded log increment must discriminate the current reservation contract",
		);
		const emitter = agents[0];
		const payload = "N".repeat(2 * RETAIN_BYTES);
		assert.ok(
			Buffer.byteLength(payload) <= 8 * 1048576,
			"one finite emitter only; no multi-agent flood",
		);
		// A real human may observe this existing terminal; that does not authorize
		// its child output to spend other vacant user credits.
		host.subscribe(
			emitter.surface,
			0,
			{ data: () => {}, exit: () => {} },
			"user",
		);
		spawned[0].pty.emit(payload);
		await registry.require(emitter.surface).runtime.emulator.whenIdle();
		assert.ok(host.status(emitter.surface).dropped_grid_bytes > 0);
		assert.ok(host.status(emitter.surface).dropped_live_bytes > 0);
		host.flush(emitter.surface);
		const path = logPath(root, "reserved-agent-0", emitter.surface);
		const expected = createHash("sha256").update(payload).digest("hex");
		assert.equal(statSync(path).size, Buffer.byteLength(payload));
		assert.equal(
			retainedDigest(path),
			expected,
			"all emitted bytes reach real retained history",
		);
		const users = createPromisedUsers(host, reserved);
		// Check side effects before reporting admission failure. RAM replay may
		// legitimately trim; deleting/rotating these sub-ceiling disk bytes may not.
		assert.equal(retainedDigest(path), expected);
		assert.ok(spawned.every(({ pty }) => pty.signals.length === 0));
		assertPromisedUsers(host, reserved, users);
	} finally {
		host.dispose(false);
	}
});

test("console reserved user resources survive protected agent cold-history pressure", async () => {
	const root = historyRoot(scratch());
	const history = new ConsoleHistory(root);
	const { host, registry, spawned } = makeHost({ history });
	const observer = globalThis.__consoleRootObserveEmulator;
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	let reading = null;
	try {
		const owner = "reserved-cold-agent";
		const archived = host.create({
			sessionId: owner,
			origin: "agent",
			retain: true,
		});
		const initial = registry.require(archived.surface).runtime;
		spawned[0].pty.emit("retained cold agent\r\n");
		await initial.emulator.whenIdle();
		spawned[0].pty.exit(0);
		await initial.emulator.whenIdle();
		assert.equal(
			registry.require(archived.surface).runtime,
			null,
			"real completed history must actually be cold",
		);
		const path = logPath(root, owner, archived.surface);
		const expected = retainedDigest(path);
		const { reserved } = fillReservedAgentShare(host);
		let captured = null;
		globalThis.__consoleRootObserveEmulator = (emulator) => {
			captured = emulator;
			const idle = emulator.whenIdle.bind(emulator);
			emulator.whenIdle = async () => {
				await idle();
				await gate;
			};
		};
		// This is the agent dispatch path, never a user-origin flag for replay.
		// Hold the genuine read pin, not a fabricated activeReaders counter.
		reading = dispatchConsole(host, "console_read", {
			session_id: owner,
			surface: archived.surface,
			mode: "viewport",
		}).then(
			(result) => ({ result }),
			(error) => ({ error }),
		);
		globalThis.__consoleRootObserveEmulator = observer;
		const pinned = registry.require(archived.surface).runtime;
		if (!pinned) {
			const outcome = await reading;
			assert.equal(outcome.error?.code, "tab_limit");
			assert.equal(
				outcome.error?.data.scope,
				"resources",
				"safe pre-acquisition refusal is permitted",
			);
			assert.equal(captured, null);
		} else {
			assert.ok(pinned.activeReaders > 0 && captured === pinned.emulator);
		}
		const users = createPromisedUsers(host, reserved);
		if (pinned)
			assert.equal(
				registry.require(archived.surface).runtime,
				pinned,
				"a held reader cannot be evicted to manufacture user capacity",
			);
		assert.equal(retainedDigest(path), expected);
		assert.ok(spawned.every(({ pty }) => pty.signals.length === 0));
		assertPromisedUsers(host, reserved, users);
		release();
		const outcome = await reading;
		if (pinned) assert.ok(outcome.result?.text.includes("retained cold agent"));
	} finally {
		globalThis.__consoleRootObserveEmulator = observer;
		release();
		if (reading) await reading;
		host.dispose(false);
	}
});

test("console reservation caller context cannot be promoted by RPC JSON but trusted IPC may spend actual user credit", async () => {
	const root = historyRoot(scratch());
	const { host, registry, spawned } = makeHost({
		history: new ConsoleHistory(root),
	});
	const frame = { url: "http://localhost/index.html" };
	const window_ = {
		isDestroyed: () => false,
		webContents: { mainFrame: frame, send: () => {} },
	};
	try {
		const cold = host.create({
			sessionId: "caller-cold",
			origin: "agent",
			retain: true,
		});
		// Creation is provenance, not evidence that anyone typed into the PTY.
		const initialActor = host
			.list()
			.find((entry) => entry.surface === cold.surface).last_actor;
		const runtime = registry.require(cold.surface).runtime;
		spawned[0].pty.emit("caller credit\r\n");
		await runtime.emulator.whenIdle();
		spawned[0].pty.exit(0);
		await runtime.emulator.whenIdle();
		fillReservedAgentShare(host);
		await assert.rejects(
			() =>
				dispatchConsole(host, "console_read", {
					session_id: "caller-cold",
					surface: cold.surface,
					mode: "viewport",
					actor: "user",
					origin: "user",
				}),
			(error) => error.code === "tab_limit" && error.data.scope === "resources",
		);
		assert.equal(registry.require(cold.surface).runtime, null);
		registerConsoleIpc({
			window: () => window_,
			expectedUrl: frame.url,
			host: () => host,
			log: () => {},
		});
		const replay = await ipcMain.handlers.get("console-subscribe")(
			{ sender: window_.webContents, senderFrame: frame },
			cold.surface,
			0,
		);
		assert.ok(replay);
		await registry.require(cold.surface).runtime.emulator.whenIdle();
		assert.equal(
			host.list().find((entry) => entry.surface === cold.surface).last_actor,
			initialActor,
			"read attribution is not input attribution",
		);
		const credits = host.resources().resources;
		assert.ok(
			credits.user_remaining_modeled_units < credits.user_reserved_vacant,
			"actual authorized human replay consumed credit; never promise unconditional admission",
		);
		assert.ok(spawned.every(({ pty }) => pty.signals.length === 0));
	} finally {
		unregisterConsoleIpc();
		host.dispose(false);
	}
});

test("console reservation caller context fences agent resize while trusted renderer measurements remain authorized", () => {
	const { host, registry, spawned } = makeHost();
	try {
		const { agents } = fillReservedAgentShare(host);
		const target = agents[0];
		// Geometry changes must preserve attribution, including its initial null.
		const initialActor = host
			.list()
			.find((entry) => entry.surface === target.surface).last_actor;
		assert.throws(
			() => host.resize(target.surface, target.cols * 2, target.rows),
			(error) => error.code === "tab_limit" && error.data.scope === "resources",
		);
		assert.equal(registry.require(target.surface).record.cols, target.cols);
		host.setDisplayed(target.surface);
		host.setContentRect(target.surface, {
			visible: true,
			contentRect: { x: 0, y: 0, width: target.cols * 2, height: target.rows },
			cellWidth: 1,
			cellHeight: 1,
		});
		assert.equal(registry.require(target.surface).record.cols, target.cols * 2);
		assert.equal(
			host.list().find((entry) => entry.surface === target.surface).last_actor,
			initialActor,
		);
		assert.ok(spawned.every(({ pty }) => pty.signals.length === 0));
	} finally {
		host.dispose(false);
	}
});

test("console owner cleanup preserves running and secure work", async () => {
	const { host, spawned } = makeHost();
	try {
		const running = host.create({ sessionId: "owner", origin: "agent" });
		const done = host.create({ sessionId: "owner", origin: "agent" });
		spawned[1].pty.exit(0);
		const secure = host.create({ sessionId: "owner", origin: "agent" });
		host.setSecure(secure.surface, true);
		spawned[2].pty.exit(0);
		assert.deepEqual(await host.cleanupOwner("other"), {
			released: 0,
			protected: 0,
			running: 0,
		});
		assert.deepEqual(await host.cleanupOwner("owner"), {
			released: 1,
			protected: 1,
			running: 1,
		});
		assert.equal(host.status(running.surface).running, true);
		assert.equal(host.status(secure.surface).secure, true);
		assert.throws(
			() => host.status(done.surface),
			(error) => error.code === "surface_unavailable",
		);
	} finally {
		host.dispose(false);
	}
});

test("console sticky user adoption survives later agent input and exit acknowledgement", async (context) => {
	context.mock.timers.enable({ apis: ["setTimeout"] });
	const { host, spawned } = makeHost();
	try {
		const created = host.create({
			sessionId: "adopted-owner",
			origin: "agent",
			retain: false,
		});
		await host.input(created.surface, { text: "user input" }, "user");
		await host.input(created.surface, { text: "agent input" }, "agent");
		assert.equal(
			host.list()[0].last_actor,
			"agent",
			"attribution must still reflect the latest actor",
		);
		spawned[0].pty.exit(0);
		host.acknowledgeExit(created.surface);
		context.mock.timers.tick(30_001);
		await Promise.resolve();
		assert.equal(
			host.status(created.surface).running,
			false,
			"acknowledgement must not discard an adopted surface",
		);
		assert.deepEqual(await host.cleanupOwner("adopted-owner"), {
			released: 0,
			protected: 1,
			running: 0,
		});
		assert.equal(host.list().length, 1);
	} finally {
		host.dispose(false);
	}
});

for (const exitsDuringRead of [true, false]) {
	test(`console reader drain ${exitsDuringRead ? "dehydrates the overlapping exit" : "preserves live work"}`, async () => {
		const history = new ConsoleHistory(historyRoot(scratch()));
		const { host, registry, spawned } = makeHost({ history });
		try {
			const created = host.create({
				sessionId: "reader-owner",
				origin: "agent",
				retain: true,
			});
			spawned[0].pty.emit("final reader output\r\n");
			const runtime = registry.require(created.surface).runtime;
			await runtime.emulator.whenIdle();
			host.flush(created.surface);
			const before = history.load("reader-owner", created.surface).bytes;
			let release;
			const held = new Promise((resolve) => {
				release = resolve;
			});
			const originalIdle = runtime.emulator.whenIdle;
			// This seam holds an actual host read. Registering the exit observer
			// second makes its first demotion see the active reader, deterministically.
			runtime.emulator.whenIdle = () => held;
			const reading = host.read(created.surface, "viewport");
			assert.equal(runtime.activeReaders, 1);
			if (exitsDuringRead) spawned[0].pty.exit(0);
			assert.equal(registry.require(created.surface).runtime, runtime);
			release();
			assert.match((await reading).text, /final reader output/);
			runtime.emulator.whenIdle = originalIdle;
			assert.equal(runtime.activeReaders, 0);
			assert.equal(host.status(created.surface).running, !exitsDuringRead);
			if (exitsDuringRead) {
				assert.equal(
					registry.require(created.surface).runtime,
					null,
					"last-reader drain must retry the blocked exit demotion",
				);
				assert.deepEqual(
					history.load("reader-owner", created.surface).bytes,
					before,
				);
				assert.match(
					(await host.read(created.surface, "viewport")).text,
					/final reader output/,
				);
				assert.equal(
					registry.require(created.surface).runtime.archivedReplay,
					true,
				);
				await host.read(created.surface, "viewport");
				assert.notEqual(
					registry.require(created.surface).runtime,
					null,
					"a hydrated LRU entry is not demoted after every read",
				);
			} else {
				assert.equal(
					registry.require(created.surface).runtime,
					runtime,
					"read completion alone must never dispose live work",
				);
			}
		} finally {
			host.dispose(false);
		}
	});
}

for (const fault of [
	"env",
	"spawn",
	"emulator",
	"attach-before",
	"attach-after",
]) {
	test(`console failed allocation ${fault} releases only its reservation and owned resources`, () => {
		let armed = false;
		const ptys = [];
		const disposals = [];
		const oldObserver = globalThis.__consoleRootObserveEmulator;
		const oldFailure = globalThis.__consoleAllocationEmulatorFailure;
		const { host, registry } = makeHost({
			policy: { max_live: 32, max_owner: 1, user_reserved: 4 },
			spawn: (options) => {
				if (armed && fault === "spawn")
					throw new Error("labelled spawn failure");
				const pty = new FakePty(options);
				ptys.push(pty);
				return pty;
			},
		});
		try {
			const existing = host.create({
				sessionId: "protected-existing",
				origin: "user",
				retain: true,
			});
			const existingRuntime = registry.require(existing.surface).runtime;
			const removed = [];
			const remove = registry.remove.bind(registry);
			registry.remove = (surface) => {
				removed.push(surface);
				return remove(surface);
			};
			const attach = registry.attach.bind(registry);
			registry.attach = (surface, runtime) => {
				if (armed && fault === "attach-before")
					throw new Error("labelled attach before binding");
				attach(surface, runtime);
				if (armed && fault === "attach-after")
					throw new Error("labelled attach after binding");
			};
			globalThis.__consoleRootObserveEmulator = (emulator) => {
				const counter = { calls: 0 };
				disposals.push(counter);
				const release = emulator.dispose.bind(emulator);
				emulator.dispose = () => {
					counter.calls++;
					release();
				};
			};
			globalThis.__consoleAllocationEmulatorFailure = fault === "emulator";
			const env = {};
			if (fault === "env")
				Object.defineProperty(env, "SYNTHETIC", {
					enumerable: true,
					get() {
						throw new Error("labelled environment failure");
					},
				});
			armed = true;
			assert.throws(
				() => host.create({ sessionId: "failed-owner", origin: "agent", env }),
				/labelled/,
			);
			assert.equal(
				removed.length,
				1,
				"one failed reservation removal even after attach",
			);
			assert.equal(registry.count(), 1);
			assert.equal(registry.require(existing.surface).runtime, existingRuntime);
			assert.deepEqual(ptys[0].signals, [], "never signal another allocation");
			const acquiredPty = !["env", "spawn"].includes(fault);
			assert.equal(ptys.length, acquiredPty ? 2 : 1);
			if (acquiredPty) assert.deepEqual(ptys[1].signals, ["SIGKILL"]);
			assert.equal(disposals.length, fault.startsWith("attach") ? 1 : 0);
			assert.ok(disposals.every((counter) => counter.calls === 1));
			assert.equal(host.resources().resources.pending_allocations, 0);
			armed = false;
			globalThis.__consoleAllocationEmulatorFailure = false;
			const next = host.create({ sessionId: "failed-owner", origin: "agent" });
			assert.equal(
				host.status(next.surface).running,
				true,
				"the owner's single live reservation was released",
			);
			host.dispose(false);
			if (acquiredPty)
				assert.deepEqual(
					ptys[1].signals,
					["SIGKILL"],
					"successful rollback never signals twice at host teardown",
				);
		} finally {
			globalThis.__consoleAllocationEmulatorFailure = oldFailure;
			globalThis.__consoleRootObserveEmulator = oldObserver;
			host.dispose(false);
		}
	});
}

test("console parser pending bytes drain all readers and dispose safely", async () => {
	const emulator = createXtermEmulator({
		cols: 80,
		rows: 24,
		scrollback: 5000,
	});
	try {
		const bytes = Buffer.from("parser drain\r\n");
		emulator.write(bytes);
		assert.equal(emulator.pendingBytes, bytes.length);
		await Promise.all([emulator.whenIdle(), emulator.whenIdle()]);
		assert.equal(emulator.pendingBytes, 0);
		assert.match(emulator.text("viewport"), /parser drain/);
	} finally {
		emulator.dispose();
	}
});

test("console known native FD and PTY headroom refuse before spawn, never inferred when unknown", () => {
	for (const nativeCapacity of [
		() => ({ fdLimit: 160, fdUsed: 40, ptyMax: null, ptyAvailable: null }),
		() => ({ fdLimit: null, fdUsed: null, ptyMax: 128, ptyAvailable: 64 }),
	]) {
		const { host, registry, spawned } = makeHost({ nativeCapacity });
		try {
			assert.throws(
				() => host.create({ sessionId: "native-headroom", origin: "user" }),
				(error) =>
					error.code === "tab_limit" && error.data.scope === "resources",
			);
			assert.equal(spawned.length, 0);
			assert.equal(registry.count(), 0);
		} finally {
			host.dispose(false);
		}
	}
});

test("console claimed-owner mismatch is refused before every surface operation", async () => {
	const { host } = makeHost();
	try {
		const created = host.create({
			sessionId: "synthetic-owner",
			origin: "agent",
		});
		for (const method of [
			"console_status",
			"console_read",
			"console_screenshot",
			"console_input",
			"console_keys",
			"console_resize",
			"console_secure",
			"console_close",
		]) {
			await assert.rejects(
				dispatchConsole(host, method, {
					surface: created.surface,
					session_id: "synthetic-other",
				}),
				(error) => error.code === "surface_not_owned",
			);
		}
		assert.equal(host.status(created.surface).running, true);
		// SID is a claimed scope under a trusted host key, not new authentication.
		assert.equal(
			(
				await dispatchConsole(host, "console_status", {
					surface: created.surface,
				})
			).running,
			true,
		);
	} finally {
		host.dispose(false);
	}
});

test("console oversized log chunks respect the hard byte ceiling", () => {
	const log = new ByteLog({ retainBytes: 4, ceilingBytes: 16 });
	log.append(Buffer.alloc(32, 65));
	assert.equal(log.retainedBytes, 16);
	assert.equal(log.endOffset, 32);
	assert.equal(log.startOffset, 16);
	assert.equal(log.truncated, true);
});

test("a surface handle names its host, and parses back to its slot", () => {
	const registry = new ConsoleRegistry();
	const entry = registry.create({
		sessionId: "session-1",
		origin: "agent",
		command: "zsh",
		argvTail: "",
		cwd: "/tmp",
		cols: 100,
		rows: 30,
		retain: false,
		sizing: "auto",
	});
	const handle = entry.record.surface;
	assert.match(handle, /^con:\d+:[A-Za-z0-9_-]+$/);
	const parsed = parseSurface(handle);
	assert.equal(parsed.slot, 1);
	assert.equal(`${SURFACE_PREFIX}:${parsed.slot}:${parsed.nonce}`, handle);
	// A handle that is not in the grammar is not a handle, and a redacted one never
	// reveals the whole nonce.
	assert.equal(parseSurface("ui:1:abc"), null);
	assert.equal(parseSurface("con:1"), null);
	const redacted = redactSurface(handle);
	assert.ok(redacted.endsWith("…"));
	assert.ok(!redacted.includes(parsed.nonce));
});

test("the agent cap is per session, and the app cap is app-wide", () => {
	const registry = new ConsoleRegistry();
	const create = (sessionId, origin) =>
		registry.create({
			sessionId,
			origin,
			command: "zsh",
			argvTail: "",
			cwd: "/tmp",
			cols: 100,
			rows: 30,
			retain: false,
			sizing: "auto",
		});
	for (let index = 0; index < MAX_AGENT_SURFACES_PER_SESSION; index += 1) {
		create("session-1", "agent");
	}
	assert.throws(
		() => create("session-1", "agent"),
		(error) =>
			error instanceof BrowserHostError &&
			error.code === "tab_limit" &&
			error.data.scope === "session" &&
			error.data.limit === MAX_AGENT_SURFACES_PER_SESSION,
	);
	// The same session may still hold a USER surface: the cap is about what an agent
	// fleet can open, which is the browser's own reasoning for its number.
	create("session-1", "user");
	assert.equal(
		registry.agentCount("session-1"),
		MAX_AGENT_SURFACES_PER_SESSION,
	);

	const other = new ConsoleRegistry();
	for (let index = 0; index < MAX_SURFACES_PER_APP; index += 1) {
		other.create({
			sessionId: `session-${index}`,
			origin: "user",
			command: "zsh",
			argvTail: "",
			cwd: "/tmp",
			cols: 100,
			rows: 30,
			retain: false,
			sizing: "auto",
		});
	}
	assert.throws(
		() =>
			other.create({
				sessionId: "session-late",
				origin: "user",
				command: "zsh",
				argvTail: "",
				cwd: "/tmp",
				cols: 100,
				rows: 30,
				retain: false,
				sizing: "auto",
			}),
		(error) =>
			error instanceof BrowserHostError &&
			error.code === "tab_limit" &&
			error.data.scope === "app" &&
			error.data.limit === MAX_SURFACES_PER_APP,
	);
});

test("an unknown handle is refused with the count, and another session's is not owned", () => {
	const registry = new ConsoleRegistry();
	const entry = registry.create({
		sessionId: "session-1",
		origin: "user",
		command: "zsh",
		argvTail: "",
		cwd: "/tmp",
		cols: 100,
		rows: 30,
		retain: false,
		sizing: "auto",
	});
	assert.throws(
		() => registry.require("con:99:missing"),
		(error) => error.code === "surface_unavailable" && error.data.count === 1,
	);
	assert.throws(
		() => registry.requireOwned(entry.record.surface, "session-2"),
		(error) => error.code === "surface_not_owned",
	);
	assert.equal(
		registry.requireOwned(entry.record.surface, "session-1").record.sessionId,
		"session-1",
	);
	// `find` answers null rather than raising, which is what the asynchronous paths
	// need: a pty's data can arrive after its surface was closed.
	assert.equal(registry.find("con:99:missing"), null);
	assert.equal(registry.remove("con:99:missing"), null);
});

/* ------------------------------------------------------------------ byte log */

test("the byte log keeps absolute offsets, and says when a read is short", () => {
	const log = new ByteLog({ retainBytes: 8, ceilingBytes: 16 });
	const bytes = (text) => new TextEncoder().encode(text);
	log.append(bytes("0123456789"));
	assert.equal(log.startOffset, 0);
	assert.equal(log.endOffset, 10);
	assert.equal(log.truncated, false);
	assert.equal(new TextDecoder().decode(log.read(0).bytes), "0123456789");

	log.append(bytes("abcdefghij"));
	// The window is 8 and the ceiling 16: appending 10 more crossed the ceiling, so
	// the trim dropped the oldest CHUNK (10 bytes) rather than shaving to exactly 8.
	// The retained window is therefore between the two numbers and never below the
	// window, and `truncated` is set because bytes were actually dropped.
	assert.ok(log.retainedBytes <= 16);
	assert.ok(log.retainedBytes >= 8);
	assert.equal(log.startOffset, 10);
	assert.equal(log.truncated, true);
	assert.equal(new TextDecoder().decode(log.read(0).bytes), "abcdefghij");
	// A reader that asks for bytes that are gone is told so, and still gets what
	// remains: "everything since N is gone; here is the rest" rather than an error.
	const short = log.read(5);
	assert.equal(short.truncated, true);
	assert.equal(new TextDecoder().decode(short.bytes), "abcdefghij");
	// A reader that is current is not told the log is short.
	assert.equal(log.read(20).truncated, false);
});

test("the log's defaults are the design's numbers, and an empty append is a no-op", () => {
	assert.equal(RETAIN_BYTES, 4 * 1024 * 1024);
	assert.equal(CEILING_BYTES, 16 * 1024 * 1024);
	const log = new ByteLog();
	log.append(new Uint8Array(0));
	assert.equal(log.endOffset, 0);
	assert.equal(log.truncated, false);
	assert.throws(() => new ByteLog({ retainBytes: 8, ceilingBytes: 4 }));
});

/* ------------------------------------------------------------------ emulator */

test("the emulator parses asynchronously, which is why the seam has whenIdle", async () => {
	const emulator = createXtermEmulator({ cols: 20, rows: 4, scrollback: 100 });
	emulator.write(new TextEncoder().encode("hello \x1b[1mbold\x1b[0m"));
	// MEASURED on @xterm/headless 6.0.0: `write` queues, and the grid is stale until
	// the queue drains. A host that answered a read here would be answering from the
	// previous chunk — the staleness an agent cannot detect.
	assert.ok(
		!emulator.text("viewport").includes("hello"),
		"a read taken before the queue drains must not see the bytes just written",
	);
	await emulator.whenIdle();
	assert.equal(emulator.text("viewport").split("\n")[0], "hello bold");
});

test("the emulator's modes and cursor come from the record, and scrollback pages", async () => {
	const emulator = createXtermEmulator({ cols: 10, rows: 2, scrollback: 100 });
	emulator.write(
		new TextEncoder().encode(
			"l1\r\nl2\r\nl3\r\nl4\x1b[?2004h\x1b[?1h\x1b[?1002h",
		),
	);
	await emulator.whenIdle();
	assert.equal(emulator.text("viewport"), "l3\nl4");
	// The scrollback range is everything above the viewport, exactly as the design's
	// 13.1 states it (0..baseY), and it pages.
	assert.equal(emulator.text("scrollback"), "l1\nl2");
	assert.equal(emulator.text("scrollback", { start: 1, count: 1 }), "l2");
	assert.equal(emulator.grid.modes.bracketedPaste, true);
	assert.equal(emulator.grid.modes.applicationCursorKeys, true);
	assert.equal(emulator.grid.modes.mouseTracking, "drag");
	assert.equal(emulator.grid.cursor.y, 1);
	assert.equal(emulator.grid.lineCount, 4);

	emulator.resize(20, 5);
	assert.equal(emulator.grid.cols, 20);
	assert.equal(emulator.grid.rows, 5);
	emulator.dispose();
});

/* ------------------------------------------------------------------ OSC 133 */

test("the OSC 133 scanner reads marks, statuses and splits", () => {
	const encoder = new TextEncoder();
	const scanner = new Osc133Scanner();
	const marks = scanner.feed(
		encoder.encode(
			"\x1b]133;A\x07prompt\x1b]133;B\x07cmd\x1b]133;C\x07out\x1b]133;D;0\x07",
		),
	);
	assert.deepEqual(
		marks.map((mark) => mark.kind),
		["prompt-start", "command-start", "output-start", "command-finished"],
	);
	assert.equal(marks[3].exitCode, 0);
	// The offset points at the sequence's first byte, in the same coordinate space
	// the byte log's offsets use.
	assert.equal(marks[0].offset, 0);
	assert.equal(marks[3].offset, 36);
});

test("a mark split across two reads is still one mark, at every split point", () => {
	const encoder = new TextEncoder();
	const stream = "\x1b]133;D;42\x1b\\";
	for (let split = 0; split <= stream.length; split += 1) {
		const scanner = new Osc133Scanner();
		const first = scanner.feed(encoder.encode(stream.slice(0, split)));
		const second = scanner.feed(encoder.encode(stream.slice(split)));
		const marks = [...first, ...second];
		assert.equal(
			marks.length,
			1,
			`split at ${split} produced ${marks.length} mark(s)`,
		);
		assert.equal(marks[0].kind, "command-finished");
		assert.equal(marks[0].exitCode, 42);
	}
});

test("a spoofed mark is one mark, and a long non-133 OSC produces none", () => {
	const encoder = new TextEncoder();
	const scanner = new Osc133Scanner();
	// A program printing the sequence itself: the worst case the design states is one
	// spurious blip, and that is exactly what happens.
	assert.equal(scanner.feed(encoder.encode("\x1b]133;D;1\x07")).length, 1);
	// A different OSC that merely begins with 133; is bounded and then dropped, so
	// the scanner's memory is not a function of what a program prints.
	scanner.reset();
	assert.deepEqual(
		scanner.feed(encoder.encode(`\x1b]133;${"x".repeat(200)}\x07`)),
		[],
	);
	// An unterminated sequence produces nothing: a mark is finished, not begun.
	scanner.reset();
	assert.deepEqual(scanner.feed(encoder.encode("\x1b]133;D;7")), []);
	// A title OSC is skipped without consuming the mark after it.
	scanner.reset();
	assert.equal(
		scanner.feed(encoder.encode("\x1b]0;title\x07\x1b]133;D;7\x07")).length,
		1,
	);
});

/* ------------------------------------------------------------------ keys */

test("the named-key table follows the modes, and every accepted name encodes", () => {
	const normal = { applicationCursorKeys: false, applicationKeypad: false };
	const application = { applicationCursorKeys: true, applicationKeypad: false };
	const decode = (bytes) => new TextDecoder().decode(bytes);

	assert.equal(decode(encodeNamedKey("up", normal)), "\x1b[A");
	assert.equal(decode(encodeNamedKey("up", application)), "\x1bOA");
	assert.equal(decode(encodeNamedKey("home", application)), "\x1bOH");
	assert.equal(decode(encodeNamedKey("end", normal)), "\x1b[F");
	assert.equal(decode(encodeNamedKey("ctrl+c", normal)), "\x03");
	assert.equal(decode(encodeNamedKey("ctrl+space", normal)), "\x00");
	assert.equal(decode(encodeNamedKey("shift+tab", normal)), "\x1b[Z");
	assert.equal(decode(encodeNamedKey("f1", normal)), "\x1bOP");
	assert.equal(decode(encodeNamedKey("f5", normal)), "\x1b[15~");
	assert.equal(decode(encodeNamedKey("backspace", normal)), "\x7f");
	assert.equal(decode(encodeNamedKey("enter", normal)), "\r");
	// Anything outside the vocabulary is null, which the caller turns into the typed
	// `unknown_key` refusal that lists this very set.
	assert.equal(encodeNamedKey("page-down", normal), null);
	assert.equal(encodeNamedKey("up", normal) === null, false);
	for (const name of NAMED_KEYS) {
		assert.notEqual(
			encodeNamedKey(name, normal),
			null,
			`${name} is advertised and must encode`,
		);
	}
});

/* ------------------------------------------------------------- environment */

test("a surface's environment carries the markers and loses the multiplexer's", () => {
	const env = surfaceEnvironment({
		base: shadowEnv(),
		sessionId: "session-1",
		surface: "con:1:nonce",
	});
	assert.equal(env.TERM, "xterm-256color");
	assert.equal(env.COLORTERM, "truecolor");
	assert.equal(env.LOCAL_OPERATOR_CONSOLE_SURFACE, "con:1:nonce");
	assert.equal(env.LOCAL_OPERATOR_CONSOLE_SESSION, "session-1");
	assert.equal(env.CMUX_WORKSPACE_ID, undefined);
	assert.equal(env.CMUX_SURFACE_ID, undefined);
	assert.equal(env.LOP_SESSION_ID, undefined);
	assert.equal(env.PATH, "/usr/bin:/bin");

	// An explicit override is honoured, including a LOP_ name the default strips:
	// the strip is about what a surface INHERITS, not about what its creator asked
	// for. CMUX_ is not in that category.
	const overridden = surfaceEnvironment({
		base: shadowEnv(),
		sessionId: "session-1",
		surface: "con:1:nonce",
		overrides: {
			LOP_SESSION_ID: "explicit",
			CMUX_WORKSPACE_ID: "still-stripped",
		},
	});
	assert.equal(overridden.LOP_SESSION_ID, "explicit");
	// The override map is applied verbatim (the caller's own choice), which is the
	// documented asymmetry: only the INHERITED copy was stripped.
	assert.equal(typeof env.CMUX_WORKSPACE_ID, "undefined");
});

test("the shell and the working directory fall back to the user's own", () => {
	assert.equal(defaultShell({ SHELL: "/bin/zsh" }), "/bin/zsh");
	// A relative shell is not a shell this app execs: it would resolve against
	// whatever directory the app happens to be in.
	assert.equal(defaultShell({ SHELL: "zsh" }), defaultShell({}));
	/*
	 * The fallback is asserted as a PROPERTY rather than as a literal (round-1
	 * review R1-3): it is the platform's own login shell, probed for existence, so
	 * a machine without zsh gets bash instead of an ENOENT. A literal here would
	 * have pinned macOS's answer onto every platform this suite runs on - which is
	 * how the Linux hole went unnoticed - so what this asserts is that the answer
	 * is an absolute shell that is actually present.
	 */
	const fallback = defaultShell({});
	assert.ok(fallback.startsWith("/bin/"), `${fallback} is not a shell path`);
	assert.ok(existsSync(fallback), `${fallback} is not a shell that exists`);
	assert.equal(resolveCwd("/tmp"), "/tmp");
	assert.equal(resolveCwd("relative/path"), resolveCwd(undefined));
	assert.ok(resolveCwd(undefined).startsWith("/"));
});

test("the grid clamps to the floor and the ceiling, and a rect crops to the window", () => {
	assert.deepEqual(clampGrid(100, 30), { cols: 100, rows: 30 });
	assert.deepEqual(clampGrid(10, 2), { cols: MIN_COLS, rows: 10 });
	assert.deepEqual(clampGrid(9000, 9000), { cols: MAX_COLS, rows: 200 });
	assert.deepEqual(clampGrid(Number.NaN, Number.NaN), {
		cols: DEFAULT_COLS,
		rows: DEFAULT_ROWS,
	});
	assert.equal(MIN_COLS, 40);
	assert.deepEqual(
		cropToWindow(
			{ x: 10.7, y: -4, width: 5000, height: 5000 },
			{ x: 0, y: 0, width: 800, height: 600 },
		),
		{ x: 10, y: 0, width: 790, height: 600 },
	);
	assert.equal(
		new TextDecoder().decode(
			wrapBracketedPaste(new TextEncoder().encode("hi")),
		),
		"\x1b[200~hi\x1b[201~",
	);
});

/* --------------------------------------------------------------- the host */

/** A window as far as the capture path reads it. `frames` are handed out in order,
 * so a test can reproduce the hidden window's blank-first-frame trap by putting a
 * small one first. */
function fakeWindow({ frames = [], destroyed = false, focused = false } = {}) {
	const sent = [];
	const captured = [];
	const queue = [...frames];
	return {
		isDestroyed: () => destroyed,
		isFocused: () => focused,
		getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
		webContents: {
			capturePage: async (rect) => {
				captured.push(rect);
				return queue.length > 0 ? queue.shift() : image(40_000);
			},
			send: (channel, payload) => sent.push({ channel, payload }),
		},
		sent,
		captured,
	};
}

/**
 * A frame, shaped the way the capture paths read one.
 *
 * `toBitmap` MATTERS as much as the byte count does since QA round 1's Q-2 (the displayed
 * path used to judge a frame by its size alone, and a blank 1600x800 PNG is a few
 * kilobytes of one colour, so it cleared the floor comfortably) — and since round 2's
 * Q-6/Q-7 the byte count is not consulted at all, so the BITMAP is the whole of what these
 * fixtures say. The default is therefore a frame with content: a ground plus enough
 * differing pixels in enough distinct values to answer `hasTerminalContent`, which is what
 * a rendered terminal produces (the measured offscreen frame carried 252 colours).
 *
 * The shapes that must be REFUSED are named rather than implied, because each is a
 * finding: `uniform` is the blank capture (one colour, Q-2's case); `bands` is the
 * glyph-free two-solid-field frame that used to pass (Q-6); `speck` is a few pixels of
 * detail, which is not a screenshot of anything. `sparse` is the case round 2 added from
 * the other side (Q-7): a live console that has printed very little — a prompt and a line
 * — which is real content and must be ACCEPTED.
 */
function image(bytes, { shape = "content" } = {}) {
	const png = Buffer.alloc(bytes);
	const pixels = 512;
	const bitmap = Buffer.alloc(pixels * 4);
	/** A ground of zeros, then `count` pixels in `count` distinct values. */
	const paint = (count, from = 1) => {
		for (let i = 0; i < count && from + i < pixels; i++) {
			const at = (from + i) * 4;
			bitmap[at] = (i * 7) % 256;
			bitmap[at + 1] = (i * 13) % 256;
			bitmap[at + 2] = (i * 29) % 256;
			bitmap[at + 3] = 255;
		}
	};
	if (shape === "content") paint(64);
	if (shape === "sparse") paint(40);
	if (shape === "speck") paint(4);
	if (shape === "bands") {
		// One other solid colour over the lower half: a LOT of differing pixels, and only
		// one more colour than the ground.
		for (let i = pixels / 2; i < pixels; i++) {
			bitmap[i * 4] = 9;
			bitmap[i * 4 + 1] = 9;
			bitmap[i * 4 + 2] = 9;
			bitmap[i * 4 + 3] = 255;
		}
	}
	return {
		isEmpty: () => false,
		toPNG: () => png,
		toBitmap: () => bitmap,
	};
}

/** A pane's report for a box, with the cell metrics the spike measured for the DOM
 * renderer (8.425 x 16 at fontSize 14). */
function contentReport({
	x = 0,
	y = 0,
	width = 843,
	height = 480,
	cellWidth = 8.425,
	cellHeight = 16,
	visible = true,
	theme = null,
} = {}) {
	return {
		contentRect: { x, y, width, height },
		cellWidth,
		cellHeight,
		visible,
		theme,
	};
}

function hostWithWindow(options = {}) {
	const registry = new ConsoleRegistry();
	const spawned = [];
	const window = options.window ?? fakeWindow();
	const host = new ConsoleHost(registry, {
		window: () => window,
		log: options.log ?? (() => {}),
		history: options.history ?? null,
		env: options.env ?? shadowEnv(),
		now: options.now,
		spawn: (spawnOptions) => {
			const pty = new FakePty(spawnOptions);
			spawned.push({ pty, options: spawnOptions });
			return pty;
		},
		onReveal: options.onReveal,
		onChanged: options.onChanged,
		// The offscreen capture seam (design 13.2/13.3), injected the way the pty is:
		// a test that wants the offscreen path asserts the HOST's contract with it
		// without a renderer process, and the real capture view is a live rig's job.
		captureOffscreen: options.captureOffscreen,
	});
	return { host, registry, spawned, window };
}

async function createSurface(host, overrides = {}) {
	return host.create({
		sessionId: "session-1",
		origin: "agent",
		command: "/bin/zsh",
		args: [],
		...overrides,
	});
}

test("a created surface is born at the documented grid, in the user's home, with the markers set", () => {
	const { host, spawned } = hostWithWindow();
	const created = host.create({
		sessionId: "session-1",
		origin: "agent",
		command: "/bin/zsh",
		args: ["-f", "-i"],
	});
	assert.equal(created.cols, DEFAULT_COLS);
	assert.equal(created.rows, DEFAULT_ROWS);
	assert.equal(created.live, true);
	// An agent's surface is not retained by default, and is not revealed.
	assert.deepEqual(
		{ reveal: created.reveal, revealed: created.revealed },
		{ reveal: "none", revealed: false },
	);
	assert.equal(spawned.length, 1);
	const spawnOptions = spawned[0].options;
	assert.deepEqual(spawnOptions.args, ["-f", "-i"]);
	assert.ok(spawnOptions.cwd.startsWith("/"));
	assert.equal(
		spawnOptions.env.LOCAL_OPERATOR_CONSOLE_SURFACE,
		created.surface,
	);
	assert.equal(spawnOptions.env.CMUX_WORKSPACE_ID, undefined);
	assert.equal(host.list().length, 1);
	assert.equal(host.list()[0].origin, "agent");
	assert.equal(host.list()[0].agent_owned, true);
	assert.equal(host.list()[0].running, true);
	// A user's surface is retained by default (design 7.2) — asserted here because
	// the two defaults differ and a swap would only show up as a full disk.
	const user = host.create({ sessionId: "session-1", origin: "user" });
	assert.equal(
		host.state().surfaces.find((entry) => entry.surface === user.surface)
			.retain,
		true,
	);
});

test("a create whose process will not start leaves no surface behind", () => {
	const registry = new ConsoleRegistry();
	const host = new ConsoleHost(registry, {
		window: () => null,
		log: () => {},
		history: null,
		env: shadowEnv(),
		spawn: () => {
			throw new Error("posix_spawnp failed.");
		},
	});
	assert.throws(
		() => host.create({ sessionId: "session-1", origin: "agent" }),
		(error) =>
			error instanceof BrowserHostError &&
			error.code === "console_unavailable" &&
			error.data.reason === "spawn_failed" &&
			error.message.includes("posix_spawnp failed."),
	);
	// The record was written before the spawn, so the failure path has to remove it:
	// a surface that lists as running while nothing is running is the defect this
	// ordering exists to prevent.
	assert.equal(registry.count(), 0);
	// `host.counts()` grew past {total, agent}: it now carries the live/archived
	// split and the host-epoch metadata the discovery record reports (design 10.1).
	// Assert the two admission facts that matter here, not a whole-shape deep-equal
	// that would re-break on every added diagnostic field.
	const counts = host.counts();
	assert.equal(counts.total, 0);
	assert.equal(counts.agent, 0);
	assert.equal(counts.live, 0);
	assert.equal(counts.archived, 0);
});

test("the pty's bytes reach the log, the record and the subscribers, and a read answers from the record", async () => {
	const { host, spawned } = hostWithWindow();
	const created = await createSurface(host);
	const frames = [];
	const subscriber = {
		output: (frame) => frames.push(frame),
		exit: () => {},
	};
	const replay = host.subscribe(created.surface, 0, subscriber);
	assert.equal(replay.from, 0);
	assert.equal(replay.bytes.length, 0);

	spawned[0].pty.emit("hello \x1b[1mconsole\x1b[0m\r\nsecond line\r\n");
	await ticks(40);
	const read = await host.read(created.surface, "viewport");
	assert.ok(read.text.startsWith("hello console"));
	assert.ok(read.text.includes("second line"));
	assert.equal(read.cols, DEFAULT_COLS);
	assert.equal(read.live, true);
	assert.equal(read.mode, "viewport");
	// The cursor is at the start of the row after the trailing CRLF, which is what a
	// prompt would be waiting on.
	assert.deepEqual(read.cursor, { x: 0, y: 2 });
	assert.equal(read.truncated, false);

	// The push channel carries the same bytes, coalesced, keyed by surface.
	assert.equal(frames.length, 1);
	assert.equal(frames[0].surface, created.surface);
	assert.equal(frames[0].seq, 1);
	assert.equal(
		new TextDecoder().decode(frames[0].bytes),
		"hello \x1b[1mconsole\x1b[0m\r\nsecond line\r\n",
	);
	// Replay-then-stream: a subscriber that connects later gets what it missed and
	// resumes from exactly the next byte.
	const late = { output: () => {}, exit: () => {} };
	const replayed = host.subscribe(
		created.surface,
		frames[0].bytes.length,
		late,
	);
	assert.equal(replayed.from, frames[0].bytes.length);
	assert.equal(replayed.bytes.length, 0);
	spawned[0].pty.emit("third\r\n");
	await ticks(40);
	// A later read sees it, through the record rather than through the stream: the
	// subscriber's frame is a delivery, and the record is the authority.
	const later = await host.read(created.surface, "viewport");
	assert.ok(later.text.includes("third"));
	// Nothing has scrolled off a 30-row viewport yet, so the scrollback range is
	// empty and `truncated` says the byte log is complete rather than short.
	const scrollback = await host.read(created.surface, "scrollback");
	assert.equal(scrollback.text, "");
	assert.equal(scrollback.truncated, false);
});

test("the grid belongs to main: a visible rect derives it, a hidden one never does", async () => {
	const { host, spawned } = hostWithWindow();
	const created = await createSurface(host);
	const pty = spawned[0].pty;

	// 843px at 8.425px per column is 100 columns; 480px at 16px per row is 30.
	host.setDisplayed(created.surface);
	host.setContentRect(created.surface, contentReport());
	assert.deepEqual(
		{
			cols: host.status(created.surface).cols,
			rows: host.status(created.surface).rows,
		},
		{ cols: 100, rows: 30 },
	);
	// Unchanged grid: no second SIGWINCH. One clamp-crossing is one resize.
	assert.equal(pty.resizes.length, 0);
	host.setContentRect(
		created.surface,
		contentReport({ width: 1200, height: 800 }),
	);
	assert.deepEqual(pty.resizes, [{ cols: 142, rows: 50 }]);

	// A pane that is not visible measures a box nobody can see: remembered for a
	// capture, never used to resize a program.
	host.setContentRect(
		created.surface,
		contentReport({ width: 400, height: 200, visible: false }),
	);
	assert.equal(pty.resizes.length, 1);
	// The pane unmounted: no resize, and the grid it had is the grid it keeps.
	host.forgetContentRect(created.surface);
	assert.equal(pty.resizes.length, 1);
	// A zero-sized cell is a divisor this code refuses to use; the IPC boundary
	// rejects it, and the host ignores one that reached it another way.
	host.setContentRect(created.surface, contentReport({ cellWidth: 0 }));
	assert.equal(pty.resizes.length, 1);
	assert.equal(host.status(created.surface).cols, 142);

	// An explicit resize is the other writer, and it is clamped by the same rule.
	const resized = host.resize(created.surface, 120, 40);
	assert.deepEqual(resized, { cols: 120, rows: 40 });
	assert.deepEqual(pty.resizes.at(-1), { cols: 120, rows: 40 });
	// Clamping on the explicit path is the HOST's safety net; the wire refuses an
	// out-of-range request instead (see the dispatch tests), because a caller that
	// asked for 10 columns should be told, not silently given 40.
	host.resize(created.surface, 10, 2);
	assert.equal(host.status(created.surface).cols, MIN_COLS);
});

test("a fixed-grid surface refuses a resize, and the pane's rect cannot move it either", async () => {
	const { host, spawned } = hostWithWindow();
	const created = await createSurface(host, { sizing: "fixed" });
	host.setDisplayed(created.surface);
	host.setContentRect(created.surface, contentReport({ width: 400 }));
	assert.equal(spawned[0].pty.resizes.length, 0);
	assert.throws(
		() => host.resize(created.surface, 120, 40),
		(error) => error.code === "invalid_grid" && error.data.reason === "fixed",
	);
});

test("input is written as bytes, and paste is bracketed only when the record says so", async () => {
	const { host, spawned } = hostWithWindow();
	const created = await createSurface(host);
	const pty = spawned[0].pty;
	await host.input(created.surface, { text: "ls\r" });
	assert.deepEqual(writtenText(pty), ["ls\r"]);

	// The mode is read from the RECORD at the moment of the call, which is why this
	// is a main-side decision (design 10.5).
	pty.emit("\x1b[?2004h");
	await ticks(20);
	await host.input(created.surface, { text: "pasted", paste: true });
	assert.equal(writtenText(pty)[1], "\x1b[200~pasted\x1b[201~");
	await host.input(created.surface, { text: "typed", paste: true });
	assert.equal(writtenText(pty)[2], "\x1b[200~typed\x1b[201~");
	pty.emit("\x1b[?2004l");
	await ticks(20);
	await host.input(created.surface, { text: "plain", paste: true });
	assert.equal(writtenText(pty)[3], "plain");
	const bytes = await host.input(created.surface, {
		bytes: Uint8Array.from([3]),
	});
	assert.equal(bytes.bytes, 1);
	assert.equal(writtenText(pty)[4], "\x03");
});

test("non-ASCII survives BOTH directions, byte for byte", async () => {
	const dir = scratch();
	const history = new ConsoleHistory(historyRoot(dir));
	const { host, spawned } = hostWithWindow({ history });
	const created = await createSurface(host, { retain: true, origin: "user" });
	const pty = spawned[0].pty;
	const cjk = "日本";

	// OUTPUT. node-pty's socket is set to decode UTF-8, so this is what it hands over
	// for `printf '日本'`; what the log and the file must hold is those SAME bytes.
	// Reading the string as latin1 turned `日本` into `e5 2c` — every code point
	// truncated to its low byte, silently, with no error and no `truncated` flag.
	pty.emit(`${cjk}\r\n`);
	await ticks(30);
	const read = await host.read(created.surface, "viewport");
	assert.ok(
		read.text.includes(cjk),
		`the record holds ${JSON.stringify(read.text)}`,
	);
	host.flush(created.surface);
	const onDisk = readFileSync(
		logPath(historyRoot(dir), "session-1", created.surface),
	);
	assert.equal(
		onDisk.subarray(0, 6).toString("hex"),
		"e697a5e69cac",
		"the retained history is the pty's own UTF-8",
	);

	// INPUT, both paths. A decode-then-re-encode round trip doubled every byte above
	// 0x7F on the way TO the program (`e6 97 a5 0a` arrived as `c3 a6 c2 97 c2 a5 0a`),
	// which is why the seam hands bytes over as bytes.
	await host.input(created.surface, { text: cjk });
	await host.input(created.surface, {
		bytes: Uint8Array.from([0xe6, 0x97, 0xa5, 0x0a]),
	});
	const sent = pty.written.filter((entry) => typeof entry !== "string");
	assert.equal(Buffer.from(sent[0]).toString("hex"), "e697a5e69cac");
	assert.equal(Buffer.from(sent[1]).toString("hex"), "e697a50a");
	// The create-time `input` is a STRING and stays one: node-pty encodes it itself,
	// so the only lossy path was the byte-shaped one.
	const withInput = await createSurface(host, {
		retain: false,
		input: `${cjk}\n`,
	});
	assert.equal(typeof withInput.surface, "string");

	// A character SPLIT ACROSS TWO READS is node-pty's half to join, and it does
	// (measured: two writes 300 ms apart arrive as one well-formed character), so the
	// rig proves that against a real pty rather than this fake, which has no decoder
	// to split in the first place.
});

test("a retained surface's writes are coalesced, and its sidecar is not rewritten per chunk", async () => {
	const dir = scratch();
	const history = new ConsoleHistory(historyRoot(dir));
	const appends = [];
	const metas = [];
	const realAppend = history.append.bind(history);
	const realWriteMeta = history.writeMeta.bind(history);
	history.append = (sessionId, surface, bytes, meta) => {
		appends.push(bytes.length);
		return realAppend(sessionId, surface, bytes, meta);
	};
	history.writeMeta = (meta) => {
		metas.push(meta.exit_code ?? null);
		return realWriteMeta(meta);
	};
	const { host, spawned } = hostWithWindow({ history });
	const created = await createSurface(host, { retain: true, origin: "user" });
	const pty = spawned[0].pty;

	// The reviewer's own probe shape: 400 × 8 KiB. What is asserted is the CALL COUNT
	// rather than a wall time (a number on this host is a number about this host), and
	// the count is the defect: one append and one staged sidecar write per pty chunk
	// was ~6-7 ms of synchronous I/O each, on the thread drawing the app's windows.
	const chunk = "x".repeat(8 * 1024);
	for (let index = 0; index < 400; index += 1) pty.emit(chunk);
	// The claim is the SHAPE rather than a wall time (a number here would be a number
	// about this host): the writes are bounded by the flushed window and not by the
	// number of chunks. One append per chunk was ~6-7 ms of synchronous I/O each, on
	// the thread drawing the app's windows.
	const ceiling = Math.ceil((400 * 8 * 1024) / PERSIST_FLUSH_BYTES) + 1;
	assert.ok(
		appends.length >= 1 && appends.length <= ceiling,
		`${appends.length} append(s) for 400 chunks (bound ${ceiling}) — the flush is not coalescing`,
	);
	assert.ok(
		metas.length <= 2,
		`${metas.length} sidecar write(s) for 400 chunks in one second`,
	);

	// THE TIMER'S HALF, and the reason the bound is not a hole in the durability
	// contract: a trickle flushes on its own, with no further byte arriving.
	const pending = appends.length;
	pty.emit("tail\r\n");
	assert.equal(appends.length, pending, "one small chunk waits for the timer");
	await ticks(PERSIST_FLUSH_MS + 60);
	assert.equal(appends.length, pending + 1, "the timer flushed it");

	// NOTHING WAS LOST by any of it: the file holds every byte the surface emitted.
	const expected = 400 * 8 * 1024 + "tail\r\n".length;
	const size = statSync(
		logPath(historyRoot(dir), "session-1", created.surface),
	).size;
	assert.equal(size, expected);
	assert.equal(
		history.load("session-1", created.surface).bytes.length,
		expected,
	);
	// And the record's own log still holds all of it in memory, so a read is not
	// answered from a buffer the flush emptied.
	assert.ok(host.status(created.surface).cols > 0);
	assert.ok(PERSIST_FLUSH_BYTES < 400 * 8 * 1024);
});

/**
 * THE LIVE VIEW'S CEILING (memory-bounding round).
 *
 * `broadcast`'s per-surface `pending` array was the one structure on the pty path with no
 * bound: every chunk a subscriber had not taken stayed in it, so its size was a function of
 * how far behind that subscriber had fallen. This cell drives a backlog past the ceiling
 * from a subscriber that never drains, and asserts the three things the policy promises —
 * the drop is COUNTED (`status`'s `dropped_live_bytes`, not a frame that quietly never
 * arrived), the NEWEST bytes are what survive, and the RECORD is untouched: the byte log
 * and the emulator keep every byte, because they are what the pane is a mirror of.
 *
 * The chunks are 64 KiB and there are 40 of them — 2.5 MiB, past the 1 MiB ceiling and well
 * inside what a unit cell may allocate.
 */
test("a subscriber that falls behind is capped, and the record keeps every byte", async () => {
	const { host, spawned } = hostWithWindow();
	const created = await createSurface(host, { cols: 100, rows: 30 });
	const frames = [];
	// A subscriber that never drains: `output` collects the frame and returns, so the only
	// reason `pending` grows is that the coalescing timer has not had a turn yet.
	host.subscribe(created.surface, 0, {
		output: (frame) => frames.push(frame),
		exit: () => {},
	});
	const CHUNK_BYTES = 64 * 1024;
	const CHUNKS = 40;
	const chunk = "y".repeat(CHUNK_BYTES);
	for (let index = 0; index < CHUNKS; index += 1) spawned[0].pty.emit(chunk);

	const status = host.status(created.surface);
	const total = CHUNK_BYTES * CHUNKS;
	assert.ok(
		status.dropped_live_bytes > 0,
		`a ${total} B backlog against a ${LIVE_PENDING_MAX_BYTES} B ceiling must drop something`,
	);
	assert.ok(
		status.dropped_live_bytes < total,
		"and must not drop everything: the newest frames are what a viewer needs",
	);
	// The log is the record of record, and the ceiling is not allowed to touch it.
	assert.equal(status.truncated, false, "the byte log dropped nothing");

	await ticks(60);
	assert.equal(frames.length, 1, "one coalesced frame reached the subscriber");
	const kept = frames[0].bytes.length;
	assert.equal(
		status.dropped_live_bytes,
		total - kept,
		"the reported loss is exactly what the subscriber did not get",
	);
	assert.equal(
		new TextDecoder().decode(frames[0].bytes).endsWith(chunk),
		true,
		"the frame ends with the newest bytes",
	);
	const read = await host.read(created.surface, "viewport");
	assert.equal(read.truncated, false, "the record's read is complete");
	/*
	 * AND THE RECORD HAS EVERY BYTE, asserted rather than left inferential. A fresh
	 * subscribe replays the byte log from offset 0, and the log is a 4 MiB ring against
	 * this cell's 2.5 MiB, so the replay IS the whole flood — every byte the pty emitted,
	 * whatever the live view had to drop.
	 */
	const wholeRecord = host.subscribe(created.surface, 0, {
		output: () => {},
		exit: () => {},
	});
	assert.equal(
		wholeRecord.bytes.length,
		total,
		"the byte log holds every byte the pty emitted, whatever the live view dropped",
	);
	assert.equal(wholeRecord.to, total, "and its end offset is the byte count");
	assert.equal(
		wholeRecord.truncated,
		false,
		"nothing was trimmed out of the ring",
	);
});

test("a surface that asked not to be retained writes nothing, even when a flush is asked for", async () => {
	const dir = scratch();
	const history = new ConsoleHistory(historyRoot(dir));
	const { host, spawned } = hostWithWindow({ history });
	const created = await createSurface(host, { retain: false });
	spawned[0].pty.emit("not retained\r\n");
	await ticks(30);
	// EVERY internal caller reaches `flush` — a secure toggle, a close, the byte
	// threshold — so a flush that ignored `retain` would hand a non-retained surface a
	// byte log and a sidecar the moment its lock moved, which is the opposite of what
	// §7.2's `retain: false` asks for. (It did, for exactly as long as it took to run
	// this cell: the coalescing change introduced it, and this is the assertion that
	// closes it.)
	host.flush(created.surface);
	host.setSecure(created.surface, true);
	host.setSecure(created.surface, false);
	await ticks(PERSIST_FLUSH_MS + 60);
	assert.equal(
		existsSync(join(historyRoot(dir), fileStem("session-1"))),
		false,
	);
	assert.deepEqual(history.list(), []);
});

test("a command completion wakes the watcher once and survives the following prompt", async () => {
	let pushes = 0;
	const { host, spawned } = hostWithWindow({
		onChanged: () => {
			pushes++;
		},
	});
	try {
		await createSurface(host);
		pushes = 0;
		const { pty } = spawned[0];
		pty.emit("\x1b]133;A\x07\x1b]133;B\x07");
		assert.equal(pushes, 0);
		assert.equal(host.state().surfaces[0].last_mark, null);
		pty.emit("\x1b]133;D;7\x07\x1b]133;A\x07");
		assert.equal(pushes, 1);
		assert.equal(host.state().surfaces[0].last_mark.kind, "command-finished");
		assert.equal(host.state().surfaces[0].last_mark.exitCode, 7);
	} finally {
		await host.dispose();
	}
});

test("completion order ignores clock ties, prompt output and runtime dehydration", async () => {
	let now = 10;
	const history = new ConsoleHistory(historyRoot(scratch()));
	const { host, registry, spawned } = hostWithWindow({
		history,
		now: () => now,
	});
	try {
		const result = await createSurface(host, { retain: true });
		const shell = await createSurface(host);
		const row = ({ surface }) =>
			host.state().surfaces.find((s) => s.surface === surface);
		const runtime = registry.require(result.surface).runtime;
		spawned[0].pty.emit("newest result\r\n");
		await runtime.emulator.whenIdle();
		spawned[1].pty.emit("\x1b]133;D;7\x07");
		const first = row(shell).completion_order;
		spawned[0].pty.exit(1);
		const second = row(result).completion_order;
		assert.equal(row(shell).last_activity, row(result).last_activity);
		assert.ok(first > 0 && second > first);
		now++;
		spawned[1].pty.emit("\x1b]133;A\x07$ ");
		assert.ok(row(shell).last_activity > row(result).last_activity);
		assert.equal(row(shell).completion_order, first);
		await runtime.emulator.whenIdle();
		assert.equal(registry.require(result.surface).runtime, null);
		assert.equal(row(result).completion_order, second);
		await host.read(result.surface, "viewport");
		assert.equal(row(result).completion_order, second);
		spawned[1].pty.emit("\x1b]133;D;7\x07");
		assert.ok(row(shell).completion_order > second);
	} finally {
		spawned[1]?.pty.exit(0);
		await host.dispose();
	}
});

test("a grid change is broadcast to the renderer, and the frame carries no payload", async () => {
	const frames = [];
	const window = {
		isDestroyed: () => false,
		webContents: { send: (...args) => frames.push(args) },
	};
	const registry = new ConsoleRegistry();
	/*
	 * THE PRODUCTION WIRING, spelled here because `startConsoleHost` cannot run
	 * in-process: its node-pty load resolves through `import.meta.url`, which in this
	 * in-memory bundle is a `data:` URL, so the load refuses and the host never
	 * starts. What this cell proves is the host's grid-change path reaching the
	 * broadcast helper with no payload; what the rig proves (against the built app) is
	 * the rest of the chain — the frame arriving in a real renderer and the preload's
	 * `onStateChanged` handing it to a listener.
	 */
	const host = new ConsoleHost(registry, {
		window: () => window,
		log: () => {},
		env: shadowEnv(),
		spawn: (options) => new FakePty(options),
		onChanged: () => broadcastConsoleState(window),
	});
	const created = await host.create({
		sessionId: "session-1",
		origin: "agent",
		command: "/bin/zsh",
		args: [],
	});
	host.setDisplayed(created.surface);
	frames.length = 0;
	// §8.2 step 2(c): the grid an AGENT changed has to reach the pane showing it.
	host.resize(created.surface, 120, 40);
	assert.ok(
		frames.length >= 1,
		"a grid change sent no console-state-changed frame",
	);
	// No payload, on purpose: the pane re-reads `console-state` and applies what MAIN
	// says, which is what keeps main the only authority on the grid (§8.2 step 3).
	assert.deepEqual(frames[0], ["console-state-changed"]);
	assert.equal(CONSOLE_PUSH_CHANNELS.includes("console-state-changed"), true);
	// And the state the pane would read carries the new grid.
	const state = host.state();
	assert.equal(
		state.surfaces.find((entry) => entry.surface === created.surface).cols,
		120,
	);
	host.dispose();
});

test("the wire's cursor is the emulator's {x, y}, and not the tool's {row, col}", async () => {
	// §10.2 never shaped this field and §5.4 names the emulator's `{x, y}`; a
	// neighbouring PR parsed `{row, col}` and rendered "cursor: row None", which is a
	// false statement in a model-facing result whose own tests could not see it. The
	// shape is therefore asserted here rather than merely the field's presence.
	const { host, spawned } = hostWithWindow();
	const created = await createSurface(host);
	spawned[0].pty.emit("hi");
	await ticks(30);
	const status = await host.status(created.surface);
	assert.deepEqual(Object.keys(status.cursor).sort(), ["x", "y"]);
	assert.equal(typeof status.cursor.x, "number");
	assert.equal(typeof status.cursor.y, "number");
	assert.equal(status.cursor.x, 2);
	assert.equal(status.cursor.y, 0);
	// The read carries the same shape, from the same source.
	const read = await host.read(created.surface, "viewport");
	assert.deepEqual(Object.keys(read.cursor).sort(), ["x", "y"]);
});

test("an input payload past the bound is refused before any byte reaches the pty", async () => {
	const { host, spawned } = hostWithWindow();
	const created = await createSurface(host);
	const pty = spawned[0].pty;
	await assert.rejects(
		() =>
			host.input(created.surface, {
				bytes: new Uint8Array(MAX_INPUT_BYTES + 1),
			}),
		(error) =>
			error.code === "input_queue_full" &&
			error.data.accepted === 0 &&
			error.data.limit === MAX_INPUT_BYTES,
	);
	// Nothing was written: the refusal is atomic, so "accepted: 0" is the truth rather
	// than a partial write the caller cannot reason about.
	assert.deepEqual(pty.written, []);
	// The bound sits inside the RPC body cap on purpose: past it, the transport drops
	// the request and the caller sees no code at all.
	assert.ok(MAX_INPUT_BYTES * 4 <= 1 << 20);
	// A payload AT the bound is still accepted, so the bound is a bound rather than an
	// off-by-one someone will discover in use.
	const accepted = await host.input(created.surface, {
		bytes: new Uint8Array(MAX_INPUT_BYTES),
	});
	assert.equal(accepted.accepted, true);
	assert.equal(accepted.bytes, MAX_INPUT_BYTES);
});

test("keys go through the encoder, and an unknown name is refused before anything is sent", async () => {
	const { host, spawned } = hostWithWindow();
	const created = await createSurface(host);
	const pty = spawned[0].pty;
	const encoded = await host.keys(created.surface, ["up", "ctrl+c"]);
	assert.deepEqual(writtenText(pty), ["\x1b[A", "\x03"]);
	// `encoded` is the SEQUENCES, not the names the caller sent (§10.2). A caller that
	// gets its own input back has learned nothing; it asked what this surface's live
	// modes make of the chord.
	assert.deepEqual(encoded.encoded, ["\x1b[A", "\x03"]);
	pty.emit("\x1b[?1h");
	await ticks(20);
	await host.keys(created.surface, ["up"]);
	assert.equal(writtenText(pty)[2], "\x1bOA");

	const before = pty.written.length;
	await assert.rejects(
		() => host.keys(created.surface, ["page-down"]),
		(error) =>
			error.code === "unknown_key" &&
			error.data.key === "page-down" &&
			Array.isArray(error.data.accepted),
	);
	// The refusal is atomic: the valid name in the same call was not sent, because a
	// half-applied chord is a state the caller did not ask for and cannot undo.
	await assert.rejects(() => host.keys(created.surface, ["up", "nope"]), {
		code: "unknown_key",
	});
	assert.equal(pty.written.length, before);
});

test("an exited surface still reads, and answers input with the typed refusal", async () => {
	const { host, spawned } = hostWithWindow();
	const created = await createSurface(host);
	spawned[0].pty.emit("before exit\r\n");
	await ticks(20);
	spawned[0].pty.exit(3);
	await ticks(20);

	const status = host.status(created.surface);
	assert.equal(status.running, false);
	assert.equal(status.exit_code, 3);
	assert.equal(status.live, true);
	// The read still works, which is the design's "read still works" for this cell.
	const read = await host.read(created.surface, "viewport");
	assert.ok(read.text.includes("before exit"));
	assert.equal(read.live, true);
	await assert.rejects(
		() => host.input(created.surface, { text: "x" }),
		(error) => error.code === "process_exited" && error.data.exit_code === 3,
	);
	const listing = host
		.list()
		.find((entry) => entry.surface === created.surface);
	assert.equal(listing.exit_code, 3);
});

test("secure input refuses reads and captures, and the bytes already retained are KEPT", async () => {
	const dir = scratch("console-secure-");
	const history = new ConsoleHistory(historyRoot(dir));
	const { host, spawned } = hostWithWindow({ history });
	const created = await createSurface(host, { retain: true });
	const pty = spawned[0].pty;
	pty.emit("public\r\n");
	await ticks(30);
	assert.equal(host.status(created.surface).truncated, false);
	host.setDisplayed(created.surface);
	host.setContentRect(created.surface, contentReport());
	// The pre-toggle bytes are on disk before the window opens, so what follows
	// measures the TOGGLE rather than a pending flush.
	host.flush(created.surface);
	const before = readFileSync(
		logPath(historyRoot(dir), "session-1", created.surface),
	);

	host.setSecure(created.surface, true);
	// §11.4.4: "bytes already retained are kept … otherwise turning the toggle on and
	// off would be a way to erase the log, which is the opposite of what it is for".
	// So the log is neither emptied nor marked short by the switch — `truncated` is
	// the CAP's flag (§7.2), and a switch that set it made the field mean two
	// different things.
	const afterToggle = host.status(created.surface);
	assert.equal(afterToggle.truncated, false);
	assert.equal(afterToggle.secure, true);

	pty.emit("private\r\n");
	await ticks(30);

	await assert.rejects(
		() => host.read(created.surface, "viewport"),
		(error) => error.code === "secure_input_active",
	);
	await assert.rejects(
		() => host.screenshot(created.surface),
		(error) => error.code === "secure_input_active",
	);

	// What the span DOES do, asserted on both representations §7.1 promises are the
	// same history: the bytes a program printed while the window was open reach
	// neither the live log nor the file the next launch replays, and the bytes that
	// were already there are still in both.
	host.flush(created.surface);
	const persisted = readFileSync(
		logPath(historyRoot(dir), "session-1", created.surface),
	).toString("utf8");
	assert.ok(persisted.includes("public"));
	assert.ok(!persisted.includes("private"));
	// The file is a PREFIX-extended copy of the pre-toggle bytes: nothing the toggle
	// did rewrote or removed what was already retained.
	assert.ok(
		readFileSync(logPath(historyRoot(dir), "session-1", created.surface))
			.subarray(0, before.length)
			.equals(before),
	);

	// The residual the design states rather than hides: the RECORD still holds what a
	// person can see, because main is its only writer and a record that skipped bytes
	// would put main out of step with the pane. A read after the window closes sees
	// it, which is the boundary §11.4.4 names as advisory.
	host.setSecure(created.surface, false);
	const read = await host.read(created.surface, "viewport");
	assert.ok(read.text.includes("private"));
	// And turning the span OFF does not erase anything either.
	assert.ok(read.text.includes("public"));
});

test("a capture photographs the app's own window, crop to the pane's rect, and retries once", async () => {
	// The blank first frame is the spike's measured trap: a hidden window's FIRST
	// capture came back at 9,866 B where the settled frame was 27,869 B.
	const window = fakeWindow({
		frames: [image(64, { shape: "uniform" }), image(40_900)],
	});
	const { host } = hostWithWindow({ window });
	const created = await createSurface(host);
	host.setDisplayed(created.surface);
	host.setContentRect(
		created.surface,
		contentReport({ x: 12, y: 20, width: 843, height: 480 }),
	);
	const shot = await host.screenshot(created.surface);
	assert.equal(shot.rendered, "displayed");
	assert.equal(shot.live, true);
	// Cropped to the pane's rect, integer-valued, and clipped to the window's own
	// content bounds: x=12 in an 800px-wide window can only be 788px of frame.
	assert.deepEqual(window.captured[0], {
		x: 12,
		y: 20,
		width: 788,
		height: 480,
	});
	assert.equal(
		window.captured.length,
		2,
		"the blank frame must trigger exactly one retry",
	);
	const png = Buffer.from(shot.image_base64, "base64");
	assert.ok(png.length > 0, "a frame came back at all");

	/*
	 * A FRAME THAT IS BIG ENOUGH AND STILL BLANK IS REFUSED, and this is the cell
	 * QA round 1's Q-2 is about: the displayed path judged a frame by its byte count,
	 * so a uniform 1600x800 field (measured: 1 distinct colour, 0 of 427,200 sampled
	 * pixels off background) was certified as "a photograph of the app's window". The
	 * typed refusal is what the offscreen path has always answered, and the two paths
	 * now ask the same question.
	 */
	const blankFrame = () => image(45_000, { shape: "uniform" });
	const blankWindow = fakeWindow({ frames: [blankFrame(), blankFrame()] });
	const { host: blankHost } = hostWithWindow({ window: blankWindow });
	const blankSurface = await createSurface(blankHost);
	blankHost.setDisplayed(blankSurface.surface);
	blankHost.setContentRect(
		blankSurface.surface,
		contentReport({ x: 0, y: 0, width: 843, height: 480 }),
	);
	await assert.rejects(
		() => blankHost.screenshot(blankSurface.surface),
		(error) =>
			error.code === "capture_unavailable" &&
			/frame twice/.test(error.message ?? ""),
		"a blank frame is answered as a typed refusal rather than handed back as a picture",
	);
	assert.equal(
		blankWindow.captured.length,
		2,
		"and it is retried once before the refusal, exactly as the offscreen path is",
	);

	/*
	 * AND THE OTHER DIRECTION, which is Q-7: a frame with a LITTLE content is content.
	 * The byte floor this replaced refused a live, settled console that had printed less
	 * than a screenful — sweeping `seq 1 N` at 100x30, N=1 came back 6,931 B and N=4
	 * 8,505 B, both refused and both logged as "came back blank", and a bare prompt was
	 * refused at 9,655 B. A small output is the common case for an agent looking at a
	 * TUI, so a sparse frame must be photographed rather than refused.
	 */
	const sparseWindow = fakeWindow({
		frames: [image(9_655, { shape: "sparse" })],
	});
	const { host: sparseHost } = hostWithWindow({ window: sparseWindow });
	const sparseSurface = await createSurface(sparseHost);
	sparseHost.setDisplayed(sparseSurface.surface);
	sparseHost.setContentRect(
		sparseSurface.surface,
		contentReport({ x: 0, y: 0, width: 843, height: 480 }),
	);
	const sparseShot = await sparseHost.screenshot(sparseSurface.surface);
	assert.equal(sparseShot.rendered, "displayed");
	assert.equal(
		sparseWindow.captured.length,
		1,
		"a bare prompt's worth of content is accepted on the first attempt",
	);

	/*
	 * Q-6, from the other side: the old predicate accepted any frame with ONE pixel that
	 * differed, so a glyph-free two-solid-band frame passed as that surface's screenshot
	 * (measured 4,417-5,628 B over four rounds). Two colours is a field, not a terminal,
	 * however many pixels the second colour covers — and a four-pixel speck is not a
	 * screenshot of anything either.
	 */
	for (const shape of ["bands", "speck"]) {
		const refusedWindow = fakeWindow({
			frames: [image(45_000, { shape }), image(45_000, { shape })],
		});
		const { host: refusedHost } = hostWithWindow({ window: refusedWindow });
		const refused = await createSurface(refusedHost);
		refusedHost.setDisplayed(refused.surface);
		refusedHost.setContentRect(
			refused.surface,
			contentReport({ x: 0, y: 0, width: 843, height: 480 }),
		);
		await assert.rejects(
			() => refusedHost.screenshot(refused.surface),
			(error) =>
				error.code === "capture_unavailable" &&
				/frame twice/.test(error.message ?? ""),
			`a ${shape} frame is refused`,
		);
	}

	// No pane displaying it: the OFFSCREEN path, which is a faithful reconstruction
	// from the record rather than a photograph - and says so.
	host.setDisplayed(null);
	const demanded = [];
	const offscreenHost = hostWithWindow({
		captureOffscreen: async (request) => {
			demanded.push(request);
			return {
				png: Buffer.alloc(40_100, 7),
				renderer: "dom",
				attempts: 1,
			};
		},
	});
	const offscreen = await createSurface(offscreenHost.host);
	const reconstructed = await offscreenHost.host.screenshot(offscreen.surface);
	assert.equal(reconstructed.rendered, "offscreen");
	assert.equal(reconstructed.renderer, "dom");
	assert.equal(reconstructed.attempts, 1);
	assert.equal(reconstructed.live, true);
	// The seam is handed the RECORD's own bytes and the record's grid, which is what
	// makes a frame a function of its declared inputs (design 13.3).
	assert.equal(demanded.length, 1);
	assert.equal(demanded[0].cols, DEFAULT_COLS);
	assert.equal(demanded[0].rows, DEFAULT_ROWS);
	assert.ok(demanded[0].bytes instanceof Uint8Array);

	// And a host with no capture view answers the typed refusal rather than a frame
	// of something else, which is what the pane's own tests run against.
	await assert.rejects(
		() => host.screenshot(created.surface),
		(error) => error.code === "capture_unavailable",
	);
});

test("close signals, waits out the grace, and reports the exit code it caused", async () => {
	const { host, spawned } = hostWithWindow();
	const created = await createSurface(host);
	const pty = spawned[0].pty;
	// A process that honours SIGTERM: the exit arrives while the close is waiting.
	const closed = host.close(created.surface, { kill: true });
	await ticks(5);
	pty.exit(143);
	assert.deepEqual(await closed, { closed: true, exit_code: 143 });
	assert.deepEqual(pty.signals, ["SIGTERM"]);
	assert.equal(host.list().length, 0);
});

test("a process that ignores SIGTERM is escalated, and the close still answers", async () => {
	const { host, spawned } = hostWithWindow();
	const created = await createSurface(host);
	const closed = host.close(created.surface, { kill: true });
	const result = await closed;
	// No exit code, because nothing reported one: the surface is closed and the call
	// answers rather than waiting out a process that is not coming back.
	assert.deepEqual(result, { closed: true });
	assert.deepEqual(spawned[0].pty.signals, ["SIGTERM", "SIGKILL"]);
	// The bound is what keeps a wedged process from holding the RPC call open.
	assert.ok(CLOSE_GRACE_MS <= 5000);
});

test("closing a running surface without killing it is refused rather than orphaning a pty", async () => {
	const { host, spawned } = hostWithWindow();
	const created = await createSurface(host);
	await assert.rejects(
		() => host.close(created.surface, { kill: false }),
		(error) => error.code === "busy" && error.data.running === true,
	);
	assert.equal(host.list().length, 1);
	assert.deepEqual(spawned[0].pty.signals, []);
	// A surface whose process ALREADY exited closes with no signal, which is where
	// `kill: false` means what it says.
	spawned[0].pty.exit(0);
	await ticks(20);
	const closed = await host.close(created.surface, { kill: false });
	assert.deepEqual(closed, { closed: true, exit_code: 0 });
	assert.deepEqual(spawned[0].pty.signals, []);
});

/*
 * The close/dismiss distinction (#754), pinned where it can be executed: the pane
 * sends `{ retain: false }` for an ENDED surface and `{ kill: true }` for a running
 * one, and the two flags are not interchangeable. `retain: false` is what removes a
 * surface from the retained registry - the thing that makes a dismissed ended tab
 * stay gone across a relaunch, which is issue #754's own repro - while a close that
 * says nothing runs the surface's policy (the `close` docstring's "a user may close
 * a surface and keep its history"), so the retained record survives for the next
 * launch to replay (design 6.7).
 */
test("a dismissed ended surface's history is removed, so a relaunch cannot restore it", async () => {
	const dir = scratch("console-dismiss-");
	const history = new ConsoleHistory(historyRoot(dir));
	const { host, spawned } = hostWithWindow({ history });
	const created = await createSurface(host, { retain: true, origin: "user" });
	spawned[0].pty.emit("last words\r\n");
	await ticks(30);
	spawned[0].pty.exit(0);
	await ticks(20);
	// The state the strip's dismiss control acts on:ended, still listed, history on
	// disk (retained), so a relaunch WOULD restore it.
	assert.equal(host.list().length, 1);
	assert.equal(host.list()[0].running, false);
	assert.equal(history.list("session-1").length, 1);
	const closed = await host.close(created.surface, { retain: false });
	assert.deepEqual(closed, { closed: true, exit_code: 0 });
	assert.equal(host.list().length, 0);
	assert.equal(
		history.list("session-1").length,
		0,
		"the dismissal left the history a relaunch would restore",
	);
});

test("a running surface's kill keeps the retained history a dismissal would remove", async () => {
	const dir = scratch("console-close-keep-");
	const history = new ConsoleHistory(historyRoot(dir));
	const { host, spawned } = hostWithWindow({ history });
	const created = await createSurface(host, { retain: true, origin: "user" });
	spawned[0].pty.emit("kept\r\n");
	await ticks(30);
	const closed = host.close(created.surface, { kill: true });
	await ticks(5);
	spawned[0].pty.exit(143);
	assert.deepEqual(await closed, { closed: true, exit_code: 143 });
	assert.deepEqual(spawned[0].pty.signals, ["SIGTERM"]);
	assert.equal(host.list().length, 0);
	assert.equal(
		history.list("session-1").length,
		1,
		"a close that names no retain policy dropped a retained surface's history",
	);
	assert.ok(
		readFileSync(logPath(historyRoot(dir), "session-1", created.surface))
			.toString("utf8")
			.includes("kept"),
	);
});

test("reveal: open is downgraded when the window is not focused, and never asks to raise it", async () => {
	const { host } = hostWithWindow({ window: fakeWindow({ focused: false }) });
	const created = await createSurface(host, { reveal: "open" });
	assert.equal(created.reveal, "none");
	assert.equal(created.revealed, false);

	const reveals = [];
	const focused = hostWithWindow({
		window: fakeWindow({ focused: true }),
		onReveal: (request) => reveals.push(request),
	});
	const asked = await createSurface(focused.host, { reveal: "open" });
	assert.equal(asked.reveal, "open");
	assert.equal(asked.revealed, true);
	assert.deepEqual(reveals, [
		{ surface: asked.surface, sessionId: "session-1", mode: "open" },
	]);
	// `session` is forwarded rather than resolved: whether the app is displaying that
	// session is a question only the renderer can answer.
	const forwarded = await createSurface(focused.host, { reveal: "session" });
	assert.deepEqual(reveals.at(-1).mode, "session");
	assert.equal(forwarded.revealed, true);
});

/* ----------------------------------------------------------------- history */

test("history round-trips a surface's bytes and its parameters", () => {
	const dir = scratch();
	const root = historyRoot(dir);
	const history = new ConsoleHistory(root);
	const surface = "con:1:nonce";
	const meta = {
		surface,
		session_id: "session-1",
		origin: "user",
		command: "zsh",
		argv: ["-f"],
		cwd: "/tmp",
		cols: 100,
		rows: 30,
		created_at: 1,
		last_seen_at: 2,
		exit_code: null,
		exit_signal: null,
		end_reason: null,
		truncated: false,
		exit_epoch: 0,
	};
	history.writeMeta(meta);
	history.append(
		"session-1",
		surface,
		new TextEncoder().encode("hello\r\n"),
		meta,
	);
	const loaded = history.load("session-1", surface);
	assert.equal(new TextDecoder().decode(loaded.bytes), "hello\r\n");
	assert.deepEqual(loaded.meta, meta);
	assert.equal(history.list().length, 1);
	assert.equal(history.list("session-2").length, 0);

	// The modes are the discovery record's, asserted with `stat` rather than with
	// intent: a terminal's bytes are as private as the key that unlocks the socket.
	assert.equal(
		statSync(logPath(root, "session-1", surface)).mode & 0o777,
		HISTORY_FILE_MODE,
	);
	assert.equal(
		statSync(join(root, fileStem("session-1"))).mode & 0o777,
		HISTORY_DIR_MODE,
	);
	history.remove("session-1", surface);
	assert.equal(history.load("session-1", surface), null);
});

test("a read creates nothing, and a handle with a colon is a legal filename", () => {
	const dir = scratch();
	const root = historyRoot(dir);
	const history = new ConsoleHistory(root);
	assert.deepEqual(history.list(), []);
	assert.equal(history.load("session-1", "con:1:nonce"), null);
	// THE rule the bridge's and the UI host's state modules both state: a read is
	// pure path arithmetic, so a listing on a machine with no history leaves no
	// directory for the next launch to find.
	assert.equal(existsSync(root), false);
	assert.equal(fileStem("con:1:abc-def"), "con_1_abc-def");
});

test("a log past the rotate bound is rewritten to the retained window, and says so", () => {
	const dir = scratch();
	const root = historyRoot(dir);
	const history = new ConsoleHistory(root);
	const surface = "con:2:nonce";
	const meta = {
		surface,
		session_id: "session-1",
		origin: "user",
		command: "zsh",
		argv: [],
		cwd: "/tmp",
		cols: 100,
		rows: 30,
		created_at: 1,
		last_seen_at: 1,
		exit_code: null,
		exit_signal: null,
		end_reason: null,
		truncated: false,
		exit_epoch: 0,
	};
	history.writeMeta(meta);
	// One append past the rotate bound, which is twice the retained window.
	const chunk = Buffer.alloc(HISTORY_ROTATE_BYTES + 1, 0x61);
	const result = history.append("session-1", surface, chunk, meta);
	assert.equal(result.rotated, true);
	assert.equal(meta.truncated, true);
	const size = statSync(logPath(root, "session-1", surface)).size;
	assert.ok(size <= RETAIN_BYTES, `the rotated file is ${size} bytes`);
	assert.ok(size > 0);
	// And the sidecar on disk carries the flag, because that is the only place it is
	// durable across a relaunch.
	assert.equal(history.load("session-1", surface).meta.truncated, true);
});

test("the history GC removes what is older than the window and counts it", () => {
	const dir = scratch();
	const root = historyRoot(dir);
	const history = new ConsoleHistory(root, { now: () => 1_800_000_000 });
	for (const session of ["old-session", "new-session"]) {
		history.writeMeta({
			surface: `con:1:${session}`,
			session_id: session,
			origin: "user",
			command: "zsh",
			argv: [],
			cwd: "/tmp",
			cols: 100,
			rows: 30,
			created_at: 1,
			last_seen_at: 1,
			exit_code: null,
			truncated: false,
		});
		history.append(
			session,
			`con:1:${session}`,
			new TextEncoder().encode("x"),
			{},
		);
	}
	// Age one session's files past the window rather than waiting 30 days for it, and
	// stamp the other with the injected clock's own now — the real mtimes are neither
	// side of a clock this test made up.
	const oldDir = join(root, fileStem("old-session"));
	const newDir = join(root, fileStem("new-session"));
	const past = (1_800_000_000 - 40 * 24 * 60 * 60) * 1000;
	const present = 1_800_000_000 * 1000;
	for (const file of ["con_1_old-session.json", "con_1_old-session.log"]) {
		utimesSync(join(oldDir, file), new Date(past), new Date(past));
	}
	for (const file of ["con_1_new-session.json", "con_1_new-session.log"]) {
		utimesSync(join(newDir, file), new Date(present), new Date(present));
	}
	const report = history.collect(30);
	assert.deepEqual(report.removedSessions, [fileStem("old-session")]);
	assert.equal(report.removedSurfaces, 1);
	assert.equal(existsSync(oldDir), false);
	assert.equal(history.list().length, 1);
});

/* ----------------------------------------------------------------- the wire */

test("the console's names are in the wire's closed lists, and its budget is total", () => {
	for (const method of CONSOLE_METHODS) {
		assert.ok(METHODS.includes(method), `${method} is in METHODS`);
		assert.equal(typeof COMMAND_TIMEOUTS_S[method], "number", method);
		assert.equal(typeof CONSOLE_COMMAND_TIMEOUTS_S[method], "number", method);
		assert.ok(isConsoleDispatchMethod(method));
	}
	for (const code of CONSOLE_ERROR_CODES) {
		assert.ok(
			ERROR_CODES.includes(code),
			`${code} is in the shared vocabulary, or the session's model drops the frame`,
		);
	}
	assert.equal(PROTO_VERSION, 1);
});

test("the dispatcher validates params at the boundary", async () => {
	const { host } = hostWithWindow();
	const created = await dispatchConsole(host, "console_create", {
		session_id: "session-1",
		cols: 120,
		rows: 40,
	});
	assert.equal(created.cols, 120);
	assert.equal(isConsoleDispatchMethod("console_create"), true);

	// An out-of-range grid is refused WITH the clamp it would have applied: a caller
	// that asked for 10 columns is told, not silently given 40. §10.6's key for this
	// code is the nested `clamp`; the requested grid is in the message.
	await assert.rejects(
		() =>
			dispatchConsole(host, "console_resize", {
				surface: created.surface,
				cols: 10,
				rows: 40,
			}),
		(error) =>
			error.code === "invalid_grid" &&
			error.data.clamp.cols === MIN_COLS &&
			error.message.includes("10x40"),
	);
	await assert.rejects(
		() =>
			dispatchConsole(host, "console_create", {
				session_id: "session-1",
				cols: 9000,
				rows: 40,
			}),
		(error) => error.code === "invalid_grid",
	);
	await assert.rejects(
		() => dispatchConsole(host, "console_status", {}),
		(error) => error.code === "surface_unavailable",
	);
	await assert.rejects(
		() => dispatchConsole(host, "console_close", { surface: 7 }),
		(error) => error.code === "surface_unavailable",
	);
	await assert.rejects(
		() =>
			dispatchConsole(host, "console_read", {
				surface: created.surface,
				mode: "screen",
			}),
		(error) => error.code === "internal",
	);
	await assert.rejects(
		() =>
			dispatchConsole(host, "console_input", {
				surface: created.surface,
				bytes: [1, 300],
			}),
		(error) => error.code === "internal",
	);
	// A call with neither text nor bytes names the reason a `secret_ref` is not
	// enough on this side: the tool resolves it before the call.
	await assert.rejects(
		() =>
			dispatchConsole(host, "console_input", {
				surface: created.surface,
				secret_ref: "SUDO_PASSWORD",
			}),
		(error) => error.message.includes("secret_ref"),
	);
	await assert.rejects(
		() =>
			dispatchConsole(host, "console_create", {
				session_id: "session-1",
				env: { A: 1 },
			}),
		(error) => error.code === "internal",
	);
	await assert.rejects(
		() =>
			dispatchConsole(host, "console_screenshot", {
				surface: created.surface,
				format: "jpeg",
			}),
		(error) => error.code === "unsupported_method",
	);
	await assert.rejects(
		() =>
			dispatchConsole(host, "console_keys", {
				surface: created.surface,
				keys: [],
			}),
		(error) => error.code === "unknown_key",
	);
	await assert.rejects(
		() =>
			dispatchConsole(host, "console_secure", {
				surface: created.surface,
				on: "yes",
			}),
		(error) => error.code === "internal",
	);
	// The list is scoped to a session when asked, and answers the count with it.
	const listing = await dispatchConsole(host, "console_list", {
		session_id: "session-1",
	});
	assert.equal(listing.count, 1);
	assert.equal((await dispatchConsole(host, "console_list", {})).count, 1);
	assert.equal(
		(await dispatchConsole(host, "console_list", { session_id: "other" }))
			.count,
		0,
	);
});

/** The app's own routing, mirrored: console names to the console, everything else
 * to the browser host. `src/main/browser/index.ts` is the real one, and the rig
 * drives THAT; this copy exists so the wire cells below can run in-process. */
function routeToConsole(host, enabled = true) {
	return async (method, params) => {
		if (!isConsoleDispatchMethod(method))
			throw new Error(`not a console method: ${method}`);
		if (!enabled) {
			throw new BrowserHostError(
				"console_unavailable",
				"this app's console is not available (disabled): the kill switch is off",
				{ reason: "disabled" },
			);
		}
		return dispatchConsole(host, method, params);
	};
}

async function post(port, key, body) {
	const response = await fetch(`http://127.0.0.1:${port}${RPC_PATH}`, {
		method: "POST",
		headers: { "content-type": "application/json", [KEY_HEADER]: key },
		body: JSON.stringify(body),
	});
	return { status: response.status, body: await response.json() };
}

for (const recreate of [false, true]) {
	test(`console retained history ${recreate ? "explicit host recreation" : "same-host RPC rebind"} preserves identity across a competing creator`, async () => {
		// Fake PTYs/windows, real production host, history and loopback RPC. These
		// scenarios distinguish possible transitions; neither attributes the live
		// operator's observed refusal to restoration or a particular writer.
		const dir = scratch("console-persist-race-");
		writeFileSync(
			join(dir, "config.yml"),
			"values:\n  console:\n    max_live: 32\n    max_owner: 8\n    user_reserved: 4\n",
		);
		const history = new ConsoleHistory(historyRoot(dir));
		const native = globalThis.__consoleRootFakeNative;
		const frame = { url: "http://localhost/index.html" };
		const window_ = {
			isDestroyed: () => false,
			isFocused: () => false,
			webContents: { mainFrame: frame, send: () => {} },
		};
		const spawned = [];
		let startup = null;
		let server = null;
		const key = "synthetic-history-race-key";
		let id = 0;
		const launch = () =>
			startConsoleHost({
				window: window_,
				expectedUrl: frame.url,
				appVersion: "history-fixture",
				configDir: dir,
				userShellPath: { resolve: async () => null },
				log: () => {},
				spawn: (options) => {
					const pty = new FakePty(options);
					spawned.push(pty);
					return pty;
				},
			});
		const bind = () =>
			startRpcServer({
				key,
				dispatch: (method, params) => startup.dispatch(method, params),
				capabilities: () => ({ console: true }),
			});
		const rpc = async (method, params) => {
			const result = await post(server.port, key, {
				id: String(++id),
				method,
				params,
			});
			assert.equal(result.status, 200);
			return result.body;
		};
		const ok = async (method, params) => {
			const body = await rpc(method, params);
			assert.equal(body.ok, true, JSON.stringify(body));
			return body.result;
		};
		const archives = [];
		globalThis.__consoleRootFakeNative = true;
		try {
			startup = await launch();
			assert.equal(startup.ok, true);
			assert.equal(
				startup.registry.policy.maxLive,
				32,
				"private fixture uses the actual supported config reader, not a cap bypass",
			);
			server = await bind();
			for (let index = 0; index < 32; index++) {
				const session_id = `synthetic-history-owner-${index}`;
				const created = await ok("console_create", {
					session_id,
					retain: true,
				});
				const pty = spawned.at(-1);
				pty.emit(`retained archive ${index}\r\n`);
				await startup.registry
					.require(created.surface)
					.runtime.emulator.whenIdle();
				pty.exit(index % 3);
				await ok("console_status", { session_id, surface: created.surface });
				const path = logPath(historyRoot(dir), session_id, created.surface);
				archives.push({
					session_id,
					surface: created.surface,
					path,
					bytes: readFileSync(path),
					exitCode: index % 3,
				});
			}
			const initialHost = startup.host;
			const epoch = startup.counts().hostEpoch;
			if (recreate) {
				for (const archive of archives)
					await ok("console_close", {
						session_id: archive.session_id,
						surface: archive.surface,
						retain: true,
						kill: false,
					});
				assert.equal(startup.registry.count(), 0);
				assert.equal(
					history.listMetadata().length,
					32,
					"explicit close retains all disk identities",
				);
			}
			await server.close();
			server = null;
			if (recreate) {
				await startup.stop();
				startup = null;
				startup = await launch();
				assert.equal(startup.ok, true);
				assert.notEqual(startup.host, initialHost);
				assert.notEqual(startup.counts().hostEpoch, epoch);
			} else {
				assert.equal(
					startup.host,
					initialHost,
					"endpoint rebind is not host recreation or history restoration",
				);
				assert.equal(startup.counts().hostEpoch, epoch);
			}
			server = await bind();
			assert.equal(
				spawned.length,
				32,
				"restoration/rebind spawns no additional PTY",
			);
			assert.equal(startup.counts().live, 0);
			assert.equal(startup.counts().archived, 32);
			const competing = await ok("console_create", {
				session_id: "synthetic-competing-owner",
				retain: true,
			});
			const root = await ok("console_create", {
				session_id: "synthetic-root-owner",
				retain: true,
			});
			assert.notEqual(competing.surface, root.surface);
			assert.equal(
				startup.counts().live,
				2,
				"32 archived identities do not consume live admission",
			);
			for (const archive of archives) {
				const status = await ok("console_status", {
					session_id: archive.session_id,
					surface: archive.surface,
				});
				assert.equal(status.running, false);
				assert.equal(status.exit_code, archive.exitCode);
				const read = await ok("console_read", {
					session_id: archive.session_id,
					surface: archive.surface,
					mode: "viewport",
				});
				assert.ok(read.text.includes(archive.bytes.toString().trim()));
				assert.deepEqual(readFileSync(archive.path), archive.bytes);
			}
			const metrics = await ok("console_resources", {});
			assert.equal(metrics.host_epoch, startup.counts().hostEpoch);
			assert.equal(metrics.started_at, startup.counts().startedAt);
			assert.equal(typeof metrics.generation, "number");
			assert.equal(typeof metrics.sampled_at, "number");
			// Genuine live pressure still refuses: trusted user creators fill the
			// remaining slots without disguising archived records as running ones.
			while (startup.counts().live < 31)
				startup.host.create({
					sessionId: "synthetic-user",
					origin: "user",
					retain: true,
				});
			const sampled = await ok("console_resources", {});
			assert.equal(sampled.resources.ptys, 31);
			startup.host.create({
				sessionId: "synthetic-interleaving-user",
				origin: "user",
				retain: true,
			});
			assert.equal(
				startup.counts().hostEpoch,
				sampled.host_epoch,
				"same host, one creator after the sample; no implied restore",
			);
			const refusal = await rpc("console_create", {
				session_id: "synthetic-root-owner",
				retain: true,
			});
			assert.equal(refusal.ok, false);
			assert.equal(refusal.error.code, "tab_limit");
			assert.equal(refusal.error.data.scope, "app");
			assert.equal(refusal.error.data.limit, 32);
			assert.equal(refusal.error.data.metrics.host_epoch, metrics.host_epoch);
			assert.ok(
				spawned.every((pty) => pty.signals.length === 0),
				"neither admission nor completed retain-close terminates an existing PTY",
			);
			for (const archive of archives)
				assert.deepEqual(readFileSync(archive.path), archive.bytes);
		} finally {
			if (server) await server.close();
			if (startup) await startup.stop();
			globalThis.__consoleRootFakeNative = native;
		}
	});
}

test("the console rides the existing endpoint: a create -> read -> resize -> close round trip over real HTTP", async () => {
	const { host, spawned } = hostWithWindow();
	const key = "console-test-key";
	const server = await startRpcServer({
		key,
		dispatch: (method, params) => routeToConsole(host)(method, params),
		capabilities: () => ({ console: true }),
	});
	try {
		const created = await post(server.port, key, {
			id: "1",
			method: "console_create",
			params: { session_id: "session-1", cols: 100, rows: 30 },
		});
		assert.equal(created.status, 200);
		assert.equal(created.body.ok, true);
		const surface = created.body.result.surface;

		spawned[0].pty.emit("ready\r\n");
		await ticks(30);
		const read = await post(server.port, key, {
			id: "2",
			method: "console_read",
			params: { surface, mode: "viewport" },
		});
		assert.equal(read.body.ok, true);
		assert.ok(read.body.result.text.includes("ready"));

		const resized = await post(server.port, key, {
			id: "3",
			method: "console_resize",
			params: { surface, cols: 120, rows: 40 },
		});
		assert.deepEqual(resized.body.result, { cols: 120, rows: 40 });
		assert.deepEqual(spawned[0].pty.resizes.at(-1), { cols: 120, rows: 40 });

		const listed = await post(server.port, key, {
			id: "4",
			method: "console_list",
			params: {},
		});
		assert.equal(listed.body.result.count, 1);
		assert.equal(listed.body.result.surfaces[0].surface, surface);

		const closed = post(server.port, key, {
			id: "5",
			method: "console_close",
			params: { surface, kill: true },
		});
		await ticks(5);
		spawned[0].pty.exit(0);
		assert.deepEqual((await closed).body.result, {
			closed: true,
			exit_code: 0,
		});

		// The four safety rules still hold for the console's methods, because they are
		// the SAME endpoint (design 10.1): a wrong key is a 401 with no detail, and a
		// missing key is the same.
		const wrongKey = await post(server.port, "not-the-key", {
			id: "6",
			method: "console_list",
			params: {},
		});
		assert.equal(wrongKey.status, 401);
		assert.deepEqual(wrongKey.body, { detail: "unauthorized" });
		// A console-namespaced name this host does not know is a TYPED version-skew
		// refusal rather than a transport status: the namespace is new, so "a client
		// newer than this app" is the expected direction, and a caller can act on a
		// code (design 10.6).
		const skew = await post(server.port, key, {
			id: "7",
			method: "console_frobnicate",
			params: {},
		});
		assert.equal(skew.status, 200);
		assert.equal(skew.body.ok, false);
		assert.equal(skew.body.error.code, "unsupported_method");
		assert.equal(skew.body.error.data.method, "console_frobnicate");
		// An unknown BROWSER method keeps its existing behaviour: the released
		// extension's expectations are the one thing a new host may not change.
		const browserTypo = await post(server.port, key, {
			id: "8",
			method: "open_tab",
			params: {},
		});
		assert.equal(browserTypo.status, 422);

		const health = await fetch(`http://127.0.0.1:${server.port}/health`);
		const healthBody = await health.json();
		assert.equal(healthBody.console, true);
		assert.equal(healthBody.host, "ui");
		assert.equal(healthBody.pid, process.pid);
	} finally {
		await server.close();
	}
});

test("with the console off, a console method is a typed refusal naming the condition", async () => {
	const { host } = hostWithWindow();
	const server = await startRpcServer({
		key: "key",
		dispatch: (method, params) => routeToConsole(host, false)(method, params),
		capabilities: () => ({ console: false }),
	});
	try {
		const refused = await post(server.port, "key", {
			id: "1",
			method: "console_list",
			params: {},
		});
		assert.equal(refused.body.ok, false);
		assert.equal(refused.body.error.code, "console_unavailable");
		assert.equal(refused.body.error.data.reason, "disabled");
		const health = await fetch(`http://127.0.0.1:${server.port}/health`);
		assert.equal((await health.json()).console, false);
	} finally {
		await server.close();
	}
});

/* ------------------------------------------------------------- renderer IPC */

test("every channel in the namespace's list is registered, and the sender is checked", async () => {
	ipcMain.reset();
	const { host } = hostWithWindow();
	const window = {
		isDestroyed: () => false,
		webContents: {
			mainFrame: { url: "file:///app/index.html" },
			send: () => {},
		},
	};
	registerConsoleIpc({
		window: () => window,
		expectedUrl: "file:///app/index.html",
		host: () => host,
		log: () => {},
	});
	for (const channel of CONSOLE_IPC_CHANNELS) {
		assert.ok(ipcMain.handlers.has(channel), `${channel} has a handler`);
	}
	// The push channels are main -> renderer, so they are NOT invoke handlers; a
	// namespace whose two directions were enumerated together could not tell an
	// unhandled request from an unhandled push.
	for (const channel of CONSOLE_PUSH_CHANNELS) {
		assert.equal(ipcMain.handlers.has(channel), false, `${channel} is a push`);
	}

	const state = await ipcMain.handlers.get("console-state")({
		sender: window.webContents,
		senderFrame: window.webContents.mainFrame,
	});
	assert.equal(state.available, true);

	// A sender that is not this window's own main frame cannot use the namespace —
	// the same three-part check the browser's namespace makes (design 2.4).
	await assert.rejects(
		async () =>
			ipcMain.handlers.get("console-state")({
				sender: {},
				senderFrame: { url: "file:///app/index.html" },
			}),
		/cannot use the console/,
	);

	unregisterConsoleIpc();
	for (const channel of CONSOLE_IPC_CHANNELS) {
		assert.equal(ipcMain.handlers.has(channel), false);
	}
});

test("the pane's reports and the created surface are validated at the boundary", async () => {
	ipcMain.reset();
	const { host, spawned } = hostWithWindow();
	const window = {
		isDestroyed: () => false,
		webContents: {
			mainFrame: { url: "file:///app/index.html" },
			send: () => {},
		},
	};
	registerConsoleIpc({
		window: () => window,
		expectedUrl: "file:///app/index.html",
		host: () => host,
		log: () => {},
	});
	const event = {
		sender: window.webContents,
		senderFrame: window.webContents.mainFrame,
	};
	const call = (channel, ...args) =>
		ipcMain.handlers.get(channel)(event, ...args);

	/** A refusal, from a handler that may throw synchronously or reject. The IPC
	 * handlers are synchronous (the value is computed and returned), so a validator's
	 * refusal arrives as a throw rather than a rejection, and a test that assumed
	 * one shape would pass while asserting nothing about the other. */
	async function refusalOf(action) {
		try {
			await action();
		} catch (error) {
			return error;
		}
		throw new Error("expected a refusal");
	}

	const created = await call("console-create-surface", {
		sessionId: "session-1",
	});
	assert.ok(created.surface);
	// The origin is the app's to set, not the renderer's: a renderer that could name
	// it could claim an agent's caps or a user's retention default.
	assert.equal(host.list()[0].origin, "user");
	assert.match(
		(await refusalOf(() => call("console-create-surface", {}))).message,
		/sessionId/,
	);

	host.setDisplayed(created.surface);
	await call(
		"console-content-rect",
		created.surface,
		contentReport({ width: 843, height: 480 }),
	);
	// A zero cell size is a divisor, and it is refused rather than clamped: the clamp
	// would quietly turn an infinite column count into the ceiling.
	assert.match(
		(
			await refusalOf(() =>
				call(
					"console-content-rect",
					created.surface,
					contentReport({ cellWidth: 0 }),
				),
			)
		).message,
		/cellWidth/,
	);
	assert.match(
		(
			await refusalOf(() =>
				call(
					"console-content-rect",
					created.surface,
					contentReport({ width: 0 }),
				),
			)
		).message,
		/positive size/,
	);
	assert.match(
		(
			await refusalOf(() =>
				call("console-content-rect", created.surface, { contentRect: {} }),
			)
		).message,
		/contentRect/,
	);

	await call("console-input", created.surface, "typed by hand");
	await call("console-keys", created.surface, ["up"]);
	/*
	 * THE OPTIONAL `paste` (the ask card's suggested command): forwarded to the
	 * host's own bracketed-paste decision, and only as a boolean. The two-argument
	 * call stays a plain write; a non-object or non-boolean is refused, not coerced.
	 */
	const inputs = [];
	const realInput = host.input.bind(host);
	host.input = (surface, payload, actor) => {
		inputs.push({ payload, actor });
		return realInput(surface, payload, actor);
	};
	await call("console-input", created.surface, "plain");
	await call("console-input", created.surface, "pasted", { paste: true });
	await call("console-input", created.surface, "explicit", { paste: false });
	assert.deepEqual(inputs, [
		{ payload: { text: "plain" }, actor: "user" },
		{ payload: { text: "pasted", paste: true }, actor: "user" },
		{ payload: { text: "explicit" }, actor: "user" },
	]);
	assert.match(
		(
			await refusalOf(() =>
				call("console-input", created.surface, "x", { paste: "yes" }),
			)
		).message,
		/paste must be a boolean/,
	);
	assert.match(
		(await refusalOf(() => call("console-input", created.surface, "x", true)))
			.message,
		/options must be an object/,
	);
	host.input = realInput;
	assert.match(
		(await refusalOf(() => call("console-input", created.surface, 42))).message,
		/string/,
	);
	assert.match(
		(await refusalOf(() => call("console-keys", created.surface, "up")))
			.message,
		/list of names/,
	);
	await call("console-secure-toggle", created.surface, true);
	assert.equal(host.status(created.surface).secure, true);
	assert.match(
		(
			await refusalOf(() =>
				call("console-secure-toggle", created.surface, "on"),
			)
		).message,
		/boolean/,
	);
	await call("console-secure-toggle", created.surface, false);

	// The subscription answers the two-step in one call: what to replay, and where
	// the live frames resume from.
	const subscribed = await call("console-subscribe", created.surface, 0);
	assert.equal(subscribed.surface, created.surface);
	assert.equal(subscribed.from_byte, 0);
	assert.equal(typeof subscribed.replay_base64, "string");
	assert.equal(subscribed.truncated, false);
	await call("console-unsubscribe", created.surface);

	await call("console-close-pane");
	assert.equal(host.state().displayed_surface, null);
	await call("console-open-pane", created.surface);
	assert.equal(host.state().displayed_surface, created.surface);
	// A handle that is not a handle is refused rather than looked up.
	assert.match(
		(await refusalOf(() => call("console-open-pane", 7))).message,
		/string/,
	);

	/*
	 * The surface-close path through the channel, end to end inside one process:
	 * the refusal first (a kill-less close of a RUNNING surface is `busy` - main's
	 * own answer rather than a rule the renderer remembers), then the kill the
	 * pane's confirm sends, which removes the surface from the listing and reports
	 * the exit code it caused.
	 */
	const busy = await refusalOf(() =>
		call("console-close-surface", created.surface, { kill: false }),
	);
	assert.equal(busy.code, "busy");
	assert.match(busy.message, /still running/);
	assert.match(
		(
			await refusalOf(() =>
				call("console-close-surface", created.surface, { kill: "yes" }),
			)
		).message,
		/boolean/,
	);
	assert.equal(host.list().length, 1);
	const killed = call("console-close-surface", created.surface, {
		kill: true,
	});
	await ticks(5);
	spawned[0].pty.exit(143);
	assert.deepEqual(await killed, { closed: true, exit_code: 143 });
	assert.equal(host.list().length, 0);
	// A surface that is not a handle is refused by the same validator every other
	// handle on this namespace goes through.
	assert.match(
		(await refusalOf(() => call("console-close-surface", 7))).message,
		/string/,
	);
	unregisterConsoleIpc();
});

/* ------------------------------------------------------------------ record */

test("the record carries the console fields, and a record with no console says so", () => {
	const dir = scratch();
	const path = stateFilePath(dir);
	const withConsole = new BrowserStateWriter(
		path,
		() => ({
			tabs: 1,
			agentTabs: 1,
			profileDir: "/tmp/profile",
			console: true,
			consoleSurfaces: 2,
			consoleAgentSurfaces: 1,
			consoleHostEpoch: "11111111-1111-4111-8111-111111111111",
			consoleStartedAt: 1000,
			consoleGeneration: 7,
			consoleSampledAt: 1001,
		}),
		{
			appVersion: "0.0.0-test",
			instanceId: "22222222-2222-4222-8222-222222222222",
		},
	);
	withConsole.start(1234, "session-key");
	const written = JSON.parse(readFileSync(path, "utf8"));
	assert.equal(written.console, true);
	assert.equal(written.console_surfaces, 2);
	assert.equal(written.console_agent_surfaces, 1);
	assert.equal(
		written.console_host_epoch,
		"11111111-1111-4111-8111-111111111111",
	);
	assert.equal(written.console_started_at, 1000);
	assert.equal(written.console_generation, 7);
	assert.equal(written.console_sampled_at, 1001);
	assert.notEqual(written.console_host_epoch, written.instance_id);
	assert.equal(written.host, "ui");
	assert.equal(written.proto, PROTO_VERSION);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	withConsole.clear();

	// A facts object that knows nothing about the console publishes an honest "no
	// console" rather than an absent field: the harness's gate reads this file, and a
	// missing key must not read as an unknown state.
	const withoutConsole = new BrowserStateWriter(
		path,
		() => ({ tabs: 0, agentTabs: 0, profileDir: "" }),
		{ appVersion: "0.0.0-test" },
	);
	withoutConsole.start(1234, "session-key");
	const sparse = JSON.parse(readFileSync(path, "utf8"));
	assert.equal(sparse.console, false);
	assert.equal(sparse.console_surfaces, 0);
	withoutConsole.clear();
	assert.equal(existsSync(path), false);
});

/* --------------------------------------------------------------- pty seam */

test("the helper's exec bit is asserted and healed, and only when it is wrong", () => {
	const root = scratch("console-pty-");
	const target = { platform: "darwin", arch: "arm64" };
	const helper = join(root, "prebuilds", "darwin-arm64", "spawn-helper");
	mkdirSync(join(root, "prebuilds", "darwin-arm64"), { recursive: true });
	writeFileSync(
		join(root, "prebuilds", "darwin-arm64", "pty.node"),
		Buffer.alloc(8),
	);
	writeFileSync(helper, "#!/bin/sh\n");
	chmodSync(helper, 0o644);

	// The measured state of the published tarball: 0644, which fails the first spawn
	// with `posix_spawnp failed.` and which no install step fixes.
	assert.equal(statSync(helper).mode & 0o777, 0o644);
	const healed = ensureSpawnHelperExecutable(root, target);
	assert.equal(healed.healed, true);
	assert.equal(healed.mode, 0o644);
	assert.equal(healed.path, helper);
	assert.equal(statSync(helper).mode & 0o777, 0o755);
	// Idempotent: the second check finds it right and touches nothing.
	const second = ensureSpawnHelperExecutable(root, target);
	assert.equal(second.healed, false);
	assert.equal(second.mode, 0o755);
	assert.equal(helperStatus(second), "ready");

	// THE FILE THAT IS FORKED, not only the prebuild copy. A macOS app packed for the
	// Electron ABI is rebuilt into `build/Release`, the loader takes that module
	// (`lib/utils.js` order), and `posix_spawn` execs the helper beside it - so a heal
	// that repaired only `prebuilds/` would report a fixed file nothing runs, which is
	// the ZIP-delivered-update case this heal exists for.
	const rebuilt = scratch("console-pty-rebuilt-");
	const dirs = [
		join(rebuilt, "build", "Release"),
		join(rebuilt, "prebuilds", "darwin-arm64"),
	];
	for (const dir of dirs) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "pty.node"), Buffer.alloc(8));
		writeFileSync(join(dir, "spawn-helper"), "#!/bin/sh\n");
		chmodSync(join(dir, "spawn-helper"), 0o644);
	}
	const forked = ensureSpawnHelperExecutable(rebuilt, target);
	assert.equal(forked.path, join(dirs[0], "spawn-helper"));
	assert.equal(forked.healed, true);
	assert.deepEqual(
		forked.helpers.map((entry) => entry.path),
		dirs.map((dir) => join(dir, "spawn-helper")),
	);
	for (const dir of dirs) {
		assert.equal(statSync(join(dir, "spawn-helper")).mode & 0o777, 0o755);
	}

	// An absent helper is reported rather than thrown: the runtime heals what it can
	// and the packaged-tree proof is what fails a build over a missing one. On macOS
	// that absence is a defect the first spawn hits, and the status line says so.
	const missing = ensureSpawnHelperExecutable(
		scratch("console-pty-empty-"),
		target,
	);
	assert.equal(missing.path, null);
	assert.equal(missing.required, true);
	assert.equal(missing.reason, "no helper");
	assert.equal(helperStatus(missing), "without a helper");

	// On the platforms that fork NO helper - linux and win32, per node-pty's own
	// `binding.gyp` (`spawn-helper` is built under `OS=="mac"` only) and `pty.cc`
	// (`forkpty(3)` off Apple) - the same absence is how the console works there at
	// all. Reporting it as "without a helper" was a probe answering a question it could
	// not distinguish, and it printed on every Linux start.
	const linux = ensureSpawnHelperExecutable(scratch("console-pty-linux-"), {
		platform: "linux",
		arch: "x64",
	});
	assert.equal(linux.required, false);
	assert.equal(linux.path, null);
	assert.equal(linux.healed, false);
	assert.match(linux.reason ?? "", /forks none/);
	assert.equal(helperStatus(linux), "no helper needed on this platform");
	// A packaged path is probed where the bytes actually are. A mode probe that
	// ignored the rewrite would stat a file inside an archive, which cannot hold an
	// exec bit at all, and "heal" nothing.
	assert.equal(
		unpackedPath(
			"/Applications/Local Operator.app/Contents/Resources/app.asar/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
		),
		"/Applications/Local Operator.app/Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
	);
	assert.equal(
		unpackedPath("/tmp/plain/node_modules/node-pty"),
		"/tmp/plain/node_modules/node-pty",
	);
});

test("the runtime heal searches the directories node-pty's loader searches", () => {
	// Trap 1 has two halves - the pack step in `scripts/console-pack.mjs` and this
	// runtime heal - and each carries the loader's directory list, because that tree is
	// build tooling and must not be pulled into the app bundle. Both are pinned against
	// node-pty's own literal (here and in `console-pack.test.mjs`), so they cannot drift
	// apart without a test failing.
	const utils = join("node_modules", "node-pty", "lib", "utils.js");
	if (!existsSync(utils)) return; // a tree without the package cannot be asked
	const literal = readFileSync(utils, "utf8").match(
		/var dirs = \[([^\]]+)\]/,
	)?.[1];
	assert.ok(
		literal,
		"node-pty's loader still names its directories in one literal",
	);
	const loaderDirs = literal
		.replace(/process\.platform/g, "linux")
		.replace(/process\.arch/g, "x64")
		.replace(/["']/g, "")
		.replace(/\s*\+\s*/g, "")
		.split(",")
		.map((dir) => dir.trim());
	assert.deepEqual(
		nativeDirs("/root", { platform: "linux", arch: "x64" }).map((dir) =>
			relative("/root", dir),
		),
		loaderDirs,
	);
	// And the platform question that decides whether any of them must hold one.
	assert.equal(forksSpawnHelper("darwin"), true);
	assert.equal(forksSpawnHelper("linux"), false);
	assert.equal(forksSpawnHelper("win32"), false);
});

test("node-pty is required by NAME, because its own archive rewrite is not idempotent", () => {
	// A source-shape test, and deliberately so: the failure it prevents is invisible in
	// the dev tree and fatal in the packaged one. node-pty rewrites `app.asar` to
	// `app.asar.unpacked` inside `unixTerminal.js` before it looks for `spawn-helper`;
	// requiring it through the already-unpacked path makes that rewrite produce
	// `app.asar.unpacked.unpacked/spawn-helper`, and the first spawn dies
	// `posix_spawnp failed.` (measured on the packaged app by the proof rig's
	// `--packaged` cell). Every other layer here is blind to it, so a structural
	// assertion is what keeps a future refactor from "tidying" the load to a path.
	const source = readFileSync("src/main/console/pty.ts", "utf8");
	assert.match(source, /requireFrom\(PTY_PACKAGE\)/);
	assert.ok(
		!/requireFrom\(\s*(root|resolvePtyRoot\(\))/.test(source),
		"the load must not go through a resolved path",
	);
	assert.match(source, /const root = resolvePtyRoot\(\);/);
});

/* ---------------------------------------------------------------- retention */

test("the exit generation is bumped by the retention layer and survives a relaunch", async () => {
	const dir = scratch();
	const history = new ConsoleHistory(historyRoot(dir));
	const { host, spawned } = hostWithWindow({ history });
	const created = await createSurface(host, { retain: true, origin: "user" });
	const pty = spawned[0].pty;
	// §10.2 lists `exit_epoch` in `console_status`'s return shape and §7.3 says the
	// RETENTION LAYER owns the counter. A field the frozen table names but the code
	// never emits is the defect this cell exists to keep closed.
	assert.equal(host.status(created.surface).exit_epoch, 0);
	pty.emit("first\r\n");
	await ticks(30);
	pty.exit(5);
	await ticks(30);
	assert.equal(host.status(created.surface).exit_epoch, 1);

	// The counter's home is the sidecar, so it is asserted on the DOCUMENT the next
	// launch reads rather than on the running host's own field: a generation that
	// does not outlive the process cannot tell the second exit from the first.
	const sidecar = JSON.parse(
		readFileSync(
			sidecarPath(historyRoot(dir), "session-1", created.surface),
			"utf8",
		),
	);
	assert.equal(sidecar.exit_epoch, 1);
	host.dispose();

	// A relaunch: a fresh host restoring the same root, which is the state §7.3 is
	// about. It reads generation 1 rather than 0, and the retention layer's own
	// arithmetic for that surface's NEXT exit is 2 — which is what B's reopen path
	// resolves to when it runs a replayed surface again, and what §12.3's
	// `(surface, exit_epoch)` dedupe key depends on.
	const restored = hostWithWindow({ history });
	const loaded = history.list();
	assert.equal(loaded.length, 1);
	restored.host.restore(loaded[0].meta, loaded[0].bytes);
	assert.equal(restored.host.status(created.surface).exit_epoch, 1);
	assert.equal(history.nextExitEpoch("session-1", created.surface, 1), 2);
	// A generation can never move BACKWARDS, even if the sidecar write was lost: the
	// live value wins the max, so two exits cannot share one generation.
	assert.equal(history.nextExitEpoch("session-1", created.surface, 7), 8);
	// And a sidecar written before this field existed reads as 0 rather than NaN —
	// the normal state on a machine that ran an earlier build. The older document is
	// spelled with `undefined` because that is what one is: `JSON.stringify` omits
	// the key, exactly as the build that wrote it did.
	const legacy = { ...loaded[0].meta, exit_epoch: undefined };
	history.writeMeta(legacy);
	assert.equal(history.exitEpoch("session-1", created.surface), 0);
});

test("startup restores nine same-session agent histories without consuming the live quota", async () => {
	const history = new ConsoleHistory(historyRoot(scratch()));
	const { host, registry, spawned } = hostWithWindow({ history });
	try {
		for (let index = 1; index <= 9; index++) {
			const meta = {
				surface: `con:${index}:retainedHistory${index}`,
				session_id: "session-1",
				origin: "agent",
				command: "zsh",
				argv: [],
				cwd: "/isolated",
				cols: 80,
				rows: 24,
				created_at: 1,
				last_seen_at: index,
				exit_code: 0,
				truncated: false,
				exit_epoch: 1,
			};
			history.writeMeta(meta);
			history.append(
				meta.session_id,
				meta.surface,
				Buffer.from(`history ${index}\r\n`),
				meta,
			);
			host.restore(meta);
		}
		assert.equal(host.list().length, 9);
		assert.equal(spawned.length, 0);
		assert.equal(registry.agentCount("session-1"), 0);
		assert.ok(registry.list().every((entry) => entry.runtime === null));
		assert.match(
			(await host.read("con:9:retainedHistory9", "viewport")).text,
			/history 9/,
		);
		for (let index = 0; index < MAX_AGENT_SURFACES_PER_SESSION; index++)
			await createSurface(host);
		await assert.rejects(
			createSurface(host),
			(error) => error.code === "tab_limit" && error.data.scope === "session",
		);
		assert.equal(host.list().length, 17);
	} finally {
		host.dispose(false);
	}
});

test("retained history metadata does not consume live admission", () => {
	const registry = new ConsoleRegistry();
	const make = (live) =>
		registry.create({
			sessionId: "history-bound-session",
			origin: "agent",
			command: "zsh",
			argvTail: "",
			cwd: "/isolated",
			cols: 80,
			rows: 24,
			live,
			retain: true,
			sizing: "auto",
		});
	for (let index = 0; index < MAX_SURFACES_PER_APP + 1; index++) make(false);
	assert.equal(registry.agentCount("history-bound-session"), 0);
	make(true);
	assert.equal(registry.count(), MAX_SURFACES_PER_APP + 2);
	assert.equal(registry.liveCount(), 1);
	assert.equal(registry.agentCount("history-bound-session"), 1);
});

test("genuine exited agent surfaces preserve handles but release agent admissions", async () => {
	const { host, registry, spawned } = hostWithWindow();
	try {
		for (let index = 0; index < MAX_AGENT_SURFACES_PER_SESSION; index += 1)
			await createSurface(host);
		spawned[0].pty.exit(0);
		assert.equal(host.list()[0].running, false);
		assert.equal(host.list()[0].live, true);
		assert.equal(
			registry.agentCount("session-1"),
			MAX_AGENT_SURFACES_PER_SESSION - 1,
		);
		await createSurface(host);
		await assert.rejects(
			createSurface(host),
			(error) => error.code === "tab_limit" && error.data.scope === "session",
		);
	} finally {
		host.dispose();
	}
});

for (const fault of ["replay", "log", "attach-before", "attach-after"]) {
	for (const releaseFails of [false, true]) {
		test(`real restore acquisition remains owned across ${fault}, release retry=${releaseFails}`, async () => {
			const { ConsoleHistory, ConsoleRegistry, ByteLog } = mod;
			const dir = mkdtempSync(join(tmpdir(), "console-acquire-"));
			const root = join(dir, "run/ui-console/history");
			const history = new ConsoleHistory(root, { now: () => 1000 });
			for (let i = 1; i <= 2; i++) {
				const meta = {
					surface: `con:${i}:${"a".repeat(22)}`,
					session_id: "session-1",
					origin: "agent",
					command: "true",
					argv: ["true"],
					cwd: dir,
					cols: 80,
					rows: 24,
					created_at: 900,
					// History sorts newest first: acquisition two must be con:2,
					// independent of filesystem enumeration or sort stability.
					last_seen_at: 1000 - i,
					exit_code: 0,
					truncated: false,
					exit_epoch: 3,
				};
				history.writeMeta(meta);
				history.append(
					meta.session_id,
					meta.surface,
					Buffer.from(`preserved ${i}\r\n`),
					meta,
				);
			}
			const originals = readdirSync(join(root, "session-1")).map((name) => {
				const path = join(root, "session-1", name);
				return { path, bytes: readFileSync(path), mode: statSync(path).mode };
			});
			// A successful hydrate that then drains demotes through the normal flush,
			// which legitimately REWRITES the sidecar to the full current schema (the
			// old writer omitted keys the record now carries). That is persistence
			// working, not a leak, so the invariant is: the LOG bytes never change, and
			// the sidecar's identity fields (surface/session/created_at/exit_epoch)
			// survive. Capture the log bytes once; re-check them after every step.
			const logFiles = originals.filter((file) => file.path.endsWith(".log"));
			const assertLogsUnchanged = () => {
				for (const file of logFiles) {
					assert.deepEqual(readFileSync(file.path), file.bytes);
					assert.equal(statSync(file.path).mode, file.mode);
				}
			};
			const assertSidecarIdentityKept = (surface) => {
				const path = sidecarPath(root, "session-1", surface);
				const meta = JSON.parse(readFileSync(path, "utf8"));
				assert.equal(meta.surface, surface);
				assert.equal(meta.session_id, "session-1");
				assert.equal(meta.created_at, 900);
				assert.equal(meta.exit_epoch, 3);
			};
			const assertUnchanged = () => {
				assertLogsUnchanged();
				assertSidecarIdentityKept(`con:1:${"a".repeat(22)}`);
				assertSidecarIdentityKept(`con:2:${"a".repeat(22)}`);
			};
			const observations = [];
			const attach = ConsoleRegistry.prototype.attach;
			const append = ByteLog.prototype.append;
			let appendCalls = 0;
			let writeThrows = 0;
			let bridge;
			globalThis.__consoleRootFakeNative = true;
			globalThis.__consoleRootObserveEmulator = (emulator) => {
				const index = observations.length;
				const realWrite = emulator.write.bind(emulator);
				const realDispose = emulator.dispose.bind(emulator);
				const observation = {
					calls: 0,
					released: false,
					instrumentCleanup: 0,
					realDispose,
				};
				observations.push(observation);
				emulator.write = (bytes) => {
					if (index === 1 && fault === "replay") {
						writeThrows++;
						throw new Error("labelled replay after REAL acquire");
					}
					return realWrite(bytes);
				};
				emulator.dispose = () => {
					observation.calls++;
					if (index === 1 && releaseFails && observation.calls === 1)
						throw new Error("labelled exact-owner release failure");
					realDispose();
					observation.released = true;
				};
			};
			ConsoleRegistry.prototype.attach = function (surface, runtime) {
				const second = surface.startsWith("con:2:");
				if (second && fault === "attach-before")
					throw new Error("labelled attach before adoption");
				const result = attach.call(this, surface, runtime);
				if (second && fault === "attach-after")
					throw new Error("labelled attach after adoption");
				return result;
			};
			ByteLog.prototype.append = function (bytes) {
				appendCalls++;
				if (appendCalls === 2 && fault === "log")
					throw new Error("labelled log initialization");
				return append.call(this, bytes);
			};
			try {
				// Match the existing construction fixture explicitly: no helper from
				// another test's lexical scope, and never load/spawn a native PTY.
				const mainFrame = { url: "http://localhost/index.html" };
				const webContents = { mainFrame };
				bridge = await startConsoleHost({
					window: { isDestroyed: () => false, webContents },
					expectedUrl: mainFrame.url,
					appVersion: "root-acquisition-test",
					configDir: dir,
					spawn: () => {
						throw new Error("history must not spawn a PTY");
					},
					now: () => 1000,
					log: () => {},
				});
				// Startup restores METADATA only (design 7.3): the two retained surfaces
				// are adopted lazily, so the acquisitions under test now happen on the
				// READ that hydrates them, not at start.
				assert.equal(bridge.ok, true);
				assert.equal(observations.length, 0);
				// Hydrate newest first (con:1 then con:2), mirroring the restore order.
				await bridge.dispatch("console_read", {
					surface: `con:1:${"a".repeat(22)}`,
					mode: "viewport",
				});
				let hydrationError = null;
				try {
					await bridge.dispatch("console_read", {
						surface: `con:2:${"a".repeat(22)}`,
						mode: "viewport",
					});
				} catch (error) {
					hydrationError = error;
				}
				assert.ok(
					hydrationError,
					"the injected mid-init fault must surface from the hydrating read",
				);
				assert.match(
					[
						String(hydrationError?.message ?? ""),
						...(hydrationError?.errors ?? []).map((nested) =>
							String(nested?.message ?? nested),
						),
					].join(" "),
					/labelled/,
				);
				assert.equal(observations.length, 2);
				if (fault === "replay") assert.equal(writeThrows, 1);
				assertUnchanged();
				// The wrapper consumes structured evidence BEFORE the assertion.
				// rc1 alone is insufficient: a fixture ReferenceError is not the
				// original acquisition leak, and diagnostic finally is not cleanup.
				console.log(
					`ROOT_ACQUISITION_RECEIPT ${JSON.stringify({
						fault,
						releaseFails,
						allocated: observations.length,
						startupOk: bridge.ok,
						hydrationRejected: Boolean(hydrationError),
						writeThrows,
						disposeCalls: observations.map((item) => item.calls),
						released: observations.map((item) => item.released),
						historyUnchanged: true,
					})}`,
				);
				// BOTH genuine allocations had a product owner: the successful hydrate
				// (index 0) is still live, and the FAILED hydrate (index 1) released
				// itself through its own mid-init rollback rather than leaking a native
				// emulator the cap cannot see.
				assert.deepEqual(
					observations.map((item) => item.calls),
					[0, 1],
					"ROOT_ACQUISITION_LEAK: both genuine allocations must have product owners",
				);
				assert.deepEqual(
					observations.map((item) => item.released),
					[false, !releaseFails],
				);
				await bridge.stop();
				await bridge.stop();
				assert.deepEqual(
					observations.map((item) => item.calls),
					[1, releaseFails ? 2 : 1],
				);
				assert.ok(
					observations.every(
						(item) => item.released && item.instrumentCleanup === 0,
					),
				);
				assertUnchanged();
				console.log(
					`ROOT_ACQUISITION_COMPLETE ${JSON.stringify({
						fault,
						releaseFails,
						allocated: observations.length,
						disposeCalls: observations.map((item) => item.calls),
						allReleased: true,
						instrumentCleanup: 0,
						historyUnchanged: true,
					})}`,
				);
			} finally {
				ConsoleRegistry.prototype.attach = attach;
				ByteLog.prototype.append = append;
				globalThis.__consoleRootFakeNative = undefined;
				globalThis.__consoleRootObserveEmulator = undefined;
				// On red assertions, diagnostic release runs AFTER the verdict and
				// never increments product counters or supplies a passing receipt.
				for (const item of observations) {
					if (!item.released) {
						item.realDispose();
						item.instrumentCleanup++;
					}
				}
				try {
					await bridge?.stop();
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			}
		});
	}
}

test("optional startup rollback preserves history bytes and retries only exact failed runtime owners", async () => {
	const root = mkdtempSync(join(tmpdir(), "console-root-rollback-"));
	const dir = join(root, "run", "ui-console", "history");
	const history = new ConsoleHistory(dir);
	// ONE retained surface: the invariant under test is per-allocation (a failed
	// lazy hydrate owns and releases its own emulator), not the old nine-at-once
	// eager startup. Lazy hydration also keeps at most HISTORY_CACHE_ENTRIES (4)
	// live, so one surface keeps the LRU out of the assertion's way.
	const meta = {
		surface: "con:1:retainedHistory1",
		session_id: "session-1",
		origin: "agent",
		command: "zsh",
		argv: [],
		cwd: "/isolated",
		cols: 100,
		rows: 30,
		created_at: Date.now() / 1000,
		last_seen_at: Date.now() / 1000,
		exit_code: 0,
		exit_epoch: 7,
		truncated: false,
	};
	history.writeMeta(meta);
	history.append(
		meta.session_id,
		meta.surface,
		new TextEncoder().encode(`history ${meta.surface}\r\n`),
		meta,
	);
	const savedPath = logPath(dir, meta.session_id, meta.surface);
	const savedBytes = readFileSync(savedPath);
	const savedMode = statSync(savedPath).mode & 0o777;
	// Instrument the hydrate BEFORE its replay: `attach` runs inside `restore`
	// before the emulator write, so the write override is in place when the replay
	// that triggers the rollback happens. Attribute by surface so no global counter
	// can be fooled by another allocation.
	const releases = [];
	const attach = ConsoleRegistry.prototype.attach;
	let partialHost;
	ConsoleRegistry.prototype.attach = function (surface, runtime) {
		if (surface === meta.surface && runtime.archivedReplay) {
			const emulator = runtime.emulator;
			emulator.write = () => {
				throw new Error("labelled replay after REAL acquire");
			};
			const realDispose = emulator.dispose.bind(emulator);
			const counter = { calls: 0, released: false };
			releases.push(counter);
			emulator.dispose = () => {
				counter.calls += 1;
				if (counter.calls === 1)
					throw new Error("injected exact emulator release failure");
				realDispose();
				counter.released = true;
			};
		}
		return attach.call(this, surface, runtime);
	};
	globalThis.__consoleRootFakeNative = true;
	const mainFrame = { url: "http://localhost/index.html" };
	const webContents = { mainFrame };
	const owner = { isDestroyed: () => false, webContents };
	let startup;
	let stopped = false;
	try {
		startup = await startConsoleHost({
			window: owner,
			expectedUrl: mainFrame.url,
			appVersion: "root-test",
			configDir: root,
			spawn: () => {
				throw new Error("History restore must never spawn a PTY");
			},
			log: () => {},
		});
		// Startup restores METADATA only (design 7.3): the surface adopts with no
		// runtime, so the read below is what hydrates it — and the hydrate's own
		// mid-init failure is the acquisition rollback this test now covers.
		assert.equal(startup.ok, true);
		let hydrationFailure = null;
		try {
			await startup.dispatch("console_read", {
				surface: meta.surface,
				mode: "viewport",
			});
		} catch (error) {
			hydrationFailure = error;
		}
		assert.equal(releases.length, 1);
		// The mid-init failure released its own emulator EXACTLY once; the release
		// itself threw, so the failed owner is retained for stop() to retry.
		assert.equal(
			releases[0].calls,
			1,
			"the failed allocation is released once",
		);
		assert.ok(
			hydrationFailure,
			"the hydrate failure must surface from the read",
		);
		// The log bytes are untouched by a failed hydration: a rollback is not a
		// persistence event.
		assert.deepEqual(readFileSync(savedPath), savedBytes);
		assert.equal(statSync(savedPath).mode & 0o777, savedMode);
		await startup.stop();
		stopped = true;
		// stop() retries ONLY the retained failed owner, and the retry succeeds.
		assert.equal(releases[0].calls, 2, "stop retries the exact failed owner");
		assert.equal(releases[0].released, true);
		assert.deepEqual(readFileSync(savedPath), savedBytes);
	} finally {
		globalThis.__consoleRootFakeNative = false;
		ConsoleRegistry.prototype.attach = attach;
		// On red assertions ONLY: if stop() already ran it released the owner, so a
		// second dispose would be a double release. This finally is diagnostic release
		// for a mid-test failure, not cleanup for the passing path — and it must not
		// replace the real assertion error with its own.
		if (!stopped) {
			try {
				partialHost?.dispose(false);
			} catch {
				// Diagnostic only; the assertion above is the verdict.
			}
		}
		unregisterConsoleIpc();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a retained surface is replayed into a fresh record, and reads as not live", async () => {
	const dir = scratch();
	const root = historyRoot(dir);
	const history = new ConsoleHistory(root);
	const { host, spawned } = hostWithWindow({ history });
	const created = await createSurface(host, { retain: true, origin: "user" });
	spawned[0].pty.emit("history line\r\n");
	await ticks(30);
	spawned[0].pty.exit(7);
	await ticks(30);

	// A fresh host, as a relaunch would build it, restoring from the same root.
	const restored = hostWithWindow({ history });
	const loaded = history.list();
	assert.equal(loaded.length, 1);
	restored.host.restore(loaded[0].meta, loaded[0].bytes);
	const listing = restored.host.list()[0];
	// The handle survives the relaunch: it is what a caller holds.
	assert.equal(listing.surface, created.surface);
	assert.equal(listing.running, false);
	assert.equal(listing.exit_code, 7);
	assert.equal(listing.live, false);
	const read = await restored.host.read(created.surface, "viewport");
	assert.ok(read.text.includes("history line"));
	assert.equal(read.live, false);
	// A restore seeds the two facts only the sidecar has. `created_at` is the durable
	// record of when this surface was made, and a persist() that did not know it
	// rewrote "now" over it on the NEXT write — so the assertion is on the sidecar
	// after a close, not on the restore's own return value.
	const createdAt = loaded[0].meta.created_at;
	assert.ok(Number.isFinite(createdAt));
	restored.host.flush(created.surface);
	assert.equal(
		JSON.parse(
			readFileSync(
				sidecarPath(historyRoot(dir), "session-1", created.surface),
				"utf8",
			),
		).created_at,
		createdAt,
	);
	// A restored surface has no pty, so input is refused rather than silently
	// swallowed.
	await assert.rejects(
		() => restored.host.input(created.surface, { text: "x" }),
		(error) => error.code === "process_exited",
	);
});

/**
 * WHY THIS CELL IS A SOURCE READ AND NOT A SEAM INJECTION.
 *
 * Every other cell in this file builds the host's options itself, so it tests the
 * host against a wiring the app might never produce; that is the gap that let a
 * dropped option reach a built app. `consoleWiringDrift` reads the fields
 * `StartConsoleHostOptions` actually declares, and the keys the app's single call
 * site actually forwards, and fails by name on either half of the rule: a declared
 * field nobody decided about (it will default silently), or a field that must be
 * forwarded and is not. Run against the capture-view branch's pre-fix bytes this
 * cell fails naming `consoleCaptureUrl, preloadPath` — the two fields whose absence
 * made the live app answer `capture_unavailable` for every screenshot instead of
 * photographing a surface with no displayed pane.
 */
test("the app's one construction site forwards every console option the host must be given", () => {
	const drift = consoleWiringDrift({
		hostSource: readFileSync("src/main/console/index.ts", "utf8"),
		appSource: readFileSync("src/main/browser/index.ts", "utf8"),
		requiredOptions: [...CONSOLE_REQUIRED_OPTIONS],
		defaultedOptions: [...CONSOLE_DEFAULTED_OPTIONS],
	});
	assert.deepEqual(drift, { unclassified: [], missingAtCallSite: [] });
});

/**
 * The runtime half of the same rule, driven through the REAL entry point the app
 * calls rather than through the host's constructor: with a complete wiring it starts
 * (and here reports only this harness's own condition, node-pty resolving through
 * `import.meta.url`, which in the in-memory bundle is a `data:` URL), and each
 * omitted field fails the start by name instead of being tolerated.
 */
test("a wiring the caller did not supply fails the start by name, before any condition", async () => {
	const wiring = {
		window: { isDestroyed: () => false },
		expectedUrl: "local-operator://desktop",
		appVersion: "0.0.0-test",
		log: () => {},
	};
	const started = await startConsoleHost(wiring);
	assert.equal(started.ok, false);
	assert.equal(started.reason, "pty_unavailable");
	for (const field of CONSOLE_REQUIRED_OPTIONS) {
		const partial = { ...wiring };
		delete partial[field];
		await assert.rejects(
			() => startConsoleHost(partial),
			(error) => error.message.includes(`needs ${field}:`),
			`omitting ${field} started the host instead of failing`,
		);
	}
});

/*
 * A REFUSED START STILL ANSWERS THE RENDERER, and the reason it refuses is the
 * answer, not a crash report.
 *
 * This is the round-1 UX finding's U4 turned into a cell: with the console switched
 * off, the namespace was never registered at all, so the pane's first read rejected
 * with Electron's own "No handler registered for 'console-state'" and the pane put
 * that underneath a sentence telling the user to update Local Operator — advice to
 * reinstall an app that was working exactly as configured. The handler now exists on
 * every path and answers `available: false` with the refusal's own reason, which is
 * what lets the pane pick the right sentence.
 */
test("a refused start still answers a state read, with the reason it refused", async () => {
	// The frame object is the SAME reference the window reports, because that identity
	// is one of the checks: the shipped gate compares `event.senderFrame` with
	// `owner.webContents.mainFrame` rather than their urls.
	const mainFrame = { url: "http://localhost/index.html" };
	const webContents = { mainFrame };
	const window_ = { isDestroyed: () => false, webContents };
	ipcMain.handlers.clear();
	const started = await startConsoleHost({
		window: window_,
		expectedUrl: "http://localhost/index.html",
		appVersion: "0.0.0-test",
		log: () => {},
	});
	assert.equal(started.ok, false);

	const handler = ipcMain.handlers.get("console-state");
	assert.ok(
		handler,
		"the namespace is registered even though no host started, which is the whole point: an unregistered namespace is what produced the machine line",
	);
	const answer = await handler(
		{ sender: webContents, senderFrame: mainFrame },
		"session-1",
	);
	assert.equal(answer.available, false);
	assert.equal(answer.reason, started.reason);
	assert.equal(answer.detail, started.detail);
	assert.deepEqual(answer.surfaces, []);

	/*
	 * AND THE SENDER CHECK IS UNCHANGED: answering without a host must not become a
	 * way for a window that is not this app's to read the projection.
	 */
	await assert.rejects(
		// An ASYNC thunk, because the sender check throws BEFORE the handler returns a
		// promise: a synchronous throw from the argument is not something
		// `assert.rejects` compares, it is a failure of the assertion instead.
		async () =>
			await handler(
				{
					sender: { mainFrame: {} },
					senderFrame: { url: "https://elsewhere.example/" },
				},
				"session-1",
			),
		(error) => error.message.includes("cannot use the console"),
		"a stranger frame is refused even in the unanswered state",
	);
	await started.stop?.();
});

/* ------------------------------------------------- what "blank" means (Q-6, Q-7) */

test("hasTerminalContent answers about the picture, not about the PNG's size", () => {
	const bitmapFrom = (paint) => {
		const pixels = 512;
		const bitmap = Buffer.alloc(pixels * 4);
		paint(bitmap, pixels);
		return bitmap;
	};
	const ground = (bitmap) => bitmap.fill(0);

	// Nothing at all: not a frame.
	assert.equal(hasTerminalContent(Buffer.alloc(0)), false);
	// One flat field — the blank capture Q-2 measured at 1 distinct colour and 0 of
	// 427,200 sampled pixels off background.
	assert.equal(
		hasTerminalContent(bitmapFrom(ground)),
		false,
		"a uniform frame has no content",
	);
	// Two solid fields: Q-6's glyph-free frame, which the old predicate accepted because
	// a single differing pixel was enough.
	assert.equal(
		hasTerminalContent(
			bitmapFrom((bitmap, pixels) => {
				for (let i = pixels / 2; i < pixels; i++) {
					bitmap[i * 4] = 9;
					bitmap[i * 4 + 1] = 9;
					bitmap[i * 4 + 2] = 9;
					bitmap[i * 4 + 3] = 255;
				}
			}),
		),
		false,
		"two colours is a field, not a terminal",
	);
	// A speck: four pixels of detail in four values.
	assert.equal(
		hasTerminalContent(
			bitmapFrom((bitmap) => {
				for (let i = 1; i <= 4; i++) {
					bitmap[i * 4] = i * 40;
					bitmap[i * 4 + 3] = 255;
				}
			}),
		),
		false,
		"a handful of pixels is not a screenshot of anything",
	);
	// Q-7's case: a live console with a prompt's worth of content — few non-modal pixels,
	// but antialiased text, so many distinct values. It must be ACCEPTED.
	assert.equal(
		hasTerminalContent(
			bitmapFrom((bitmap) => {
				for (let i = 1; i <= 40; i++) {
					bitmap[i * 4] = (i * 7) % 256;
					bitmap[i * 4 + 1] = (i * 13) % 256;
					bitmap[i * 4 + 2] = (i * 29) % 256;
					bitmap[i * 4 + 3] = 255;
				}
			}),
		),
		true,
		"a sparse live console is content, which is the whole of Q-7",
	);
});

/**
 * THE CAPTURE VIEW'S TWO INVARIANTS, both of which code review round 1's B2 found broken.
 *
 * The shipped class is driven against the Electron stub, which models exactly what it
 * touches: a window whose `webContents` records what it was sent, and an `ipcMain` that can
 * be asked and ANSWERED (or deliberately not answered). The record is empty, which the
 * offscreen path accepts without the content guard, so the frame's bytes are not what this
 * test is about — the WINDOW is.
 *
 *   - a refused capture still arms the reap (it used to live for the life of the app);
 *   - a window that never answered the measurement handshake is asked again before it is
 *     trusted, so the next frame is sized from the cell it reports rather than from the
 *     8/16 defaults a failed handshake left behind — which is the silently-cropped frame
 *     the finding described.
 */
test("a capture view re-measures a window whose handshake failed, and reaps either way", async () => {
	ipcMain.reset();
	BrowserWindow.instances.length = 0;
	const view = new ConsoleCaptureView({
		url: "http://127.0.0.1:9/console-capture.html",
		preload: "/tmp/does-not-matter.js",
		log: () => {},
		// The bound is injected so a tripped one is reachable in a test rather than
		// after the production 30 s; the idle window stays long so nothing is reaped
		// under the assertions.
		settleTimeoutMs: 80,
		idleMs: 60_000,
	});
	const request = {
		surface: "con:1:abcdef",
		cols: 100,
		rows: 30,
		theme: null,
		bytes: new Uint8Array(0),
	};
	/**
	 * Wait until the view has SENT `channel` more times than `after`, and hand back the
	 * window it sent it to. The page is a stub, so an answer has to be delivered by the
	 * test — and the count is what keeps the second capture's answer from landing on the
	 * first capture's request.
	 */
	const awaitSend = async (channel, after) => {
		const deadline = Date.now() + 2_000;
		while (Date.now() < deadline) {
			const window = BrowserWindow.instances.at(-1);
			const sent =
				window?.webContents.sent.filter((m) => m.channel === channel).length ??
				0;
			if (sent > after) return window;
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		throw new Error(`the capture view never sent ${channel}`);
	};

	await assert.rejects(
		() => view.capture(request),
		(error) =>
			error.code === "capture_unavailable" &&
			/console-capture-measured/.test(error.message),
		"a handshake nobody answers trips the bound rather than hanging",
	);
	assert.equal(
		view.reapArmed,
		true,
		"a refused capture must still arm the reap (B2: it left the renderer alive with no timer)",
	);
	const window = BrowserWindow.instances.at(-1);
	assert.equal(
		window.contentSizes.length,
		0,
		"nothing is sized until the cell is known",
	);

	/*
	 * THE SECOND CAPTURE, answered with a cell that is NOT the default. Pre-fix this
	 * return was the live window straight away, so the grid was sized from the 8/16 the
	 * failed handshake left behind — 800x480 — and the frame was silently cropped.
	 */
	const pending = view.capture(request);
	const measured = await awaitSend("console-capture-measure", 1);
	ipcMain.emit(
		"console-capture-measured",
		{ sender: measured.webContents },
		{ cellWidth: 9, cellHeight: 18 },
	);
	const fed = await awaitSend("console-capture-feed", 0);
	ipcMain.emit(
		"console-capture-settled",
		{ sender: fed.webContents },
		{ renderer: "dom" },
	);
	const frame = await pending;

	assert.equal(frame.renderer, "dom");
	assert.deepEqual(
		window.contentSizes.at(-1),
		{ width: 900, height: 540 },
		"the re-run handshake's cell (9x18) sized the window, not the 8x16 defaults it inherited",
	);
	assert.equal(
		BrowserWindow.instances.length,
		1,
		"the same window was re-measured rather than replaced",
	);
	view.dispose();
});

/**
 * THE CAPTURE DOCUMENT'S TWO SHAPES (code review round 1, B1).
 *
 * The defect this pins: electron-vite's `ELECTRON_RENDERER_URL` is an ORIGIN with no
 * document in it, so a suffix replacement was a no-op in development and the hidden capture
 * window mounted the app's own `index.html`. Nothing in a built or packaged run is affected,
 * which is exactly why every rig and every sweep missed it — so the shapes are pinned here,
 * against the shipped function, rather than trusted to a dev run somebody has to remember to
 * make.
 */
test("the capture document is appended to a dev origin and is a sibling in a built tree", () => {
	// A dev origin, with and without the trailing slash the dev server may or may not add.
	assert.equal(
		consoleCaptureUrlFor("http://localhost:5173"),
		"http://localhost:5173/console-capture.html",
	);
	assert.equal(
		consoleCaptureUrlFor("http://localhost:5173/"),
		"http://localhost:5173/console-capture.html",
	);
	// The built tree's file URL: the sibling of index.html, not a path appended to it.
	assert.equal(
		consoleCaptureUrlFor("file:///app/out/renderer/index.html"),
		"file:///app/out/renderer/console-capture.html",
	);
	// A query on the document survives the derivation for the same reason.
	assert.equal(
		consoleCaptureUrlFor("file:///app/out/renderer/index.html?x=1"),
		"file:///app/out/renderer/console-capture.html",
	);
	// And the property that makes it a fix rather than a spelling: the two dev shapes never
	// resolve to the app's own document.
	for (const url of ["http://localhost:5173", "http://localhost:5173/"]) {
		assert.ok(
			!/index\.html$/.test(consoleCaptureUrlFor(url)),
			`a dev origin must not resolve to the app's own document (${url})`,
		);
	}
});

/**
 * EVERY RENDERER DOCUMENT IS DECLARED, AND THE MINI VIEW IN BOTH LISTS.
 *
 * The defect the console capture's own comment records, one level up: a
 * document declared only in the renderer's dev `input` served fine in
 * development and shipped no file at all — a 404 at the first use, found by
 * the rig that needed it. So the rule that came out of it is asserted for the
 * documents as a SET (every `*.html` under `src/renderer` appears at least
 * once in the config, which is where the build's `rollupOptions.input` lives),
 * and for the mini view specifically TWICE: the dev list too, because
 * `pnpm dev` is a `normal` launch and the hotkey must work there (quick-send
 * design §C.4). The config is read as text, deliberately: importing it pulls
 * the plugin graph into this process for one string question, and the
 * question is exactly "is this path spelled here".
 */
test("every renderer document is declared for the build, and the mini view for both lists", () => {
	const config = readFileSync("electron.vite.config.js", "utf8");
	const documents = readdirSync("src/renderer").filter((name) =>
		name.endsWith(".html"),
	);
	assert.ok(
		documents.length >= 4,
		`expected at least the four renderer documents, saw ${documents.join(", ")}`,
	);
	for (const document of documents) {
		const spelling = `src/renderer/${document}`;
		assert.ok(
			config.includes(spelling),
			`${spelling} is not declared in electron.vite.config.js: a document the app can open and the build does not emit is a 404 at its first use`,
		);
	}
	for (const document of ["index.html", "installer.html", "mini.html"]) {
		const spelling = `src/renderer/${document}`;
		const occurrences = config.split(spelling).length - 1;
		assert.ok(
			occurrences >= 2,
			`${spelling} must be declared in BOTH the renderer's dev input and rollupOptions.input (found ${occurrences}): declaring only one served the page in development and shipped nothing`,
		);
	}
});

/* ------------------------------------------------------------------ quit */

/**
 * QUIT-TIME DISPOSAL OBSERVES THE EXIT (operator report, 2026-10-21).
 *
 * `dispose` used to persist the sidecar with `exit_code: null` and THEN kill the
 * pty, so the next launch restored "exit code not observed" for a surface the app
 * itself had closed — a status that was never really unknown. These cells drive
 * the real disposal path with the fake pty and read the sidecar it wrote.
 */
test("quit records the exit status of a surface the app closes", async () => {
	const root = historyRoot(scratch());
	const history = new ConsoleHistory(root);
	const { host, spawned } = makeHost({ history });
	const created = host.create({
		sessionId: "session-quit",
		origin: "user",
		retain: true,
	});
	const pty = spawned[0].pty;
	// The fake pty's `kill` records signals only; this one answers the signal the
	// way a shell does, one microtask later, so `dispose` can observe the wait.
	pty.kill = function kill(signal = "SIGTERM") {
		this.signals.push(signal);
		queueMicrotask(() => this.exit(129));
	};
	await host.dispose();
	const meta = JSON.parse(
		readFileSync(sidecarPath(root, "session-quit", created.surface), "utf8"),
	);
	assert.equal(meta.exit_code, 129, "the observed status is persisted");
	assert.equal(
		meta.end_reason,
		null,
		"an observed exit needs no reason: the code is the answer",
	);
	assert.deepEqual(
		pty.signals,
		["SIGTERM"],
		"an exit inside the grace is not escalated",
	);
});

test("quit records app_quit when the exit cannot be observed, and the next launch reads it", async () => {
	const root = historyRoot(scratch());
	const history = new ConsoleHistory(root);
	const { host, spawned } = makeHost({ history });
	const created = host.create({
		sessionId: "session-quit-unobserved",
		origin: "user",
		retain: true,
	});
	const pty = spawned[0].pty;
	// A process that refuses to report an exit even after SIGKILL: the bound is the
	// only thing that ends this wait.
	pty.kill = function kill(signal = "SIGTERM") {
		this.signals.push(signal);
	};
	const started = Date.now();
	await host.dispose();
	const elapsed = Date.now() - started;
	assert.ok(
		elapsed >= QUIT_SIGNAL_GRACE_MS,
		`the quit grace was actually waited (${elapsed} ms)`,
	);
	assert.ok(
		elapsed < QUIT_SIGNAL_GRACE_MS + QUIT_EXIT_CAPTURE_MS + 500,
		`and the whole quit stays inside the app's awaited budget plus timer slack (${elapsed} ms)`,
	);
	assert.deepEqual(
		pty.signals,
		["SIGTERM", "SIGKILL"],
		"the escalation path is the close path's, not a fresh invention",
	);
	const meta = JSON.parse(
		readFileSync(
			sidecarPath(root, "session-quit-unobserved", created.surface),
			"utf8",
		),
	);
	assert.equal(
		meta.exit_code,
		null,
		"nothing was observed, and the sidecar says so",
	);
	assert.equal(
		meta.end_reason,
		"app_quit",
		"and the app says it closed the terminal, instead of \u201cnobody looked\u201d",
	);

	// The read side: a sidecar written by a previous launch is adopted, and the
	// listing carries the reason the pane's banner needs.
	const restored = makeHost({ history });
	try {
		const loaded = restored.host;
		const [entry] = history.listMetadata();
		loaded.restore(entry);
		const listing = loaded
			.list()
			.find((row) => row.surface === created.surface);
		assert.equal(listing.end_reason, "app_quit");
		assert.equal(listing.exit_code, null);
	} finally {
		await restored.host.dispose(false);
	}
});

test("a signalled exit records the signal, not a clean zero (Q-3)", async () => {
	const root = historyRoot(scratch());
	const history = new ConsoleHistory(root);
	const { host, spawned } = makeHost({ history });
	const created = host.create({
		sessionId: "session-signal",
		origin: "user",
		retain: true,
	});
	const pty = spawned[0].pty;
	pty.exit(0, 9);
	const listing = host.list().find((row) => row.surface === created.surface);
	assert.equal(
		listing.exit_code,
		0,
		"node-pty reports zero for a signalled pty",
	);
	assert.equal(
		listing.exit_signal,
		"SIGKILL",
		"and the signal name is what makes the kill distinguishable",
	);
	host.flush(created.surface);
	const meta = JSON.parse(
		readFileSync(sidecarPath(root, "session-signal", created.surface), "utf8"),
	);
	assert.equal(
		meta.exit_signal,
		"SIGKILL",
		"the sidecar carries it across a relaunch",
	);
	await host.dispose(false);

	const restored = makeHost({ history });
	try {
		const [entry] = history.listMetadata();
		restored.host.restore(entry);
		const row = restored.host
			.list()
			.find((candidate) => candidate.surface === created.surface);
		assert.equal(row.exit_signal, "SIGKILL");
	} finally {
		await restored.host.dispose(false);
	}
});

test("quitting does not raise the completion seam for the terminals it closes (M-1)", async () => {
	let completions = 0;
	const { host, spawned } = makeHost({
		onExit: () => {
			completions += 1;
		},
	});
	host.create({
		sessionId: "session-quit-seam",
		origin: "user",
		retain: false,
	});
	const pty = spawned[0].pty;
	pty.kill = function kill(signal = "SIGTERM") {
		this.signals.push(signal);
		queueMicrotask(() => this.exit(129, 15));
	};
	await host.dispose();
	assert.equal(
		completions,
		0,
		"the exit was observed and persisted, but the app going away is not a completion",
	);
});

test("an ordinary exit still raises the completion seam, with the signal when one ended it (M-1)", async () => {
	const exits = [];
	const { host, spawned } = makeHost({
		onExit: (event) => {
			exits.push(event);
		},
	});
	const created = host.create({
		sessionId: "session-exit-seam",
		origin: "user",
		retain: false,
	});
	spawned[0].pty.exit(0, 15);
	assert.deepEqual(exits, [
		{
			surface: created.surface,
			sessionId: "session-exit-seam",
			exitCode: 0,
			exitSignal: "SIGTERM",
		},
	]);
	await host.dispose(false);
});

test("a create that arrives during the dispose settle is refused by name (m-2)", async () => {
	const { host, spawned } = makeHost();
	host.create({ sessionId: "session-dispose", origin: "user", retain: false });
	const pty = spawned[0].pty;
	pty.kill = function kill(signal = "SIGTERM") {
		this.signals.push(signal);
	};
	const disposing = host.dispose();
	assert.throws(
		() => host.create({ sessionId: "session-dispose", origin: "user" }),
		(error) =>
			error?.code === "console_unavailable" &&
			error?.data?.reason === "host_disposing",
		"the pane's create path gets a typed refusal instead of a handle nobody keeps",
	);
	await disposing;
});

test("the quit bound runs across surfaces, not one after another (m-4)", async () => {
	const root = historyRoot(scratch());
	const history = new ConsoleHistory(root);
	const { host, spawned } = makeHost({ history });
	const first = host.create({
		sessionId: "session-two-quit",
		origin: "user",
		retain: true,
	});
	const second = host.create({
		sessionId: "session-two-quit",
		origin: "user",
		retain: true,
	});
	for (const { pty } of spawned) {
		pty.kill = function kill(signal = "SIGTERM") {
			this.signals.push(signal);
		};
	}
	const started = Date.now();
	await host.dispose();
	const elapsed = Date.now() - started;
	assert.ok(
		elapsed < 1_800,
		`two unobservable exits cost one bound, not two (${elapsed} ms)`,
	);
	assert.ok(
		elapsed < 2 * (QUIT_SIGNAL_GRACE_MS + QUIT_EXIT_CAPTURE_MS),
		"a serial implementation would spend both bounds",
	);
	for (const created of [first, second]) {
		const meta = JSON.parse(
			readFileSync(
				sidecarPath(root, "session-two-quit", created.surface),
				"utf8",
			),
		);
		assert.equal(meta.exit_code, null);
		assert.equal(meta.end_reason, "app_quit");
	}
});

test("a legacy sidecar with no reason keeps the honest unknown, rather than inventing one", async () => {
	const root = historyRoot(scratch());
	const history = new ConsoleHistory(root);
	const surface = "con:1:legacy";
	// What a build before this field wrote: no `end_reason` key at all.
	history.writeMeta({
		surface,
		session_id: "session-legacy",
		origin: "user",
		command: "zsh",
		argv: [],
		cwd: "/tmp",
		cols: 80,
		rows: 24,
		created_at: 1,
		last_seen_at: 2,
		exit_code: null,
		truncated: false,
		exit_epoch: 0,
	});
	assert.equal(
		history.listMetadata()[0].end_reason,
		null,
		"parseMeta normalises the absent field to null, the UI's \u201cnot observed\u201d",
	);
});

/* ------------------------------------------------- pending local draft console */

/*
 * THE PENDING LOCAL CONSOLE'S LIFETIME, end to end in main: a New Conversation's
 * pane makes a surface with no session behind it, and the first message the owner
 * accepts hands that surface — the same handle, the same pty, the same bytes on
 * disk — to the conversation it created. Everything here runs the shipped host,
 * history and registry; only the pty seam is fake, so "no respawn" and "the log
 * moved rather than restarted" are properties of the code the app runs.
 */
test("a pending draft console moves to the new conversation with its pty and history intact", () => {
	const root = historyRoot(scratch());
	const history = new ConsoleHistory(root);
	const { host, registry, spawned } = makeHost({ history });
	try {
		const pending = host.create({
			sessionId: DRAFT_CONSOLE_OWNER,
			origin: "user",
			retain: true,
		});
		spawned[0].pty.emit("sentinel output\r\n");
		host.flush(pending.surface);
		const before = host.status(pending.surface);
		// Captured BEFORE the move: the runtime is the pty seam's own handle, and the
		// adoption must not replace it with a fresh one.
		const runtime = registry.require(pending.surface).runtime;

		const adopted = host.adoptPendingConsole("session-first-send");
		assert.deepEqual(adopted.adopted, [pending.surface]);
		assert.equal(
			host.list(DRAFT_CONSOLE_OWNER).length,
			0,
			"pending owner is empty",
		);
		const listing = host.list("session-first-send");
		assert.equal(listing.length, 1);
		assert.equal(listing[0].surface, pending.surface, "same handle");
		assert.equal(listing[0].session_id, "session-first-send");
		assert.equal(spawned.length, 1, "no second pty was spawned");
		assert.equal(host.status(pending.surface).running, before.running);
		assert.equal(
			registry.require(pending.surface).runtime,
			runtime,
			"the pty handle is the one created, not a rebuilt one",
		);

		/*
		 * HISTORY FOLLOWED THE OWNER. The bytes are the same bytes (not a fresh log
		 * starting at byte zero) and the sidecar names the new session, so a relaunch
		 * lists the surface under the conversation rather than under a draft that no
		 * longer exists.
		 */
		assert.equal(
			existsSync(logPath(root, DRAFT_CONSOLE_OWNER, pending.surface)),
			false,
		);
		assert.ok(existsSync(logPath(root, "session-first-send", pending.surface)));
		assert.match(
			readFileSync(
				sidecarPath(root, "session-first-send", pending.surface),
				"utf8",
			),
			/"session_id": "session-first-send"/,
		);
		assert.equal(
			history.listMetadata(DRAFT_CONSOLE_OWNER).length,
			0,
			"nothing is left under the pending owner for a later launch to restore",
		);
	} finally {
		host.dispose(false);
	}
});

/*
 * A FAILED MOVE LEAVES EVERY BYTE WHERE IT WAS (agent review round 1, R4).
 *
 * The move is a batch now: all logs, then all sidecars, then the source sidecars
 * go last, under an undo journal. This drives the late failure the review's fault
 * probe found — the SECOND surface's destination sidecar unwritable — and asserts
 * the whole batch rolled back, byte for byte, across two surfaces: nothing is
 * under the target owner, both source logs and sidecars are intact, and the
 * registry still holds both surfaces pending. Then it removes the fault and
 * retries, which is the recovery the renderer promises its user ("the shells stay
 * pending"): the same bytes arrive under the conversation, once.
 */
test("a late failure during the move rolls the whole batch back, and the retry carries the same bytes", () => {
	const root = historyRoot(scratch());
	const history = new ConsoleHistory(root);
	const { host, registry, spawned } = makeHost({ history });
	const target = "session-atomic";
	const digests = (paths) =>
		paths.map((path) =>
			createHash("sha256").update(readFileSync(path)).digest("hex"),
		);
	try {
		const first = host.create({
			sessionId: DRAFT_CONSOLE_OWNER,
			origin: "user",
			retain: true,
		});
		const second = host.create({
			sessionId: DRAFT_CONSOLE_OWNER,
			origin: "user",
			retain: true,
		});
		spawned[0].pty.emit("first surface bytes\r\n");
		spawned[1].pty.emit("second surface bytes\r\n");
		host.flush(first.surface);
		host.flush(second.surface);

		const sourceLogs = [first.surface, second.surface].map((surface) =>
			logPath(root, DRAFT_CONSOLE_OWNER, surface),
		);
		const sourceSidecars = [first.surface, second.surface].map((surface) =>
			sidecarPath(root, DRAFT_CONSOLE_OWNER, surface),
		);
		const beforeLogs = digests(sourceLogs);
		const beforeSidecars = digests(sourceSidecars);

		/*
		 * THE FAULT: the second surface's DESTINATION sidecar name is a directory,
		 * so `writeMeta`'s staged rename fails with EISDIR — the same shape the
		 * review injected. It is created only after the first surface's destination
		 * sidecar has been written, which is what makes it a LATE failure.
		 */
		mkdirSync(sidecarPath(root, target, second.surface), { recursive: true });

		assert.throws(() => host.adoptPendingConsole(target));

		assert.deepEqual(
			digests(sourceLogs),
			beforeLogs,
			"every source log is byte-identical after the rollback",
		);
		assert.deepEqual(
			digests(sourceSidecars),
			beforeSidecars,
			"every source sidecar is byte-identical after the rollback",
		);
		assert.equal(
			existsSync(logPath(root, target, first.surface)),
			false,
			"the log the batch had already renamed is back under the pending owner",
		);
		assert.equal(
			existsSync(sidecarPath(root, target, first.surface)),
			false,
			"the destination sidecar written before the failure is gone",
		);
		assert.equal(host.list(DRAFT_CONSOLE_OWNER).length, 2, "both stay pending");
		assert.equal(host.list(target).length, 0, "the target owns nothing");
		assert.equal(spawned.length, 2, "no pty was restarted or replaced");

		/*
		 * AND THE WATERMARK STILL DESCRIBES THE FILES IT POINTS AT. The host appends
		 * from a byte count per surface, so the failure mode the review found was a
		 * moved prefix: the old directory kept the mark, the bytes were elsewhere,
		 * and the next flush appended the tail to a fresh file — the prefix never
		 * reaching either. A rollback makes the count true again, which this asserts
		 * by writing MORE bytes after the failure and finding both in one file.
		 */
		spawned[0].pty.emit("bytes after the failed move\r\n");
		host.flush(first.surface);
		const grown = readFileSync(sourceLogs[0], "utf8");
		assert.match(grown, /first surface bytes/);
		assert.match(grown, /bytes after the failed move/);
		const grownDigests = digests(sourceLogs);

		/*
		 * THE RETRY, AFTER THE FAULT IS REMOVED: the same batch commits, and the
		 * bytes are the ones the surfaces wrote — not a fresh log starting empty.
		 * That is the contract the host's persisted-byte watermark rests on: it is
		 * a count per surface, so a move that did not happen must leave the paths
		 * the count describes untouched.
		 */
		rmSync(sidecarPath(root, target, second.surface), {
			recursive: true,
			force: true,
		});
		const retried = host.adoptPendingConsole(target);
		assert.deepEqual(
			retried.adopted.sort(),
			[first.surface, second.surface].sort(),
		);
		assert.deepEqual(
			digests(
				[first.surface, second.surface].map((surface) =>
					logPath(root, target, surface),
				),
			),
			grownDigests,
			"the retry moved exactly the bytes that were written, including the ones after the failure",
		);
		for (const surface of [first.surface, second.surface]) {
			assert.match(
				readFileSync(sidecarPath(root, target, surface), "utf8"),
				new RegExp(`"session_id": "${target}"`),
			);
		}
		assert.equal(history.listMetadata(DRAFT_CONSOLE_OWNER).length, 0);
		assert.equal(
			registry.require(first.surface).record.sessionId,
			target,
			"the record moved with the files",
		);
	} finally {
		host.dispose(false);
	}
});

test("adopting with nothing pending is a no-op, and the pending owner is not a target", () => {
	const { host } = makeHost();
	try {
		assert.deepEqual(host.adoptPendingConsole("session-nothing-pending"), {
			adopted: [],
		});
		assert.throws(
			() => host.adoptPendingConsole(DRAFT_CONSOLE_OWNER),
			(error) => error.code === "surface_not_owned",
		);
	} finally {
		host.dispose(false);
	}
});

/*
 * THE AGENT WIRE CANNOT SEE THE DRAFT'S TERMINAL, in either form of the call.
 *
 * The capability-compatible legacy form omits `session_id` and names only a
 * handle; that is the form the owner check alone cannot cover, so the fence is in
 * `assertOwned` and reads the RECORD. A non-pending surface keeps the legacy
 * behaviour exactly (an omitted owner is still accepted), which the second half
 * asserts.
 */
test("a pending draft surface is refused by handle alone, and absent from a global listing", async () => {
	const { host } = makeHost();
	try {
		const pending = host.create({
			sessionId: DRAFT_CONSOLE_OWNER,
			origin: "user",
		});
		const mine = host.create({
			sessionId: "session-agent-owner",
			origin: "agent",
		});

		const global = await dispatchConsole(host, "console_list", {});
		assert.deepEqual(
			global.surfaces.map((surface) => surface.surface),
			[mine.surface],
			"a global listing carries the agent's own surface and not the draft's",
		);

		// The legacy form: a handle, no session id.
		await assert.rejects(
			() =>
				dispatchConsole(host, "console_status", { surface: pending.surface }),
			(error) => error.code === "surface_not_owned",
		);
		await assert.rejects(
			() =>
				dispatchConsole(host, "console_read", {
					surface: pending.surface,
					mode: "screen",
				}),
			(error) => error.code === "surface_not_owned",
		);
		await assert.rejects(
			() =>
				dispatchConsole(host, "console_input", {
					surface: pending.surface,
					text: "rm -rf /\r",
				}),
			(error) => error.code === "surface_not_owned",
		);

		// Claiming the pending owner as a session id is refused for every session op.
		await assert.rejects(
			() =>
				dispatchConsole(host, "console_list", {
					session_id: DRAFT_CONSOLE_OWNER,
				}),
			(error) => error.code === "surface_not_owned",
		);
		await assert.rejects(
			() =>
				dispatchConsole(host, "console_create", {
					session_id: DRAFT_CONSOLE_OWNER,
					cols: 80,
					rows: 24,
				}),
			(error) => error.code === "surface_not_owned",
		);
		await assert.rejects(
			() =>
				dispatchConsole(host, "console_cleanup", {
					session_id: DRAFT_CONSOLE_OWNER,
				}),
			(error) => error.code === "surface_not_owned",
		);

		// AND THE LEGACY FORM STILL WORKS where it always did: an agent's own surface
		// named without an owner.
		const status = await dispatchConsole(host, "console_status", {
			surface: mine.surface,
		});
		assert.equal(status.running, true, "the legacy ownerless form still works");
	} finally {
		host.dispose(false);
	}
});

test("a registry records the adoption as one move, not a copy", () => {
	const registry = new ConsoleRegistry();
	const entry = registry.create({
		sessionId: DRAFT_CONSOLE_OWNER,
		origin: "user",
		command: "zsh",
		argvTail: "",
		cwd: "/tmp",
		cols: 80,
		rows: 24,
		retain: true,
		sizing: "auto",
	});
	const runtime = { marker: "the pty" };
	registry.attach(entry.record.surface, runtime);
	assert.deepEqual(registry.adopt(DRAFT_CONSOLE_OWNER, "session-after-send"), [
		entry.record.surface,
	]);
	assert.equal(registry.list(DRAFT_CONSOLE_OWNER).length, 0);
	const moved = registry.require(entry.record.surface);
	assert.equal(moved.record.sessionId, "session-after-send");
	assert.equal(moved.record.surface, entry.record.surface);
	assert.equal(moved.runtime, runtime, "the runtime is not copied");
	assert.deepEqual(registry.adopt("owner-nothing", "owner-other"), []);
});
