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
 *    in main, passed exclusively to our spawned child via private env (direct
 *    spawn) or a `0600` one-shot `--control-key-file` (macOS LaunchServices
 *    `.app` launch), and NEVER crosses argv, IPC to any renderer, or `host.json`.
 * 4. Zero startup/spawn/mic/hotkey in headless or `--lo-launch-probe` runs.
 * 5. Direct HUD voice relay posts to `/v1/desktop/voice/utterance` preserving
 *    V7 ("voice never approves") and V13 (dashed UUID `request_id`, session
 *    binding, no approval bypass).
 */

import {
	type ChildProcess,
	execFile,
	execFileSync,
	spawn,
} from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	constants,
	closeSync,
	cpSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	COMPUTER_BUNDLE_ID,
	COMPUTER_HARD_DENIED_APP_IDS,
	COMPUTER_IPC_CHANNELS,
	COMPUTER_MACOS_APP_NAME,
	COMPUTER_MACOS_EXECUTABLE,
	COMPUTER_PROTO_VERSION,
	COMPUTER_RUST_BINARY_UNIX,
	COMPUTER_RUST_BINARY_WIN,
	type ComputerAppEntry,
	type ComputerApproveAndGuideRequest,
	type ComputerApproveAndGuideResponse,
	type ComputerBlocklistMutationResult,
	type ComputerBlocklistSnapshot,
	type ComputerCompanionStatus,
	type ComputerDirectEvent,
	type ComputerPermissionGuideRequest,
	type ComputerPermissionGuideResponse,
	type ComputerPermissionName,
	type ComputerPermissionsSnapshot,
	type ComputerRestartResponse,
	type ComputerShortcutState,
	type ComputerVoiceCaptureId,
	type ComputerVoiceLatencyMetrics,
	type ComputerVoiceLockIgnoredReason,
	type ComputerVoiceLockNotice,
	type ComputerVoiceSampleRequest,
	type ComputerVoiceSampleResponse,
	type ComputerVoiceToggleRequest,
	type ComputerVoiceToggleResponse,
	type ComputerVoiceUtteranceRequest,
	type ComputerVoiceUtteranceResponse,
	type ValidateComputerShortcutResult,
	computerAppIdMatchForms,
	formatComputerShortcutDisplay,
	isForbiddenComputerAppId,
	isHardDeniedComputerApp,
	normalizeComputerAppId,
	validateComputerShortcut,
} from "../shared/computer-use";
import { quickSendConfigDir, readQuickSendValue } from "./local-config";
import {
	VOICE_LOCK_LIVE_STAGE_A_FALLBACK_CODE,
	VoiceLockLiveBridge,
	type VoiceLockLiveClosedOutcome,
	type VoiceLockLiveStatusCue,
	type VoiceLockLiveTranscriptAdmittedEvent,
	type VoiceLockLiveTranscriptRefusedEvent,
	type VoiceLockLiveWebSocketFactory,
	mapLiveCloseToFailClosedNotice,
} from "./voice-lock-live-bridge";

const HEADER_SESSION_KEY = "X-Local-Operator-Computer-Key";
const HEADER_INSTANCE_ID = "X-Local-Operator-Computer-Instance";
const HEADER_CONTROL_KEY = "X-Local-Operator-Computer-Control-Key";
const CONTROL_KEY_ENV = "LOCAL_OPERATOR_COMPUTER_CONTROL_KEY";
const MANAGED_ENV = "LOCAL_OPERATOR_COMPUTER_MANAGED";
const SHORTCUT_STORE_FILENAME = "computer-shortcut.json";
const POLICY_FILENAME = "computer-use-policy.json";
const POLICY_VERSION = 2;
const INSTALLED_APPS_CACHE_TTL_MS = 30_000;
const RESTART_INTENT_FILENAME = "restart-intent.json";
const RESTART_INTENT_MAX_AGE_S = 60;
const MACOS_APP_EXECUTABLE_RE = /\.app[/\\]Contents[/\\]MacOS[/\\][^/\\]+$/;
const LAUNCH_SERVICES_HEALTH_TIMEOUT_MS = 8_000;
const DIRECT_SPAWN_HEALTH_TIMEOUT_MS = 5_000;
const PID_WATCH_INTERVAL_MS = 500;
const TRAILING_SLASH_RE = /\/$/;
const COMPUTER_ROOT_KEY_RE = /^[a-f0-9]{64}$/;
const COMPUTER_REVISION_RE = /^[a-f0-9]{32}$/;
const DIRECT_LONG_POLL_WAIT_MS = 15_000;
const DIRECT_LONG_POLL_HTTP_TIMEOUT_MS = DIRECT_LONG_POLL_WAIT_MS + 5_000;
const DIRECT_POLL_REARM_MS = 10;
const DIRECT_POLL_IDLE_MS = 200;
const LEGACY_FAST_EMPTY_THRESHOLD_MS = 100;
const LEGACY_FAST_EMPTY_STREAK_LIMIT = 2;
const VOICE_PREWARM_DEBOUNCE_MS = 10_000;
/** Companion capability covering host-routed mic presses, `POST /voice/cue` and `stream.discard`. */
const VOICE_HOST_ROUTING_CAPABILITY = "voice_host_routing";
const LOCAL_VOICE_GENERATION_RE = /^\d+$/;
/** How long one `voice_lock_live_supported` reading is trusted before it is re-read. */
const VOICE_LIVE_PROBE_TTL_MS = 60_000;
/**
 * After the hub answers `4501` (live transcription is off for this account), stop routing
 * Pill mic presses through main for this long. A dark hub then costs the user nothing: the
 * Pill is back on today's local path instead of a failed live attempt on every press.
 */
const VOICE_LIVE_DARK_LATCH_MS = 5 * 60_000;
/** `direct_cancel` reasons that mean "drop what I was saying", not "I am speaking over you". */
const LIVE_DISCARD_CANCEL_REASONS = new Set(["esc_stop_voice", "hud_hidden"]);
const VALID_PERMISSION_NAMES = new Set<ComputerPermissionName>([
	"accessibility",
	"screen_recording",
	"microphone",
	"input",
]);
const STALE_HEARTBEAT_S = 45;
const ASSISTANT_REPLY_TIMEOUT_MS = 120_000;
const ASSISTANT_POLL_INTERVAL_MS = 200;
const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLACEHOLDER_BINDING_IDS = new Set([
	"desktop-ui",
	"direct-local",
	"default",
	"hud",
]);

const VOICE_METRIC_KEYS = [
	"onset_detect_ms",
	"eos_detect_ms",
	"trim_saved_ms",
	"queue_wait_ms",
	"audio_duration_ms",
] as const;

/**
 * Project ONLY allowlisted finite numeric latency fields from wire `voice_metrics`.
 * Drops all unknown, non-numeric, NaN/Infinity, string, or nested object fields so
 * telemetry logs, snapshots, and hooks can never carry transcript/audio/secret text.
 */
export function sanitizeVoiceMetrics(
	raw: unknown,
): ComputerVoiceLatencyMetrics | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return null;
	}
	const source = raw as Record<string, unknown>;
	const projected: ComputerVoiceLatencyMetrics = {};
	let hasAny = false;
	for (const key of VOICE_METRIC_KEYS) {
		const value = source[key];
		if (typeof value === "number" && Number.isFinite(value)) {
			projected[key] = value;
			hasAny = true;
		}
	}
	return hasAny ? projected : null;
}

/**
 * Return a safe, token-free short error reason for main-process diagnostics.
 * Never logs raw thrown Error objects or messages that might include URLs,
 * headers, or bearer tokens.
 */
function safeErrorReason(error: unknown): string {
	if (error instanceof Error) {
		const code = (error as NodeJS.ErrnoException).code;
		const name = error.name || "Error";
		return code ? `${name}(${String(code)})` : name;
	}
	return "unknown_error";
}

function isLegacyWaitMsRejection(res: {
	ok: false;
	code: string;
	message: string;
	httpStatus?: number;
}): boolean {
	const code = res.code.toLowerCase();
	if (code === "invalid_params" || code === "bad_request") {
		return true;
	}
	if (res.httpStatus === 400) {
		const msg = res.message.toLowerCase();
		return (
			msg.includes("wait_ms") ||
			msg.includes("unknown field") ||
			msg.includes("unknown_field") ||
			msg.includes("unexpected") ||
			msg.includes("invalid")
		);
	}
	return false;
}

function isPlaceholderBindingId(bindingId: string): boolean {
	const trimmed = bindingId.trim();
	return (
		!trimmed ||
		PLACEHOLDER_BINDING_IDS.has(trimmed) ||
		trimmed.startsWith("direct-") ||
		trimmed.startsWith("binding-")
	);
}

function shortcutStorePath(env: NodeJS.ProcessEnv = process.env): string {
	return join(
		quickSendConfigDir(env),
		"run",
		"computer-use",
		SHORTCUT_STORE_FILENAME,
	);
}

function restartIntentPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(
		quickSendConfigDir(env),
		"run",
		"computer-use",
		RESTART_INTENT_FILENAME,
	);
}

function computerPolicyPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(quickSendConfigDir(env), POLICY_FILENAME);
}

/**
 * Whether `raw` may not be used as an app id. Deliberately nothing but the
 * shared rule: the Settings form, this process and core's reader of the policy
 * file must agree, and the reason is on `isForbiddenComputerAppId`.
 */
function isForbiddenRawAppId(raw: string): boolean {
	return isForbiddenComputerAppId(raw);
}

function normalizeBlocklistArray(rawList: readonly string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const item of rawList) {
		if (isForbiddenRawAppId(item)) {
			continue;
		}
		const normalized = normalizeComputerAppId(item);
		if (!normalized) {
			continue;
		}
		if (!seen.has(normalized)) {
			seen.add(normalized);
			result.push(normalized);
		}
	}
	result.sort((a, b) => a.localeCompare(b));
	return result;
}

/**
 * Read one app list from the policy FILE, sorting its strings into entries
 * that pass the app-id rule and entries that do not (`malformed`, verbatim).
 *
 * WHY A MALFORMED ENTRY IS NOT AN ERROR HERE: core refuses the whole file over
 * one such entry and its own unblock call refuses the id, so this process is
 * the only place a person can see the entry and take it out. A reader that
 * also gave up would leave the file unrepairable from the app. Only a list
 * that is not a list of strings is still corruption.
 */
function parseStoredBlocklistArray(
	raw: unknown,
): { ok: true; list: string[]; malformed: string[] } | { ok: false } {
	if (raw === undefined) {
		return { ok: true, list: [], malformed: [] };
	}
	if (!Array.isArray(raw)) {
		return { ok: false };
	}
	const list: string[] = [];
	const malformed: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") {
			return { ok: false };
		}
		if (isForbiddenRawAppId(item)) {
			malformed.push(item);
		} else {
			list.push(item);
		}
	}
	return { ok: true, list, malformed };
}

/**
 * Read an app list from a BACKEND RESPONSE. Strict, unlike the file reader:
 * core never lists an id that breaks the rule, so one here means the response
 * is not what it claims to be.
 */
function parseBlocklistStringArray(
	raw: unknown,
): { ok: true; list: string[] } | { ok: false } {
	if (!Array.isArray(raw)) {
		return { ok: false };
	}
	const list: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string" || isForbiddenRawAppId(item)) {
			return { ok: false };
		}
		list.push(item);
	}
	return { ok: true, list };
}

export type LocalComputerAppPolicyDecision =
	| { allowed: true }
	| {
			allowed: false;
			code: "policy_denied" | "hard_denied_surface";
			message: string;
	  };

/**
 * Evaluate whether `appId` is permitted under the blanket access + local user
 * blocklist model. Fails closed (`policy_denied`) on control, invisible format
 * or line-separator characters, identifiers exceeding 256 characters, empty
 * IDs, corrupt/symlink policy files, a policy file holding a malformed entry,
 * or user-blocked apps, and denies built-in hard-denied surfaces
 * (`hard_denied_surface`).
 */
export function evaluateLocalComputerAppPolicy(
	appId: string,
	env: NodeJS.ProcessEnv = process.env,
): LocalComputerAppPolicyDecision {
	if (typeof appId !== "string" || isForbiddenRawAppId(appId)) {
		return {
			allowed: false,
			code: "policy_denied",
			message:
				"Application identifier contains forbidden control characters or exceeds 256 characters.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
		};
	}
	const normalized = normalizeComputerAppId(appId);
	if (!normalized) {
		return {
			allowed: false,
			code: "policy_denied",
			message: "Application identifier must not be empty.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
		};
	}
	if (isHardDeniedComputerApp(appId)) {
		return {
			allowed: false,
			code: "hard_denied_surface",
			message:
				"This system or credential app is always protected and cannot be controlled.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
		};
	}
	const local = readLocalComputerPolicy(env);
	if (!local.ok) {
		return {
			allowed: false,
			code: "policy_denied",
			message: local.errorMessage,
		};
	}
	if (local.malformedApps.length > 0) {
		// Same answer core gives for this file: nothing is allowed until the
		// entry is removed. Listing the entry (below) is for repair, not a
		// reason to start allowing apps the file's owner may have meant to block.
		return {
			allowed: false,
			code: "policy_denied",
			message:
				"Computer-use policy file contains an invalid app entry; remove it in Settings -> Computer.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
		};
	}
	const forms = new Set(computerAppIdMatchForms(normalized));
	if (
		local.blockedApps.some((entry) =>
			computerAppIdMatchForms(entry).some((form) => forms.has(form)),
		)
	) {
		return {
			allowed: false,
			code: "policy_denied",
			message: "Target application is blocked by computer-use policy.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
		};
	}
	return { allowed: true };
}

type LocalPolicyReadResult =
	| {
			ok: true;
			/** Valid IDs followed by repairable entries, which must remain verbatim. */
			blockedApps: string[];
			malformedApps: string[];
			revision: string | null;
	  }
	| {
			ok: false;
			errorCode: string;
			errorMessage: string;
			resetRevision?: string;
	  };

/** Never follow the policy path or let a FIFO substituted after lstat block main. */
function readPolicySource(filePath: string) {
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	if (!stat.isFile()) return { regular: false } as const;
	const fd = openSync(
		filePath,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const opened = fstatSync(fd);
		if (
			!opened.isFile() ||
			opened.dev !== stat.dev ||
			opened.ino !== stat.ino
		) {
			return { regular: false } as const;
		}
		const bytes = readFileSync(fd);
		const revision = createHash("sha256")
			.update(`${opened.dev}:${opened.ino}:`)
			.update(bytes)
			.digest("hex");
		return { regular: true, bytes, revision } as const;
	} finally {
		closeSync(fd);
	}
}

/** A missing file means an empty list. Unsafe or unreadable paths cannot be reset.
 * Corrupt regular files can be backed up; individual bad IDs are repaired one at a time. */
export function readLocalComputerPolicy(
	env: NodeJS.ProcessEnv = process.env,
): LocalPolicyReadResult {
	let source: ReturnType<typeof readPolicySource>;
	try {
		source = readPolicySource(computerPolicyPath(env));
	} catch {
		return {
			ok: false,
			errorCode: "policy_unreadable",
			errorMessage: "Could not read computer-use policy file.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
		};
	}
	if (!source)
		return { ok: true, blockedApps: [], malformedApps: [], revision: null };
	const corrupt = {
		ok: false,
		errorCode: "policy_corrupt",
		errorMessage: "Invalid computer-use policy file.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
	} as const;
	if (!source.regular) return corrupt;
	const repairable = { ...corrupt, resetRevision: source.revision };
	let parsed: unknown;
	try {
		// Core rejects a BOM, invalid UTF-8 and non-integer version tokens.
		// JSON.parse otherwise silently turns 2.0 / 2e0 into the integer 2.
		const text = new TextDecoder("utf-8", {
			fatal: true,
			ignoreBOM: true,
		}).decode(source.bytes);
		parsed = JSON.parse(text, (key, value, context?: { source?: string }) =>
			key === "version" &&
			typeof value === "number" &&
			context?.source &&
			context.source !== String(value)
				? null
				: value,
		);
	} catch {
		return repairable;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return repairable;
	const obj = parsed as Record<string, unknown>;
	if (
		obj.version !== undefined &&
		obj.version !== 1 &&
		obj.version !== POLICY_VERSION
	) {
		// A newer writer may understand protections that this one does not.
		return typeof obj.version === "number" && obj.version > POLICY_VERSION
			? corrupt
			: repairable;
	}
	const blocked = parseStoredBlocklistArray(obj.blocked_apps);
	const denied = parseStoredBlocklistArray(obj.denied_apps);
	if (!blocked.ok || !denied.ok) return repairable;
	const malformedApps = [...blocked.malformed, ...denied.malformed];
	return {
		ok: true,
		blockedApps: [
			...normalizeBlocklistArray([...blocked.list, ...denied.list]),
			...malformedApps,
		],
		malformedApps,
		revision: source.revision,
	};
}

/** Only a targeted repair may retain malformed IDs. All other edits require a
 * healthy list, and a changed file must be reloaded rather than clobbered. */
function writeLocalComputerPolicy(
	env: NodeJS.ProcessEnv,
	blockedApps: readonly string[],
	revision: string | null,
	preservedInvalid: readonly string[] = [],
):
	| { ok: true; blockedApps: string[] }
	| { ok: false; errorCode: string; errorMessage: string } {
	const filePath = computerPolicyPath(env);
	const configDir = dirname(filePath);
	const normalized = [
		...normalizeBlocklistArray(blockedApps),
		...preservedInvalid,
	];
	const payload = `${JSON.stringify({ version: POLICY_VERSION, blocked_apps: normalized }, null, 2)}\n`;
	const tmpPath = join(configDir, `.${POLICY_FILENAME}.tmp.${randomUUID()}`);
	try {
		mkdirSync(configDir, { recursive: true, mode: 0o700 });
		writeFileSync(tmpPath, payload, { flag: "wx", mode: 0o600 });
		const current = readPolicySource(filePath);
		if (
			current
				? !current.regular || current.revision !== revision
				: revision !== null
		) {
			rmSync(tmpPath, { force: true });
			return {
				ok: false,
				errorCode: "policy_changed",
				errorMessage: "Computer-use policy changed.",
			}; // i18n: ignore main-process diagnostic
		}
		renameSync(tmpPath, filePath);
		return { ok: true, blockedApps: normalized };
	} catch {
		try {
			rmSync(tmpPath, { force: true });
		} catch {
			// Best-effort cleanup of temp file.
		}
		return {
			ok: false,
			errorCode: "policy_write_failed",
			errorMessage: "Failed to save computer-use policy file.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
		};
	}
}

function decodeXmlEntities(raw: string): string {
	return raw
		.replaceAll("&amp;", "&")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&apos;", "'");
}

function extractXmlPlistString(xml: string, key: string): string | null {
	const pattern = new RegExp(
		`<key>\\s*${key}\\s*</key>\\s*<string>([\\s\\S]*?)</string>`,
	);
	const match = pattern.exec(xml);
	if (!match) return null;
	const decoded = decodeXmlEntities(match[1]).trim();
	return decoded.length > 0 ? decoded : null;
}

function readBinaryPlistJson(
	plistPath: string,
): Promise<Record<string, unknown> | null> {
	return new Promise((resolvePromise) => {
		execFile(
			"/usr/bin/plutil",
			["-convert", "json", "-o", "-", plistPath],
			{ timeout: 1_500, maxBuffer: 512 * 1024 },
			(error, stdout) => {
				if (error || !stdout) {
					resolvePromise(null);
					return;
				}
				try {
					const parsed = JSON.parse(stdout);
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
						resolvePromise(parsed as Record<string, unknown>);
						return;
					}
				} catch {
					// Ignore malformed plist JSON conversion.
				}
				resolvePromise(null);
			},
		);
	});
}

async function readMacAppBundleEntry(
	bundlePath: string,
): Promise<ComputerAppEntry | null> {
	const plistPath = join(bundlePath, "Contents", "Info.plist");
	let buf: Buffer;
	try {
		buf = readFileSync(plistPath);
	} catch {
		return null;
	}
	if (buf.length === 0) return null;

	const fallbackName = basename(bundlePath, ".app").trim();
	let bundleId: string | null = null;
	let displayName: string | null = null;

	// Binary plist (`bplist00`) uses async `plutil`; XML plist parses directly with zero subprocess overhead.
	if (buf.subarray(0, 6).toString("ascii") === "bplist") {
		const json = await readBinaryPlistJson(plistPath);
		if (json) {
			if (typeof json.CFBundleIdentifier === "string") {
				bundleId = json.CFBundleIdentifier.trim() || null;
			}
			const rawName =
				(typeof json.CFBundleDisplayName === "string" &&
					json.CFBundleDisplayName.trim()) ||
				(typeof json.CFBundleName === "string" && json.CFBundleName.trim()) ||
				fallbackName;
			displayName = rawName || null;
		}
	} else {
		const xml = buf.toString("utf8");
		bundleId = extractXmlPlistString(xml, "CFBundleIdentifier");
		displayName =
			extractXmlPlistString(xml, "CFBundleDisplayName") ??
			extractXmlPlistString(xml, "CFBundleName") ??
			(fallbackName || null);
	}

	if (!bundleId || isForbiddenRawAppId(bundleId)) {
		return null;
	}
	return {
		appId: bundleId,
		name: displayName || bundleId,
		running: false,
	};
}

/**
 * Discover installed macOS `.app` bundles from standard application folders
 * (`/Applications`, `/System/Applications`, `/System/Applications/Utilities`,
 * `~/Applications`), reading `Info.plist` for human-friendly names and bundle
 * IDs. Protected apps remain discoverable so Settings can explain the refusal.
 */
export async function discoverInstalledMacApps(
	dirs: readonly string[],
): Promise<ComputerAppEntry[]> {
	const bundlePaths: string[] = [];
	const scanDir = (dirPath: string, allowSubdirUtilities: boolean) => {
		let entries: string[];
		try {
			entries = readdirSync(dirPath);
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.endsWith(".app")) {
				bundlePaths.push(join(dirPath, entry));
			} else if (allowSubdirUtilities && entry === "Utilities") {
				scanDir(join(dirPath, entry), false);
			}
		}
	};

	for (const dirPath of dirs) {
		scanDir(dirPath, true);
	}

	const entries = await Promise.all(
		bundlePaths.map((p) => readMacAppBundleEntry(p)),
	);
	const byId = new Map<string, ComputerAppEntry>();
	for (const entry of entries) {
		if (!entry) continue;
		const key = normalizeComputerAppId(entry.appId);
		if (!byId.has(key)) {
			byId.set(key, entry);
		}
	}
	return [...byId.values()];
}

interface PersistedShortcutRecord {
	present: boolean;
	enabled: boolean;
	value: string;
}

function readPersistedShortcut(
	env: NodeJS.ProcessEnv = process.env,
): PersistedShortcutRecord {
	const filePath = shortcutStorePath(env);
	try {
		if (!existsSync(filePath)) {
			return { present: false, enabled: false, value: "" };
		}
		const stat = lstatSync(filePath);
		if (!stat.isFile()) {
			return { present: false, enabled: false, value: "" };
		}
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
			enabled?: unknown;
			value?: unknown;
		};
		if (typeof parsed.value === "string") {
			const enabled =
				typeof parsed.enabled === "boolean"
					? parsed.enabled && parsed.value.length > 0
					: parsed.value.length > 0;
			return { present: true, enabled, value: enabled ? parsed.value : "" };
		}
		return { present: false, enabled: false, value: "" };
	} catch {
		return { present: false, enabled: false, value: "" };
	}
}

function writePersistedShortcut(
	value: string,
	enabled: boolean,
	env: NodeJS.ProcessEnv = process.env,
): void {
	const filePath = shortcutStorePath(env);
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const normalizedEnabled = Boolean(enabled && value.length > 0);
	const tmp = join(dir, `.shortcut-${process.pid}-${randomUUID()}.tmp`);
	writeFileSync(
		tmp,
		JSON.stringify(
			{
				enabled: normalizedEnabled,
				value: normalizedEnabled ? value : "",
				updatedAt: Date.now(),
			},
			null,
			2,
		),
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

export interface RestartIntentRecord {
	reason: string;
	old_instance_id: string;
	requested_at: number;
}

/**
 * Atomically claim and consume `<config_dir>/run/computer-use/restart-intent.json`
 * via POSIX `rename(2)` so a durable OS-triggered TCC quit intent can NEVER fire twice.
 */
export function consumeRestartIntent(
	expectedInstanceId: string,
	env: NodeJS.ProcessEnv = process.env,
	nowUnixS: number = Date.now() / 1000,
): RestartIntentRecord | null {
	if (!expectedInstanceId) return null;
	const intentPath = restartIntentPath(env);
	const dir = dirname(intentPath);
	const claimPath = join(
		dir,
		`.restart-intent-claim-${process.pid}-${randomUUID()}.json`,
	);
	try {
		renameSync(intentPath, claimPath);
	} catch {
		return null;
	}
	try {
		const stat = lstatSync(claimPath);
		if (!stat.isFile()) return null;
		const parsed = JSON.parse(
			readFileSync(claimPath, "utf8"),
		) as Partial<RestartIntentRecord>;
		if (
			typeof parsed.old_instance_id !== "string" ||
			parsed.old_instance_id !== expectedInstanceId ||
			typeof parsed.requested_at !== "number" ||
			!Number.isFinite(parsed.requested_at)
		) {
			return null;
		}
		const ageS = nowUnixS - parsed.requested_at;
		if (ageS < -5 || ageS > RESTART_INTENT_MAX_AGE_S) {
			return null;
		}
		const reason =
			typeof parsed.reason === "string" && parsed.reason.trim().length > 0
				? parsed.reason.trim()
				: "after_tcc_restart";
		return {
			reason,
			old_instance_id: parsed.old_instance_id,
			requested_at: parsed.requested_at,
		};
	} catch {
		return null;
	} finally {
		try {
			rmSync(claimPath, { force: true });
		} catch {
			// Best effort cleanup of claimed temp file.
		}
	}
}

function clearRestartIntent(env: NodeJS.ProcessEnv = process.env): void {
	try {
		rmSync(restartIntentPath(env), { force: true });
	} catch {
		// Best effort when no intent exists.
	}
}

/** Check whether a numeric POSIX PID still refers to a live process via signal 0. */
function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		// EPERM indicates the process exists under another uid; ESRCH means it exited.
		return code === "EPERM";
	}
}

