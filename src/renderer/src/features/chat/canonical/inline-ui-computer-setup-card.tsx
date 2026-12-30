/**
 * Inline interactive `computer_setup` generative UI card.
 *
 * Lets the user enable Local Operator Computer, record or customize its global
 * summon shortcut, open it right away, or dismiss the card inline without
 * navigating into Settings. Shares the subtle transparent hairline frame
 * (`rounded-md border border-hairline p-3`) with `InlineActionsCard` and
 * `InlinePreferencesCard` so all generative cards sit quietly on the answer's
 * own ground across every theme (including Window Glass), while the primary
 * accent CTA button (`variant="primary"`) makes enabling one click away.
 */

import {
	captureComputerShortcutFromEvent,
	localizedComputerShortcutRejection,
	toComputerPlatform,
} from "@features/settings/components/computer-shortcut-group";
import { openSettings } from "@features/settings/settings-dialog-store";
import { Badge, Button, Input } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { NAVIGATION_KEYS } from "@shared/keymap/chord-capture";
import { cn } from "@shared/lib/utils";
import {
	isInlineCardDismissed,
	writeInlineCardDismissed,
} from "@shared/store/inline-card-dismissals";
import { ChevronRight, X } from "lucide-react";
import {
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	COMPUTER_PRODUCT_NAME,
	type ComputerShortcutState,
	defaultComputerShortcut,
	formatComputerShortcutDisplay,
} from "../../../../../shared/computer-use";
import { rendererPlatform } from "../../../mini-view/renderer-platform";
import { InlineMarkdown } from "./inline-markdown";
import { useInlineUiContext } from "./inline-ui-context";
import type { InlineComputerSetup } from "./inline-ui-parts";

interface ValidationIssue {
	status: ComputerShortcutState["status"];
	chord: string;
	display: string;
}

