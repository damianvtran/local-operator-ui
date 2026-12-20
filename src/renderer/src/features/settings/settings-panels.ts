/**
 * @file settings-panels.ts
 * @description
 * THE SETTINGS DIALOG'S RAIL, as one table: which panels exist, how they are
 * grouped and labelled, which legacy page sections each one holds, and which
 * onboarding-tour anchors sit on its row.
 *
 * It replaces the three tables the scrolling page kept in step by hand
 * (`DEFAULT_SETTINGS_SECTIONS`, `SECTION_GROUPS` and `TOUR_TAGS` in
 * `settings-sidebar.tsx`). The grouping is by theme and purpose (operator
 * request): how the app looks and behaves for the reader; what the agents run
 * on and connect to; the Radient account; and system-level plumbing.
 *
 * Labels are getters so a locale switch re-reads them at render time, the same
 * pattern the old sidebar table used. The pure id/alias half lives in
 * `settings-target.ts` so node tests do not need i18n or icons.
 */

import { RadientMark } from "@shared/components/common/radient-mark";
import { t } from "@shared/i18n";
import {
	AudioLines,
	Bell,
	Bot,
	FolderInput,
	Info,
	Keyboard,
	MessageSquare,
	Monitor,
	Paintbrush,
	Puzzle,
	ScrollText,
	Settings,
	ShieldCheck,
	SlidersHorizontal,
} from "lucide-react";
import type { ComponentType } from "react";
import type { SettingsPanelId } from "./settings-target";

export type SettingsPanelIcon = ComponentType<{
	size?: string | number;
	className?: string;
}>;

export type SettingsPanelGroupId = "top" | "models" | "account" | "system";

export type SettingsPanelDef = {
	id: SettingsPanelId;
	readonly label: string;
	icon: SettingsPanelIcon;
	group: SettingsPanelGroupId;
	/**
	 * The legacy `data-search-section` ids rendered inside this panel. The FIRST
	 * one is the panel's search destination (the section a "go to section"
	 * search result lands on).
	 */
	sections: readonly string[];
	/**
	 * The onboarding tour's anchor on this panel's rail row. The VALUES are
	 * unchanged from the old sidebar so `tour-steps.ts` keeps working.
	 */
	tourTag?: string;
};

export const SETTINGS_PANEL_GROUPS: readonly {
	id: SettingsPanelGroupId;
	/** `null` for the top group, which carries no heading (like the reference). */
	readonly label: string | null;
}[] = [
	{ id: "top", label: null },
	{
		id: "models",
		get label() {
			return t("ui.settings.navigation.settings_dialog.group.models_agents");
		},
	},
	{
		id: "account",
		get label() {
			return t("ui.settings.navigation.settings_sidebar.account");
		},
	},
	{
		id: "system",
		get label() {
			return t("ui.settings.navigation.settings_sidebar.system");
		},
	},
];

export const SETTINGS_PANELS: readonly SettingsPanelDef[] = [
	{
		id: "general",
		get label() {
			return t("ui.settings.navigation.settings_dialog.panel.general.label");
		},
		icon: Settings,
		group: "top",
		sections: ["general"],
		tourTag: "settings-sidebar-general",
	},
	{
		id: "appearance",
		get label() {
			return t("ui.settings.navigation.settings_sidebar.appearance");
		},
		icon: Paintbrush,
		group: "top",
		sections: ["appearance"],
		tourTag: "settings-sidebar-appearance",
	},
	{
		id: "notifications",
		get label() {
			return t("ui.settings.notifications.section.title");
		},
		icon: Bell,
		group: "top",
		sections: ["notifications"],
	},
	{
		id: "voice",
		get label() {
			return t("ui.settings.navigation.settings_sidebar.speech_voicing");
		},
		icon: AudioLines,
		group: "top",
		sections: ["speech"],
	},
	{
		id: "shortcuts",
		get label() {
			return t("ui.settings.navigation.settings_sidebar.keyboard_shortcuts");
		},
		icon: Keyboard,
		group: "top",
		sections: ["keyboard"],
	},
	{
		id: "models",
		get label() {
			return t("ui.settings.navigation.settings_dialog.panel.models.label");
		},
		icon: Bot,
		group: "models",
		sections: ["model-settings", "providers", "search-providers"],
	},
	{
		id: "instructions",
		get label() {
			return t("ui.settings.model.system_prompt.system_prompt");
		},
		icon: ScrollText,
		group: "models",
		sections: ["system-prompt"],
	},
	{
		id: "integrations",
		get label() {
			return t("ui.plugins.title");
		},
		icon: Puzzle,
		group: "models",
		sections: ["integrations"],
		tourTag: "settings-sidebar-integrations",
	},
	{
		id: "agent-messages",
		get label() {
			return t("ui.agentMessages.settings.section");
		},
		icon: MessageSquare,
		group: "models",
		sections: ["agent-messages"],
	},
	{
		id: "account",
		get label() {
			return t("ui.settings.navigation.settings_sidebar.radient_account");
		},
		icon: RadientMark,
		group: "account",
		sections: ["radient"],
		tourTag: "settings-sidebar-radient-account",
	},
	{
		id: "computer",
		get label() {
			return t("ui.settings.navigation.settings_dialog.panel.computer.label");
		},
		icon: Monitor,
		group: "system",
		sections: ["computer"],
	},
	{
		id: "advanced",
		get label() {
			return t("ui.settings.navigation.settings_dialog.panel.advanced.label");
		},
		icon: SlidersHorizontal,
		group: "system",
		sections: ["backend"],
	},
	{
		id: "imports",
		get label() {
			return t("ui.settings.imports.title");
		},
		icon: FolderInput,
		group: "system",
		sections: ["imports"],
	},
	{
		id: "privacy",
		get label() {
			return t("ui.settings.privacy.title");
		},
		icon: ShieldCheck,
		group: "system",
		sections: ["privacy"],
	},
	{
		id: "about",
		get label() {
			return t("ui.settings.navigation.settings_dialog.panel.about.label");
		},
		icon: Info,
		group: "system",
		sections: ["updates"],
		tourTag: "settings-sidebar-application-updates",
	},
];

/** The table row for a panel id (every id has one; pinned by the target test). */
export function settingsPanel(id: SettingsPanelId): SettingsPanelDef {
	const panel = SETTINGS_PANELS.find((row) => row.id === id);
	if (!panel) throw new Error(`unknown settings panel: ${id}`);
	return panel;
}

/**
 * The panels as search/palette destinations: `{ id, label }` where `id` is the
 * panel's FIRST legacy section (the `data-search-section` a section result
 * lands on), so the search index and its annotation contract keep their ids.
 */
export function settingsSearchDestinations(
	panels: readonly SettingsPanelDef[],
): { id: string; label: string }[] {
	return panels.map((panel) => ({
		id: panel.sections[0] ?? panel.id,
		label: panel.label,
	}));
}
