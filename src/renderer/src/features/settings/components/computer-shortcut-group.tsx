import { Badge, Button, Input, Label, Switch } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import {
	CAPTURE_KEY_NAMES,
	MODIFIER_ONLY_KEYS,
	NAVIGATION_KEYS,
	captureModifierTokens,
	composeCapturedChord,
} from "@shared/keymap/chord-capture";
import { cn } from "@shared/lib/utils";
import type { FC } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
	COMPUTER_PRODUCT_NAME,
	type ComputerShortcutState,
	defaultComputerShortcut,
	formatComputerShortcutDisplay,
	normalizeShortcutChord,
} from "../../../../../shared/computer-use";
import { physicalKey } from "../../../../../shared/recording-shortcut";
import { rendererPlatform } from "../../../mini-view/renderer-platform";
import { openSettings } from "../settings-dialog-store";

export interface ComputerShortcutKeyEvent {
	key: string;
	code?: string;
	ctrlKey: boolean;
	altKey: boolean;
	shiftKey: boolean;
	metaKey: boolean;
	isComposing?: boolean;
}

export type ComputerShortcutRejectionCode =
	| "taken"
	| "needs_modifier"
	| "reserved"
	| "unbindable"
	| "unavailable";

interface ValidationIssue {
	status: ComputerShortcutState["status"];
	chord: string;
	display: string;
}

const SINGLE_ALNUM_KEY_RE = /^[a-z0-9]$/i;
const FUNCTION_KEY_RE = /^f([1-9]|1[0-9]|2[0-4])$/i;
const CODE_LETTER_RE = /^Key[A-Z]$/;
const CODE_DIGIT_RE = /^Digit[0-9]$/;
const CODE_FUNCTION_RE = /^F([1-9]|1[0-9]|2[0-4])$/;
const LOWER_SINGLE_ALNUM_RE = /^[a-z0-9]$/;