export function InlineComputerSetupCard({
	value,
	slot,
}: { value: InlineComputerSetup; slot?: string }) {
	useI18nLocale();
	const titleId = useId();
	const fieldId = useId();
	const errorId = useId();
	const { conversation = null } = useInlineUiContext();

	const platform = useMemo(() => rendererPlatform(), []);
	const computerPlatform = useMemo(
		() => toComputerPlatform(platform),
		[platform],
	);
	const platformDefault = useMemo(
		() => defaultComputerShortcut(computerPlatform),
		[computerPlatform],
	);
	const initialSuggestedChord = value.suggestedShortcut || platformDefault;

	const [dismissed, setDismissed] = useState(() =>
		isInlineCardDismissed(conversation, slot, value),
	);
	const toggleRef = useRef<HTMLButtonElement>(null);
	const restoreFocusRef = useRef(false);
	useLayoutEffect(() => {
		if (restoreFocusRef.current) {
			toggleRef.current?.focus({ preventScroll: true });
		}
		restoreFocusRef.current = false;
	});

	// Keep dismissal synced if conversation/slot/card payload changes.
	useEffect(() => {
		setDismissed(isInlineCardDismissed(conversation, slot, value));
	}, [conversation, slot, value]);

	const dirtyRef = useRef(false);
	const mountedRef = useRef(true);
	const inFlightRef = useRef(false);
	const validationSeqRef = useRef(0);
	const [loaded, setLoaded] = useState(() => !window.api?.computer);
	const [state, setState] = useState<ComputerShortcutState>({
		enabled: false,
		value: "",
		display: "",
		status: "unavailable",
		deliveryVerified: false,
	});
	const [draftChord, setDraftChord] = useState(initialSuggestedChord);
	const [recording, setRecording] = useState(false);
	const [saving, setSaving] = useState(false);
	const [validationIssue, setValidationIssue] =
		useState<ValidationIssue | null>(null);

	useEffect(() => {
		mountedRef.current = true;
		const api = window.api?.computer;
		if (!api) {
			setLoaded(true);
			return () => {
				mountedRef.current = false;
			};
		}
		let active = true;
		const applyRemote = (next: ComputerShortcutState) => {
			if (!active) return;
			setState(next);
			setLoaded(true);
			if (!dirtyRef.current) {
				setDraftChord(
					next.enabled && next.value ? next.value : initialSuggestedChord,
				);
			}
		};
		void api
			.getShortcut()
			.then(applyRemote)
			.catch(() => {
				if (active) setLoaded(true);
			});
		const unsubShortcut = api.onShortcutChanged(applyRemote);
		const unsubStatus = api.onStatusChanged((status) => {
			if (!active || !status?.shortcut) return;
			applyRemote(status.shortcut);
		});
		return () => {
			active = false;
			mountedRef.current = false;
			unsubShortcut();
			unsubStatus();
		};
	}, [initialSuggestedChord]);

	const toggleDismiss = () => {
		const next = !dismissed;
		restoreFocusRef.current = true;
		writeInlineCardDismissed(conversation, slot, value, next);
		setDismissed(next);
	};

	const dismissLabel = t("ui.chat.canonical.inline_ui.reply.dismiss_card");
	const reopenLabel = t("ui.chat.canonical.inline_ui.reply.resume_card");

	if (dismissed) {
		return (
			<button
				ref={toggleRef}
				type="button"
				data-inline-reopen=""
				data-lo-inline-ui="computer_setup"
				onClick={toggleDismiss}
				className={cn(
					"flex min-h-9 w-full min-w-0 items-center gap-2 rounded-md border border-hairline px-3 py-1.5 text-start text-body-sm text-ink-muted hover:bg-row-hover-surface hover:text-ink focus-visible:bg-row-hover-surface focus-visible:outline-2 focus-visible:outline-accent focus-visible:-outline-offset-2!",
				)}
			>
				<ChevronRight
					aria-hidden="true"
					className={cn("size-4 shrink-0 text-ink-dim rtl:scale-x-[-1]")}
				/>
				<InlineMarkdown
					className={cn("min-w-0 flex-1 truncate")}
					text={value.title}
					links="text"
				/>
				<span className={cn("shrink-0 whitespace-nowrap text-meta")}>
					{reopenLabel}
				</span>
			</button>
		);
	}

	const api = window.api?.computer;
	const isActive = state.enabled && state.status === "registered";
	const effectiveChord = draftChord || initialSuggestedChord;
	const displayedDraft = effectiveChord
		? formatComputerShortcutDisplay(effectiveChord, computerPlatform) ||
			effectiveChord
		: "";
	const hasUnsavedChanges = state.enabled && effectiveChord !== state.value;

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

	const statusBadgeLabel = state.enabled
		? state.status === "registered"
			? t("ui.projects.project_model.active")
			: t("ui.settings.updates.app_updates_section.state_unavailable")
		: t("ui.plugins.disabled");
	const statusVariant = isActive ? "success" : "outline";

	const handleSave = async () => {
		if (!api || inFlightRef.current || saving) return;
		inFlightRef.current = true;
		setSaving(true);
		const seq = ++validationSeqRef.current;
		setValidationIssue(null);
		const targetChord = effectiveChord;
		const prevRegistered =
			state.enabled && state.status === "registered" ? state : null;
		try {
			const verdict = await api.validateShortcut(targetChord).catch(() => null);
			if (!mountedRef.current || seq !== validationSeqRef.current) return;
			if (verdict && !verdict.ok) {
				setValidationIssue({
					status: verdict.status,
					chord: verdict.normalized || targetChord,
					display: verdict.display,
				});
				return;
			}
			const saved = await api.saveShortcut(verdict?.normalized || targetChord);
			if (!mountedRef.current || seq !== validationSeqRef.current) return;
			if (saved.status !== "registered") {
				// Preserve an active previous registration on OS rollback so the card
				// doesn't falsely show "Unavailable" while surfacing the rejection alert.
				if (!prevRegistered) {
					setState(saved);
				}
				setValidationIssue({
					status: saved.status,
					chord: saved.value || targetChord,
					display: saved.display,
				});
			} else {
				setState(saved);
				dirtyRef.current = false;
				setDraftChord(saved.value);
			}
		} catch {
			if (!mountedRef.current) return;
			setValidationIssue({
				status: "unavailable",
				chord: targetChord,
				display: displayedDraft,
			});
		} finally {
			inFlightRef.current = false;
			if (mountedRef.current) {
				setSaving(false);
			}
		}
	};

	const handleDisable = async () => {
		if (!api || inFlightRef.current || saving) return;
		inFlightRef.current = true;
		setSaving(true);
		const seq = ++validationSeqRef.current;
		setValidationIssue(null);
		try {
			const saved = await api.saveShortcut("");
			if (!mountedRef.current || seq !== validationSeqRef.current) return;
			setState(saved);
			if (saved.enabled) {
				setValidationIssue({
					status: saved.status,
					chord: saved.value,
					display: saved.display,
				});
			} else {
				dirtyRef.current = false;
				setDraftChord(initialSuggestedChord);
			}
		} catch {
			if (!mountedRef.current) return;
			setValidationIssue({
				status: "unavailable",
				chord: state.value || effectiveChord,
				display: state.display || displayedDraft,
			});
		} finally {
			inFlightRef.current = false;
			if (mountedRef.current) {
				setSaving(false);
			}
		}
	};

	const handleResetDefault = async () => {
		validationSeqRef.current += 1;
		setValidationIssue(null);
		setDraftChord(platformDefault);
		dirtyRef.current = !(state.enabled && state.value === platformDefault);
		if (!api) return;
		const seq = validationSeqRef.current;
		const verdict = await api
			.validateShortcut(platformDefault)
			.catch(() => null);
		if (seq !== validationSeqRef.current) return;
		if (verdict && !verdict.ok) {
			setValidationIssue({
				status: verdict.status,
				chord: verdict.normalized || platformDefault,
				display: verdict.display,
			});
		}
	};

	const handleOpen = () => {
		if (!api) return;
		void api.showHud("desktop-ui").catch(() => {});
	};

	const showPrimaryCta = !isActive || hasUnsavedChanges;
	const primaryCtaLabel = saving
		? t("ui.agentMessages.settings.saving")
		: isActive
			? t("ui.settings.configuration.backend_setting_row.save")
			: (value.ctaLabel ?? t("ui.agentMessages.settings.action.enable"));

	return (
		<section
			data-inline-card={slot ?? titleId}
			aria-labelledby={titleId}
			data-lo-inline-ui="computer_setup"
			data-computer-setup-state={isActive ? "enabled" : "disabled"}
			className={cn("min-w-0 rounded-md border border-hairline p-3 text-start")}
		>
			<div className={cn("mb-3 flex items-start justify-between gap-3")}>
				<div className={cn("flex min-w-0 flex-col gap-1")}>
					<div className={cn("flex flex-wrap items-center gap-2")}>
						<h3
							id={titleId}
							className={cn(
								"wrap-anywhere text-heading font-semibold text-ink",
							)}
						>
							<InlineMarkdown text={value.title} />
						</h3>
						{api && loaded ? (
							<Badge
								variant={statusVariant}
								data-computer-setup-status={state.status}
							>
								{statusBadgeLabel}
							</Badge>
						) : null}
					</div>
					{value.description ? (
						<p
							className={cn(
								"wrap-anywhere text-body-sm text-ink-muted leading-[1.6]",
							)}
						>
							<InlineMarkdown text={value.description} />
						</p>
					) : null}
				</div>
				<button
					ref={toggleRef}
					type="button"
					aria-label={dismissLabel}
					aria-describedby={titleId}
					title={dismissLabel}
					data-inline-dismiss=""
					onClick={toggleDismiss}
					className={cn(
						"inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-ink-dim hover:bg-row-hover-surface hover:text-ink focus-visible:outline-2 focus-visible:outline-accent",
					)}
				>
					<X aria-hidden="true" className={cn("size-4")} />
				</button>
			</div>

			{api ? (
				<div className={cn("flex flex-col gap-2")}>
					<div className={cn("flex flex-wrap items-center gap-2")}>
						<Input
							id={fieldId}
							readOnly
							disabled={saving || !loaded}
							dir="ltr"
							data-computer-setup-input=""
							data-shortcut-recorder=""
							aria-invalid={
								Boolean(validationMessage || stateErrorMessage) || undefined
							}
							aria-describedby={
								validationMessage || stateErrorMessage ? errorId : undefined
							}
							value={
								displayedDraft ||
								t(
									"ui.settings.shortcuts.keyboard_shortcuts_section.no_shortcut",
								)
							}
							aria-label={t(
								"ui.settings.shortcuts.keyboard_shortcuts_section.label_press_the_keys_you_want",
								{ label: COMPUTER_PRODUCT_NAME },
							)}
							className={cn("h-8 w-44 font-mono text-body-sm")}
							onFocus={() => setRecording(true)}
							onBlur={() => setRecording(false)}
							onKeyDown={(event) => {
								if (saving) return;
								if (NAVIGATION_KEYS.has(event.key)) return;
								if (event.key === "Escape" || event.key === "Esc") {
									event.stopPropagation();
									setRecording(false);
									validationSeqRef.current += 1;
									dirtyRef.current = false;
									setDraftChord(
										state.enabled && state.value
											? state.value
											: initialSuggestedChord,
									);
									setValidationIssue(null);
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
								const captured = captureComputerShortcutFromEvent({
									key: event.key,
									code: event.code,
									metaKey: event.metaKey,
									ctrlKey: event.ctrlKey,
									altKey: event.altKey,
									shiftKey: event.shiftKey,
									isComposing: event.nativeEvent.isComposing,
								});
								if (!captured) return;
								event.preventDefault();
								dirtyRef.current = true;
								validationSeqRef.current += 1;
								const seq = validationSeqRef.current;
								setDraftChord(captured);
								void api
									.validateShortcut(captured)
									.then((verdict) => {
										if (seq !== validationSeqRef.current) return;
										if (verdict.ok) {
											setDraftChord(verdict.normalized);
											setValidationIssue(null);
										} else {
											setValidationIssue({
												status: verdict.status,
												chord: verdict.normalized || captured,
												display: verdict.display,
											});
										}
									})
									.catch(() => {});
							}}
						/>

						{showPrimaryCta ? (
							<Button
								type="button"
								size="sm"
								variant="primary"
								data-computer-setup-enable=""
								disabled={
									!loaded ||
									saving ||
									!effectiveChord ||
									Boolean(validationIssue)
								}
								onClick={() => {
									void handleSave();
								}}
							>
								<InlineMarkdown text={primaryCtaLabel} links="text" />
							</Button>
						) : (
							<Button
								type="button"
								size="sm"
								variant="outline"
								data-computer-setup-open=""
								disabled={!loaded || saving}
								aria-label={`${t("ui.command_palette.command_palette.open")} ${COMPUTER_PRODUCT_NAME}`}
								onClick={handleOpen}
							>
								{t("ui.command_palette.command_palette.open")}
							</Button>
						)}

						{effectiveChord !== platformDefault ? (
							<Button
								type="button"
								size="sm"
								variant="ghost"
								data-computer-setup-reset=""
								disabled={!loaded || saving}
								aria-label={t(
									"ui.settings.shortcuts.keyboard_shortcuts_section.reset_label_to_its_default",
									{ label: COMPUTER_PRODUCT_NAME },
								)}
								onClick={() => {
									void handleResetDefault();
								}}
							>
								{t("ui.settings.shortcuts.keyboard_shortcuts_section.reset")}
							</Button>
						) : null}

						{state.enabled ? (
							<Button
								type="button"
								size="sm"
								variant="ghost"
								data-computer-setup-disable=""
								disabled={!loaded || saving}
								onClick={() => {
									void handleDisable();
								}}
							>
								{t("ui.agentMessages.settings.action.turn_off")}
							</Button>
						) : null}
					</div>

					{recording ? (
						<p className={cn("text-meta text-ink-muted")}>
							{t(
								"ui.settings.shortcuts.keyboard_shortcuts_section.press_the_keys_you_want_esc_cancels",
							)}
						</p>
					) : null}

					{validationMessage || stateErrorMessage ? (
						<p
							id={errorId}
							role="alert"
							data-computer-setup-error=""
							className={cn("text-meta text-danger")}
						>
							{validationMessage ?? stateErrorMessage}
						</p>
					) : null}
				</div>
			) : (
				<div className={cn("flex flex-wrap items-center gap-2")}>
					{displayedDraft ? (
						<kbd
							dir="ltr"
							className={cn(
								"rounded-xs border border-hairline px-2 py-1 font-mono text-meta text-ink",
							)}
						>
							{displayedDraft}
						</kbd>
					) : null}
					<Button
						type="button"
						size="sm"
						variant="primary"
						data-computer-setup-settings=""
						onClick={() => openSettings({ panel: "shortcuts" })}
					>
						{t(
							"ui.settings.configuration.delegated_cleanup_notice.open_settings",
						)}
					</Button>
				</div>
			)}
		</section>
	);
}
