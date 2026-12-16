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

export function defaultComputerShortcut(
	platform: NodeJS.Platform | string = process.platform,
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
	voiceToggle: "computer:voice-toggle",
	hudShow: "computer:hud-show",
	hudHide: "computer:hud-hide",
	hudDisplay: "computer:hud-display",
	restart: "computer:restart",
	voiceUtterance: "computer:voice-utterance",
	menuAction: "computer:menu-action",
} as const;

export type ComputerMenuAction = "open-pill" | "permissions" | "shortcuts";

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

export interface ComputerDirectEvent {
	seq: number;
	kind:
		| "direct_submit"
		| "voice_onset"
		| "voice_utterance"
		| "direct_cancel"
		| "shortcut_delivered"
		| "restart_requested";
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

export type ComputerPermissionName =
	| "accessibility"
	| "screen_recording"
	| "microphone"
	| "input";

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

export type ComputerApprovalScope = "session" | "persistent";

export interface ComputerApproveAndGuideRequest {
	appId?: string | null;
	sessionId?: string | null;
	scope?: ComputerApprovalScope;
	requiredPermissions?: ComputerPermissionName[];
}

export interface ComputerApproveAndGuideResponse {
	approved: boolean;
	appId: string | null;
	missingPermissions: ComputerPermissionName[];
	permissions: Partial<ComputerPermissionsSnapshot>;
	guideOpened: boolean;
	guidePermission: ComputerPermissionName | null;
	ready: boolean;
	/** HTTP status when the backend refused approval (e.g. 403 hard_denied_surface). */
	status?: number;
	errorCode?: string;
	message?: string;
}

export interface ComputerVoiceToggleRequest {
	enabled: boolean;
	bindingId: string;
}

export interface ComputerVoiceToggleResponse {
	enabled: boolean;
	sessionId: string | null;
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
	platform: NodeJS.Platform | string = process.platform,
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
	platform: NodeJS.Platform | string = process.platform,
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
	const platform = options.platform ?? process.platform;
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

export { CANONICAL_MODIFIERS };
