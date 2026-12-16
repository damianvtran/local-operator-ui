import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
/**
 * The Keyboard shortcuts group (issue #928): one row per registry action, each
 * recording and clearing its own chord.
 *
 * WHY A SECTION AND NOT A ROW IN THE BACKEND REGISTRY. These bindings are
 * RENDERER-LOCAL (see `ui-preferences-store.shortcutBindings` for the whole
 * argument: the backend's `keymap.*` rows cannot carry a UI action without a
 * backend release), so they are not rows of the `/v1/settings` projection the
 * Backend section renders — a second editor for one wire is exactly what
 * `speech-section` argues against, and here the wire itself does not exist. The
 * section IS the single editor of this store field.
 *
 * THE ROW'S STATES, as the round's contract states them: assigned (default or
 * override; an override also shows Reset), cleared (the explicit no-chord state
 * — `No shortcut` plus Reset, UX round 1's U4), recording (the field has focus —
 * the hint appears with it), refused/conflict (the previous value is KEPT and
 * the sentence is shown under the field). Every state is reachable by keyboard
 * alone: the field is Tab-reachable, Tab and Shift+Tab LEAVE the recording
 * rather than being refused (U1 — one Tab then reaches Reset), Escape/Enter end
 * the recording cue while the field keeps focus (U2 — a blur dropped the caret
 * to `<body>` and sent the next Tab back to the page top), and Clear/Reset hand
 * focus back to the field as they delete themselves. Re-pressing the chord a
 * row already answers records nothing, and pressing the row's DEFAULT while an
 * override exists is the override's own reset (U3).
 *
 * WHAT IS DELIBERATELY INERT: paste. The field is `readOnly`, so a pasted
 * string is neither a chord this runtime could replay nor a keystroke the
 * reader made — a pasted value that "took" would be a binding nobody pressed.
 *
 * THE REFUSAL SENTENCES COME FROM `captureRefusal` (reserved, taken, needs a
 * modifier, not a bindable key), so the recorder and the store's write boundary
 * refuse the same set in the same words — the field only decides WHEN to ask,
 * and passes the platform it read so the needs-a-modifier sentence names the
 * keys this machine has (U5).
 */

import { Button, Input, Label } from "@shared/components/ui";
import {
	recordingExternalClaims,
	useRecordingShortcutState,
} from "@shared/hooks/use-recording-shortcut";
import { subscribeLocale } from "@shared/i18n";
import {
	MODIFIER_ONLY_KEYS,
	NAVIGATION_KEYS,
	chordFromEvent,
} from "@shared/keymap/chord-capture";
import {
	captureRefusal,
	chordGlyph,
	effectiveChord,
	isSendAction,
} from "@shared/keymap/keymap-chord";
import {
	KEYMAP_ACTIONS,
	type KeymapAction,
	RESERVED_CHORDS,
} from "@shared/keymap/keymap-registry";
import { cn } from "@shared/lib/utils";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { Keyboard } from "lucide-react";
import type { FC, RefObject } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { recordingConflictVariants } from "../../../../../shared/recording-shortcut";
import { rendererPlatform } from "../../../mini-view/renderer-platform";
import { ComputerShortcutGroup } from "./computer-shortcut-group";
import { SettingsSection } from "./settings-section";
import { SpeechShortcutsGroup } from "./speech-shortcuts-group";

/*
 * Tooltips use an imperative ("Open console") while these rows name the
 * destination ("Console"). Keep those as separate messages: stripping an
 * English prefix would produce the wrong grammar as soon as the action is
 * translated, and would silently fall back to the whole imperative.
 */
const rowLabel = (action: KeymapAction): string => {
	switch (action.id) {
		case "panel.console":
			return t("ui.settings.shortcuts.row.console");
		case "panel.canvas":
			return t("ui.settings.shortcuts.row.canvas");
		case "panel.run":
			return t("ui.settings.shortcuts.row.execution");
		case "panel.ask":
			return t("ui.settings.shortcuts.row.asks");
		case "panel.browser":
			return t("ui.settings.shortcuts.row.browser");
		case "panel.code":
			return t("ui.settings.shortcuts.row.code_review");
		case "panel.projects":
			return t("ui.settings.shortcuts.row.linked_projects");
		case "composer.send_steer":
			return t("ui.settings.shortcuts.action.send_steer");
		case "composer.send_queue":
			return t("ui.settings.shortcuts.action.send_queue");
		case "composer.send_both":
			return t("ui.settings.shortcuts.action.send_both");
	}
};

