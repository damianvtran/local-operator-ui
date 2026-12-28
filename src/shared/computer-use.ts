/**
 * Shared vocabulary for Local Operator Computer (`proto: 1`): IPC channel
 * names, platform defaults, shortcut validation/conflict rules, and status
 * contracts shared across main, preload, and renderer Settings surfaces.
 *
 * Pure and Electron-free so desktop/unit tests can exercise every rule across
 * all three platforms in process.
 */

import { DEFAULT_QUICK_SEND_VALUE, isFunctionKeyToken } from "./mini-view";

export const COMPUTER_PROTO_VERSION = 1;
export const COMPUTER_BUNDLE_ID = "com.local-operator.computer";
export const COMPUTER_PRODUCT_NAME = "Local Operator Computer";
export const COMPUTER_MACOS_APP_NAME = "Local Operator Computer.app";
export const COMPUTER_MACOS_EXECUTABLE = "LocalOperatorComputer";
export const COMPUTER_RUST_BINARY_UNIX = "local-operator-computer";
export const COMPUTER_RUST_BINARY_WIN = "local-operator-computer.exe";

export const COMPUTER_PROBE_FLAG = "--lo-computer-probe";
export const COMPUTER_PROBE_MARKER = "LOCAL_OPERATOR_COMPUTER_PROBE";

/**
 * Default Computer companion shortcut per platform:
 * - macOS: `alt+space` (two keys clear of Spotlight `meta+space`; offered
 *   explicitly at setup rather than silent takeover, per Native UX spec §1)
 * - Windows/Linux: `ctrl+space` (never claims `alt+space`, which opens the
 *   native Win32/X11 window system menu).
 */
export const DEFAULT_COMPUTER_SHORTCUT_BY_PLATFORM = {
	darwin: "alt+space",
	win32: "ctrl+space",
	linux: "ctrl+space",
} as const;

const DEFAULT_COMPUTER_PLATFORM: string =
	typeof process !== "undefined" && typeof process.platform === "string"
		? process.platform
		: "linux";

export function defaultComputerShortcut(
	platform: NodeJS.Platform | string = DEFAULT_COMPUTER_PLATFORM,
): string {
	if (platform === "darwin") {
		return DEFAULT_COMPUTER_SHORTCUT_BY_PLATFORM.darwin;
	}
	if (platform === "win32") {
		return DEFAULT_COMPUTER_SHORTCUT_BY_PLATFORM.win32;
	}
	return DEFAULT_COMPUTER_SHORTCUT_BY_PLATFORM.linux;
}

/** IPC channels exposed strictly to the trusted main-window renderer. */
export const COMPUTER_IPC_CHANNELS = {
	status: "computer:status",
	statusChanged: "computer:status-changed",
	shortcutGet: "computer:shortcut-get",
	shortcutValidate: "computer:shortcut-validate",
	shortcutTest: "computer:shortcut-test",
	shortcutSave: "computer:shortcut-save",
	shortcutChanged: "computer:shortcut-changed",
	permissionsGuide: "computer:permissions-guide",
	approveAndGuide: "computer:approveAndGuide",
	blocklistGet: "computer:blocklist-get",
	blocklistAdd: "computer:blocklist-add",
	blocklistRemove: "computer:blocklist-remove",
	blocklistReset: "computer:blocklist-reset",
	blocklistFolder: "computer:blocklist-folder",
	voiceToggle: "computer:voice-toggle",
	voiceSample: "computer:voice-sample",
	voiceLockNotice: "computer:voice-lock-notice",
	hudShow: "computer:hud-show",
	hudHide: "computer:hud-hide",
	hudDisplay: "computer:hud-display",
	restart: "computer:restart",
	voiceUtterance: "computer:voice-utterance",
	menuAction: "computer:menu-action",
} as const;

export type ComputerMenuAction =
	| "open-pill"
	| "permissions"
	| "shortcuts"
	| "voice-lock";

export interface ComputerRestartResponse {
	accepted: boolean;
	old_instance_id: string | null;
}

export interface ComputerVoiceLatencyMetrics {
	onset_detect_ms?: number | null;
	eos_detect_ms?: number | null;
	trim_saved_ms?: number | null;
	queue_wait_ms?: number | null;
	audio_duration_ms?: number | null;
}

/** One microphone generation; standalone main starts have no Pill request. */
export interface ComputerVoiceCaptureId {
	standalone?: boolean;
	binding_id: string;
	generation: string;
	request_id?: string;
}

export interface ComputerDirectEvent {
	seq: number;
	kind:
		| "direct_submit"
		| "voice_onset"
		| "voice_utterance"
		| "direct_cancel"
		| "shortcut_delivered"
		| "restart_requested"
		/** The Pill mic was pressed while main has declared Voice Lock live mode available. */
		| "voice_toggle"
		/** One-click mute/unmute from Pill or 40x40 compact mic (preserves warm lease & running task). */
		| "voice_mute"
		| "voice_unmute";
	request_id: string | null;
	binding_id: string | null;
	text: string | null;
	audio_b64: string | null;
	sample_rate: number | null;
	reason: string | null;
	shortcut: string | null;
	delivery_count: number | null;
	timestamp: number;
	voice_metrics?: ComputerVoiceLatencyMetrics | null;
	voice_capture?: ComputerVoiceCaptureId;
	/** Requested microphone state; present on `voice_toggle` only. */
	enabled?: boolean | null;
}

