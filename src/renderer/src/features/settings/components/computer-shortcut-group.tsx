import { Badge, Button, Input, Label, Switch } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import {
	MODIFIER_ONLY_KEYS,
	NAVIGATION_KEYS,
	chordFromEvent,
} from "@shared/keymap/chord-capture";
import { cn } from "@shared/lib/utils";
import type { FC } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
	COMPUTER_PRODUCT_NAME,
	type ComputerShortcutState,
	defaultComputerShortcut,
	formatComputerShortcutDisplay,
} from "../../../../../shared/computer-use";
import { rendererPlatform } from "../../../mini-view/renderer-platform";

function normalizeCapturedToComputerChord(
	candidate: string,
	platform: string,
): string {
	const mapped = candidate
		.split("+")
		.map((part) => {
			const lower = part.trim().toLowerCase();
			if (lower === "primary") {
				return platform === "darwin" ? "meta" : "ctrl";
			}
			return lower;
		})
		.filter((part) => part.length > 0);
	return mapped.join("+");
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
	const suggestedDefault = useMemo(
		() => defaultComputerShortcut(platform),
		[platform],
	);
	const toggleId = useId();
	const fieldId = useId();
	const fieldRef = useRef<HTMLInputElement | null>(null);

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
	const [validationMessage, setValidationMessage] = useState<string | null>(
		null,
	);
	const [testFailed, setTestFailed] = useState(false);

	useEffect(() => {
		const api = window.api?.computer;
		if (!api) return;
		let active = true;
		const applyRemote = (next: ComputerShortcutState) => {
			if (!active) return;
			setState(next);
			setOptInEnabled(next.enabled);
			setDraftChord(next.value);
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
		? formatComputerShortcutDisplay(draftChord, platform) || draftChord
		: "";
	const hasUnsavedChanges =
		optInEnabled !== state.enabled ||
		(optInEnabled && draftChord !== state.value);

	const handleToggle = async (checked: boolean) => {
		setValidationMessage(null);
		setTestFailed(false);
		setOptInEnabled(checked);
		if (!checked) {
			setSaving(true);
			try {
				const saved = await api.saveShortcut("");
				setState(saved);
				setOptInEnabled(saved.enabled);
				setDraftChord(saved.value);
				if (saved.reason && saved.enabled) {
					setValidationMessage(saved.reason);
				}
			} finally {
				setSaving(false);
			}
			return;
		}
		const candidate = draftChord || suggestedDefault;
		setDraftChord(candidate);
		const verdict = await api.validateShortcut(candidate).catch(() => null);
		if (verdict && !verdict.ok && verdict.reason) {
			setValidationMessage(verdict.reason);
		}
		fieldRef.current?.focus();
	};

	const handleSave = async () => {
		setValidationMessage(null);
		setTestFailed(false);
		const targetChord = optInEnabled ? draftChord : "";
		if (optInEnabled) {
			const verdict = await api.validateShortcut(targetChord);
			if (!verdict.ok) {
				setValidationMessage(verdict.reason ?? null);
				return;
			}
		}
		setSaving(true);
		try {
			const saved = await api.saveShortcut(targetChord);
			setState(saved);
			if (optInEnabled && saved.status !== "registered") {
				setValidationMessage(saved.reason ?? null);
			} else {
				setOptInEnabled(saved.enabled);
				setDraftChord(saved.value);
			}
		} finally {
			setSaving(false);
		}
	};

	const handleTestDelivery = async () => {
		setValidationMessage(null);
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
		setValidationMessage(null);
		setTestFailed(false);
		setOptInEnabled(true);
		setDraftChord(suggestedDefault);
		const verdict = await api
			.validateShortcut(suggestedDefault)
			.catch(() => null);
		if (verdict && !verdict.ok && verdict.reason) {
			setValidationMessage(verdict.reason);
		}
		fieldRef.current?.focus();
	};

	const handleClear = async () => {
		setValidationMessage(null);
		setTestFailed(false);
		setSaving(true);
		try {
			const saved = await api.saveShortcut("");
			setState(saved);
			setOptInEnabled(false);
			setDraftChord("");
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
						if (
							event.key === "Escape" ||
							event.key === "Esc" ||
							(event.key === "Enter" &&
								!event.ctrlKey &&
								!event.metaKey &&
								!event.altKey &&
								!event.shiftKey)
						) {
							if (event.key === "Escape" || event.key === "Esc") {
								event.stopPropagation();
							}
							setRecording(false);
							return;
						}
						if (
							MODIFIER_ONLY_KEYS.has(event.key) ||
							event.nativeEvent.isComposing
						) {
							return;
						}
						const candidate = chordFromEvent({
							key: event.key,
							code: event.code,
							metaKey: event.metaKey,
							ctrlKey: event.ctrlKey,
							altKey: event.altKey,
							shiftKey: event.shiftKey,
						});
						if (!candidate) return;
						event.preventDefault();
						const computerChord = normalizeCapturedToComputerChord(
							candidate,
							platform,
						);
						setDraftChord(computerChord);
						setTestFailed(false);
						void api.validateShortcut(computerChord).then((verdict) => {
							if (verdict.ok) {
								setDraftChord(verdict.normalized);
								setValidationMessage(null);
							} else {
								setValidationMessage(verdict.reason ?? null);
							}
						});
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

			{!validationMessage &&
				state.enabled &&
				state.reason &&
				state.status !== "registered" && (
					<output className="text-meta text-danger">{state.reason}</output>
				)}

			{testFailed && (
				<output
					data-computer-shortcut-test-status="failed"
					className="text-meta text-danger"
				>
					{t("ui.settings.updates.app_updates_section.state_unavailable")}
				</output>
			)}
		</div>
	);
};