/**
 * Write a `0600` one-shot control token file under `<configDir>/run/computer-use/`
 * using `flag: "wx"` so it is atomically owner-only from creation and never
 * leaks `controlKey` into `/usr/bin/open` argv or process listings.
 */
function writeOneShotControlTokenFile(
	configDir: string,
	controlKey: string,
): string {
	const runDir = join(configDir, "run", "computer-use");
	mkdirSync(runDir, { recursive: true, mode: 0o700 });
	const tokenPath = join(runDir, `control-token-${randomUUID()}`);
	writeFileSync(tokenPath, controlKey, {
		encoding: "utf8",
		mode: 0o600,
		flag: "wx",
	});
	return tokenPath;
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

function compactHudText(raw: string): string {
	const clean = raw.replace(/\s+/g, " ").trim();
	return clean.length > 240 ? `${clean.slice(0, 237)}...` : clean;
}

function extractRawTextFromContent(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const item of content) {
			if (typeof item === "string") {
				parts.push(item);
			} else if (item && typeof item === "object") {
				const block = item as Record<string, unknown>;
				// Durable rows are dumped with Pydantic `exclude_defaults=True`,
				// omitting the default `type: "text"` discriminant (desktop-session-contract.ts).
				if (
					(block.type === undefined || block.type === "text") &&
					typeof block.text === "string"
				) {
					parts.push(block.text);
				}
			}
		}
		return parts.join(" ");
	}
	return "";
}

export function extractTextFromContent(content: unknown): string {
	return compactHudText(extractRawTextFromContent(content));
}

function readSnapshotStreamingFlag(
	payload: Record<string, unknown>,
): boolean | undefined {
	const frontend =
		payload.frontend && typeof payload.frontend === "object"
			? (payload.frontend as Record<string, unknown>)
			: null;
	const nestedSnapshot =
		frontend?.snapshot && typeof frontend.snapshot === "object"
			? (frontend.snapshot as Record<string, unknown>)
			: null;
	if (typeof nestedSnapshot?.streaming === "boolean") {
		return nestedSnapshot.streaming;
	}
	if (typeof frontend?.streaming === "boolean") {
		return frontend.streaming;
	}
	if (typeof payload.streaming === "boolean") {
		return payload.streaming;
	}
	return undefined;
}

function readFrontendUpdateStreamingFlag(
	payload: Record<string, unknown>,
): boolean | undefined {
	const changes =
		payload.changes && typeof payload.changes === "object"
			? (payload.changes as Record<string, unknown>)
			: null;
	if (typeof changes?.streaming === "boolean") {
		return changes.streaming;
	}
	const frontend =
		payload.frontend && typeof payload.frontend === "object"
			? (payload.frontend as Record<string, unknown>)
			: null;
	if (typeof frontend?.streaming === "boolean") {
		return frontend.streaming;
	}
	if (typeof payload.streaming === "boolean") {
		return payload.streaming;
	}
	return undefined;
}

/**
 * Extract ONLY an explicit synchronous assistant answer (never `MessageAdmission.detail`,
 * never a user's own dictated transcript or prompt).
 */
function extractSynchronousAssistantReply(
	raw: unknown,
	userPrompt?: string,
): string {
	if (!raw || typeof raw !== "object") return "";
	const obj = raw as Record<string, unknown>;
	const candidate =
		(typeof obj.response === "string" && obj.response) ||
		(typeof obj.reply === "string" && obj.reply) ||
		(typeof obj.assistant_reply === "string" && obj.assistant_reply) ||
		(typeof obj.answer === "string" && obj.answer) ||
		"";
	const clean = compactHudText(candidate);
	if (!clean) return "";
	if (userPrompt && clean === compactHudText(userPrompt)) {
		return "";
	}
	return clean;
}

function extractHistoryEntries(body: unknown): Array<Record<string, unknown>> {
	if (!body || typeof body !== "object") return [];
	const root = body as Record<string, unknown>;
	const result =
		root.result && typeof root.result === "object"
			? (root.result as Record<string, unknown>)
			: root;
	const payload =
		result.payload && typeof result.payload === "object"
			? (result.payload as Record<string, unknown>)
			: result;
	const history =
		payload.history && typeof payload.history === "object"
			? (payload.history as Record<string, unknown>)
			: payload;
	const list = Array.isArray(history.entries)
		? history.entries
		: Array.isArray(result.entries)
			? result.entries
			: Array.isArray(result.messages)
				? result.messages
				: [];
	return list.filter(
		(row): row is Record<string, unknown> =>
			Boolean(row) && typeof row === "object",
	);
}

function entryIdOf(entry: Record<string, unknown>): string {
	if (typeof entry.id === "string" && entry.id) return entry.id;
	const payload =
		entry.payload && typeof entry.payload === "object"
			? (entry.payload as Record<string, unknown>)
			: null;
	if (payload && typeof payload.id === "string" && payload.id) {
		return payload.id;
	}
	return "";
}

function assistantTextOfEntry(entry: Record<string, unknown>): string {
	const payload =
		entry.payload && typeof entry.payload === "object"
			? (entry.payload as Record<string, unknown>)
			: entry;
	if (payload.role !== "assistant") return "";
	const fromContent = extractTextFromContent(payload.content);
	if (fromContent) return fromContent;
	if (typeof payload.text === "string") return compactHudText(payload.text);
	if (typeof payload.response === "string") {
		return compactHudText(payload.response);
	}
	return "";
}

function collectBaselineAssistantIds(body: unknown): Set<string> {
	const ids = new Set<string>();
	for (const entry of extractHistoryEntries(body)) {
		const payload =
			entry.payload && typeof entry.payload === "object"
				? (entry.payload as Record<string, unknown>)
				: entry;
		if (payload.role !== "assistant") continue;
		const id = entryIdOf(entry);
		if (id) ids.add(id);
	}
	return ids;
}

function findNewAssistantReply(
	body: unknown,
	baselineIds: Set<string>,
): string {
	const entries = extractHistoryEntries(body);
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		const id = entryIdOf(entry);
		if (id && baselineIds.has(id)) continue;
		const text = assistantTextOfEntry(entry);
		if (text) return text;
	}
	return "";
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise<void>((resolvePromise) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolvePromise();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolvePromise();
		}, ms);
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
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

export const VOICE_LOCK_FAIL_CLOSED_CODES: ReadonlySet<string> = new Set([
	"voice_profile_not_found",
	"voice_profile_recalibration_required",
	"personal_auth_required",
	"consent_required",
	"consent_version_stale",
	"isolation_unavailable",
	"isolation_unacknowledged",
	"speaker_isolation_unsupported_provider",
	"speaker_isolation_unsupported_model",
]);

export interface ComputerVoiceLockStats {
	filteredCount: number;
	insufficientAudioCount: number;
	failClosedCount: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Concise single-line HUD/notice status for Voice Lock fail-closed errors
 * (never leaks raw JSON envelopes onto the pill HUD; renderer localizes by `code`).
 */
function formatVoiceLockFailClosedStatus(code: string): string {
	switch (code) {
		case "voice_profile_not_found":
		case "voice_profile_recalibration_required":
			return "Voice Lock requires calibration in Settings › Speech."; // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
		case "personal_auth_required":
			return "Voice Lock requires a personal Radient sign-in."; // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
		case "consent_required":
		case "consent_version_stale":
			return "Voice Lock needs updated consent in Settings › Speech."; // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
		case "isolation_unavailable":
			return "Voice Lock is temporarily unavailable."; // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
		case "isolation_unacknowledged":
			return "Voice Lock could not verify speaker filtering."; // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
		case "speaker_isolation_unsupported_provider":
		case "speaker_isolation_unsupported_model":
			return "Voice Lock is not supported by the active speech provider."; // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
		default:
			return "Voice Lock blocked dictation — check Settings › Speech."; // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
	}
}

export interface ComputerVoiceDispatchMetrics {
	seq: number;
	kind: "voice_onset" | "voice_utterance";
	queueToHostMs: number | null;
	hostToDispatchMs: number | null;
	voiceMetrics: ComputerVoiceLatencyMetrics | null;
	voiceLockStats?: ComputerVoiceLockStats;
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
	/** Active desktop session ID used only for first-use cwd/model hints, never as the Computer identity. */
	getActiveSessionId?: () => string | null;
	/** Optional hook invoked immediately on `direct_cancel` or `voice_onset` to interrupt any active TTS/audio playback. */
	onCancelPlayback?: (sessionId: string | null) => void;
	/** Optional hook called when the native Computer companion acquires or releases mic ownership for the active desktop voice slot. */
	onCompanionVoiceActiveChange?: (
		active: boolean,
		sessionId: string | null,
	) => void;
	/** Optional hook receiving numeric-only voice dispatch latency metrics (never audio/transcript). */
	onVoiceMetrics?: (metrics: ComputerVoiceDispatchMetrics) => void;
	/** Optional logger callbacks. */
	log?: {
		info: (msg: string) => void;
		warn: (msg: string) => void;
		error: (msg: string, err?: unknown) => void;
	};
	/** Push callback to broadcast status/shortcut/Voice Lock notices to the main window. */
	onStatusChange?: (status: ComputerCompanionStatus) => void;
	onShortcutChange?: (state: ComputerShortcutState) => void;
	onVoiceLockNotice?: (notice: ComputerVoiceLockNotice) => void;
	execRunner?: ExecRunner;
	spawnImpl?: typeof spawn;
	fetchImpl?: typeof fetch;
	/** Optional WebSocket factory override for Stage B live bridge tests (defaults to native WebSocket). */
	createWebSocket?: VoiceLockLiveWebSocketFactory;
	/** Optional drain timeout after `session.flush` on continuous-listening stop (default 1200 ms). */
	liveFlushDrainMs?: number;
	/** Optional override for installed macOS `.app` discovery directories (used in tests). */
	installedAppDirs?: string[];
}

interface VoiceOwner {
	id: ComputerVoiceCaptureId;
	controller: AbortController;
}

interface ActiveDirectTask {
	bindingId: string;
	requestId: string;
	sessionId: string | null;
	controller: AbortController;
	/** A live turn keeps its original wire identity even if the mic is restarted. */
	voiceOwner?: VoiceOwner;
	/** True once `/messages` or `/v1/desktop/voice/utterance` POST has been dispatched. */
	submitted: boolean;
}

interface ComputerSessionLease {
	sessionId: string;
	rootKey: string;
	binding: string;
	revision: string;
	key: string;
	baselineAssistantIds: Set<string>;
	verified: boolean;
}

interface BoundSessionInfo {
	sessionId: string;
	baselineAssistantIds: Set<string>;
	rootKey: string;
	revision: string;
	lease: ComputerSessionLease;
}

interface ComputerSessionEnsureResult {
	sessionId: string | null;
	binding: string;
	rootKey: string;
	revision: string;
	created: boolean;
	replayed: boolean;
	key: string;
}

interface ComputerSessionModelHint {
	provider: string;
	model_id: string;
	reasoning_effort: string | null;
	fast_mode: boolean | null;
}

interface ComputerSessionHints {
	cwd: string;
	model?: ComputerSessionModelHint;
}

interface SessionVerification {
	ok: boolean;
	missing: boolean;
	aborted: boolean;
	baselineAssistantIds: Set<string>;
	hints: ComputerSessionHints;
	error: ComputerSessionRelayError | null;
}

/** A relay failure is distinct from an honest empty ensure result. */
class ComputerSessionRelayError extends Error {
	readonly code: string;
	readonly status: number | null;