export const COMPUTER_SHORTCUT_STATUSES = [
	"registered",
	"taken",
	"invalid",
	"unavailable",
] as const;

export type ComputerShortcutStatus =
	(typeof COMPUTER_SHORTCUT_STATUSES)[number];

export interface ComputerShortcutState {
	/** Explicit opt-in flag: false on fresh install until the user enables and saves a shortcut. */
	enabled: boolean;
	/** Normalized chord string (e.g. `alt+space`), or `""` when disabled. */
	value: string;
	/** Display label formatted for the current platform (e.g. `⌥Space`, `Ctrl+Space`). */
	display: string;
	status: ComputerShortcutStatus;
	/** Whether live companion callback delivery has been proven for this chord. */
	deliveryVerified: boolean;
	reason?: string;
}

/** macOS 27 renamed the pane, not the underlying Accessibility permission. */
export function usesDeviceControlPane(
	platform: string,
	productVersion: string | undefined,
): boolean {
	return (
		platform === "darwin" && Number(productVersion?.split(".", 1)[0]) >= 27
	);
}

/**
 * macOS 27.3 gates synthetic desktop input on the "Device Control and Data Access"
 * all-applications grant (`device_control`) in addition to Accessibility. Before
 * that the Accessibility grant is the whole permission.
 */
export function requiresDeviceControlGrant(
	platform: string,
	productVersion: string | undefined,
): boolean {
	if (platform !== "darwin") return false;
	const [majorRaw, minorRaw] = (productVersion ?? "").split(".");
	const major = Number(majorRaw);
	const minor = Number(minorRaw ?? "0");
	if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
	return major > 27 || (major === 27 && minor >= 3);
}

export type ComputerPermissionName =
	| "accessibility"
	| "screen_recording"
	| "microphone"
	| "input"
	| "device_control";

export type ComputerPermissionState =
	| "granted"
	| "denied"
	| "not_determined"
	| "restricted"
	| "unsupported"
	| "unknown";

export interface ComputerPermissionsSnapshot {
	accessibility: ComputerPermissionState;
	screen_recording: ComputerPermissionState;
	microphone: ComputerPermissionState;
	input: ComputerPermissionState;
	/**
	 * macOS 27.3+ "Device Control and Data Access" grant. Optional because companions
	 * older than this field omit it; resolve via `resolvePermissionState`.
	 */
	device_control?: ComputerPermissionState;
}

export interface PermissionResolutionOptions {
	/** True on macOS 27.3+, where desktop input requires the `device_control` grant. */
	deviceControlRequired?: boolean;
}

/**
 * Resolve the state of `permission` from a companion snapshot. On macOS 27.3+ the
 * Accessibility grant is governed by `device_control` (the all-applications grant the
 * companion's input path enforces); a companion that does not report `device_control`
 * keeps the plain Accessibility result.
 */
export function resolvePermissionState(
	permission: ComputerPermissionName,
	permissions: Partial<ComputerPermissionsSnapshot> | null | undefined,
	options: PermissionResolutionOptions = {},
): ComputerPermissionState | undefined {
	if (!permissions) return undefined;
	if (permission === "accessibility" || permission === "device_control") {
		if (
			options.deviceControlRequired === true &&
			permissions.device_control !== undefined
		) {
			return permissions.device_control;
		}
		return permission === "device_control"
			? permissions.device_control
			: permissions.accessibility;
	}
	return permissions[permission];
}

/** Whether `permission` is satisfied by the snapshot. */
export function permissionSatisfied(
	permission: ComputerPermissionName,
	permissions: Partial<ComputerPermissionsSnapshot> | null | undefined,
	options: PermissionResolutionOptions = {},
): boolean {
	return resolvePermissionState(permission, permissions, options) === "granted";
}

export interface ComputerCompanionStatus {
	available: boolean;
	running: boolean;
	stagedPath: string | null;
	bundledPath: string | null;
	instanceId: string | null;
	appVersion: string | null;
	platform: string;
	arch: string;
	capabilities: string[];
	permissions: ComputerPermissionsSnapshot | null;
	listening: boolean;
	captureTier: 0 | 1 | 2;
	activeLeaseSessionId: string | null;
	shortcut: ComputerShortcutState;
	error?: string;
}

export interface ComputerPermissionGuideRequest {
	permission: ComputerPermissionName;
	open: boolean;
}

export interface ComputerPermissionGuideResponse {
	permission: ComputerPermissionName;
	state: ComputerPermissionState;
	opened: boolean;
	restart_required: boolean;
	instructions: string;
}

export interface ComputerApproveAndGuideRequest {
	requiredPermissions?: ComputerPermissionName[];
}

export interface ComputerApproveAndGuideResponse {
	missingPermissions: ComputerPermissionName[];
	permissions: Partial<ComputerPermissionsSnapshot>;
	guideOpened: boolean;
	guidePermission: ComputerPermissionName | null;
	ready: boolean;
	/** HTTP status when the backend returned an error response (e.g. 500). */
	status?: number;
	errorCode?: string | null;
	errorMessage?: string | null;
	/** Legacy alias mirroring `errorMessage` for callers that read `.message`. */
	message?: string;
}