/**
 * The send row's one-line help: which mode the key selects. The backend rows
 * carry the same three sentences as their audited helps; the desktop rows
 * print the short half, because the backend help's terminal caveat does not
 * apply to a desktop key.
 */
const rowHelp = (action: KeymapAction): string | null => {
	switch (action.id) {
		case "composer.send_steer":
			return t("ui.settings.shortcuts.row_help.send_steer");
		case "composer.send_queue":
			return t("ui.settings.shortcuts.row_help.send_queue");
		case "composer.send_both":
			return t("ui.settings.shortcuts.row_help.send_both");
		default:
			return null;
	}
};

const recordingClaimLabel = () => t("ui.chat.composer.start_recording");

/** Main owns the effective claims snapshot; revision ordering drops stale sends. */
export function useSyncRecordingClaims(): void {
	useEffect(() => {
		let rev = 0;
		const publish = () => {
			const bindings = useUiPreferencesStore.getState().shortcutBindings;
			const claims = new Map<string, string>(RESERVED_CHORDS);
			for (const action of KEYMAP_ACTIONS) {
				const chord = effectiveChord(action.id, bindings);
				if (!chord) continue;
				const label = rowLabel(action);
				for (const variant of recordingConflictVariants(
					chord,
					rendererPlatform(),
				)) {
					claims.set(variant, label);
				}
			}
			window.api?.recordingShortcut?.syncClaims(
				++rev,
				[...claims].map(([chord, label]) => ({ chord, label })),
			);
		};
		publish();
		const unsubscribeBindings = useUiPreferencesStore.subscribe(
			(state, previous) => {
				if (state.shortcutBindings !== previous.shortcutBindings) publish();
			},
		);
		const unsubscribeLocale = subscribeLocale(publish);
		return () => {
			unsubscribeBindings();
			unsubscribeLocale();
		};
	}, []);
}