	constructor(code: string, message: string, status: number | null = null) {
		super(message);
		this.name = "ComputerSessionRelayError";
		this.code = code;
		this.status = status;
	}
}

function sessionLeaseKey(
	rootKey: string,
	binding: string,
	revision: string,
): string {
	return JSON.stringify([rootKey, binding, revision]);
}

function invalidSessionResponse(): ComputerSessionRelayError {
	return new ComputerSessionRelayError("invalid_response", "invalid_response");
}

function isAuthSessionError(error: unknown): boolean {
	return (
		error instanceof ComputerSessionRelayError &&
		(error.status === 401 || error.status === 403)
	);
}

function isRetryableSessionError(error: unknown): boolean {
	return (
		error instanceof ComputerSessionRelayError &&
		(error.code === "backend_timeout" ||
			error.code === "backend_unreachable" ||
			(error.status !== null && error.status >= 500))
	);
}

function sessionVerificationFailure(
	error: ComputerSessionRelayError | null = null,
	missing = false,
	aborted = false,
): SessionVerification {
	return {
		ok: false,
		missing,
		aborted,
		baselineAssistantIds: new Set<string>(),
		hints: { cwd: "~" },
		error,
	};
}

function sessionHttpError(
	body: unknown,
	status: number,
): ComputerSessionRelayError {
	const root = isPlainRecord(body) ? body : {};
	const detail = isPlainRecord(root.detail) ? root.detail : null;
	const code =
		typeof detail?.code === "string" && detail.code.trim()
			? detail.code.trim()
			: `http_${status}`;
	const message =
		typeof detail?.message === "string" && detail.message.trim()
			? detail.message
			: typeof root.detail === "string" && root.detail.trim()
				? root.detail
				: `http_${status}`;
	return new ComputerSessionRelayError(code, message, status);
}

function sessionThrowableError(error: unknown): ComputerSessionRelayError {
	if (error instanceof ComputerSessionRelayError) return error;
	const code =
		error instanceof Error && error.name === "TimeoutError"
			? "backend_timeout"
			: "backend_unreachable";
	// Do not propagate fetch errors verbatim: they can contain URLs or headers.
	return new ComputerSessionRelayError(code, code);
}

/** Read only the DraftModel-shaped first-use hints from a session GET snapshot. */
function sessionHintsFromBody(body: unknown): ComputerSessionHints {
	const root = isPlainRecord(body) ? body : {};
	const result = isPlainRecord(root.result) ? root.result : root;
	const payload = isPlainRecord(result.payload) ? result.payload : result;
	const frontend = isPlainRecord(payload.frontend) ? payload.frontend : null;
	// The nested snapshot is canonical; the flat fallback keeps older loopback
	// fixtures and older backends readable without inventing a second GET.
	const snapshot = isPlainRecord(frontend?.snapshot)
		? frontend.snapshot
		: frontend;
	const cwd =
		typeof snapshot?.cwd === "string" && snapshot.cwd.trim()
			? snapshot.cwd
			: "~";
	const selected = isPlainRecord(snapshot?.selected_model)
		? snapshot.selected_model
		: null;
	if (!selected) return { cwd };
	const provider = selected.provider;
	const modelId = selected?.model_id;
	if (
		typeof provider !== "string" ||
		!provider.trim() ||
		typeof modelId !== "string" ||
		!modelId.trim()
	) {
		return { cwd };
	}
	const effort = selected.reasoning_effort;
	return {
		cwd,
		model: {
			provider,
			model_id: modelId,
			reasoning_effort:
				typeof effort === "string" && effort.trim() ? effort : null,
			fast_mode:
				typeof selected.fast_mode === "boolean" ? selected.fast_mode : null,
		},
	};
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
	private readonly onCancelPlayback?: (sessionId: string | null) => void;
	private readonly onCompanionVoiceActiveChange?: (
		active: boolean,
		sessionId: string | null,
	) => void;
	private readonly onVoiceMetrics?: (
		metrics: ComputerVoiceDispatchMetrics,
	) => void;
	private readonly log: {
		info: (msg: string) => void;
		warn: (msg: string) => void;
		error: (msg: string, err?: unknown) => void;
	};
	private readonly onStatusChange?: (status: ComputerCompanionStatus) => void;
	private readonly onShortcutChange?: (state: ComputerShortcutState) => void;
	private readonly onVoiceLockNotice?: (
		notice: ComputerVoiceLockNotice,
	) => void;
	private readonly execRunner: ExecRunner;
	private readonly spawnImpl?: typeof spawn;
	private readonly fetchImpl: typeof fetch;
	private readonly createWebSocket?: VoiceLockLiveWebSocketFactory;
	private readonly liveFlushDrainMs?: number;
	private readonly installedAppDirs?: string[];
	private installedAppsCache: {
		fetchedAtMs: number;
		apps: ComputerAppEntry[];
	} | null = null;

	/** Process-bound private direct-control key — NEVER exposed to renderer or host.json. */
	private readonly controlKey: string;
	private child: ChildProcess | null = null;
	private bundledPath: string | null = null;
	private stagedPath: string | null = null;
	private stagedBundlePath: string | null = null;
	private executablePath: string | null = null;
	private ownedInstanceId: string | null = null;
	private ownedPid: number | null = null;
	private pendingControlTokenPath: string | null = null;
	private stopping = false;
	private healthTimer: ReturnType<typeof setInterval> | null = null;
	private pidWatchTimer: ReturnType<typeof setInterval> | null = null;
	private directPollTimer: ReturnType<typeof setTimeout> | null = null;
	private directPollAbortController: AbortController | null = null;
	private directPollRunning = false;
	private consecutiveFastEmptyPolls = 0;
	private legacyDirectEventsNoWaitMs = false;
	private legacyDirectEventsInstanceId: string | null = null;
	private lastDirectPollDelayMs = DIRECT_POLL_REARM_MS;
	private lastVoicePrewarmAtMs = 0;
	private lastVoiceDispatchMetrics: ComputerVoiceDispatchMetrics | null = null;
	private voiceLockStats: ComputerVoiceLockStats = {
		filteredCount: 0,
		insufficientAudioCount: 0,
		failClosedCount: 0,
	};
	private pendingVoiceClaim: ComputerVoiceCaptureId | null = null;
	private voiceOwner: VoiceOwner | null = null;
	/** Monotonic epoch fencing companion mic ownership and desktop voice slot mutations. */
	private voiceSlotEpoch = 0;
	/** Active companion voice lease (`ownedBackendSlot` tracks whether THIS manager enabled `/v1/desktop/voice`). */
	private companionVoiceLease: {
		epoch: number;
		sessionId: string;
		ownedBackendSlot: boolean;
	} | null = null;
	/** Serializes `/v1/desktop/voice` enable/disable HTTP mutations so a delayed disable never clobbers a newer enable. */
	private voiceSlotChain: Promise<void> = Promise.resolve();
	private voiceLockLiveBridge: VoiceLockLiveBridge | null = null;
	private voiceLockLiveCue: VoiceLockLiveStatusCue | null = null;
	private voiceLockLiveMode:
		| "idle"
		| "live"
		| "stage_a_fallback"
		| "failed_closed"
		| "reconnecting" = "idle";
	private voiceLockLiveBaselineAssistantIds = new Set<string>();
	/** Last `voice_lock_live_supported` reading from `GET /v1/desktop/voice`. */
	private voiceLiveSupported = false;
	private voiceLiveProbeAtMs = 0;
	private voiceLiveProbeInFlight: Promise<void> | null = null;
	private voiceLiveDarkUntilMs = 0;
	/** What the companion was last told on `/direct/events`; `null` before the first poll. */
	private declaredHostVoiceRouting: boolean | null = null;
	/** Last live cue relayed to the HUD, so a repeat costs no request. */
	private lastRelayedLiveCue: string | null = null;
	/** Serializes `/voice/cue` posts: two cues 100 ms apart must land in order. */
	private liveCueChain: Promise<unknown> = Promise.resolve();
	private lastDirectEventSeq = 0;
	private ackedDirectEventSeq = 0;
	/** Tracked concurrent direct_submit / voice_utterance tasks keyed by bindingId so direct_cancel aborts immediately. */
	private activeDirectTasks = new Map<string, ActiveDirectTask>();
	/** Native binding -> verified dedicated ID; the backend ensure result remains authority. */
	private bindingSessions = new Map<string, string>();
	/** Revocable cache metadata; never a substitute for the next ensure response. */
	private sessionLease: ComputerSessionLease | null = null;
	private sessionLeaseKey: string | null = null;
	private sessionLeaseMutationSeq = 0;
	private sessionLeaseRevoked = false;
	private sessionRequestSeq = 0;
	private sessionCacheEpoch = 0;
	private bindingRequestSeq = new Map<string, number>();
	private sessionHintsByBinding = new Map<string, ComputerSessionHints>();
	private sessionMutationChain: Promise<void> = Promise.resolve();
	/** Deduplicates compatible in-flight binds without letting a probe join a create. */
	private pendingBinds = new Map<
		string,
		{
			promise: Promise<BoundSessionInfo | null>;
			signal?: AbortSignal;
			create: boolean;
		}
	>();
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
		this.onCancelPlayback = options.onCancelPlayback;
		this.onCompanionVoiceActiveChange = options.onCompanionVoiceActiveChange;
		this.onVoiceMetrics = options.onVoiceMetrics;
		this.log = options.log ?? {
			info: () => {},
			warn: () => {},
			error: () => {},
		};
		this.onStatusChange = options.onStatusChange;
		this.onShortcutChange = options.onShortcutChange;
		this.onVoiceLockNotice = options.onVoiceLockNotice;
		this.execRunner = options.execRunner ?? defaultExecRunner;
		this.spawnImpl = options.spawnImpl;
		this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
		this.createWebSocket = options.createWebSocket;
		this.liveFlushDrainMs = options.liveFlushDrainMs;
		this.installedAppDirs = options.installedAppDirs;

		this.controlKey = randomBytes(32).toString("hex");
		// U1 explicit opt-in invariant: fresh state defaults to enabled=false and NEVER
		// auto-claims alt+space/ctrl+space until the user explicitly enables and saves it.
		const persisted = readPersistedShortcut(this.env);
		const optedIn =
			persisted.present && persisted.enabled && persisted.value.length > 0;
		this.shortcutState = optedIn
			? {
					enabled: true,
					value: persisted.value,
					display: formatComputerShortcutDisplay(
						persisted.value,
						this.platform,
					),
					status: "unavailable",
					deliveryVerified: false,
					reason: "Companion not started yet",
				}
			: {
					enabled: false,
					value: "",
					display: "",
					status: "unavailable",
					deliveryVerified: false,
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
	async start(
		options: { afterTccRestart?: boolean; noHotkey?: boolean } = {},
	): Promise<boolean> {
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
				this.stagedBundlePath = staged.stagedAppPath;
				this.executablePath = staged.executablePath;
				this.log.info(
					`[computer] staged macOS companion at ${staged.stagedAppPath} (updated=${staged.updated})`,
				);
			} else {
				this.stagedPath = this.bundledPath;
				this.stagedBundlePath = null;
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

		const launched = await this.spawnCompanion(options);
		if (!launched.ok) {
			return false;
		}

		let ready = false;
		try {
			ready = await this.waitForHealth(
				launched.mode === "launchservices"
					? LAUNCH_SERVICES_HEALTH_TIMEOUT_MS
					: DIRECT_SPAWN_HEALTH_TIMEOUT_MS,
				launched,
			);
		} finally {
			// Best-effort cleanup of one-shot control token file if the companion
			// never started or failed before consuming it.
			this.cleanupPendingControlToken();
		}

		if (ready) {
			this.lastDirectEventSeq = 0;
			this.ackedDirectEventSeq = 0;
			this.legacyDirectEventsNoWaitMs = false;
			this.legacyDirectEventsInstanceId = this.ownedInstanceId;
			this.startHealthMonitor();
			if (launched.mode === "launchservices") {
				this.startPidWatch();
			}
			await this.syncShortcutToCompanion();
			this.startDirectEventPoller();
			await this.refreshStatus();
			await this.probeDedicatedSessionAfterRestart();
		} else if (launched.mode === "launchservices") {
			this.ownedPid = null;
			this.ownedInstanceId = null;
		}
		return ready;
	}

	private cleanupPendingControlToken(): void {
		const tokenPath = this.pendingControlTokenPath;
		this.pendingControlTokenPath = null;
		if (!tokenPath) return;
		try {
			rmSync(tokenPath, { force: true });
		} catch {
			// Companion normally unlinks the one-shot token file on boot.
		}
	}

	/**
	 * Spawn the companion process.
	 *
	 * On macOS, when launching a real staged `.app` bundle (`.../*.app/Contents/MacOS/...`),
	 * launch via LaunchServices (`/usr/bin/open -g -n -a <bundlePath> --args ...`) rather
	 * than direct `fork`/`exec` so macOS TCC attributes Accessibility, Input Monitoring,
	 * and Screen Recording grants to `Local Operator Computer.app` as its own Responsible
	 * Process instead of attributing them to the outer Electron process. The private
	 * `controlKey` is passed via a `0600` one-shot `--control-key-file` (NEVER in argv).
	 *
	 * Standalone mock scripts (unit tests) and Windows/Linux native binaries spawn
	 * directly with `controlKey` in private child env.
	 */
	private async spawnCompanion(
		options: { afterTccRestart?: boolean; noHotkey?: boolean } = {},
	): Promise<
		| {
				ok: true;
				mode: "launchservices";
				previousInstanceId: string | null;
				launchStartedAtS: number;
				tokenPath: string;
		  }
		| { ok: true; mode: "direct" }
		| { ok: false }
	> {
		const executablePath = this.executablePath;
		if (!executablePath) return { ok: false };

		const configDir = quickSendConfigDir(this.env);
		const useLaunchServices =
			this.platform === "darwin" &&
			MACOS_APP_EXECUTABLE_RE.test(executablePath) &&
			this.stagedBundlePath !== null &&
			existsSync(this.stagedBundlePath);

		if (useLaunchServices && this.stagedBundlePath) {
			const bundlePath = this.stagedBundlePath;
			const previousInstanceId =
				readHostDiscoveryRecord(this.env)?.instance_id ?? null;
			const launchStartedAtS = Date.now() / 1000;
			let tokenPath: string;
			try {
				tokenPath = writeOneShotControlTokenFile(configDir, this.controlKey);
			} catch (error) {
				this.log.error(
					"[computer] failed to write one-shot control token file",
					error,
				);
				this.updateStatus(
					this.buildOfflineStatus(
						error instanceof Error ? error.message : String(error),
					),
				);
				return { ok: false };
			}
			this.pendingControlTokenPath = tokenPath;

			const companionArgs: string[] = [
				"--config-dir",
				configDir,
				"--control-key-file",
				tokenPath,
				"--managed",
			];
			if (options.afterTccRestart) {
				companionArgs.push("--after-tcc-restart");
			}
			if (options.noHotkey) {
				companionArgs.push("--no-hotkey");
			}

			// `/usr/bin/open -g -n -a <bundlePath>` launches via LaunchServices so macOS
			// TCC attributes permissions to `Local Operator Computer.app` itself.
			// `--env LOCAL_OPERATOR_COMPUTER_MANAGED=1` preserves managed-mode semantics
			// alongside `--managed`; `controlKey` NEVER enters argv or `--env`.
			const openArgs: string[] = [
				"-g",
				"-n",
				"-a",
				bundlePath,
				"--env",
				`${MANAGED_ENV}=1`,
				"--args",
				...companionArgs,
			];

			this.child = null;
			this.ownedPid = null;
			this.ownedInstanceId = null;

			const openChild = this.spawnImpl
				? this.spawnImpl("/usr/bin/open", openArgs, {
						stdio: ["ignore", "pipe", "pipe"],
					})
				: spawn("/usr/bin/open", openArgs, {
						stdio: ["ignore", "pipe", "pipe"],
					});

			const openOutcome = await new Promise<{ ok: boolean; error?: string }>(
				(resolvePromise) => {
					let settled = false;
					const stderrChunks: Buffer[] = [];
					openChild.stderr?.on("data", (chunk: Buffer | string) => {
						if (stderrChunks.length < 16) {
							stderrChunks.push(
								typeof chunk === "string" ? Buffer.from(chunk) : chunk,
							);
						}
					});
					const finish = (result: { ok: boolean; error?: string }) => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						resolvePromise(result);
					};
					const timer = setTimeout(() => {
						finish({
							ok: false,
							error: "LaunchServices /usr/bin/open timed out",
						});
					}, 5_000);
					timer.unref?.();
					openChild.once("error", (err) => {
						finish({ ok: false, error: err.message });
					});
					openChild.once("exit", (code, signal) => {
						if (code === 0) {
							// `/usr/bin/open` exits 0 immediately once LaunchServices accepts
							// the launch; do NOT treat this as the companion exiting.
							finish({ ok: true });
							return;
						}
						const stderrText = Buffer.concat(stderrChunks)
							.toString("utf8")
							.trim();
						finish({
							ok: false,
							error:
								stderrText ||
								`/usr/bin/open exited with code=${code ?? "null"} signal=${signal ?? "null"}`,
						});
					});
				},
			);

			if (!openOutcome.ok) {
				this.cleanupPendingControlToken();
				this.log.error(
					`[computer] LaunchServices open failed: ${openOutcome.error ?? "unknown error"}`,
				);
				this.updateStatus(
					this.buildOfflineStatus(
						openOutcome.error ?? "LaunchServices launch failed",
					),
				);
				return { ok: false };
			}

			return {
				ok: true,
				mode: "launchservices",
				previousInstanceId,
				launchStartedAtS,
				tokenPath,
			};
		}

		// Direct spawn (Windows/Linux native binaries and standalone dev/test mocks):
		// pass private control key ONLY via child env.
		const args: string[] = ["--config-dir", configDir];
		if (options.afterTccRestart) {
			args.push("--after-tcc-restart");
		}
		if (options.noHotkey) {
			args.push("--no-hotkey");
		}
		const childEnv: NodeJS.ProcessEnv = {
			...this.env,
			[CONTROL_KEY_ENV]: this.controlKey,
			[MANAGED_ENV]: "1",
		};

		const child = this.spawnImpl
			? this.spawnImpl(executablePath, args, {
					env: childEnv,
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
				})
			: spawn(executablePath, args, {
					env: childEnv,
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
				});
		this.child = child;
		this.ownedPid = child.pid ?? null;
		child.on("exit", (code, signal) => {
			if (this.child === child) {
				const exitedInstanceId = this.ownedInstanceId;
				this.handleOwnedCompanionExit(
					exitedInstanceId,
					`code=${code ?? "null"}, signal=${signal ?? "null"}`,
				);
			} else {
				this.log.info(
					`[computer] companion exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
				);
			}
		});
		child.on("error", (err) => {
			this.log.error("[computer] companion spawn error", err);
			if (this.child === child) {
				this.child = null;
				this.ownedPid = null;
				this.ownedInstanceId = null;
				this.stopDirectEventPoller();
				this.stopPidWatch();
				this.updateStatus(this.buildOfflineStatus(err.message));
			}
		});
		return { ok: true, mode: "direct" };
	}

	private handleOwnedCompanionExit(
		exitedInstanceId: string | null,
		detail: string,
	): void {
		this.log.info(`[computer] companion exited (${detail})`);
		this.child = null;
		this.ownedPid = null;
		this.ownedInstanceId = null;
		this.legacyDirectEventsNoWaitMs = false;
		this.legacyDirectEventsInstanceId = null;
		this.bindingSessions.clear();
		this.pendingBinds.clear();
		this.resetSessionLeaseCache();
		this.stopDirectEventPoller();
		this.stopPidWatch();
		this.updateStatus(this.buildOfflineStatus());

		// U4 durable OS-quit restart handoff: if macOS TCC terminated our owned
		// companion after it persisted `restart-intent.json`, atomically claim &
		// consume the intent once and spawn ONE replacement with preserved controlKey.
		if (!this.stopping && !this.restartInFlight && exitedInstanceId) {
			const intent = consumeRestartIntent(exitedInstanceId, this.env);
			if (intent) {
				void this.respawnFromIntent(intent).catch((error) => {
					this.log.warn(
						`[computer] durable restart-intent respawn failed: ${String(error)}`,
					);
				});
			}
		}
	}

	/**
	 * Verify liveness of a LaunchServices-launched companion via `process.kill(pid, 0)`.
	 * Returns `false` if the companion died and exit handling was triggered.
	 */
	private checkOwnedPidLiveness(): boolean {
		if (this.child !== null || this.ownedPid === null) {
			return true;
		}
		if (isProcessAlive(this.ownedPid)) {
			return true;
		}
		const deadPid = this.ownedPid;
		const exitedInstanceId = this.ownedInstanceId;
		this.handleOwnedCompanionExit(
			exitedInstanceId,
			`pid=${deadPid} no longer alive`,
		);
		return false;
	}

	private async waitForHealth(
		timeoutMs: number,
		launch:
			| {
					mode: "launchservices";
					previousInstanceId: string | null;
					launchStartedAtS: number;
					tokenPath: string;
			  }
			| { mode: "direct" },
	): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (launch.mode === "direct" && this.child === null) {
				return false;
			}
			const record = readHostDiscoveryRecord(this.env);
			const matchesLaunch =
				record !== null &&
				(launch.mode === "direct"
					? this.child?.pid == null || record.pid === this.child.pid
					: record.instance_id !== launch.previousInstanceId &&
						record.started_at >= launch.launchStartedAtS - 2 &&
						Number.isInteger(record.pid) &&
						record.pid > 0 &&
						isProcessAlive(record.pid) &&
						!existsSync(launch.tokenPath));

			if (record && matchesLaunch) {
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
							this.ownedPid = record.pid;
							return true;
						}
					}
				} catch {
					// Companion still binding; retry until deadline.
				}
			}
			await new Promise((r) => setTimeout(r, 100));
		}
		return false;
	}

	private startHealthMonitor(): void {
		if (this.healthTimer) return;
		this.healthTimer = setInterval(() => {
			if (!this.checkOwnedPidLiveness()) return;
			void this.refreshStatus();
		}, 15_000);
		this.healthTimer.unref?.();
	}

	private startPidWatch(): void {
		this.stopPidWatch();
		if (this.child !== null || this.ownedPid === null) return;
		this.pidWatchTimer = setInterval(() => {
			this.checkOwnedPidLiveness();
		}, PID_WATCH_INTERVAL_MS);
		this.pidWatchTimer.unref?.();
	}

	private stopPidWatch(): void {
		if (this.pidWatchTimer) {
			clearInterval(this.pidWatchTimer);
			this.pidWatchTimer = null;
		}
	}

	private updateStatus(status: ComputerCompanionStatus): void {
		const couldRoute = this.lastStatus.capabilities.includes(
			VOICE_HOST_ROUTING_CAPABILITY,
		);
		this.lastStatus = status;
		this.onStatusChange?.(status);
		// The first status from a companion that can route Pill mic presses: find out now
		// whether live mode is available, rather than on the next poll up to 15 s away.
		if (
			!couldRoute &&
			status.capabilities.includes(VOICE_HOST_ROUTING_CAPABILITY)
		) {
			this.refreshVoiceLiveSupport(true);
		}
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

	/**
	 * Push the persisted shortcut chord to our owned companion on startup ONLY when
	 * the user has explicitly opted in (`enabled: true` in `computer-shortcut.json`).
	 * Fresh installs NEVER call `/shortcut/configure` automatically (U1).
	 */
	private async syncShortcutToCompanion(): Promise<void> {
		if (!this.ownedInstanceId) return;
		const persisted = readPersistedShortcut(this.env);
		if (!persisted.present || !persisted.enabled || !persisted.value) {
			this.shortcutState = {
				enabled: false,
				value: "",
				display: "",
				status: "unavailable",
				deliveryVerified: false,
			};
			this.onShortcutChange?.(this.shortcutState);
			return;
		}
		const chord = persisted.value;
		const res = await this.postDirectControl<{
			ok: boolean;
			registered: boolean;
			shortcut: string;
			enabled: boolean;
			error: string | null;
		}>("/shortcut/configure", { shortcut: chord, enabled: true });
		if (!res.ok) return;
		this.shortcutState = {
			enabled: true,
			value: chord,
			display: formatComputerShortcutDisplay(chord, this.platform),
			status: res.result.registered ? "registered" : "taken",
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
			// If no long-poll is currently parked, arm immediately so delivery wakes in < 1 ms.
			if (!this.directPollRunning) {
				this.scheduleDirectEventPoll(DIRECT_POLL_REARM_MS);
			}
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
				enabled: this.shortcutState.enabled,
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

		writePersistedShortcut(verdict.normalized, enabled, this.env);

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
				!configured.ok ||
				!configured.result.ok ||
				(enabled && !configured.result.registered);
			if (registrationFailed) {
				// Roll back persisted store and keep previous working shortcut active.
				if (previousPersisted.present) {
					writePersistedShortcut(
						previousPersisted.value,
						previousPersisted.enabled,
						this.env,
					);
				} else {
					removePersistedShortcut(this.env);
				}
				this.shortcutState = previousState;
				const failureReason = configured.ok
					? (configured.result.error ??
						"Shortcut could not be registered by the OS.")
					: configured.message;
				return {
					enabled: previousState.enabled,
					value: verdict.normalized,
					display: verdict.display,
					status:
						configured.ok && configured.result.ok ? "taken" : "unavailable",
					deliveryVerified: false,
					reason: failureReason,
				};
			}
		}

		this.shortcutState = {
			enabled,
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
			timeoutMs?: number;
			signal?: AbortSignal;
		},
	): Promise<
		| { ok: true; result: TResult }
		| { ok: false; code: string; message: string; httpStatus?: number }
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
		const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 5_000);
		const signal = options.signal
			? AbortSignal.any([options.signal, timeoutSignal])
			: timeoutSignal;
		try {
			const res = await this.fetchImpl(
				`http://127.0.0.1:${record.port}${endpoint}`,
				{
					method: "POST",
					headers,
					body: JSON.stringify(envelope),
					signal,
				},
			);
			const payload = (await res.json().catch(() => ({}))) as {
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
				httpStatus: res.status,
			};
		} catch (error) {
			if (options.signal?.aborted) {
				return {
					ok: false,
					code: "aborted",
					message: "Companion RPC aborted.", // i18n: ignore main-process diagnostic
				};
			}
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
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<
		| { ok: true; result: TResult }
		| { ok: false; code: string; message: string; httpStatus?: number }
	> {
		return await this.postCompanionRpc<TResult>(endpoint, params, {
			sessionId,
			includeControlKey: true,
			invocationSource: "direct_ui",
			timeoutMs: options?.timeoutMs,
			signal: options?.signal,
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
			if (!this.checkOwnedPidLiveness()) {
				return this.lastStatus;
			}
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

	/**
	 * OS Permissions Setup -> Drag-to-Settings follow-through (blanket access model):
	 * Per-app approvals have been removed completely. Once OS permissions are
	 * granted to Local Operator Computer, agents can access all non-blocked,
	 * non-hard-denied apps automatically.
	 *
	 * 1. Backend relay available: calls `POST /v1/desktop/computer/permissions/guide`
	 *    with `{ required_permissions }`. Passes through explicit 4xx/5xx/network
	 *    or schema-invalid errors cleanly. If `missingPermissions` remain and
	 *    backend returned `guide_opened: false`, falls back to opening the guide
	 *    directly on the managed companion.
	 * 2. Standalone (no backend relay): inspects live companion permissions
	 *    directly and opens the native Drag-to-Settings guide for the first
	 *    missing permission; returns explicit `companion_unavailable` or
	 *    `guide_failed` on failure.
	 */
	async approveAndGuidePermissions(
		req: ComputerApproveAndGuideRequest = {},
	): Promise<ComputerApproveAndGuideResponse> {
		const requiredPermissions: ComputerPermissionName[] = [];
		if (Array.isArray(req.requiredPermissions)) {
			for (const perm of req.requiredPermissions) {
				if (
					VALID_PERMISSION_NAMES.has(perm) &&
					!requiredPermissions.includes(perm)
				) {
					requiredPermissions.push(perm);
				}
			}
		}
		if (requiredPermissions.length === 0) {
			requiredPermissions.push("accessibility");
		}

		const computeMissing = (
			perms: Partial<ComputerPermissionsSnapshot> | null | undefined,
		): ComputerPermissionName[] =>
			requiredPermissions.filter((perm) => perms?.[perm] !== "granted");

		const readLivePermissions = async (): Promise<{
			running: boolean;
			permissions: Partial<ComputerPermissionsSnapshot>;
			missingPermissions: ComputerPermissionName[];
		}> => {
			const status = await this.refreshStatus().catch(() => this.lastStatus);
			const permissions: Partial<ComputerPermissionsSnapshot> =
				status.permissions ? { ...status.permissions } : {};
			return {
				running: status.running,
				permissions,
				missingPermissions: computeMissing(status.permissions),
			};
		};

		const makeFailure = (params: {
			status?: number;
			errorCode: string;
			errorMessage: string;
			permissions?: Partial<ComputerPermissionsSnapshot>;
			missingPermissions?: ComputerPermissionName[];
		}): ComputerApproveAndGuideResponse => ({
			missingPermissions: params.missingPermissions ?? [],
			permissions: params.permissions ?? {},
			guideOpened: false,
			guidePermission: null,
			ready: false,
			...(typeof params.status === "number" ? { status: params.status } : {}),
			errorCode: params.errorCode,
			errorMessage: params.errorMessage,
			message: params.errorMessage,
		});

		const relay = this.getBackendRelay?.();
		const hasBackendRelay = Boolean(relay?.url && relay.token);

		if (hasBackendRelay && relay?.url && relay.token) {
			const endpoint = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/computer/permissions/guide`;
			let res: Response;
			try {
				res = await this.fetchImpl(endpoint, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${relay.token}`,
					},
					body: JSON.stringify({
						required_permissions: requiredPermissions,
					}),
					signal: AbortSignal.timeout(10_000),
				});
			} catch (error) {
				this.log.warn(
					`[computer] permissions/guide backend request failed (${safeErrorReason(error)})`,
				);
				const live = await readLivePermissions();
				return makeFailure({
					errorCode: "backend_unreachable",
					errorMessage:
						"Could not reach Local Operator backend for computer permissions setup.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
					permissions: live.permissions,
					missingPermissions: live.missingPermissions,
				});
			}

			let parsedBody: unknown = null;
			let jsonValid = false;
			try {
				parsedBody = await res.json();
				jsonValid =
					parsedBody !== null &&
					typeof parsedBody === "object" &&
					!Array.isArray(parsedBody);
			} catch {
				jsonValid = false;
			}
			const body = (jsonValid ? parsedBody : {}) as {
				result?: unknown;
				detail?: { code?: string; message?: string } | string;
				missing_permissions?: unknown;
				permissions?: unknown;
				guide_opened?: unknown;
				guide_permission?: unknown;
				ready?: unknown;
			};

			if (!res.ok) {
				const detailObj =
					typeof body.detail === "object" &&
					body.detail !== null &&
					!Array.isArray(body.detail)
						? body.detail
						: null;
				const errorCode =
					typeof detailObj?.code === "string" && detailObj.code.trim()
						? detailObj.code.trim()
						: `http_${res.status}`;
				const errorMessage =
					typeof detailObj?.message === "string" && detailObj.message.trim()
						? detailObj.message.trim()
						: typeof body.detail === "string" && body.detail.trim()
							? body.detail.trim()
							: `Backend refused computer permissions setup (${res.status})`; // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
				const live = await readLivePermissions();
				return makeFailure({
					status: res.status,
					errorCode,
					errorMessage,
					permissions: live.permissions,
					missingPermissions: live.missingPermissions,
				});
			}

			const unwrapped = (
				body.result &&
				typeof body.result === "object" &&
				!Array.isArray(body.result)
					? body.result
					: body
			) as Record<string, unknown>;
			const hasExpectedShape =
				typeof unwrapped.ready === "boolean" ||
				Array.isArray(unwrapped.missing_permissions) ||
				(unwrapped.permissions !== null &&
					typeof unwrapped.permissions === "object" &&
					!Array.isArray(unwrapped.permissions));
			if (!jsonValid || !hasExpectedShape) {
				this.log.warn(
					`[computer] permissions/guide returned invalid 2xx payload (status=${res.status})`,
				);
				const live = await readLivePermissions();
				return makeFailure({
					status: res.status,
					errorCode: "invalid_backend_response",
					errorMessage:
						"Local Operator backend returned an invalid permissions response.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
					permissions: live.permissions,
					missingPermissions: live.missingPermissions,
				});
			}

			let permissions: Partial<ComputerPermissionsSnapshot> =
				unwrapped.permissions &&
				typeof unwrapped.permissions === "object" &&
				!Array.isArray(unwrapped.permissions)
					? {
							...(unwrapped.permissions as Partial<ComputerPermissionsSnapshot>),
						}
					: {};
			let missingPermissions: ComputerPermissionName[] = Array.isArray(
				unwrapped.missing_permissions,
			)
				? unwrapped.missing_permissions.filter(
						(item): item is ComputerPermissionName =>
							typeof item === "string" &&
							VALID_PERMISSION_NAMES.has(item as ComputerPermissionName),
					)
				: computeMissing(permissions);
			let guideOpened = Boolean(unwrapped.guide_opened);
			let guidePermission: ComputerPermissionName | null =
				typeof unwrapped.guide_permission === "string" &&
				VALID_PERMISSION_NAMES.has(
					unwrapped.guide_permission as ComputerPermissionName,
				)
					? (unwrapped.guide_permission as ComputerPermissionName)
					: null;

			if (!guideOpened && missingPermissions.length > 0) {
				const firstMissing = missingPermissions[0];
				const guide = await this.openPermissionsGuide({
					permission: firstMissing,
					open: true,
				}).catch(() => null);
				if (guide?.opened) {
					guideOpened = true;
					guidePermission = firstMissing;
				}
			}

			const refreshed = await this.refreshStatus().catch(() => null);
			if (refreshed?.running && refreshed.permissions) {
				permissions = { ...refreshed.permissions };
				missingPermissions = computeMissing(refreshed.permissions);
			}
			const ready =
				missingPermissions.length === 0 &&
				(Boolean(unwrapped.ready) || Boolean(refreshed?.running));

			return {
				missingPermissions,
				permissions,
				guideOpened,
				guidePermission,
				ready,
				errorCode: null,
				errorMessage: null,
			};
		}

		// Standalone OS-permission guide setup when backend relay is absent.
		const live = await readLivePermissions();
		if (!live.running) {
			return makeFailure({
				errorCode: "companion_unavailable",
				errorMessage: "Local Operator Computer companion is not running.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
				permissions: live.permissions,
				missingPermissions: live.missingPermissions,
			});
		}
		if (live.missingPermissions.length === 0) {
			return {
				missingPermissions: [],
				permissions: live.permissions,
				guideOpened: false,
				guidePermission: null,
				ready: true,
				errorCode: null,
				errorMessage: null,
			};
		}

		const firstMissing = live.missingPermissions[0];
		const guide = await this.openPermissionsGuide({
			permission: firstMissing,
			open: true,
		}).catch(() => null);
		if (!guide?.opened) {
			return makeFailure({
				errorCode: "guide_failed",
				errorMessage: "Could not open System Settings permissions guide.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
				permissions: live.permissions,
				missingPermissions: live.missingPermissions,
			});
		}
		// The grant can arrive while the guide opens. Don't overwrite the
		// post-guide status broadcast with a stale denial in the IPC reply.
		const refreshed = await readLivePermissions();
		return {
			missingPermissions: refreshed.missingPermissions,
			permissions: refreshed.permissions,
			guideOpened: true,
			guidePermission: firstMissing,
			ready: refreshed.running && refreshed.missingPermissions.length === 0,
			errorCode: null,
			errorMessage: null,
		};
	}

	private async discoverAvailableApps(): Promise<ComputerAppEntry[]> {
		const byKey = new Map<string, ComputerAppEntry>();

		// 1. Live running apps from companion `POST /apps` `{ operation: "list" }` (best-effort).
		const companionApps = await this.postCompanionRpc<{
			apps?: Array<{ app_id?: unknown; name?: unknown }>;
		}>(
			"/apps",
			{ operation: "list" },
			{
				includeControlKey: false,
				invocationSource: "direct_ui",
				timeoutMs: 2_500,
			},
		).catch(() => null);

		if (companionApps?.ok && Array.isArray(companionApps.result?.apps)) {
			for (const raw of companionApps.result.apps) {
				if (
					typeof raw?.app_id !== "string" ||
					isForbiddenRawAppId(raw.app_id)
				) {
					continue;
				}
				const rawId = raw.app_id.trim();
				if (!rawId) continue;
				const key = normalizeComputerAppId(rawId);
				const name =
					typeof raw?.name === "string" && raw.name.trim()
						? raw.name.trim()
						: rawId;
				byKey.set(key, {
					appId: rawId,
					name,
					running: true,
				});
			}
		}

		// 2. Installed macOS `.app` bundles from /Applications, /System/Applications, ~/Applications.
		const appDirs =
			this.installedAppDirs ??
			(this.platform === "darwin"
				? [
						"/Applications",
						"/System/Applications",
						join(this.home, "Applications"),
					]
				: []);
		if (appDirs.length > 0) {
			const now = Date.now();
			let installed: ComputerAppEntry[];
			if (
				this.installedAppsCache &&
				now - this.installedAppsCache.fetchedAtMs < INSTALLED_APPS_CACHE_TTL_MS
			) {
				installed = this.installedAppsCache.apps;
			} else {
				installed = await discoverInstalledMacApps(appDirs);
				this.installedAppsCache = { fetchedAtMs: now, apps: installed };
			}
			for (const entry of installed) {
				const key = normalizeComputerAppId(entry.appId);
				const existing = byKey.get(key);
				if (existing) {
					// Preserve running=true; upgrade fallback ID name to display name when helpful.
					if (existing.name === existing.appId && entry.name !== entry.appId) {
						byKey.set(key, { ...existing, name: entry.name });
					}
				} else {
					byKey.set(key, entry);
				}
			}
		}

		return [...byKey.values()].sort((a, b) => {
			if (a.running !== b.running) return a.running ? -1 : 1;
			const byName = a.name.localeCompare(b.name, undefined, {
				sensitivity: "base",
			});
			return byName !== 0 ? byName : a.appId.localeCompare(b.appId);
		});
	}

	/**
	 * Read user-blocked apps (`GET /v1/desktop/computer/blocklist` when backend
	 * relay is available, else direct `<config_dir>/computer-use-policy.json`
	 * fallback) plus human-friendly running & installed apps for Settings -> Computer.
	 */
	async getBlocklist(): Promise<ComputerBlocklistSnapshot> {
		const appsPromise = this.discoverAvailableApps();
		const relay = this.getBackendRelay?.();
		const hasBackendRelay = Boolean(relay?.url && relay.token);
		let blockedApps: string[] = [];
		let hardDeniedApps: string[] = [...COMPUTER_HARD_DENIED_APP_IDS];
		let error: string | undefined;
		let resetRevision: string | undefined;
		// A file with a malformed entry is listed in full AND reported as
		// `policy_corrupt`: core is refusing every call because of it, and the
		// list is where the entry gets removed.
		const applyLocal = (local: LocalPolicyReadResult) => {
			if (!local.ok) {
				error = local.errorCode;
				resetRevision = local.resetRevision;
				return;
			}
			blockedApps = local.blockedApps;
			error = local.malformedApps.length > 0 ? "policy_corrupt" : undefined;
		};

		if (hasBackendRelay && relay?.url && relay.token) {
			const endpoint = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/computer/blocklist`;
			try {
				const res = await this.fetchImpl(endpoint, {
					method: "GET",
					headers: {
						Authorization: `Bearer ${relay.token}`,
					},
					signal: AbortSignal.timeout(5_000),
				});
				const parsed = (await res.json().catch(() => null)) as {
					result?: Record<string, unknown>;
					detail?: { code?: string; message?: string } | string;
					blocked_apps?: unknown;
					hard_denied_apps?: unknown;
				} | null;
				if (res.ok && parsed && typeof parsed === "object") {
					const payload = (
						parsed.result &&
						typeof parsed.result === "object" &&
						!Array.isArray(parsed.result)
							? parsed.result
							: parsed
					) as Record<string, unknown>;
					const blockedRes = parseBlocklistStringArray(payload.blocked_apps);
					if (blockedRes.ok) {
						blockedApps = normalizeBlocklistArray(blockedRes.list);
					} else {
						error = "invalid_backend_response";
					}
					const hardRes = parseBlocklistStringArray(payload.hard_denied_apps);
					if (hardRes.ok && hardRes.list.length > 0) {
						hardDeniedApps = hardRes.list;
					}
				} else if (res.status === 404) {
					applyLocal(readLocalComputerPolicy(this.env));
				} else {
					const detailObj =
						parsed &&
						typeof parsed.detail === "object" &&
						parsed.detail !== null &&
						!Array.isArray(parsed.detail)
							? parsed.detail
							: null;
					error =
						(typeof detailObj?.code === "string" && detailObj.code.trim()) ||
						`http_${res.status}`;
					// Core answers this way when it refuses the policy file. If the
					// file holds a malformed entry, that entry is why, and core can
					// neither list nor remove it; show the file's own contents so the
					// person can. Any other failure keeps the backend's error as is.
					const local = readLocalComputerPolicy(this.env);
					if (!local.ok || local.malformedApps.length > 0) {
						applyLocal(local);
					}
				}
			} catch (err) {
				this.log.warn(
					`[computer] blocklist GET failed (${safeErrorReason(err)}); falling back to local policy file`,
				);
				applyLocal(readLocalComputerPolicy(this.env));
			}
		} else {
			applyLocal(readLocalComputerPolicy(this.env));
		}

		const availableApps = await appsPromise;
		return {
			blockedApps,
			availableApps,
			hardDeniedApps,
			...(resetRevision ? { resetRevision } : {}),
			...(error ? { error } : {}),
		};
	}

	/** Confirmation is bound to the exact corrupt bytes seen by Settings.
	 * No path comes from renderer IPC. A failed backup or changed source leaves
	 * the original in place, and no normal mutation can invoke this path. */
	resetBlocklist(revision: string): boolean {
		const policy = readLocalComputerPolicy(this.env);
		if (policy.ok || !policy.resetRevision || revision !== policy.resetRevision)
			return false;
		const path = computerPolicyPath(this.env);
		try {
			const source = readPolicySource(path);
			if (!source?.regular || source.revision !== revision) return false;
			writeFileSync(`${path}.${randomUUID()}.bak`, source.bytes, {
				flag: "wx",
				mode: 0o600,
				flush: true,
			});
			return writeLocalComputerPolicy(this.env, [], revision).ok;
		} catch {
			return false;
		}
	}

	async showBlocklistFolder(
		openFolder: ((path: string) => Promise<string>) | undefined,
	): Promise<boolean> {
		const path = dirname(computerPolicyPath(this.env));
		try {
			// Reveal the containing directory, never open the suspect file or a symlink.
			return Boolean(
				openFolder &&
					lstatSync(path).isDirectory() &&
					(await openFolder(path)) === "",
			);
		} catch {
			return false;
		}
	}

	/**
	 * Add an application ID to the user blocklist (`POST /v1/desktop/computer/blocklist`
	 * when backend relay is available, else atomic `0600` local policy file write).
	 */
	async addBlockedApp(
		rawAppId: string,
	): Promise<ComputerBlocklistMutationResult> {
		const rawStr = String(rawAppId ?? "");
		if (isForbiddenRawAppId(rawStr)) {
			const current = readLocalComputerPolicy(this.env);
			return {
				ok: false,
				blockedApps: current.ok ? current.blockedApps : [],
				errorCode: "policy_denied",
				errorMessage:
					"Application identifier contains forbidden control characters or exceeds 256 characters.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		}
		const normalized = normalizeComputerAppId(rawStr);
		if (!normalized) {
			const current = readLocalComputerPolicy(this.env);
			return {
				ok: false,
				blockedApps: current.ok ? current.blockedApps : [],
				errorCode: "invalid_app_id",
				errorMessage: "Enter a valid application identifier.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		}
		if (isHardDeniedComputerApp(normalized)) {
			const current = readLocalComputerPolicy(this.env);
			return {
				ok: false,
				blockedApps: current.ok ? current.blockedApps : [],
				errorCode: "hard_denied_surface",
				errorMessage:
					"This system or credential app is always protected and cannot be changed here.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		}

		const relay = this.getBackendRelay?.();
		const hasBackendRelay = Boolean(relay?.url && relay.token);
		if (hasBackendRelay && relay?.url && relay.token) {
			const endpoint = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/computer/blocklist`;
			try {
				const res = await this.fetchImpl(endpoint, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${relay.token}`,
					},
					body: JSON.stringify({ app_id: normalized }),
					signal: AbortSignal.timeout(5_000),
				});
				const parsed = (await res.json().catch(() => null)) as {
					result?: Record<string, unknown>;
					detail?: { code?: string; message?: string } | string;
					blocked_apps?: unknown;
				} | null;
				if (res.ok && parsed && typeof parsed === "object") {
					const payload = (
						parsed.result &&
						typeof parsed.result === "object" &&
						!Array.isArray(parsed.result)
							? parsed.result
							: parsed
					) as Record<string, unknown>;
					const blockedRes = parseBlocklistStringArray(payload.blocked_apps);
					if (blockedRes.ok) {
						return {
							ok: true,
							blockedApps: normalizeBlocklistArray(blockedRes.list),
							errorCode: null,
							errorMessage: null,
						};
					}
					return {
						ok: false,
						blockedApps: [],
						errorCode: "invalid_backend_response",
						errorMessage:
							"Local Operator backend returned an invalid blocklist response.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
					};
				}
				const detailObj =
					parsed &&
					typeof parsed.detail === "object" &&
					parsed.detail !== null &&
					!Array.isArray(parsed.detail)
						? parsed.detail
						: null;
				const current = readLocalComputerPolicy(this.env);
				return {
					ok: false,
					blockedApps: current.ok ? current.blockedApps : [],
					errorCode:
						(typeof detailObj?.code === "string" && detailObj.code.trim()) ||
						`http_${res.status}`,
					errorMessage:
						(typeof detailObj?.message === "string" &&
							detailObj.message.trim()) ||
						(typeof parsed?.detail === "string" && parsed.detail.trim()) ||
						`Backend rejected blocklist update (${res.status}).`, // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
				};
			} catch (err) {
				this.log.warn(
					`[computer] blocklist POST failed (${safeErrorReason(err)})`,
				);
				const current = readLocalComputerPolicy(this.env);
				return {
					ok: false,
					blockedApps: current.ok ? current.blockedApps : [],
					errorCode: "backend_unreachable",
					errorMessage: "Could not reach Local Operator backend.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
				};
			}
		}

		const local = readLocalComputerPolicy(this.env);
		if (!local.ok) {
			return {
				ok: false,
				blockedApps: [],
				errorCode: local.errorCode,
				errorMessage: local.errorMessage,
			};
		}
		if (local.malformedApps.length) {
			return {
				ok: false,
				blockedApps: local.blockedApps,
				errorCode: "policy_corrupt",
			};
		}
		const saved = writeLocalComputerPolicy(
			this.env,
			[...local.blockedApps, normalized],
			local.revision,
		);
		if (!saved.ok) {
			return {
				ok: false,
				blockedApps: local.blockedApps,
				errorCode: saved.errorCode,
				errorMessage: saved.errorMessage,
			};
		}
		return {
			ok: true,
			blockedApps: saved.blockedApps,
			errorCode: null,
			errorMessage: null,
		};
	}

	/**
	 * Remove an application ID from the user blocklist
	 * (`DELETE /v1/desktop/computer/blocklist/:appId` when backend relay is
	 * available, else atomic `0600` local policy file write).
	 */
	async removeBlockedApp(
		rawAppId: string,
	): Promise<ComputerBlocklistMutationResult> {
		const rawStr = String(rawAppId ?? "");
		if (isForbiddenRawAppId(rawStr)) {
			const current = readLocalComputerPolicy(this.env);
			// Core cannot edit a file it rejects. Remove exactly one matching
			// stored value; keep any other invalid rows verbatim and stay paused.
			if (current.ok && current.malformedApps.includes(rawStr)) {
				const remaining = [...current.malformedApps];
				remaining.splice(remaining.indexOf(rawStr), 1);
				const saved = writeLocalComputerPolicy(
					this.env,
					current.blockedApps.filter((id) => !isForbiddenRawAppId(id)),
					current.revision,
					remaining,
				);
				return saved.ok
					? saved
					: { ...saved, blockedApps: current.blockedApps };
			}
			return {
				ok: false,
				blockedApps: current.ok ? current.blockedApps : [],
				errorCode: "policy_denied",
				errorMessage:
					"Application identifier contains forbidden control characters or exceeds 256 characters.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		}
		const normalized = normalizeComputerAppId(rawStr);
		if (!normalized) {
			const current = readLocalComputerPolicy(this.env);
			return {
				ok: false,
				blockedApps: current.ok ? current.blockedApps : [],
				errorCode: "invalid_app_id",
				errorMessage: "Enter a valid application identifier.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		}
		if (isHardDeniedComputerApp(normalized)) {
			const current = readLocalComputerPolicy(this.env);
			return {
				ok: false,
				blockedApps: current.ok ? current.blockedApps : [],
				errorCode: "hard_denied_surface",
				errorMessage: "Built-in protected apps cannot be unblocked.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		}

		const relay = this.getBackendRelay?.();
		const hasBackendRelay = Boolean(relay?.url && relay.token);
		if (hasBackendRelay && relay?.url && relay.token) {
			const endpoint = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/computer/blocklist/${encodeURIComponent(normalized)}`;
			try {
				const res = await this.fetchImpl(endpoint, {
					method: "DELETE",
					headers: {
						Authorization: `Bearer ${relay.token}`,
					},
					signal: AbortSignal.timeout(5_000),
				});
				const parsed = (await res.json().catch(() => null)) as {
					result?: Record<string, unknown>;
					detail?: { code?: string; message?: string } | string;
					blocked_apps?: unknown;
				} | null;
				if (res.ok && parsed && typeof parsed === "object") {
					const payload = (
						parsed.result &&
						typeof parsed.result === "object" &&
						!Array.isArray(parsed.result)
							? parsed.result
							: parsed
					) as Record<string, unknown>;
					const blockedRes = parseBlocklistStringArray(payload.blocked_apps);
					if (blockedRes.ok) {
						return {
							ok: true,
							blockedApps: normalizeBlocklistArray(blockedRes.list),
							errorCode: null,
							errorMessage: null,
						};
					}
					return {
						ok: false,
						blockedApps: [],
						errorCode: "invalid_backend_response",
						errorMessage:
							"Local Operator backend returned an invalid blocklist response.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
					};
				}
				const detailObj =
					parsed &&
					typeof parsed.detail === "object" &&
					parsed.detail !== null &&
					!Array.isArray(parsed.detail)
						? parsed.detail
						: null;
				const current = readLocalComputerPolicy(this.env);
				return {
					ok: false,
					blockedApps: current.ok ? current.blockedApps : [],
					errorCode:
						(typeof detailObj?.code === "string" && detailObj.code.trim()) ||
						`http_${res.status}`,
					errorMessage:
						(typeof detailObj?.message === "string" &&
							detailObj.message.trim()) ||
						(typeof parsed?.detail === "string" && parsed.detail.trim()) ||
						`Backend rejected blocklist removal (${res.status}).`, // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
				};
			} catch (err) {
				this.log.warn(
					`[computer] blocklist DELETE failed (${safeErrorReason(err)})`,
				);
				const current = readLocalComputerPolicy(this.env);
				return {
					ok: false,
					blockedApps: current.ok ? current.blockedApps : [],
					errorCode: "backend_unreachable",
					errorMessage: "Could not reach Local Operator backend.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
				};
			}
		}

		const local = readLocalComputerPolicy(this.env);
		if (!local.ok) {
			return {
				ok: false,
				blockedApps: [],
				errorCode: local.errorCode,
				errorMessage: local.errorMessage,
			};
		}
		if (local.malformedApps.length) {
			return {
				ok: false,
				blockedApps: local.blockedApps,
				errorCode: "policy_corrupt",
			};
		}
		const remaining = local.blockedApps.filter(
			(item) => normalizeComputerAppId(item) !== normalized,
		);
		const saved = writeLocalComputerPolicy(this.env, remaining, local.revision);
		if (!saved.ok) {
			return {
				ok: false,
				blockedApps: local.blockedApps,
				errorCode: saved.errorCode,
				errorMessage: saved.errorMessage,
			};
		}
		return {
			ok: true,
			blockedApps: saved.blockedApps,
			errorCode: null,
			errorMessage: null,
		};
	}

	/** Returns numeric-only Voice Lock filter/abstain/fail-closed counters (never audio or transcripts). */
	getVoiceLockStats(): ComputerVoiceLockStats {
		return { ...this.voiceLockStats };
	}

	getVoiceLockLiveState(): {
		mode:
			| "idle"
			| "live"
			| "stage_a_fallback"
			| "failed_closed"
			| "reconnecting";
		cue: VoiceLockLiveStatusCue | null;
		liveSessionId: string | null;
		bindingId: string | null;
		sessionId: string | null;
	} {
		return {
			mode: this.voiceLockLiveMode,
			cue: this.voiceLockLiveCue,
			liveSessionId: this.voiceLockLiveBridge?.currentLiveSessionId ?? null,
			bindingId: this.voiceLockLiveBridge?.bindingId ?? null,
			sessionId: this.voiceLockLiveBridge?.sessionId ?? null,
		};
	}

	/**
	 * Drives bounded, memory-only native CoreAudio (`AUVoiceIO`) calibration sample
	 * capture on the macOS companion (`POST /voice/sample`). Strictly gated to trusted
	 * main-frame IPC and fails cleanly with `unsupported` when unavailable.
	 */
	async captureVoiceSample(
		req: ComputerVoiceSampleRequest,
	): Promise<ComputerVoiceSampleResponse> {
		const action = req?.action;
		if (action !== "start" && action !== "stop" && action !== "cancel") {
			return {
				ok: false,
				recording: false,
				errorCode: "invalid_action",
				message: "Voice sample action must be start, stop, or cancel.", // i18n: ignore main-process diagnostic
			};
		}

		let status = this.lastStatus;
		if (!status.running || !status.capabilities.includes("voice_sample")) {
			status = await this.refreshStatus().catch(() => this.lastStatus);
		}
		if (!status.running || !status.capabilities.includes("voice_sample")) {
			return {
				ok: false,
				recording: false,
				errorCode: "unsupported",
				message: "Computer.app microphone sample capture is not available.", // i18n: ignore main-process diagnostic
			};
		}

		const payload: Record<string, unknown> = { action };
		if (typeof req.sampleId === "string" && req.sampleId.trim().length > 0) {
			payload.sample_id = req.sampleId.trim();
		}
		if (
			action === "start" &&
			typeof req.maxDurationMs === "number" &&
			Number.isFinite(req.maxDurationMs)
		) {
			payload.max_duration_ms = Math.max(
				3_000,
				Math.min(15_000, Math.round(req.maxDurationMs)),
			);
		}

		const res = await this.postDirectControl<{
			recording?: boolean;
			sample_id?: string | null;
			cancelled?: boolean;
			audio_b64?: string | null;
			sample_rate?: number | null;
			duration_ms?: number | null;
			peak_rms?: number | null;
		}>("/voice/sample", payload);

		if (!res.ok) {
			return {
				ok: false,
				recording: false,
				errorCode: res.code,
				message: res.message,
			};
		}

		return {
			ok: true,
			recording: Boolean(res.result.recording),
			sampleId: res.result.sample_id ?? null,
			cancelled: Boolean(res.result.cancelled),
			audioB64: res.result.audio_b64 ?? null,
			sampleRate:
				typeof res.result.sample_rate === "number"
					? res.result.sample_rate
					: null,
			durationMs:
				typeof res.result.duration_ms === "number"
					? res.result.duration_ms
					: null,
			peakRms:
				typeof res.result.peak_rms === "number" ? res.result.peak_rms : null,
		};
	}

	async toggleVoice(
		req: ComputerVoiceToggleRequest,
	): Promise<ComputerVoiceToggleResponse> {
		const enabled = Boolean(req.enabled);
		this.pendingVoiceClaim = null;
		if (!enabled) {
			const owner = this.voiceOwner;
			// Revoke pending starts now, while still delivering an intentional flush.
			owner?.controller.abort();
			if (this.voiceLockLiveBridge) {
				let toggleResult: {
					enabled?: boolean;
					session_id?: string | null;
					sessionId?: string | null;
					binding_id?: string | null;
				} | null = null;
				await this.stopVoiceLiveBridge({
					flush: true,
					disableCompanion: async () => {
						if (owner !== this.voiceOwner) return;
						const res = await this.postDirectControl<{
							enabled?: boolean;
							session_id?: string | null;
							sessionId?: string | null;
							binding_id?: string | null;
						}>("/voice/toggle", {
							enabled: false,
							binding_id: req.bindingId,
							...this.voiceScope(owner),
						});
						if (res.ok) {
							toggleResult = res.result;
						}
					},
				});
				await this.refreshStatus().catch(() => {});
				await this.releaseOwnedVoiceSlot();
				const r = toggleResult as {
					enabled?: boolean;
					session_id?: string | null;
					sessionId?: string | null;
					binding_id?: string | null;
				} | null;
				return {
					enabled: false,
					sessionId: r?.session_id ?? r?.sessionId ?? r?.binding_id ?? null,
				};
			}
			this.voiceLockLiveMode = "idle";
			this.voiceLockLiveCue = null;
			try {
				const res = await this.postDirectControl<{
					enabled?: boolean;
					session_id?: string | null;
					sessionId?: string | null;
					binding_id?: string | null;
				}>("/voice/toggle", {
					enabled: false,
					binding_id: req.bindingId,
					...(await this.userVoiceScope(req.bindingId, owner)),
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
			} finally {
				await this.releaseOwnedVoiceSlot();
			}
		}

		return this.enableVoice(this.reserveVoice(req.bindingId));
	}

	/** Reserve before the first await. A HUD binding can outlive many mic generations. */
	private reserveVoice(
		bindingId: string,
		claim?: ComputerVoiceCaptureId,
	): VoiceOwner {
		this.voiceOwner?.controller.abort();
		const owner = {
			id: claim ?? {
				binding_id: bindingId,
				generation: randomUUID(),
				standalone: true,
			},
			controller: new AbortController(),
		};
		this.voiceOwner = owner;
		return owner;
	}

	private voiceScope(owner: VoiceOwner | null) {
		return owner &&
			(owner.id.request_id ||
				this.lastStatus.capabilities.includes(VOICE_HOST_ROUTING_CAPABILITY))
			? { voice_capture: owner.id }
			: {};
	}

	/** Only a fresh Stop/Hide can target a Pill-local capture. Teardowns and queued work
	 * keep their original generation. A zero-wait, zero-ack snapshot neither consumes
	 * events nor races the long-poll to discover a local re-press after a 4501. */
	private async userVoiceScope(bindingId: string, owner: VoiceOwner | null) {
		const issued = process.hrtime.bigint();
		const scope = this.voiceScope(owner);
		if (!this.lastStatus.capabilities.includes(VOICE_HOST_ROUTING_CAPABILITY))
			return scope;
		const snapshot = await this.postDirectControl<{
			local_voice_capture?: ComputerVoiceCaptureId;
		}>("/direct/events", {
			after_seq: Number.MAX_SAFE_INTEGER,
			ack_seq: 0,
			wait_ms: 0,
		}).catch(() => null);
		const local = snapshot?.ok && snapshot.result?.local_voice_capture;
		// Darwin hrtime and the companion's MONOTONIC_RAW share the continuous clock.
		// Never adopt a generation created while this control was in flight.
		return local &&
			local.binding_id === bindingId &&
			local.request_id == null &&
			local.standalone == null &&
			typeof local.generation === "string" &&
			LOCAL_VOICE_GENERATION_RE.test(local.generation) &&
			BigInt(local.generation) < issued
			? { voice_capture: local }
			: scope;
	}

	private assertCaptureOwnership(): void {
		const record = readHostDiscoveryRecord(this.env);
		if (!record) {
			throw new Error(
				"host_unavailable: Local Operator Computer companion is not running.",
			);
		}
		if (!this.ownedInstanceId || record.instance_id !== this.ownedInstanceId) {
			throw new Error(
				"host_unowned: Companion instance is not owned by this desktop process.",
			);
		}
	}

	private async enableVoice(
		owner: VoiceOwner,
	): Promise<ComputerVoiceToggleResponse> {
		// Ownership is checked before any backend ensure or capture mutation.
		this.assertCaptureOwnership();
		const { binding_id: bindingId, request_id: routed } = owner.id;
		const { signal } = owner.controller;
		const off = { enabled: false, sessionId: null };
		await this.stopVoiceLiveBridge({ flush: false });
		if (signal.aborted) return off;
		this.voiceLockLiveMode = "idle";
		this.voiceLockLiveCue = null;

		let capabilities = this.lastStatus.capabilities;
		if (capabilities.length === 0 && this.ownedInstanceId) {
			const refreshed = await this.refreshStatus().catch(() => null);
			if (signal.aborted) return off;
			if (refreshed) capabilities = refreshed.capabilities;
		}
		const relay = this.getBackendRelay?.();
		let backend: { url: string; token: string } | null = null;
		let liveSupported = false;
		if (relay?.url && relay.token && capabilities.includes("voice_stream")) {
			// Wait for any in-flight `/v1/desktop/voice` disable from a prior hide/stop
			// before probing so fast hide -> re-enable never observes a stale slot.
			await this.voiceSlotChain;
			if (signal.aborted) return off;
			backend = { url: relay.url, token: relay.token };
			const probeEpoch = this.voiceSlotEpoch;
			// This capability read is side-effect free: it never ensures a session,
			// opens capture, or borrows the active slot's session ID.
			const info = await this.fetchVoiceLiveSupport(backend);
			if (signal.aborted) return off;
			this.voiceLiveProbeAtMs = Date.now();
			if (info.liveSupported !== null)
				this.applyVoiceLiveSupported(info.liveSupported);
			liveSupported = info.liveSupported === true;
			if (liveSupported) {
				try {
					return await this.startVoiceLiveSession({
						bindingId,
						relay: backend,
						owner,
						probeEpoch,
						activeSlotSessionId: info.activeSlotSessionId,
						routed,
					});
				} catch (error) {
					if (this.voiceOwner === owner) {
						this.voiceOwner = null;
					}
					throw error;
				}
			}
		}
		// A routed press was for live mode. Only the WS's explicit 4501 + stage_a
		// outcome may switch it to local capture, never a failed or negative probe.
		if (routed && !liveSupported) return off;

		try {
			if (relay?.url && relay.token) {
				// Stage A capture is also explicit mic enable: ensure first, then
				// preserve the existing companion toggle and utterance relay bodies.
				const bound = await this.bindSessionOnce(bindingId, signal, true);
				if (!bound || signal.aborted) return off;
				const current = this.getBackendRelay?.();
				if (current?.url !== relay.url || current.token !== relay.token)
					return off;
			}
		} catch (error) {
			if (signal.aborted) return off;
			if (!(error instanceof ComputerSessionRelayError)) throw error;
			if (isRetryableSessionError(error)) {
				// Keep the same root/revision lease for the next idempotent ensure;
				// never mint a replacement to escape a timeout or 5xx.
				this.voiceLockLiveMode = "reconnecting";
				this.voiceLockLiveCue = "reconnecting";
				this.relayLiveCue(bindingId, "reconnecting");
				return {
					enabled: false,
					sessionId: this.sessionLease?.sessionId ?? null,
				};
			}
			throw error;
		}
		return routed ? off : this.enableStageAVoiceToggle(owner);
	}

	private async enableStageAVoiceToggle(
		owner: VoiceOwner,
		includeStreamModeFalse = false,
	): Promise<ComputerVoiceToggleResponse> {
		const res = await this.postDirectControl<{
			enabled?: boolean;
			session_id?: string | null;
			sessionId?: string | null;
			binding_id?: string | null;
		}>("/voice/toggle", {
			enabled: true,
			binding_id: owner.id.binding_id,
			...this.voiceScope(owner),
			...(includeStreamModeFalse ? { stream_mode: false } : {}),
		});
		if (!res.ok) {
			throw new Error(`${res.code}: ${res.message}`);
		}
		if (owner.controller.signal.aborted)
			return { enabled: false, sessionId: null };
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

	/**
	 * Whether a Pill mic press should come to main instead of enabling capture inside the
	 * companion. `null` means "say nothing": the companion does not know the field (it would
	 * reject the whole poll as an unknown parameter) or its capabilities are not known yet.
	 *
	 * True only while the daemon reports `voice_lock_live_supported` and the hub has not just
	 * told us live is off (`4501`). In every other case (Voice Lock off, an older daemon, a dark
	 * hub) the Pill keeps the exact local path it had before Stage B.
	 */
	private hostVoiceRoutingDeclaration(): boolean | null {
		if (!this.lastStatus.capabilities.includes(VOICE_HOST_ROUTING_CAPABILITY)) {
			return null;
		}
		return this.voiceLiveSupported && Date.now() >= this.voiceLiveDarkUntilMs;
	}

	private applyVoiceLiveSupported(supported: boolean): void {
		this.voiceLiveSupported = supported;
		this.syncHostVoiceRoutingDeclaration();
	}

	/**
	 * The declaration rides on the `/direct/events` long-poll, which can be parked for 15 s.
	 * When the answer changes, end the parked request so the next one carries it now: a user
	 * who just summoned the HUD presses the mic well inside 15 s.
	 */
	private syncHostVoiceRoutingDeclaration(): void {
		const next = this.hostVoiceRoutingDeclaration();
		// A companion that has been told nothing behaves as if told `false`.
		if (next !== null && next !== (this.declaredHostVoiceRouting ?? false)) {
			this.directPollAbortController?.abort();
		}
	}

	/**
	 * Re-reads `voice_lock_live_supported` in the background. Runs when the poll loop starts,
	 * when the HUD is summoned (`force`), and otherwise at most once per TTL. Skipped entirely
	 * for a companion that cannot route, so nothing changes for it, not even one extra request.
	 */
	private refreshVoiceLiveSupport(force = false): void {
		if (!this.lastStatus.capabilities.includes(VOICE_HOST_ROUTING_CAPABILITY)) {
			return;
		}
		if (this.voiceLiveProbeInFlight) return;
		const now = Date.now();
		if (!force && now - this.voiceLiveProbeAtMs < VOICE_LIVE_PROBE_TTL_MS) {
			return;
		}
		this.voiceLiveProbeAtMs = now;
		const relay = this.getBackendRelay?.();
		if (!relay?.url || !relay.token) {
			// An unavailable relay says nothing about support. Preserve the last declaration.
			return;
		}
		const owner = this.voiceOwner;
		this.voiceLiveProbeInFlight = this.fetchVoiceLiveSupport({
			url: relay.url,
			token: relay.token,
		})
			.then((info) => {
				if (owner === this.voiceOwner && info.liveSupported !== null)
					this.applyVoiceLiveSupported(info.liveSupported);
			})
			.catch(() => {
				// `fetchVoiceLiveSupport` resolves on every failure; this only guarantees a
				// background probe can never surface as an unhandled rejection.
			})
			.finally(() => {
				this.voiceLiveProbeInFlight = null;
			});
	}

	private async fetchVoiceLiveSupport(relay: {
		url: string;
		token: string;
	}): Promise<{
		liveSupported: boolean | null;
		activeSlotSessionId: string | null;
	}> {
		try {
			const endpoint = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/voice`;
			const res = await this.fetchImpl(endpoint, {
				method: "GET",
				headers: {
					Authorization: `Bearer ${relay.token}`,
				},
				signal: AbortSignal.timeout(3_000),
			});
			if (!res.ok) {
				return { liveSupported: null, activeSlotSessionId: null };
			}
			const body = (await res.json().catch(() => ({}))) as {
				result?: {
					voice_lock_live_supported?: unknown;
					active?: { session_id?: unknown } | null;
				};
				voice_lock_live_supported?: unknown;
				active?: { session_id?: unknown } | null;
			};
			const data =
				body.result && typeof body.result === "object" ? body.result : body;
			const liveSupported =
				typeof data.voice_lock_live_supported === "boolean"
					? data.voice_lock_live_supported
					: null;
			const activeSlotSessionId =
				typeof data.active?.session_id === "string" &&
				data.active.session_id.trim().length > 0
					? data.active.session_id.trim()
					: null;
			return { liveSupported, activeSlotSessionId };
		} catch {
			return { liveSupported: null, activeSlotSessionId: null };
		}
	}

	/**
	 * Relays one server-verified live state to the HUD (`POST /voice/cue`).
	 *
	 * Returns `"unsupported"` for a companion without the endpoint so the caller can fall
	 * back to `/hud/display`; `"stale"` means the companion has it but the HUD has moved on
	 * (hidden, or another binding), in which case nothing should be shown at all.
	 */
	private postVoiceCue(
		bindingId: string,
		cue: string,
		extra: {
			code?: string;
			text?: string;
			requestId?: string;
			task?: ActiveDirectTask;
		} = {},
	): Promise<"applied" | "stale" | "unsupported"> {
		if (!this.lastStatus.capabilities.includes(VOICE_HOST_ROUTING_CAPABILITY)) {
			return Promise.resolve("unsupported");
		}
		const owner = extra.task?.voiceOwner ?? this.voiceOwner;
		const send = async (): Promise<"applied" | "stale" | "unsupported"> => {
			if (!owner || (owner !== this.voiceOwner && cue !== "settled"))
				return "stale";
			if (extra.task) {
				const current = this.activeDirectTasks.get(bindingId);
				if (
					this.bindingSessions.get(bindingId) !== extra.task.sessionId ||
					(cue === "working"
						? !this.isDirectTaskActive(bindingId, extra.task)
						: current && current !== extra.task)
				)
					return "stale";
			}
			const res = await this.postDirectControl<{ applied?: boolean }>(
				"/voice/cue",
				{
					binding_id: bindingId,
					...this.voiceScope(owner),
					cue,
					...(extra.code ? { code: extra.code } : {}),
					...(extra.text ? { text: extra.text } : {}),
					...(extra.requestId ? { request_id: extra.requestId } : {}),
				},
			).catch(() => null);
			// An applied working cue still needs a completion if the mic changed during the POST.
			if (!extra.task && owner !== this.voiceOwner) return "stale";
			if (!res?.ok) return "unsupported";
			return res.result.applied === false ? "stale" : "applied";
		};
		// One at a time, in call order: `speech_detected` then `verifying` can be 100 ms
		// apart, and two concurrent loopback requests are not guaranteed to land in order.
		const queued = this.liveCueChain.then(send, send);
		this.liveCueChain = queued.catch(() => {});
		return queued;
	}

	/** Relays a mic-state cue, skipping a repeat of the one the HUD already shows. */
	private relayLiveCue(
		bindingId: string,
		cue: "listening" | "speech_detected" | "verifying" | "reconnecting",
	): void {
		if (this.lastRelayedLiveCue === cue) return;
		this.lastRelayedLiveCue = cue;
		void this.postVoiceCue(bindingId, cue);
	}

	/**
	 * Silences the agent's speech because the user started talking. Shared by Stage A's
	 * local `voice_onset` and by live mode's server-verified `speech_detected`, so the two
	 * modes interrupt through one path.
	 */
	private cutPlaybackForSpeechOnset(bindingId: string, source: string): void {
		const activeTask = this.activeDirectTasks.get(bindingId);
		// Never borrow the mutable work session for playback cancellation. An
		// unbound Pill can only cancel its own task, not an unrelated active turn.
		const sessionId =
			this.bindingSessions.get(bindingId) ?? activeTask?.sessionId ?? null;
		try {
			this.onCancelPlayback?.(sessionId);
		} catch (error) {
			this.log.warn(
				`[computer] onCancelPlayback hook failed on ${source}: ${String(error)}`,
			);
		}
	}

	private async ackVoiceToggle(
		id: ComputerVoiceCaptureId,
		accepted: boolean,
	): Promise<boolean> {
		if (!this.ownedInstanceId) return false;
		const res = await this.postDirectControl<{
			ok?: boolean;
			request_id?: string;
			voice_claim?: ComputerVoiceCaptureId;
		}>("/direct/ack", {
			request_id: id.request_id,
			accepted,
			voice_capture: id,
			error: null,
			partial_transcript: null,
		}).catch(() => null);
		if (
			!res?.ok ||
			res.result?.ok !== true ||
			res.result.request_id !== id.request_id
		)
			return false;
		const claim = res.result.voice_claim;
		return (
			claim?.request_id === id.request_id &&
			claim?.generation === id.generation &&
			claim?.binding_id === id.binding_id
		);
	}

	private async routeVoicePress(id: ComputerVoiceCaptureId): Promise<void> {
		// Reserve pending work before the ack. A rejected or forgotten request cannot
		// replace the current capture's teardown identity, even on the same binding.
		this.pendingVoiceClaim = id;
		const claimed = await this.ackVoiceToggle(id, true);
		const current = this.pendingVoiceClaim === id;
		if (current) this.pendingVoiceClaim = null;
		if (!claimed || !current) {
			await this.ackVoiceToggle(id, false);
			return;
		}
		const owner = this.reserveVoice(id.binding_id, id);
		let enabled = false;
		try {
			enabled = (await this.enableVoice(owner)).enabled;
		} catch (error) {
			if (owner.controller.signal.aborted) return;
			this.log.warn(
				`[computer] voice_toggle for ${id.binding_id} failed: ${safeErrorReason(error)}`,
			);
			await this.closeCompanionMicAfterRemoteEnd(owner);
		} finally {
			if (!enabled) {
				if (this.voiceOwner === owner) this.voiceOwner = null;
				await this.ackVoiceToggle(id, false);
			}
		}
	}

	private notifyCompanionVoiceActive(
		active: boolean,
		sessionId: string | null,
	): void {
		try {
			this.onCompanionVoiceActiveChange?.(active, sessionId);
		} catch (error) {
			this.log.warn(
				`[computer] onCompanionVoiceActiveChange hook failed: ${safeErrorReason(error)}`,
			);
		}
	}

	/**
	 * Serialize `/v1/desktop/voice` enable/disable mutations through one promise
	 * chain so a delayed disable from `hideHud` / `stopDirectEventPoller` always
	 * completes before a fast re-enable probes or claims the slot.
	 */
	private enqueueVoiceSlotOp<T>(fn: () => Promise<T>): Promise<T> {
		const prev = this.voiceSlotChain;
		let releaseChain!: () => void;
		this.voiceSlotChain = new Promise<void>((resolve) => {
			releaseChain = resolve;
		});
		return prev.then(fn).finally(() => {
			releaseChain();
		});
	}

	/**
	 * Ensure the backend daemon's single desktop voice slot is active for `sessionId`
	 * so `WS /v1/desktop/voice/live` and `POST /v1/desktop/voice/utterance` do not
	 * reject with `4409 / 409 voice_not_enabled`. Suppresses competing renderer BYOK
	 * mic capture via `onCompanionVoiceActiveChange` while the native companion holds
	 * the microphone. Returns the acquired monotonic `slotEpoch` or `null` on failure.
	 */
	private async ensureVoiceSlotEnabled(
		relay: { url: string; token: string },
		sessionId: string,
		activeSlotSessionId: string | null | undefined,
		signal?: AbortSignal,
		owner?: VoiceOwner,
	): Promise<number | null> {
		return this.enqueueVoiceSlotOp(async () => {
			if (signal?.aborted || (owner && this.voiceOwner !== owner)) {
				return null;
			}
			let currentActive = activeSlotSessionId;
			if (currentActive === undefined) {
				const fresh = await this.fetchVoiceLiveSupport(relay);
				if (signal?.aborted || (owner && this.voiceOwner !== owner)) {
					return null;
				}
				currentActive = fresh.activeSlotSessionId;
			}

			const epoch = ++this.voiceSlotEpoch;
			this.notifyCompanionVoiceActive(true, sessionId);

			if (currentActive === sessionId) {
				const alreadyOwned =
					this.companionVoiceLease?.sessionId === sessionId &&
					this.companionVoiceLease.ownedBackendSlot;
				this.companionVoiceLease = {
					epoch,
					sessionId,
					ownedBackendSlot: alreadyOwned,
				};
				return epoch;
			}

			let enabledBackendSlot = false;
			try {
				const endpoint = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/voice`;
				// Do NOT wire the owner's `signal` into `POST enable` itself: aborting a
				// loopback request mid-flight (`hideHud()` racing with `enable`) throws
				// `AbortError` locally even after the daemon already enabled the slot,
				// leaving an orphaned desktop voice slot. Let the short 3s loopback
				// timeout settle so we observe `res.ok` accurately and immediately issue
				// `POST disable` below when the owner was aborted or superseded.
				const res = await this.fetchImpl(endpoint, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${relay.token}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ op: "enable", session_id: sessionId }),
					signal: AbortSignal.timeout(3_000),
				});
				if (!res.ok) {
					if (this.voiceSlotEpoch === epoch) {
						this.notifyCompanionVoiceActive(false, null);
					}
					return null;
				}
				enabledBackendSlot = true;
			} catch {
				if (this.voiceSlotEpoch === epoch) {
					this.notifyCompanionVoiceActive(false, null);
				}
				return null;
			}

			if (
				signal?.aborted ||
				(owner && this.voiceOwner !== owner) ||
				this.voiceSlotEpoch !== epoch
			) {
				// Even if `hideHud` / `stopDirectEventPoller` bumped `voiceSlotEpoch`
				// while `POST /v1/desktop/voice { op: "enable" }` was in flight, we still
				// enabled the backend slot on the wire and must release it unless a newer
				// active lease has already claimed the same `sessionId`.
				if (
					enabledBackendSlot &&
					this.companionVoiceLease?.sessionId !== sessionId
				) {
					const endpoint = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/voice`;
					await this.fetchImpl(endpoint, {
						method: "POST",
						headers: {
							Authorization: `Bearer ${relay.token}`,
							"Content-Type": "application/json",
						},
						body: JSON.stringify({ op: "disable", session_id: sessionId }),
						signal: AbortSignal.timeout(2_000),
					}).catch(() => {});
				}
				if (this.voiceSlotEpoch === epoch) {
					this.notifyCompanionVoiceActive(false, null);
				}
				return null;
			}

			this.companionVoiceLease = {
				epoch,
				sessionId,
				ownedBackendSlot: true,
			};
			return epoch;
		});
	}

	/**
	 * Disable the backend desktop voice slot ONLY if this manager itself enabled it
	 * for the companion mic, and release companion mic ownership cleanly. Passing
	 * `expectedEpoch` fences stale teardowns so an older session can never release
	 * or clear `companionMicActive` for a newer active session.
	 */
	private async releaseOwnedVoiceSlot(expectedEpoch?: number): Promise<void> {
		const lease = this.companionVoiceLease;
		if (expectedEpoch !== undefined) {
			if (!lease || lease.epoch !== expectedEpoch) {
				return;
			}
		}
		if (!lease) {
			if (expectedEpoch === undefined) {
				this.voiceSlotEpoch += 1;
				this.notifyCompanionVoiceActive(false, null);
			}
			return;
		}
		this.companionVoiceLease = null;
		this.voiceSlotEpoch += 1;
		// Flip companionMicActive OFF synchronously before awaiting HTTP disable so
		// a subsequent re-enable immediately sees the clean state and cannot be
		// clobbered by a delayed HTTP `finally` callback.
		this.notifyCompanionVoiceActive(false, null);
		if (!lease.ownedBackendSlot) {
			return;
		}
		const sessionIdToDisable = lease.sessionId;
		await this.enqueueVoiceSlotOp(async () => {
			if (this.companionVoiceLease?.sessionId === sessionIdToDisable) {
				return;
			}
			const relay = this.getBackendRelay?.();
			if (relay?.url && relay.token) {
				const endpoint = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/voice`;
				await this.fetchImpl(endpoint, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${relay.token}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						op: "disable",
						session_id: sessionIdToDisable,
					}),
					signal: AbortSignal.timeout(2_000),
				}).catch(() => {});
			}
		});
	}

	/**
	 * The live session ended without either side asking (the hub closing `1000`, for example
	 * at its maximum duration). Nothing consumes the companion's audio any more, so close the
	 * microphone and let the Pill show it off rather than leave it capturing into nothing.
	 */
	private async closeCompanionMicAfterRemoteEnd(
		owner: VoiceOwner,
		slotEpoch?: number,
	): Promise<void> {
		if (owner.controller.signal.aborted) {
			if (slotEpoch !== undefined) {
				await this.releaseOwnedVoiceSlot(slotEpoch);
			}
			return;
		}
		await this.postDirectControl("/voice/toggle", {
			enabled: false,
			binding_id: owner.id.binding_id,
			...this.voiceScope(owner),
		}).catch(() => {});
		await this.releaseOwnedVoiceSlot(slotEpoch);
		if (owner === this.voiceOwner) await this.refreshStatus().catch(() => {});
	}

	/** `4501`: the hub has live transcription off. Stop routing Pill presses for a while. */
	private latchVoiceLiveDark(): void {
		this.voiceLiveDarkUntilMs = Date.now() + VOICE_LIVE_DARK_LATCH_MS;
		this.syncHostVoiceRoutingDeclaration();
	}

	/**
	 * Opens the authenticated `direct_ui` HTTP/1.1 chunked binary audio stream
	 * (`POST /voice/stream`) on our OWNED companion instance (enforcing M6
	 * `controlKey` ownership isolation).
	 */
	private async openCompanionVoiceStream(
		owner: VoiceOwner,
		signal: AbortSignal,
	): Promise<Response> {
		owner.controller.signal.throwIfAborted();
		const record = readHostDiscoveryRecord(this.env);
		if (!record) {
			throw new Error(
				"host_unavailable: Local Operator Computer companion is not running.",
			);
		}
		// SECURITY INVARIANT (M6): NEVER transmit process-bound `controlKey` to an
		// unowned or mismatched `host.json` instance.
		if (!this.ownedInstanceId || record.instance_id !== this.ownedInstanceId) {
			throw new Error(
				"host_unowned: Companion instance is not owned by this desktop process.",
			);
		}
		const envelope = {
			proto: COMPUTER_PROTO_VERSION,
			request_id: randomUUID(),
			invocation_source: "direct_ui",
			session_id: "desktop-ui",
			turn_id: null,
			worker_id: null,
			lease_id: null,
			params: {
				binding_id: owner.id.binding_id,
				...this.voiceScope(owner),
				stream_mode: true,
			},
		};
		// Return non-OK HTTP responses directly so VoiceLockLiveBridge.start() preserves
		// structured companion error codes (e.g. `409 calibration_in_progress`, `403 source_forbidden`)
		// instead of collapsing them into `host_unavailable`.
		return await this.fetchImpl(
			`http://127.0.0.1:${record.port}/voice/stream`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					[HEADER_SESSION_KEY]: record.session_key,
					[HEADER_INSTANCE_ID]: record.instance_id,
					[HEADER_CONTROL_KEY]: this.controlKey,
				},
				body: JSON.stringify(envelope),
				signal,
			},
		);
	}

