/**
 * Settings > Appearance > Sidebar: the row settings and the preview that
 * shows them.
 *
 * NOTHING HERE CHANGES THE SIDEBAR UNTIL A READER CHOOSES. Every control starts at
 * the value that draws today's sidebar (`sidebar-appearance.ts` owns the defaults
 * and the promise), and the labels say so, so a reader who opens this page to look
 * learns what Off or Comfortable means before touching it.
 *
 * GROUP BY IS NOT STORED HERE. It writes the same `chatSidebarView.groupBy` the
 * sidebar's View options menu writes - the whole next view, as that menu does - so
 * the two can never disagree. This page offers Time and Tag only; a list grouped
 * another way in View options is shown as what it is, never rewritten.
 */

import {
	type SidebarGroupBy,
	drawnGroupBy,
	parseSidebarView,
} from "@features/chat/chat-sidebar-view";
import { sanitizeSidebarAppearance } from "@features/chat/sidebar-appearance";
import type {
	SidebarBadgeStyle,
	SidebarDensity,
	SidebarNavStyle,
	SidebarPinnedChats,
	SidebarRowDots,
	SidebarTagHeadings,
} from "@features/chat/sidebar-appearance";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { Tabs, TabsList, TabsTrigger } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { type FC, type ReactNode, useId } from "react";
import { SidebarAppearancePreview } from "./sidebar-appearance-preview";

const BASE = "ui.settings.appearance.sidebar";

type Choice<V extends string> = { value: V; label: string; disabled?: boolean };

/**
 * One labelled row with a segmented control: the shape `AgentAvatarSizeSetting`
 * has (label and help on the left, tabs on the right, the tablist named by the
 * visible label), so the settings rows read as the page's own.
 */
const ChoiceRow = <V extends string>({
	label,
	description,
	hint,
	choices,
	value,
	onChange,
	searchRow,
}: {
	label: string;
	description: string;
	/** A line under the description, for a state the control cannot show. */
	hint?: ReactNode;
	choices: readonly Choice<V>[];
	value: V;
	onChange: (next: V) => void;
	searchRow: string;
}) => {
	const labelId = useId();
	return (
		<div
			data-search-row={searchRow}
			data-search-control=""
			// The row is its own container, so it stacks by the width IT has (the
			// settings column is narrower than the window): at 480px or less the control
			// drops under the label and its help instead of squeezing them, which the
			// longer Russian and Urdu labels did at 414px. Wider is unchanged.
			className="@container/choicerow"
		>
			<div className="flex items-start justify-between gap-4 @max-[480px]/choicerow:flex-col @max-[480px]/choicerow:items-stretch @max-[480px]/choicerow:gap-2">
				<div className="min-w-0 flex-1 @max-[480px]/choicerow:flex-none">
					<span
						id={labelId}
						className="flex min-h-6 items-center text-body text-ink"
					>
						{label}
					</span>
					<p className="mt-0.5 max-w-2xl text-body-sm text-ink-muted">
						{description}
					</p>
					{hint ? (
						<p className="mt-0.5 max-w-2xl text-body-sm text-ink-dim">{hint}</p>
					) : null}
				</div>
				{/* Fixed height, matching `ToggleSetting`, so the row's baseline holds. */}
				<div className="flex min-h-6 shrink-0 items-center">
					<Tabs value={value} onValueChange={(next) => onChange(next as V)}>
						<TabsList aria-labelledby={labelId}>
							{choices.map((choice) => (
								<TabsTrigger
									key={choice.value}
									value={choice.value}
									disabled={choice.disabled}
								>
									{choice.label}
								</TabsTrigger>
							))}
						</TabsList>
					</Tabs>
				</div>
			</div>
		</div>
	);
};

const groupByLabel = (groupBy: SidebarGroupBy): string =>
	groupBy === "section"
		? t("ui.chat.sidebar_view.time_section")
		: groupBy === "tag"
			? t("ui.chat.sidebar_view.tag")
			: groupBy === "agent"
				? t("ui.chat.sidebar_view.agent_team")
				: t("ui.chat.sidebar_view.one_list");