export interface ComputerAppEntry {
	appId: string;
	name: string;
	running: boolean;
}

export interface ComputerBlocklistSnapshot {
	blockedApps: string[];
	availableApps: ComputerAppEntry[];
	hardDeniedApps: string[];
	/** Only present for a readable, corrupt regular file. Binds confirmation to that revision. */
	resetRevision?: string;
	error?: string;
}

export interface ComputerBlocklistMutationResult {
	ok: boolean;
	blockedApps: string[];
	errorCode?: string | null;
	errorMessage?: string | null;
}

/**
 * Built-in non-overridable security deny-list shared between the desktop UI
 * and native companions (Swift `PolicyEngine` / Rust `policy.rs`).
 * Users never manage these in their block list because they are always blocked
 * unconditionally for safety.
 *
 * Credential apps are listed by process name as well as by bundle id: Windows
 * names an app by its executable image (`1password.exe`) and Linux by its X11
 * `WM_CLASS` (`1password`), which no reverse-DNS entry can match. The
 * process-name block has to stay equal to core's `HARD_DENIED_APP_IDS`
 * (`local_operator/computer_use/policy.py`) and to `DENIED_APP_IDENTIFIERS` in
 * the Rust companion, so Settings never offers to "block" an app the runtime
 * already refuses. Matching is spelling-tolerant (`computerAppIdMatchForms`).
 */
export const COMPUTER_HARD_DENIED_APP_IDS: readonly string[] = [
	COMPUTER_BUNDLE_ID,
	"com.local-operator.computer.hotkey-helper",
	"local-operator-computer",
	"local-operator-computer.exe",
	"localoperatorcomputer",
	"local operator computer",
	"com.1password.1password",
	"com.agilebits.onepassword7",
	"com.agilebits.onepassword-osx",
	"com.bitwarden.desktop",
	"com.lastpass.lastpass",
	"com.dashlane.dashlane",
	"com.dashlane.dashlanephonefinal",
	"org.keepassxc.keepassxc",
	"com.apple.securityagent",
	"com.apple.localauthentication.uiagent",
	"com.apple.localauthenticationremoteservice",
	"com.apple.coreauthui",
	"com.apple.usernotificationcenter",
	"com.apple.keychainaccess",
	"com.apple.passwords",
	"com.apple.authorizationhost",
	"com.apple.ctkahp",
	"com.apple.tcc",
	"com.apple.systempreferences",
	"com.apple.systemsettings",
	"1password",
	"1password.exe",
	"bitwarden",
	"bitwarden.exe",
	"keepassxc",
	"keepassxc.exe",
	"keepass",
	"keepass.exe",
	"keepass2",
	"keepass2.exe",
	"lastpass",
	"lastpass.exe",
	"dashlane",
	"dashlane.exe",
	"authy",
	"authy.exe",
	"yubico authenticator",
	"yubico authenticator.exe",
	"yubioath-desktop",
	"yubioath-desktop.exe",
	// Image names these two actually install under, which their product names
	// above do not match: `Authy Desktop.exe` and `authenticator.exe`.
	"authy desktop",
	"authy desktop.exe",
	"authenticator",
	"authenticator.exe",
	"consent.exe",
	"credentialuibroker.exe",
	"logonui.exe",
	"lockapp.exe",
	"winlogon.exe",
	"securesystem",
	"microsoft.windows.sechealthui",
	"microsoft.windows.secureassessmentbrowser",
	"org.freedesktop.policykit",
	"cinnamon-polkit-agent",
	"ssh-askpass",
	"pinentry-gtk",
	"pinentry-curses",
	"polkit-gnome-authentication-agent-1",
	"polkit-kde-authentication-agent-1",
	"polkit-mate-authentication-agent-1",
	"lxpolkit",
	"xfce-polkit",
	"pinentry",
	"pinentry-gtk-2",
	"pinentry-gnome3",
	"pinentry-qt",
	"gcr-prompter",
	"gnome-keyring-daemon",
	"seahorse",
	"kwalletmanager5",
	"kwalletd5",
	"kwalletd6",
];

let cachedHardDeniedExactSet: ReadonlySet<string> | null = null;
/**
 * Every spelling of every exact deny-list entry. Entries are expanded with the
 * same forms as the ids tested against them so matching is symmetric: an entry
 * written `consent.exe` also covers an id reported as `consent`.
 */
function getHardDeniedExactSet(): ReadonlySet<string> {
	if (!cachedHardDeniedExactSet) {
		cachedHardDeniedExactSet = new Set(
			COMPUTER_HARD_DENIED_APP_IDS.flatMap((entry) =>
				computerAppIdMatchForms(entry),
			),
		);
	}
	return cachedHardDeniedExactSet;
}

export const COMPUTER_HARD_DENIED_PREFIXES: readonly string[] = [
	"com.apple.securityagent.",
	"com.apple.security.",
	"com.apple.tcc.",
	"org.freedesktop.policykit.",
	"pinentry-",
	"com.apple.localauthentication.",
	"com.apple.coreauthui.",
	"com.1password.",
	"com.agilebits.onepassword",
	"com.bitwarden.",
	"org.keepassxc.",
	"com.lastpass.",
	"com.dashlane.",
	"com.authy.",
	"com.yubico.",
];