	private async startVoiceLiveSession(params: {
		owner: VoiceOwner;
		bindingId: string;
		relay: { url: string; token: string };
		probeEpoch: number;
		activeSlotSessionId: string | null;
		routed: boolean;
	}): Promise<ComputerVoiceToggleResponse> {
		const {
			bindingId,
			relay,
			owner,
			probeEpoch,
			activeSlotSessionId,
			routed,
		} = params;
		const { signal } = owner.controller;
		const off = { enabled: false, sessionId: null };
		// Every new WS gets a fresh ensure and uses that response's ID, never a
		// cached or active-slot ID. Upstream reconnect frames do not call this method.
		const bound = await this.bindSessionOnce(bindingId, signal, true);
		if (!bound || signal.aborted) return off;
		const { sessionId, baselineAssistantIds, lease } = bound;
		if (
			this.sessionLease !== lease ||
			!lease.verified ||
			this.bindingSessions.get(bindingId) !== sessionId
		) {
			return off;
		}
		const current = this.getBackendRelay?.();
		if (current?.url !== relay.url || current.token !== relay.token) return off;
		const slotEpoch = await this.ensureVoiceSlotEnabled(
			relay,
			sessionId,
			probeEpoch === this.voiceSlotEpoch ? activeSlotSessionId : undefined,
			signal,
			owner,
		);
		if (signal.aborted) {
			if (slotEpoch !== null) {
				await this.releaseOwnedVoiceSlot(slotEpoch);
			}
			return off;
		}
		if (slotEpoch === null) {
			this.log.warn(
				`[computer] failed to enable desktop voice slot for ${sessionId}`,
			);
			if (routed) {
				await this.postVoiceCue(bindingId, "ended", {
					code: "live_unavailable",
				});
			}
			return off;
		}
		this.voiceLockLiveBaselineAssistantIds = new Set(baselineAssistantIds);
		let startupSettledOutcome: VoiceLockLiveClosedOutcome | null = null;
		let startupActive = true;

		const bridge = new VoiceLockLiveBridge({
			bindingId,
			sessionId,
			daemonBaseUrl: relay.url,
			daemonToken: relay.token,
			openCompanionStream: (signal) =>
				this.openCompanionVoiceStream(owner, signal),
			createWebSocket: this.createWebSocket,
			flushDrainMs: this.liveFlushDrainMs,
			log: this.log,
			onReady: (ev) => {
				if (this.voiceLockLiveBridge !== bridge || this.voiceOwner !== owner)
					return;
				this.voiceLockLiveCue = "listening";
				// Also the way back from `session.reconnecting`: the Pill returns to listening.
				this.relayLiveCue(bindingId, "listening");
				this.log.info(
					`[computer] voice_lock_live ready live_session_id=${ev.live_session_id} sensitivity=${ev.sensitivity} resumed=${Boolean(ev.resumed)}`,
				);
			},
			onStatus: (ev) => {
				if (this.voiceLockLiveBridge !== bridge || this.voiceOwner !== owner)
					return;
				this.voiceLockLiveCue = ev.state;
				// In live mode the companion's squelch (0.0025 RMS) only decides what to upload,
				// and anyone in the room crosses it. So nothing local may interrupt the agent or
				// light the Pill's speech state: both are driven from here, by the hub, which
				// sends `speech_detected` only after its voiceprint pre-gate matched the enrolled
				// user.
				//
				// Deliberate trade-off: that match needs about 0.8 s of voiced audio, so the
				// interruption lands roughly 0.8 to 1.0 s after the user starts speaking, where
				// Stage A's local onset takes about 20 ms. A bystander never being able to cut
				// the agent off is worth that delay.
				if (ev.state === "speech_detected") {
					// Same interrupt path as Stage A's `voice_onset`, minus the STT pre-warm (the
					// live socket is already open). The cue then runs the companion's own onset
					// handling: Pill speech state, and `barge_in` if the agent is talking.
					this.cutPlaybackForSpeechOnset(bindingId, "speech_detected");
					this.relayLiveCue(bindingId, "speech_detected");
				} else if (ev.state === "listening" || ev.state === "verifying") {
					this.relayLiveCue(bindingId, ev.state);
				} else {
					// `filtered_bystander` / `insufficient_audio`: counted, never shown. No toast,
					// no card, and for a bystander-only sequence no request to the HUD at all,
					// because the Pill never left listening. Only if the user's own speech had
					// moved it (speech or verifying) does it need bringing back.
					if (ev.state === "filtered_bystander") {
						this.voiceLockStats.filteredCount += 1;
					} else {
						this.voiceLockStats.insufficientAudioCount += 1;
					}
					this.log.info(
						`[computer] voice_lock_live ${ev.state} ${JSON.stringify(this.voiceLockStats)}`,
					);
					this.relayLiveCue(bindingId, "listening");
				}
			},
			onTranscriptAdmitted: (ev) => {
				if (this.voiceLockLiveBridge !== bridge || this.voiceOwner !== owner)
					return;
				this.handleLiveTranscriptAdmitted(bindingId, sessionId, relay, ev);
			},
			onTranscriptRefused: (ev) => {
				if (this.voiceLockLiveBridge !== bridge || this.voiceOwner !== owner)
					return;
				this.handleLiveTranscriptRefused(bindingId, ev);
			},
			onReconnecting: (ev) => {
				if (this.voiceLockLiveBridge !== bridge || this.voiceOwner !== owner)
					return;
				// Nothing said now is being checked, so the Pill must not look live. It returns
				// to listening on the next `session.ready`.
				this.relayLiveCue(bindingId, "reconnecting");
				this.log.info(
					`[computer] voice_lock_live reconnecting reason=${ev.reason ?? "unknown"} code=${ev.close_code ?? 0} attempt=${ev.attempt ?? 0}`,
				);
			},
			onClosed: (outcome) => {
				if (startupActive) {
					startupSettledOutcome = outcome;
					return;
				}
				void this.handleLiveBridgeClosed(bridge, owner, outcome, slotEpoch);
			},
		});

		if (
			owner.controller.signal.aborted ||
			this.sessionLease !== lease ||
			!lease.verified ||
			this.bindingSessions.get(bindingId) !== sessionId
		) {
			return off;
		}
		this.voiceLockLiveBridge = bridge;
		// `/voice/stream` itself puts the Pill into listening, so that is the cue the HUD
		// starts from; the first `session.ready` then costs no request.
		this.lastRelayedLiveCue = "listening";
		const startRes = await bridge.start();
		startupActive = false;
		if (
			owner.controller.signal.aborted ||
			this.voiceLockLiveBridge !== bridge
		) {
			return { enabled: false, sessionId: null };
		}

		if (!startRes.ok) {
			if (this.voiceLockLiveBridge === bridge) {
				this.voiceLockLiveBridge = null;
				this.voiceLockLiveCue = null;
			}
			if ("companionError" in startRes) {
				if (this.voiceLockLiveBridge === null) {
					this.voiceLockLiveMode = "idle";
				}
				throw new Error(
					`${startRes.companionError.code}: ${startRes.companionError.message}`,
				);
			}
			const outcome = startRes.outcome;
			if (outcome.normal) {
				if (this.voiceLockLiveBridge === null) {
					this.voiceLockLiveMode = "idle";
				}
				// A user stop during startup (`initiator: "local"`) already closed the
				// microphone on its own path. A daemon `1000` landing while `/voice/stream`
				// was opening did not: the companion may have started capturing for a session
				// that no longer exists.
				if (outcome.initiator === "remote") {
					await this.closeCompanionMicAfterRemoteEnd(owner, slotEpoch);
				} else {
					await this.releaseOwnedVoiceSlot(slotEpoch);
				}
				return { enabled: false, sessionId: null };
			}
			if (
				outcome.fallbackToStageA &&
				outcome.closeCode === VOICE_LOCK_LIVE_STAGE_A_FALLBACK_CODE
			) {
				this.voiceLockLiveMode = "stage_a_fallback";
				this.latchVoiceLiveDark();
				this.log.info(
					`[computer] voice_lock_live closed 4501 on startup (${outcome.reason ?? "live_transcription_disabled"}) — falling back to Stage A /v1/desktop/voice/utterance`,
				);
				return await this.enableStageAVoiceToggle(owner, true);
			}
			await this.applyLiveBridgeFailClosed(owner, outcome, slotEpoch);
			return { enabled: false, sessionId: null };
		}

		const closedAfterStart =
			startupSettledOutcome as VoiceLockLiveClosedOutcome | null;
		if (closedAfterStart) {
			if (this.voiceLockLiveBridge === bridge) {
				this.voiceLockLiveBridge = null;
				this.voiceLockLiveCue = null;
			}
			if (
				closedAfterStart.fallbackToStageA &&
				closedAfterStart.closeCode === VOICE_LOCK_LIVE_STAGE_A_FALLBACK_CODE
			) {
				this.voiceLockLiveMode = "stage_a_fallback";
				this.latchVoiceLiveDark();
				return await this.enableStageAVoiceToggle(owner, true);
			}
			if (!closedAfterStart.normal) {
				await this.applyLiveBridgeFailClosed(
					owner,
					closedAfterStart,
					slotEpoch,
				);
			} else if (closedAfterStart.initiator === "remote") {
				if (this.voiceLockLiveBridge === null) {
					this.voiceLockLiveMode = "idle";
				}
				await this.closeCompanionMicAfterRemoteEnd(owner, slotEpoch);
			} else {
				await this.releaseOwnedVoiceSlot(slotEpoch);
			}
			return { enabled: false, sessionId: null };
		}

		this.voiceLockLiveMode = "live";
		// The hub accepted a live session, so any earlier `4501` no longer describes it.
		this.voiceLiveDarkUntilMs = 0;
		await this.refreshStatus().catch(() => {});
		if (owner.controller.signal.aborted)
			return { enabled: false, sessionId: null };
		return {
			enabled: true,
			sessionId,
		};
	}