/**
 * Group chats by Time or Tag.
 *
 * `drawn` is what the list DRAWS (`drawnGroupBy`), which is what the View options
 * menu ticks: a stored Tag on a backend without tags draws Time, and Tag is absent
 * there rather than disabled - the menu's own rule. A stored Agent-and-team or
 * In-one-list is shown as a selected, unselectable third choice with a pointer to
 * where it is changed: the row must not claim Time or Tag when the list is neither.
 */
export const SidebarGroupBySetting: FC<{
	drawn: SidebarGroupBy;
	tagsAvailable: boolean;
	onChange: (next: "section" | "tag") => void;
	searchRow?: string;
}> = ({
	drawn,
	tagsAvailable,
	onChange,
	searchRow = "appearance.sidebar-group-by",
}) => {
	useI18nLocale();
	const other = drawn === "agent" || drawn === "flat";
	const choices: Choice<SidebarGroupBy>[] = [
		{ value: "section", label: groupByLabel("section") },
		...(tagsAvailable
			? [{ value: "tag" as const, label: groupByLabel("tag") }]
			: []),
		...(other
			? [{ value: drawn, label: groupByLabel(drawn), disabled: true }]
			: []),
	];
	return (
		<ChoiceRow
			label={t("ui.chat.sidebar_view.group_by")}
			description={t(`${BASE}.group_by_description`)}
			hint={other ? t(`${BASE}.group_by_other_hint`) : undefined}
			choices={choices}
			value={drawn}
			onChange={(next) => {
				if (next === "section" || next === "tag") onChange(next);
			}}
			searchRow={searchRow}
		/>
	);
};

export const SidebarDensitySetting: FC<{
	value: SidebarDensity;
	onChange: (next: SidebarDensity) => void;
	searchRow?: string;
}> = ({ value, onChange, searchRow = "appearance.sidebar-density" }) => {
	useI18nLocale();
	return (
		<ChoiceRow
			label={t(`${BASE}.density_label`)}
			description={t(`${BASE}.density_description`)}
			choices={[
				{ value: "comfortable", label: t(`${BASE}.density_comfortable`) },
				{ value: "compact", label: t(`${BASE}.density_compact`) },
			]}
			value={value}
			onChange={onChange}
			searchRow={searchRow}
		/>
	);
};

type OnOff = "on" | "off";

const OnOffRow: FC<{
	label: string;
	description: string;
	value: boolean;
	onChange: (next: boolean) => void;
	searchRow: string;
}> = ({ label, description, value, onChange, searchRow }) => (
	<ChoiceRow<OnOff>
		label={label}
		description={description}
		choices={[
			{ value: "on", label: t(`${BASE}.on`) },
			{ value: "off", label: t(`${BASE}.off`) },
		]}
		value={value ? "on" : "off"}
		onChange={(next) => onChange(next === "on")}
		searchRow={searchRow}
	/>
);

export const SidebarTimeSetting: FC<{
	value: boolean;
	onChange: (next: boolean) => void;
	searchRow?: string;
}> = ({ value, onChange, searchRow = "appearance.sidebar-time" }) => {
	useI18nLocale();
	return (
		<OnOffRow
			label={t(`${BASE}.time_label`)}
			description={t(`${BASE}.time_description`)}
			value={value}
			onChange={onChange}
			searchRow={searchRow}
		/>
	);
};

export const SidebarPicturesSetting: FC<{
	value: boolean;
	onChange: (next: boolean) => void;
	searchRow?: string;
}> = ({ value, onChange, searchRow = "appearance.sidebar-pictures" }) => {
	useI18nLocale();
	return (
		<OnOffRow
			label={t(`${BASE}.pictures_label`)}
			description={t(`${BASE}.pictures_description`)}
			value={value}
			onChange={onChange}
			searchRow={searchRow}
		/>
	);
};