export const COMPUTER_MAX_APP_ID_CHARS = 256;

const APP_ID_PATH_SEPARATOR_RE = /[/\\]/;

/*
 * The characters core refuses anywhere in an app id, as Unicode general
 * categories: Cc (the C0 range, DEL and the C1 range, so NUL and every ASCII
 * control), Cf (invisible format characters: U+200B zero width space, U+200E
 * left-to-right mark, U+FEFF), Cs (a lone surrogate; under the `u` flag a
 * well-formed pair is one code point and does not match) and Zl/Zp (U+2028,
 * U+2029). This is `has_forbidden_app_id_chars` in core's
 * `local_operator/computer_use/protocol.py`, and it has to stay that rule
 * exactly, for the reason given on `isForbiddenComputerAppId`.
 */
const FORBIDDEN_APP_ID_CHARS_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

/** The same class, global, for removing it from text that is only compared. */
const INVISIBLE_FORMAT_CHARS_RE = /\p{Cf}/gu;

/**
 * Returns true if `value` contains a character core forbids in an app id: a
 * control character (C0, DEL, C1, so NUL included), an invisible format
 * character, a lone surrogate, or a line/paragraph separator. Not only ASCII
 * controls: `"\u200eWhatsApp"` is refused here.
 */
export function hasComputerAppIdControlChars(value: string): boolean {
	return FORBIDDEN_APP_ID_CHARS_RE.test(value);
}

/**
 * Core bounds `len(app_id)`, which counts code points, where `String.length`
 * counts UTF-16 units; counting units would refuse an id of astral characters
 * that core accepts. Units are never fewer than code points and never more
 * than twice as many, which settles every length but the band in between.
 */
function exceedsComputerAppIdLength(value: string): boolean {
	if (value.length <= COMPUTER_MAX_APP_ID_CHARS) return false;
	if (value.length > COMPUTER_MAX_APP_ID_CHARS * 2) return true;
	let codePoints = 0;
	for (const _codePoint of value) {
		codePoints += 1;
		if (codePoints > COMPUTER_MAX_APP_ID_CHARS) return true;
	}
	return false;
}

/**
 * The one rule for "this string may not be used as an app id", shared by the
 * deny-list check, the main-process block list and the Settings form.
 *
 * WHY IT MUST EQUAL CORE'S RULE: core reads `computer-use-policy.json` on
 * every computer-use call and treats ONE entry that breaks its rule as a
 * corrupt file, after which it refuses every app, not just that one. The
 * desktop writes that file. When this rule only caught ASCII controls, pasting
 * WhatsApp's display name (`"\u200eWhatsApp"` on macOS) into the Block box
 * stored `"\u200ewhatsapp"` and switched computer use off entirely. Anything
 * this function lets through must therefore be something core will read back.
 *
 * The normalised form is bounded too, because that is the form that gets
 * stored: lowercasing can lengthen a string (`"\u0130"` becomes two code
 * points), and core applies the 256 limit to the stored entry.
 */
export function isForbiddenComputerAppId(value: string): boolean {
	return (
		hasComputerAppIdControlChars(value) ||
		exceedsComputerAppIdLength(value) ||
		exceedsComputerAppIdLength(normalizeComputerAppId(value))
	);
}

/**
 * `text` without invisible format characters, for comparing a display name to
 * what someone typed. Display names carry them legitimately (WhatsApp's starts
 * with U+200E), nobody types them, and a pasted one should still match. Only
 * ever a comparison key: the name that is shown, and an id, are never rewritten.
 */
export function stripInvisibleFormatChars(text: string): string {
	return text.replace(INVISIBLE_FORMAT_CHARS_RE, "");
}

export function normalizeComputerAppId(raw: string): string {
	return raw.trim().toLowerCase();
}

/** Suffix Windows appends to executable image names. */
const WINDOWS_EXECUTABLE_SUFFIX = ".exe";

/**
 * The distinct spellings under which an app id is compared with the deny-list.
 *
 * The same application is named differently depending on who reports it:
 * `1password.exe` (the Windows image name), `1password` (the Linux `WM_CLASS`)
 * or a full executable path. Comparing one spelling lets any other slip past
 * an entry, so an id is compared in up to three forms:
 *
 * 1. the id trimmed and lowercased;
 * 2. its basename after splitting on `/` and `\`;
 * 3. that basename minus ONE trailing `.exe`.
 *
 * Forms are compared for equality only, never as substrings, so
 * `notslack.exe` is not `slack`. Trailing separators are ignored before the
 * basename is taken and empty forms are dropped, so `keepassxc/` cannot reduce
 * to `""` and dodge the process-name entries. This is `_app_id_match_forms` in
 * core's `computer_use/policy.py` and `app_id_forms` in the Rust companion, and
 * it has to stay that rule: Settings tells the user an app is "always
 * protected" exactly when the runtime would refuse it.
 */