	private handleLiveTranscriptAdmitted(
		bindingId: string,
		sessionId: string,
		relay: { url: string; token: string },
		event: VoiceLockLiveTranscriptAdmittedEvent,
	): void {
		const owner = this.voiceOwner;
		if (!owner) return;
		const requestId = randomUUID();
		const baselineSnapshot = new Set(this.voiceLockLiveBaselineAssistantIds);
		// The hub's verdict is in, so the Pill leaves "checking your voice" whether or not a
		// separate `listening` status follows.
		this.relayLiveCue(bindingId, "listening");
		this.launchDirectTask(bindingId, requestId, async (task) => {
			task.voiceOwner = owner;
			task.sessionId = sessionId;
			task.submitted = true;
			// Show the working state at once, exactly as a typed submit does. Without it the
			// Pill sat on "Listening…" with no Stop button for the whole agent turn (up to two
			// minutes), which looks the same as being ignored and invites repeating the
			// request. The cue carries no text: the user's words are never shown.
			// The answer clears working. Even a synchronous reply must not overtake it.
			const working = await this.postVoiceCue(bindingId, "working", {
				requestId,
				task,
			});
			let answered = false;
			try {
				if (
					working === "stale" ||
					this.bindingSessions.get(bindingId) !== sessionId ||
					!this.isDirectTaskActive(bindingId, task)
				)
					return;
				// U2: Display ONLY the actual assistant answer on `/hud/display` — NEVER the user's own transcript!
				const syncReply = extractSynchronousAssistantReply(
					event.admission,
					event.text,
				);
				const assistantReply =
					syncReply ||
					(await this.observeAssistantReply(
						relay,
						sessionId,
						baselineSnapshot,
						task.controller.signal,
						event.text,
					));
				if (
					assistantReply &&
					this.isDirectTaskActive(bindingId, task) &&
					this.bindingSessions.get(bindingId) === sessionId
				) {
					// The answer card ends the working state by itself (`/hud/display`).
					answered = await this.displayHud(
						bindingId,
						randomUUID(),
						assistantReply,
						requestId,
						undefined,
						owner,
					).then(
						(result) => result.displayed !== false,
						() => false,
					);
					const refreshedBaseline = await this.readBaselineAssistantIds(
						sessionId,
						task.controller.signal,
					).catch(() => null);
					if (
						refreshedBaseline &&
						owner === this.voiceOwner &&
						this.isDirectTaskActive(bindingId, task)
					) {
						this.voiceLockLiveBaselineAssistantIds = refreshedBaseline;
					}
				}
			} finally {
				// No answer to show (timed out, cancelled, or the card was refused): clear the
				// working state, or Stop would stay up for a turn that is over. Skipped when a
				// newer request has taken over the binding, since the working state is now its.
				const current = this.activeDirectTasks.get(bindingId);
				if (
					!answered &&
					working !== "stale" &&
					this.bindingSessions.get(bindingId) === sessionId &&
					(current === undefined || current === task)
				) {
					await this.postVoiceCue(bindingId, "settled", { requestId, task });
				}
			}
		});
	}