export const SidebarColourSetting: FC<{
	value: boolean;
	onChange: (next: boolean) => void;
	searchRow?: string;
}> = ({ value, onChange, searchRow = "appearance.sidebar-colour" }) => {
	useI18nLocale();
	return (
		<OnOffRow
			label={t(`${BASE}.colour_label`)}
			description={t(`${BASE}.colour_description`)}
			value={value}
			onChange={onChange}
			searchRow={searchRow}
		/>
	);
};

export const SidebarRowDotsSetting: FC<{
	value: SidebarRowDots;
	onChange: (next: SidebarRowDots) => void;
	searchRow?: string;
}> = ({ value, onChange, searchRow = "appearance.sidebar-row-dots" }) => {
	useI18nLocale();
	return (
		<ChoiceRow
			label={t(`${BASE}.row_dots_label`)}
			description={t(`${BASE}.row_dots_description`)}
			choices={[
				{ value: "unread", label: t(`${BASE}.row_dots_unread`) },
				{ value: "unread-tag", label: t(`${BASE}.row_dots_unread_tag`) },
			]}
			value={value}
			onChange={onChange}
			searchRow={searchRow}
		/>
	);
};

export const SidebarTagHeadingsSetting: FC<{
	value: SidebarTagHeadings;
	onChange: (next: SidebarTagHeadings) => void;
	searchRow?: string;
}> = ({ value, onChange, searchRow = "appearance.sidebar-tag-headings" }) => {
	useI18nLocale();
	return (
		<ChoiceRow
			label={t(`${BASE}.tag_headings_label`)}
			description={t(`${BASE}.tag_headings_description`)}
			choices={[
				{ value: "standard", label: t(`${BASE}.tag_headings_standard`) },
				{ value: "clear", label: t(`${BASE}.tag_headings_clear`) },
			]}
			value={value}
			onChange={onChange}
			searchRow={searchRow}
		/>
	);
};

export const SidebarFoldSetting: FC<{
	value: boolean;
	onChange: (next: boolean) => void;
	searchRow?: string;
}> = ({ value, onChange, searchRow = "appearance.sidebar-fold-headings" }) => {
	useI18nLocale();
	return (
		<OnOffRow
			label={t(`${BASE}.fold_label`)}
			description={t(`${BASE}.fold_description`)}
			value={value}
			onChange={onChange}
			searchRow={searchRow}
		/>
	);
};

export const SidebarNavStyleSetting: FC<{
	value: SidebarNavStyle;
	onChange: (next: SidebarNavStyle) => void;
	searchRow?: string;
}> = ({ value, onChange, searchRow = "appearance.sidebar-nav-style" }) => {
	useI18nLocale();
	return (
		<ChoiceRow
			label={t(`${BASE}.nav_style_label`)}
			description={t(`${BASE}.nav_style_description`)}
			choices={[
				{ value: "list", label: t(`${BASE}.nav_style_list`) },
				{ value: "icons", label: t(`${BASE}.nav_style_icons`) },
			]}
			value={value}
			onChange={onChange}
			searchRow={searchRow}
		/>
	);
};

export const SidebarBadgeStyleSetting: FC<{
	value: SidebarBadgeStyle;
	onChange: (next: SidebarBadgeStyle) => void;
	searchRow?: string;
}> = ({ value, onChange, searchRow = "appearance.sidebar-badges" }) => {
	useI18nLocale();
	return (
		<ChoiceRow
			label={t(`${BASE}.badges_label`)}
			description={t(`${BASE}.badges_description`)}
			choices={[
				{ value: "count", label: t(`${BASE}.badges_count`) },
				{ value: "dot", label: t(`${BASE}.badges_dot`) },
				{ value: "off", label: t(`${BASE}.badges_off`) },
			]}
			value={value}
			onChange={onChange}
			searchRow={searchRow}
		/>
	);
};