export function computerAppIdMatchForms(appId: string): string[] {
	const normalized = normalizeComputerAppId(appId);
	// A plain index scan (not a regex) keeps this linear on any input; not every
	// caller bounds the length first.
	let end = normalized.length;
	while (end > 0) {
		const ch = normalized[end - 1];
		if (ch !== "/" && ch !== "\\" && ch.trim() !== "") break;
		end -= 1;
	}
	// Empty, or nothing but separators: it names no application at all.
	if (end === 0) return [];
	const trimmed = normalized.slice(0, end);
	const basename = trimmed.split(APP_ID_PATH_SEPARATOR_RE).pop() ?? trimmed;
	const stem = basename.endsWith(WINDOWS_EXECUTABLE_SUFFIX)
		? basename.slice(0, -WINDOWS_EXECUTABLE_SUFFIX.length)
		: basename;
	const forms: string[] = [];
	for (const form of [normalized, basename, stem]) {
		if (form && !forms.includes(form)) forms.push(form);
	}
	return forms;
}

export function isHardDeniedComputerApp(appId: string): boolean {
	// Fail closed on anything `isForbiddenComputerAppId` refuses, so a suffixed id
	// like "com.apple.securityagent\0" or "com.apple.securityagent\u200b" can
	// never slip past the deny-list as a different string.
	if (typeof appId !== "string" || isForbiddenComputerAppId(appId)) {
		return true;
	}
	// Test every spelling (the id, its path basename, the basename without
	// `.exe`) so `1Password.exe` typed into the Block box, or a full path to it,
	// is reported as already protected instead of being stored as a user entry
	// the runtime would never consult.
	const forms = computerAppIdMatchForms(appId);
	if (forms.length === 0) return false;
	const exactSet = getHardDeniedExactSet();
	return forms.some(
		(form) =>
			exactSet.has(form) ||
			COMPUTER_HARD_DENIED_PREFIXES.some((prefix) => form.startsWith(prefix)),
	);
}

export type ComputerPermissionHandoffReason = "os_permission_missing";

export interface ComputerPermissionHandoffWire {
	kind: "computer_permission_required";
	reason: ComputerPermissionHandoffReason;
	missing_permissions: ComputerPermissionName[];
	required_permissions?: ComputerPermissionName[];
	app_id?: string | null;
	app_name?: string | null;
	action_label?: string | null;
	task_label?: string | null;
	session_id?: string | null;
}

export interface ComputerPermissionHandoffDetails {
	permission_handoff: ComputerPermissionHandoffWire;
}

export interface ComputerVoiceToggleRequest {
	enabled: boolean;
	bindingId: string;
}

export interface ComputerVoiceToggleResponse {
	enabled: boolean;
	sessionId: string | null;
}

export interface ComputerVoiceSampleRequest {
	action: "start" | "stop" | "cancel";
	sampleId?: string | null;
	maxDurationMs?: number;
}

export interface ComputerVoiceSampleResponse {
	ok: boolean;
	recording: boolean;
	sampleId?: string | null;
	cancelled?: boolean;
	audioB64?: string | null;
	sampleRate?: number | null;
	durationMs?: number | null;
	peakRms?: number | null;
	errorCode?: string | null;
	message?: string | null;
}

export type ComputerVoiceLockIgnoredReason =
	| "voice_lock_filtered"
	| "voice_lock_insufficient_audio";

export interface ComputerVoiceLockNotice {
	code: string;
	message: string;
	canOpenSettings: boolean;
	/**
	 * Which Settings panel the notice's action opens. Absent on dictation (Stage A)
	 * notices, which keep opening Speech voicing whenever `canOpenSettings` is set.
	 */
	settingsPanel?: "voice" | "account" | null;
	/** `info` for a handoff the user caused elsewhere; absent means a warning. */
	severity?: "warning" | "info";
}

export interface ComputerVoiceUtteranceRequest {
	sessionId: string;
	requestId: string;
	text: string;
	/** Optional base64-encoded PCM16/WAV audio when companion streams raw speech. */
	audioBase64?: string;
	/** Optional sample rate (Hz) paired with `audioBase64` (default 16000). */
	sampleRate?: number;
}

export interface ComputerVoiceUtteranceResponse {
	ok: boolean;
	status: number;
	text?: string;
	admission?: unknown;
	speakerIsolation?: Record<string, unknown> | null;
	ignoredReason?: ComputerVoiceLockIgnoredReason;
	errorCode?: string;
	message?: string;
}

const CANONICAL_MODIFIERS = ["ctrl", "alt", "shift", "meta"] as const;
const MODIFIER_ORDER = new Map<string, number>([
	["ctrl", 0],
	["alt", 1],
	["shift", 2],
	["meta", 3],
]);

const MODIFIER_ALIASES: Record<string, string> = {
	control: "ctrl",
	ctrl: "ctrl",
	option: "alt",
	opt: "alt",
	alt: "alt", // i18n: ignore persisted accelerator grammar token, never displayed
	shift: "shift",
	cmd: "meta",
	command: "meta",
	super: "meta",
	win: "meta",
	meta: "meta",
};

const ALLOWED_NAMED_KEYS = new Set([
	"space",
	"backspace",
	"delete",
	"insert",
	"home",
	"end",
	"pageup",
	"pagedown",
	"up",
	"down",
	"left",
	"right",
]);

const SINGLE_KEY_RE = /^[a-z0-9]$/;

/**
 * Normalize a chord string into canonical modifier-sorted form for comparison
 * against Mini View and reserved OS chords.
 *
 * Resolves `primary` to `meta` on macOS and `ctrl` on Windows/Linux so a chord
 * like `primary+alt+shift+space` (Mini View default) collides accurately with
 * `meta+alt+shift+space` on macOS or `ctrl+alt+shift+space` on Windows/Linux.
 */