const ShortcutRow: FC<{ action: KeymapAction }> = ({ action }) => {
	const recordingState = useRecordingShortcutState();
	const externalClaims = recordingExternalClaims(
		recordingState,
		recordingClaimLabel(),
	);
	useI18nLocale();
	const fieldId = useId();
	const fieldRef = useRef<HTMLInputElement | null>(null);
	/*
	 * The WHOLE map is subscribed for the refusal check (a candidate is refused
	 * against every other action's effective chord), and the row's own override
	 * for the Reset state — reading the narrower field off the same store keeps
	 * one source and two subscriptions, which zustand handles per selector.
	 */
	const bindings = useUiPreferencesStore((s) => s.shortcutBindings);
	const override = bindings[action.id];
	const setShortcutBinding = useUiPreferencesStore((s) => s.setShortcutBinding);
	const clearShortcutBinding = useUiPreferencesStore(
		(s) => s.clearShortcutBinding,
	);
	const [recording, setRecording] = useState(false);
	/*
	 * The refusal explains the LAST press, so it is cleared by the next accepted
	 * capture and by leaving the field — never committed anywhere, because
	 * nothing was committed.
	 */
	const [refusal, setRefusal] = useState<string | null>(null);
	const platform = useMemo(rendererPlatform, []);
	const effective = effectiveChord(action.id, bindings);
	const label = rowLabel(action);
	const help = rowHelp(action);
	// Reset after Clear on a row whose default is unbound does nothing visible:
	// the override is already the no-chord state it restores to. The button
	// would reappear and vanish with no change in between.
	const showReset =
		override !== undefined &&
		!(action.defaultChord === null && override === null);
	return (
		<div
			data-search-row={`keyboard.${action.id}`}
			data-search-control
			className="flex flex-col gap-1"
		>
			<div className="flex flex-wrap items-center gap-2">
				<Label htmlFor={fieldId} className="w-32 text-body-sm text-ink">
					{label}
				</Label>
				<Input
					id={fieldId}
					readOnly
					/*
					 * The chord cap reads left-to-right in every locale: on a
					 * right-to-left surface the glyph `⌘Enter` would otherwise
					 * reorder to `Enter⌘`, so the direction is pinned to `ltr`
					 * here rather than inherited from the page.
					 */
					dir="ltr"
					value={
						effective === null
							? t(
									"ui.settings.shortcuts.keyboard_shortcuts_section.no_shortcut",
								)
							: chordGlyph(effective, platform)
					}
					aria-label={t(
						"ui.settings.shortcuts.keyboard_shortcuts_section.label_press_the_keys_you_want",
						{ label: String(label) },
					)}
					/*
					 * The row's stable hook for stories and capture rigs: the label
					 * above is copy and moves with the design, while this names the
					 * ACTION (persisted data), so a rig can find the field it means
					 * even after a wording pass.
					 */
					data-shortcut-action={action.id}
					/* Marked for the page's Esc handler (`settings-escape.ts`): the recorder
					   owns a press that cancels it, and the field stops the bubble below. */
					data-shortcut-recorder=""
					ref={fieldRef}
					className={cn(
						"w-52",
						effective === null ? "text-body-sm" : "font-mono text-body-sm",
					)}
					onFocus={() => setRecording(true)}
					onBlur={() => {
						setRecording(false);
						setRefusal(null);
					}}
					onKeyDown={(event) => {
						/*
						 * TAB NAVIGATES (UX round 1's U1): the press is left to the browser — no
						 * refusal, no `preventDefault` — so focus moves exactly as it does
						 * anywhere else in the product, one press reaches Reset, and the field's
						 * own `onBlur` ends the recording. Refusing it bought nothing and cost
						 * the section its keyboard path.
						 */
						if (NAVIGATION_KEYS.has(event.key)) return;
						/*
						 * Cancel/commit first: a keystroke that ends the edit is not a
						 * binding, so it must not reach the recorder at all (the hotkey
						 * field's own rule, one extractor over). It clears the recording CUE
						 * but keeps the field's focus (UX round 1's U2): a blur here dropped
						 * the caret to `<body>` and the next Tab restarted at the top of the
						 * page, while blur-and-refocus would re-arm the recording and make
						 * Escape a visible no-op. The next captured key re-arms the cue.
						 * A bare Enter ends the edit on every row — including the send
						 * rows, where Enter is the plain send and a bare press can never be
						 * "the chord this row answers". Only a MODIFIED Enter reaches the
						 * recorder below, where the send rows accept it and the panel rows
						 * hear the Sending-rows sentence (`panel_enter`).
						 */
						if (
							event.key === "Escape" ||
							event.key === "Esc" ||
							(event.key === "Enter" &&
								!event.ctrlKey &&
								!event.metaKey &&
								!event.altKey &&
								!event.shiftKey)
						) {
							/*
							 * ESC STOPS HERE (the page's close handler is an ancestor). The press is
							 * the recorder's cancel, not a request to leave Settings - and Enter,
							 * which also ends the edit, is left to bubble because it is still the
							 * composer's plain send elsewhere in the page.
							 */
							if (event.key === "Escape" || event.key === "Esc") {
								event.stopPropagation();
							}
							setRecording(false);
							setRefusal(null);
							return;
						}
						// A modifier alone is not a gesture, and an IME composition is
						// not the candidate its half-typed key reports.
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
						const sentence = captureRefusal(
							candidate,
							action.id,
							bindings,
							platform,
							externalClaims,
						);
						if (sentence !== null) {
							event.preventDefault();
							setRecording(true);
							setRefusal(sentence);
							return;
						}
						/*
						 * U3: the chord the row already answers changes nothing. Re-pressing the
						 * displayed chord must not plant an override equal to it — nothing
						 * visibly changed, so nothing should appear to have changed, and an
						 * override map full of default-identical entries misleads whoever
						 * inspects later what they customised.
						 */
						if (candidate === effective) {
							setRecording(true);
							setRefusal(null);
							return;
						}
						event.preventDefault();
						setRecording(true);
						setRefusal(null);
						/*
						 * ...and pressing a row's DEFAULT while an override exists is the
						 * override's own reset: the entry is deleted rather than stored with a
						 * value identical to the default (U3's second half).
						 */
						if (candidate === action.defaultChord) {
							setShortcutBinding(action.id, null, externalClaims);
						} else if (candidate !== null) {
							// A null candidate never reaches here (captureRefusal refuses it
							// by name), so the chord is a real one the store will
							// canonicalise again at its own boundary.
							setShortcutBinding(action.id, candidate, externalClaims);
						}
					}}
				/>
				{effective !== null && (
					<Button
						variant="secondary"
						size="sm"
						aria-label={t(
							"ui.settings.shortcuts.keyboard_shortcuts_section.clear_label_s_shortcut",
							{ label: String(label) },
						)}
						onClick={() => {
							/*
							 * CLEAR IS NOT RESET (UX round 1's U4): the explicit no-chord
							 * state — the action stops answering entirely and its default is
							 * freed for another row — where Reset restores the default. The
							 * button deletes itself and hands focus back to the field, so a
							 * keyboard user keeps their place.
							 */
							clearShortcutBinding(action.id);
							fieldRef.current?.focus();
						}}
					>
						{t("ui.settings.shortcuts.keyboard_shortcuts_section.clear")}
					</Button>
				)}
				{showReset && (
					<Button
						variant="secondary"
						size="sm"
						aria-label={t(
							"ui.settings.shortcuts.keyboard_shortcuts_section.reset_label_to_its_default",
							{ label: String(label) },
						)}
						onClick={() => {
							setShortcutBinding(action.id, null, externalClaims);
							fieldRef.current?.focus();
						}}
					>
						{t("ui.settings.shortcuts.keyboard_shortcuts_section.reset")}
					</Button>
				)}
			</div>
			{help !== null && <span className="text-meta text-ink-dim">{help}</span>}
			{recording && (
				<span className="text-meta text-ink-dim">
					{isSendAction(action.id)
						? t("ui.settings.shortcuts.capture.send_prompt")
						: t(
								"ui.settings.shortcuts.keyboard_shortcuts_section.press_the_keys_you_want_esc_cancels",
							)}
				</span>
			)}
			{refusal !== null && (
				<output className="text-meta text-danger">{refusal}</output>
			)}
		</div>
	);
};