const SINGLE_NAMED_KEYS = new Set([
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

/**
 * Translate `rendererPlatform()` (`"mac" | "win" | "linux"`) to the Node
 * platform vocabulary expected by `shared/computer-use.ts`.
 */
export function toComputerPlatform(platform: string): string {
	if (platform === "mac" || platform === "darwin") return "darwin";
	if (platform === "win" || platform === "win32") return "win32";
	return "linux";
}

/**
 * Record physical modifiers directly (`ctrl`, `alt`, `shift`, `meta`) plus
 * physical key without collapsing `ctrlKey` into `primary` -> `meta` on macOS,
 * so `⌃Space` records `ctrl+space` and `⌃K` records `ctrl+k` (never `⌘K`).
 */
export function captureComputerShortcutFromEvent(
	event: ComputerShortcutKeyEvent,
): string | null {
	if (MODIFIER_ONLY_KEYS.has(event.key) || event.isComposing === true) {
		return null;
	}
	const tokens = captureModifierTokens(event);
	const rawKey = physicalKey({
		key: event.key,
		code: event.code,
		alt: event.altKey,
	});
	let keyName = CAPTURE_KEY_NAMES[rawKey] ?? "";
	if (!keyName) {
		if (rawKey === "\u00a0" || event.code === "Space") {
			keyName = "space";
		} else if (SINGLE_ALNUM_KEY_RE.test(rawKey)) {
			keyName = rawKey.toLowerCase();
		} else if (FUNCTION_KEY_RE.test(rawKey)) {
			keyName = rawKey.toLowerCase();
		} else if (rawKey.toLowerCase() === "insert") {
			keyName = "insert";
		} else if (event.code) {
			if (CODE_LETTER_RE.test(event.code)) {
				keyName = event.code.slice(3).toLowerCase();
			} else if (CODE_DIGIT_RE.test(event.code)) {
				keyName = event.code.slice(5);
			} else if (CODE_FUNCTION_RE.test(event.code)) {
				keyName = event.code.toLowerCase();
			}
		}
	}
	if (!keyName) {
		keyName = rawKey.trim().toLowerCase();
	}
	if (
		!keyName ||
		keyName === "dead" ||
		keyName === "unidentified" ||
		keyName === "process"
	) {
		return null;
	}
	return composeCapturedChord(tokens, keyName) || null;
}

/**
 * Derive a structured rejection code from validation/registration status and
 * chord shape so the UI never displays raw English `verdict.reason` strings.
 */
export function classifyComputerShortcutRejection(
	status: ComputerShortcutState["status"],
	rawChord: string,
	computerPlatform: string,
): ComputerShortcutRejectionCode | null {
	if (status === "registered") return null;
	if (status === "taken") return "taken";
	if (status === "unavailable") return "unavailable";
	const trimmed = rawChord.trim().toLowerCase();
	if (!trimmed) return "unbindable";
	const parsed = normalizeShortcutChord(trimmed, computerPlatform);
	if (!("error" in parsed)) {
		// Structurally valid chord rejected by validateComputerShortcut => OS-reserved chord.
		return "reserved";
	}
	if (
		!trimmed.includes("+") &&
		!MODIFIER_ONLY_KEYS.has(rawChord.trim()) &&
		(LOWER_SINGLE_ALNUM_RE.test(trimmed) || SINGLE_NAMED_KEYS.has(trimmed))
	) {
		return "needs_modifier";
	}
	return "unbindable";
}

export function localizedComputerShortcutRejection(
	status: ComputerShortcutState["status"],
	rawChord: string,
	display: string,
	computerPlatform: string,
): string | null {
	const code = classifyComputerShortcutRejection(
		status,
		rawChord,
		computerPlatform,
	);
	switch (code) {
		case "taken": {
			const chordDisplay =
				display ||
				formatComputerShortcutDisplay(rawChord, computerPlatform) ||
				rawChord;
			return chordDisplay
				? t("ui.miniView.registration_taken", { display: chordDisplay })
				: t("ui.miniView.registration_invalid");
		}
		case "needs_modifier":
			return t("ui.miniView.hotkey_needs_modifier");
		case "reserved":
			return t("ui.miniView.registration_invalid");
		case "unbindable":
			return t("ui.settings.shortcuts.capture.unbindable");
		case "unavailable":
			return t("ui.miniView.registration_unavailable");
		default:
			return null;
	}
}

/**
 * Merge a remote shortcut snapshot (from initial load, shortcut-changed push,
 * or 15s `onStatusChanged` health poll) without clobbering an active dirty draft.
 */
export function mergeRemoteComputerShortcutState(
	current: {
		state: ComputerShortcutState;
		optInEnabled: boolean;
		draftChord: string;
	},
	next: ComputerShortcutState,
	isDirty: boolean,
): {
	state: ComputerShortcutState;
	optInEnabled: boolean;
	draftChord: string;
} {
	if (isDirty) {
		return {
			state: next,
			optInEnabled: current.optInEnabled,
			draftChord: current.draftChord,
		};
	}
	return {
		state: next,
		optInEnabled: next.enabled,
		draftChord: next.value,
	};
}

/**
 * Local Operator Computer global summon shortcut controls (Settings › Shortcuts).
 *
 * Explicit opt-in (U1): starts disabled (`enabled: false`) on fresh installs so
 * the companion never claims `⌥Space` / `Ctrl+Space` until the user toggles it
 * on and saves. Supports live validation (`validateShortcut`), atomic save with
 * native registration rollback (`saveShortcut`), and live delivery verification
 * (`testShortcut`).
 */
export const ComputerShortcutGroup: FC = () => {
	useI18nLocale();
	const platform = useMemo(() => rendererPlatform(), []);
	const computerPlatform = useMemo(
		() => toComputerPlatform(platform),
		[platform],
	);
	const suggestedDefault = useMemo(
		() => defaultComputerShortcut(computerPlatform),
		[computerPlatform],
	);
	const toggleId = useId();
	const fieldId = useId();
	const fieldRef = useRef<HTMLInputElement | null>(null);
	// Tracks whether the user has an unsaved opt-in toggle or recorded chord so
	// 15s `onStatusChanged` health refreshes update registration/delivery metadata
	// without wiping the in-progress draft.
	const dirtyRef = useRef(false);
	const validationSeqRef = useRef(0);

	const [state, setState] = useState<ComputerShortcutState>({
		enabled: false,
		value: "",
		display: "",
		status: "unavailable",
		deliveryVerified: false,
	});
	const [optInEnabled, setOptInEnabled] = useState(false);
	const [draftChord, setDraftChord] = useState("");
	const [recording, setRecording] = useState(false);
	const [saving, setSaving] = useState(false);
	const [testing, setTesting] = useState(false);
	const [validationIssue, setValidationIssue] =
		useState<ValidationIssue | null>(null);
	const [testFailed, setTestFailed] = useState(false);

	useEffect(() => {
		const api = window.api?.computer;
		if (!api) return;
		let active = true;
		const applyRemote = (next: ComputerShortcutState) => {
			if (!active) return;
			setState(next);
			if (!dirtyRef.current) {
				setOptInEnabled(next.enabled);
				setDraftChord(next.value);
			}
		};
		void api
			.getShortcut()
			.then(applyRemote)
			.catch(() => {});
		const unsubShortcut = api.onShortcutChanged(applyRemote);
		const unsubStatus = api.onStatusChanged((status) => {
			if (!active || !status?.shortcut) return;
			applyRemote(status.shortcut);
		});
		return () => {
			active = false;
			unsubShortcut();
			unsubStatus();
		};
	}, []);

	const api = window.api?.computer;
	if (!api) {
		return null;
	}

	const displayedDraft = draftChord
		? formatComputerShortcutDisplay(draftChord, computerPlatform) || draftChord
		: "";
	const hasUnsavedChanges =
		optInEnabled !== state.enabled ||
		(optInEnabled && draftChord !== state.value);
	const validationMessage = validationIssue
		? localizedComputerShortcutRejection(
				validationIssue.status,
				validationIssue.chord,
				validationIssue.display,
				computerPlatform,
			)
		: null;
	const stateErrorMessage =
		!validationMessage && state.enabled && state.status !== "registered"
			? localizedComputerShortcutRejection(
					state.status,
					state.value,
					state.display,
					computerPlatform,
				)
			: null;

	const handleToggle = async (checked: boolean) => {
		validationSeqRef.current += 1;
		setValidationIssue(null);
		setTestFailed(false);
		setOptInEnabled(checked);
		if (!checked) {
			if (!state.enabled) {
				// Toggling back off before ever saving discards the local draft cleanly.
				dirtyRef.current = false;
				setDraftChord("");
				return;
			}
			setSaving(true);
			try {
				const saved = await api.saveShortcut("");
				setState(saved);
				if (saved.enabled) {
					setOptInEnabled(saved.enabled);
					setValidationIssue({
						status: saved.status,
						chord: saved.value,
						display: saved.display,
					});
				} else {
					dirtyRef.current = false;
					setOptInEnabled(false);
					setDraftChord("");
				}
			} finally {
				setSaving(false);
			}
			return;
		}
		dirtyRef.current = true;
		const candidate = draftChord || suggestedDefault;
		setDraftChord(candidate);
		const seq = validationSeqRef.current;
		const verdict = await api.validateShortcut(candidate).catch(() => null);
		if (seq !== validationSeqRef.current) return;
		if (verdict && !verdict.ok) {
			setValidationIssue({
				status: verdict.status,
				chord: verdict.normalized || candidate,
				display: verdict.display,
			});
		}
		fieldRef.current?.focus();
	};

	const handleSave = async () => {
		validationSeqRef.current += 1;
		setValidationIssue(null);
		setTestFailed(false);
		const targetChord = optInEnabled ? draftChord : "";
		if (optInEnabled) {
			const verdict = await api.validateShortcut(targetChord);
			if (!verdict.ok) {
				setValidationIssue({
					status: verdict.status,
					chord: verdict.normalized || targetChord,
					display: verdict.display,
				});
				return;
			}
		}
		setSaving(true);
		try {
			const saved = await api.saveShortcut(targetChord);
			setState(saved);
			if (optInEnabled && saved.status !== "registered") {
				setValidationIssue({
					status: saved.status,
					chord: saved.value || targetChord,
					display: saved.display,
				});
			} else {
				dirtyRef.current = false;
				setOptInEnabled(saved.enabled);
				setDraftChord(saved.value);
			}
		} finally {
			setSaving(false);
		}
	};

	const handleTestDelivery = async () => {
		setValidationIssue(null);
		setTestFailed(false);
		setTesting(true);
		try {
			const outcome = await api.testShortcut(10_000);
			setState(outcome.state);
			setTestFailed(!outcome.delivered);
		} finally {
			setTesting(false);
		}
	};

	const handleResetDefault = async () => {
		validationSeqRef.current += 1;
		setValidationIssue(null);
		setTestFailed(false);
		setOptInEnabled(true);
		setDraftChord(suggestedDefault);
		dirtyRef.current = !(state.enabled && state.value === suggestedDefault);
		const seq = validationSeqRef.current;
		const verdict = await api
			.validateShortcut(suggestedDefault)
			.catch(() => null);
		if (seq !== validationSeqRef.current) return;
		if (verdict && !verdict.ok) {
			setValidationIssue({
				status: verdict.status,
				chord: verdict.normalized || suggestedDefault,
				display: verdict.display,
			});
		}
		fieldRef.current?.focus();
	};

	const handleClear = async () => {
		validationSeqRef.current += 1;
		setValidationIssue(null);
		setTestFailed(false);
		if (!state.enabled) {
			dirtyRef.current = false;
			setOptInEnabled(false);
			setDraftChord("");
			fieldRef.current?.focus();
			return;
		}
		setSaving(true);
		try {
			const saved = await api.saveShortcut("");
			setState(saved);
			if (saved.enabled) {
				setOptInEnabled(saved.enabled);
				setValidationIssue({
					status: saved.status,
					chord: saved.value,
					display: saved.display,
				});
			} else {
				dirtyRef.current = false;
				setOptInEnabled(false);
				setDraftChord("");
			}
		} finally {
			setSaving(false);
		}
		fieldRef.current?.focus();
	};

	const statusBadgeLabel = state.enabled
		? state.status === "registered"
			? state.deliveryVerified
				? t("ui.teamBridge.holds.state.confirmed_delivered")
				: t("ui.projects.project_model.active")
			: t("ui.settings.updates.app_updates_section.state_unavailable")
		: t("ui.plugins.disabled");

	const statusVariant =
		state.enabled && state.status === "registered"
			? state.deliveryVerified
				? "success"
				: "info"
			: "outline";

	return (
		<div
			data-search-row="keyboard.computer_shortcut"
			data-search-control
			data-computer-shortcut-section=""
			className="flex flex-col gap-3 border-b border-hairline pb-4"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-center gap-2">
					<h3 className="text-body-sm font-medium text-ink">
						{COMPUTER_PRODUCT_NAME}
					</h3>
					<Badge
						variant={statusVariant}
						data-computer-shortcut-status={state.status}
					>
						{statusBadgeLabel}
					</Badge>
				</div>
				<div className="flex items-center gap-2">
					<Label htmlFor={toggleId} className="text-body-sm text-ink-muted">
						{optInEnabled
							? t("ui.browser.extensions.status_enabled")
							: t("ui.browser.extensions.status_disabled")}
					</Label>
					<Switch
						id={toggleId}
						data-computer-shortcut-toggle=""
						checked={optInEnabled}
						disabled={saving || testing}
						aria-label={COMPUTER_PRODUCT_NAME}
						onCheckedChange={(checked) => {
							void handleToggle(checked);
						}}
					/>
				</div>
			</div>

			<div className="flex flex-wrap items-center gap-2">
				<Input
					id={fieldId}
					ref={fieldRef}
					readOnly
					disabled={!optInEnabled || saving}
					dir="ltr"
					data-computer-shortcut-input=""
					data-shortcut-recorder=""
					value={
						optInEnabled && displayedDraft
							? displayedDraft
							: t(
									"ui.settings.shortcuts.keyboard_shortcuts_section.no_shortcut",
								)
					}
					aria-label={t(
						"ui.settings.shortcuts.keyboard_shortcuts_section.label_press_the_keys_you_want",
						{ label: COMPUTER_PRODUCT_NAME },
					)}
					className={cn(
						"w-52",
						optInEnabled && displayedDraft
							? "font-mono text-body-sm"
							: "text-body-sm",
					)}
					onFocus={() => setRecording(true)}
					onBlur={() => setRecording(false)}
					onKeyDown={(event) => {
						if (!optInEnabled || saving) return;
						if (NAVIGATION_KEYS.has(event.key)) return;
						if (event.key === "Escape" || event.key === "Esc") {
							event.stopPropagation();
							setRecording(false);
							if (dirtyRef.current) {
								validationSeqRef.current += 1;
								dirtyRef.current = false;
								setOptInEnabled(state.enabled);
								setDraftChord(state.value);
								setValidationIssue(null);
							}
							return;
						}
						if (
							event.key === "Enter" &&
							!event.ctrlKey &&
							!event.metaKey &&
							!event.altKey &&
							!event.shiftKey
						) {
							setRecording(false);
							return;
						}
						const computerChord = captureComputerShortcutFromEvent({
							key: event.key,
							code: event.code,
							metaKey: event.metaKey,
							ctrlKey: event.ctrlKey,
							altKey: event.altKey,
							shiftKey: event.shiftKey,
							isComposing: event.nativeEvent.isComposing,
						});
						if (!computerChord) return;
						event.preventDefault();
						dirtyRef.current = true;
						validationSeqRef.current += 1;
						const seq = validationSeqRef.current;
						setDraftChord(computerChord);
						setTestFailed(false);
						void api
							.validateShortcut(computerChord)
							.then((verdict) => {
								if (seq !== validationSeqRef.current) return;
								if (verdict.ok) {
									setDraftChord(verdict.normalized);
									setValidationIssue(null);
								} else {
									setValidationIssue({
										status: verdict.status,
										chord: verdict.normalized || computerChord,
										display: verdict.display,
									});
								}
							})
							.catch(() => {});
					}}
				/>

				<Button
					variant="primary"
					size="sm"
					data-computer-shortcut-save=""
					disabled={
						saving ||
						testing ||
						!optInEnabled ||
						!draftChord ||
						!hasUnsavedChanges
					}
					onClick={() => {
						void handleSave();
					}}
				>
					{saving
						? t("ui.settings.configuration.backend_setting_row.saving")
						: t("ui.settings.configuration.backend_setting_row.save")}
				</Button>

				<Button
					variant="secondary"
					size="sm"
					data-computer-shortcut-test=""
					disabled={
						saving ||
						testing ||
						!state.enabled ||
						state.status !== "registered" ||
						hasUnsavedChanges
					}
					onClick={() => {
						void handleTestDelivery();
					}}
				>
					{testing
						? t("ui.common.actions.retrying")
						: t("ui.settings.integrations.integration_model.test")}
				</Button>

				{optInEnabled && draftChord !== suggestedDefault && (
					<Button
						variant="secondary"
						size="sm"
						aria-label={t(
							"ui.settings.shortcuts.keyboard_shortcuts_section.reset_label_to_its_default",
							{ label: COMPUTER_PRODUCT_NAME },
						)}
						disabled={saving || testing}
						onClick={() => {
							void handleResetDefault();
						}}
					>
						{t("ui.settings.shortcuts.keyboard_shortcuts_section.reset")}
					</Button>
				)}

				{(state.enabled || draftChord.length > 0) && (
					<Button
						variant="secondary"
						size="sm"
						aria-label={t(
							"ui.settings.shortcuts.keyboard_shortcuts_section.clear_label_s_shortcut",
							{ label: COMPUTER_PRODUCT_NAME },
						)}
						disabled={saving || testing}
						onClick={() => {
							void handleClear();
						}}
					>
						{t("ui.settings.shortcuts.keyboard_shortcuts_section.clear")}
					</Button>
				)}
			</div>

			{recording && optInEnabled && (
				<span className="text-meta text-ink-dim">
					{t(
						"ui.settings.shortcuts.keyboard_shortcuts_section.press_the_keys_you_want_esc_cancels",
					)}
				</span>
			)}

			{validationMessage && (
				<output
					data-computer-shortcut-error=""
					className="text-meta text-danger"
				>
					{validationMessage}
				</output>
			)}

			{stateErrorMessage && (
				<output className="text-meta text-danger">{stateErrorMessage}</output>
			)}

			{testFailed && (
				<output
					data-computer-shortcut-test-status="failed"
					className="text-meta text-danger"
				>
					{t("ui.settings.updates.app_updates_section.state_unavailable")}
				</output>
			)}

			<div className="flex items-center">
				<Button
					variant="link"
					size="sm"
					className="h-auto px-0 text-meta text-ink-muted hover:text-ink"
					data-computer-shortcuts-permissions-link=""
					onClick={() => {
						openSettings({ panel: "computer" });
					}}
				>
					{t("ui.computer.settings.shortcuts_link")}
				</Button>
			</div>
		</div>
	);
};
