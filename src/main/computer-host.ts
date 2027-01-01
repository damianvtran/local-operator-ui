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
 *    signed outer `.app`. On Linux, stage a 0755 copy of the bundled binary into
 *    `~/.local/share/lop/computer/local-operator-computer` so the Electron host
 *    and the Python CLI (`lop computer status/start/stop`) verify and launch the
 *    same per-user path.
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
	chmodSync,
	closeSync,
	copyFileSync,
	cpSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { t } from "../i18n/index";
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
	permissionSatisfied,
	requiresDeviceControlGrant,
	validateComputerShortcut,
} from "../shared/computer-use";
import {
	type BackendRelay,
	type BindSessionOptions,
	type BoundSessionInfo,
	type ComputerResidentReleaseResult,
	type ComputerSessionLease,
	ComputerSessionLeaseManager,
	ComputerSessionRelayError,
	DEFAULT_RESIDENT_LEASE_TTL_S,
	isRetryableSessionError,
	safeDirectAckError,
} from "./computer/session-lease";
import {
	ComputerSessionStreamManager,
	HUD_TEXT_MAX_CHARS,
	compactHudText,
	extractTextFromContent,
	sanitizeHudDisplayText,
} from "./computer/session-stream";
import {
	type ActiveDirectTask,
	ComputerTurnDispatcher,
	DEFAULT_HUD_STEP_LABELS,
	type DirectVoiceResponse,
	type HudDisplayOptions,
	type HudStepLabels,
	type LiveTurnStage,
	QUIET_VOICE_REFUSALS,
	THINKING_FALLBACK_DELAY_MS,
	isUtteranceAdmitted,
	mapHudDisplayToSwift,
} from "./computer/turn-dispatcher";
import { quickSendConfigDir, readQuickSendValue } from "./local-config";
import {
	VOICE_LOCK_LIVE_STAGE_A_FALLBACK_CODE,
	VoiceLockLiveBridge,
	type VoiceLockLiveClosedOutcome,
	type VoiceLockLiveInterruptedUtterance,
	type VoiceLockLiveStatusCue,
	type VoiceLockLiveTranscriptRefusedEvent,
	type VoiceLockLiveWebSocketFactory,
} from "./voice-lock-live-bridge";

export {
	ComputerSessionRelayError,
	DEFAULT_HUD_STEP_LABELS,
	DEFAULT_RESIDENT_LEASE_TTL_S,
	HUD_TEXT_MAX_CHARS,
	THINKING_FALLBACK_DELAY_MS,
	compactHudText,
	extractTextFromContent,
	mapHudDisplayToSwift,
	safeDirectAckError,
	sanitizeHudDisplayText,
};

/** Resolve localized HUD step fallback labels via main-process i18n, degrading cleanly to English defaults. */
export function resolveLocalizedHudStepLabels(): HudStepLabels {
	try {
		const thinking = t("ui.browser.presence.thinking");
		const working = t("ui.chat.voice.working_row");
		const updating = t("ui.chat.hub_update.updating");
		return {
			thinking:
				thinking && thinking !== "ui.browser.presence.thinking"
					? thinking
					: DEFAULT_HUD_STEP_LABELS.thinking,
			working:
				working && working !== "ui.chat.voice.working_row"
					? working
					: DEFAULT_HUD_STEP_LABELS.working,
			updating:
				updating && updating !== "ui.chat.hub_update.updating"
					? updating
					: DEFAULT_HUD_STEP_LABELS.updating,
		};
	} catch {
		return DEFAULT_HUD_STEP_LABELS;
	}
}

const HEADER_SESSION_KEY = "X-Local-Operator-Computer-Key";
const HEADER_INSTANCE_ID = "X-Local-Operator-Computer-Instance";
const HEADER_CONTROL_KEY = "X-Local-Operator-Computer-Control-Key";
const CONTROL_KEY_ENV = "LOCAL_OPERATOR_COMPUTER_CONTROL_KEY";
const MANAGED_ENV = "LOCAL_OPERATOR_COMPUTER_MANAGED";
export const COMPUTER_DISABLE_ENV = "LOCAL_OPERATOR_COMPUTER_DISABLE";
export const COMPUTER_ALLOW_ISOLATED_ENV =
	"LOCAL_OPERATOR_COMPUTER_ALLOW_ISOLATED";

const TRUTHY_ENV_VALUES = new Set(["1", "true", "yes", "on"]);

function isTruthyEnvFlag(raw: string | undefined): boolean {
	if (typeof raw !== "string") return false;
	return TRUTHY_ENV_VALUES.has(raw.trim().toLowerCase());
}

/** True when the operator or harness explicitly disabled the native companion via env. */
export function isComputerHostDisabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return isTruthyEnvFlag(env[COMPUTER_DISABLE_ENV]);
}

/** True when an isolated `--user-data-dir` launch explicitly opts into spawning its own companion. */
export function isIsolatedComputerHostAllowed(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return isTruthyEnvFlag(env[COMPUTER_ALLOW_ISOLATED_ENV]);
}

/**
 * Detects an explicit isolated Electron profile switch (`--user-data-dir=<path>` or
 * `--user-data-dir <path>`), stopping at `--` so positional arguments are never misread.
 */
export function hasIsolatedUserDataDirArg(
	argv: readonly string[] = process.argv,
): boolean {
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--") {
			break;
		}
		if (arg.startsWith("--user-data-dir=")) {
			if (arg.slice("--user-data-dir=".length).trim().length > 0) {
				return true;
			}
			continue;
		}
		if (arg === "--user-data-dir") {
			const next = argv[i + 1];
			if (
				typeof next === "string" &&
				next !== "--" &&
				!next.startsWith("-") &&
				next.trim().length > 0
			) {
				return true;
			}
		}
	}
	return false;
}

export interface ComputerHostAutoStartDecision {
	allow: boolean;
	reason: string | null;
}

/**
 * Decides whether this Desktop launch owns and auto-starts the native companion.
 *
 * Isolated `--user-data-dir` launches (QA/dogfood/demo profiles) skip staging and
 * spawning a duplicate `Local Operator Computer.app` by default so macOS TCC does
 * not pop redundant Screen Recording consent dialogs or leave orphaned companions.
 */
export function resolveComputerHostAutoStart(options: {
	hotkeysEnabled: boolean;
	argv?: readonly string[];
	env?: NodeJS.ProcessEnv;
}): ComputerHostAutoStartDecision {
	if (!options.hotkeysEnabled) {
		return {
			allow: false,
			reason: "window mode disables global companion ownership",
		};
	}
	const env = options.env ?? process.env;
	if (isComputerHostDisabled(env)) {
		return {
			allow: false,
			reason: `disabled via ${COMPUTER_DISABLE_ENV}`,
		};
	}
	const argv = options.argv ?? process.argv;
	if (hasIsolatedUserDataDirArg(argv) && !isIsolatedComputerHostAllowed(env)) {
		return {
			allow: false,
			reason: "isolated --user-data-dir profile skips companion auto-start",
		};
	}
	return { allow: true, reason: null };
}
const SHORTCUT_STORE_FILENAME = "computer-shortcut.json";
const POLICY_FILENAME = "computer-use-policy.json";
const POLICY_VERSION = 2;
const INSTALLED_APPS_CACHE_TTL_MS = 30_000;
const RESTART_INTENT_FILENAME = "restart-intent.json";
const RESTART_INTENT_MAX_AGE_S = 60;
/** Bounded unexpected-crash auto-recovery policy: max 3 respawns inside a 60 s sliding window. */
export const CRASH_RECOVERY_BACKOFF_MS: readonly number[] = [500, 1_500, 3_000];
export const CRASH_RECOVERY_WINDOW_MS = 60_000;
const MACOS_APP_EXECUTABLE_RE = /\.app[/\\]Contents[/\\]MacOS[/\\][^/\\]+$/;
const LAUNCH_SERVICES_HEALTH_TIMEOUT_MS = 8_000;
const DIRECT_SPAWN_HEALTH_TIMEOUT_MS = 5_000;
const PID_WATCH_INTERVAL_MS = 500;
const TRAILING_SLASH_RE = /\/$/;
const DIRECT_LONG_POLL_WAIT_MS = 15_000;
const DIRECT_LONG_POLL_HTTP_TIMEOUT_MS = DIRECT_LONG_POLL_WAIT_MS + 5_000;
const DIRECT_POLL_REARM_MS = 10;
const DIRECT_POLL_IDLE_MS = 200;
const LEGACY_FAST_EMPTY_THRESHOLD_MS = 100;
const LEGACY_FAST_EMPTY_STREAK_LIMIT = 2;
/**
 * Safety watchdog for a stuck live `verifying` cue before recovering Swift back to `listening`.
 *
 * A pure backstop for a LOST terminal frame — never a turn deadline. It must sit strictly
 * above the server's own live-turn envelope: the daemon's turn deadline is 8 s
 * (`desktop_voice._LIVE_TURN_DEADLINE_S`, which itself emits `status: listening` +
 * `reason: turn_timeout`), and once the transcript is in hand it disarms that watchdog and
 * bounds admission by a further `_LIVE_ADMIT_TIMEOUT_S` = 20 s (owner ack 15 s + 5 s).
 * Worst case to a terminal frame: 8 + 20 = 28 s, plus margin. The old 10 s fired at
 * 22:41:58.491 in the 2026-12-25 live run — 5.7 s before `transcript.admitted` arrived at
 * 22:42:04.199 — and reset the HUD to `listening` mid-admission.
 */
export const VOICE_VERIFYING_WATCHDOG_MS = 35_000;
/** Minimum spacing between self-dismissing live outcome notes (bystander verdict / turn timeout). */
const VOICE_OUTCOME_NOTE_MIN_INTERVAL_MS = 8_000;
/** The normal answer-card lifetime (ResponseCardWindowController.autoDismissDelaySeconds). */
const VOICE_FOLLOW_UP_WINDOW_MS = 8_000;
const VOICE_PREWARM_DEBOUNCE_MS = 10_000;
const DESKTOP_COMPUTER_PREWARM_DEBOUNCE_MS = 1_500;
/** Companion capability covering host-routed mic presses, `POST /voice/cue` and `stream.discard`. */
const VOICE_HOST_ROUTING_CAPABILITY = "voice_host_routing";
/** Companion capability covering `discard_live_prefix` on `POST /voice/toggle` for safe live -> Stage A downgrade. */
const VOICE_DISCARD_LIVE_PREFIX_CAPABILITY = "voice_discard_live_prefix";
const LOCAL_VOICE_GENERATION_RE = /^\d+$/;
/** How long one `voice_lock_live_supported` reading is trusted before it is re-read. */
const VOICE_LIVE_PROBE_TTL_MS = 60_000;
/** Short retry backoff for background live-support probes after a missing relay or failed/unknown reading. */
const VOICE_LIVE_PROBE_RETRY_MS = 3_000;
/** Per-attempt timeout for `GET /v1/desktop/voice`. */
const VOICE_LIVE_PROBE_TIMEOUT_MS = 3_000;
/** Short abortable delay before retrying one transient `GET /v1/desktop/voice` failure (e.g. macOS loopback peer-uid 503 or socket reset). */
const VOICE_LIVE_PROBE_TRANSIENT_RETRY_DELAY_MS = 120;
/** Maximum attempts per `fetchVoiceLiveSupport` call (initial request + at most one transient retry). */
const VOICE_LIVE_PROBE_MAX_ATTEMPTS = 2;
/**
 * Longest a press waits for its own live-support probe before deciding on the cached
 * last-known reading (stale-while-revalidate). A healthy loopback probe answers in
 * milliseconds; under host load it can stall for its whole per-attempt timeout
 * (2 attempts + retry delay = ~6.1 s — the 2026-12-29 14:19 run waited 6.256 s before
 * the live stream even began), which is time the operator already spent speaking. Past
 * this budget the cached reading decides and the same probe keeps running: its outcome
 * still refreshes the cache and logs a failure.
 */
const VOICE_LIVE_PROBE_PRESS_BUDGET_MS = 400;
/**
 * Loopback peer-uid refusals that are transient for our OWN client. The daemon answers `503`
 * when the uid lookup errors or times out and `403` when the lookup cannot yet see the
 * socket's owner (an fd/exec still in flight — reported as "not owned by uid"). Both mean
 * "try again", not "live is off"; a genuinely foreign peer gets refused again on the retry.
 */
const VOICE_LIVE_PROBE_TRANSIENT_STATUSES: ReadonlySet<number> = new Set([
	403, 503,
]);
/**
 * After the hub answers `4501` (live transcription is off for this account), stop routing
 * Pill mic presses through main for this long. A dark hub then costs the user nothing: the
 * Pill is back on today's local path instead of a failed live attempt on every press.
 */
const VOICE_LIVE_DARK_LATCH_MS = 5 * 60_000;
/** `direct_cancel` reasons that mean "drop what I was saying", not "I am speaking over you". */
const LIVE_DISCARD_CANCEL_REASONS = new Set(["esc_stop_voice", "hud_hidden"]);
/** Explicit user-initiated Stop reasons allowed to interrupt the backend even when no task object is tracked.
 * Includes canonical machine codes AND legacy Swift prose strings for backward compatibility with older companions. */
const EXPLICIT_STOP_CANCEL_REASONS = new Set([
	"stop_button",
	"emergency_stop",
	"escape_while_thinking",
	"user_escape",
	"user_stop",
	"esc_stop_voice",
	"Stopped by user from pill.",
	"Emergency stop (⌘.) pressed by user.",
	"Interrupted via Esc.",
]);
/** Passive cancel reasons that must NEVER send `POST /interrupt` to the backend. */
const PASSIVE_NO_INTERRUPT_REASONS = new Set([
	"barge_in",
	"hud_hidden",
	"mute",
]);
const VALID_PERMISSION_NAMES = new Set<ComputerPermissionName>([
	"accessibility",
	"screen_recording",
	"microphone",
	"input",
	"device_control",
]);
const STALE_HEARTBEAT_S = 45;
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

function shortcutStorePath(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): string {
	return join(
		resolveComputerConfigDir(env, home),
		"run",
		"computer-use",
		SHORTCUT_STORE_FILENAME,
	);
}