export function normalizeShortcutChord(
	raw: string,
	platform: NodeJS.Platform | string = DEFAULT_COMPUTER_PLATFORM,
):
	| { normalized: string; modifiers: string[]; key: string }
	| { error: string } {
	const trimmed = String(raw ?? "").trim();
	if (trimmed === "") {
		return { normalized: "", modifiers: [], key: "" };
	}
	if (trimmed.includes(",")) {
		return {
			error:
				"Comma-separated alternates are not supported for a global shortcut.",
		};
	}
	const parts = trimmed
		.split("+")
		.map((part) => part.trim().toLowerCase())
		.filter((part) => part.length > 0);
	if (parts.length === 0) {
		return { normalized: "", modifiers: [], key: "" };
	}

	const modifiers: string[] = [];
	const seenModifiers = new Set<string>();
	let key: string | null = null;

	for (const token of parts) {
		const resolvedMod =
			token === "primary"
				? platform === "darwin"
					? "meta"
					: "ctrl"
				: MODIFIER_ALIASES[token];
		if (resolvedMod) {
			if (seenModifiers.has(resolvedMod)) {
				return { error: `Modifier "${resolvedMod}" appears more than once.` };
			}
			seenModifiers.add(resolvedMod);
			modifiers.push(resolvedMod);
			continue;
		}
		if (key !== null) {
			return { error: "Shortcut must contain exactly one non-modifier key." };
		}
		if (
			ALLOWED_NAMED_KEYS.has(token) ||
			SINGLE_KEY_RE.test(token) ||
			isFunctionKeyToken(token)
		) {
			key = token;
			continue;
		}
		return { error: `"${token}" cannot be bound as a global shortcut.` };
	}

	if (key === null) {
		return { error: "Shortcut must include a non-modifier key." };
	}
	if (modifiers.length === 0 && !isFunctionKeyToken(key)) {
		return {
			error: "Global shortcut requires at least one modifier key.",
		};
	}

	modifiers.sort(
		(a, b) => (MODIFIER_ORDER.get(a) ?? 99) - (MODIFIER_ORDER.get(b) ?? 99),
	);
	const normalized = [...modifiers, key].join("+");
	return { normalized, modifiers, key };
}

export function formatComputerShortcutDisplay(
	chord: string,
	platform: NodeJS.Platform | string = DEFAULT_COMPUTER_PLATFORM,
): string {
	const parsed = normalizeShortcutChord(chord, platform);
	if ("error" in parsed || !parsed.normalized) return "";
	const keyLabel =
		parsed.key === "space"
			? "Space"
			: parsed.key.length === 1
				? parsed.key.toUpperCase()
				: parsed.key.toUpperCase().startsWith("F") &&
						isFunctionKeyToken(parsed.key)
					? parsed.key.toUpperCase()
					: parsed.key[0].toUpperCase() + parsed.key.slice(1);
	if (platform === "darwin") {
		const glyphs: Record<string, string> = {
			ctrl: "⌃",
			alt: "⌥",
			shift: "⇧",
			meta: "⌘",
		};
		return `${parsed.modifiers.map((m) => glyphs[m] ?? m).join("")}${keyLabel}`;
	}
	const names: Record<string, string> = {
		ctrl: "Ctrl",
		alt: "Alt", // i18n: ignore hardware keycap label, never translated
		shift: "Shift",
		meta: platform === "win32" ? "Win" : "Super",
	};
	return [...parsed.modifiers.map((m) => names[m] ?? m), keyLabel].join("+");
}

export interface ValidateComputerShortcutOptions {
	platform?: NodeJS.Platform | string;
	miniViewShortcut?: string;
}

export interface ValidateComputerShortcutResult {
	ok: boolean;
	status: ComputerShortcutStatus;
	normalized: string;
	display: string;
	reason?: string;
}

/**
 * Validate a proposed Computer companion shortcut against:
 * 1. Structural validity (modifiers + one key; empty string disables shortcut).
 * 2. Mini View's active shortcut (`keymap.quick_send`), refusing collisions
 *    with exact Native UX spec copy: "Already used by Mini View. Record another shortcut."
 * 3. Reserved OS chords per platform:
 *    - macOS: Spotlight (`meta+space`), emergency stop (`meta+.`), VoiceOver
 *      three-key chord (`ctrl+alt+space` is never auto-fallback and discouraged).
 *    - Windows/Linux: window system menu (`alt+space`), `alt+f4`.
 */
