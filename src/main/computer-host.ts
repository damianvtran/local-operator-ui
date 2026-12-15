/**
 * Local Operator Computer companion lifecycle, macOS staging, private control
 * bridge, Settings IPC handlers, and direct HUD voice utterance relay.
 *
 * SECURITY INVARIANTS:
 * 1. Never execute an untrusted path read from `host.json`. The executable path
 *    is derived strictly from the signed packaged Electron bundle (or an
 *    explicit developer checkout override in unpackaged dev mode).
 * 2. On macOS, stage atomically into `~/.local/share/lop/computer/Local Operator Computer.app`
 *    with `codesign --verify --deep --strict` and Mach-O `cdhash` verification
 *    so TCC grants survive outer Electron app updates while never mutating the
 *    signed outer `.app`.
 * 3. `controlKey` (sent via `X-Local-Operator-Computer-Control-Key`) is minted
 *    in main, passed exclusively to our spawned child via private env, and
 *    NEVER crosses IPC to any renderer or lands in `host.json`.
 * 4. Zero startup/spawn/mic/hotkey in headless or `--lo-launch-probe` runs.
 * 5. Direct HUD voice relay posts to `/v1/desktop/voice/utterance` preserving
 *    V7 ("voice never approves") and V13 (dashed UUID `request_id`, session
 *    binding, no approval bypass).
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	COMPUTER_BUNDLE_ID,
	COMPUTER_IPC_CHANNELS,
	COMPUTER_MACOS_APP_NAME,
	COMPUTER_MACOS_EXECUTABLE,
	COMPUTER_PROTO_VERSION,
	COMPUTER_RUST_BINARY_UNIX,
	COMPUTER_RUST_BINARY_WIN,
	type ComputerCompanionStatus,
	type ComputerDirectEvent,
	type ComputerPermissionGuideRequest,
	type ComputerPermissionGuideResponse,
	type ComputerPermissionsSnapshot,
	type ComputerRestartResponse,
	type ComputerShortcutState,
	type ComputerVoiceToggleRequest,
	type ComputerVoiceToggleResponse,
	type ComputerVoiceUtteranceRequest,
	type ComputerVoiceUtteranceResponse,
	type ValidateComputerShortcutResult,
	defaultComputerShortcut,
	formatComputerShortcutDisplay,
	validateComputerShortcut,
} from "../shared/computer-use";
import { quickSendConfigDir, readQuickSendValue } from "./local-config";

const HEADER_SESSION_KEY = "X-Local-Operator-Computer-Key";
const HEADER_INSTANCE_ID = "X-Local-Operator-Computer-Instance";
const HEADER_CONTROL_KEY = "X-Local-Operator-Computer-Control-Key";
const CONTROL_KEY_ENV = "LOCAL_OPERATOR_COMPUTER_CONTROL_KEY";
const MANAGED_ENV = "LOCAL_OPERATOR_COMPUTER_MANAGED";
const SHORTCUT_STORE_FILENAME = "computer-shortcut.json";
const DIRECT_POLL_ACTIVE_MS = 150;
const DIRECT_POLL_IDLE_MS = 300;
const STALE_HEARTBEAT_S = 45;
const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function shortcutStorePath(env: NodeJS.ProcessEnv = process.env): string {
	return join(
		quickSendConfigDir(env),
		"run",
		"computer-use",
		SHORTCUT_STORE_FILENAME,
	);
}

function readPersistedShortcut(env: NodeJS.ProcessEnv = process.env): {
	present: boolean;
	value: string;
} {
	const filePath = shortcutStorePath(env);
	try {
		if (!existsSync(filePath)) return { present: false, value: "" };
		const stat = lstatSync(filePath);
		if (!stat.isFile()) return { present: false, value: "" };
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
			value?: unknown;
		};
		if (typeof parsed.value === "string") {
			return { present: true, value: parsed.value };
		}
		return { present: false, value: "" };
	} catch {
		return { present: false, value: "" };
	}
}

function writePersistedShortcut(
	value: string,
	env: NodeJS.ProcessEnv = process.env,
): void {
	const filePath = shortcutStorePath(env);
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = join(dir, `.shortcut-${process.pid}-${randomUUID()}.tmp`);
	writeFileSync(
		tmp,
		JSON.stringify({ value, updatedAt: Date.now() }, null, 2),
		{ mode: 0o600 },
	);
	renameSync(tmp, filePath);
}

function removePersistedShortcut(env: NodeJS.ProcessEnv = process.env): void {
	try {
		rmSync(shortcutStorePath(env), { force: true });
	} catch {
		// Best-effort rollback when no prior store existed.
	}
}

/** Wrap raw 16-bit mono PCM bytes in a minimal 44-byte RIFF/WAVE header if not already WAV. */
function ensureWavBuffer(raw: Buffer, sampleRate = 16_000): Buffer {
	if (
		raw.length >= 12 &&
		raw.subarray(0, 4).toString("ascii") === "RIFF" &&
		raw.subarray(8, 12).toString("ascii") === "WAVE"
	) {
		return raw;
	}
	const sr =
		Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 16_000;
	const numChannels = 1;
	const bitsPerSample = 16;
	const byteRate = sr * numChannels * (bitsPerSample / 8);
	const blockAlign = numChannels * (bitsPerSample / 8);
	const header = Buffer.alloc(44);
	header.write("RIFF", 0, 4, "ascii");
	header.writeUInt32LE(36 + raw.length, 4);
	header.write("WAVE", 8, 4, "ascii");
	header.write("fmt ", 12, 4, "ascii");
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(numChannels, 22);
	header.writeUInt32LE(sr, 24);
	header.writeUInt32LE(byteRate, 28);
	header.writeUInt16LE(blockAlign, 32);
	header.writeUInt16LE(bitsPerSample, 34);
	header.write("data", 36, 4, "ascii");
	header.writeUInt32LE(raw.length, 40);
	return Buffer.concat([header, raw]);
}

function summarizeDirectReply(raw: unknown): string {
	if (!raw || typeof raw !== "object") return "";
	const obj = raw as Record<string, unknown>;
	const candidate =
		(typeof obj.response === "string" && obj.response) ||
		(typeof obj.reply === "string" && obj.reply) ||
		(typeof obj.text === "string" && obj.text) ||
		(typeof obj.message === "string" && obj.message) ||
		"";
	const clean = candidate.replace(/\s+/g, " ").trim();
	return clean.length > 240 ? `${clean.slice(0, 237)}...` : clean;
}

export interface HostDiscoveryRecord {
	host: "computer";
	proto: number;
	instance_id: string;
	pid: number;
	port: number;
	session_key: string;
	platform: string;
	arch: string;
	app_version: string;
	bundle_id: string;
	started_at: number;
	heartbeat_at: number;
	capabilities: string[];
}

export interface StagedReceipt {
	version: string;
	cdhash: string | null;
	stagedAt: number;
	sourcePath: string;
}

export type ExecRunner = (
	command: string,
	args: string[],
) => { status: number | null; stdout: string; stderr: string };

function defaultExecRunner(
	command: string,
	args: string[],
): { status: number | null; stdout: string; stderr: string } {
	try {
		const stdout = execFileSync(command, args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 30_000,
		});
		return { status: 0, stdout, stderr: "" };
	} catch (error) {
		const err = error as {
			status?: number | null;
			stdout?: string | Buffer;
			stderr?: string | Buffer;
			message?: string;
		};
		return {
			status: typeof err.status === "number" ? err.status : 1,
			stdout: String(err.stdout ?? ""),
			stderr: String(err.stderr ?? err.message ?? ""),
		};
	}
}