function restartIntentPath(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): string {
	return join(
		resolveComputerConfigDir(env, home),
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
	home: string = homedir(),
): PersistedShortcutRecord {
	const filePath = shortcutStorePath(env, home);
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
	home: string = homedir(),
): void {
	const filePath = shortcutStorePath(env, home);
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

function removePersistedShortcut(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): void {
	try {
		rmSync(shortcutStorePath(env, home), { force: true });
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
	home: string = homedir(),
): RestartIntentRecord | null {
	if (!expectedInstanceId) return null;
	const intentPath = restartIntentPath(env, home);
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

function clearRestartIntent(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): void {
	try {
		rmSync(restartIntentPath(env, home), { force: true });
	} catch {
		// Best effort when no intent exists.
	}
}

export interface ProcessListEntry {
	pid: number;
	command: string;
	comm?: string;
	env?: Record<string, string>;
}

const RE_PS_NEWLINE = /\r?\n/;
const RE_PS_ENTRY = /^(\d+)\s+(.+)$/;
const RE_LEADING_WHITESPACE = /^\s/;
const RE_PS_EWW_ENV_TOKEN = /(?:^| )([A-Za-z_][A-Za-z0-9_]*)=/g;
// Non-greedy `.app/Contents/MacOS/LocalOperatorComputer` match so trailing
// `--config-dir .../LocalOperatorComputer` arguments are never swallowed.
const APP_COMPANION_SUFFIX = `.app/Contents/MacOS/${COMPUTER_MACOS_EXECUTABLE}`;
const RE_APP_COMPANION_EXEC =
	/^(\/[^\n]+?\.app\/Contents\/MacOS\/LocalOperatorComputer)(?:\s+(.*))?$/;
// Non-`.app` executable token with zero internal whitespace.
const RE_PLAIN_COMPANION_EXEC =
	/^(?:\/(?:[^\s]*\/)?LocalOperatorComputer|LocalOperatorComputer)(?:\s+(.*))?$/;
// Reject any leading unrelated binary/flag token before `.app/Contents/MacOS/LocalOperatorComputer`
// (e.g. `/usr/bin/codesign --verify /path/...`, `/usr/bin/lldb /path/...`, `/bin/sh script /path/...`).
const RE_PRECEDING_ARG_OR_PATH = /\s[/-]/;
const RE_SYSTEM_BIN_PREFIX = /^(?:\/usr)?\/s?bin\/[^\s]+\s/;
// Escape `"` / `'` as hex so lightweight JS comment/string scanners (e.g.
// `scripts/python-bytecode-cache.test.mjs`) never misread the odd quote count
// inside this regex literal as an unterminated string literal.
const RE_CONFIG_DIR_ARG =
	/(?:^|\s)--config-dir(?:=|\s+)(?:\x22([^\x22]+)\x22|\x27([^\x27]+)\x27|(.+?))(?=\s+--|$)/;

const TRANSIENT_COMPANION_FLAG_RES: readonly RegExp[] = [
	/(?:^|\s)--lo-computer-probe(?:$|\s|=)/,
	/(?:^|\s)--render-qa-snapshots(?:$|\s|=)/,
	/(?:^|\s)--verify-pill-editing(?:$|\s|=)/,
	/(?:^|\s)--benchmark-actions(?:$|\s|=)/,
	/(?:^|\s)--qa-render-cursor(?:$|\s|=)/,
];

function expandTildePath(inputPath: string, home: string): string {
	if (inputPath === "~") return home;
	if (inputPath.startsWith("~/")) {
		return join(home, inputPath.slice(2));
	}
	return inputPath;
}

/**
 * Canonicalize a filesystem path across symlinks (e.g. macOS `/tmp` ↔ `/private/tmp`
 * and `/var` ↔ `/private/var`), even when trailing segments do not yet exist on disk.
 */
export function canonicalizePath(
	inputPath: string,
	home: string = homedir(),
): string {
	const resolved = resolve(expandTildePath(inputPath, home));
	let cursor = resolved;
	const trailing: string[] = [];
	while (!existsSync(cursor)) {
		const parent = dirname(cursor);
		if (parent === cursor) break;
		trailing.unshift(basename(cursor));
		cursor = parent;
	}
	let realBase = cursor;
	if (existsSync(cursor)) {
		try {
			realBase =
				typeof realpathSync.native === "function"
					? realpathSync.native(cursor)
					: realpathSync(cursor);
		} catch {
			try {
				realBase = realpathSync(cursor);
			} catch {
				realBase = resolve(cursor);
			}
		}
	}
	return trailing.length > 0
		? resolve(join(realBase, ...trailing))
		: resolve(realBase);
}

/** Resolve the canonical Computer config dir matching Swift's `DiscoveryStore.defaultConfigDir`. */
export function resolveComputerConfigDir(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): string {
	const raw = env.LOCAL_OPERATOR_CONFIG_DIR?.trim();
	if (raw) {
		return resolve(expandTildePath(raw, home));
	}
	return resolve(join(home, ".local-operator"));
}

function resolveOsRealHome(): string {
	try {
		const infoHome = userInfo().homedir;
		if (infoHome) return infoHome;
	} catch {
		// Fall back to os.homedir() if passwd lookup is unavailable (e.g. minimal containers).
	}
	return homedir();
}

/**
 * Parse `HOME` and `LOCAL_OPERATOR_CONFIG_DIR` from the single-line output of
 * `/bin/ps eww -p <pid> -o command=`.
 *
 * Scans `(?:^| )([A-Za-z_][A-Za-z0-9_]*)=` boundaries in the env tail right after
 * `command` so values containing spaces (e.g. `Application Support`) never corrupt
 * neighboring keys. Returns `null` when the output is empty, does not begin with
 * `command` (e.g. PID reuse), or contains no environment tail.
 */
export function parsePsEwwEnv(
	ewwStdout: string,
	command: string,
): Record<string, string> | null {
	const trimmedEww = ewwStdout.trim();
	if (!trimmedEww) return null;
	const trimmedCmd = command.trim();
	let envTail: string;
	if (trimmedCmd.length > 0) {
		if (!trimmedEww.startsWith(trimmedCmd)) {
			return null;
		}
		const remainder = trimmedEww.slice(trimmedCmd.length);
		if (!remainder || !RE_LEADING_WHITESPACE.test(remainder)) {
			return null;
		}
		envTail = remainder.trim();
	} else {
		envTail = trimmedEww;
	}
	if (!envTail) return null;

	const matches = [...envTail.matchAll(RE_PS_EWW_ENV_TOKEN)];
	if (matches.length === 0) return null;

	const parsed: Record<string, string> = {};
	for (let i = 0; i < matches.length; i += 1) {
		const match = matches[i];
		const key = match[1];
		if (key !== "HOME" && key !== "LOCAL_OPERATOR_CONFIG_DIR") {
			continue;
		}
		const valueStart = (match.index ?? 0) + match[0].length;
		const valueEnd =
			i + 1 < matches.length
				? (matches[i + 1].index ?? envTail.length)
				: envTail.length;
		parsed[key] = envTail.slice(valueStart, valueEnd);
	}
	return parsed;
}

/** Parse POSIX `ps -ww -axo pid=,comm=` output into a `pid -> comm` map. */
export function parsePsCommMap(stdout: string): Map<number, string> {
	const commMap = new Map<number, string>();
	for (const rawLine of stdout.split(RE_PS_NEWLINE)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = RE_PS_ENTRY.exec(line);
		if (!match) continue;
		const pid = Number.parseInt(match[1], 10);
		if (!Number.isInteger(pid) || pid <= 0) continue;
		commMap.set(pid, match[2].trim());
	}
	return commMap;
}

/** Parse POSIX `ps -ww -axo pid=,command=` (and optional `pid=,comm=`) output into structured entries. */
export function parsePsProcessList(
	stdout: string,
	commStdout?: string,
): ProcessListEntry[] {
	const commMap =
		typeof commStdout === "string" ? parsePsCommMap(commStdout) : null;
	const entries: ProcessListEntry[] = [];
	for (const rawLine of stdout.split(RE_PS_NEWLINE)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = RE_PS_ENTRY.exec(line);
		if (!match) continue;
		const pid = Number.parseInt(match[1], 10);
		if (!Number.isInteger(pid) || pid <= 0) continue;
		const comm = commMap?.get(pid);
		if (commMap !== null && comm === undefined) {
			// When kernel `comm` was queried, skip PIDs absent from `commMap`
			// (e.g. process exited between the two `ps` calls) instead of falling
			// back to command-only regex matching.
			continue;
		}
		entries.push(
			comm !== undefined
				? { pid, command: match[2], comm }
				: { pid, command: match[2] },
		);
	}
	return entries;
}

const PS_EXEC_TIMEOUT_MS = 3_000;

function defaultListPosixProcesses(
	platform: string = process.platform,
	run?: ExecRunner,
): ProcessListEntry[] {
	const runner: ExecRunner =
		run ??
		((command, args) => defaultExecRunner(command, args, PS_EXEC_TIMEOUT_MS));
	const cmdRes = runner("/bin/ps", ["-ww", "-axo", "pid=,command="]);
	if (cmdRes.status !== 0 || !cmdRes.stdout) {
		return [];
	}
	let commStdout: string | undefined;
	if (platform === "darwin") {
		const commRes = runner("/bin/ps", ["-ww", "-axo", "pid=,comm="]);
		// Fail closed on darwin when kernel `comm` cannot be read rather than
		// falling back to command-only regex matching.
		if (commRes.status !== 0 || !commRes.stdout) {
			return [];
		}
		commStdout = commRes.stdout;
	}
	return parsePsProcessList(cmdRes.stdout, commStdout);
}

function queryDarwinProcessEnv(
	pid: number,
	command: string,
	run?: ExecRunner,
): Record<string, string> | null {
	const runner: ExecRunner =
		run ??
		((command, args) => defaultExecRunner(command, args, PS_EXEC_TIMEOUT_MS));
	const res = runner("/bin/ps", ["eww", "-p", String(pid), "-o", "command="]);
	if (res.status !== 0 || !res.stdout) {
		return null;
	}
	return parsePsEwwEnv(res.stdout, command);
}

interface ParsedCompanionCommand {
	explicitConfigDir: string | null;
	effectiveConfigDir: string;
}

/**
 * Fallback command-only executable extractor (when kernel `comm` is absent in
 * synthetic unit tests or non-darwin listings). Rejects any leading unrelated
 * executable (e.g. `codesign`, `lldb`, `sh`, `cp`, `file`) and matches `.app`
 * bundle paths non-greedily so `--config-dir .../LocalOperatorComputer` is
 * never swallowed into the executable path.
 */
function extractCompanionArgsFromCommandOnly(trimmed: string): string | null {
	const appMatch = RE_APP_COMPANION_EXEC.exec(trimmed);
	if (appMatch) {
		const execPath = appMatch[1];
		const beforeApp = execPath.slice(
			0,
			execPath.length - APP_COMPANION_SUFFIX.length,
		);
		if (
			execPath.includes('"') ||
			execPath.includes("'") ||
			RE_PRECEDING_ARG_OR_PATH.test(beforeApp) ||
			RE_SYSTEM_BIN_PREFIX.test(beforeApp)
		) {
			return null;
		}
		return appMatch[2] ?? "";
	}
	const plainMatch = RE_PLAIN_COMPANION_EXEC.exec(trimmed);
	if (plainMatch) {
		return plainMatch[1] ?? "";
	}
	return null;
}

/**
 * Parses a POSIX process command line if and only if it runs a persistent
 * `LocalOperatorComputer` companion (excluding transient probe/QA/benchmark flags
 * and unrelated processes that happen to mention `LocalOperatorComputer`).
 */
function parsePersistentCompanionCommand(
	command: string,
	options: { defaultConfigDir: string; home: string; comm?: string },
): ParsedCompanionCommand | null {
	const trimmed = command.trim();
	let argsPart: string;
	if (typeof options.comm === "string") {
		const trimmedComm = options.comm.trim();
		if (!trimmedComm || basename(trimmedComm) !== COMPUTER_MACOS_EXECUTABLE) {
			return null;
		}
		if (trimmed === trimmedComm) {
			argsPart = "";
		} else if (
			trimmed.startsWith(trimmedComm) &&
			RE_LEADING_WHITESPACE.test(trimmed.slice(trimmedComm.length))
		) {
			argsPart = trimmed.slice(trimmedComm.length).trim();
		} else {
			// Symlinked or relative argv[0] mismatching kernel `comm`: still require a
			// strict companion prefix match and never regex-search the argument tail.
			const extracted = extractCompanionArgsFromCommandOnly(trimmed);
			if (extracted === null) return null;
			argsPart = extracted;
		}
	} else {
		const extracted = extractCompanionArgsFromCommandOnly(trimmed);
		if (extracted === null) return null;
		argsPart = extracted;
	}

	for (const flagRe of TRANSIENT_COMPANION_FLAG_RES) {
		if (flagRe.test(argsPart)) {
			return null;
		}
	}

	let explicitConfigDir: string | null = null;
	const cfgMatch = RE_CONFIG_DIR_ARG.exec(argsPart);
	if (cfgMatch) {
		const rawDir = (cfgMatch[1] ?? cfgMatch[2] ?? cfgMatch[3] ?? "").trim();
		if (rawDir && !rawDir.startsWith("--")) {
			explicitConfigDir = canonicalizePath(rawDir, options.home);
		}
	}
	return {
		explicitConfigDir,
		effectiveConfigDir: explicitConfigDir ?? options.defaultConfigDir,
	};
}

export interface FindStaleCompanionOptions {
	configDir: string;
	defaultConfigDir?: string;
	home?: string;
	selfPid?: number;
	hostRecord?: HostDiscoveryRecord | null;
	platform?: string;
	run?: ExecRunner;
	psOutput?: string;
	commOutput?: string;
	listProcesses?: () => ProcessListEntry[];
	resolveProcessEnv?: (
		pid: number,
		command: string,
	) => Record<string, string> | null;
}

/**
 * Returns PIDs of stale persistent `LocalOperatorComputer` companions bound to THIS exact
 * `configDir` (never touches companions bound to any other `--config-dir`, transient probe/QA
 * runs, `selfPid`, or unrelated processes).
 */
export function findStaleCompanionPidsForConfigDir(
	options: FindStaleCompanionOptions,
): number[] {
	const platform = options.platform ?? process.platform;
	if (platform === "win32") return [];
	const home = options.home ?? homedir();
	const selfPid = options.selfPid ?? process.pid;
	const targetConfigDir = canonicalizePath(options.configDir, home);
	const defaultConfigDir = canonicalizePath(
		options.defaultConfigDir ?? join(home, ".local-operator"),
		home,
	);
	// Always compare against the real OS user's home (via passwd, not overridden `options.home`
	// or `process.env.HOME`) so an isolated scratch `home` can never mistakenly match a live
	// host daemon launched without `--config-dir`.
	const osRealHome = resolveOsRealHome();
	const osDefaultConfigDir = canonicalizePath(
		join(osRealHome, ".local-operator"),
		osRealHome,
	);
	const hasSyntheticProcessSource =
		Boolean(options.listProcesses) || typeof options.psOutput === "string";
	const commMap =
		typeof options.commOutput === "string"
			? parsePsCommMap(options.commOutput)
			: null;
	let processes: ProcessListEntry[];
	if (options.listProcesses) {
		processes = options.listProcesses();
	} else if (typeof options.psOutput === "string") {
		processes = parsePsProcessList(options.psOutput, options.commOutput);
	} else {
		processes = defaultListPosixProcesses(platform, options.run);
	}
	const matched = new Set<number>();

	for (const entry of processes) {
		if (
			!Number.isInteger(entry.pid) ||
			entry.pid <= 0 ||
			entry.pid === selfPid
		) {
			continue;
		}
		const effectiveComm = entry.comm ?? commMap?.get(entry.pid);
		const parsed = parsePersistentCompanionCommand(entry.command, {
			defaultConfigDir,
			home,
			comm: effectiveComm,
		});
		if (!parsed) continue;

		// Explicit `--config-dir <dir>` on argv unambiguously binds the companion.
		if (parsed.explicitConfigDir !== null) {
			if (parsed.explicitConfigDir === targetConfigDir) {
				matched.add(entry.pid);
			}
			continue;
		}

		// Handle env-configured companions (`LOCAL_OPERATOR_CONFIG_DIR=<target>`) that omitted
		// `--config-dir` on argv but explicitly published `host.json` inside `targetConfigDir`.
		if (options.hostRecord && entry.pid === options.hostRecord.pid) {
			matched.add(entry.pid);
			continue;
		}

		// Omitted `--config-dir` and not recorded in `targetConfigDir`'s `host.json`:
		// on darwin, inspect the candidate's actual env (`HOME` / `LOCAL_OPERATOR_CONFIG_DIR`)
		// so an isolated `home` can never signal a live host `--daemon` running under the
		// real OS user's `~/.local-operator`.
		if (platform === "darwin") {
			let candEnv: Record<string, string> | null = null;
			if (entry.env !== undefined) {
				candEnv = entry.env;
			} else if (options.resolveProcessEnv) {
				candEnv = options.resolveProcessEnv(entry.pid, entry.command);
			} else if (!hasSyntheticProcessSource || options.run) {
				candEnv = queryDarwinProcessEnv(entry.pid, entry.command, options.run);
			}

			if (candEnv !== null) {
				const candConfigEnv = candEnv.LOCAL_OPERATOR_CONFIG_DIR?.trim();
				const candHome = candEnv.HOME?.trim() || osRealHome;
				const candEffectiveConfigDir = candConfigEnv
					? canonicalizePath(candConfigEnv, candHome)
					: canonicalizePath(join(candHome, ".local-operator"), candHome);
				if (candEffectiveConfigDir === targetConfigDir) {
					matched.add(entry.pid);
				}
				continue;
			}

			// Candidate env could not be read: fail closed unless targeting the real OS user's
			// default `~/.local-operator`.
			if (
				targetConfigDir === osDefaultConfigDir &&
				parsed.effectiveConfigDir === targetConfigDir
			) {
				matched.add(entry.pid);
			}
			continue;
		}

		if (parsed.effectiveConfigDir === targetConfigDir) {
			matched.add(entry.pid);
		}
	}

	return [...matched].sort((a, b) => a - b);
}

export interface TerminateStaleCompanionsOptions
	extends FindStaleCompanionOptions {
	appVersion?: string;
	bundleWillUpdate?: boolean;
	fetchImpl?: typeof fetch;
	killProcess?: (pid: number, signal: NodeJS.Signals) => void;
	isAlive?: (pid: number) => boolean;
	sleepMs?: (ms: number) => Promise<void>;
	termWaitMs?: number;
	killWaitMs?: number;
	log?: { info: (msg: string) => void; warn: (msg: string) => void };
}

/**
 * Terminates stale same-`configDir` `LocalOperatorComputer` processes cleanly (`SIGTERM`,
 * waiting up to `termWaitMs`, then `SIGKILL` fallback) BEFORE staging replaces the `.app`
 * bundle on disk or LaunchServices spawns a fresh `--managed` companion.
 *
 * Preserves an active external (`session_id !== "desktop-ui"`) `agent_tool` lease holder
 * when running the same version and the `.app` bundle does not need restaging.
 */
export async function terminateStaleCompanionsForConfigDir(
	options: TerminateStaleCompanionsOptions,
): Promise<{ terminatedPids: number[]; skippedLeasePids: number[] }> {
	const candidates = findStaleCompanionPidsForConfigDir({
		configDir: options.configDir,
		defaultConfigDir: options.defaultConfigDir,
		home: options.home,
		selfPid: options.selfPid,
		hostRecord: options.hostRecord,
		platform: options.platform,
		run: options.run,
		psOutput: options.psOutput,
		commOutput: options.commOutput,
		listProcesses: options.listProcesses,
		resolveProcessEnv: options.resolveProcessEnv,
	});
	if (candidates.length === 0) {
		return { terminatedPids: [], skippedLeasePids: [] };
	}

	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const killProcess =
		options.killProcess ??
		((pid: number, signal: NodeJS.Signals) => {
			process.kill(pid, signal);
		});
	const isAlive = options.isAlive ?? isProcessAlive;
	const sleepMs =
		options.sleepMs ??
		((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const termWaitMs = options.termWaitMs ?? 1_500;
	const killWaitMs = options.killWaitMs ?? 300;
	const skippedLeasePids: number[] = [];
	const toTerminate: number[] = [];

	for (const pid of candidates) {
		if (
			options.hostRecord &&
			pid === options.hostRecord.pid &&
			!options.bundleWillUpdate &&
			options.appVersion &&
			options.hostRecord.app_version === options.appVersion
		) {
			let externalLeaseSessionId: string | null = null;
			try {
				const res = await fetchImpl(
					`http://127.0.0.1:${options.hostRecord.port}/status`,
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							[HEADER_SESSION_KEY]: options.hostRecord.session_key,
							[HEADER_INSTANCE_ID]: options.hostRecord.instance_id,
						},
						body: JSON.stringify({
							proto: COMPUTER_PROTO_VERSION,
							request_id: randomUUID(),
							invocation_source: "direct_ui",
							session_id: "desktop-ui",
							turn_id: null,
							worker_id: null,
							lease_id: null,
							params: {},
						}),
						signal: AbortSignal.timeout(1_000),
					},
				);
				if (res.ok) {
					const body = (await res.json()) as {
						ok?: boolean;
						result?: {
							active_lease?: { session_id?: string | null } | null;
						} | null;
					};
					const sid =
						body?.ok === true ? body.result?.active_lease?.session_id : null;
					if (
						typeof sid === "string" &&
						sid.length > 0 &&
						sid !== "desktop-ui"
					) {
						externalLeaseSessionId = sid;
					}
				}
			} catch {
				// Unreachable status means stale companion — proceed with cleanup.
			}
			if (externalLeaseSessionId) {
				options.log?.warn(
					`[computer] skipping displacement of same-version companion pid=${pid} holding external lease ${externalLeaseSessionId}`,
				);
				skippedLeasePids.push(pid);
				continue;
			}
		}
		toTerminate.push(pid);
	}

	if (toTerminate.length === 0) {
		return { terminatedPids: [], skippedLeasePids };
	}

	for (const pid of toTerminate) {
		try {
			killProcess(pid, "SIGTERM");
		} catch {
			// Process may have already exited.
		}
	}

	const termDeadline = Date.now() + termWaitMs;
	let remaining = toTerminate.filter((pid) => isAlive(pid));
	while (remaining.length > 0 && Date.now() < termDeadline) {
		await sleepMs(50);
		remaining = remaining.filter((pid) => isAlive(pid));
	}

	if (remaining.length > 0) {
		for (const pid of remaining) {
			try {
				killProcess(pid, "SIGKILL");
			} catch {
				// Already exited.
			}
		}
		const killDeadline = Date.now() + killWaitMs;
		while (remaining.some((pid) => isAlive(pid)) && Date.now() < killDeadline) {
			await sleepMs(25);
		}
	}

	options.log?.info(
		`[computer] terminated stale same-configDir companion pid(s): ${toTerminate.join(", ")}`,
	);
	return { terminatedPids: toTerminate, skippedLeasePids };
}

/** Check whether `stageMacosCompanion` will replace the staged `.app` bundle on disk. */
export function willMacosCompanionRestage(options: {
	bundledAppPath: string;
	appVersion: string;
	home?: string;
	run?: ExecRunner;
	requireSignature?: boolean;
}): boolean {
	const home = options.home ?? homedir();
	const run = options.run ?? defaultExecRunner;
	const requireSignature = options.requireSignature ?? true;
	if (!existsSync(options.bundledAppPath)) return false;

	let srcSig: ReturnType<typeof verifyMacosBundleSignature> | null = null;
	if (requireSignature) {
		srcSig = verifyMacosBundleSignature(options.bundledAppPath, run);
		// Invalid source signature causes `stageMacosCompanion` to throw before
		// touching disk — never treat it as a restage that kills a live companion.
		if (!srcSig.ok) return false;
	}

	const root = macosStagingRoot(home);
	const destApp = join(root, COMPUTER_MACOS_APP_NAME);
	const receiptPath = join(root, "receipt.json");
	const execRel = join("Contents", "MacOS", COMPUTER_MACOS_EXECUTABLE);
	if (!existsSync(destApp) || !existsSync(receiptPath)) return true;
	if (!existsSync(join(destApp, execRel))) return true;
	try {
		const receipt = JSON.parse(
			readFileSync(receiptPath, "utf8"),
		) as StagedReceipt;
		if (receipt.version !== options.appVersion) return true;
		if (!requireSignature || !srcSig) return false;
		if (srcSig.cdhash !== null && receipt.cdhash !== srcSig.cdhash) return true;
		const stagedSig = verifyMacosBundleSignature(destApp, run);
		return (
			!stagedSig.ok ||
			(srcSig.cdhash !== null && stagedSig.cdhash !== srcSig.cdhash)
		);
	} catch {
		return true;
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

// Shared synchronous execFileSync runner for native macOS system utilities
// (`/usr/bin/codesign` at 30s default; `/bin/ps` at 3s via `PS_EXEC_TIMEOUT_MS`).
function defaultExecRunner(
	command: string,
	args: string[],
	timeoutMs = 30_000,
): { status: number | null; stdout: string; stderr: string } {
	try {
		const stdout = execFileSync(command, args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: timeoutMs,
			maxBuffer: 8 * 1024 * 1024,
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

/** Stable per-user staging root shared by the native companions. */
export function computerStagingRoot(home: string = homedir()): string {
	return join(home, ".local", "share", "lop", "computer");
}

/** Stable user-local macOS staging directory so TCC grants survive outer app updates. */
export function macosStagingRoot(home: string = homedir()): string {
	return computerStagingRoot(home);
}

export function macosStagedAppPath(home: string = homedir()): string {
	return join(macosStagingRoot(home), COMPUTER_MACOS_APP_NAME);
}

/**
 * Per-user staged Linux companion path; identical to Python's
 * `default_staged_companion_path()` on Linux so both sides agree.
 */
export function linuxStagedBinaryPath(home: string = homedir()): string {
	return join(computerStagingRoot(home), COMPUTER_RUST_BINARY_UNIX);
}

/** Receipt for the staged Linux binary: what was copied, its digest, and for which app version. */
export interface LinuxStagedReceipt {
	version: string;
	sha256: string;
	size: number;
	stagedAt: number;
	sourcePath: string;
}

/**
 * Stage the bundled Linux companion binary into the stable per-user path
 * `~/.local/share/lop/computer/local-operator-computer`.
 *
 * WHY: the host used to run the binary straight from the Electron resources
 * directory (`stagedPath = bundledPath`) at a version-specific path, while the
 * Python CLI verifies and launches the per-user staged path. The two then
 * disagreed on whether a companion exists and what version it is. A 0755 copy
 * with an atomic rename keeps both on the same binary, as macOS staging does
 * for its signed `.app`. Re-copies when the app version, source digest or
 * executable bit differs from the receipt.
 */
export function stageLinuxCompanion(options: {
	bundledPath: string;
	appVersion: string;
	home?: string;
}): { stagedPath: string; updated: boolean } {
	const home = options.home ?? homedir();
	if (!existsSync(options.bundledPath)) {
		throw new Error(
			`Bundled Linux companion not found at ${options.bundledPath}`,
		);
	}
	const source = statSync(options.bundledPath);
	const sourceSha256 = createHash("sha256")
		.update(readFileSync(options.bundledPath))
		.digest("hex");
	const root = computerStagingRoot(home);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const dest = linuxStagedBinaryPath(home);
	const receiptPath = join(root, "receipt-linux.json");

	if (existsSync(dest)) {
		try {
			const receipt = JSON.parse(
				readFileSync(receiptPath, "utf8"),
			) as LinuxStagedReceipt;
			const staged = statSync(dest);
			if (
				receipt.version === options.appVersion &&
				receipt.sha256 === sourceSha256 &&
				staged.size === source.size &&
				(staged.mode & 0o111) !== 0
			) {
				return { stagedPath: dest, updated: false };
			}
		} catch {
			// Missing/invalid receipt or unreadable staged file: restage below.
		}
	}

	const tmp = join(root, `.staging-linux-${process.pid}-${randomUUID()}`);
	try {
		copyFileSync(options.bundledPath, tmp);
		chmodSync(tmp, 0o755);
		// Same directory, same filesystem: rename atomically replaces any old copy.
		renameSync(tmp, dest);
	} finally {
		if (existsSync(tmp)) rmSync(tmp, { force: true });
	}

	const receipt: LinuxStagedReceipt = {
		version: options.appVersion,
		sha256: sourceSha256,
		size: source.size,
		stagedAt: Date.now(),
		sourcePath: options.bundledPath,
	};
	const tmpReceipt = join(root, `.receipt-linux-${process.pid}.tmp`);
	writeFileSync(tmpReceipt, JSON.stringify(receipt, null, 2), { mode: 0o600 });
	renameSync(tmpReceipt, receiptPath);
	return { stagedPath: dest, updated: true };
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
	home: string = homedir(),
	nowUnixS: number = Date.now() / 1000,
): HostDiscoveryRecord | null {
	const hostPath = join(
		resolveComputerConfigDir(env, home),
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
	"live_unavailable",
	"voice_lock_not_configured",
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
	/** Optional process list / env / signal hooks for stale companion cleanup tests. */
	listProcesses?: () => ProcessListEntry[];
	resolveProcessEnv?: (
		pid: number,
		command: string,
	) => Record<string, string> | null;
	killProcess?: (pid: number, signal: NodeJS.Signals) => void;
	isProcessAliveImpl?: (pid: number) => boolean;
	/** Optional WebSocket factory override for Stage B live bridge tests (defaults to native WebSocket). */
	createWebSocket?: VoiceLockLiveWebSocketFactory;
	/** Optional drain timeout after `session.flush` on continuous-listening stop (default 1200 ms). */
	liveFlushDrainMs?: number;
	/** Optional override for installed macOS `.app` discovery directories (used in tests). */
	installedAppDirs?: string[];
	/** Optional override for the 180 ms quiet `"Thinking…"`/`"Updating…"` fallback timer (used in tests). */
	thinkingFallbackDelayMs?: number;
	/** Optional override for the 10 s `verifying` live-cue recovery watchdog (used in tests). */
	voiceVerifyingWatchdogMs?: number;
	/** Optional timer scheduler for the `verifying` watchdog (defaults to global `setTimeout`/`clearTimeout`; injected in tests so long-envelope checks do not sleep real wall clock). */
	voiceWatchdogScheduler?: {
		setTimeout: typeof setTimeout;
		clearTimeout: typeof clearTimeout;
	};
	/** Optional override for the press probe budget (used in tests). */
	voiceLiveProbePressBudgetMs?: number;
	/** Optional override for the 120 s assistant reply timeout (used in tests). */
	assistantReplyTimeoutMs?: number;
	/** Optional override for bounded session ensure retry backoffs (used in tests). */
	sessionRetryDelaysMs?: readonly number[];
	/** Optional override for unexpected-crash auto-recovery backoff delays (used in tests; default [500, 1500, 3000]). */
	crashRecoveryBackoffMs?: readonly number[];
	/** Optional override for the unexpected-crash auto-recovery sliding window in ms (used in tests; default 60000). */
	crashRecoveryWindowMs?: number;
	/** Optional override for the 15 s companion health monitor cadence (used in tests). */
	healthMonitorIntervalMs?: number;
	/** Optional override for resident session lease TTL in seconds (default 90 s). */
	residentLeaseTtlS?: number;
	/** Optional clock override for deterministic TTL/backoff tests (defaults to `Date.now`). */
	now?: () => number;
	/** Optional predicate reporting whether desktop voice output is currently enabled (V8). */
	isVoiceOutputEnabled?: () => boolean;
	/** Optional server-verified voice speech hook (`voice.text` -> `qwenVoice.speak`, V8). */
	onSpeakMessage?: (
		sessionId: string,
		messageId: string,
		signal: AbortSignal,
	) => Promise<void> | void;
}

type LiveStage =
	| LiveTurnStage
	| "start"
	| "ready"
	| "first_audio"
	| "first_gap"
	| "input_failed"
	| "reconnecting"
	| "replay"
	| "speech"
	| "verifying"
	| "filtered"
	| "refused"
	| "admitted"
	| "mute"
	| "stop"
	| "hide"
	| "closed"
	| "fallback"
	| "failed_closed";

type LiveFilteredReason = "filtered_bystander" | "insufficient_audio";

/** Only local clocks, ordinals, fixed stage/reason labels and public numeric
 * counters, never payloads, voice identifiers or speaker metadata. Derive the
 * same join key locally from an existing dedicated Computer session, not the
 * mutable work session. */
function liveTrace(
	sessionId: string,
	stream: number,
	start: number,
	log: (line: string) => void,
) {
	const computer = createHash("sha256").update(sessionId).digest("hex");
	type Attempt = {
		attempt: number;
		since: number;
		episode?: number;
		segment?: number;
	};
	let seq = 0;
	let current: Attempt | undefined;
	const counter = (n?: number | null) =>
		n != null && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
	const record = (
		stage: LiveStage,
		item?: Attempt,
		reason?: LiveFilteredReason,
	) => {
		const now = performance.now();
		const row = {
			computer,
			stream,
			stage,
			reason,
			elapsed_ms: Math.round(now - start),
			attempt: item?.attempt,
			attempt_ms: item ? Math.round(now - item.since) : undefined,
			episode_id: item?.episode,
			segment_seq: item?.segment,
		};
		try {
			log(`[computer] voice_flow ${JSON.stringify(row)}`);
		} catch {
			// Diagnostic I/O must never prevent admission, cancellation, or teardown.
		}
	};
	const utterance = (episodeId?: number | null) => {
		const episode = counter(episodeId);
		if (
			!current ||
			(episode !== undefined &&
				current.episode !== undefined &&
				episode !== current.episode)
		) {
			current = { attempt: ++seq, since: performance.now() };
		}
		current.episode ??= episode;
		return current;
	};
	return {
		record,
		status: (stage: "speech" | "verifying", episode?: number | null) =>
			record(stage, utterance(episode)),
		// Don't attribute an unrelated filter to the numbered check still in
		// flight or split that check across two attempt IDs.
		passiveFilter: (reason: LiveFilteredReason, episode?: number | null) =>
			record(
				"filtered",
				{ attempt: ++seq, since: performance.now(), episode: counter(episode) },
				reason,
			),
		finish: (
			stage: "filtered" | "refused" | "admitted",
			episode?: number | null,
			segment?: number,
			reason?: LiveFilteredReason,
		) => {
			// A dispatched turn can outlive this capture and overlap later utterances.
			const item = utterance(episode);
			item.segment = counter(segment);
			current = undefined;
			record(stage, item, reason);
			return (next: LiveTurnStage) => record(next, item);
		},
		/**
		 * Continues the dropped in-flight utterance's attempt on a replay: the
		 * `replay` row and every row of the replayed turn carry that utterance's
		 * `attempt`/`attempt_ms`/`episode_id`, so diagnosis can join them to the
		 * fallback that dropped it. Returns the turn's stage recorder.
		 */
		replay: () => {
			const item = current;
			record("replay", item);
			return (next: LiveTurnStage) => record(next, item);
		},
		end: (stage: LiveStage) => record(stage, current),
	};
}

/**
 * One answer to `GET /v1/desktop/voice`. `liveSupported === null` with `failure === null`
 * and `routeAbsent === false` means the daemon answered but did not report
 * `voice_lock_live_supported`; with a `failure` token the request itself never produced a
 * verdict (`aborted`, `http_<status>`, `timeout`, `network`) and says nothing about the
 * daemon's live capability. With `routeAbsent` the daemon answered 404/405: the desktop
 * voice route is not mounted right now (most often a restart before its routes bind),
 * which is likewise not a verdict on live support — but a press cannot start a live
 * session against a missing route.
 */
interface VoiceLiveProbeOutcome {
	liveSupported: boolean | null;
	activeSlotSessionId: string | null;
	failure: string | null;
	routeAbsent: boolean;
}

interface VoiceOwner {
	trace?: ReturnType<typeof liveTrace>;
	/** Survives bridge EOF until its backend disable settles. */
	slotEpoch?: number;
	/** A failed input can race the Stage A retry's non-abortable enable. */
	slotRetry?: Promise<number | null>;
	/** Whether to force voiceprint verification on Stage A (always false under fail-open). */
	requireVoiceprint?: boolean;
	/** Set when this press fell open from live Voice Lock to Stage A continuous listening. */
	stageAFallback?: boolean;
	id: ComputerVoiceCaptureId;
	controller: AbortController;
}

interface CachedHostDiscovery {
	record: HostDiscoveryRecord;
	hostPath: string;
	mtimeNs: bigint;
	ctimeNs: bigint;
	ino: bigint;
	size: bigint;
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
	private readonly execRunner: ExecRunner;
	private readonly hasCustomExecRunner: boolean;
	private readonly spawnImpl?: typeof spawn;
	private readonly fetchImpl: typeof fetch;
	private readonly listProcesses?: () => ProcessListEntry[];
	private readonly resolveProcessEnv?: (
		pid: number,
		command: string,
	) => Record<string, string> | null;
	private readonly killProcess?: (pid: number, signal: NodeJS.Signals) => void;
	private readonly isProcessAliveImpl?: (pid: number) => boolean;
	private readonly createWebSocket?: VoiceLockLiveWebSocketFactory;
	private readonly liveFlushDrainMs?: number;
	private readonly installedAppDirs?: string[];
	private readonly healthMonitorIntervalMs: number;
	private readonly residentLeaseTtlS: number;
	private readonly isVoiceOutputEnabled?: () => boolean;
	private readonly onSpeakMessage?: ComputerHostManagerOptions["onSpeakMessage"];
	private readonly pendingSpeech = new Map<AbortController, string>();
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
	private started = false;
	private stopping = false;
	private healthTimer: ReturnType<typeof setInterval> | null = null;
	private healthTickCount = 0;
	private pidWatchTimer: ReturnType<typeof setInterval> | null = null;
	private directPollTimer: ReturnType<typeof setTimeout> | null = null;
	private directPollImmediate: ReturnType<typeof setImmediate> | null = null;
	private directPollAbortController: AbortController | null = null;
	private directPollRunning = false;
	private cachedDiscovery: CachedHostDiscovery | null = null;
	private consecutiveFastEmptyPolls = 0;
	private legacyDirectEventsNoWaitMs = false;
	private legacyDirectEventsInstanceId: string | null = null;
	private lastDirectPollDelayMs = DIRECT_POLL_REARM_MS;
	private lastVoicePrewarmAtMs = 0;
	private lastDesktopPrewarmAtMs = 0;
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
	private liveTraceSequence = 0;
	/** Active companion voice lease (`ownedBackendSlot` tracks whether THIS manager enabled `/v1/desktop/voice`). */
	private companionVoiceLease: {
		epoch: number;
		sessionId: string;
		ownedBackendSlot: boolean;
		relay?: BackendRelay | null;
	} | null = null;
	/** Serializes `/v1/desktop/voice` enable/disable HTTP mutations so a delayed disable never clobbers a newer enable. */
	private voiceSlotChain: Promise<void> = Promise.resolve();
	// onClosed can detach the lease before the initiating mute/stop resumes.
	// Join that exact disable, never a later press's slot queue.
	private readonly voiceSlotReleases = new Map<number, Promise<void>>();
	private voiceLockLiveBridge: VoiceLockLiveBridge | null = null;
	private voiceLockLiveCue: VoiceLockLiveStatusCue | null = null;
	private voiceMuted = false;
	private sessionRetryDelaysMs: readonly number[] | undefined;
	private voiceLockLiveMode:
		| "idle"
		| "live"
		| "stage_a_fallback"
		| "failed_closed"
		| "reconnecting" = "idle";
	/** Last `voice_lock_live_supported` reading from `GET /v1/desktop/voice`. */
	private voiceLiveSupported = false;
	private voiceLiveProbeNextAllowedAtMs = 0;
	private voiceLiveProbeEpoch = 0;
	private voiceLiveProbeInFlight: Promise<void> | null = null;
	private voiceLiveDarkUntilMs = 0;
	private readonly now: () => number;
	/** What the companion was last told on `/direct/events`; `null` before the first poll. */
	private declaredHostVoiceRouting: boolean | null = null;
	/** Last live cue relayed to the HUD, so a repeat costs no request. */
	private lastRelayedLiveCue: string | null = null;
	/** Last time a self-dismissing live outcome note (`refused`) was posted. */
	private voiceOutcomeNoteAtMs = 0;
	private readonly voiceVerifyingWatchdogMs: number;
	private readonly voiceWatchdogScheduler: {
		setTimeout: typeof setTimeout;
		clearTimeout: typeof clearTimeout;
	};
	private readonly voiceLiveProbePressBudgetMs: number;
	private voiceVerifyingWatchdogTimer: ReturnType<typeof setTimeout> | null =
		null;
	private voiceVerifyingWatchdogBindingId: string | null = null;
	/** Serializes `/voice/cue` posts: two cues 100 ms apart must land in order. */
	private liveCueChain: Promise<unknown> = Promise.resolve();
	private lastDirectEventSeq = 0;
	private ackedDirectEventSeq = 0;
	private readonly leaseManager: ComputerSessionLeaseManager;
	private readonly sessionStream: ComputerSessionStreamManager;
	private readonly turnDispatcher: ComputerTurnDispatcher;
	private restartInFlight: Promise<ComputerRestartResponse> | null = null;
	private startInFlight: Promise<boolean> | null = null;
	private lastStartDeferredForExternalLease = false;
	private readonly crashRecoveryBackoffMs: readonly number[];
	private readonly crashRecoveryWindowMs: number;
	private crashRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
	private crashRecoveryTimestampsMs: number[] = [];
	private crashRecoveryInFlight = false;
	private crashRecoveryChildExited = false;
	private lifecycleEpoch = 0;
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
		this.now = options.now ?? Date.now;
		this.log = options.log ?? {
			info: () => {},
			warn: () => {},
			error: () => {},
		};
		this.onStatusChange = options.onStatusChange;
		this.onShortcutChange = options.onShortcutChange;
		this.execRunner = options.execRunner ?? defaultExecRunner;
		this.hasCustomExecRunner = options.execRunner !== undefined;
		this.spawnImpl = options.spawnImpl;
		this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
		this.listProcesses = options.listProcesses;
		this.resolveProcessEnv = options.resolveProcessEnv;
		this.killProcess = options.killProcess;
		this.isProcessAliveImpl = options.isProcessAliveImpl;
		this.createWebSocket = options.createWebSocket;
		this.liveFlushDrainMs = options.liveFlushDrainMs;
		this.voiceVerifyingWatchdogMs =
			options.voiceVerifyingWatchdogMs ?? VOICE_VERIFYING_WATCHDOG_MS;
		this.voiceWatchdogScheduler = options.voiceWatchdogScheduler ?? {
			setTimeout: globalThis.setTimeout.bind(globalThis),
			clearTimeout: globalThis.clearTimeout.bind(globalThis),
		};
		this.voiceLiveProbePressBudgetMs =
			options.voiceLiveProbePressBudgetMs ?? VOICE_LIVE_PROBE_PRESS_BUDGET_MS;
		this.installedAppDirs = options.installedAppDirs;
		this.healthMonitorIntervalMs = options.healthMonitorIntervalMs ?? 15_000;
		this.residentLeaseTtlS =
			options.residentLeaseTtlS ?? DEFAULT_RESIDENT_LEASE_TTL_S;
		this.isVoiceOutputEnabled = options.isVoiceOutputEnabled;
		this.onSpeakMessage = options.onSpeakMessage;

		this.controlKey = randomBytes(32).toString("hex");
		// U1 explicit opt-in invariant: fresh state defaults to enabled=false and NEVER
		// auto-claims alt+space/ctrl+space until the user explicitly enables and saves it.
		const persisted = readPersistedShortcut(this.env, this.home);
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

		this.sessionRetryDelaysMs = options.sessionRetryDelaysMs;
		this.crashRecoveryBackoffMs =
			options.crashRecoveryBackoffMs ?? CRASH_RECOVERY_BACKOFF_MS;
		this.crashRecoveryWindowMs =
			options.crashRecoveryWindowMs ?? CRASH_RECOVERY_WINDOW_MS;
		this.sessionStream = new ComputerSessionStreamManager({
			getFetch: () => this.fetchImpl,
			onSessionDeleted: (lease) => {
				void this.leaseManager
					.revokeMatchingLease(lease.rootKey, lease.revision, lease.sessionId)
					.catch(() => {});
			},
			log: this.log,
			...(options.assistantReplyTimeoutMs !== undefined
				? { assistantReplyTimeoutMs: options.assistantReplyTimeoutMs }
				: {}),
		});

		this.leaseManager = new ComputerSessionLeaseManager({
			getBackendRelay: () => this.getBackendRelay?.() ?? null,
			getActiveSessionId: () => this.getActiveSessionId?.() ?? null,
			getFetch: () => this.fetchImpl,
			isStreamConnectedForLease: (lease) =>
				this.sessionStream.isConnectedForLease(lease),
			onLeaseVerified: (lease) => {
				this.sessionStream.attachLease(lease);
			},
			onLeaseRevoked: async (lease) => {
				this.sessionStream.detachIfMatching(lease.key);
				this.turnDispatcher.abortTasksForSession(lease.sessionId);
				if (this.companionVoiceLease?.sessionId === lease.sessionId) {
					await this.releaseOwnedVoiceSlot(
						this.companionVoiceLease.epoch,
						lease.relay,
					);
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
					this.clearVoiceLockLiveCue();
				}
			},
			retryDelaysMs: options.sessionRetryDelaysMs,
		});

		this.turnDispatcher = new ComputerTurnDispatcher({
			leaseManager: this.leaseManager,
			streamManager: this.sessionStream,
			getFetch: () => this.fetchImpl,
			getBackendRelay: () => this.getBackendRelay?.() ?? null,
			getVoiceOwner: () => this.voiceOwner,
			displayHud: (
				bindingId,
				messageId,
				text,
				requestId,
				state,
				owner,
				displayOpts,
			) =>
				this.displayHud(
					bindingId,
					messageId,
					text,
					requestId,
					state,
					owner,
					displayOpts,
				),
			postVoiceCue: (bindingId, cue, extra) =>
				this.postVoiceCue(bindingId, cue, extra),
			// The reply-timeout retry note reuses the daemon's self-dismissing
			// `POST /voice/cue(refused)` path (generic copy, throttled in one place).
			noteVoiceOutcome: (bindingId, code) =>
				this.postVoiceOutcomeNote(bindingId, code, { throttle: false }),
			ackDirectEvent: (requestId, accepted, error, partialTranscript) =>
				this.ackDirectEvent(requestId, accepted, error, partialTranscript),
			relayVoiceUtterance: (req, signal, pinnedRelay, owner, nativeAckId) =>
				this.relayVoiceUtterance(req, signal, pinnedRelay, owner, nativeAckId),
			handleVoiceLockRefusal: (
				bindingId,
				requestId,
				ackId,
				relayRes,
				task,
				owner,
			) =>
				this.handleStageAVoiceLockRefusal(
					bindingId,
					requestId,
					ackId,
					relayRes,
					task,
					owner,
				),
			recordVoiceUtteranceMetrics: (event, receivedAtMs) => {
				const queueToHostMs =
					typeof event.timestamp === "number" &&
					Number.isFinite(event.timestamp)
						? Math.max(
								0,
								Math.round((receivedAtMs - event.timestamp * 1000) * 100) / 100,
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
			},
			onTaskLaunched: () => {
				if (!this.directPollRunning) {
					this.scheduleDirectEventPoll(0);
				}
			},
			onMarkLiveCueConsumed: () => {
				this.clearVoiceVerifyingWatchdog();
				this.voiceLockLiveCue = "listening";
				// Do NOT pre-populate `lastRelayedLiveCue = "listening"` before `POST /voice/cue("working")`
				// actually applies; otherwise a stale/failed working POST poisons dedup and drops
				// every subsequent `relayLiveCue("listening")`, stranding Swift in `.verifying`.
				this.lastRelayedLiveCue = null;
			},
			onResetStaleLiveCue: (bindingId) => {
				// `working` failed, returned `"stale"`, or aborted before applying: actively recover
				// Swift out of `.verifying` if the live bridge is still open and not already showing
				// a newer active cue (`speech_detected`, `verifying`, or `reconnecting`).
				if (
					this.voiceLockLiveBridge?.bindingId !== bindingId ||
					this.voiceOwner?.id.binding_id !== bindingId
				) {
					return;
				}
				if (
					this.voiceLockLiveCue === "speech_detected" ||
					this.voiceLockLiveCue === "verifying" ||
					this.voiceLockLiveCue === "reconnecting"
				) {
					return;
				}
				this.clearVoiceVerifyingWatchdog();
				this.lastRelayedLiveCue = null;
				this.voiceLockLiveCue = "listening";
				// The `working` cue never applied, so no turn owns the Pill: this
				// recovery must land even though the task object still exists.
				this.relayLiveCue(bindingId, "listening", { allowDuringTurn: true });
			},
			isVoiceSpeakEligible: (_bindingId, sessionId) =>
				!this.voiceMuted &&
				(this.isVoiceOutputEnabled
					? this.isVoiceOutputEnabled()
					: this.companionVoiceLease?.sessionId === sessionId),
			requestVoiceSpeak: ({ sessionId, messageId, relay, signal }) =>
				this.requestServerVoiceSpeak(sessionId, messageId, relay, signal),
			getHudStepLabels: () => resolveLocalizedHudStepLabels(),
			thinkingFallbackDelayMs: options.thinkingFallbackDelayMs,
			log: this.log,
		});
	}

	/** Current verified dedicated session lease (exposed for diagnostics and contract tests). */
	get sessionLease(): ComputerSessionLease | null {
		return this.leaseManager.sessionLease;
	}

	/** Active tracked turn tasks keyed by native bindingId. */
	get activeDirectTasks(): Map<string, ActiveDirectTask> {
		return this.turnDispatcher.activeDirectTasks;
	}

	/** Delegate dedicated session bind to the single-authority lease manager. */
	async bindSessionOnce(
		bindingId: string,
		signal?: AbortSignal,
		create = false,
		options?: BindSessionOptions,
	): Promise<BoundSessionInfo | null> {
		return await this.leaseManager.bindSessionOnce(
			bindingId,
			signal,
			create,
			options,
		);
	}

	/** Eagerly attach the TTL-bounded resident Computer session (with 404 fallback). */
	async ensureResidentSession(
		signal?: AbortSignal,
	): Promise<BoundSessionInfo | null> {
		return await this.leaseManager.ensureResidentSession({
			bindingId: "desktop-ui",
			binding: "default",
			signal,
			leaseTtlS: this.residentLeaseTtlS,
		});
	}

	/** Renew the active resident Computer session lease and re-attach SSE if needed. */
	async renewResidentSession(
		signal?: AbortSignal,
	): Promise<BoundSessionInfo | null> {
		return await this.leaseManager.renewResidentSession({
			bindingId: "desktop-ui",
			binding: "default",
			signal,
			leaseTtlS: this.residentLeaseTtlS,
		});
	}

	/** Release the server-side resident lease with a bounded 1,000 ms timeout. */
	async releaseResidentSession(): Promise<ComputerResidentReleaseResult> {
		return await this.leaseManager.releaseResidentSession({
			binding: "default",
		});
	}

	/**
	 * Invoked when the backend relay connects or restarts so the resident Computer
	 * session re-attaches warmly off the hotkey critical path.
	 */
	onBackendConnected(): void {
		if (this.stopping || (!this.started && this.ownedInstanceId === null)) {
			return;
		}
		this.leaseManager.clearResidentUnsupportedCache();
		void this.ensureResidentSession().catch((error) => {
			this.log.warn(
				`[computer] resident session attach after backend connect failed (${safeErrorReason(error)})`,
			);
		});
	}

	/**
	 * Invoked synchronously by `BackendServiceManager.stop()` BEFORE `SIGTERM` is
	 * sent to `lop serve`.
	 *
	 * Computer holds a resident session SSE stream (`GET /v1/desktop/sessions/{id}/events`)
	 * and may hold an active voice-lock live WebSocket (`ws://.../v1/desktop/voice/live`)
	 * or in-flight turn requests against `backendUrl`. Leaving them open while
	 * signalling `lop serve` pins uvicorn in `Waiting for connections to close`
	 * until shutdown grace expires. Tears down all backend-facing sockets and
	 * clears cached lease state so `onBackendConnected()` re-attaches cleanly
	 * after a restart (or the renewal tick recovers after a refused stop).
	 */
	onBackendStopping(): void {
		if (this.voiceLockLiveBridge) {
			this.voiceLockLiveBridge.stopNow();
			this.voiceLockLiveBridge = null;
			if (this.voiceLockLiveMode === "live") {
				this.voiceLockLiveMode = "idle";
			}
			this.clearVoiceLockLiveCue();
		}
		this.sessionStream.detach();
		this.turnDispatcher.abortAll();
		this.leaseManager.reset();
	}

	/**
	 * V8 speech helper: routes `computer_hud_display(speak=true)` ONLY through the
	 * server-side `/v1/desktop/voice/text` -> `voice/speakable.py` path using the
	 * durable assistant `messageId` (never raw HUD prose).
	 */
	private async requestServerVoiceSpeak(
		sessionId: string,
		messageId: string,
		relay: BackendRelay,
		taskSignal?: AbortSignal,
	): Promise<void> {
		if (this.voiceMuted || taskSignal?.aborted) return;
		// A replacement task aborts its predecessor; mute/stop can arrive even
		// after that task has settled. Neither may resurrect late verified audio.
		const pending = new AbortController();
		const signal = taskSignal
			? AbortSignal.any([taskSignal, pending.signal])
			: pending.signal;
		this.pendingSpeech.set(pending, sessionId);
		try {
			if (this.onSpeakMessage) {
				await this.onSpeakMessage(sessionId, messageId, signal);
				return;
			}
			const baseUrl = relay.url.replace(TRAILING_SLASH_RE, "");
			const res = await this.fetchImpl(`${baseUrl}/v1/desktop/voice/text`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${relay.token}`,
				},
				body: JSON.stringify({
					session_id: sessionId,
					source: {
						kind: "message",
						message_id: messageId,
					},
				}),
				signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
			});
			await res.arrayBuffer().catch(() => {});
		} catch {
			// Best-effort speech hint; never disrupt HUD updates.
		} finally {
			this.pendingSpeech.delete(pending);
		}
	}

	/**
	 * Memory-cached `host.json` reader. Eliminates synchronous `readFileSync` +
	 * `JSON.parse` on every steady-state companion RPC while remaining tamper-proof
	 * via nanosecond `lstatSync` metadata verification (`mtimeNs`, `ctimeNs`, `ino`, `size`).
	 */
	private getDiscoveryRecord(
		options: { forceReload?: boolean } = {},
	): HostDiscoveryRecord | null {
		const hostPath = join(
			resolveComputerConfigDir(this.env, this.home),
			"run",
			"computer-use",
			"host.json",
		);
		const nowUnixS = Date.now() / 1000;
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(hostPath, { bigint: true });
		} catch {
			this.cachedDiscovery = null;
			return null;
		}
		if (!stat.isFile()) {
			this.cachedDiscovery = null;
			return null;
		}
		const cached = this.cachedDiscovery;
		if (
			!options.forceReload &&
			cached &&
			cached.hostPath === hostPath &&
			cached.mtimeNs === stat.mtimeNs &&
			cached.ctimeNs === stat.ctimeNs &&
			cached.ino === stat.ino &&
			cached.size === stat.size
		) {
			if (nowUnixS - cached.record.heartbeat_at <= STALE_HEARTBEAT_S) {
				return cached.record;
			}
			this.cachedDiscovery = null;
			return null;
		}
		const record = readHostDiscoveryRecord(this.env, this.home, nowUnixS);
		if (!record) {
			this.cachedDiscovery = null;
			return null;
		}
		this.cachedDiscovery = {
			record,
			hostPath,
			mtimeNs: stat.mtimeNs,
			ctimeNs: stat.ctimeNs,
			ino: stat.ino,
			size: stat.size,
		};
		return record;
	}

	private invalidateDiscoveryCache(): void {
		this.cachedDiscovery = null;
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

	/** Record an explicit offline status when auto-start is skipped by the launch gate. */
	markOffline(error?: string): void {
		this.updateStatus(this.buildOfflineStatus(error));
	}

	private isStartCancelled(startEpoch: number): boolean {
		return this.stopping || this.lifecycleEpoch !== startEpoch;
	}

	/** Best-effort teardown of any child/LaunchServices process created by a start() canceled mid-flight. */
	private async cleanupAbortedStart(
		launched:
			| {
					mode: "launchservices";
					previousInstanceId: string | null;
					launchStartedAtS: number;
					tokenPath: string;
			  }
			| { mode: "direct" },
	): Promise<void> {
		this.cleanupPendingControlToken();
		this.started = false;
		if (this.healthTimer) {
			clearInterval(this.healthTimer);
			this.healthTimer = null;
		}
		this.stopPidWatch();
		this.stopDirectEventPoller();

		const child = this.child;
		let targetPid = this.ownedPid ?? child?.pid ?? null;
		if (targetPid === null && launched.mode === "launchservices") {
			const record = this.getDiscoveryRecord({ forceReload: true });
			if (
				record !== null &&
				record.instance_id !== launched.previousInstanceId &&
				record.started_at >= launched.launchStartedAtS - 2 &&
				Number.isInteger(record.pid) &&
				record.pid > 0 &&
				record.pid !== process.pid
			) {
				targetPid = record.pid;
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
			if (!alreadyExited) {
				try {
					child.kill("SIGTERM");
				} catch {
					// Already exited.
				}
				await new Promise<void>((resolvePromise) => {
					const timer = setTimeout(() => {
						try {
							child.kill("SIGKILL");
						} catch {
							// Already gone.
						}
						resolvePromise();
					}, 1_000);
					timer.unref?.();
					child.once("exit", () => {
						clearTimeout(timer);
						resolvePromise();
					});
				});
			}
			return;
		}

		if (targetPid !== null && targetPid !== process.pid) {
			const alive = this.isProcessAliveImpl ?? isProcessAlive;
			const sendKill =
				this.killProcess ??
				((pid: number, signal: NodeJS.Signals) => {
					process.kill(pid, signal);
				});
			if (!alive(targetPid)) return;
			try {
				sendKill(targetPid, "SIGTERM");
			} catch {
				// Already exited.
			}
			const deadline = Date.now() + 1_000;
			while (Date.now() < deadline && alive(targetPid)) {
				await new Promise((r) => setTimeout(r, 50));
			}
			if (alive(targetPid)) {
				try {
					sendKill(targetPid, "SIGKILL");
				} catch {
					// Already gone.
				}
			}
		}
	}

	/** Locate and (on macOS) atomically stage the companion, then spawn it. */
	async start(
		options: { afterTccRestart?: boolean; noHotkey?: boolean } = {},
	): Promise<boolean> {
		this.cancelPendingCrashRecovery();
		if (this.stopping) {
			return false;
		}
		const startEpoch = this.lifecycleEpoch;
		this.lastStartDeferredForExternalLease = false;
		const run = this.startInternal(options, startEpoch);
		this.startInFlight = run;
		try {
			return await run;
		} finally {
			if (this.startInFlight === run) {
				this.startInFlight = null;
			}
		}
	}

	private async startInternal(
		options: { afterTccRestart?: boolean; noHotkey?: boolean },
		startEpoch: number,
	): Promise<boolean> {
		if (this.isStartCancelled(startEpoch)) {
			return false;
		}
		if (isComputerHostDisabled(this.env)) {
			this.log.info(
				`[computer] disabled via ${COMPUTER_DISABLE_ENV}; staying inert`,
			);
			this.updateStatus(this.buildOfflineStatus("Companion disabled"));
			return false;
		}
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

		const isMacosBundle =
			this.platform === "darwin" && this.bundledPath.endsWith(".app");
		const bundleWillUpdate = isMacosBundle
			? willMacosCompanionRestage({
					bundledAppPath: this.bundledPath,
					appVersion: this.appVersion,
					home: this.home,
					run: this.execRunner,
					requireSignature: this.isPackaged,
				})
			: false;

		// Terminate stale same-configDir companions BEFORE replacing the staged `.app` bundle
		// on disk (so CoreAudio never silently mutes an old running companion to -120 dBFS) and
		// BEFORE LaunchServices spawns the fresh `--managed` instance (preventing duplicate
		// companions fighting over host.json and hotkeys).
		const staleCleanup = await terminateStaleCompanionsForConfigDir({
			configDir: resolveComputerConfigDir(this.env, this.home),
			defaultConfigDir: join(this.home, ".local-operator"),
			home: this.home,
			hostRecord: readHostDiscoveryRecord(this.env, this.home),
			appVersion: this.appVersion,
			bundleWillUpdate,
			platform: this.platform,
			run: this.hasCustomExecRunner ? this.execRunner : undefined,
			fetchImpl: this.fetchImpl,
			listProcesses: this.listProcesses,
			resolveProcessEnv: this.resolveProcessEnv,
			killProcess: this.killProcess,
			isAlive: this.isProcessAliveImpl,
			log: this.log,
		});
		if (this.isStartCancelled(startEpoch)) {
			return false;
		}
		if (staleCleanup.skippedLeasePids.length > 0) {
			this.lastStartDeferredForExternalLease = true;
			this.ownedInstanceId = null;
			this.ownedPid = null;
			this.log.info(
				`[computer] deferring managed companion launch while external agent_tool lease is active (pids=${staleCleanup.skippedLeasePids.join(",")})`,
			);
			await this.refreshStatus().catch(() => {});
			return false;
		}

		try {
			if (isMacosBundle) {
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
			} else if (this.platform === "linux") {
				// Linux stages a 0755 copy at the per-user path the Python CLI verifies
				// and launches (`~/.local/share/lop/computer/local-operator-computer`),
				// so `lop computer status/start/stop` and this host agree on one binary.
				const staged = stageLinuxCompanion({
					bundledPath: this.bundledPath,
					appVersion: this.appVersion,
					home: this.home,
				});
				this.stagedPath = staged.stagedPath;
				this.stagedBundlePath = null;
				this.executablePath = staged.stagedPath;
				this.log.info(
					`[computer] staged Linux companion at ${staged.stagedPath} (updated=${staged.updated})`,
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

		if (this.isStartCancelled(startEpoch)) {
			return false;
		}

		const launched = await this.spawnCompanion(options);
		if (!launched.ok) {
			return false;
		}
		if (this.isStartCancelled(startEpoch)) {
			await this.cleanupAbortedStart(launched);
			return false;
		}

		let ready = false;
		try {
			ready = await this.waitForHealth(
				launched.mode === "launchservices"
					? LAUNCH_SERVICES_HEALTH_TIMEOUT_MS
					: DIRECT_SPAWN_HEALTH_TIMEOUT_MS,
				launched,
				startEpoch,
			);
		} finally {
			// Best-effort cleanup of one-shot control token file if the companion
			// never started or failed before consuming it.
			this.cleanupPendingControlToken();
		}

		if (this.isStartCancelled(startEpoch)) {
			await this.cleanupAbortedStart(launched);
			return false;
		}

		if (ready) {
			this.started = true;
			this.lastDirectEventSeq = 0;
			this.ackedDirectEventSeq = 0;
			this.legacyDirectEventsNoWaitMs = false;
			this.legacyDirectEventsInstanceId = this.ownedInstanceId;
			this.startHealthMonitor();
			if (launched.mode === "launchservices") {
				this.startPidWatch();
			}
			await this.syncShortcutToCompanion();
			if (this.isStartCancelled(startEpoch)) {
				await this.cleanupAbortedStart(launched);
				return false;
			}
			this.startDirectEventPoller();
			await this.refreshStatus();
			if (this.isStartCancelled(startEpoch)) {
				await this.cleanupAbortedStart(launched);
				return false;
			}
			await this.resetVoiceStateAfterRestart();
			if (this.isStartCancelled(startEpoch)) {
				await this.cleanupAbortedStart(launched);
				return false;
			}
			// Background, non-blocking to hotkey readiness: eagerly attach the resident session
			// so persistent SSE opens before the first hotkey press (graceful 404 fallback).
			void this.ensureResidentSession().catch((error) => {
				this.log.warn(
					`[computer] eager resident session attach failed (${safeErrorReason(error)})`,
				);
			});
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

		const configDir = resolveComputerConfigDir(this.env, this.home);
		const useLaunchServices =
			this.platform === "darwin" &&
			MACOS_APP_EXECUTABLE_RE.test(executablePath) &&
			this.stagedBundlePath !== null &&
			existsSync(this.stagedBundlePath);

		if (useLaunchServices && this.stagedBundlePath) {
			const bundlePath = this.stagedBundlePath;
			const previousInstanceId =
				readHostDiscoveryRecord(this.env, this.home)?.instance_id ?? null;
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
			this.invalidateDiscoveryCache();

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
		const wasRunning = this.started || exitedInstanceId !== null;
		this.log.info(`[computer] companion exited (${detail})`);
		this.started = false;
		this.child = null;
		this.ownedPid = null;
		this.ownedInstanceId = null;
		this.invalidateDiscoveryCache();
		this.legacyDirectEventsNoWaitMs = false;
		this.legacyDirectEventsInstanceId = null;
		this.sessionStream.detach();
		this.turnDispatcher.abortAll();
		void this.releaseOwnedVoiceSlot();
		this.leaseManager.reset();
		this.stopDirectEventPoller();
		this.stopPidWatch();
		this.updateStatus(this.buildOfflineStatus());

		// U4 durable OS-quit restart handoff: if macOS TCC terminated our owned
		// companion after it persisted `restart-intent.json`, atomically claim &
		// consume the intent once and spawn ONE replacement with preserved controlKey.
		// Otherwise, if a running owned companion died unexpectedly, schedule bounded
		// crash auto-recovery so the user is not permanently stranded offline.
		if (!this.stopping && !this.restartInFlight) {
			const intent = exitedInstanceId
				? consumeRestartIntent(
						exitedInstanceId,
						this.env,
						Date.now() / 1000,
						this.home,
					)
				: null;
			if (intent) {
				void this.respawnFromIntent(intent).catch((error) => {
					this.log.warn(
						`[computer] durable restart-intent respawn failed: ${String(error)}`,
					);
				});
			} else if (wasRunning) {
				this.scheduleCrashRecovery(detail);
			}
		} else if (!this.stopping && this.crashRecoveryInFlight) {
			this.crashRecoveryChildExited = true;
		}
	}

	private cancelPendingCrashRecovery(): void {
		if (this.crashRecoveryTimer) {
			clearTimeout(this.crashRecoveryTimer);
			this.crashRecoveryTimer = null;
		}
	}

	private scheduleCrashRecovery(detail: string): void {
		if (this.stopping || this.restartInFlight || this.crashRecoveryTimer) {
			return;
		}
		if (isComputerHostDisabled(this.env)) {
			return;
		}
		const maxRestarts = this.crashRecoveryBackoffMs.length;
		if (maxRestarts <= 0) {
			return;
		}
		const nowMs = this.now();
		const cutoffMs = nowMs - this.crashRecoveryWindowMs;
		this.crashRecoveryTimestampsMs = this.crashRecoveryTimestampsMs.filter(
			(ts) => ts >= cutoffMs,
		);
		const attemptIndex = this.crashRecoveryTimestampsMs.length;
		if (attemptIndex >= maxRestarts) {
			this.log.warn(
				`[computer] companion crashed repeatedly (${attemptIndex}/${maxRestarts} restarts within ${Math.round(this.crashRecoveryWindowMs / 1000)}s; ${detail}); stopping auto-recovery`,
			);
			return;
		}
		const delayMs =
			this.crashRecoveryBackoffMs[attemptIndex] ??
			this.crashRecoveryBackoffMs[maxRestarts - 1] ??
			3_000;
		this.crashRecoveryTimestampsMs.push(nowMs);
		const scheduledEpoch = this.lifecycleEpoch;
		this.log.warn(
			`[computer] scheduling unexpected-crash auto-recovery ${attemptIndex + 1}/${maxRestarts} in ${delayMs}ms (${detail})`,
		);
		this.crashRecoveryTimer = setTimeout(() => {
			this.crashRecoveryTimer = null;
			if (
				this.stopping ||
				this.lifecycleEpoch !== scheduledEpoch ||
				this.restartInFlight ||
				this.started
			) {
				return;
			}
			void this.respawnAfterCrash(scheduledEpoch).catch((error) => {
				this.log.warn(
					`[computer] unexpected-crash auto-recovery respawn failed: ${String(error)}`,
				);
			});
		}, delayMs);
		this.crashRecoveryTimer.unref?.();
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
		startEpoch?: number,
	): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (startEpoch !== undefined && this.isStartCancelled(startEpoch)) {
				return false;
			}
			if (launch.mode === "direct" && this.child === null) {
				return false;
			}
			const record = this.getDiscoveryRecord({ forceReload: true });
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
					if (startEpoch !== undefined && this.isStartCancelled(startEpoch)) {
						return false;
					}
					if (res.ok) {
						const body = (await res.json()) as {
							ok?: boolean;
							proto?: number;
							instance_id?: string;
							ready?: boolean;
						};
						if (startEpoch !== undefined && this.isStartCancelled(startEpoch)) {
							return false;
						}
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
		this.healthTickCount = 0;
		this.healthTimer = setInterval(() => {
			if (!this.checkOwnedPidLiveness()) return;
			void this.refreshStatus();
			this.healthTickCount += 1;
			// Every 2nd tick (30 s — 3x safety margin inside 90 s TTL), renew the resident lease
			// and re-attach persistent SSE if the daemon restarted or relay auth rotated.
			if (this.healthTickCount % 2 === 0) {
				void this.renewResidentSession().catch((error) => {
					this.log.warn(
						`[computer] resident session renewal failed (${safeErrorReason(error)})`,
					);
				});
			}
		}, this.healthMonitorIntervalMs);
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
		const persisted = readPersistedShortcut(this.env, this.home);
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

		const previousPersisted = readPersistedShortcut(this.env, this.home);
		const previousState = this.shortcutState;
		const enabled = verdict.normalized.length > 0;

		writePersistedShortcut(verdict.normalized, enabled, this.env, this.home);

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
						this.home,
					);
				} else {
					removePersistedShortcut(this.env, this.home);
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
		const record = this.getDiscoveryRecord();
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
			this.invalidateDiscoveryCache();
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
		const record = this.getDiscoveryRecord();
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

		const deviceControlRequired = requiresDeviceControlGrant(
			process.platform,
			process.getSystemVersion?.(),
		);
		const computeMissing = (
			perms: Partial<ComputerPermissionsSnapshot> | null | undefined,
		): ComputerPermissionName[] =>
			requiredPermissions.filter(
				(perm) => !permissionSatisfied(perm, perms, { deviceControlRequired }),
			);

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
		muted: boolean;
	} {
		return {
			mode: this.voiceLockLiveMode,
			cue: this.voiceLockLiveCue,
			liveSessionId: this.voiceLockLiveBridge?.currentLiveSessionId ?? null,
			bindingId: this.voiceLockLiveBridge?.bindingId ?? null,
			sessionId: this.voiceLockLiveBridge?.sessionId ?? null,
			muted: this.voiceMuted,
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
			const epoch = owner?.slotEpoch ?? this.voiceSlotEpoch;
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
				await this.releaseOwnedVoiceSlot(epoch);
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
			this.clearVoiceLockLiveCue();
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
				await this.releaseOwnedVoiceSlot(epoch);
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

	/**
	 * One-click Mute: stops native capture + closes live WS (`flush: false` when idle,
	 * bounded `<=150ms` tail when mid-speech) while PRESERVING the dedicated session lease,
	 * persistent `/events` SSE, binding ownership, and any running Computer task/worker.
	 */
	async muteVoice(
		bindingId: string,
		options?: { flush?: boolean; inputFailed?: boolean },
	): Promise<{ muted: boolean; sessionId: string | null }> {
		this.voiceMuted = true;
		this.pendingVoiceClaim = null;
		const owner = this.voiceOwner;
		// A cold local capture may not have requested a slot yet. Never borrow
		// an unrelated lease's epoch while its first utterance is in flight.
		const epoch = owner ? owner.slotEpoch : this.voiceSlotEpoch;
		owner?.trace?.end(options?.inputFailed ? "input_failed" : "mute");
		this.turnDispatcher.releaseBargeInPending(bindingId);
		this.turnDispatcher.abortQueuedStageAUtterances(bindingId);
		owner?.controller.abort();
		if (owner && this.voiceOwner === owner) {
			this.voiceOwner = null;
		}
		const midSpeech =
			this.voiceLockLiveCue === "speech_detected" ||
			this.voiceLockLiveCue === "verifying";
		const shouldFlush = !options?.inputFailed && (options?.flush ?? midSpeech);
		const sessionId =
			this.voiceLockLiveBridge?.sessionId ??
			this.leaseManager.getBindingSessionId(bindingId);
		if (sessionId) this.cancelVoicePlayback(sessionId, "mute");
		if (this.voiceLockLiveBridge) {
			await this.stopVoiceLiveBridge({
				flush: shouldFlush,
				flushDrainMs: shouldFlush ? 150 : 0,
				disableCompanion: async () => {
					await this.postDirectControl("/voice/toggle", {
						enabled: false,
						binding_id: bindingId,
						...(owner ? this.voiceScope(owner) : {}),
					}).catch(() => {});
				},
			}).catch(() => {});
		} else {
			this.voiceLockLiveMode = "idle";
			this.clearVoiceLockLiveCue();
			await this.postDirectControl("/voice/toggle", {
				enabled: false,
				binding_id: bindingId,
				// A failed generation is already retired on the native side. A
				// snapshot here could select a local re-press instead of that owner.
				...(options?.inputFailed
					? this.voiceScope(owner)
					: await this.userVoiceScope(bindingId, owner)),
			}).catch(() => {});
		}
		// Join only this capture's in-flight enable (including its compensating
		// disable), never a subsequent warm re-press's slot queue.
		if (owner?.slotRetry) await owner.slotRetry;
		if (epoch !== undefined) await this.releaseOwnedVoiceSlot(epoch);
		return {
			muted: true,
			sessionId,
		};
	}

	/**
	 * One-click Unmute: re-arms capture on the warm dedicated lease (0 `ensure`/`verify`
	 * HTTP calls when the persistent SSE stream is already open).
	 */
	async unmuteVoice(bindingId: string): Promise<ComputerVoiceToggleResponse> {
		this.voiceMuted = false;
		return await this.enableVoice(this.reserveVoice(bindingId));
	}

	/**
	 * Activate the desktop voice slot (`POST /v1/desktop/voice { op: "enable", session_id }`)
	 * using the operation-scoped pinned `relay` from `BoundSessionInfo` BEFORE opening
	 * `WS /v1/desktop/voice/live` or Stage A capture, serialized through `voiceSlotChain`
	 * and fenced by `voiceSlotEpoch` so fast hide -> re-enable never leaks or clobbers.
	 *
	 * Core contract (`desktop_voice.py:497-543`):
	 * - `200`: slot enabled for `session_id`
	 * - `404 unknown_session`: revoke matching lease revision and fail truthfully
	 * - `409 voice_store_busy` / `5xx` / timeout: bounded abortable retry with `"reconnecting"`
	 *   cue only while in flight; clears truthfully and emits `"ended"` when exhausted
	 * - `401` / `403`: single retry if relay credentials rotated
	 */
	private async enableVoiceSlot(params: {
		lease: ComputerSessionLease;
		relay: BackendRelay;
		bindingId: string;
		signal: AbortSignal;
		owner?: VoiceOwner;
		activeSlotSessionId?: string | null;
		onRetryStateChange?: (retrying: boolean, attempt: number) => void;
	}): Promise<
		| { ok: true; relay: BackendRelay; slotEpoch: number }
		| { ok: false; code: string; status: number | null }
	> {
		const {
			lease,
			bindingId,
			signal,
			owner,
			activeSlotSessionId,
			onRetryStateChange,
		} = params;
		return this.enqueueVoiceSlotOp(async () => {
			if (signal.aborted || (owner && this.voiceOwner !== owner)) {
				return { ok: false as const, code: "aborted", status: null };
			}
			let activeRelay = params.relay;
			let authRetried = false;
			const retryDelaysMs = this.sessionRetryDelaysMs ?? [100, 250];
			let retryAttempt = 0;
			let emittedRetrying = false;

			const epoch = ++this.voiceSlotEpoch;
			if (owner) owner.slotEpoch = epoch;
			this.notifyCompanionVoiceActive(true, lease.sessionId);

			if (activeSlotSessionId === lease.sessionId) {
				const alreadyOwned =
					this.companionVoiceLease?.sessionId === lease.sessionId &&
					this.companionVoiceLease.ownedBackendSlot;
				this.companionVoiceLease = {
					epoch,
					sessionId: lease.sessionId,
					ownedBackendSlot: alreadyOwned,
					relay: activeRelay,
				};
				return { ok: true as const, relay: activeRelay, slotEpoch: epoch };
			}

			try {
				while (
					!signal.aborted &&
					(!owner || this.voiceOwner === owner) &&
					this.voiceSlotEpoch === epoch
				) {
					const baseUrl = activeRelay.url.replace(TRAILING_SLASH_RE, "");
					let res: Response;
					try {
						// Do NOT wire the owner's `signal` into `POST enable` itself: aborting a
						// loopback request mid-flight (`hideHud()` racing with `enable`) throws
						// `AbortError` locally even after the daemon already enabled the slot,
						// leaving an orphaned desktop voice slot. Let the short loopback timeout
						// settle so we observe `res.ok` accurately and immediately issue `disable`
						// below when the owner was aborted or superseded.
						res = await this.fetchImpl(`${baseUrl}/v1/desktop/voice`, {
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								Authorization: `Bearer ${activeRelay.token}`,
							},
							body: JSON.stringify({
								op: "enable",
								session_id: lease.sessionId,
							}),
							signal: AbortSignal.timeout(3_000),
						});
					} catch (error) {
						if (
							signal.aborted ||
							(owner && this.voiceOwner !== owner) ||
							this.voiceSlotEpoch !== epoch
						) {
							if (this.voiceSlotEpoch === epoch) {
								this.notifyCompanionVoiceActive(false, null);
							}
							return { ok: false as const, code: "aborted", status: null };
						}
						if (retryAttempt < retryDelaysMs.length) {
							const delayMs = retryDelaysMs[retryAttempt];
							retryAttempt += 1;
							emittedRetrying = true;
							onRetryStateChange?.(true, retryAttempt);
							const slept = await this.sleepAbortable(delayMs, signal);
							if (!slept) {
								if (this.voiceSlotEpoch === epoch) {
									this.notifyCompanionVoiceActive(false, null);
								}
								return { ok: false as const, code: "aborted", status: null };
							}
							continue;
						}
						this.log.warn(
							`[computer] POST /v1/desktop/voice enable failed: ${safeErrorReason(error)}`,
						);
						if (this.voiceSlotEpoch === epoch) {
							this.notifyCompanionVoiceActive(false, null);
						}
						return {
							ok: false as const,
							code: "live_unavailable",
							status: null,
						};
					}

					if (res.ok) {
						await res.text().catch(() => {});
						if (
							signal.aborted ||
							(owner && this.voiceOwner !== owner) ||
							this.voiceSlotEpoch !== epoch
						) {
							if (this.companionVoiceLease?.sessionId !== lease.sessionId) {
								await this.fetchImpl(`${baseUrl}/v1/desktop/voice`, {
									method: "POST",
									headers: {
										Authorization: `Bearer ${activeRelay.token}`,
										"Content-Type": "application/json",
									},
									body: JSON.stringify({
										op: "disable",
										session_id: lease.sessionId,
									}),
									signal: AbortSignal.timeout(2_000),
								})
									.then((r) => r.text().catch(() => {}))
									.catch(() => {});
							}
							if (this.voiceSlotEpoch === epoch) {
								this.notifyCompanionVoiceActive(false, null);
							}
							return { ok: false as const, code: "aborted", status: null };
						}
						this.companionVoiceLease = {
							epoch,
							sessionId: lease.sessionId,
							ownedBackendSlot: true,
							relay: activeRelay,
						};
						return { ok: true as const, relay: activeRelay, slotEpoch: epoch };
					}

					const body = (await res.json().catch(() => null)) as {
						detail?: string | { code?: string; message?: string };
						code?: string;
					} | null;
					const detailObj =
						body?.detail && typeof body.detail === "object"
							? body.detail
							: null;
					const errCode =
						(typeof detailObj?.code === "string" && detailObj.code) ||
						(typeof body?.code === "string" && body.code) ||
						(typeof body?.detail === "string" && body.detail) ||
						`http_${res.status}`;

					if (res.status === 404) {
						this.log.warn(
							`[computer] POST /v1/desktop/voice enable returned 404 (${errCode}) — revoking stale lease ${lease.sessionId}`,
						);
						await this.leaseManager
							.revokeMatchingLease(
								lease.rootKey,
								lease.revision,
								lease.sessionId,
							)
							.catch(() => {});
						if (this.voiceSlotEpoch === epoch) {
							this.notifyCompanionVoiceActive(false, null);
						}
						return {
							ok: false as const,
							code: "unknown_session",
							status: 404,
						};
					}

					if ((res.status === 401 || res.status === 403) && !authRetried) {
						const latest = this.getBackendRelay?.();
						if (
							latest?.url &&
							latest.token &&
							(latest.url !== activeRelay.url ||
								latest.token !== activeRelay.token)
						) {
							authRetried = true;
							activeRelay = { url: latest.url, token: latest.token };
							continue;
						}
						if (this.voiceSlotEpoch === epoch) {
							this.notifyCompanionVoiceActive(false, null);
						}
						return {
							ok: false as const,
							code: "auth_error",
							status: res.status,
						};
					}

					const retryable =
						(res.status === 409 && errCode === "voice_store_busy") ||
						res.status >= 500;
					if (retryable && retryAttempt < retryDelaysMs.length) {
						const delayMs = retryDelaysMs[retryAttempt];
						retryAttempt += 1;
						emittedRetrying = true;
						onRetryStateChange?.(true, retryAttempt);
						const slept = await this.sleepAbortable(delayMs, signal);
						if (!slept) {
							if (this.voiceSlotEpoch === epoch) {
								this.notifyCompanionVoiceActive(false, null);
							}
							return { ok: false as const, code: "aborted", status: null };
						}
						continue;
					}

					this.log.warn(
						`[computer] POST /v1/desktop/voice enable refused status=${res.status} code=${errCode} binding=${bindingId}`,
					);
					if (this.voiceSlotEpoch === epoch) {
						this.notifyCompanionVoiceActive(false, null);
					}
					return { ok: false as const, code: errCode, status: res.status };
				}
				if (this.voiceSlotEpoch === epoch) {
					this.notifyCompanionVoiceActive(false, null);
				}
				return { ok: false as const, code: "aborted", status: null };
			} finally {
				if (emittedRetrying) {
					onRetryStateChange?.(false, retryAttempt);
				}
			}
		});
	}

	private sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
		if (signal?.aborted) return Promise.resolve(false);
		if (ms <= 0) return Promise.resolve(true);
		return new Promise<boolean>((resolve) => {
			const onAbort = () => {
				clearTimeout(timer);
				resolve(false);
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener("abort", onAbort);
				resolve(true);
			}, ms);
			timer.unref?.();
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	private assertCaptureOwnership(): void {
		const record = this.getDiscoveryRecord();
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
		stageAResume = false,
	): Promise<ComputerVoiceToggleResponse> {
		// SEC-3 / D3: verify ownership before any backend ensure or new capture, AND
		// always tear down any existing local live bridge (without sending `controlKey`
		// to an unowned host) if ownership fails!
		try {
			this.assertCaptureOwnership();
		} catch (error) {
			await this.stopVoiceLiveBridge({ flush: false }).catch(() => {});
			this.voiceLockLiveMode = "idle";
			this.clearVoiceLockLiveCue();
			throw error;
		}
		this.voiceMuted = false;
		const { binding_id: bindingId, request_id: routed } = owner.id;
		const { signal } = owner.controller;
		const off = { enabled: false, sessionId: null };
		await this.stopVoiceLiveBridge({ flush: false });
		if (signal.aborted) return off;
		this.voiceLockLiveMode = "idle";
		this.clearVoiceLockLiveCue();

		let capabilities = this.lastStatus.capabilities;
		if (capabilities.length === 0 && this.ownedInstanceId) {
			const refreshed = await this.refreshStatus().catch(() => null);
			if (signal.aborted) return off;
			if (refreshed) capabilities = refreshed.capabilities;
		}
		const failedStartup = async () => {
			if (!signal.aborted && this.voiceOwner === owner) {
				this.voiceLockLiveMode = "idle";
				this.clearVoiceLockLiveCue();
				// No speaker verdict occurred. End only this generation's pending press.
				await this.postVoiceCue(bindingId, "ended", { code: "startup_failed" });
			}
			return off;
		};
		const needsProbe = capabilities.includes("voice_stream");
		if (routed && !needsProbe) return await failedStartup();
		// A prior hide can still own the slot. Neither a probe nor a bind may
		// borrow a previous press's authority across its pending disable.
		if (needsProbe) await this.voiceSlotChain;
		if (signal.aborted || this.voiceOwner !== owner) return off;
		const currentRelay = this.getBackendRelay?.();
		if (!currentRelay?.url || !currentRelay.token) {
			if (needsProbe) return await failedStartup();
			return await this.enableStageAVoiceToggle(owner);
		}
		const relay: BackendRelay = {
			url: currentRelay.url,
			token: currentRelay.token,
		};
		const started = performance.now();
		const probeEpoch = this.voiceSlotEpoch;
		const onRetryStateChange = (retrying: boolean) => {
			if (signal.aborted || this.voiceOwner !== owner) return;
			if (retrying) {
				this.voiceLockLiveMode = "reconnecting";
				this.voiceLockLiveCue = "reconnecting";
				this.relayLiveCue(bindingId, "reconnecting");
			} else if (this.voiceLockLiveMode === "reconnecting") {
				this.voiceLockLiveMode = "idle";
				this.clearVoiceLockLiveCue();
			}
		};

		try {
			// Only explicit, owned presses reach here. Overlap the read-only probe with the
			// same create=true bind both modes need; an ambient status poll still cannot
			// create a session. No slot, WS or mic before both gates.
			//
			// The press never waits out a probe timeout: it waits at most the press budget
			// for its own probe and otherwise decides on the cached last-known reading
			// (stale-while-revalidate — see `probeVoiceLiveForPress`).
			const probeStartedAt = performance.now();
			let probeVoid = false;
			const probe = needsProbe
				? this.probeVoiceLiveForPress(
						relay,
						signal,
						probeStartedAt,
						() => probeVoid,
					)
				: null;
			const bound = await this.leaseManager.bindSessionOnce(
				bindingId,
				signal,
				true,
				{ onRetryStateChange },
			);
			if (signal.aborted || this.voiceOwner !== owner) return off;
			if (!bound) return await failedStartup();
			// Bind may have refreshed the relay on a 401. A declaration and active
			// slot from the previous authority cannot be used with the new lease.
			const relayChanged =
				relay.url !== bound.relay.url || relay.token !== bound.relay.token;
			// The old authority's probe no longer speaks for this press; its outcome is
			// dropped, and a fresh probe against the bound relay shares the same budget.
			if (relayChanged) probeVoid = true;
			const info = !probe
				? null
				: relayChanged
					? await this.probeVoiceLiveForPress(
							bound.relay,
							signal,
							probeStartedAt,
						)
					: await probe;
			if (
				signal.aborted ||
				this.voiceOwner !== owner ||
				!this.leaseManager.isLeaseStillCurrent(
					bound.lease,
					bindingId,
					bound.requestSeq,
				)
			)
				return off;
			this.assertCaptureOwnership();
			const slotRes = await this.enableVoiceSlot({
				lease: bound.lease,
				relay: bound.relay,
				bindingId,
				signal,
				owner,
				activeSlotSessionId:
					probeEpoch === this.voiceSlotEpoch
						? info?.activeSlotSessionId
						: undefined,
				onRetryStateChange,
			});
			if (!slotRes.ok) return await failedStartup();
			const { slotEpoch } = slotRes;
			if (
				signal.aborted ||
				this.voiceOwner !== owner ||
				!this.leaseManager.isLeaseStillCurrent(
					bound.lease,
					bindingId,
					bound.requestSeq,
				)
			) {
				await this.releaseOwnedVoiceSlot(slotEpoch);
				return off;
			}
			// Only a probe that never reached the daemon (`failure` set) keeps the last known
			// reading; a definite answer — or a daemon that answers without the field — still
			// decides Stage A, as does a missing route (`routeAbsent`: nothing to dial live)
			// and a companion that never advertised `voice_stream`. A press whose probe is
			// still pending when the press budget elapses decides on the same cached
			// last-known reading (`probe` set, `info` null).
			const liveAccepted = info
				? (info.liveSupported ??
					(info.failure ? this.voiceLiveSupported : false))
				: probe !== null && this.voiceLiveSupported;
			if (liveAccepted) {
				return await this.startVoiceLiveSession({
					owner,
					bound: { ...bound, relay: slotRes.relay },
					slotEpoch,
					started,
				});
			}
			const isRoutedFallback = Boolean(routed && !stageAResume);
			if (isRoutedFallback) {
				const liveDetail =
					info?.liveSupported === false
						? "daemon reports live unsupported"
						: info?.routeAbsent
							? "daemon has no desktop voice route"
							: info?.failure
								? `live probe failed: ${info.failure}`
								: info
									? "daemon did not report live support"
									: "cached live reading is unsupported";
				this.log.warn(
					`[computer] routed voice press falling back to Stage A (${liveDetail})`,
				);
				this.voiceLockLiveMode = "stage_a_fallback";
				owner.requireVoiceprint = false;
				owner.stageAFallback = true;
				if (info?.failure) {
					// The live hand-off failed. Stage A is only a salvage path that can start
					// after the user has finished speaking, so never drop this press silently.
					// One note per press that actually reached the fallback: the 8 s throttle is
					// for bystander-verdict cadence, so a back-to-back press must still cue.
					this.postVoiceOutcomeNote(bindingId, "live_unavailable", {
						throttle: false,
					});
				}
			}
			const canDiscardPrefix =
				isRoutedFallback &&
				this.lastStatus.capabilities.includes(
					VOICE_DISCARD_LIVE_PREFIX_CAPABILITY,
				);
			return await this.enableStageAVoiceToggle(
				owner,
				stageAResume || isRoutedFallback,
				slotEpoch,
				canDiscardPrefix,
			);
		} catch (error) {
			if (signal.aborted) {
				if (this.voiceOwner === owner) {
					this.voiceLockLiveMode = "idle";
					this.clearVoiceLockLiveCue();
				}
				return off;
			}
			if (!(error instanceof ComputerSessionRelayError)) throw error;
			if (isRetryableSessionError(error)) {
				await failedStartup();
				return {
					enabled: false,
					sessionId: this.leaseManager.sessionLease?.sessionId ?? null,
				};
			}
			throw error;
		}
	}

	private async enableStageAVoiceToggle(
		owner: VoiceOwner,
		includeStreamModeFalse = false,
		slotEpoch?: number,
		discardLivePrefix = false,
	): Promise<ComputerVoiceToggleResponse> {
		try {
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
				...(discardLivePrefix ? { discard_live_prefix: true } : {}),
			});
			if (!res.ok) {
				throw new Error(`${res.code}: ${res.message}`);
			}
			if (owner.controller.signal.aborted || this.voiceOwner !== owner) {
				if (slotEpoch !== undefined) {
					await this.releaseOwnedVoiceSlot(slotEpoch);
				}
				return { enabled: false, sessionId: null };
			}
			await this.refreshStatus();
			const enabled = Boolean(res.result.enabled);
			if (
				!enabled ||
				owner.controller.signal.aborted ||
				this.voiceOwner !== owner
			) {
				if (slotEpoch !== undefined) {
					await this.releaseOwnedVoiceSlot(slotEpoch);
				}
				return { enabled: false, sessionId: null };
			}
			return {
				enabled,
				sessionId:
					res.result.session_id ??
					res.result.sessionId ??
					res.result.binding_id ??
					null,
			};
		} catch (error) {
			if (slotEpoch !== undefined) {
				await this.releaseOwnedVoiceSlot(slotEpoch);
			}
			throw error;
		}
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
	 * when the HUD is summoned (`force`), and otherwise at most once per TTL (or short retry
	 * backoff after a missing relay, a failed/absent-route probe, or a reply with no live
	 * verdict). Skipped entirely for a companion that cannot route, so nothing changes for
	 * it, not even one extra request.
	 */
	private refreshVoiceLiveSupport(force = false): void {
		if (!this.lastStatus.capabilities.includes(VOICE_HOST_ROUTING_CAPABILITY)) {
			return;
		}
		if (this.voiceLiveProbeInFlight) return;
		const now = this.now();
		if (!force && now < this.voiceLiveProbeNextAllowedAtMs) {
			return;
		}
		const relay = this.getBackendRelay?.();
		if (!relay?.url || !relay.token) {
			// An unavailable relay says nothing about support. Preserve the last declaration,
			// and retry after the short backoff instead of locking out for the full TTL.
			this.voiceLiveProbeNextAllowedAtMs = now + VOICE_LIVE_PROBE_RETRY_MS;
			return;
		}
		// Reserve the short retry window while in flight; only a definite boolean reading
		// extends the cooldown to the full TTL.
		this.voiceLiveProbeNextAllowedAtMs = now + VOICE_LIVE_PROBE_RETRY_MS;
		const owner = this.voiceOwner;
		const probeEpoch = ++this.voiceLiveProbeEpoch;
		this.voiceLiveProbeInFlight = this.fetchVoiceLiveSupport({
			url: relay.url,
			token: relay.token,
		})
			.then((info) => {
				if (probeEpoch !== this.voiceLiveProbeEpoch) return;
				const finishedAt = this.now();
				if (owner === this.voiceOwner && info.liveSupported !== null) {
					this.voiceLiveProbeNextAllowedAtMs =
						finishedAt + VOICE_LIVE_PROBE_TTL_MS;
					this.applyVoiceLiveSupported(info.liveSupported);
				} else {
					this.voiceLiveProbeNextAllowedAtMs =
						finishedAt + VOICE_LIVE_PROBE_RETRY_MS;
				}
			})
			.catch(() => {
				// `fetchVoiceLiveSupport` resolves on every failure; this only guarantees a
				// background probe can never surface as an unhandled rejection.
				if (probeEpoch === this.voiceLiveProbeEpoch) {
					this.voiceLiveProbeNextAllowedAtMs =
						this.now() + VOICE_LIVE_PROBE_RETRY_MS;
				}
			})
			.finally(() => {
				this.voiceLiveProbeInFlight = null;
			});
	}

	/**
	 * One press-time `GET /v1/desktop/voice` probe with a short budget
	 * (stale-while-revalidate).
	 *
	 * The probe starts at once and overlaps the session bind. The press waits at most
	 * `voiceLiveProbePressBudgetMs`, measured from `startedAt` (`performance.now()`), for
	 * it: a probe that is timing out must never hold the live stream back. Returns the
	 * probe's outcome when it answered inside the budget, or `null` when the budget
	 * elapsed first — the caller then decides on the cached last-known reading
	 * (`voiceLiveSupported`).
	 *
	 * Whatever the probe learns still applies to the cached reading once it lands, whether
	 * or not the press waited for it (that is the revalidate half). `discard` drops the
	 * outcome of a probe whose relay the bind replaced (a 401-rotated credential): it no
	 * longer speaks for this authority.
	 */
	private async probeVoiceLiveForPress(
		relay: BackendRelay,
		signal: AbortSignal,
		startedAt: number,
		discard?: () => boolean,
	): Promise<VoiceLiveProbeOutcome | null> {
		const probe = this.fetchVoiceLiveSupport(relay, signal).then((outcome) => {
			if (!discard?.()) this.applyVoiceLiveProbeOutcome(outcome);
			return outcome;
		});
		const remainingMs = Math.max(
			0,
			this.voiceLiveProbePressBudgetMs - (performance.now() - startedAt),
		);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const budget = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), remainingMs);
			timer.unref?.();
		});
		try {
			const outcome = await Promise.race([probe, budget]);
			if (outcome === null && !signal.aborted) {
				this.log.warn(
					`[computer] live voice probe still pending after ${this.voiceLiveProbePressBudgetMs}ms; press continues on cached live=${this.voiceLiveSupported}`,
				);
			}
			return outcome;
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	/**
	 * Records one completed `GET /v1/desktop/voice` probe: a definite reading becomes the
	 * cached capability, a failed probe keeps the last known reading and says so, and an
	 * abandoned (`aborted`) probe changes nothing. `routeAbsent` (404/405) and a daemon
	 * answer without the field are not verdicts on live support: they keep the cached
	 * reading and take the short retry instead of the full TTL.
	 */
	private applyVoiceLiveProbeOutcome(info: VoiceLiveProbeOutcome): void {
		if (info.failure === "aborted") return;
		this.voiceLiveProbeEpoch += 1;
		this.voiceLiveProbeNextAllowedAtMs =
			this.now() +
			(info.liveSupported !== null
				? VOICE_LIVE_PROBE_TTL_MS
				: VOICE_LIVE_PROBE_RETRY_MS);
		if (info.liveSupported !== null) {
			this.applyVoiceLiveSupported(info.liveSupported);
		} else if (info.failure) {
			// The probe never reached the daemon: a refused loopback connection, a timeout
			// or a socket error says nothing about live support. That capability is a stable
			// daemon property, and the companion only routed this press because it was told
			// so on the last poll — so keep the last reading instead of downgrading a press
			// on a coin flip.
			this.log.warn(
				`[computer] live voice probe failed (${info.failure}); keeping last known live=${this.voiceLiveSupported}`,
			);
		}
	}

	private async fetchVoiceLiveSupport(
		relay: BackendRelay,
		signal?: AbortSignal,
	): Promise<VoiceLiveProbeOutcome> {
		const fail = (failure: string): VoiceLiveProbeOutcome => ({
			liveSupported: null,
			activeSlotSessionId: null,
			failure,
			routeAbsent: false,
		});
		if (signal?.aborted) return fail("aborted");
		const endpoint = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/voice`;
		for (
			let attempt = 0;
			attempt < VOICE_LIVE_PROBE_MAX_ATTEMPTS;
			attempt += 1
		) {
			if (attempt > 0) {
				const slept = await this.sleepAbortable(
					VOICE_LIVE_PROBE_TRANSIENT_RETRY_DELAY_MS,
					signal,
				);
				if (!slept || signal?.aborted) return fail("aborted");
			}
			const hasAnotherAttempt = attempt + 1 < VOICE_LIVE_PROBE_MAX_ATTEMPTS;
			try {
				const res = await this.fetchImpl(endpoint, {
					method: "GET",
					headers: {
						Authorization: `Bearer ${relay.token}`,
					},
					signal: signal
						? AbortSignal.any([
								signal,
								AbortSignal.timeout(VOICE_LIVE_PROBE_TIMEOUT_MS),
							])
						: AbortSignal.timeout(VOICE_LIVE_PROBE_TIMEOUT_MS),
				});
				if (!res.ok) {
					void res.body?.cancel?.()?.catch?.(() => {});
					// Retry once on the daemon's transient loopback peer-uid refusals (503
					// lookup error/timeout, 403 unknown owner); never on any other status,
					// a definite answer, or an aborted caller.
					if (
						VOICE_LIVE_PROBE_TRANSIENT_STATUSES.has(res.status) &&
						hasAnotherAttempt &&
						!signal?.aborted
					) {
						continue;
					}
					if (res.status === 404 || res.status === 405) {
						// The desktop voice route is not mounted right now (a restart before
						// its routes bind, or a daemon that lacks it). That is not a verdict on
						// `voice_lock_live_supported`: leaving `liveSupported: null` keeps the
						// last reading and the short probe retry instead of pinning a 60 s TTL
						// on one transient answer, while a press still selects Stage A because
						// there is no route to start a live session on.
						return {
							liveSupported: null,
							activeSlotSessionId: null,
							failure: null,
							routeAbsent: true,
						};
					}
					return fail(`http_${res.status}`);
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
				return {
					liveSupported,
					activeSlotSessionId,
					failure: null,
					routeAbsent: false,
				};
			} catch (error) {
				// Retry once on transient network/socket/per-attempt timeout errors,
				// never when the caller's own signal aborted the probe.
				if (signal?.aborted) return fail("aborted");
				if (hasAnotherAttempt) continue;
				const name = error instanceof Error ? error.name : "";
				return fail(
					name === "TimeoutError" || name === "AbortError"
						? "timeout"
						: "network",
				);
			}
		}
		return fail("exhausted");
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
			userText?: string;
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
				const current = this.turnDispatcher.activeDirectTasks.get(bindingId);
				if (
					this.leaseManager.getBindingSessionId(bindingId) !==
						extra.task.sessionId ||
					(cue === "working"
						? !this.turnDispatcher.isDirectTaskActive(bindingId, extra.task)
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
					...(extra.userText ? { user_text: extra.userText } : {}),
					...(extra.requestId ? { request_id: extra.requestId } : {}),
				},
			).catch(() => null);
			// An applied working cue still needs a completion if the mic changed during the POST.
			if (!extra.task && owner !== this.voiceOwner) return "stale";
			if (!res?.ok) return "unsupported";
			const applied = res.result.applied === false ? "stale" : "applied";
			if (
				cue === "working" &&
				applied === "applied" &&
				owner === this.voiceOwner &&
				this.lastRelayedLiveCue === null
			) {
				// Swift's `.working` handler retired any prior `.verifying` cue; mark dedup
				// cleanly only now that `working` actually landed (and only if no newer cue raced).
				this.lastRelayedLiveCue = "listening";
			}
			return applied;
		};
		// One at a time, in call order: `speech_detected` then `verifying` can be 100 ms
		// apart, and two concurrent loopback requests are not guaranteed to land in order.
		const queued = this.liveCueChain.then(send, send);
		this.liveCueChain = queued.catch(() => {});
		return queued;
	}

	private clearVoiceVerifyingWatchdog(): void {
		if (this.voiceVerifyingWatchdogTimer) {
			this.voiceWatchdogScheduler.clearTimeout(
				this.voiceVerifyingWatchdogTimer,
			);
			this.voiceVerifyingWatchdogTimer = null;
		}
		this.voiceVerifyingWatchdogBindingId = null;
	}

	private armVoiceVerifyingWatchdog(bindingId: string): void {
		this.clearVoiceVerifyingWatchdog();
		if (this.voiceVerifyingWatchdogMs <= 0) return;
		this.voiceVerifyingWatchdogBindingId = bindingId;
		const timer = this.voiceWatchdogScheduler.setTimeout(() => {
			if (this.voiceVerifyingWatchdogTimer !== timer) return;
			this.voiceVerifyingWatchdogTimer = null;
			const targetBinding = this.voiceVerifyingWatchdogBindingId;
			this.voiceVerifyingWatchdogBindingId = null;
			if (!targetBinding) return;
			if (
				this.voiceLockLiveBridge?.bindingId !== targetBinding ||
				this.voiceLockLiveCue !== "verifying"
			) {
				return;
			}
			this.log.warn(
				`[computer] voice verifying watchdog expired after ${this.voiceVerifyingWatchdogMs}ms; recovering HUD to listening`,
			);
			this.lastRelayedLiveCue = null;
			this.voiceLockLiveCue = "listening";
			// A timer must never unfence a live turn (or reveal a held HUD): the
			// barge-in fence is released by a verdict (refused / bystander) or by
			// the turn itself, never by elapsed time. The cue still lands while a
			// turn runs: this is the backstop that recovers a stuck `verifying`.
			this.relayLiveCue(targetBinding, "listening", { allowDuringTurn: true });
		}, this.voiceVerifyingWatchdogMs);
		timer.unref?.();
		this.voiceVerifyingWatchdogTimer = timer;
	}

	/** Clears both local and deduplicated live-cue state so future cues never stall. */
	private clearVoiceLockLiveCue(): void {
		this.clearVoiceVerifyingWatchdog();
		this.voiceLockLiveCue = null;
		this.lastRelayedLiveCue = null;
	}

	/**
	 * Shows the existing self-dismissing "not sent, try again" note for a live utterance
	 * that produced no turn: a `filtered_bystander` verdict that ended a visible check,
	 * the daemon's `turn_timeout`, or the assistant reply timeout that ended a voice
	 * turn with nothing to show. `POST /voice/cue(refused)` renders
	 * `voice_lock.refused.generic` for any code except `approval_pending`, so no new
	 * localized copy is needed; `code` stays for diagnostics. Throttled so repeated
	 * bystander verdicts (a TV, a colleague) can never spam the Pill; a caller whose
	 * own cadence already bounds frequency (the reply timeout fires once per turn)
	 * passes `throttle: false` so a nearby verdict can never swallow its note.
	 */
	private postVoiceOutcomeNote(
		bindingId: string,
		code: string,
		options: { throttle?: boolean } = {},
	): void {
		// Ambient sound, an empty transcript and a short or filtered clip return to
		// listening without a retry hint, so they never reach the Pill: the same quiet
		// outcome a Stage A take gets for that verdict. They are still counted.
		if (QUIET_VOICE_REFUSALS.has(code)) {
			this.recordQuietVoiceRefusal(code);
			return;
		}
		const now = this.now();
		if (
			options.throttle !== false &&
			now - this.voiceOutcomeNoteAtMs < VOICE_OUTCOME_NOTE_MIN_INTERVAL_MS
		) {
			return;
		}
		this.voiceOutcomeNoteAtMs = now;
		void this.postVoiceCue(bindingId, "refused", { code });
	}

	/** Counts a quiet Voice Lock refusal (no HUD card, listening stays armed). */
	private recordQuietVoiceRefusal(code: string): void {
		if (code === "voice_lock_filtered") {
			this.voiceLockStats.filteredCount += 1;
			this.log.info(
				`[computer] voice_lock_filtered ${JSON.stringify(this.voiceLockStats)}`,
			);
		} else if (code === "voice_lock_insufficient_audio") {
			this.voiceLockStats.insufficientAudioCount += 1;
			this.log.info(
				`[computer] voice_lock_insufficient_audio ${JSON.stringify(this.voiceLockStats)}`,
			);
		}
	}

	/**
	 * Whether a `listening` cue would intrude on a direct turn that owns this binding.
	 *
	 * The routine `status: listening` the daemon sends after `transcript.admitted` (or any
	 * stale recovery) must not land on a Pill showing that turn's `working` cue or answer
	 * card. Two `listening` cues must still land during a turn, because they are the ones
	 * that close a live check or release a barge-in hold:
	 *  - while a barge-in hold is pending (`speech_detected` / `verifying` was relayed), the
	 *    verdict paths call this BEFORE `releaseBargeInPending`, and `listening` is the cue
	 *    that clears Swift's `bargeInBlockedRequestId` when the verdict sends no `refused`
	 *    note. Suppressing it dropped the held frames and the running turn's final answer
	 *    (PR #2707 round 1 B1);
	 *  - when the last cue relayed was `speech_detected` / `verifying`, a visible check is
	 *    ending and Swift's `currentLiveCue` must be cleared with it.
	 * Swift's `.listening` handler never settles a working turn: it keeps `directTaskState`
	 * and `effectiveLiveCueLocked()` returns nil while `directTaskState.isWorking`.
	 */
	private suppressesTurnListeningCue(bindingId: string): boolean {
		if (!this.turnDispatcher.activeDirectTasks.has(bindingId)) return false;
		if (this.turnDispatcher.isBargeInPending(bindingId)) return false;
		return (
			this.lastRelayedLiveCue !== "verifying" &&
			this.lastRelayedLiveCue !== "speech_detected"
		);
	}

	/**
	 * Relays a mic-state cue, skipping a repeat of the one the HUD already shows.
	 *
	 * `listening` is suppressed while a direct turn owns this binding (see
	 * `suppressesTurnListeningCue`), so the daemon's routine `status: listening` after
	 * `transcript.admitted` cannot settle a working Pill back to idle: gating on the live
	 * task itself closes the window where the dedupe token was only set after
	 * `POST /voice/cue(working)` landed. `allowDuringTurn` is for the recoveries that must
	 * land even with nothing to release: a `working` cue that never applied, and the
	 * verifying watchdog backstop.
	 */
	private relayLiveCue(
		bindingId: string,
		cue: "listening" | "speech_detected" | "verifying" | "reconnecting",
		options: { allowDuringTurn?: boolean; retryHint?: boolean } = {},
	): void {
		if (
			cue === "listening" &&
			!options.allowDuringTurn &&
			this.suppressesTurnListeningCue(bindingId)
		) {
			return;
		}
		if (cue === "verifying") {
			// Always refresh the verifying watchdog on each verifying episode so back-to-back
			// episodes get a full recovery window even when `lastRelayedLiveCue` is already "verifying".
			this.armVoiceVerifyingWatchdog(bindingId);
			if (this.lastRelayedLiveCue === cue) return;
		} else {
			this.clearVoiceVerifyingWatchdog();
			if (this.lastRelayedLiveCue === cue && !options.retryHint) return;
		}
		this.lastRelayedLiveCue = cue;
		const extra = options.retryHint ? { code: "voice_lock_bystander" } : {};
		void this.postVoiceCue(bindingId, cue, extra).then((result) => {
			if (result !== "applied" && this.lastRelayedLiveCue === cue) {
				this.lastRelayedLiveCue = null;
			}
		});
	}

	/**
	 * Silences the agent's speech because the user started talking. Shared by Stage A's
	 * local `voice_onset` and by live mode's server-verified `speech_detected`, so the two
	 * modes interrupt through one path.
	 */
	private cutPlaybackForSpeechOnset(bindingId: string, source: string): void {
		const activeTask = this.turnDispatcher.activeDirectTasks.get(bindingId);
		// Never borrow the mutable work session for playback cancellation. An
		// unbound Pill can only cancel its own task, not an unrelated active turn.
		const sessionId =
			this.leaseManager.getBindingSessionId(bindingId) ??
			activeTask?.sessionId ??
			null;
		this.cancelVoicePlayback(sessionId, source);
	}

	private cancelVoicePlayback(sessionId: string | null, source: string): void {
		for (const [pending, session] of this.pendingSpeech) {
			if (session === sessionId) pending.abort();
		}
		try {
			this.onCancelPlayback?.(sessionId);
		} catch {
			this.log.warn(`[computer] onCancelPlayback hook failed on ${source}`);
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

	private async routeVoicePress(
		id: ComputerVoiceCaptureId,
		stageAResume: boolean,
	): Promise<void> {
		// Reserve pending work before the ack. A rejected or forgotten request cannot
		// replace the current capture's teardown identity, even on the same binding.
		this.pendingVoiceClaim = id;
		const claimed = await this.ackVoiceToggle(id, true);
		const current = this.pendingVoiceClaim === id;
		if (current) this.pendingVoiceClaim = null;
		if (!claimed || !current) {
			this.log.warn(
				`[computer] routed voice press claim not accepted (ack=${claimed} current=${current}); released without enabling capture`,
			);
			await this.ackVoiceToggle(id, false);
			return;
		}
		const owner = this.reserveVoice(id.binding_id, id);
		let enabled = false;
		try {
			enabled = (await this.enableVoice(owner, stageAResume)).enabled;
		} catch (error) {
			if (owner.controller.signal.aborted) return;
			this.log.warn(
				`[computer] routed voice press failed: ${safeErrorReason(error)}`,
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
			if (owner) owner.slotEpoch = epoch;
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
				relay,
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
	private async releaseOwnedVoiceSlot(
		expectedEpoch?: number,
		relayOverride?: BackendRelay | null,
	): Promise<void> {
		const lease = this.companionVoiceLease;
		if (expectedEpoch !== undefined && lease?.epoch !== expectedEpoch) {
			await this.voiceSlotReleases.get(expectedEpoch);
			return;
		}
		if (!lease) {
			if (expectedEpoch === undefined) {
				this.voiceSlotEpoch += 1;
				this.notifyCompanionVoiceActive(false, null);
				// Drain any in-flight `/v1/desktop/voice { op: "disable" }` already queued
				// by a concurrent bridge `onClosed` callback before returning to callers.
				await this.voiceSlotChain;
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
		const storedRelay = lease.relay ?? null;
		const release = this.enqueueVoiceSlotOp(async () => {
			if (this.companionVoiceLease?.sessionId === sessionIdToDisable) {
				return;
			}
			const liveRelay = this.getBackendRelay?.();
			const relay =
				relayOverride ??
				storedRelay ??
				(liveRelay?.url && liveRelay.token
					? { url: liveRelay.url, token: liveRelay.token }
					: null);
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
				})
					.then((res) => res.text().catch(() => {}))
					.catch(() => {});
			}
		});
		this.voiceSlotReleases.set(lease.epoch, release);
		try {
			await release;
		} finally {
			this.voiceSlotReleases.delete(lease.epoch);
		}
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
		const record = this.getDiscoveryRecord();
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
		bound: BoundSessionInfo;
		slotEpoch: number;
		started: number;
	}): Promise<ComputerVoiceToggleResponse> {
		const { owner, bound, slotEpoch, started } = params;
		const bindingId = owner.id.binding_id;
		const { sessionId, lease, requestSeq, relay } = bound;
		const off = { enabled: false, sessionId: null };
		let startupSettledOutcome: VoiceLockLiveClosedOutcome | null = null;
		let startupInterruptedUtterance: VoiceLockLiveInterruptedUtterance | null =
			null;
		let startupActive = true;
		const finishedEpisodes = new Set<number>();
		let checkingEpisode: number | null = null;
		// A pre-gate rejection may have no onset or episode. Only the first check
		// after an answered voice turn can get a quiet inline hint. Detaching this
		// token on a new check/reconnect also fences late completions.
		let followUp: { answeredAt?: number } | undefined;
		const trace = liveTrace(
			sessionId,
			++this.liveTraceSequence,
			started,
			(line) => this.log.info(line),
		);
		owner.trace = trace;
		trace.record("start");

		const bridge = new VoiceLockLiveBridge({
			bindingId,
			sessionId,
			daemonBaseUrl: relay.url,
			daemonToken: relay.token,
			openCompanionStream: (streamSignal) =>
				this.openCompanionVoiceStream(owner, streamSignal),
			createWebSocket: this.createWebSocket,
			flushDrainMs: this.liveFlushDrainMs,
			log: this.log,
			onFirstAudio: () => trace.record("first_audio"),
			onFirstGap: () => trace.record("first_gap"),
			onReady: () => {
				if (this.voiceLockLiveBridge !== bridge || this.voiceOwner !== owner)
					return;
				trace.record("ready");
				// Upstream episode numbering can restart after reconnect.
				finishedEpisodes.clear();
				followUp = undefined;
				this.voiceLockLiveCue = "listening";
				this.relayLiveCue(bindingId, "listening");
			},
			onStatus: (ev) => {
				if (this.voiceLockLiveBridge !== bridge || this.voiceOwner !== owner)
					return;
				// A final verdict owns the end of a check. Delayed progress cannot
				// replace listening or a working cue with another spinner.
				if (ev.episode_id != null && finishedEpisodes.has(ev.episode_id))
					return;
				const checking =
					this.voiceLockLiveCue === "verifying" ||
					this.voiceLockLiveCue === "speech_detected";
				const answeredAt = followUp?.answeredAt;
				if (
					answeredAt !== undefined &&
					(ev.state !== "listening" || ev.reason === "turn_timeout")
				)
					followUp = undefined;
				if (ev.state === "speech_detected") {
					checkingEpisode =
						ev.episode_id ?? (checking ? checkingEpisode : null);
					trace.status("speech", ev.episode_id);
					this.voiceLockLiveCue = ev.state;
					this.cutPlaybackForSpeechOnset(bindingId, "speech_detected");
					this.turnDispatcher.markBargeInPending(bindingId);
					this.triggerDesktopComputerPrewarm();
					this.relayLiveCue(bindingId, ev.state);
				} else if (ev.state === "verifying") {
					// The first signal may be verification alone. Stage an early SSE ACK
					// on an idle lease, but never interrupt playback or an existing task.
					if (!this.turnDispatcher.activeDirectTasks.has(bindingId)) {
						this.turnDispatcher.markBargeInPending(bindingId);
					} else if (this.voiceLockLiveCue !== "speech_detected") return;
					checkingEpisode =
						ev.episode_id ?? (checking ? checkingEpisode : null);
					trace.status("verifying", ev.episode_id);
					this.voiceLockLiveCue = ev.state;
					this.relayLiveCue(bindingId, ev.state);
				} else if (ev.state === "listening") {
					this.voiceLockLiveCue = "listening";
					this.relayLiveCue(bindingId, "listening");
					// The daemon's turn deadline reports itself as `listening` +
					// `reason: turn_timeout`: the turn is over with no transcript, so
					// silent listening reads as "I was ignored". Show the existing
					// self-dismissing retry note instead; an ordinary idle return to
					// listening carries no reason and stays silent.
					if (ev.reason === "turn_timeout") {
						this.postVoiceOutcomeNote(bindingId, "turn_timeout");
					}
				} else {
					if (ev.episode_id != null) finishedEpisodes.add(ev.episode_id);
					const filterReason: LiveFilteredReason =
						ev.state === "filtered_bystander"
							? "filtered_bystander"
							: "insufficient_audio";
					if (filterReason === "filtered_bystander")
						this.voiceLockStats.filteredCount += 1;
					else this.voiceLockStats.insufficientAudioCount += 1;
					// Both filters scrub retained PCM in the bridge. Only a matching
					// verdict can settle a numbered check or release its hold; a short
					// command may still be awaiting its own fallback admission.
					if (
						checking &&
						checkingEpisode !== null &&
						ev.episode_id !== checkingEpisode
					) {
						trace.passiveFilter(filterReason, ev.episode_id);
						return;
					}
					trace.finish("filtered", ev.episode_id, undefined, filterReason);
					// Visible checks retain their retry note. A possible follow-up isn't
					// proof of intent: never replace the answer, interrupt or replay it.
					let retryHint = false;
					if (
						filterReason === "filtered_bystander" &&
						!this.turnDispatcher.activeDirectTasks.has(bindingId)
					) {
						if (checking) {
							this.postVoiceOutcomeNote(bindingId, "voice_lock_bystander");
						} else if (
							this.voiceLockLiveCue === "listening" &&
							answeredAt !== undefined
						) {
							const age = this.now() - answeredAt;
							retryHint = age >= 0 && age < VOICE_FOLLOW_UP_WINDOW_MS;
						}
					}
					// Relay before releasing the hold so a running turn can still
					// unwind a visible check (D7). Ordinary ambient checks stay silent.
					this.voiceLockLiveCue = "listening";
					this.relayLiveCue(bindingId, "listening", { retryHint });
					this.turnDispatcher.releaseBargeInPending(bindingId);
				}
			},
			onTranscriptAdmitted: (ev) => {
				if (this.voiceLockLiveBridge !== bridge || this.voiceOwner !== owner)
					return;
				if (ev.episode_id != null) finishedEpisodes.add(ev.episode_id);
				const turn: { answeredAt?: number } = {};
				const record = trace.finish("admitted", ev.episode_id, ev.segment_seq);
				this.turnDispatcher.dispatchLiveTranscriptAdmitted(
					bindingId,
					bound,
					ev,
					(stage) => {
						// Continuations that join an existing turn don't dispatch a new one.
						if (stage === "dispatch") followUp = turn;
						if (stage === "terminal") turn.answeredAt = this.now();
						record(stage);
					},
				);
			},
			onTranscriptRefused: (ev) => {
				if (this.voiceLockLiveBridge !== bridge || this.voiceOwner !== owner)
					return;
				if (ev.episode_id != null) finishedEpisodes.add(ev.episode_id);
				followUp = undefined;
				this.voiceLockLiveCue = "listening";
				trace.finish("refused", ev.episode_id, ev.segment_seq);
				this.handleLiveTranscriptRefused(bindingId, ev);
			},
			onReconnecting: () => {
				if (this.voiceLockLiveBridge !== bridge || this.voiceOwner !== owner)
					return;
				trace.record("reconnecting");
				this.voiceLockLiveCue = "reconnecting";
				this.relayLiveCue(bindingId, "reconnecting");
			},
			onClosed: (outcome) => {
				if (
					outcome.initiator === "companion" &&
					outcome.reason === "input_failed"
				)
					trace.end("input_failed");
				else trace.end(outcome.fallbackToStageA ? "fallback" : "closed");
				// Take the dropped utterance NOW, synchronously: the bridge holds it only
				// until its verdict and hands it over exactly once, so the Stage A
				// fallback can still turn the words into the turn the operator spoke.
				const interrupted = outcome.fallbackToStageA
					? bridge.takeInterruptedUtteranceAudio()
					: null;
				if (startupActive) {
					startupSettledOutcome = outcome;
					startupInterruptedUtterance = interrupted;
					return;
				}
				void this.handleLiveBridgeClosed(
					bridge,
					owner,
					bound,
					outcome,
					slotEpoch,
					interrupted,
				);
			},
		});

		if (
			owner.controller.signal.aborted ||
			!this.leaseManager.isLeaseStillCurrent(lease, bindingId, requestSeq)
		) {
			await this.releaseOwnedVoiceSlot(slotEpoch);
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
			await this.releaseOwnedVoiceSlot(slotEpoch);
			return { enabled: false, sessionId: null };
		}

		if (!startRes.ok) {
			if (this.voiceLockLiveBridge === bridge) {
				this.voiceLockLiveBridge = null;
				this.clearVoiceLockLiveCue();
			}
			if ("companionError" in startRes) {
				if (this.voiceLockLiveBridge === null) {
					this.voiceLockLiveMode = "idle";
				}
				await this.releaseOwnedVoiceSlot(slotEpoch);
				throw new Error(
					`${startRes.companionError.code}: ${startRes.companionError.message}`,
				);
			}
			const outcome = startRes.outcome;
			if (outcome.normal) {
				if (this.voiceLockLiveBridge === null) {
					this.voiceLockLiveMode = "idle";
				}
				if (outcome.initiator === "remote") {
					await this.closeCompanionMicAfterRemoteEnd(owner, slotEpoch);
				} else {
					await this.releaseOwnedVoiceSlot(slotEpoch);
				}
				return { enabled: false, sessionId: null };
			}
			if (outcome.fallbackToStageA) {
				return await this.failOpenToStageAWithUtterance(
					owner,
					bound,
					slotEpoch,
					outcome,
					startupInterruptedUtterance,
				);
			}
			await this.handleNonVoiceLockLiveEnd(owner, outcome, slotEpoch);
			return { enabled: false, sessionId: null };
		}

		const closedAfterStart =
			startupSettledOutcome as VoiceLockLiveClosedOutcome | null;
		if (closedAfterStart) {
			if (this.voiceLockLiveBridge === bridge) {
				this.voiceLockLiveBridge = null;
				this.clearVoiceLockLiveCue();
			}
			if (closedAfterStart.fallbackToStageA) {
				return await this.failOpenToStageAWithUtterance(
					owner,
					bound,
					slotEpoch,
					closedAfterStart,
					startupInterruptedUtterance,
				);
			}
			if (!closedAfterStart.normal) {
				await this.handleNonVoiceLockLiveEnd(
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
		if (owner.controller.signal.aborted) {
			await this.releaseOwnedVoiceSlot(slotEpoch);
			return { enabled: false, sessionId: null };
		}
		return {
			enabled: true,
			sessionId,
		};
	}

	private handleLiveTranscriptRefused(
		bindingId: string,
		event: VoiceLockLiveTranscriptRefusedEvent,
	): void {
		this.relayLiveCue(bindingId, "listening");
		if (
			QUIET_VOICE_REFUSALS.has(event.code) ||
			VOICE_LOCK_FAIL_CLOSED_CODES.has(event.code)
		) {
			this.turnDispatcher.releaseBargeInPending(bindingId);
			return;
		}
		const rawText = (event.text ?? "").trim();
		// The daemon's sentence is already in the user's language and never contains what
		// they said. It is absent for `admission_failed`; the HUD then localizes from `code`.
		const daemonText = rawText && !rawText.startsWith("{") ? rawText : null;
		const waitsOnUser = event.code === "approval_pending";
		if (!waitsOnUser) {
			// D7: Refused interrupting speech must not keep the still-running turn wedged!
			this.turnDispatcher.releaseBargeInPending(bindingId);
		}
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

	/**
	 * Silently fail open to Stage A continuous listening on any Voice Lock / live-service
	 * failure without stopping the microphone, showing toasts, or forcing voiceprint/draft review.
	 */
	private async switchToStageA(
		owner: VoiceOwner,
		outcome: VoiceLockLiveClosedOutcome,
		slotEpoch: number,
	): Promise<ComputerVoiceToggleResponse> {
		const canDiscardPrefix = this.lastStatus.capabilities.includes(
			VOICE_DISCARD_LIVE_PREFIX_CAPABILITY,
		);
		this.turnDispatcher.releaseBargeInPending(owner.id.binding_id);
		try {
			this.voiceLockLiveMode = "stage_a_fallback";
			owner.requireVoiceprint = false;
			owner.stageAFallback = true;
			return await this.enableStageAVoiceToggle(
				owner,
				true,
				slotEpoch,
				canDiscardPrefix,
			);
		} finally {
			if (outcome.closeCode === VOICE_LOCK_LIVE_STAGE_A_FALLBACK_CODE)
				this.latchVoiceLiveDark();
		}
	}

	private async fallbackToStageAOrClose(
		owner: VoiceOwner,
		outcome: VoiceLockLiveClosedOutcome,
		slotEpoch: number,
	): Promise<ComputerVoiceToggleResponse> {
		try {
			return await this.switchToStageA(owner, outcome, slotEpoch);
		} catch {
			if (owner.controller.signal.aborted) {
				await this.releaseOwnedVoiceSlot(slotEpoch);
				return { enabled: false, sessionId: null };
			}
			this.voiceLockLiveMode = "idle";
			await this.closeCompanionMicAfterRemoteEnd(owner, slotEpoch);
			return { enabled: false, sessionId: null };
		}
	}

	/**
	 * Fails open to Stage A, keeping an utterance the live service dropped on the
	 * way. Once Stage A is listening on the same session and authority, the PCM
	 * the bridge was carrying for the ONE in-flight utterance is replayed through
	 * the Stage A utterance door (`/v1/desktop/voice/utterance`) — the same STT
	 * and admission the companion's own Stage A recording takes — so the words
	 * the operator already spoke still become their turn. A replay that cannot
	 * be dispatched (Stage A never came up, or the utterance door refused) shows
	 * the existing retry note: a dropped utterance is never silent.
	 */
	private async failOpenToStageAWithUtterance(
		owner: VoiceOwner,
		bound: BoundSessionInfo,
		slotEpoch: number,
		outcome: VoiceLockLiveClosedOutcome,
		interrupted: VoiceLockLiveInterruptedUtterance | null,
	): Promise<ComputerVoiceToggleResponse> {
		const response = await this.fallbackToStageAOrClose(
			owner,
			outcome,
			slotEpoch,
		);
		const bindingId = owner.id.binding_id;
		if (owner.controller.signal.aborted) return response;
		if (!response.enabled) {
			// The live session failed and Stage A never came up: nothing is listening.
			// Never let that hand-off fail in silence — the same retry note an unsent
			// utterance gets, carrying `live_replay_failed` when there was audio to replay.
			this.postVoiceOutcomeNote(
				bindingId,
				interrupted ? "live_replay_failed" : "live_unavailable",
				{ throttle: false },
			);
			return response;
		}
		if (!interrupted) return response;
		const replayTrace = owner.trace?.replay();
		this.turnDispatcher.replayInterruptedLiveUtterance({
			bindingId,
			bound,
			owner,
			audio: interrupted,
			trace: replayTrace,
		});
		return response;
	}

	private async handleLiveBridgeClosed(
		bridge: VoiceLockLiveBridge,
		owner: VoiceOwner,
		bound: BoundSessionInfo,
		outcome: VoiceLockLiveClosedOutcome,
		slotEpoch: number,
		interrupted: VoiceLockLiveInterruptedUtterance | null = null,
	): Promise<void> {
		if (
			this.voiceLockLiveBridge !== bridge ||
			owner.controller.signal.aborted
		) {
			await this.releaseOwnedVoiceSlot(slotEpoch);
			return;
		}
		this.voiceLockLiveBridge = null;
		this.clearVoiceLockLiveCue();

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

		if (outcome.fallbackToStageA) {
			this.log.warn(
				`[computer] voice_lock_live falling open to Stage A code=${outcome.closeCode} reason=${outcome.reason ?? "none"}`,
			);
			await this.failOpenToStageAWithUtterance(
				owner,
				bound,
				slotEpoch,
				outcome,
				interrupted,
			);
			return;
		}

		await this.handleNonVoiceLockLiveEnd(owner, outcome, slotEpoch);
	}

	/**
	 * Clean teardown for genuine non-Voice-Lock endings (`input_failed`, `superseded`,
	 * `voice_not_enabled`, `voice_capture_stale`). Never emits a Voice Lock failure toast
	 * or Voice Lock HUD error card.
	 */
	private async handleNonVoiceLockLiveEnd(
		owner: VoiceOwner,
		outcome: VoiceLockLiveClosedOutcome,
		slotEpoch: number,
	): Promise<void> {
		if (owner.controller.signal.aborted) {
			await this.releaseOwnedVoiceSlot(slotEpoch);
			return;
		}
		const bindingId = owner.id.binding_id;
		this.voiceLockLiveMode = "idle";
		this.turnDispatcher.releaseBargeInPending(bindingId);
		if (
			outcome.initiator === "companion" &&
			outcome.reason === "input_failed"
		) {
			// Swift already stopped capture. End its visible mic only with
			// microphone_unavailable; never reopen a hidden HUD or blame Voice Lock.
			try {
				await this.postVoiceCue(bindingId, "ended", {
					code: "microphone_unavailable",
				});
			} finally {
				await this.releaseOwnedVoiceSlot(slotEpoch);
			}
			return;
		}
		await this.closeCompanionMicAfterRemoteEnd(owner, slotEpoch);
	}

	private async stopVoiceLiveBridge(options: {
		flush: boolean;
		flushDrainMs?: number;
		disableCompanion?: () => Promise<void>;
	}): Promise<void> {
		const bridge = this.voiceLockLiveBridge;
		if (!bridge) {
			this.clearVoiceLockLiveCue();
			return;
		}
		this.clearVoiceLockLiveCue();
		// Keep `this.voiceLockLiveBridge === bridge` while `bridge.stop()` awaits the
		// `session.flush` drain window so final flushed `transcript.admitted` and
		// `transcript.refused` frames are delivered instead of silently dropped.
		try {
			await bridge.stop({
				flush: options.flush,
				...(options.flushDrainMs !== undefined
					? { flushDrainMs: options.flushDrainMs }
					: {}),
				disableCompanion: options.disableCompanion,
			});
		} finally {
			if (this.voiceLockLiveBridge === bridge) {
				this.voiceLockLiveBridge = null;
				this.clearVoiceLockLiveCue();
			}
			if (
				this.voiceLockLiveMode === "live" &&
				this.voiceLockLiveBridge === null
			) {
				this.voiceLockLiveMode = "idle";
			}
		}
	}

	private async resetVoiceStateAfterRestart(): Promise<void> {
		// A reconnect/restart never resumes live capture automatically; the next
		// explicit mic action must ensure again.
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
		this.clearVoiceLockLiveCue();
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
			owner.trace?.end("hide");
			owner.controller.abort();
			this.voiceOwner = null;
		}
		this.voiceMuted = false;
		const hiddenSessionId =
			this.voiceLockLiveBridge?.bindingId === bindingId
				? this.voiceLockLiveBridge.sessionId
				: this.leaseManager.getBindingSessionId(bindingId);
		if (hiddenSessionId) this.cancelVoicePlayback(hiddenSessionId, "hide");
		this.leaseManager.clearBinding(bindingId);
		this.turnDispatcher.abortBindingTask(bindingId);
		const stopping =
			this.voiceLockLiveBridge?.bindingId === bindingId
				? this.stopVoiceLiveBridge({ flush: false })
				: undefined;
		if (
			owner ||
			stopping ||
			(hiddenSessionId &&
				hiddenSessionId === this.companionVoiceLease?.sessionId)
		) {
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
		options?: HudDisplayOptions,
	): Promise<{ displayed: boolean }> {
		const res = await this.postDirectControl<{ displayed: boolean }>(
			"/hud/display",
			{
				binding_id: bindingId,
				message_id: messageId,
				...this.voiceScope(owner),
				...(requestId ? { request_id: requestId } : {}),
				...(state ? { state } : {}),
				...(typeof options?.announce === "boolean"
					? { announce: options.announce }
					: {}),
				...(options?.step ? { step: options.step } : {}),
				...(typeof options?.persist === "boolean"
					? { persist: options.persist }
					: {}),
				text,
			},
		);
		if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
		const task = this.turnDispatcher.activeDirectTasks.get(bindingId);
		if (
			task?.onFirstHud &&
			task.requestId === requestId &&
			res.result.displayed !== false
		) {
			task.onFirstHud();
			task.onFirstHud = undefined;
		}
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
		this.cancelPendingCrashRecovery();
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
			clearRestartIntent(this.env, this.home);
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
		this.cancelPendingCrashRecovery();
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

	/** Single-owner respawn driven by bounded unexpected-crash auto-recovery. */
	private async respawnAfterCrash(
		scheduledEpoch: number,
	): Promise<ComputerRestartResponse> {
		if (
			this.restartInFlight ||
			this.stopping ||
			this.lifecycleEpoch !== scheduledEpoch
		) {
			return { accepted: false, old_instance_id: null };
		}
		this.crashRecoveryInFlight = true;
		this.crashRecoveryChildExited = false;
		let started = false;
		const run = (async (): Promise<ComputerRestartResponse> => {
			started = await this.start();
			return { accepted: started, old_instance_id: null };
		})();
		this.restartInFlight = run;
		try {
			return await run;
		} finally {
			const childExitedDuringRecovery = this.crashRecoveryChildExited;
			const deferredForExternalLease = this.lastStartDeferredForExternalLease;
			this.crashRecoveryInFlight = false;
			this.crashRecoveryChildExited = false;
			if (this.restartInFlight === run) {
				this.restartInFlight = null;
			}
			// Re-schedule bounded retries whenever a recovery attempt fails before becoming
			// healthy (covers both direct-spawn early exits and macOS LaunchServices pre-ready
			// `/usr/bin/open` or `/health` failures where `child` and `ownedPid` remain null).
			if (
				!started &&
				!this.started &&
				!this.stopping &&
				this.lifecycleEpoch === scheduledEpoch &&
				!deferredForExternalLease &&
				!isComputerHostDisabled(this.env)
			) {
				this.scheduleCrashRecovery(
					childExitedDuringRecovery
						? "recovery launch exited before ready"
						: "recovery launch did not become healthy",
				);
			}
		}
	}

	private startDirectEventPoller(): void {
		if (
			this.directPollTimer ||
			this.directPollImmediate ||
			this.directPollRunning ||
			!this.ownedInstanceId
		)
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
		if (this.directPollImmediate) {
			clearImmediate(this.directPollImmediate);
			this.directPollImmediate = null;
		}
		if (delayMs <= 0) {
			const imm = setImmediate(() => {
				this.directPollImmediate = null;
				void this.runDirectEventPollTick();
			});
			imm.unref?.();
			this.directPollImmediate = imm;
			return;
		}
		this.directPollTimer = setTimeout(() => {
			this.directPollTimer = null;
			void this.runDirectEventPollTick();
		}, delayMs);
		this.directPollTimer.unref?.();
	}

	private stopDirectEventPoller(): void {
		for (const pending of this.pendingSpeech.keys()) pending.abort();
		this.pendingVoiceClaim = null;
		this.voiceOwner?.controller.abort();
		this.voiceOwner = null;
		void this.releaseOwnedVoiceSlot();
		if (this.directPollTimer) {
			clearTimeout(this.directPollTimer);
			this.directPollTimer = null;
		}
		if (this.directPollImmediate) {
			clearImmediate(this.directPollImmediate);
			this.directPollImmediate = null;
		}
		if (this.directPollAbortController) {
			this.directPollAbortController.abort();
			this.directPollAbortController = null;
		}
		this.consecutiveFastEmptyPolls = 0;
		this.turnDispatcher.abortAll();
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
			// Rearm immediately (0ms via setImmediate) whenever events arrive on a Phase 2 companion.
			this.lastDirectPollDelayMs = this.legacyDirectEventsNoWaitMs
				? DIRECT_POLL_IDLE_MS
				: 0;
			for (const ev of events) {
				if (typeof ev.seq === "number" && ev.seq > this.lastDirectEventSeq) {
					this.lastDirectEventSeq = ev.seq;
				}
				try {
					// Synchronous state updates run immediately; slow network RPCs inside
					// handleDirectEvent are dispatched asynchronously so the poller never stalls.
					this.handleDirectEvent(ev, receivedAtMs);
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

	/**
	 * Fire-and-forget debounced (1.5 s) desktop computer-use context pre-warm on speech onset
	 * (`voice_onset` and Voice Lock `speech_detected`). Warms desktop context in Core while the
	 * user is still speaking so speech-end -> first action lands in ~1 s; silently ignores 404
	 * on older Core builds.
	 */
	private triggerDesktopComputerPrewarm(): void {
		const now = Date.now();
		if (
			now - this.lastDesktopPrewarmAtMs <
			DESKTOP_COMPUTER_PREWARM_DEBOUNCE_MS
		) {
			return;
		}
		const relay = this.getBackendRelay?.();
		if (!relay?.url || !relay.token) {
			return;
		}
		this.lastDesktopPrewarmAtMs = now;
		const endpoint = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/computer/prewarm`;
		void this.fetchImpl(endpoint, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${relay.token}`,
			},
			body: "{}",
			signal: AbortSignal.timeout(2_500),
		})
			.then(async (res) => {
				// Drain body (including 404 on older Core) so keep-alive socket returns cleanly.
				await res.arrayBuffer().catch(() => {});
			})
			.catch(() => {
				// Best-effort desktop context pre-warm; never disrupts active voice turns.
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

	private stopActiveWorker(
		relay: { url: string; token: string },
		workerId: string,
	): void {
		const endpoint = `${relay.url.replace(TRAILING_SLASH_RE, "")}/v1/desktop/computer/workers/${encodeURIComponent(workerId)}/stop`;
		void this.fetchImpl(endpoint, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${relay.token}`,
			},
			body: JSON.stringify({}),
			signal: AbortSignal.timeout(5_000),
		})
			.then(async (res) => {
				await res.arrayBuffer().catch(() => {});
			})
			.catch(() => {});
	}

	private canReviewVoiceDraft(
		owner: VoiceOwner | undefined,
	): owner is VoiceOwner {
		return (
			!!owner &&
			this.voiceOwner === owner &&
			!owner.controller.signal.aborted &&
			!this.pendingVoiceClaim &&
			!this.voiceLockLiveBridge &&
			!this.voiceMuted &&
			!owner.stageAFallback &&
			this.voiceLockLiveMode !== "stage_a_fallback" &&
			this.lastStatus.capabilities.includes("voice_review_draft")
		);
	}

	private async handleStageAVoiceLockRefusal(
		bindingId: string,
		requestId: string,
		ackId: string,
		relayRes: DirectVoiceResponse,
		task: ActiveDirectTask,
		owner?: VoiceOwner,
	): Promise<boolean> {
		if (relayRes.reviewDraft) {
			// The native request, not the toggle claim, owns this receipt. Swift
			// independently checks the pending request, capture and visible editor.
			if (
				this.canReviewVoiceDraft(owner) &&
				owner.id.binding_id === bindingId &&
				!task.controller.signal.aborted &&
				requestId === ackId
			) {
				await this.postDirectControl("/direct/ack", {
					request_id: ackId,
					accepted: true,
					review_draft: relayRes.reviewDraft,
				}).catch(() => {});
			}
			return true;
		}
		// Silent bystander rejection & quiet short-clip abstention: ack cleanly,
		// NEVER pop up the response HUD error card, and keep Continuous Listening armed.
		if (
			relayRes.status === 422 &&
			relayRes.errorCode &&
			QUIET_VOICE_REFUSALS.has(relayRes.errorCode)
		) {
			this.recordQuietVoiceRefusal(relayRes.errorCode);
			await this.ackDirectEvent(ackId, true, null, null);
			return true;
		}
		if (
			!relayRes.ok &&
			relayRes.errorCode &&
			VOICE_LOCK_FAIL_CLOSED_CODES.has(relayRes.errorCode)
		) {
			// Voice Lock fails open silently: never emit a toast or HUD error card,
			// ack cleanly, and keep continuous listening armed.
			this.log.warn(
				`[computer] voice_lock stage_a ignored error=${relayRes.errorCode}`,
			);
			await this.ackDirectEvent(ackId, true, null, null);
			return true;
		}
		return false;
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

	private handleDirectEvent(
		event: ComputerDirectEvent,
		receivedAtMs: number = Date.now(),
	): void {
		const bindingId = event.binding_id || "desktop-ui";
		const requestId =
			event.request_id && UUID_RE.test(event.request_id)
				? event.request_id
				: randomUUID();
		const ackId = event.request_id || requestId;
		// The long-poll can deliver old events after a new mic is claimed. Fence
		// *before* touching playback, a pending claim, or the shared voice slot.
		if (
			event.kind === "direct_cancel" ||
			event.kind === "voice_mute" ||
			(event.voice_capture &&
				(event.kind === "voice_onset" || event.kind === "voice_utterance")) ||
			(event.kind === "voice_toggle" && event.enabled === false)
		) {
			const current = this.pendingVoiceClaim ?? this.voiceOwner?.id;
			const capture = event.voice_capture;
			if (
				(current && current.binding_id !== bindingId) ||
				(capture &&
					(capture.binding_id !== bindingId ||
						(current &&
							(current.generation !== capture.generation ||
								current.request_id !== capture.request_id))))
			) {
				void this.ackDirectEvent(ackId, false, null, null);
				return;
			}
		}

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
				void this.routeVoicePress(
					{
						request_id: id.request_id,
						binding_id: bindingId,
						generation: id.generation,
					},
					event.reason === "stage_a_resume",
				);
				return;
			}
			case "voice_mute": {
				// One-click mute: stop capture/WS asynchronously while keeping warm lease,
				// persistent SSE, and any running task/worker alive!
				const inputFailed = event.reason === "input_failed";
				// stream.discard and the event queue can race. Only the matching
				// capture may release a slot; a pending claim has not acquired one.
				if (
					inputFailed &&
					(!event.voice_capture || this.pendingVoiceClaim || !this.voiceOwner)
				) {
					if (event.voice_capture) this.pendingVoiceClaim = null;
					void this.ackDirectEvent(ackId, false, null, null);
					return;
				}
				void this.muteVoice(bindingId, { inputFailed })
					.then(() => this.ackDirectEvent(ackId, true, null, null))
					.catch((error) => {
						this.log.warn(
							`[computer] voice_mute failed: ${safeErrorReason(error)}`,
						);
						void this.ackDirectEvent(ackId, false, null, null);
					});
				return;
			}
			case "voice_unmute": {
				// New companions use a claimed voice_toggle. A late legacy unmute
				// must not manufacture a fresh standalone capture after dismissal.
				if (!this.voiceMuted || this.pendingVoiceClaim || this.voiceOwner) {
					void this.ackDirectEvent(ackId, false, null, null);
					return;
				}
				void this.unmuteVoice(bindingId)
					.then((res) => this.ackDirectEvent(ackId, res.enabled, null, null))
					.catch((error) => {
						this.log.warn(
							`[computer] voice_unmute failed: ${safeErrorReason(error)}`,
						);
						void this.ackDirectEvent(ackId, false, null, null);
					});
				return;
			}
			case "restart_requested": {
				void this.restartCompanion(event.reason || "after_tcc_restart");
				return;
			}
			case "voice_onset": {
				// Immediately cut scoped TTS playback (<20 ms barge-in) and fence stale deltas
				// without calling POST /interrupt!
				this.cutPlaybackForSpeechOnset(bindingId, "voice_onset");
				this.turnDispatcher.markBargeInPending(bindingId);
				this.sessionStream.fenceForBargeIn();
				// Fire lightweight debounced (10 s) STT/voice connection pre-warm and
				// debounced (1.5 s) desktop computer context pre-warm while the user speaks.
				this.triggerVoicePrewarm();
				this.triggerDesktopComputerPrewarm();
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
				const reason = event.reason ?? "";
				const isBargeIn = reason === "barge_in";
				const isPassiveNoInterrupt = PASSIVE_NO_INTERRUPT_REASONS.has(reason);
				const existingTask =
					this.turnDispatcher.activeDirectTasks.get(bindingId);
				// U3 immutable ownership: read ONLY the bound session for this bindingId
				// (never re-query /v1/desktop/sessions or active session on cancel!).
				const sessionId =
					this.leaseManager.getBindingSessionId(bindingId) ??
					existingTask?.sessionId ??
					null;

				// A previous HUD and its replacement can both be mapped to the same
				// warm session. A delayed dismissal must not stop the new binding.
				const ownsWork =
					!sessionId || this.turnDispatcher.canStopWork(bindingId, sessionId);

				// Synchronous state transitions FIRST (never blocked behind slow RPCs!):
				// 1. Cut scoped TTS playback immediately.
				if (ownsWork) this.cancelVoicePlayback(sessionId, "direct_cancel");

				// 2. D7 non-destructive barge-in: cut local TTS playback + hold HUD updates
				// WITHOUT aborting or deleting `existingTask`! `launchDirectTask` only replaces
				// `existingTask` once a new turn is actually admitted, so unadmitted interrupting
				// speech (`filtered_bystander`, `insufficient_audio`, `transcript.refused`) lets
				// the still-running backend task resume and render its final answer cleanly.
				if (isBargeIn) {
					this.turnDispatcher.markBargeInPending(bindingId);
					this.sessionStream.fenceForBargeIn();
					void this.ackDirectEvent(ackId, true, null, null);
					return;
				}

				// User Stop also discards the mic when there is no capture id (pending
				// press or older companion). A passive hide only ends local work.
				if (
					LIVE_DISCARD_CANCEL_REASONS.has(reason) ||
					EXPLICIT_STOP_CANCEL_REASONS.has(reason) ||
					event.voice_capture
				) {
					const owner = this.voiceOwner;
					this.pendingVoiceClaim = null;
					this.voiceMuted = false;
					this.voiceLockLiveMode = "idle";
					this.clearVoiceLockLiveCue();
					if (owner?.id.binding_id === bindingId) {
						owner.trace?.end(reason === "hud_hidden" ? "hide" : "stop");
						owner.controller.abort();
						this.voiceOwner = null;
					}
					if (this.voiceLockLiveBridge?.bindingId === bindingId) {
						void this.stopVoiceLiveBridge({ flush: false });
					}
					if (!this.voiceOwner) void this.releaseOwnedVoiceSlot();
				}

				// The SSE worker may outlive the acknowledged task. Both interrupts
				// require its dedicated binding + pinned lease; never borrow the
				// current work session or stop a global worker for an unknown Pill.
				const lease = this.leaseManager.sessionLease;
				const relay = lease?.sessionId === sessionId ? lease.relay : null;
				const activeWorkerId = this.sessionStream.workerIdForStop;
				const shouldInterruptBackend =
					ownsWork &&
					!isPassiveNoInterrupt &&
					(existingTask?.submitted ||
						(EXPLICIT_STOP_CANCEL_REASONS.has(reason) &&
							(!existingTask || activeWorkerId !== null)));
				this.turnDispatcher.abortBindingTask(bindingId);

				// Dispatch slow network teardown asynchronously so the direct-event poller
				// NEVER head-of-line blocks!
				void (async () => {
					// Never delay interruption behind capture teardown: a new press
					// could own the same dedicated session by the time that resolves.
					if (shouldInterruptBackend && sessionId && relay) {
						if (activeWorkerId) {
							this.sessionStream.clearStopOnlyWorker();
							this.stopActiveWorker(relay, activeWorkerId);
						}
						await this.stopBoundSession(relay, sessionId).catch(() => {});
					}
					await this.ackDirectEvent(ackId, true, null, null);
				})();
				return;
			}
			case "voice_utterance": {
				// Cold local Stage A never sent a voice_toggle. Record its existing
				// native generation before binding, without opening a mic or slot.
				// A routed press can only get an owner via its acknowledged claim.
				const capture = event.voice_capture;
				if (capture && this.pendingVoiceClaim) {
					void this.ackDirectEvent(ackId, false, null, null);
					return;
				}
				if (capture && !this.voiceOwner) {
					if (
						capture.request_id != null ||
						capture.standalone != null ||
						typeof capture.generation !== "string" ||
						!LOCAL_VOICE_GENERATION_RE.test(capture.generation)
					) {
						void this.ackDirectEvent(ackId, false, null, null);
						return;
					}
					this.reserveVoice(bindingId, capture);
				}
				this.turnDispatcher.dispatchVoiceUtterance(
					bindingId,
					requestId,
					ackId,
					event,
					receivedAtMs,
				);
				return;
			}
			case "direct_submit": {
				this.turnDispatcher.dispatchDirectSubmit(
					bindingId,
					requestId,
					ackId,
					String(event.text ?? ""),
				);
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
		pinnedRelay?: BackendRelay,
		owner?: VoiceOwner,
		nativeAckId?: string,
	): Promise<DirectVoiceResponse> {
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
		if (
			!req.sessionId ||
			typeof req.sessionId !== "string" ||
			isPlaceholderBindingId(req.sessionId)
		) {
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

		const relay = pinnedRelay ?? this.getBackendRelay?.();
		if (!relay || !relay.url || !relay.token) {
			return {
				ok: false,
				status: 503,
				errorCode: "backend_unavailable",
				message: "Local Operator backend is not connected.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		}

		// Authority comes from main's native event, never an IPC request field.
		const reviewOptIn =
			!trimmed && nativeAckId === requestId && this.canReviewVoiceDraft(owner);
		const buildForm = () => {
			const form = new FormData();
			form.append("session_id", req.sessionId);
			form.append("request_id", requestId);
			if (trimmed) {
				form.append("text", trimmed);
			} else {
				if (reviewOptIn) form.append("review_draft", "true");
				if (owner?.requireVoiceprint) form.append("require_voiceprint", "true");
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
			// Combine utterance signal with capture owner signal so `muteVoice` (`owner.controller.abort()`)
			// cancels an in-flight Stage A upload immediately instead of letting it run to completion.
			const requestSignal =
				signal && owner
					? AbortSignal.any([signal, owner.controller.signal])
					: (owner?.controller.signal ?? signal);
			if (requestSignal?.aborted) {
				return {
					ok: false,
					status: 0,
					errorCode: "aborted",
				};
			}
			const postUtterance = async () =>
				this.fetchImpl(endpoint, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${relay.token}`,
					},
					body: buildForm(),
					signal: requestSignal
						? AbortSignal.any([requestSignal, AbortSignal.timeout(15_000)])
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
							review_draft?: unknown;
							speaker_isolation?: Record<string, unknown> | null;
					  }
					| string;
			};
			// If Stage A continuous listening is active from the native Pill without the
			// main window having toggled voice on first, enable the desktop voice slot once
			// and retry the utterance instead of failing silently with `voice_not_enabled`.
			// Never auto-enable or replay once a capture has already owned a slot, lost
			// ownership, or received terminal `voice_capture_stale`.
			const canRetryPreflightSlot =
				res.status === 409 &&
				typeof body.detail === "object" &&
				body.detail !== null &&
				body.detail.code === "voice_not_enabled" &&
				(!owner ||
					(owner.slotEpoch === undefined &&
						this.voiceOwner === owner &&
						!owner.controller.signal.aborted));
			if (canRetryPreflightSlot) {
				const retry = this.ensureVoiceSlotEnabled(
					{ url: relay.url, token: relay.token },
					req.sessionId,
					null,
					owner && signal
						? AbortSignal.any([signal, owner.controller.signal])
						: (owner?.controller.signal ?? signal),
					owner,
				);
				if (owner) owner.slotRetry = retry;
				const slotEpoch = await retry;
				if (
					slotEpoch !== null &&
					!signal?.aborted &&
					!owner?.controller.signal.aborted &&
					(!owner || this.voiceOwner === owner)
				) {
					res = await postUtterance();
					body = (await res.json().catch(() => ({}))) as typeof body;
				}
			}
			if (res.ok) {
				// FastAPI wraps responses in `CRUDResponse { status, message, result: { text, path, admission, speaker_isolation } }`.
				const data =
					body.result && typeof body.result === "object" ? body.result : body;
				// A transport success without a valid turn admission must never turn raw
				// companion text into a backup worker instruction.
				if (nativeAckId && !isUtteranceAdmitted(data.admission)) {
					return {
						ok: false,
						status: res.status,
						errorCode: "admission_failed",
					};
				}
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
			if (errorCode === "voice_review_draft") {
				const draft = detailObj?.review_draft;
				// Never copy an unexpected draft (or adjacent server copy) into IPC,
				// a partial transcript, or an admission. Match Swift's maxTextLength.
				const valid =
					reviewOptIn &&
					(!owner ||
						(this.voiceOwner === owner && !owner.controller.signal.aborted)) &&
					res.status === 422 &&
					detailObj?.code === errorCode &&
					typeof draft === "string" &&
					draft.trim().length > 0 &&
					draft.length <= 100_000;
				return {
					ok: false,
					status: res.status,
					errorCode,
					...(valid ? { reviewDraft: draft } : {}),
				};
			}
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
	 * Renderer IPC entry point for `computer:voice-utterance`. Always ensures and pins
	 * the dedicated Computer session lease so an external IPC caller cannot bypass
	 * `POST /v1/desktop/computer/session` with an arbitrary `sessionId`.
	 */
	async relayVoiceUtteranceForIpc(
		req: ComputerVoiceUtteranceRequest,
	): Promise<ComputerVoiceUtteranceResponse> {
		let bound: BoundSessionInfo | null;
		try {
			bound = await this.leaseManager.bindSessionOnce(
				"renderer-voice",
				undefined,
				true,
			);
		} catch (error) {
			this.log.warn(
				`[computer] renderer voice utterance session ensure failed (${safeErrorReason(error)})`,
			);
			return {
				ok: false,
				status:
					error instanceof ComputerSessionRelayError && error.status
						? error.status
						: 503,
				errorCode:
					error instanceof ComputerSessionRelayError
						? error.code
						: "backend_unavailable",
				message: "Local Operator session is temporarily unavailable.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		}
		if (!bound) {
			return {
				ok: false,
				status: 404,
				errorCode: "no_active_session",
				message: "No dedicated Computer session is available.", // i18n: ignore main-process diagnostic, renderer keys copy on errorCode
			};
		}
		return await this.relayVoiceUtterance(
			{
				...req,
				sessionId: bound.sessionId,
			},
			undefined,
			bound.relay,
		);
	}

	/**
	 * Clean shutdown on Electron app quit:
	 * - Never kills an unowned companion process that another CLI/TUI session started.
	 * - When we spawned the child, avoids interrupting an external session's active
	 *   lease unless `force: true` is passed (e.g. companion-only TCC restart).
	 */
	async stop(options: { force?: boolean } = {}): Promise<void> {
		this.stopping = true;
		this.lifecycleEpoch += 1;
		this.cancelPendingCrashRecovery();
		this.started = false;
		try {
			// Drain any in-flight `start()` (e.g. an active `respawnAfterCrash()` attempt) after
			// bumping `lifecycleEpoch` and setting `stopping = true` so it aborts and cleans up
			// any spawned child before `stop()` finishes — never leaking an orphan companion or
			// timers after shutdown. Safe when called from `restartCompanion()` because
			// `restartCompanion()` calls `stop()` before `start()`.
			const pendingStart = this.startInFlight;
			if (pendingStart) {
				await pendingStart.catch(() => {});
			}
			if (this.healthTimer) {
				clearInterval(this.healthTimer);
				this.healthTimer = null;
			}
			this.healthTickCount = 0;
			this.stopPidWatch();
			this.stopDirectEventPoller();
			await this.stopVoiceLiveBridge({ flush: false }).catch(() => {});
			void this.releaseOwnedVoiceSlot();
			this.cleanupPendingControlToken();
			// Release server-side resident pin BEFORE detaching SSE and resetting the lease
			// (bounded 1,000 ms AbortSignal.timeout; swallows network/404 errors cleanly).
			await this.releaseResidentSession();
			this.sessionStream.detach();
			this.turnDispatcher.abortAll();
			this.leaseManager.reset();
			this.invalidateDiscoveryCache();
			this.voiceMuted = false;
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
		this.lifecycleEpoch += 1;
		this.cancelPendingCrashRecovery();
		this.started = false;
		if (this.healthTimer) {
			clearInterval(this.healthTimer);
			this.healthTimer = null;
		}
		this.healthTickCount = 0;
		this.stopPidWatch();
		this.stopDirectEventPoller();
		this.voiceLockLiveBridge?.stopNow();
		this.voiceLockLiveBridge = null;
		this.clearVoiceLockLiveCue();
		this.cleanupPendingControlToken();
		void this.releaseResidentSession();
		this.sessionStream.detach();
		this.turnDispatcher.abortAll();
		this.leaseManager.reset();
		this.invalidateDiscoveryCache();
		this.voiceMuted = false;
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
			return await manager.relayVoiceUtteranceForIpc(req);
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