export function validateComputerShortcut(
	raw: string,
	options: ValidateComputerShortcutOptions = {},
): ValidateComputerShortcutResult {
	const platform = options.platform ?? DEFAULT_COMPUTER_PLATFORM;
	const parsed = normalizeShortcutChord(raw, platform);
	if ("error" in parsed) {
		return {
			ok: false,
			status: "invalid",
			normalized: "",
			display: "",
			reason: parsed.error,
		};
	}

	// Empty chord explicitly disables the global hotkey while retaining menu access.
	if (!parsed.normalized) {
		return {
			ok: true,
			status: "unavailable",
			normalized: "",
			display: "",
			reason: "No global shortcut assigned; use the app menu to open Computer.",
		};
	}

	// Check collision against Mini View's effective binding (never open both composers).
	const miniViewRaw = options.miniViewShortcut ?? DEFAULT_QUICK_SEND_VALUE;
	const miniParsed = normalizeShortcutChord(miniViewRaw, platform);
	if (
		!("error" in miniParsed) &&
		miniParsed.normalized &&
		miniParsed.normalized === parsed.normalized
	) {
		return {
			ok: false,
			status: "taken",
			normalized: parsed.normalized,
			display: formatComputerShortcutDisplay(parsed.normalized, platform),
			reason: "Already used by Mini View. Record another shortcut.",
		};
	}

	// Platform-specific reserved chords.
	if (platform === "darwin") {
		if (parsed.normalized === "meta+space") {
			return {
				ok: false,
				status: "invalid",
				normalized: parsed.normalized,
				display: formatComputerShortcutDisplay(parsed.normalized, platform),
				reason: "⌘Space is reserved by macOS Spotlight.",
			};
		}
		if (parsed.normalized === "ctrl+alt+space") {
			return {
				ok: false,
				status: "invalid",
				normalized: parsed.normalized,
				display: formatComputerShortcutDisplay(parsed.normalized, platform),
				reason:
					"⌃⌥Space uses the VoiceOver modifier; choose a two-key shortcut instead.",
			};
		}
	} else {
		if (parsed.normalized === "alt+space") {
			return {
				ok: false,
				status: "invalid",
				normalized: parsed.normalized,
				display: formatComputerShortcutDisplay(parsed.normalized, platform),
				reason:
					"Alt+Space is reserved for the system window menu on Windows and Linux.",
			};
		}
		if (parsed.normalized === "alt+f4") {
			return {
				ok: false,
				status: "invalid",
				normalized: parsed.normalized,
				display: formatComputerShortcutDisplay(parsed.normalized, platform),
				reason: "Alt+F4 is reserved for closing windows.",
			};
		}
	}

	return {
		ok: true,
		status: "registered",
		normalized: parsed.normalized,
		display: formatComputerShortcutDisplay(parsed.normalized, platform),
	};
}

/**
 * Upper bounds for a bounded `computer` tool `permission_handoff` receipt
 * admitted by the canonical transcript reducer (live + cold history reload).
 * Legitimate core payloads are ~250 bytes; 4 KiB leaves ample headroom for
 * long bundle identifiers while rejecting bloated or arbitrary payloads.
 */
export const COMPUTER_PERMISSION_HANDOFF_MAX_BYTES = 4_096;
const HANDOFF_MAX_APP_ID_CHARS = COMPUTER_MAX_APP_ID_CHARS;
const HANDOFF_MAX_APP_NAME_CHARS = 128;
const HANDOFF_MAX_LABEL_CHARS = 160;
const HANDOFF_MAX_SESSION_ID_CHARS = 128;
const HANDOFF_MAX_PERMISSION_ITEMS = 8;

const ALLOWLISTED_COMPUTER_PERMISSIONS: ReadonlySet<ComputerPermissionName> =
	new Set([
		"accessibility",
		"screen_recording",
		"microphone",
		"input",
		"device_control",
	]);

const OS_PERMISSION_HANDOFF_ERROR_CODES: ReadonlySet<string> = new Set([
	"permission_denied",
]);

/**
 * The receipt's display strings (app name, labels) keep the ASCII-control rule
 * they always had rather than the app-id rule: a name may legitimately hold a
 * format character (WhatsApp's U+200E, the joiner inside an emoji), and
 * refusing it would drop the whole permission card for that app.
 */
function hasAsciiControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) {
			return true;
		}
	}
	return false;
}

function readBoundedHandoffString(
	value: unknown,
	maxChars: number,
	kind: "app_id" | "display" = "display",
): { ok: true; value: string | null } | { ok: false } {
	if (value === undefined || value === null) return { ok: true, value: null };
	if (typeof value !== "string") return { ok: false };
	const forbidden =
		kind === "app_id"
			? hasComputerAppIdControlChars(value)
			: hasAsciiControlChars(value);
	if (forbidden || value.length > maxChars) {
		return { ok: false };
	}
	const trimmed = value.trim();
	if (trimmed.length === 0) return { ok: true, value: null };
	return { ok: true, value: trimmed };
}

function readBoundedPermissionList(
	value: unknown,
): { ok: true; list: ComputerPermissionName[] } | { ok: false } {
	if (value === undefined || value === null) return { ok: true, list: [] };
	if (!Array.isArray(value) || value.length > HANDOFF_MAX_PERMISSION_ITEMS) {
		return { ok: false };
	}
	const list: ComputerPermissionName[] = [];
	for (const item of value) {
		if (typeof item !== "string") return { ok: false };
		const perm = item as ComputerPermissionName;
		if (ALLOWLISTED_COMPUTER_PERMISSIONS.has(perm) && !list.includes(perm)) {
			list.push(perm);
		}
	}
	return { ok: true, list };
}

/**
 * Strictly validate and project a bounded `computer` tool error receipt
 * carrying `permission_handoff` (`kind === "computer_permission_required"`).
 *
 * Rejects non-error receipts (`ok: true`), errors other than missing system permissions,
 * invalid reasons, malformed/oversized strings, and payloads over 4 KiB.
 * Returns ONLY the projected allowlisted fields so arbitrary wire fields never
 * enter the transcript record.
 */