/**
 * Resolve the bundled companion path inside the installed Electron app.
 *
 * Layout:
 * - macOS packaged: `<App>.app/Contents/Helpers/Local Operator Computer.app`
 * - Windows packaged: `<resources>/computer/local-operator-computer.exe`
 * - Linux packaged: `<resources>/computer/local-operator-computer`
 */
export function resolveBundledCompanionPath(options: {
	platform?: NodeJS.Platform | string;
	isPackaged: boolean;
	resourcesPath: string;
	appRoot?: string;
	env?: NodeJS.ProcessEnv;
}): string | null {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;

	if (!options.isPackaged && env.LOCAL_OPERATOR_COMPUTER_BIN) {
		const candidate = resolve(env.LOCAL_OPERATOR_COMPUTER_BIN);
		if (existsSync(candidate)) return candidate;
	}

	if (platform === "darwin") {
		if (options.isPackaged) {
			// `<App>.app/Contents/Resources` -> `<App>.app/Contents/Helpers/Local Operator Computer.app`
			const contentsDir = dirname(options.resourcesPath);
			const candidate = join(contentsDir, "Helpers", COMPUTER_MACOS_APP_NAME);
			return existsSync(candidate) ? candidate : null;
		}
		if (options.appRoot) {
			const devBundle = join(
				options.appRoot,
				"native",
				"computer",
				"macos",
				".build",
				"bundle",
				COMPUTER_MACOS_APP_NAME,
			);
			if (existsSync(devBundle)) return devBundle;
		}
		return null;
	}

	const binaryName =
		platform === "win32" ? COMPUTER_RUST_BINARY_WIN : COMPUTER_RUST_BINARY_UNIX;
	if (options.isPackaged) {
		const candidate = join(options.resourcesPath, "computer", binaryName);
		return existsSync(candidate) ? candidate : null;
	}

	if (options.appRoot) {
		for (const profile of ["release", "debug"]) {
			const devBin = join(
				options.appRoot,
				"native",
				"computer",
				"rust",
				"target",
				profile,
				binaryName,
			);
			if (existsSync(devBin)) return devBin;
		}
	}
	return null;
}

/** Stable user-local macOS staging directory so TCC grants survive outer app updates. */
export function macosStagingRoot(home: string = homedir()): string {
	return join(home, ".local", "share", "lop", "computer");
}

export function macosStagedAppPath(home: string = homedir()): string {
	return join(macosStagingRoot(home), COMPUTER_MACOS_APP_NAME);
}

/** Extract `CDHash=<hex>` from `codesign -dvv <bundle>` stderr/stdout output. */
export function parseCodesignCdhash(output: string): string | null {
	const match = /CDHash=([0-9a-fA-F]{40,64})/.exec(output);
	return match ? match[1].toLowerCase() : null;
}

/** Verify a macOS `.app` bundle signature and read its CDHash. */
export function verifyMacosBundleSignature(
	bundlePath: string,
	run: ExecRunner = defaultExecRunner,
): { ok: boolean; cdhash: string | null; error?: string } {
	const verify = run("/usr/bin/codesign", [
		"--verify",
		"--deep",
		"--strict",
		bundlePath,
	]);
	if (verify.status !== 0) {
		return {
			ok: false,
			cdhash: null,
			error:
				verify.stderr.trim() ||
				verify.stdout.trim() ||
				`codesign --verify failed (${verify.status})`,
		};
	}
	const inspect = run("/usr/bin/codesign", ["-dvv", bundlePath]);
	const combined = `${inspect.stdout}\n${inspect.stderr}`;
	const cdhash = parseCodesignCdhash(combined);
	if (inspect.status !== 0) {
		return {
			ok: false,
			cdhash: null,
			error: combined.trim() || "codesign -dvv failed",
		};
	}
	return { ok: true, cdhash };
}

/**
 * Atomically stage the signed macOS companion bundle from
 * `Contents/Helpers/Local Operator Computer.app` to
 * `~/.local/share/lop/computer/Local Operator Computer.app`.
 *
 * Never mutates the outer signed Electron app bundle. Skips restaging when the
 * staged bundle already matches the source version + verified CDHash.
 */