export const KeyboardShortcutsSection: FC<{
	/** Scroll target for the settings sidebar. */
	sectionRef?: RefObject<HTMLDivElement>;
	/** The `?setting=` deep link's key: a promoted speech row focuses itself. */
	focusKey?: string | null;
}> = ({ sectionRef, focusKey }) => {
	useI18nLocale();
	return (
		<SettingsSection
			title={t(
				"ui.settings.shortcuts.keyboard_shortcuts_section.keyboard_shortcuts",
			)}
			icon={Keyboard}
			description={t(
				"ui.settings.shortcuts.keyboard_shortcuts_section.shortcut_capture_description",
			)}
			sectionRef={sectionRef}
			searchSection="keyboard"
			searchSectionLabel={t(
				"ui.settings.navigation.settings_sidebar.keyboard_shortcuts",
			)}
		>
			<div className="flex flex-col gap-4">
				{/*
				 * THE BROWSER'S SCOPE, STATED BEFORE THE ROWS (LOH-13). The browser's own
				 * chords are refused here, and a refused capture is the only moment this
				 * section would otherwise mention them — a refusal names the job but not
				 * the reason the chord was dead from the composer, which reads as broken.
				 * The paragraph names the browser-owning group rather than listing the
				 * chords again: the keymap registry stays the one place a chord is spelled,
				 * and each browser-only refused row repeats the instruction it needs.
				 */}
				<p
					data-shortcut-note="browser-scope"
					className="max-w-2xl text-body-sm text-ink-muted"
				>
					{t(
						"ui.settings.shortcuts.keyboard_shortcuts_section.browser_shortcuts_answer_only_while_the_browser_has_focus",
					)}
				</p>
				<ComputerShortcutGroup />
				<SpeechShortcutsGroup focusKey={focusKey} />
				<h3 className="pt-1 text-body-sm font-medium text-ink">
					{t("ui.settings.shortcuts.category.panels")}
				</h3>
				<div className="flex flex-col gap-4">
					{KEYMAP_ACTIONS.filter((a) => a.scope === "app").map((action) => (
						<ShortcutRow key={action.id} action={action} />
					))}
				</div>
				<div className="flex flex-col gap-4 pt-2">
					<div className="flex flex-col gap-1">
						<h3 className="text-body-sm font-medium text-ink">
							{t("ui.settings.shortcuts.category.sending")}
						</h3>
						<p className="max-w-2xl text-body-sm text-ink-muted">
							{t("ui.settings.shortcuts.category.sending_description")}
						</p>
					</div>
					<div className="flex flex-col gap-4">
						{KEYMAP_ACTIONS.filter((a) => a.scope === "composer").map(
							(action) => (
								<ShortcutRow key={action.id} action={action} />
							),
						)}
					</div>
				</div>
			</div>
		</SettingsSection>
	);
};