export function sanitizeComputerPermissionHandoffDetails(
	rawContainer: unknown,
): ComputerPermissionHandoffDetails | null {
	if (
		!rawContainer ||
		typeof rawContainer !== "object" ||
		Array.isArray(rawContainer)
	) {
		return null;
	}
	const container = rawContainer as Record<string, unknown>;
	if ("ok" in container && container.ok !== false) {
		return null;
	}
	if (container.__fault === "aborted" || container.__fault === "skipped") {
		return null;
	}
	if ("code" in container && container.code !== undefined) {
		if (
			typeof container.code !== "string" ||
			!OS_PERMISSION_HANDOFF_ERROR_CODES.has(container.code)
		) {
			return null;
		}
	}
	const rawHandoff = container.permission_handoff;
	if (
		!rawHandoff ||
		typeof rawHandoff !== "object" ||
		Array.isArray(rawHandoff)
	) {
		return null;
	}
	try {
		const encoded = JSON.stringify(rawHandoff);
		if (
			new TextEncoder().encode(encoded).byteLength >
			COMPUTER_PERMISSION_HANDOFF_MAX_BYTES
		) {
			return null;
		}
	} catch {
		return null;
	}

	const handoff = rawHandoff as Record<string, unknown>;
	if (handoff.kind !== "computer_permission_required") {
		return null;
	}
	if (handoff.reason !== "os_permission_missing") {
		return null;
	}
	const reason: ComputerPermissionHandoffReason = handoff.reason;

	const appIdRes = readBoundedHandoffString(
		handoff.app_id,
		HANDOFF_MAX_APP_ID_CHARS,
		"app_id",
	);
	const appNameRes = readBoundedHandoffString(
		handoff.app_name,
		HANDOFF_MAX_APP_NAME_CHARS,
	);
	const actionLabelRes = readBoundedHandoffString(
		handoff.action_label,
		HANDOFF_MAX_LABEL_CHARS,
	);
	const taskLabelRes = readBoundedHandoffString(
		handoff.task_label,
		HANDOFF_MAX_LABEL_CHARS,
	);
	const sessionIdRes = readBoundedHandoffString(
		handoff.session_id,
		HANDOFF_MAX_SESSION_ID_CHARS,
	);
	if (
		!appIdRes.ok ||
		!appNameRes.ok ||
		!actionLabelRes.ok ||
		!taskLabelRes.ok ||
		!sessionIdRes.ok
	) {
		return null;
	}

	const missingRes = readBoundedPermissionList(handoff.missing_permissions);
	const requiredRes = readBoundedPermissionList(handoff.required_permissions);
	if (!missingRes.ok || !requiredRes.ok) {
		return null;
	}

	if (missingRes.list.length === 0 && requiredRes.list.length === 0) {
		return null;
	}

	const projected: ComputerPermissionHandoffWire = {
		kind: "computer_permission_required",
		reason,
		missing_permissions: missingRes.list,
		...(requiredRes.list.length > 0
			? { required_permissions: requiredRes.list }
			: {}),
		...(appIdRes.value ? { app_id: appIdRes.value } : {}),
		...(appNameRes.value ? { app_name: appNameRes.value } : {}),
		...(actionLabelRes.value ? { action_label: actionLabelRes.value } : {}),
		...(taskLabelRes.value ? { task_label: taskLabelRes.value } : {}),
		...(sessionIdRes.value ? { session_id: sessionIdRes.value } : {}),
	};

	return { permission_handoff: projected };
}

function sameStringList(
	a: readonly string[] | undefined,
	b: readonly string[] | undefined,
): boolean {
	if (a === b) return true;
	const left = a ?? [];
	const right = b ?? [];
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i += 1) {
		if (left[i] !== right[i]) return false;
	}
	return true;
}

/**
 * Field-equality gate for projected `ComputerPermissionHandoffDetails` so the
 * transcript reducer returns `previous` by reference on reconnect/history replay.
 */
export function sameComputerPermissionHandoffDetails(
	next: ComputerPermissionHandoffDetails,
	previous: Record<string, unknown> | null | undefined,
): boolean {
	if (!previous || typeof previous !== "object") return false;
	const prevKeys = Object.keys(previous);
	if (prevKeys.length !== 1 || prevKeys[0] !== "permission_handoff") {
		return false;
	}
	const prevRaw = previous.permission_handoff;
	if (!prevRaw || typeof prevRaw !== "object" || Array.isArray(prevRaw)) {
		return false;
	}
	const a = next.permission_handoff;
	const b = prevRaw as Partial<ComputerPermissionHandoffWire>;
	return (
		a.kind === b.kind &&
		a.reason === b.reason &&
		(a.app_id ?? null) === (b.app_id ?? null) &&
		(a.app_name ?? null) === (b.app_name ?? null) &&
		(a.action_label ?? null) === (b.action_label ?? null) &&
		(a.task_label ?? null) === (b.task_label ?? null) &&
		(a.session_id ?? null) === (b.session_id ?? null) &&
		sameStringList(a.missing_permissions, b.missing_permissions) &&
		sameStringList(a.required_permissions, b.required_permissions)
	);
}

export { CANONICAL_MODIFIERS };