export function stageMacosCompanion(options: {
	bundledAppPath: string;
	appVersion: string;
	home?: string;
	run?: ExecRunner;
	requireSignature?: boolean;
}): {
	stagedAppPath: string;
	executablePath: string;
	updated: boolean;
	cdhash: string | null;
} {
	const home = options.home ?? homedir();
	const run = options.run ?? defaultExecRunner;
	const requireSignature = options.requireSignature ?? true;

	if (!existsSync(options.bundledAppPath)) {
		throw new Error(
			`Bundled macOS companion not found at ${options.bundledAppPath}`,
		);
	}

	let sourceCdhash: string | null = null;
	if (requireSignature) {
		const sig = verifyMacosBundleSignature(options.bundledAppPath, run);
		if (!sig.ok) {
			throw new Error(
				`Bundled macOS companion failed codesign verification: ${sig.error}`,
			);
		}
		sourceCdhash = sig.cdhash;
	}

	const root = macosStagingRoot(home);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const destApp = join(root, COMPUTER_MACOS_APP_NAME);
	const receiptPath = join(root, "receipt.json");
	const execRel = join("Contents", "MacOS", COMPUTER_MACOS_EXECUTABLE);

	// Fast path: staged bundle already exists, matches version & CDHash, and verifies cleanly.
	if (existsSync(destApp) && existsSync(receiptPath)) {
		try {
			const receipt = JSON.parse(
				readFileSync(receiptPath, "utf8"),
			) as StagedReceipt;
			const versionMatches = receipt.version === options.appVersion;
			const hashMatches =
				sourceCdhash === null || receipt.cdhash === sourceCdhash;
			if (versionMatches && hashMatches && existsSync(join(destApp, execRel))) {
				if (!requireSignature) {
					return {
						stagedAppPath: destApp,
						executablePath: join(destApp, execRel),
						updated: false,
						cdhash: receipt.cdhash,
					};
				}
				const stagedSig = verifyMacosBundleSignature(destApp, run);
				if (
					stagedSig.ok &&
					(sourceCdhash === null || stagedSig.cdhash === sourceCdhash)
				) {
					return {
						stagedAppPath: destApp,
						executablePath: join(destApp, execRel),
						updated: false,
						cdhash: stagedSig.cdhash,
					};
				}
			}
		} catch {
			// Fall through to fresh atomic restage.
		}
	}

	const tmpDir = join(root, `.staging-${process.pid}-${randomUUID()}`);
	const tmpApp = join(tmpDir, COMPUTER_MACOS_APP_NAME);
	const backupApp = join(root, `.backup-${process.pid}-${randomUUID()}`);
	mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

	try {
		cpSync(options.bundledAppPath, tmpApp, {
			recursive: true,
			verbatimSymlinks: true,
		});
		if (requireSignature) {
			const stagedSig = verifyMacosBundleSignature(tmpApp, run);
			if (!stagedSig.ok) {
				throw new Error(
					`Staged macOS companion failed post-copy codesign verification: ${stagedSig.error}`,
				);
			}
			if (sourceCdhash && stagedSig.cdhash !== sourceCdhash) {
				throw new Error(
					`Staged macOS companion CDHash mismatch (expected ${sourceCdhash}, got ${stagedSig.cdhash})`,
				);
			}
		}

		// Atomic swap: move old bundle aside, move new bundle into place, remove old.
		const hadExisting = existsSync(destApp);
		if (hadExisting) {
			renameSync(destApp, backupApp);
		}
		try {
			renameSync(tmpApp, destApp);
		} catch (swapError) {
			if (hadExisting && existsSync(backupApp) && !existsSync(destApp)) {
				renameSync(backupApp, destApp);
			}
			throw swapError;
		}
		if (existsSync(backupApp)) {
			rmSync(backupApp, { recursive: true, force: true });
		}

		const receipt: StagedReceipt = {
			version: options.appVersion,
			cdhash: sourceCdhash,
			stagedAt: Date.now(),
			sourcePath: options.bundledAppPath,
		};
		const tmpReceipt = join(root, `.receipt-${process.pid}.tmp`);
		writeFileSync(tmpReceipt, JSON.stringify(receipt, null, 2), {
			mode: 0o600,
		});
		renameSync(tmpReceipt, receiptPath);

		return {
			stagedAppPath: destApp,
			executablePath: join(destApp, execRel),
			updated: true,
			cdhash: sourceCdhash,
		};
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

/** Read and validate `<config_dir>/run/computer-use/host.json`. Never trusts any path in it. */
export function readHostDiscoveryRecord(
	env: NodeJS.ProcessEnv = process.env,
	nowUnixS: number = Date.now() / 1000,
): HostDiscoveryRecord | null {
	const hostPath = join(
		quickSendConfigDir(env),
		"run",
		"computer-use",
		"host.json",
	);
	try {
		const stat = lstatSync(hostPath);
		if (!stat.isFile()) return null;
		const parsed = JSON.parse(
			readFileSync(hostPath, "utf8"),
		) as Partial<HostDiscoveryRecord>;
		if (
			parsed.host !== "computer" ||
			parsed.proto !== COMPUTER_PROTO_VERSION ||
			typeof parsed.instance_id !== "string" ||
			!parsed.instance_id ||
			typeof parsed.port !== "number" ||
			parsed.port < 1 ||
			parsed.port > 65535 ||
			typeof parsed.session_key !== "string" ||
			!/^[0-9a-f]{64}$/.test(parsed.session_key) ||
			parsed.bundle_id !== COMPUTER_BUNDLE_ID ||
			typeof parsed.heartbeat_at !== "number"
		) {
			return null;
		}
		if (nowUnixS - parsed.heartbeat_at > STALE_HEARTBEAT_S) {
			return null;
		}
		return parsed as HostDiscoveryRecord;
	} catch {
		return null;
	}
}

export interface ComputerHostManagerOptions {
	platform?: NodeJS.Platform | string;
	arch?: string;
	isPackaged: boolean;
	resourcesPath: string;
	appVersion: string;
	appRoot?: string;
	home?: string;
	env?: NodeJS.ProcessEnv;
	/** Called when the backend HTTP daemon URL & bearer token are needed for direct HUD voice relay. */
	getBackendRelay?: () => { url: string; token: string | null } | null;
	/** Optional resolver for the active desktop session ID when a direct event omits a concrete session binding. */
	getActiveSessionId?: () => string | null;
	/** Optional logger callbacks. */
	log?: {
		info: (msg: string) => void;
		warn: (msg: string) => void;
		error: (msg: string, err?: unknown) => void;
	};
	/** Push callback to broadcast status/shortcut changes to the main window. */
	onStatusChange?: (status: ComputerCompanionStatus) => void;
	onShortcutChange?: (state: ComputerShortcutState) => void;
	execRunner?: ExecRunner;
	fetchImpl?: typeof fetch;
}

export class ComputerHostManager {
	private readonly platform: string;
	private readonly arch: string;
	private readonly isPackaged: boolean;
	private readonly resourcesPath: string;
	private readonly appVersion: string;
	private readonly appRoot?: string;
	private readonly home: string;
	private readonly env: NodeJS.ProcessEnv;
	private readonly getBackendRelay?: () => {
		url: string;
		token: string | null;
	} | null;
	private readonly getActiveSessionId?: () => string | null;
	private readonly log: {
		info: (msg: string) => void;
		warn: (msg: string) => void;
		error: (msg: string, err?: unknown) => void;
	};
	private readonly onStatusChange?: (status: ComputerCompanionStatus) => void;
	private readonly onShortcutChange?: (state: ComputerShortcutState) => void;
	private readonly execRunner: ExecRunner;
	private readonly fetchImpl: typeof fetch;

	/** Process-bound private direct-control key — NEVER exposed to renderer or host.json. */
	private readonly controlKey: string;
	private child: ChildProcess | null = null;
	private bundledPath: string | null = null;
	private stagedPath: string | null = null;
	private executablePath: string | null = null;
	private ownedInstanceId: string | null = null;
	private healthTimer: ReturnType<typeof setInterval> | null = null;
	private directPollTimer: ReturnType<typeof setTimeout> | null = null;
	private directPollRunning = false;
	private lastDirectEventSeq = 0;
	private ackedDirectEventSeq = 0;
	private activeDirectControllers = new Map<string, AbortController>();
	private restartInFlight: Promise<ComputerRestartResponse> | null = null;
	private shortcutState: ComputerShortcutState;
	private pendingShortcutTestResolve: ((verified: boolean) => void) | null =
		null;
	private lastStatus: ComputerCompanionStatus;

	constructor(options: ComputerHostManagerOptions) {
		this.platform = options.platform ?? process.platform;
		this.arch = options.arch ?? process.arch;
		this.isPackaged = options.isPackaged;
		this.resourcesPath = options.resourcesPath;
		this.appVersion = options.appVersion;
		this.appRoot = options.appRoot;
		this.home = options.home ?? homedir();
		this.env = options.env ?? process.env;
		this.getBackendRelay = options.getBackendRelay;
		this.getActiveSessionId = options.getActiveSessionId;
		this.log = options.log ?? {
			info: () => {},
			warn: () => {},
			error: () => {},
		};
		this.onStatusChange = options.onStatusChange;
		this.onShortcutChange = options.onShortcutChange;
		this.execRunner = options.execRunner ?? defaultExecRunner;
		this.fetchImpl = options.fetchImpl ?? globalThis.fetch;

		this.controlKey = randomBytes(32).toString("hex");
		const persisted = readPersistedShortcut(this.env);
		const initialChord = persisted.present
			? persisted.value
			: defaultComputerShortcut(this.platform);
		this.shortcutState = {
			value: initialChord,
			display: formatComputerShortcutDisplay(initialChord, this.platform),
			status: "unavailable",
			deliveryVerified: false,
			reason: "Companion not started yet",
		};
		this.lastStatus = this.buildOfflineStatus();
	}

	private buildOfflineStatus(error?: string): ComputerCompanionStatus {
		return {
			available: this.bundledPath !== null,
			running: false,
			stagedPath: this.stagedPath,
			bundledPath: this.bundledPath,
			instanceId: this.ownedInstanceId,
			appVersion: this.appVersion,
			platform: this.platform,
			arch: this.arch,
			capabilities: [],
			permissions: null,
			listening: false,
			captureTier: 0,
			activeLeaseSessionId: null,
			shortcut: this.shortcutState,
			...(error ? { error } : {}),
		};
	}

	/** Locate and (on macOS) atomically stage the companion, then spawn it. */
	async start(options: { afterTccRestart?: boolean } = {}): Promise<boolean> {
		this.bundledPath = resolveBundledCompanionPath({
			platform: this.platform,
			isPackaged: this.isPackaged,
			resourcesPath: this.resourcesPath,
			appRoot: this.appRoot,
			env: this.env,
		});
		if (!this.bundledPath) {
			this.log.info(
				`[computer] companion binary not bundled for ${this.platform}-${this.arch}; staying inert`,
			);
			this.updateStatus(this.buildOfflineStatus("Companion not bundled"));
			return false;
		}

		try {
			if (this.platform === "darwin" && this.bundledPath.endsWith(".app")) {
				const staged = stageMacosCompanion({
					bundledAppPath: this.bundledPath,
					appVersion: this.appVersion,
					home: this.home,
					run: this.execRunner,
					requireSignature: this.isPackaged,
				});
				this.stagedPath = staged.stagedAppPath;
				this.executablePath = staged.executablePath;
				this.log.info(
					`[computer] staged macOS companion at ${staged.stagedAppPath} (updated=${staged.updated})`,
				);
			} else {
				this.stagedPath = this.bundledPath;
				this.executablePath = this.bundledPath;
			}
		} catch (error) {
			this.log.error("[computer] failed to stage companion", error);
			this.updateStatus(
				this.buildOfflineStatus(
					error instanceof Error ? error.message : String(error),
				),
			);
			return false;
		}

		// Spawn companion with private control key passed ONLY via child env.
		const args: string[] = ["--config-dir", quickSendConfigDir(this.env)];
		if (options.afterTccRestart) {
			args.push("--after-tcc-restart");
		}
		const childEnv: NodeJS.ProcessEnv = {
			...this.env,
			[CONTROL_KEY_ENV]: this.controlKey,
			[MANAGED_ENV]: "1",
		};

		const child = spawn(this.executablePath, args, {
			env: childEnv,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		this.child = child;
		child.on("exit", (code, signal) => {
			this.log.info(
				`[computer] companion exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
			);
			if (this.child === child) {
				this.child = null;
				this.ownedInstanceId = null;
				this.stopDirectEventPoller();
				this.updateStatus(this.buildOfflineStatus());
			}
		});
		child.on("error", (err) => {
			this.log.error("[computer] companion spawn error", err);
			if (this.child === child) {
				this.child = null;
				this.ownedInstanceId = null;
				this.stopDirectEventPoller();
				this.updateStatus(this.buildOfflineStatus(err.message));
			}
		});

		const ready = await this.waitForHealth(5_000);
		if (ready) {
			this.lastDirectEventSeq = 0;
			this.ackedDirectEventSeq = 0;
			this.startHealthMonitor();
			await this.syncShortcutToCompanion();
			this.startDirectEventPoller();
			await this.refreshStatus();
		}
		return ready;
	}

	private async waitForHealth(timeoutMs: number): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const record = readHostDiscoveryRecord(this.env);
			if (
				record &&
				(this.child?.pid == null || record.pid === this.child.pid)
			) {
				try {
					const res = await this.fetchImpl(
						`http://127.0.0.1:${record.port}/health`,
						{
							method: "GET",
							headers: { [HEADER_SESSION_KEY]: record.session_key },
							signal: AbortSignal.timeout(1_500),
						},
					);
					if (res.ok) {
						const body = (await res.json()) as {
							ok?: boolean;
							proto?: number;
							instance_id?: string;
							ready?: boolean;
						};
						if (
							body.ok === true &&
							body.proto === COMPUTER_PROTO_VERSION &&
							body.ready === true &&
							body.instance_id === record.instance_id
						) {
							this.ownedInstanceId = record.instance_id;
							return true;
						}
					}
				} catch {
					// Companion still binding; retry until deadline.
				}
			}
			await new Promise((r) => setTimeout(r, 150));
		}
		return false;
	}

	private startHealthMonitor(): void {
		if (this.healthTimer) return;
		this.healthTimer = setInterval(() => {
			void this.refreshStatus();
		}, 15_000);
		this.healthTimer.unref?.();
	}

	private updateStatus(status: ComputerCompanionStatus): void {
		this.lastStatus = status;
		this.onStatusChange?.(status);
	}

	getStatusSnapshot(): ComputerCompanionStatus {
		return this.lastStatus;
	}

	getShortcutState(): ComputerShortcutState {
		return this.shortcutState;
	}

	/** Validate a candidate shortcut against Mini View's effective shortcut and OS rules. */
	validateShortcut(chord: string): ValidateComputerShortcutResult {
		const miniReading = readQuickSendValue(this.env);
		return validateComputerShortcut(chord, {
			platform: this.platform,
			miniViewShortcut: miniReading.value,
		});
	}

	/** Push the current persisted shortcut chord to our owned companion on startup. */
	private async syncShortcutToCompanion(): Promise<void> {
		if (!this.ownedInstanceId) return;
		const chord = this.shortcutState.value;
		const enabled = chord.length > 0;
		const res = await this.postDirectControl<{
			ok: boolean;
			registered: boolean;
			shortcut: string;
			enabled: boolean;
			error: string | null;
		}>("/shortcut/configure", { shortcut: chord, enabled });
		if (!res.ok) return;
		this.shortcutState = {
			value: chord,
			display: formatComputerShortcutDisplay(chord, this.platform),
			status: !enabled
				? "unavailable"
				: res.result.registered
					? "registered"
					: "taken",
			deliveryVerified: false,
			...(res.result.error ? { reason: res.result.error } : {}),
		};
		this.onShortcutChange?.(this.shortcutState);
	}

	/**
	 * Called by the companion direct-event poller (or tests) when the registered
	 * hotkey fires during a Settings -> Computer -> Shortcut "Test shortcut" flow.
	 */
	notifyShortcutDelivered(): void {
		if (this.pendingShortcutTestResolve) {
			const done = this.pendingShortcutTestResolve;
			this.pendingShortcutTestResolve = null;
			done(true);
		}
		if (!this.shortcutState.deliveryVerified) {
			this.shortcutState = { ...this.shortcutState, deliveryVerified: true };
			this.onShortcutChange?.(this.shortcutState);
		}
	}

	/**
	 * Arm companion shortcut test mode via `POST /shortcut/test` and wait for
	 * actual OS hotkey delivery via `/direct/events` (`shortcut_delivered`).
	 */
	async testShortcutDelivery(
		timeoutMs = 10_000,
	): Promise<{ delivered: boolean; state: ComputerShortcutState }> {
		if (this.shortcutState.status !== "registered") {
			return { delivered: false, state: this.shortcutState };
		}
		if (this.ownedInstanceId) {
			const armed = await this.postDirectControl<{
				ok: boolean;
				armed: boolean;
				registered: boolean;
			}>("/shortcut/test", { mode: "arm" });
			if (!armed.ok) {
				return { delivered: false, state: this.shortcutState };
			}
			// Accelerate poller cadence while test is armed.
			this.scheduleDirectEventPoll(DIRECT_POLL_ACTIVE_MS);
		}
		const delivered = await new Promise<boolean>((resolvePromise) => {
			const timer = setTimeout(() => {
				if (this.pendingShortcutTestResolve === finish) {
					this.pendingShortcutTestResolve = null;
				}
				resolvePromise(false);
			}, timeoutMs);
			timer.unref?.();
			const finish = (ok: boolean) => {
				clearTimeout(timer);
				resolvePromise(ok);
			};
			this.pendingShortcutTestResolve = finish;
		});
		if (!delivered && this.ownedInstanceId) {
			await this.postDirectControl("/shortcut/test", { mode: "cancel" }).catch(
				() => {},
			);
		}
		this.shortcutState = {
			...this.shortcutState,
			deliveryVerified: delivered,
		};
		this.onShortcutChange?.(this.shortcutState);
		return { delivered, state: this.shortcutState };
	}

	/**
	 * Validate, persist (`0600`), and register a shortcut with the native companion.
	 * Rolls back both persisted store and active state if validation or OS
	 * registration fails so the last working chord stays intact (Native UX spec §1).
	 */
	async saveShortcut(chord: string): Promise<ComputerShortcutState> {
		const verdict = this.validateShortcut(chord);
		if (!verdict.ok) {
			// Keep last working chord intact; return failed state for UI feedback.
			return {
				value: verdict.normalized,
				display: verdict.display,
				status: verdict.status,
				deliveryVerified: false,
				...(verdict.reason ? { reason: verdict.reason } : {}),
			};
		}

		const previousPersisted = readPersistedShortcut(this.env);
		const previousState = this.shortcutState;
		const enabled = verdict.normalized.length > 0;

		writePersistedShortcut(verdict.normalized, this.env);

		if (this.ownedInstanceId) {
			const configured = await this.postDirectControl<{
				ok: boolean;
				registered: boolean;
				shortcut: string;
				enabled: boolean;
				error: string | null;
			}>("/shortcut/configure", {
				shortcut: verdict.normalized,
				enabled,
			});

			const registrationFailed =
				!configured.ok || (enabled && !configured.result.registered);
			if (registrationFailed) {
				// Roll back persisted store and keep previous working shortcut active.
				if (previousPersisted.present) {
					writePersistedShortcut(previousPersisted.value, this.env);
				} else {
					removePersistedShortcut(this.env);
				}
				this.shortcutState = previousState;
				const failureReason = configured.ok
					? (configured.result.error ??
						"Shortcut could not be registered by the OS.")
					: configured.message;
				return {
					value: verdict.normalized,
					display: verdict.display,
					status: configured.ok ? "taken" : "unavailable",
					deliveryVerified: false,
					reason: failureReason,
				};
			}
		}

		this.shortcutState = {
			value: verdict.normalized,
			display: verdict.display,
			status: enabled ? "registered" : "unavailable",
			deliveryVerified: false,
			...(verdict.reason ? { reason: verdict.reason } : {}),
		};
		this.onShortcutChange?.(this.shortcutState);
		this.updateStatus({ ...this.lastStatus, shortcut: this.shortcutState });
		return this.shortcutState;
	}

	/** Low-level authenticated companion RPC helper. Only sends `controlKey` when explicitly authorized and owned. */
	private async postCompanionRpc<TResult>(
		endpoint: string,
		params: Record<string, unknown>,
		options: {
			sessionId?: string;
			includeControlKey: boolean;
			invocationSource: "direct_ui" | "agent_tool";
		},
	): Promise<
		{ ok: true; result: TResult } | { ok: false; code: string; message: string }
	> {
		const record = readHostDiscoveryRecord(this.env);
		if (!record) {
			return {
				ok: false,
				code: "host_unavailable",
				message: "Local Operator Computer companion is not running.", // i18n: ignore main-process diagnostic, renderer keys copy on code
			};
		}
		if (options.includeControlKey) {
			// SECURITY INVARIANT (M6): NEVER transmit process-bound `controlKey` to an
			// unowned or mismatched `host.json` instance!
			if (
				!this.ownedInstanceId ||
				record.instance_id !== this.ownedInstanceId
			) {
				return {
					ok: false,
					code: "host_unowned",
					message: "Companion instance is not owned by this desktop process.", // i18n: ignore main-process diagnostic, renderer keys copy on code
				};
			}
		}
		const requestId = randomUUID();
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			[HEADER_SESSION_KEY]: record.session_key,
			[HEADER_INSTANCE_ID]: record.instance_id,
			...(options.includeControlKey
				? { [HEADER_CONTROL_KEY]: this.controlKey }
				: {}),
		};
		const envelope = {
			proto: COMPUTER_PROTO_VERSION,
			request_id: requestId,
			invocation_source: options.invocationSource,
			session_id: options.sessionId ?? "desktop-ui",
			turn_id: null,
			worker_id: null,
			lease_id: null,
			params,
		};
		try {
			const res = await this.fetchImpl(
				`http://127.0.0.1:${record.port}${endpoint}`,
				{
					method: "POST",
					headers,
					body: JSON.stringify(envelope),
					signal: AbortSignal.timeout(5_000),
				},
			);
			const payload = (await res.json()) as {
				ok?: boolean;
				result?: TResult;
				error?: { code?: string; message?: string };
			};
			if (res.ok && payload.ok === true && payload.result !== undefined) {
				return { ok: true, result: payload.result };
			}
			return {
				ok: false,
				code: payload.error?.code ?? "internal_error",
				message:
					payload.error?.message ?? `Companion returned HTTP ${res.status}`, // i18n: ignore main-process diagnostic, renderer keys copy on code
			};
		} catch (error) {
			return {
				ok: false,
				code: "host_unavailable",
				message: error instanceof Error ? error.message : String(error),
			};
		}
	}

	/**
	 * Send an authenticated `direct_ui` POST request to our OWNED companion loopback server.
	 * Strictly refuses to send `this.controlKey` to any unowned `host.json` instance.
	 */
	async postDirectControl<TResult>(
		endpoint: string,
		params: Record<string, unknown>,
		sessionId = "desktop-ui",
	): Promise<
		{ ok: true; result: TResult } | { ok: false; code: string; message: string }
	> {
		return await this.postCompanionRpc<TResult>(endpoint, params, {
			sessionId,
			includeControlKey: true,
			invocationSource: "direct_ui",
		});
	}

	async refreshStatus(): Promise<ComputerCompanionStatus> {
		// `/status` is read-only and never needs `controlKey`, so we never risk leaking
		// `this.controlKey` even when observing an externally launched companion.
		const res = await this.postCompanionRpc<{
			platform: string;
			arch: string;
			app_version: string;
			capabilities: string[];
			permissions: ComputerPermissionsSnapshot;
			active_lease: { session_id: string } | null;
			listening: boolean;
			capture_tier: 0 | 1 | 2;
		}>(
			"/status",
			{},
			{ includeControlKey: false, invocationSource: "direct_ui" },
		);

		if (!res.ok) {
			const offline = this.buildOfflineStatus(res.message);
			this.updateStatus(offline);
			return offline;
		}
		const record = readHostDiscoveryRecord(this.env);
		const next: ComputerCompanionStatus = {
			available: true,
			running: true,
			stagedPath: this.stagedPath,
			bundledPath: this.bundledPath,
			instanceId: record?.instance_id ?? this.ownedInstanceId,
			appVersion: res.result.app_version,
			platform: res.result.platform,
			arch: res.result.arch,
			capabilities: res.result.capabilities,
			permissions: res.result.permissions,
			listening: res.result.listening,
			captureTier: res.result.capture_tier,
			activeLeaseSessionId: res.result.active_lease?.session_id ?? null,
			shortcut: this.shortcutState,
		};
		this.updateStatus(next);
		return next;
	}

	async openPermissionsGuide(
		req: ComputerPermissionGuideRequest,
	): Promise<ComputerPermissionGuideResponse> {
		const open = Boolean(req.open);
		const res = open
			? await this.postDirectControl<ComputerPermissionGuideResponse>(
					"/permissions/guide",
					{ permission: req.permission, open: true },
				)
			: await this.postCompanionRpc<ComputerPermissionGuideResponse>(
					"/permissions/guide",
					{ permission: req.permission, open: false },
					{ includeControlKey: false, invocationSource: "direct_ui" },
				);
		if (!res.ok) {
			throw new Error(`${res.code}: ${res.message}`);
		}
		return res.result;
	}

	async toggleVoice(
		req: ComputerVoiceToggleRequest,
	): Promise<ComputerVoiceToggleResponse> {
		const res = await this.postDirectControl<{
			enabled?: boolean;
			session_id?: string | null;
			sessionId?: string | null;
			binding_id?: string | null;
		}>("/voice/toggle", {
			enabled: Boolean(req.enabled),
			binding_id: req.bindingId,
		});
		if (!res.ok) {
			throw new Error(`${res.code}: ${res.message}`);
		}
		await this.refreshStatus();
		return {
			enabled: Boolean(res.result.enabled),
			sessionId:
				res.result.session_id ??
				res.result.sessionId ??
				res.result.binding_id ??
				null,
		};
	}

	async showHud(bindingId: string): Promise<{ visible: boolean }> {
		const res = await this.postDirectControl<{ visible: boolean }>(
			"/hud/show",
			{ binding_id: bindingId },
		);
		if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
		return res.result;
	}

	async hideHud(bindingId: string): Promise<{ visible: boolean }> {
		const res = await this.postDirectControl<{ visible: boolean }>(
			"/hud/hide",
			{ binding_id: bindingId },
		);
		if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
		return res.result;
	}

	async displayHud(
		bindingId: string,
		messageId: string,
		text: string,
	): Promise<{ displayed: boolean }> {
		const res = await this.postDirectControl<{ displayed: boolean }>(
			"/hud/display",
			{ binding_id: bindingId, message_id: messageId, text },
		);
		if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
		return res.result;
	}

	/**
	 * Single restart owner for the companion process (e.g. after macOS TCC Screen
	 * Recording grant): instructs the companion to checkpoint & exit cleanly
	 * (`respawn_self: false`), awaits exit, and respawns with preserved `controlKey`
	 * + `--after-tcc-restart` + `LOCAL_OPERATOR_COMPUTER_MANAGED=1`.
	 */
	async restartCompanion(
		reason = "after_tcc_restart",
	): Promise<ComputerRestartResponse> {
		if (this.restartInFlight) {
			return await this.restartInFlight;
		}
		const run = (async (): Promise<ComputerRestartResponse> => {
			const oldId = this.ownedInstanceId;
			if (this.ownedInstanceId) {
				await this.postDirectControl("/restart", {
					reason,
					respawn_self: false,
				});
			}
			await this.stop({ force: true });
			const started = await this.start({
				afterTccRestart: reason === "after_tcc_restart",
			});
			return { accepted: started, old_instance_id: oldId };
		})();
		this.restartInFlight = run;
		try {
			return await run;
		} finally {
			if (this.restartInFlight === run) {
				this.restartInFlight = null;
			}
		}
	}

	private startDirectEventPoller(): void {
		if (this.directPollTimer || !this.ownedInstanceId) return;
		this.scheduleDirectEventPoll(DIRECT_POLL_IDLE_MS);
	}

	private scheduleDirectEventPoll(delayMs: number): void {
		if (!this.ownedInstanceId) return;
		if (this.directPollTimer) {
			clearTimeout(this.directPollTimer);
			this.directPollTimer = null;
		}
		this.directPollTimer = setTimeout(() => {
			this.directPollTimer = null;
			void this.runDirectEventPollTick();
		}, delayMs);
		this.directPollTimer.unref?.();
	}

	private stopDirectEventPoller(): void {
		if (this.directPollTimer) {
			clearTimeout(this.directPollTimer);
			this.directPollTimer = null;
		}
		for (const ctrl of this.activeDirectControllers.values()) {
			ctrl.abort();
		}
		this.activeDirectControllers.clear();
	}

	private async runDirectEventPollTick(): Promise<void> {
		if (!this.ownedInstanceId) return;
		const hadActivity = await this.pollDirectEventsOnce();
		if (!this.ownedInstanceId) return;
		const nextDelay =
			hadActivity || this.pendingShortcutTestResolve !== null
				? DIRECT_POLL_ACTIVE_MS
				: DIRECT_POLL_IDLE_MS;
		this.scheduleDirectEventPoll(nextDelay);
	}

	/**
	 * Poll `POST /direct/events` once for our owned companion and dispatch every
	 * pending event (`direct_submit`, `voice_utterance`, `direct_cancel`,
	 * `shortcut_delivered`, `restart_requested`). Returns `true` if any event
	 * was processed.
	 */
	async pollDirectEventsOnce(): Promise<boolean> {
		if (!this.ownedInstanceId || this.directPollRunning) {
			return false;
		}
		this.directPollRunning = true;
		try {
			const res = await this.postDirectControl<{
				events: ComputerDirectEvent[];
				latest_seq: number;
			}>("/direct/events", {
				after_seq: this.lastDirectEventSeq,
				ack_seq: this.ackedDirectEventSeq,
			});
			if (!res.ok || !Array.isArray(res.result.events)) {
				return false;
			}
			const events = res.result.events;
			if (events.length === 0) {
				if (
					typeof res.result.latest_seq === "number" &&
					res.result.latest_seq > this.lastDirectEventSeq
				) {
					this.lastDirectEventSeq = res.result.latest_seq;
				}
				return false;
			}
			for (const ev of events) {
				if (typeof ev.seq === "number" && ev.seq > this.lastDirectEventSeq) {
					this.lastDirectEventSeq = ev.seq;
				}
				try {
					await this.handleDirectEvent(ev);
				} catch (error) {
					this.log.warn(
						`[computer] direct event ${ev.kind}#${ev.seq} handler failed: ${String(error)}`,
					);
				}
				if (typeof ev.seq === "number" && ev.seq > this.ackedDirectEventSeq) {
					this.ackedDirectEventSeq = ev.seq;
				}
			}
			return true;
		} finally {
			this.directPollRunning = false;
		}
	}

	private async resolveBoundSessionId(
		bindingId: string | null | undefined,
	): Promise<string | null> {
		const candidate = String(bindingId ?? "").trim();
		if (
			candidate &&
			candidate !== "desktop-ui" &&
			candidate !== "default" &&
			candidate !== "hud"
		) {
			return candidate;
		}
		const fromCallback = this.getActiveSessionId?.();
		if (fromCallback?.trim()) {
			return fromCallback.trim();
		}
		const relay = this.getBackendRelay?.();
		if (!relay || !relay.url || !relay.token) {
			return null;
		}
		try {
			const res = await this.fetchImpl(
				`${relay.url.replace(/\/$/, "")}/v1/desktop/sessions?limit=1`,
				{
					method: "GET",
					headers: { Authorization: `Bearer ${relay.token}` },
					signal: AbortSignal.timeout(5_000),
				},
			);
			if (!res.ok) return null;
			const body = (await res.json().catch(() => ({}))) as {
				result?: { sessions?: Array<{ id?: string; session_id?: string }> };
				sessions?: Array<{ id?: string; session_id?: string }>;
			};
			const rows = body.result?.sessions ?? body.sessions ?? [];
			const first = rows[0];
			return first?.id ?? first?.session_id ?? null;
		} catch {
			return null;
		}
	}

	private async ackDirectEvent(
		requestId: string,
		accepted: boolean,
		error: string | null = null,
		partialTranscript: string | null = null,
	): Promise<void> {
		if (!requestId || !this.ownedInstanceId) return;
		await this.postDirectControl("/direct/ack", {
			request_id: requestId,
			accepted,
			error,
			partial_transcript: partialTranscript,
		}).catch(() => {});
	}

	private async handleDirectEvent(event: ComputerDirectEvent): Promise<void> {
		const bindingId = event.binding_id || "desktop-ui";
		const requestId =
			event.request_id && UUID_RE.test(event.request_id)
				? event.request_id
				: randomUUID();
		const ackId = event.request_id || requestId;

		switch (event.kind) {
			case "shortcut_delivered": {
				this.notifyShortcutDelivered();
				return;
			}
			case "restart_requested": {
				void this.restartCompanion(event.reason || "after_tcc_restart");
				return;
			}
			case "direct_cancel": {
				const existingCtrl = this.activeDirectControllers.get(bindingId);
				if (existingCtrl) {
					existingCtrl.abort();
					this.activeDirectControllers.delete(bindingId);
				}
				const sessionId = await this.resolveBoundSessionId(event.binding_id);
				const relay = this.getBackendRelay?.();
				if (sessionId && relay?.url && relay.token) {
					await this.fetchImpl(
						`${relay.url.replace(/\/$/, "")}/v1/desktop/stop`,
						{
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								Authorization: `Bearer ${relay.token}`,
							},
							body: JSON.stringify({
								request_id: randomUUID(),
								targets: [sessionId],
								confirmed: true,
							}),
							signal: AbortSignal.timeout(5_000),
						},
					).catch(() => {});
				}
				await this.ackDirectEvent(ackId, true, null, null);
				await this.hideHud(bindingId).catch(() => {});
				return;
			}
			case "voice_utterance": {
				const sessionId = await this.resolveBoundSessionId(event.binding_id);
				if (!sessionId) {
					await this.ackDirectEvent(
						ackId,
						false,
						"no_active_session",
						event.text ?? null,
					);
					return;
				}
				const relayRes = await this.relayVoiceUtterance({
					sessionId,
					requestId,
					text: event.text ?? "",
					audioBase64: event.audio_b64 ?? undefined,
					sampleRate: event.sample_rate ?? undefined,
				});
				await this.ackDirectEvent(
					ackId,
					relayRes.ok,
					relayRes.ok
						? null
						: (relayRes.message ?? relayRes.errorCode ?? "voice_failed"),
					relayRes.text ?? null,
				);
				const displayLine = relayRes.ok
					? summarizeDirectReply({ text: relayRes.text })
					: (relayRes.message ?? relayRes.errorCode ?? "");
				if (displayLine) {
					await this.displayHud(bindingId, requestId, displayLine).catch(
						() => {},
					);
				}
				return;
			}
			case "direct_submit": {
				const promptText = String(event.text ?? "").trim();
				if (!promptText) {
					await this.ackDirectEvent(ackId, false, "empty_prompt", null);
					return;
				}
				const sessionId = await this.resolveBoundSessionId(event.binding_id);
				const relay = this.getBackendRelay?.();
				if (!sessionId || !relay?.url || !relay.token) {
					await this.ackDirectEvent(ackId, false, "backend_unavailable", null);
					return;
				}
				const controller = new AbortController();
				this.activeDirectControllers.set(bindingId, controller);
				try {
					const endpoint = `${relay.url.replace(/\/$/, "")}/v1/desktop/sessions/${encodeURIComponent(sessionId)}/messages`;
					const res = await this.fetchImpl(endpoint, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: `Bearer ${relay.token}`,
						},
						body: JSON.stringify({
							request_id: requestId,
							text: promptText,
							images: [],
							mode: "prompt",
						}),
						signal: controller.signal,
					});
					const body = (await res.json().catch(() => ({}))) as {
						result?: unknown;
						detail?: { message?: string } | string;
						response?: string;
						text?: string;
					};
					if (res.ok) {
						await this.ackDirectEvent(ackId, true, null, null);
						const replyText = summarizeDirectReply(body.result ?? body);
						if (replyText) {
							await this.displayHud(bindingId, requestId, replyText).catch(
								() => {},
							);
						}
					} else {
						const errMsg =
							typeof body.detail === "string"
								? body.detail
								: (body.detail?.message ?? `http_${res.status}`);
						await this.ackDirectEvent(ackId, false, errMsg, null);
						await this.displayHud(bindingId, requestId, errMsg).catch(() => {});
					}
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					await this.ackDirectEvent(ackId, false, msg, null);
				} finally {
					if (this.activeDirectControllers.get(bindingId) === controller) {
						this.activeDirectControllers.delete(bindingId);
					}
				}
				return;
			}
		}
	}

	/**
	 * Relay a direct HUD voice utterance into `/v1/desktop/voice/utterance` on
	 * the Local Operator backend daemon, strictly preserving:
	 * - V7: voice NEVER approves pending asks/approvals (backend enforces 409
	 *   `approval_pending`, which we surface honestly and never bypass).
	 * - V13: dashed UUID `request_id`, explicit `session_id`, multipart form data
	 *   carrying EXACTLY ONE of `text` or `file`, unwrapping FastAPI `CRUDResponse`.
	 */
	async relayVoiceUtterance(
		req: ComputerVoiceUtteranceRequest,
	): Promise<ComputerVoiceUtteranceResponse> {
		const trimmed = String(req.text ?? "").trim();
		const audioB64 = String(req.audioBase64 ?? "").trim();
		if (!trimmed && !audioB64) {
			return {
				ok: false,
				status: 422,
				errorCode: "empty_transcript",
				message: "Voice utterance text must not be empty.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		}
		if (!req.sessionId || typeof req.sessionId !== "string") {
			return {
				ok: false,
				status: 422,
				errorCode: "invalid_voice_request",
				message: "Voice utterance requires a bound sessionId.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		}
		if (!req.requestId || !UUID_RE.test(req.requestId)) {
			return {
				ok: false,
				status: 422,
				errorCode: "invalid_voice_request",
				message: "Voice utterance requires a dashed UUID requestId (V13).", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		}
		const requestId = req.requestId;

		const relay = this.getBackendRelay?.();
		if (!relay || !relay.url || !relay.token) {
			return {
				ok: false,
				status: 503,
				errorCode: "backend_unavailable",
				message: "Local Operator backend is not connected.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		}

		const form = new FormData();
		form.append("session_id", req.sessionId);
		form.append("request_id", requestId);
		if (trimmed) {
			form.append("text", trimmed);
		} else {
			const rawAudio = Buffer.from(audioB64, "base64");
			const wav = ensureWavBuffer(rawAudio, req.sampleRate);
			form.append(
				"file",
				new Blob([new Uint8Array(wav)], { type: "audio/wav" }),
				"utterance.wav",
			);
		}
		form.append("allow_approval", "false");

		try {
			const endpoint = `${relay.url.replace(/\/$/, "")}/v1/desktop/voice/utterance`;
			const res = await this.fetchImpl(endpoint, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${relay.token}`,
				},
				body: form,
				signal: AbortSignal.timeout(15_000),
			});
			const body = (await res.json().catch(() => ({}))) as {
				result?: { text?: string; admission?: unknown };
				text?: string;
				admission?: unknown;
				detail?: { code?: string; message?: string } | string;
			};
			if (res.ok) {
				// FastAPI wraps responses in `CRUDResponse { status, message, result: { text, path, admission } }`.
				const data =
					body.result && typeof body.result === "object" ? body.result : body;
				return {
					ok: true,
					status: res.status,
					text: data.text ?? trimmed,
					admission: data.admission,
				};
			}
			const detailObj =
				typeof body.detail === "object" && body.detail !== null
					? body.detail
					: null;
			return {
				ok: false,
				status: res.status,
				errorCode: detailObj?.code ?? `http_${res.status}`,
				message:
					detailObj?.message ??
					(typeof body.detail === "string"
						? body.detail
						: `Backend refused voice utterance (${res.status})`), // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		} catch (error) {
			return {
				ok: false,
				status: 503,
				errorCode: "transport_failed",
				message: error instanceof Error ? error.message : String(error),
			};
		}
	}

	/**
	 * Clean shutdown on Electron app quit:
	 * - Never kills an unowned companion process that another CLI/TUI session started.
	 * - When we spawned the child, avoids interrupting an external session's active
	 *   lease unless `force: true` is passed (e.g. companion-only TCC restart).
	 */
	async stop(options: { force?: boolean } = {}): Promise<void> {
		if (this.healthTimer) {
			clearInterval(this.healthTimer);
			this.healthTimer = null;
		}
		this.stopDirectEventPoller();
		const child = this.child;
		if (!child) return;

		if (!options.force) {
			const status = await this.refreshStatus().catch(() => null);
			if (
				status?.activeLeaseSessionId &&
				status.activeLeaseSessionId !== "desktop-ui"
			) {
				this.log.info(
					`[computer] leaving companion running for external session lease ${status.activeLeaseSessionId}`,
				);
				this.child = null;
				return;
			}
		}

		this.child = null;
		this.ownedInstanceId = null;
		try {
			child.kill("SIGTERM");
		} catch {
			// Process may already have exited.
		}
		await new Promise<void>((resolvePromise) => {
			const timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// Already gone.
				}
				resolvePromise();
			}, 2_000);
			timer.unref?.();
			child.once("exit", () => {
				clearTimeout(timer);
				resolvePromise();
			});
		});
	}

	/** Synchronous emergency cleanup for `process.on("exit")`. */
	stopNow(): void {
		if (this.healthTimer) {
			clearInterval(this.healthTimer);
			this.healthTimer = null;
		}
		this.stopDirectEventPoller();
		const child = this.child;
		this.child = null;
		this.ownedInstanceId = null;
		if (!child) return;
		try {
			child.kill("SIGTERM");
		} catch {
			// Best effort on exit.
		}
	}
}

/**
 * Register main-process IPC handlers for Computer Settings and direct HUD
 * controls, authorizing ONLY the trusted main window's main frame.
 */
export function registerComputerHostIPC(options: {
	ipcMain: Electron.IpcMain;
	manager: ComputerHostManager;
	isAuthorizedSender: (event: Electron.IpcMainInvokeEvent) => boolean;
}): () => void {
	const { ipcMain, manager, isAuthorizedSender } = options;
	const assertTrusted = (event: Electron.IpcMainInvokeEvent) => {
		if (!isAuthorizedSender(event)) {
			throw new Error(
				"This window is not authorized to control Local Operator Computer.",
			);
		}
	};

	const channels = [
		COMPUTER_IPC_CHANNELS.status,
		COMPUTER_IPC_CHANNELS.shortcutGet,
		COMPUTER_IPC_CHANNELS.shortcutValidate,
		COMPUTER_IPC_CHANNELS.shortcutTest,
		COMPUTER_IPC_CHANNELS.shortcutSave,
		COMPUTER_IPC_CHANNELS.permissionsGuide,
		COMPUTER_IPC_CHANNELS.voiceToggle,
		COMPUTER_IPC_CHANNELS.hudShow,
		COMPUTER_IPC_CHANNELS.hudHide,
		COMPUTER_IPC_CHANNELS.hudDisplay,
		COMPUTER_IPC_CHANNELS.restart,
		COMPUTER_IPC_CHANNELS.voiceUtterance,
	];
	for (const ch of channels) {
		ipcMain.removeHandler(ch);
	}

	ipcMain.handle(COMPUTER_IPC_CHANNELS.status, async (event) => {
		assertTrusted(event);
		return await manager.refreshStatus();
	});
	ipcMain.handle(COMPUTER_IPC_CHANNELS.shortcutGet, (event) => {
		assertTrusted(event);
		return manager.getShortcutState();
	});
	ipcMain.handle(
		COMPUTER_IPC_CHANNELS.shortcutValidate,
		(event, chord: string) => {
			assertTrusted(event);
			return manager.validateShortcut(String(chord ?? ""));
		},
	);
	ipcMain.handle(
		COMPUTER_IPC_CHANNELS.shortcutTest,
		async (event, timeoutMs?: number) => {
			assertTrusted(event);
			const bounded =
				typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
					? Math.max(1_000, Math.min(30_000, timeoutMs))
					: 10_000;
			return await manager.testShortcutDelivery(bounded);
		},
	);
	ipcMain.handle(
		COMPUTER_IPC_CHANNELS.shortcutSave,
		async (event, chord: string) => {
			assertTrusted(event);
			return await manager.saveShortcut(String(chord ?? ""));
		},
	);
	ipcMain.handle(
		COMPUTER_IPC_CHANNELS.permissionsGuide,
		async (event, req: ComputerPermissionGuideRequest) => {
			assertTrusted(event);
			return await manager.openPermissionsGuide(req);
		},
	);
	ipcMain.handle(
		COMPUTER_IPC_CHANNELS.voiceToggle,
		async (event, req: ComputerVoiceToggleRequest) => {
			assertTrusted(event);
			return await manager.toggleVoice(req);
		},
	);
	ipcMain.handle(
		COMPUTER_IPC_CHANNELS.hudShow,
		async (event, bindingId: string) => {
			assertTrusted(event);
			return await manager.showHud(String(bindingId ?? "desktop-ui"));
		},
	);
	ipcMain.handle(
		COMPUTER_IPC_CHANNELS.hudHide,
		async (event, bindingId: string) => {
			assertTrusted(event);
			return await manager.hideHud(String(bindingId ?? "desktop-ui"));
		},
	);
	ipcMain.handle(
		COMPUTER_IPC_CHANNELS.hudDisplay,
		async (
			event,
			payload: { bindingId: string; messageId: string; text: string },
		) => {
			assertTrusted(event);
			return await manager.displayHud(
				String(payload?.bindingId ?? "desktop-ui"),
				String(payload?.messageId ?? randomUUID()),
				String(payload?.text ?? ""),
			);
		},
	);
	ipcMain.handle(
		COMPUTER_IPC_CHANNELS.restart,
		async (event, reason?: string) => {
			assertTrusted(event);
			return await manager.restartCompanion(
				typeof reason === "string" && reason ? reason : "after_tcc_restart",
			);
		},
	);
	ipcMain.handle(
		COMPUTER_IPC_CHANNELS.voiceUtterance,
		async (event, req: ComputerVoiceUtteranceRequest) => {
			assertTrusted(event);
			return await manager.relayVoiceUtterance(req);
		},
	);

	return () => {
		for (const ch of channels) {
			ipcMain.removeHandler(ch);
		}
	};
}

/** Convenience helper so tests and callers can inspect the bundle name constant. */
export function isComputerAppPath(filePath: string): boolean {
	return basename(filePath) === COMPUTER_MACOS_APP_NAME;
}