	private handleLiveTranscriptRefused(
		bindingId: string,
		event: VoiceLockLiveTranscriptRefusedEvent,
	): void {
		this.log.info(
			`[computer] voice_lock_live transcript.refused code=${event.code} status=${event.status}`,
		);
		this.relayLiveCue(bindingId, "listening");
		const rawText = (event.text ?? "").trim();
		// The daemon's sentence is already in the user's language and never contains what
		// they said. It is absent for `admission_failed`; the HUD then localizes from `code`.
		const daemonText = rawText && !rawText.startsWith("{") ? rawText : null;
		const waitsOnUser = event.code === "approval_pending";
		const owner = this.voiceOwner;
		void (async () => {
			const relayed = await this.postVoiceCue(bindingId, "refused", {
				code: event.code,
				...(daemonText ? { text: daemonText } : {}),
			});
			if (relayed !== "unsupported" || owner !== this.voiceOwner) return;
			// A companion without `/voice/cue` cannot localize, so it gets the daemon's
			// sentence or plain English. One refused request is a note, not an error: only
			// `approval_pending` (the user has to act first) keeps the card up.
			const hudLine =
				daemonText ??
				(waitsOnUser
					? "Answer the question or approval on screen first." // i18n: ignore main-process HUD fallback for a companion without /voice/cue
					: "That wasn't sent. Try saying it again."); // i18n: ignore main-process HUD fallback for a companion without /voice/cue
			await this.displayHud(
				bindingId,
				randomUUID(),
				hudLine,
				undefined,
				waitsOnUser ? "paused" : undefined,
				owner,
			).catch(() => {});
		})();
	}

	private async handleLiveBridgeClosed(
		bridge: VoiceLockLiveBridge,
		owner: VoiceOwner,
		outcome: VoiceLockLiveClosedOutcome,
		slotEpoch: number,
	): Promise<void> {
		if (
			this.voiceLockLiveBridge !== bridge ||
			owner.controller.signal.aborted
		) {
			await this.releaseOwnedVoiceSlot(slotEpoch);
			return;
		}
		this.voiceLockLiveBridge = null;
		this.voiceLockLiveCue = null;

		if (outcome.normal) {
			this.voiceLockLiveMode = "idle";
			// A stop from this side, or the companion ending its own stream (Pill mic button
			// clicked off), already closed the microphone — still release any backend voice
			// slot and companion mic lock acquired for this stream. An unsolicited `1000` from
			// the daemon also closes the companion microphone explicitly.
			if (outcome.initiator === "remote") {
				await this.closeCompanionMicAfterRemoteEnd(owner, slotEpoch);
			} else {
				await this.releaseOwnedVoiceSlot(slotEpoch);
			}
			return;
		}

		// CRITICAL FAIL-CLOSED RULE: `4501` (`live_transcription_disabled` /
		// `live_disabled_locally`) is the ONLY close code permitting Stage A fallback.
		if (
			outcome.fallbackToStageA &&
			outcome.closeCode === VOICE_LOCK_LIVE_STAGE_A_FALLBACK_CODE
		) {
			this.voiceLockLiveMode = "stage_a_fallback";
			this.latchVoiceLiveDark();
			this.log.info(
				`[computer] voice_lock_live closed 4501 (${outcome.reason ?? "live_transcription_disabled"}) — falling back to Stage A /v1/desktop/voice/utterance`,
			);
			await this.enableStageAVoiceToggle(owner, true).catch(async () => {
				if (owner.controller.signal.aborted) {
					await this.releaseOwnedVoiceSlot(slotEpoch);
					return;
				}
				this.voiceLockLiveMode = "idle";
				await this.closeCompanionMicAfterRemoteEnd(owner, slotEpoch);
			});
			return;
		}

		// Every other close code MUST fail closed: stop companion mic (never fall
		// back to Stage A or unfiltered STT), notify main window, and surface HUD notice.
		await this.applyLiveBridgeFailClosed(owner, outcome, slotEpoch);
	}

	private async applyLiveBridgeFailClosed(
		owner: VoiceOwner,
		outcome: VoiceLockLiveClosedOutcome,
		slotEpoch?: number,
	): Promise<void> {
		if (owner.controller.signal.aborted) {
			if (slotEpoch !== undefined) {
				await this.releaseOwnedVoiceSlot(slotEpoch);
			}
			return;
		}
		const bindingId = owner.id.binding_id;
		this.voiceLockLiveMode = "failed_closed";
		this.voiceLockStats.failClosedCount += 1;
		const notice = mapLiveCloseToFailClosedNotice(
			outcome.closeCode,
			outcome.reason,
		);
		this.log.warn(
			`[computer] voice_lock_live failed closed code=${outcome.closeCode} reason=${outcome.reason ?? "unknown"} notice=${notice.code}`,
		);
		try {
			await this.postDirectControl("/voice/toggle", {
				enabled: false,
				binding_id: bindingId,
				...this.voiceScope(owner),
			}).catch(() => {});
			if (owner.controller.signal.aborted) return;
			try {
				this.onVoiceLockNotice?.(notice);
			} catch {
				// Renderer notice delivery failure never blocks fail-closed teardown.
			}
			// The HUD localizes the ending from `notice.code` (`Localizable.strings`), so it reads
			// in the user's language like the renderer toast does. Only a companion without
			// `/voice/cue` still gets the English sentence through `/hud/display`.
			const relayed = await this.postVoiceCue(bindingId, "ended", {
				code: notice.code,
			});
			if (owner.controller.signal.aborted) return;
			if (relayed === "unsupported") {
				await this.displayHud(
					bindingId,
					randomUUID(),
					notice.message,
					undefined,
					notice.severity === "info" ? undefined : "error",
					owner,
				).catch(() => {});
			}
			await this.refreshStatus().catch(() => {});
		} finally {
			await this.releaseOwnedVoiceSlot(slotEpoch);
		}
	}

	private async stopVoiceLiveBridge(options: {
		flush: boolean;
		disableCompanion?: () => Promise<void>;
	}): Promise<void> {
		const bridge = this.voiceLockLiveBridge;
		if (!bridge) {
			this.voiceLockLiveCue = null;
			return;
		}
		this.voiceLockLiveCue = null;
		// Keep `this.voiceLockLiveBridge === bridge` while `bridge.stop()` awaits the
		// `session.flush` drain window so final flushed `transcript.admitted` and
		// `transcript.refused` frames are delivered instead of silently dropped.
		try {
			await bridge.stop({
				flush: options.flush,
				disableCompanion: options.disableCompanion,
			});
		} finally {
			if (this.voiceLockLiveBridge === bridge) {
				this.voiceLockLiveBridge = null;
			}
			if (
				this.voiceLockLiveMode === "live" &&
				this.voiceLockLiveBridge === null
			) {
				this.voiceLockLiveMode = "idle";
			}
		}
	}

	private async probeDedicatedSessionAfterRestart(): Promise<void> {
		// A reconnect/restart may discover the durable record, but never resumes
		// capture automatically. The next explicit mic action must ensure again.
		const owner = this.voiceOwner;
		const bridge = this.voiceLockLiveBridge;
		if (owner || bridge) {
			const bindingId = bridge?.bindingId ?? owner?.id.binding_id;
			await this.stopVoiceLiveBridge({
				flush: false,
				disableCompanion: async () => {
					if (!bindingId) return;
					await this.postDirectControl("/voice/toggle", {
						enabled: false,
						...(owner ? this.voiceScope(owner) : { binding_id: bindingId }),
					}).catch(() => {});
				},
			}).catch(() => {});
		}
		owner?.controller.abort();
		this.voiceOwner = null;
		this.voiceLockLiveMode = "idle";
		this.voiceLockLiveCue = null;
		const relay = this.getBackendRelay?.();
		if (!relay?.url || !relay.token) return;
		try {
			await this.bindSessionOnce("desktop-ui", undefined, false);
		} catch (error) {
			this.log.warn(
				`[computer] dedicated session restart probe failed (${safeErrorReason(error)})`,
			);
		}
	}

	async showHud(bindingId: string): Promise<{ visible: boolean }> {
		// HUD presentation is local-immediate. Do not await or start an ensure /
		// active-session lookup before showing an empty Pill.
		const res = await this.postDirectControl<{ visible: boolean }>(
			"/hud/show",
			{ binding_id: bindingId },
		);
		if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
		return res.result;
	}

	async hideHud(bindingId: string): Promise<{ visible: boolean }> {
		// Dismissing the HUD cancels active voice interaction: tear down the live WS bridge
		// immediately (`flush: false`, <1 ms) instead of blocking `/hud/hide` and keeping the
		// companion mic open for a 1,200 ms `session.flush` drain window.
		const pending =
			this.pendingVoiceClaim?.binding_id === bindingId
				? this.pendingVoiceClaim
				: null;
		if (pending) this.pendingVoiceClaim = null;
		const owner =
			this.voiceOwner?.id.binding_id === bindingId ? this.voiceOwner : null;
		if (owner) {
			owner.controller.abort();
			this.voiceOwner = null;
		}
		this.bindingSessions.delete(bindingId);
		this.pendingBinds.delete(bindingId);
		const stopping =
			this.voiceLockLiveBridge?.bindingId === bindingId
				? this.stopVoiceLiveBridge({ flush: false })
				: undefined;
		if (owner || stopping) {
			void this.releaseOwnedVoiceSlot();
		}
		const res = await this.postDirectControl<{ visible: boolean }>(
			"/hud/hide",
			{
				binding_id: bindingId,
				...(pending
					? { voice_capture: pending }
					: stopping
						? this.voiceScope(owner)
						: await this.userVoiceScope(bindingId, owner)),
			},
		);
		await stopping;
		if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
		return res.result;
	}

