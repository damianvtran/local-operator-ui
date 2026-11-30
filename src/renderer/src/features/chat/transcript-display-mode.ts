/**
 * How the transcript draws a settled turn: the reader's choice, the default,
 * and the one place a stored value is judged (issue #756).
 *
 * WHY A MODULE RATHER THAN A FIELD AND AN INLINE CHECK. The mode is read by
 * three surfaces — the collapse plan that partitions a run, the Appearance
 * control in Settings, and the conversation menu the reader finds it in — and
 * `localStorage` is not the setter's path out: zustand's persist middleware
 * rehydrates PAST the setters, so a value written by an older build, by hand, or
 * by a future build that renamed a token arrives unvalidated. The module is the
 * single place that answers "what is this token?", the pattern
 * `chat-sidebar-view.ts`'s `parseSidebarView` and `sidebar-split.ts`'s
 * `parseSidebarRegions` already set for the same reason.
 *
 * THE TWO MODES, in the vocabulary `turn-segments.ts` uses:
 *
 * - `by-turn` (the default) is the shipped condensation: a settled run keeps
 *   only the rows its visibility invariant requires — the response closes, the
 *   run's last close, the reader's own rows, the `stop`-declared rows and the
 *   pinned markers — and hides the rest behind per-span bars.
 * - `by-response` widens that visible set to EVERY settled text-bearing row, so
 *   a turn that answered, was continued past, and answered again shows both
 *   answers in place, with the turn's elected answer still the one row the
 *   caption and the foot key on. The tool work between responses still
 *   condenses, so this is the TUI's register (everything the agent said, the
 *   final response identifiable) rather than an undifferentiated wall.
 *
 * WHAT IT IS NOT: it never reorders rows, never reshapes the visibility
 * invariant, and never elects a second answer. `by-turn` must behave as it did
 * before this module existed, apart from `partitionRun`'s declared V5 exception
 * (`isFinalResponse` keeps a handover visible in both modes).
 */

import { t } from "@shared/i18n";
import { registerPrewarmDisplayModeReader } from "../../shared/api/local-operator/stream-prewarm-seam";

/** How a settled turn's transcript rows are drawn. */
export type TranscriptDisplayMode = "by-turn" | "by-response";

/** The shipped mode: today's condensation, and the fallback for anything else. */
export const DEFAULT_TRANSCRIPT_DISPLAY_MODE: TranscriptDisplayMode = "by-turn";

/**
 * Every mode, in the order the control draws them. Exported so the settings row
 * and the conversation menu cannot disagree about which modes exist or which
 * order they read in.
 *
 * THE OPTIONS CARRY NO LABEL, on purpose. They used to hold the English words,
 * and a module-level constant is evaluated once: a label stored here would be
 * the language the app booted in for the rest of the session, whatever the
 * language picker said afterwards. The words are read through
 * `transcriptDisplayModeLabel` at render time instead, so a locale change
 * re-renders them (the surface subscribes via `useI18nLocale`).
 */
export const TRANSCRIPT_DISPLAY_MODE_OPTIONS: readonly {
	value: TranscriptDisplayMode;
}[] = [{ value: "by-turn" }, { value: "by-response" }];

/**
 * Judge a stored or hand-built value, answering the default for anything that is
 * not a mode this build knows.
 *
 * UNKNOWN IS THE DEFAULT, deliberately, rather than an error: a token from a
 * build that renamed one, a tampered blob, or a value a fixture forgot must all
 * land on the shipped behaviour — the same "unknown is absent" rule
 * `reportsCompletedThought` states for a missing `stopReason`, and the reason
 * this is a narrowing function rather than a cast.
 */
export function parseTranscriptDisplayMode(
	value: unknown,
): TranscriptDisplayMode {
	for (const option of TRANSCRIPT_DISPLAY_MODE_OPTIONS) {
		if (value === option.value) return option.value;
	}
	return DEFAULT_TRANSCRIPT_DISPLAY_MODE;
}

/**
 * The label for a mode, for prose that names the active one (never undefined).
 *
 * The catalogue entries belong to the Settings row (`ui.settings.appearance`)
 * and are reused here rather than duplicated: this is "the one place a mode's
 * words are spelled", so the Settings tab and the conversation menu cannot
 * name the same mode differently in any language. Resolved on every call, never
 * cached: see `TRANSCRIPT_DISPLAY_MODE_OPTIONS`.
 */
export function transcriptDisplayModeLabel(
	mode: TranscriptDisplayMode,
): string {
	return mode === "by-response"
		? t("ui.settings.appearance.transcript_display_mode_setting.by_response")
		: t("ui.settings.appearance.transcript_display_mode_setting.by_turn");
}

const UI_PREFERENCES_STORAGE_KEY = "ui-preferences-storage";

let transcriptDisplayModeReader: (() => TranscriptDisplayMode) | null = null;

/**
 * Register the live store reader for `transcriptDisplayMode`.
 *
 * Dependency inversion: lightweight callers such as `open-conversation.ts`
 * (reached from `project-board.tsx` and node tests) must read the active
 * display mode without importing `ui-preferences-store.ts`, which pulls in
 * `@shared/themes` and `@mui/material/styles`. The store registers its reader
 * on module load; callers without the store fall back cleanly to persisted
 * `localStorage` or `DEFAULT_TRANSCRIPT_DISPLAY_MODE`.
 */
export function registerTranscriptDisplayModeReader(
	reader: (() => TranscriptDisplayMode) | null,
): void {
	transcriptDisplayModeReader = reader;
}

/**
 * Read the current `TranscriptDisplayMode` without coupling callers to the
 * UI-preferences store module graph.
 */
export function readCurrentTranscriptDisplayMode(): TranscriptDisplayMode {
	if (transcriptDisplayModeReader !== null) {
		return parseTranscriptDisplayMode(transcriptDisplayModeReader());
	}
	try {
		const storage =
			typeof globalThis !== "undefined" ? globalThis.localStorage : undefined;
		const raw = storage?.getItem(UI_PREFERENCES_STORAGE_KEY);
		if (!raw) return DEFAULT_TRANSCRIPT_DISPLAY_MODE;
		const parsed = JSON.parse(raw) as {
			state?: { transcriptDisplayMode?: unknown };
		} | null;
		return parseTranscriptDisplayMode(parsed?.state?.transcriptDisplayMode);
	} catch {
		return DEFAULT_TRANSCRIPT_DISPLAY_MODE;
	}
}

// Mirror the live display-mode reader into the prewarm seam so `admitChatDraft`
// negotiates the exact same `displayMode` as `openConversation` and the pane.
registerPrewarmDisplayModeReader(readCurrentTranscriptDisplayMode);