export const SidebarPinnedChatsSetting: FC<{
	value: SidebarPinnedChats;
	onChange: (next: SidebarPinnedChats) => void;
	searchRow?: string;
}> = ({ value, onChange, searchRow = "appearance.sidebar-pinned" }) => {
	useI18nLocale();
	return (
		<ChoiceRow
			label={t(`${BASE}.pinned_label`)}
			description={t(`${BASE}.pinned_description`)}
			choices={[
				{ value: "today", label: t(`${BASE}.pinned_today`) },
				{ value: "list", label: t(`${BASE}.pinned_list`) },
				{ value: "tag", label: t(`${BASE}.pinned_tag`) },
			]}
			value={value}
			onChange={onChange}
			searchRow={searchRow}
		/>
	);
};

/**
 * The Sidebar group of Settings > Appearance, bound to the real stores: the settings
 * rows, then the preview that follows them.
 */
export const SidebarAppearanceSettingsFor: FC<{ tagsAvailable: boolean }> = ({
	tagsAvailable,
}) => {
	useI18nLocale();
	const headingId = useId();
	const chatSidebarView = useUiPreferencesStore(
		(state) => state.chatSidebarView,
	);
	const setChatSidebarView = useUiPreferencesStore(
		(state) => state.setChatSidebarView,
	);
	const stored = useUiPreferencesStore((state) => state.sidebarAppearance);
	const setAppearance = useUiPreferencesStore(
		(state) => state.setSidebarAppearance,
	);
	const view = parseSidebarView(chatSidebarView);
	const drawn = drawnGroupBy(view, tagsAvailable);
	const appearance = sanitizeSidebarAppearance(stored);
	return (
		<fieldset
			aria-labelledby={headingId}
			data-sidebar-appearance-settings=""
			className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0"
		>
			<h3 id={headingId} className="text-meta text-ink-dim">
				{t(`${BASE}.heading`)}
			</h3>
			<SidebarGroupBySetting
				drawn={drawn}
				tagsAvailable={tagsAvailable}
				// The whole next view, spread from the STORED one: the menu's own write.
				onChange={(groupBy) => setChatSidebarView({ ...view, groupBy })}
			/>
			<SidebarDensitySetting
				value={appearance.density}
				onChange={(density) => setAppearance({ density })}
			/>
			<SidebarTimeSetting
				value={appearance.timeOnRows}
				onChange={(timeOnRows) => setAppearance({ timeOnRows })}
			/>
			<SidebarPicturesSetting
				value={appearance.agentPictures}
				onChange={(agentPictures) => setAppearance({ agentPictures })}
			/>
			<SidebarColourSetting
				value={appearance.colourful}
				onChange={(colourful) => setAppearance({ colourful })}
			/>
			<SidebarRowDotsSetting
				value={appearance.rowDots}
				onChange={(rowDots) => setAppearance({ rowDots })}
			/>
			<SidebarTagHeadingsSetting
				value={appearance.tagHeadings}
				onChange={(tagHeadings) => setAppearance({ tagHeadings })}
			/>
			<SidebarFoldSetting
				value={appearance.foldHeadings}
				onChange={(foldHeadings) => setAppearance({ foldHeadings })}
			/>
			<SidebarPinnedChatsSetting
				value={appearance.pinnedChats}
				onChange={(pinnedChats) => setAppearance({ pinnedChats })}
			/>
			<SidebarNavStyleSetting
				value={appearance.navStyle}
				onChange={(navStyle) => setAppearance({ navStyle })}
			/>
			<SidebarBadgeStyleSetting
				value={appearance.badgeStyle}
				onChange={(badgeStyle) => setAppearance({ badgeStyle })}
			/>
			<SidebarAppearancePreview
				groupBy={drawn}
				// The real list's term for tag sub-headings inside a time section.
				tagsInSections={tagsAvailable && view.tagsEnabled}
				tagsAvailable={tagsAvailable}
				appearance={appearance}
			/>
		</fieldset>
	);
};

/**
 * The group, with Tag offered only where the backend advertises `session_tags`
 * (the View options menu's own gate: `chat-sidebar.tsx`'s `tagsAvailable`).
 */
export const SidebarAppearanceSettings: FC = () => {
	const capabilities = useDesktopCapabilities();
	return (
		<SidebarAppearanceSettingsFor
			tagsAvailable={desktopFeatureEnabled(capabilities.data, "session_tags")}
		/>
	);
};