	async displayHud(
		bindingId: string,
		messageId: string,
		text: string,
		requestId?: string,
		state?: string,
		owner: VoiceOwner | null = null,
	): Promise<{ displayed: boolean }> {
		const res = await this.postDirectControl<{ displayed: boolean }>(
			"/hud/display",
			{
				binding_id: bindingId,
				message_id: messageId,
				...this.voiceScope(owner),
				...(requestId ? { request_id: requestId } : {}),
				...(state ? { state } : {}),
				text,
			},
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
			// Consume any durable intent file so the child exit handler never double-spawns.
			clearRestartIntent(this.env);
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

	/** Single-owner respawn driven by an atomically consumed `restart-intent.json` (U4). */
	private async respawnFromIntent(
		intent: RestartIntentRecord,
	): Promise<ComputerRestartResponse> {
		if (this.restartInFlight) {
			return await this.restartInFlight;
		}
		const run = (async (): Promise<ComputerRestartResponse> => {
			const started = await this.start({
				afterTccRestart: intent.reason === "after_tcc_restart",
			});
			return { accepted: started, old_instance_id: intent.old_instance_id };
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
		if (this.directPollTimer || this.directPollRunning || !this.ownedInstanceId)
			return;
		this.consecutiveFastEmptyPolls = 0;
		this.lastDirectPollDelayMs = DIRECT_POLL_REARM_MS;
		this.scheduleDirectEventPoll(DIRECT_POLL_REARM_MS);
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
		this.pendingVoiceClaim = null;
		this.voiceOwner?.controller.abort();
		this.voiceOwner = null;
		void this.releaseOwnedVoiceSlot();
		if (this.directPollTimer) {
			clearTimeout(this.directPollTimer);
			this.directPollTimer = null;
		}
		if (this.directPollAbortController) {
			this.directPollAbortController.abort();
			this.directPollAbortController = null;
		}
		this.consecutiveFastEmptyPolls = 0;
		for (const task of this.activeDirectTasks.values()) {
			task.controller.abort();
		}
		this.activeDirectTasks.clear();
	}

	private async runDirectEventPollTick(): Promise<void> {
		if (!this.ownedInstanceId) return;
		await this.pollDirectEventsOnce();
		if (!this.ownedInstanceId || this.stopping) return;
		this.scheduleDirectEventPoll(this.lastDirectPollDelayMs);
	}

	getLastVoiceMetrics(): ComputerVoiceDispatchMetrics | null {
		return this.lastVoiceDispatchMetrics;
	}

	/**
	 * Long-poll `POST /direct/events` (`wait_ms: 15_000`) for our owned companion
	 * and dispatch every pending event (`direct_submit`, `voice_onset`,
	 * `voice_utterance`, `direct_cancel`, `shortcut_delivered`, `restart_requested`).
	 *
	 * - Wakes in `< 1 ms` when a Phase 2 companion pushes an event, re-arming
	 *   after a tiny `10 ms` yield instead of sleeping `150–300 ms`.
	 * - Smoothly falls back to `DIRECT_POLL_IDLE_MS` (`200 ms`) against older
	 *   binaries that ignore `wait_ms` and return empty in `< 100 ms` repeatedly,
	 *   preventing any CPU hot-spin.
	 * - Aborts immediately on `stop()` / `stopNow()` so shutdown never waits 15 s.
	 *
	 * U2 concurrency invariant: `direct_submit` and `voice_utterance` run as
	 * tracked async tasks with `AbortController`s rather than blocking the poller,
	 * so a subsequent `direct_cancel` or `voice_onset` interrupts immediately.
	 */
	async pollDirectEventsOnce(
		waitMs: number = DIRECT_LONG_POLL_WAIT_MS,
	): Promise<boolean> {
		if (!this.ownedInstanceId || this.directPollRunning) {
			return false;
		}
		if (this.legacyDirectEventsInstanceId !== this.ownedInstanceId) {
			this.legacyDirectEventsNoWaitMs = false;
			this.legacyDirectEventsInstanceId = this.ownedInstanceId;
		}
		this.directPollRunning = true;
		const pollController = new AbortController();
		this.directPollAbortController = pollController;
		const clampedWaitMs = Math.max(0, Math.min(30_000, Math.round(waitMs)));
		const startedAt = performance.now();
		try {
			this.refreshVoiceLiveSupport();
			const hostVoiceRouting = this.hostVoiceRoutingDeclaration();
			this.declaredHostVoiceRouting = hostVoiceRouting;
			const baseParams = {
				after_seq: this.lastDirectEventSeq,
				ack_seq: this.ackedDirectEventSeq,
				// Restated on every poll (only to a companion that knows the field), so a
				// restarted companion learns it at once and a dead main stops asserting it.
				...(hostVoiceRouting === null
					? {}
					: { host_voice_routing: hostVoiceRouting }),
			};
			const sendWaitMs = !this.legacyDirectEventsNoWaitMs;
			let res = await this.postDirectControl<{
				events: ComputerDirectEvent[];
				latest_seq: number;
			}>(
				"/direct/events",
				sendWaitMs ? { ...baseParams, wait_ms: clampedWaitMs } : baseParams,
				"desktop-ui",
				{
					timeoutMs: sendWaitMs
						? Math.max(DIRECT_LONG_POLL_HTTP_TIMEOUT_MS, clampedWaitMs + 5_000)
						: 5_000,
					signal: pollController.signal,
				},
			);
			// Strict legacy proto-1 companions reject unknown `wait_ms` with
			// `invalid_params` / HTTP 400. Downgrade for this companion instance and
			// retry immediately once without `wait_ms` so pending events are never lost.
			if (!res.ok && sendWaitMs && isLegacyWaitMsRejection(res)) {
				const retryRes = await this.postDirectControl<{
					events: ComputerDirectEvent[];
					latest_seq: number;
				}>("/direct/events", baseParams, "desktop-ui", {
					timeoutMs: 5_000,
					signal: pollController.signal,
				});
				if (retryRes.ok) {
					this.legacyDirectEventsNoWaitMs = true;
					this.legacyDirectEventsInstanceId = this.ownedInstanceId;
				}
				res = retryRes;
			}
			const receivedAtMs = Date.now();
			const elapsedMs = performance.now() - startedAt;
			if (!res.ok || !Array.isArray(res.result.events)) {
				if (!res.ok && res.code !== "aborted") {
					this.checkOwnedPidLiveness();
				}
				this.lastDirectPollDelayMs = DIRECT_POLL_IDLE_MS;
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
				if (this.legacyDirectEventsNoWaitMs) {
					this.lastDirectPollDelayMs = DIRECT_POLL_IDLE_MS;
				} else if (
					clampedWaitMs > 0 &&
					elapsedMs < LEGACY_FAST_EMPTY_THRESHOLD_MS
				) {
					this.consecutiveFastEmptyPolls += 1;
					this.lastDirectPollDelayMs =
						this.consecutiveFastEmptyPolls >= LEGACY_FAST_EMPTY_STREAK_LIMIT
							? DIRECT_POLL_IDLE_MS
							: DIRECT_POLL_REARM_MS;
				} else {
					this.consecutiveFastEmptyPolls = 0;
					this.lastDirectPollDelayMs = DIRECT_POLL_REARM_MS;
				}
				return false;
			}
			this.consecutiveFastEmptyPolls = 0;
			this.lastDirectPollDelayMs = this.legacyDirectEventsNoWaitMs
				? DIRECT_POLL_IDLE_MS
				: DIRECT_POLL_REARM_MS;
			for (const ev of events) {
				if (typeof ev.seq === "number" && ev.seq > this.lastDirectEventSeq) {
					this.lastDirectEventSeq = ev.seq;
				}
				try {
					await this.handleDirectEvent(ev, receivedAtMs);
				} catch (error) {
					this.log.warn(
						`[computer] direct event ${ev.kind}#${ev.seq} handler failed: ${safeErrorReason(error)}`,
					);
				}
				if (typeof ev.seq === "number" && ev.seq > this.ackedDirectEventSeq) {
					this.ackedDirectEventSeq = ev.seq;
				}
			}
			return true;
		} finally {
			if (this.directPollAbortController === pollController) {
				this.directPollAbortController = null;
			}
			this.directPollRunning = false;
		}
	}

	/**
	 * Lightweight, non-blocking, debounced (at most once per 10 s) loopback
	 * keep-alive & desktop voice route pre-warm triggered on `voice_onset`.
	 * Calls the real `GET /v1/desktop/voice` route (`desktop_voice.py`); this
	 * warms the local loopback HTTP connection pool and backend route only —
	 * upstream STT provider sockets are intentionally not called by
	 * `/v1/desktop/voice`.
	 */
	private triggerVoicePrewarm(): void {
		const now = Date.now();
		if (now - this.lastVoicePrewarmAtMs < VOICE_PREWARM_DEBOUNCE_MS) {
			return;
		}
		const relay = this.getBackendRelay?.();
		if (!relay?.url || !relay.token) {
			return;
		}
		this.lastVoicePrewarmAtMs = now;
		const endpoint = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/voice`;
		void this.fetchImpl(endpoint, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${relay.token}`,
			},
			signal: AbortSignal.timeout(2_500),
		})
			.then(async (res) => {
				// Drain body so the keep-alive HTTP connection returns cleanly to the pool.
				await res.arrayBuffer().catch(() => {});
			})
			.catch(() => {
				// Best-effort loopback connection pre-warm; never disrupts active voice turns.
			});
	}

	private recordVoiceMetrics(metrics: ComputerVoiceDispatchMetrics): void {
		const safeMetrics: ComputerVoiceDispatchMetrics = {
			seq: Number.isFinite(metrics.seq) ? metrics.seq : 0,
			kind: metrics.kind,
			queueToHostMs:
				typeof metrics.queueToHostMs === "number" &&
				Number.isFinite(metrics.queueToHostMs)
					? metrics.queueToHostMs
					: null,
			hostToDispatchMs:
				typeof metrics.hostToDispatchMs === "number" &&
				Number.isFinite(metrics.hostToDispatchMs)
					? metrics.hostToDispatchMs
					: null,
			voiceMetrics: sanitizeVoiceMetrics(metrics.voiceMetrics),
			voiceLockStats: { ...this.voiceLockStats },
		};
		this.lastVoiceDispatchMetrics = safeMetrics;
		this.log.info(
			`[computer] ${safeMetrics.kind} latency ${JSON.stringify({
				seq: safeMetrics.seq,
				queueToHostMs: safeMetrics.queueToHostMs,
				hostToDispatchMs: safeMetrics.hostToDispatchMs,
				voiceMetrics: safeMetrics.voiceMetrics,
				voiceLockStats: safeMetrics.voiceLockStats,
			})}`,
		);
		try {
			this.onVoiceMetrics?.(safeMetrics);
		} catch {
			// Telemetry hook failures never affect voice execution.
		}
	}

	/** Serialize only cache mutations; network ensures remain concurrent and idempotent. */
	private async mutateSessionLease<T>(work: () => Promise<T>): Promise<T> {
		const run = this.sessionMutationChain.then(work, work);
		this.sessionMutationChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private resetSessionLeaseCache(): void {
		// Fence responses already in flight when a manager/companion generation ends.
		this.sessionCacheEpoch += 1;
		this.sessionLease = null;
		this.sessionLeaseKey = null;
		this.sessionLeaseMutationSeq = 0;
		this.sessionLeaseRevoked = false;
		this.bindingRequestSeq.clear();
		this.sessionHintsByBinding.clear();
	}

	private refreshAuthAfterSessionError(
		error: ComputerSessionRelayError,
	): { url: string; token: string | null } | null {
		if (!isAuthSessionError(error)) return null;
		// Re-read the provider so a rotated credential can be used by the same
		// idempotent ensure, never by a replacement-identity loop.
		return this.getBackendRelay?.() ?? null;
	}

	private async firstUseSessionHints(
		bindingId: string,
		signal?: AbortSignal,
	): Promise<ComputerSessionHints | null> {
		const remembered = this.sessionHintsByBinding.get(bindingId);
		if (remembered) {
			return {
				cwd: remembered.cwd,
				...(remembered.model ? { model: { ...remembered.model } } : {}),
			};
		}
		const hints: ComputerSessionHints = { cwd: "~" };
		let activeId = "";
		try {
			activeId = this.getActiveSessionId?.()?.trim() || "";
		} catch (error) {
			throw sessionThrowableError(error);
		}
		if (activeId && !isPlaceholderBindingId(activeId)) {
			// Reuse the existing active-session verification response for hints;
			// never issue a second lookup or use that ID as Computer identity.
			const active = await this.verifySessionAndReadBaseline(activeId, signal);
			if (active.aborted || signal?.aborted) return null;
			if (active.error) throw active.error;
			if (active.ok) {
				hints.cwd = active.hints.cwd;
				if (active.hints.model) hints.model = { ...active.hints.model };
			} else if (!active.missing) {
				throw invalidSessionResponse();
			}
			// Null and confirmed-missing active sessions keep backend defaults.
		}
		const stored: ComputerSessionHints = {
			cwd: hints.cwd,
			...(hints.model ? { model: { ...hints.model } } : {}),
		};
		// Retain the exact idempotent create body across retries and valid-record
		// reuse. The backend ignores these hints on reuse, so active A->B reorder
		// cannot retarget Computer or trigger a fresh active-session identity read.
		this.sessionHintsByBinding.set(bindingId, stored);
		return {
			...stored,
			...(stored.model ? { model: { ...stored.model } } : {}),
		};
	}

	private async revokeLease(
		lease: ComputerSessionLease,
		requestSeq: number,
	): Promise<void> {
		if (this.sessionLease === lease) this.sessionLease = null;
		this.sessionLeaseKey = lease.key;
		this.sessionLeaseMutationSeq = requestSeq;
		this.sessionLeaseRevoked = true;
		lease.verified = false;
		for (const [bindingId, sessionId] of this.bindingSessions) {
			if (sessionId === lease.sessionId) this.bindingSessions.delete(bindingId);
		}
		this.sessionHintsByBinding.clear();
		for (const task of this.activeDirectTasks.values()) {
			if (task.sessionId === lease.sessionId) task.controller.abort();
		}

		const bridge = this.voiceLockLiveBridge;
		if (bridge?.sessionId === lease.sessionId) {
			const owner =
				this.voiceOwner?.id.binding_id === bridge.bindingId
					? this.voiceOwner
					: null;
			const bindingId = bridge.bindingId;
			await this.stopVoiceLiveBridge({
				flush: false,
				disableCompanion: async () => {
					// Close only the capture owned by the revoked generation. Never
					// borrow or interrupt the mutable active work session.
					await this.postDirectControl("/voice/toggle", {
						enabled: false,
						...(owner ? this.voiceScope(owner) : { binding_id: bindingId }),
					}).catch(() => {});
				},
			}).catch(() => {});
			if (owner && this.voiceOwner === owner) {
				owner.controller.abort();
				this.voiceOwner = null;
			}
			this.voiceLockLiveMode = "idle";
			this.voiceLockLiveCue = null;
			this.voiceLockLiveBaselineAssistantIds = new Set<string>();
		}
	}

	private async revokeLeaseIfCurrent(
		lease: ComputerSessionLease,
		bindingId: string,
		requestSeq: number,
		epoch: number,
	): Promise<void> {
		if (
			epoch !== this.sessionCacheEpoch ||
			this.sessionLease !== lease ||
			this.bindingRequestSeq.get(bindingId) !== requestSeq ||
			requestSeq < this.sessionLeaseMutationSeq
		) {
			return;
		}
		await this.revokeLease(lease, requestSeq);
	}

	private async applyEnsureResult(
		ensured: ComputerSessionEnsureResult,
		bindingId: string,
		requestSeq: number,
		epoch: number,
	): Promise<{ lease: ComputerSessionLease | null; stale: boolean }> {
		if (epoch !== this.sessionCacheEpoch) {
			return { lease: null, stale: true };
		}
		const key = ensured.key;
		if (ensured.sessionId === null) {
			// Null is revocable authority only from the latest request for this
			// native binding; an older probe must not erase a newer lease.
			if (this.bindingRequestSeq.get(bindingId) !== requestSeq) {
				return { lease: null, stale: true };
			}
			if (this.sessionLease?.key === key) {
				if (requestSeq < this.sessionLeaseMutationSeq) {
					return { lease: null, stale: true };
				}
				await this.revokeLease(this.sessionLease, requestSeq);
				return { lease: null, stale: false };
			}
			if (requestSeq < this.sessionLeaseMutationSeq) {
				return { lease: null, stale: true };
			}
			// A null for another generation is not authority to revoke the live one.
			if (!this.sessionLease) {
				this.sessionLeaseKey = key;
				this.sessionLeaseMutationSeq = requestSeq;
				this.sessionLeaseRevoked = true;
			}
			return { lease: null, stale: false };
		}

		if (this.sessionLease?.key === key) {
			if (this.sessionLease.sessionId !== ensured.sessionId) {
				await this.revokeLease(this.sessionLease, requestSeq);
				throw invalidSessionResponse();
			}
			return { lease: this.sessionLease, stale: false };
		}
		// Different generations are accepted only from the latest local request
		// once a generation exists. The first response may install the initial
		// generation even if a concurrent request has a newer sequence number;
		// a later different response will fence it before verification completes.
		if (
			(this.sessionLease !== null || this.sessionLeaseMutationSeq > 0) &&
			this.bindingRequestSeq.get(bindingId) !== requestSeq
		) {
			return { lease: null, stale: true };
		}
		// A revoked revision is a tombstone, never a cache entry to resurrect.
		if (this.sessionLeaseKey === key && this.sessionLeaseRevoked) {
			return { lease: null, stale: true };
		}
		if (requestSeq < this.sessionLeaseMutationSeq) {
			return { lease: null, stale: true };
		}
		if (this.sessionLease)
			await this.revokeLease(this.sessionLease, requestSeq);
		const lease: ComputerSessionLease = {
			sessionId: ensured.sessionId,
			rootKey: ensured.rootKey,
			binding: ensured.binding,
			revision: ensured.revision,
			key,
			baselineAssistantIds: new Set<string>(),
			verified: false,
		};
		this.sessionLease = lease;
		this.sessionLeaseKey = key;
		this.sessionLeaseMutationSeq = requestSeq;
		this.sessionLeaseRevoked = false;
		return { lease, stale: false };
	}

	/**
	 * Ensure the backend-owned default session on every explicit use. The cache
	 * supplies revocation/fencing metadata only; the immediately returned ID is
	 * verified before it can be submitted or attached to a new live WS.
	 */
	private async bindSessionOnce(
		bindingId: string,
		signal?: AbortSignal,
		create = false,
	): Promise<BoundSessionInfo | null> {
		if (signal?.aborted) return null;
		const inFlight = this.pendingBinds.get(bindingId);
		if (
			inFlight &&
			inFlight.create === create &&
			inFlight.signal === signal &&
			!inFlight.signal?.aborted
		) {
			return await inFlight.promise;
		}
		const epoch = this.sessionCacheEpoch;
		const requestSeq = ++this.sessionRequestSeq;
		this.bindingRequestSeq.set(bindingId, requestSeq);

		const work = (async (): Promise<BoundSessionInfo | null> => {
			const verify = async (sessionId: string) => {
				const verified = await this.verifySessionAndReadBaseline(
					sessionId,
					signal,
				);
				if (verified.aborted || signal?.aborted) return null;
				if (verified.error) throw verified.error;
				if (!verified.ok && !verified.missing) throw invalidSessionResponse();
				return verified;
			};
			const hints = create
				? await this.firstUseSessionHints(bindingId, signal)
				: { cwd: "~" };
			if (!hints || signal?.aborted || epoch !== this.sessionCacheEpoch)
				return null;

			const ensured = await this.ensureDedicatedSession(create, hints, signal);
			if (!ensured || signal?.aborted || epoch !== this.sessionCacheEpoch)
				return null;
			const applied = await this.mutateSessionLease(() =>
				this.applyEnsureResult(ensured, bindingId, requestSeq, epoch),
			);
			if (applied.stale) {
				throw new ComputerSessionRelayError(
					"stale_session_generation",
					"stale_session_generation",
				);
			}
			const lease = applied.lease;
			if (!lease || signal?.aborted) return null;

			// Fresh baseline and servability are required before any submit/WS.
			const dedicated = await verify(lease.sessionId);
			if (!dedicated) return null;
			if (dedicated.missing) {
				await this.mutateSessionLease(() =>
					this.revokeLeaseIfCurrent(lease, bindingId, requestSeq, epoch),
				);
				return null;
			}
			const verifiedLease = await this.mutateSessionLease(async () => {
				if (epoch !== this.sessionCacheEpoch || this.sessionLease !== lease) {
					return null;
				}
				lease.baselineAssistantIds = dedicated.baselineAssistantIds;
				lease.verified = true;
				this.bindingSessions.set(bindingId, lease.sessionId);
				return lease;
			});
			if (!verifiedLease) return null;
			return {
				sessionId: lease.sessionId,
				baselineAssistantIds: dedicated.baselineAssistantIds,
				rootKey: lease.rootKey,
				revision: lease.revision,
				lease,
			};
		})();

		const entry = { promise: work, signal, create };
		this.pendingBinds.set(bindingId, entry);
		try {
			return await work;
		} finally {
			if (this.pendingBinds.get(bindingId) === entry) {
				this.pendingBinds.delete(bindingId);
			}
		}
	}

	private async ensureDedicatedSession(
		create: boolean,
		hints: ComputerSessionHints,
		signal?: AbortSignal,
	): Promise<ComputerSessionEnsureResult | null> {
		let relay = this.getBackendRelay?.();
		if (!relay?.url || !relay.token) {
			if (create) {
				throw new ComputerSessionRelayError(
					"backend_unavailable",
					"backend_unavailable",
				);
			}
			return null;
		}
		let authRetryUsed = false;
		while (true) {
			let res: Response;
			try {
				res = await this.fetchImpl(
					`${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/computer/session`,
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: `Bearer ${relay.token}`,
						},
						body: JSON.stringify({
							binding: "default",
							create,
							cwd: hints.cwd,
							...(hints.model ? { model: hints.model } : {}),
						}),
						// Reuse the existing session verification deadline; a timeout is
						// an error, not a signal to mint a replacement identity.
						signal: signal
							? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
							: AbortSignal.timeout(5_000),
					},
				);
			} catch (error) {
				if (signal?.aborted) return null;
				throw sessionThrowableError(error);
			}
			const body = await res.json().catch(() => null);
			if (!res.ok) {
				const error = sessionHttpError(body, res.status);
				const refreshed = this.refreshAuthAfterSessionError(error);
				if (
					isAuthSessionError(error) &&
					!authRetryUsed &&
					refreshed?.url &&
					refreshed.token &&
					(refreshed.url !== relay.url || refreshed.token !== relay.token)
				) {
					// One bounded retry of the SAME ensure body with rotated auth.
					// No new binding, revision, or replacement create is introduced.
					relay = refreshed;
					authRetryUsed = true;
					continue;
				}
				throw error;
			}
			const root = isPlainRecord(body) ? body : null;
			const data = root && isPlainRecord(root.result) ? root.result : root;
			if (!data) throw invalidSessionResponse();
			const sessionId = data.session_id;
			const binding = data.binding;
			const rootKey = data.root_key;
			const revision = data.revision;
			const created = data.created;
			const replayed = data.replayed;
			if (
				(sessionId !== null &&
					(typeof sessionId !== "string" || !sessionId.trim())) ||
				binding !== "default" ||
				typeof rootKey !== "string" ||
				!COMPUTER_ROOT_KEY_RE.test(rootKey) ||
				typeof revision !== "string" ||
				(revision !== "" && !COMPUTER_REVISION_RE.test(revision)) ||
				(sessionId !== null && revision === "") ||
				typeof created !== "boolean" ||
				typeof replayed !== "boolean"
			) {
				throw invalidSessionResponse();
			}
			const normalizedId =
				typeof sessionId === "string" ? sessionId.trim() : null;
			return {
				sessionId: normalizedId,
				binding,
				rootKey,
				revision,
				created,
				replayed,
				key: sessionLeaseKey(rootKey, binding, revision),
			};
		}
	}

	private async verifySessionAndReadBaseline(
		sessionId: string,
		signal?: AbortSignal,
	): Promise<SessionVerification> {
		if (signal?.aborted) return sessionVerificationFailure(null, false, true);
		const relay = this.getBackendRelay?.();
		if (!relay?.url || !relay.token) {
			return sessionVerificationFailure(
				new ComputerSessionRelayError(
					"backend_unavailable",
					"backend_unavailable",
				),
			);
		}
		let res: Response;
		try {
			const url = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/sessions/${encodeURIComponent(sessionId)}`;
			res = await this.fetchImpl(url, {
				method: "GET",
				headers: { Authorization: `Bearer ${relay.token}` },
				signal: signal
					? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
					: AbortSignal.timeout(5_000),
			});
		} catch (error) {
			if (signal?.aborted) return sessionVerificationFailure(null, false, true);
			const sessionError = sessionThrowableError(error);
			this.refreshAuthAfterSessionError(sessionError);
			return sessionVerificationFailure(sessionError);
		}
		const body = await res.json().catch(() => null);
		if (signal?.aborted) return sessionVerificationFailure(null, false, true);
		// Only an explicit missing/gone response authorizes replacement. Other
		// statuses are relay errors and must not cause a create retry.
		if (res.status === 404 || res.status === 410) {
			return sessionVerificationFailure(null, true);
		}
		if (!res.ok) {
			const error = sessionHttpError(body, res.status);
			this.refreshAuthAfterSessionError(error);
			return sessionVerificationFailure(error);
		}
		if (!isPlainRecord(body)) {
			return sessionVerificationFailure(
				new ComputerSessionRelayError("invalid_response", "invalid_response"),
			);
		}
		return {
			ok: true,
			missing: false,
			aborted: false,
			baselineAssistantIds: collectBaselineAssistantIds(body),
			hints: sessionHintsFromBody(body),
			error: null,
		};
	}

	private async readBaselineAssistantIds(
		sessionId: string,
		signal?: AbortSignal,
	): Promise<Set<string>> {
		if (signal?.aborted) return new Set();
		const relay = this.getBackendRelay?.();
		if (!relay?.url || !relay.token) return new Set();
		try {
			const url = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/sessions/${encodeURIComponent(sessionId)}/history?limit=10`;
			const res = await this.fetchImpl(url, {
				method: "GET",
				headers: { Authorization: `Bearer ${relay.token}` },
				signal: signal
					? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
					: AbortSignal.timeout(5_000),
			});
			if (!res.ok) return new Set();
			const body = await res.json().catch(() => ({}));
			return collectBaselineAssistantIds(body);
		} catch {
			return new Set();
		}
	}

	/**
	 * Observe the bound turn's actual concise assistant response via SSE
	 * `GET /v1/desktop/sessions/{id}/events`, falling back to bounded `/history`
	 * polling if the endpoint is non-SSE. Honors `signal` immediately on cancel.
	 */
	private async observeAssistantReply(
		relay: { url: string; token: string },
		sessionId: string,
		baselineAssistantIds: Set<string>,
		signal: AbortSignal,
		userPrompt?: string,
	): Promise<string> {
		const baseUrl = relay.url.replace(TRAILING_SLASH_RE, "");
		const sseAnswer = await this.observeAssistantReplyViaSSE(
			baseUrl,
			relay.token,
			sessionId,
			baselineAssistantIds,
			signal,
			userPrompt,
		);
		if (sseAnswer || signal.aborted) {
			return sseAnswer;
		}
		return await this.observeAssistantReplyViaHistoryPoll(
			baseUrl,
			relay.token,
			sessionId,
			baselineAssistantIds,
			signal,
			userPrompt,
		);
	}

	private async observeAssistantReplyViaSSE(
		baseUrl: string,
		token: string,
		sessionId: string,
		baselineAssistantIds: Set<string>,
		signal: AbortSignal,
		userPrompt?: string,
	): Promise<string> {
		const deadline = Date.now() + ASSISTANT_REPLY_TIMEOUT_MS;
		const sseController = new AbortController();
		const onParentAbort = () => sseController.abort();
		signal.addEventListener("abort", onParentAbort, { once: true });
		const timeoutTimer = setTimeout(
			() => sseController.abort(),
			ASSISTANT_REPLY_TIMEOUT_MS,
		);
		timeoutTimer.unref?.();

		try {
			const res = await this.fetchImpl(
				`${baseUrl}/v1/desktop/sessions/${encodeURIComponent(sessionId)}/events`,
				{
					method: "GET",
					headers: {
						Accept: "text/event-stream",
						Authorization: `Bearer ${token}`,
					},
					signal: sseController.signal,
				},
			);
			const contentType = res.headers.get("content-type") ?? "";
			if (!res.ok || !res.body || !contentType.includes("text/event-stream")) {
				return "";
			}

			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			let latestAssistantText = "";
			let streamingText = "";
			let sawStreamingTrue = false;
			const cleanPrompt = userPrompt ? compactHudText(userPrompt) : "";

			const acceptCandidate = (text: string): string => {
				const clean = compactHudText(text);
				if (!clean) return "";
				if (cleanPrompt && clean === cleanPrompt) return "";
				return clean;
			};

			while (!signal.aborted && Date.now() < deadline) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });

				let boundary = buffer.indexOf("\n\n");
				while (boundary !== -1) {
					const rawBlock = buffer.slice(0, boundary);
					buffer = buffer.slice(boundary + 2);
					boundary = buffer.indexOf("\n\n");

					const dataLines = rawBlock
						.split("\n")
						.filter((l) => l.startsWith("data:"))
						.map((l) => l.slice(5).trim());
					if (dataLines.length === 0) continue;

					let frame: Record<string, unknown>;
					try {
						frame = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
					} catch {
						continue;
					}

					const frameType = String(frame.type ?? "");
					const payload =
						frame.payload && typeof frame.payload === "object"
							? (frame.payload as Record<string, unknown>)
							: {};

					if (frameType === "snapshot") {
						const isStreaming = readSnapshotStreamingFlag(payload) === true;
						if (isStreaming) sawStreamingTrue = true;
						const newFromSnap = acceptCandidate(
							findNewAssistantReply(payload, baselineAssistantIds),
						);
						if (newFromSnap) {
							latestAssistantText = newFromSnap;
							if (!isStreaming) {
								await reader.cancel().catch(() => {});
								return latestAssistantText;
							}
						}
						continue;
					}

					if (
						frameType === "frontend.update" ||
						frameType === "frontend.replace"
					) {
						const streamingFlag =
							frameType === "frontend.update"
								? readFrontendUpdateStreamingFlag(payload)
								: readSnapshotStreamingFlag(payload);
						if (streamingFlag === true) {
							sawStreamingTrue = true;
						} else if (streamingFlag === false) {
							const finalAnswer =
								acceptCandidate(streamingText) || latestAssistantText;
							if (finalAnswer) {
								await reader.cancel().catch(() => {});
								return finalAnswer;
							}
						}
						continue;
					}

					if (frameType === "event") {
						const evType = String(payload.type ?? "");
						if (evType === "message_start") {
							const msg =
								payload.message && typeof payload.message === "object"
									? (payload.message as Record<string, unknown>)
									: null;
							if (msg?.role === "assistant") {
								streamingText = extractRawTextFromContent(msg.content);
							}
						} else if (evType === "message_update" || evType === "text_delta") {
							const msg =
								payload.message && typeof payload.message === "object"
									? (payload.message as Record<string, unknown>)
									: null;
							const delta =
								typeof payload.delta === "string" ? payload.delta : "";
							if (!msg || msg.role === "assistant") {
								// Keep streaming delta concatenation raw/untrimmed so word
								// boundary spaces across chunks ("Hello " + "world ") survive;
								// compact/trim only when streaming finishes.
								const base = msg ? extractRawTextFromContent(msg.content) : "";
								streamingText = base
									? `${base}${delta}`
									: `${streamingText}${delta}`;
							}
						} else if (evType === "message_end") {
							const msg =
								payload.message && typeof payload.message === "object"
									? (payload.message as Record<string, unknown>)
									: null;
							if (msg?.role === "assistant") {
								const msgText = acceptCandidate(
									extractRawTextFromContent(msg.content) || streamingText,
								);
								streamingText = "";
								if (msgText) {
									latestAssistantText = msgText;
								}
								const hasToolCalls =
									Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
								if (latestAssistantText && !hasToolCalls) {
									await reader.cancel().catch(() => {});
									return latestAssistantText;
								}
							}
						} else if (evType === "history_delta") {
							const msgs = Array.isArray(payload.messages)
								? payload.messages
								: [];
							for (let i = msgs.length - 1; i >= 0; i -= 1) {
								const row = msgs[i];
								if (!row || typeof row !== "object") continue;
								const rec = row as Record<string, unknown>;
								const id = entryIdOf(rec);
								if (id && baselineAssistantIds.has(id)) continue;
								const candidate = acceptCandidate(assistantTextOfEntry(rec));
								if (candidate) {
									latestAssistantText = candidate;
									break;
								}
							}
						} else if (
							evType === "turn_end" ||
							evType === "agent_end" ||
							evType === "turn_cancelled" ||
							evType === "error"
						) {
							const direct =
								typeof payload.response === "string"
									? acceptCandidate(payload.response)
									: typeof payload.text === "string"
										? acceptCandidate(payload.text)
										: "";
							const finalAnswer =
								direct || acceptCandidate(streamingText) || latestAssistantText;
							await reader.cancel().catch(() => {});
							return finalAnswer;
						}
					}
				}
			}

			const finalStreaming = acceptCandidate(streamingText);
			if (sawStreamingTrue && (finalStreaming || latestAssistantText)) {
				return finalStreaming || latestAssistantText;
			}
			return latestAssistantText || finalStreaming;
		} catch {
			return "";
		} finally {
			clearTimeout(timeoutTimer);
			signal.removeEventListener("abort", onParentAbort);
			sseController.abort();
		}
	}

	private async observeAssistantReplyViaHistoryPoll(
		baseUrl: string,
		token: string,
		sessionId: string,
		baselineAssistantIds: Set<string>,
		signal: AbortSignal,
		userPrompt?: string,
	): Promise<string> {
		const deadline = Date.now() + Math.min(ASSISTANT_REPLY_TIMEOUT_MS, 30_000);
		const cleanPrompt = userPrompt ? compactHudText(userPrompt) : "";
		while (!signal.aborted && Date.now() < deadline) {
			try {
				const res = await this.fetchImpl(
					`${baseUrl}/v1/desktop/sessions/${encodeURIComponent(sessionId)}/history?limit=10`,
					{
						method: "GET",
						headers: { Authorization: `Bearer ${token}` },
						signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
					},
				);
				if (res.status === 404 || res.status === 405) {
					return "";
				}
				if (res.ok) {
					const body = await res.json().catch(() => ({}));
					const answer = findNewAssistantReply(body, baselineAssistantIds);
					if (answer && (!cleanPrompt || answer !== cleanPrompt)) {
						return answer;
					}
				}
			} catch {
				if (signal.aborted) return "";
			}
			await sleepAbortable(ASSISTANT_POLL_INTERVAL_MS, signal);
		}
		return "";
	}

	/**
	 * Interrupt the bound session's current turn via `POST /v1/desktop/sessions/{id}/interrupt`
	 * (falling back to `/sessions/{id}/stop` or `/v1/desktop/stop` ONLY if 404/405/501).
	 */
	private async stopBoundSession(
		relay: { url: string; token: string },
		sessionId: string,
	): Promise<void> {
		const baseUrl = relay.url.replace(TRAILING_SLASH_RE, "");
		const headers = {
			"Content-Type": "application/json",
			Authorization: `Bearer ${relay.token}`,
		};
		const encoded = encodeURIComponent(sessionId);

		// 1. Canonical Local Operator turn interrupt route (stops current turn, preserves session).
		const interruptRes = await this.fetchImpl(
			`${baseUrl}/v1/desktop/sessions/${encoded}/interrupt`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({ request_id: randomUUID() }),
				signal: AbortSignal.timeout(5_000),
			},
		).catch(() => null);
		if (interruptRes?.ok) return;

		// 2. Fallback per-session /stop route ONLY if /interrupt is not exposed (404/405/501).
		if (
			interruptRes &&
			(interruptRes.status === 404 ||
				interruptRes.status === 405 ||
				interruptRes.status === 501)
		) {
			const sessionStopRes = await this.fetchImpl(
				`${baseUrl}/v1/desktop/sessions/${encoded}/stop`,
				{
					method: "POST",
					headers,
					body: JSON.stringify({ request_id: randomUUID() }),
					signal: AbortSignal.timeout(5_000),
				},
			).catch(() => null);
			if (sessionStopRes?.ok) return;
			// Only fall back to legacy /v1/desktop/stop if BOTH per-session routes are absent.
			if (
				sessionStopRes &&
				(sessionStopRes.status === 404 ||
					sessionStopRes.status === 405 ||
					sessionStopRes.status === 501)
			) {
				await this.fetchImpl(`${baseUrl}/v1/desktop/stop`, {
					method: "POST",
					headers,
					body: JSON.stringify({
						request_id: randomUUID(),
						targets: [sessionId],
					}),
					signal: AbortSignal.timeout(5_000),
				}).catch(() => {});
			}
		}
	}

	private isDirectTaskActive(
		bindingId: string,
		task: ActiveDirectTask,
	): boolean {
		return (
			!task.controller.signal.aborted &&
			this.activeDirectTasks.get(bindingId) === task
		);
	}

	private launchDirectTask(
		bindingId: string,
		requestId: string,
		run: (task: ActiveDirectTask) => Promise<void>,
	): void {
		const previous = this.activeDirectTasks.get(bindingId);
		if (previous) {
			previous.controller.abort();
		}
		const task: ActiveDirectTask = {
			bindingId,
			requestId,
			sessionId: this.bindingSessions.get(bindingId) ?? null,
			controller: new AbortController(),
			submitted: false,
		};
		this.activeDirectTasks.set(bindingId, task);
		if (!this.directPollRunning) {
			this.scheduleDirectEventPoll(DIRECT_POLL_REARM_MS);
		}
		void (async () => {
			try {
				await run(task);
			} catch (error) {
				if (!task.controller.signal.aborted) {
					this.log.warn(
						`[computer] direct task (${bindingId}/${requestId}) failed: ${String(error)}`,
					);
				}
			} finally {
				if (this.activeDirectTasks.get(bindingId) === task) {
					this.activeDirectTasks.delete(bindingId);
				}
			}
		})();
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

	private async handleDirectEvent(
		event: ComputerDirectEvent,
		receivedAtMs: number = Date.now(),
	): Promise<void> {
		const bindingId = event.binding_id || "desktop-ui";
		const requestId =
			event.request_id && UUID_RE.test(event.request_id)
				? event.request_id
				: randomUUID();
		const ackId = event.request_id || requestId;

		switch (event.kind) {
			case "shortcut_delivered": {
				this.notifyShortcutDelivered();
				// The HUD was just summoned and a mic press may follow within a second: re-read
				// whether live mode is available now instead of waiting out the probe's TTL.
				this.refreshVoiceLiveSupport(true);
				return;
			}
			case "voice_toggle": {
				// Explicit Pill mic-off event (`enabled: false`): release any backend desktop
				// voice slot and companion mic lock acquired during Stage A or live capture.
				if (event.enabled === false) {
					const activeOwner =
						this.voiceOwner?.id.binding_id === bindingId
							? this.voiceOwner
							: null;
					if (activeOwner) {
						activeOwner.controller.abort();
						this.voiceOwner = null;
					}
					void this.releaseOwnedVoiceSlot();
					return;
				}
				const id = event.voice_capture;
				if (
					event.enabled !== true ||
					!event.request_id ||
					!event.binding_id ||
					id?.request_id !== event.request_id ||
					id.binding_id !== event.binding_id ||
					typeof id.generation !== "string" ||
					!id.generation.trim()
				)
					return;
				// Keep polling during the claim and probe so Esc/Stop can revoke either.
				void this.routeVoicePress({
					request_id: id.request_id,
					binding_id: bindingId,
					generation: id.generation,
				});
				return;
			}
			case "restart_requested": {
				void this.restartCompanion(event.reason || "after_tcc_restart");
				return;
			}
			case "voice_onset": {
				// Immediately cut TTS playback (< 20 ms barge-in) the moment speech starts.
				this.cutPlaybackForSpeechOnset(bindingId, "voice_onset");
				// Fire lightweight debounced (10 s) STT/voice connection pre-warm.
				this.triggerVoicePrewarm();
				const queueToHostMs =
					typeof event.timestamp === "number" &&
					Number.isFinite(event.timestamp)
						? Math.max(
								0,
								Math.round((receivedAtMs - event.timestamp * 1000) * 100) / 100,
							)
						: null;
				this.recordVoiceMetrics({
					seq: event.seq,
					kind: "voice_onset",
					queueToHostMs,
					hostToDispatchMs: Math.max(0, Date.now() - receivedAtMs),
					voiceMetrics: sanitizeVoiceMetrics(event.voice_metrics),
				});
				return;
			}
			case "direct_cancel": {
				// Esc mid-utterance and a dismissed HUD mean "drop what I was saying": end the
				// live session WITHOUT `session.flush` before cancelling, so the half sentence
				// cannot be admitted as a new turn behind the cancel. The companion also marks
				// the stream itself (`stream.discard`), which covers the case where its EOF beats
				// this event here. A `barge_in` cancel is the opposite case (the user is speaking
				// the next request) and must leave the session alone.
				if (
					event.reason &&
					(LIVE_DISCARD_CANCEL_REASONS.has(event.reason) ||
						(event.voice_capture && event.reason !== "barge_in"))
				) {
					const owner = this.voiceOwner;
					const pending = this.pendingVoiceClaim;
					const id = pending ?? owner?.id;
					if (
						event.voice_capture &&
						id &&
						(id.generation !== event.voice_capture.generation ||
							id.binding_id !== bindingId ||
							id.request_id !== event.voice_capture.request_id)
					)
						return;
					if (pending?.binding_id === bindingId) this.pendingVoiceClaim = null;
					if (owner?.id.binding_id === bindingId) {
						owner.controller.abort();
						this.voiceOwner = null;
					}
					if (this.voiceLockLiveBridge?.bindingId === bindingId) {
						this.voiceLockLiveBridge.requestDiscard();
						await this.stopVoiceLiveBridge({ flush: false });
						if (this.voiceOwner) return;
					}
					await this.releaseOwnedVoiceSlot();
				}
				const existingTask = this.activeDirectTasks.get(bindingId);
				// U3 immutable ownership: read ONLY the bound session for this bindingId
				// (never re-query /v1/desktop/sessions or active session on cancel!).
				const sessionId =
					this.bindingSessions.get(bindingId) ??
					existingTask?.sessionId ??
					null;
				// If an active task was cancelled BEFORE its `/messages` or voice relay
				// POST was dispatched, abort its verification GET and silence playback
				// without sending `/interrupt` to an unrelated turn on that session.
				const shouldInterruptBackend = existingTask
					? existingTask.submitted
					: sessionId !== null;
				// U2: Abort the in-flight task AND silence active TTS/audio playback
				// synchronously BEFORE awaiting any network I/O.
				if (existingTask) {
					existingTask.controller.abort();
					this.activeDirectTasks.delete(bindingId);
				}
				try {
					this.onCancelPlayback?.(sessionId);
				} catch (error) {
					this.log.warn(
						`[computer] onCancelPlayback hook failed: ${String(error)}`,
					);
				}
				const relay = this.getBackendRelay?.();
				if (shouldInterruptBackend && sessionId && relay?.url && relay.token) {
					await this.stopBoundSession(
						{ url: relay.url, token: relay.token },
						sessionId,
					);
				}
				await this.ackDirectEvent(ackId, true, null, null);
				return;
			}
			case "voice_utterance": {
				const relay = this.getBackendRelay?.();
				if (!relay?.url || !relay.token) {
					await this.ackDirectEvent(
						ackId,
						false,
						"backend_unavailable",
						event.text ?? null,
					);
					return;
				}
				const relayUrl = relay.url;
				const relayToken = relay.token;
				this.launchDirectTask(bindingId, requestId, async (task) => {
					let bound: BoundSessionInfo | null;
					try {
						bound = await this.bindSessionOnce(
							bindingId,
							task.controller.signal,
							true,
						);
					} catch (error) {
						if (!this.isDirectTaskActive(bindingId, task)) return;
						await this.ackDirectEvent(
							ackId,
							false,
							error instanceof ComputerSessionRelayError
								? error.message
								: "backend_unavailable",
							event.text ?? null,
						);
						return;
					}
					if (!this.isDirectTaskActive(bindingId, task)) return;
					if (!bound) {
						await this.ackDirectEvent(
							ackId,
							false,
							"no_active_session",
							event.text ?? null,
						);
						return;
					}
					const { sessionId, baselineAssistantIds } = bound;
					task.sessionId = sessionId;
					if (!this.isDirectTaskActive(bindingId, task)) return;

					if (
						String(event.text ?? "").trim() ||
						String(event.audio_b64 ?? "").trim()
					) {
						task.submitted = true;
					}
					const queueToHostMs =
						typeof event.timestamp === "number" &&
						Number.isFinite(event.timestamp)
							? Math.max(
									0,
									Math.round((receivedAtMs - event.timestamp * 1000) * 100) /
										100,
								)
							: null;
					const hostToDispatchMs = Math.max(0, Date.now() - receivedAtMs);
					this.recordVoiceMetrics({
						seq: event.seq,
						kind: "voice_utterance",
						queueToHostMs,
						hostToDispatchMs,
						voiceMetrics: sanitizeVoiceMetrics(event.voice_metrics),
					});
					const relayRes = await this.relayVoiceUtterance(
						{
							sessionId,
							requestId,
							text: event.text ?? "",
							audioBase64: event.audio_b64 ?? undefined,
							sampleRate: event.sample_rate ?? undefined,
						},
						task.controller.signal,
					);
					if (!this.isDirectTaskActive(bindingId, task)) return;

					// Silent bystander rejection & quiet short-clip abstention: ack cleanly,
					// NEVER pop up the response HUD error card, and keep Continuous Listening armed.
					if (relayRes.ignoredReason === "voice_lock_filtered") {
						this.voiceLockStats.filteredCount += 1;
						this.log.info(
							`[computer] voice_lock_filtered ${JSON.stringify(this.voiceLockStats)}`,
						);
						await this.ackDirectEvent(ackId, true, null, null);
						return;
					}
					if (relayRes.ignoredReason === "voice_lock_insufficient_audio") {
						this.voiceLockStats.insufficientAudioCount += 1;
						this.log.info(
							`[computer] voice_lock_insufficient_audio ${JSON.stringify(this.voiceLockStats)}`,
						);
						await this.ackDirectEvent(ackId, true, null, null);
						return;
					}

					// Fail-closed Voice Lock configuration/availability refusal: notify main window
					// with a 1-click jump to Settings › Speech and show a concise status line on HUD.
					if (
						!relayRes.ok &&
						relayRes.errorCode &&
						VOICE_LOCK_FAIL_CLOSED_CODES.has(relayRes.errorCode)
					) {
						this.voiceLockStats.failClosedCount += 1;
						const statusLine = formatVoiceLockFailClosedStatus(
							relayRes.errorCode,
						);
						try {
							this.onVoiceLockNotice?.({
								code: relayRes.errorCode,
								message: statusLine,
								canOpenSettings: true,
							});
						} catch {
							// Renderer notice delivery failure never blocks ack or HUD feedback.
						}
						await this.ackDirectEvent(ackId, false, statusLine, null);
						if (this.isDirectTaskActive(bindingId, task)) {
							await this.displayHud(
								bindingId,
								randomUUID(),
								statusLine,
								requestId,
							).catch(() => {});
						}
						return;
					}

					// U2: Pass dictated transcript ONLY as `partial_transcript` in `/direct/ack`
					// — NEVER display the user's own transcript as the assistant answer on `/hud/display`!
					await this.ackDirectEvent(
						ackId,
						relayRes.ok,
						relayRes.ok
							? null
							: (relayRes.message ?? relayRes.errorCode ?? "voice_failed"),
						relayRes.text ?? null,
					);
					if (!relayRes.ok) {
						const errLine = relayRes.message ?? relayRes.errorCode ?? "";
						if (errLine && this.isDirectTaskActive(bindingId, task)) {
							await this.displayHud(
								bindingId,
								randomUUID(),
								errLine,
								requestId,
							).catch(() => {});
						}
						return;
					}

					const syncReply = extractSynchronousAssistantReply(
						relayRes.admission,
						relayRes.text,
					);
					const assistantReply =
						syncReply ||
						(await this.observeAssistantReply(
							{ url: relayUrl, token: relayToken },
							sessionId,
							baselineAssistantIds,
							task.controller.signal,
							relayRes.text,
						));
					if (
						assistantReply &&
						this.isDirectTaskActive(bindingId, task) &&
						this.bindingSessions.get(bindingId) === sessionId
					) {
						await this.displayHud(
							bindingId,
							randomUUID(),
							assistantReply,
							requestId,
						).catch(() => {});
					}
				});
				return;
			}
			case "direct_submit": {
				const promptText = String(event.text ?? "").trim();
				if (!promptText) {
					await this.ackDirectEvent(ackId, false, "empty_prompt", null);
					return;
				}
				const relay = this.getBackendRelay?.();
				if (!relay?.url || !relay.token) {
					await this.ackDirectEvent(ackId, false, "backend_unavailable", null);
					return;
				}
				const relayUrl = relay.url;
				const relayToken = relay.token;
				this.launchDirectTask(bindingId, requestId, async (task) => {
					let bound: BoundSessionInfo | null;
					try {
						bound = await this.bindSessionOnce(
							bindingId,
							task.controller.signal,
							true,
						);
					} catch (error) {
						if (!this.isDirectTaskActive(bindingId, task)) return;
						await this.ackDirectEvent(
							ackId,
							false,
							error instanceof ComputerSessionRelayError
								? error.message
								: "backend_unavailable",
							null,
						);
						return;
					}
					if (!this.isDirectTaskActive(bindingId, task)) return;
					if (!bound) {
						await this.ackDirectEvent(ackId, false, "no_active_session", null);
						return;
					}
					const { sessionId, baselineAssistantIds } = bound;
					task.sessionId = sessionId;
					if (!this.isDirectTaskActive(bindingId, task)) return;

					try {
						const endpoint = `${relayUrl.replace(TRAILING_SLASH_RE, "")}/v1/desktop/sessions/${encodeURIComponent(sessionId)}/messages`;
						task.submitted = true;
						const res = await this.fetchImpl(endpoint, {
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								Authorization: `Bearer ${relayToken}`,
							},
							body: JSON.stringify({
								request_id: requestId,
								text: promptText,
								images: [],
								mode: "prompt",
							}),
							signal: task.controller.signal,
						});
						if (!this.isDirectTaskActive(bindingId, task)) return;

						const body = (await res.json().catch(() => ({}))) as {
							result?: unknown;
							detail?: { message?: string } | string;
							response?: string;
							reply?: string;
						};
						if (!res.ok) {
							const errMsg =
								typeof body.detail === "string"
									? body.detail
									: (body.detail?.message ?? `http_${res.status}`);
							await this.ackDirectEvent(ackId, false, errMsg, null);
							if (this.isDirectTaskActive(bindingId, task)) {
								await this.displayHud(
									bindingId,
									randomUUID(),
									errMsg,
									requestId,
								).catch(() => {});
							}
							return;
						}

						// Admit confirmed -> immediately clear pill draft via `/direct/ack`.
						await this.ackDirectEvent(ackId, true, null, null);
						if (!this.isDirectTaskActive(bindingId, task)) return;

						// U2: Display the actual assistant answer (either explicit sync reply or
						// observed from SSE `/events` / `/history`), NEVER silent ACK or user prompt.
						const syncReply = extractSynchronousAssistantReply(
							body.result ?? body,
							promptText,
						);
						const assistantReply =
							syncReply ||
							(await this.observeAssistantReply(
								{ url: relayUrl, token: relayToken },
								sessionId,
								baselineAssistantIds,
								task.controller.signal,
								promptText,
							));
						if (
							assistantReply &&
							this.isDirectTaskActive(bindingId, task) &&
							this.bindingSessions.get(bindingId) === sessionId
						) {
							await this.displayHud(
								bindingId,
								randomUUID(),
								assistantReply,
								requestId,
							).catch(() => {});
						}
					} catch (error) {
						if (task.controller.signal.aborted) return;
						const msg = error instanceof Error ? error.message : String(error);
						await this.ackDirectEvent(ackId, false, msg, null);
					}
				});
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
		signal?: AbortSignal,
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

		const buildForm = () => {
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
			return form;
		};

		try {
			const endpoint = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/voice/utterance`;
			const postUtterance = async () =>
				this.fetchImpl(endpoint, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${relay.token}`,
					},
					body: buildForm(),
					signal: signal
						? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
						: AbortSignal.timeout(15_000),
				});
			let res = await postUtterance();
			let body = (await res.json().catch(() => ({}))) as {
				result?: {
					text?: string;
					admission?: unknown;
					speaker_isolation?: Record<string, unknown> | null;
				};
				text?: string;
				admission?: unknown;
				speaker_isolation?: Record<string, unknown> | null;
				detail?:
					| {
							code?: string;
							message?: string;
							speaker_isolation?: Record<string, unknown> | null;
					  }
					| string;
			};
			// If Stage A continuous listening is active from the native Pill without the
			// main window having toggled voice on first, enable the desktop voice slot once
			// and retry the utterance instead of failing silently with `voice_not_enabled`.
			if (
				res.status === 409 &&
				typeof body.detail === "object" &&
				body.detail !== null &&
				body.detail.code === "voice_not_enabled"
			) {
				const slotEpoch = await this.ensureVoiceSlotEnabled(
					{ url: relay.url, token: relay.token },
					req.sessionId,
					null,
					signal,
				);
				if (slotEpoch !== null && !signal?.aborted) {
					res = await postUtterance();
					body = (await res.json().catch(() => ({}))) as typeof body;
				}
			}
			if (res.ok) {
				// FastAPI wraps responses in `CRUDResponse { status, message, result: { text, path, admission, speaker_isolation } }`.
				const data =
					body.result && typeof body.result === "object" ? body.result : body;
				const speakerIsolation = isPlainRecord(data.speaker_isolation)
					? data.speaker_isolation
					: null;
				return {
					ok: true,
					status: res.status,
					text: data.text ?? trimmed,
					admission: data.admission,
					...(speakerIsolation ? { speakerIsolation } : {}),
				};
			}
			const detailObj =
				typeof body.detail === "object" && body.detail !== null
					? body.detail
					: null;
			const errorCode =
				typeof detailObj?.code === "string" && detailObj.code.trim().length > 0
					? detailObj.code.trim()
					: `http_${res.status}`;
			const speakerIsolation = isPlainRecord(detailObj?.speaker_isolation)
				? detailObj.speaker_isolation
				: isPlainRecord(body.speaker_isolation)
					? body.speaker_isolation
					: null;
			let ignoredReason: ComputerVoiceLockIgnoredReason | undefined;
			if (
				res.status === 422 &&
				(errorCode === "voice_lock_filtered" ||
					errorCode === "voice_lock_insufficient_audio")
			) {
				ignoredReason = errorCode;
			}
			return {
				ok: false,
				status: res.status,
				...(ignoredReason ? { ignoredReason } : {}),
				...(speakerIsolation ? { speakerIsolation } : {}),
				errorCode,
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
		this.stopping = true;
		try {
			if (this.healthTimer) {
				clearInterval(this.healthTimer);
				this.healthTimer = null;
			}
			this.stopPidWatch();
			this.stopDirectEventPoller();
			await this.stopVoiceLiveBridge({ flush: false }).catch(() => {});
			this.cleanupPendingControlToken();
			this.bindingSessions.clear();
			this.pendingBinds.clear();
			this.resetSessionLeaseCache();
			const child = this.child;
			const ownedPid = this.ownedPid ?? child?.pid ?? null;
			if (!child && ownedPid === null) return;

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
					this.ownedPid = null;
					return;
				}
			}

			this.child = null;
			this.ownedPid = null;
			this.ownedInstanceId = null;
			this.legacyDirectEventsNoWaitMs = false;
			this.legacyDirectEventsInstanceId = null;

			if (child) {
				const alreadyExited =
					child.exitCode !== null || child.signalCode !== null;
				if (alreadyExited) return;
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
				return;
			}

			if (ownedPid !== null) {
				if (!isProcessAlive(ownedPid)) return;
				try {
					process.kill(ownedPid, "SIGTERM");
				} catch {
					// Process may already have exited.
				}
				const deadline = Date.now() + 2_000;
				while (Date.now() < deadline && isProcessAlive(ownedPid)) {
					await new Promise((r) => setTimeout(r, 50));
				}
				if (isProcessAlive(ownedPid)) {
					try {
						process.kill(ownedPid, "SIGKILL");
					} catch {
						// Already gone.
					}
					const killDeadline = Date.now() + 500;
					while (Date.now() < killDeadline && isProcessAlive(ownedPid)) {
						await new Promise((r) => setTimeout(r, 50));
					}
				}
			}
		} finally {
			this.stopping = false;
		}
	}

	/** Synchronous emergency cleanup for `process.on("exit")`. */
	stopNow(): void {
		if (this.healthTimer) {
			clearInterval(this.healthTimer);
			this.healthTimer = null;
		}
		this.stopPidWatch();
		this.stopDirectEventPoller();
		this.voiceLockLiveBridge?.stopNow();
		this.voiceLockLiveBridge = null;
		this.voiceLockLiveCue = null;
		this.cleanupPendingControlToken();
		this.bindingSessions.clear();
		this.pendingBinds.clear();
		this.resetSessionLeaseCache();
		const child = this.child;
		const ownedPid = this.ownedPid;
		this.child = null;
		this.ownedPid = null;
		this.ownedInstanceId = null;
		if (child) {
			try {
				child.kill("SIGTERM");
			} catch {
				// Best effort on exit.
			}
			return;
		}
		if (ownedPid !== null) {
			try {
				process.kill(ownedPid, "SIGTERM");
			} catch {
				// Best effort on exit.
			}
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
	openFolder?: (path: string) => Promise<string>;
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
		COMPUTER_IPC_CHANNELS.approveAndGuide,
		COMPUTER_IPC_CHANNELS.blocklistGet,
		COMPUTER_IPC_CHANNELS.blocklistAdd,
		COMPUTER_IPC_CHANNELS.blocklistRemove,
		COMPUTER_IPC_CHANNELS.blocklistReset,
		COMPUTER_IPC_CHANNELS.blocklistFolder,
		COMPUTER_IPC_CHANNELS.voiceToggle,
		COMPUTER_IPC_CHANNELS.voiceSample,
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
		COMPUTER_IPC_CHANNELS.approveAndGuide,
		async (event, req?: ComputerApproveAndGuideRequest) => {
			assertTrusted(event);
			return await manager.approveAndGuidePermissions(req ?? {});
		},
	);
	ipcMain.handle(
		COMPUTER_IPC_CHANNELS.blocklistReset,
		async (event, revision: string) => {
			assertTrusted(event);
			return manager.resetBlocklist(revision);
		},
	);
	ipcMain.handle(COMPUTER_IPC_CHANNELS.blocklistFolder, async (event) => {
		assertTrusted(event);
		return manager.showBlocklistFolder(options.openFolder);
	});
	ipcMain.handle(COMPUTER_IPC_CHANNELS.blocklistGet, async (event) => {
		assertTrusted(event);
		return await manager.getBlocklist();
	});
	ipcMain.handle(
		COMPUTER_IPC_CHANNELS.blocklistAdd,
		async (event, appId: string) => {
			assertTrusted(event);
			return await manager.addBlockedApp(String(appId ?? ""));
		},
	);
	ipcMain.handle(
		COMPUTER_IPC_CHANNELS.blocklistRemove,
		async (event, appId: string) => {
			assertTrusted(event);
			return await manager.removeBlockedApp(String(appId ?? ""));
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
		COMPUTER_IPC_CHANNELS.voiceSample,
		async (event, req: ComputerVoiceSampleRequest) => {
			assertTrusted(event);
			return await manager.captureVoiceSample(req);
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
