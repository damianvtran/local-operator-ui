/**
 * The preview under the Sidebar appearance settings: four sample chats drawn with
 * the sidebar's own row classes, picture marks and status mark, so a change in
 * Group by, Row height, Time on rows or Picture for every agent shows at once.
 *
 * A STATIC LOOKALIKE, because the real sidebar needs the session catalogue, the
 * tag registry and a backend. What it shares with the real list is what can drift
 * visually (the row and box classes, the density class, the picture box, the plate,
 * the status mark, the time's class); what is its own is the sample data, which
 * cannot drift because there is none to keep in step.
 *
 * IT UPDATES IN PLACE. The root element is the same DOM node for every setting: no
 * `key` is derived from a setting, rows are keyed by their sample id (so a
 * regrouping moves them rather than rebuilding them), and nothing animates on a
 * change - a preview that flashes on every press would be the one thing on the page
 * that does not look like the sidebar.
 *
 * NOT INTERACTIVE, like `AppearancePreviewStrip`: the samples are `inert` and
 * `aria-hidden` (no tab stops, no hover, nothing for a screen reader to land on),
 * and the visible caption names the card.
 */

import { SIDEBAR_DEFAULT_WIDTH } from "@features/chat/chat-sidebar-layout";
import {
	SIDEBAR_SECTION_LABEL,
	type SidebarGroupBy,
} from "@features/chat/chat-sidebar-view";
import {
	SessionMarkPlate,
	SessionMarkSpacer,
} from "@features/chat/components/chat-session-avatar";
import { ChatSessionStatus } from "@features/chat/components/chat-session-status";
import { SidebarSectionHeading } from "@features/chat/components/sidebar-section-heading";
import {
	SIDEBAR_ROW_BOX_STYLE,
	SIDEBAR_ROW_STYLE,
	SIDEBAR_ROW_TIME_STYLE,
	type SidebarAppearance,
	sidebarRowDensityClass,
} from "@features/chat/sidebar-appearance";
import {
	sectionHeadingColour,
	tagDotColour,
	tagNameColour,
	tagPlateColours,
} from "@features/chat/sidebar-tag-colour";
import { SidebarAttentionMark } from "@shared/components/navigation/sidebar-attention-mark";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import type { CanonicalSessionRow } from "@shared/store/canonical-sessions-store";
import type { LucideIcon } from "lucide-react";
import { Bell, Bot, ChevronRight, Globe, LibraryBig, Tag } from "lucide-react";
import type { FC } from "react";

const BASE = "ui.settings.appearance.sidebar";

type Sample = {
	id: string;
	title: string;
	/** Which of the two time sections holds it. */
	section: "today" | "week";
	tag: "work" | "home";
	/** `own` = the agent has a picture of its own; `plain` = it has none. */
	agent: "own" | "plain" | null;
	/** A running chat draws its status and no time, as the real row does. */
	running?: boolean;
	time?: { unit: "minute" | "hour" | "day"; count: number };
	/** Where the user's own pin order puts it; absent = not pinned. */
	pin?: number;
};

/**
 * The ranks the two sample tags hold in their (imagined) tag list. A tag's colour is
 * its rank's slot, so these two are the first two slots: two colours, as the first
 * two tags of a real list have.
 */
const TAG_RANK = { work: 0, home: 1 } as const;

const samples = (): readonly Sample[] => [
	{
		id: "launch",
		title: t(`${BASE}.preview_chat_launch`),
		section: "today",
		tag: "work",
		agent: "own",
		time: { unit: "minute", count: 5 },
		pin: 1,
	},
	{
		id: "report",
		title: t(`${BASE}.preview_chat_report`),
		section: "today",
		tag: "home",
		agent: "plain",
		running: true,
		pin: 0,
	},
	{
		id: "question",
		title: t(`${BASE}.preview_chat_question`),
		section: "today",
		tag: "work",
		agent: null,
		time: { unit: "hour", count: 3 },
	},
	{
		id: "budget",
		title: t(`${BASE}.preview_chat_budget`),
		section: "week",
		tag: "home",
		agent: "plain",
		time: { unit: "day", count: 2 },
	},
];

/** The row the real status mark reads: only the one field it needs for a run. */
const RUNNING_ROW = {
	session_id: "sidebar-preview-running",
	status: { code: "busy", label: "" },
} as unknown as CanonicalSessionRow;

/** Stands in for a picture the agent uploaded: a filled disc in the mark's box. */
const OwnPicture: FC = () => (
	<span
		data-session-mark="avatar"
		className="relative flex size-4 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent"
	>
		<Bot className="size-2.5" aria-hidden="true" />
	</span>
);

const PreviewRow: FC<{
	sample: Sample;
	appearance: SidebarAppearance;
	/** The Row dots setting: it alone decides, in every grouping. */
	tagDot: boolean;
}> = ({ sample, appearance, tagDot }) => {
	const density = sidebarRowDensityClass(appearance.density);
	const mark =
		sample.agent === "own" ? (
			<OwnPicture />
		) : appearance.agentPictures ? (
			sample.agent === "plain" ? (
				<SessionMarkPlate
					tint={
						appearance.colourful ? tagPlateColours("preview-agent") : undefined
					}
				/>
			) : (
				<SessionMarkSpacer />
			)
		) : null;
	return (
		<div
			data-preview-row={sample.id}
			className={cn(SIDEBAR_ROW_BOX_STYLE, density)}
		>
			<div
				className={cn(SIDEBAR_ROW_STYLE, density, "min-w-0 grow text-start")}
			>
				<span className="flex min-w-0 flex-1 items-center gap-1.5">
					<span className="flex min-w-0 flex-1 items-center gap-1.5">
						{mark}
						<span className="min-w-0 flex-1 truncate">{sample.title}</span>
					</span>
					<span className="ms-auto flex shrink-0 items-center gap-1.5 ps-2">
						{tagDot ? (
							<span
								aria-hidden="true"
								data-sidebar-tag-dot=""
								// A sharp square, as the real row's: the unread dot is the round one.
								className="size-1.5 shrink-0 rounded-none"
								style={{ backgroundColor: tagDotColour(TAG_RANK[sample.tag]) }}
							/>
						) : null}
						{sample.running ? (
							<ChatSessionStatus row={RUNNING_ROW} variant="row" />
						) : null}
						{appearance.timeOnRows && sample.time ? (
							<span data-preview-time="" className={SIDEBAR_ROW_TIME_STYLE}>
								{t("ui.chat.sidebar_view.relative_short", sample.time)}
							</span>
						) : null}
					</span>
				</span>
			</div>
		</div>
	);
};

/**
 * A heading as the real list draws it under the current settings. ONE wrapper per
 * heading whatever the setting (so no node is added or removed by a change); the
 * wrapper carries the Clear look's inset line, the heading's `action` slot carries
 * the disclosure chevron (moved to the front with `order-first`, as the real heading
 * puts it), the Clear look's tag glyph (after the chevron) and the count. Tag headings always draw the chevron and count; Foldable adds them to the section headings.
 * Static spans, not a button: the whole card is `inert`.
 */
const PreviewHeading: FC<{
	label: string;
	/** The rank of the tag this heading names, or null for a time heading. */
	tag: number | null;
	section: string | null;
	count: number;
	appearance: SidebarAppearance;
	clear: boolean;
}> = ({ label, tag, section, count, appearance, clear }) => {
	const tone = !appearance.colourful
		? undefined
		: tag !== null
			? tagNameColour(tag)
			: section !== null
				? sectionHeadingColour(section)
				: undefined;
	const tagGlyph = tag !== null && clear;
	// A tag heading is always a disclosure in the real list (`ChatTagHeader` is
	// given `disclosure` unconditionally); Foldable only adds it to the sections.
	// Agent-group headings never fold (`groupRows` draws them as plain headings).
	const fold = tag !== null || (section !== null && appearance.foldHeadings);
	return (
		<div
			data-preview-heading=""
			className={cn(
				"relative",
				tagGlyph &&
					"before:pointer-events-none before:absolute before:inset-x-2 before:top-0 before:h-px before:bg-hairline",
			)}
		>
			<SidebarSectionHeading
				label={label}
				sticky={false}
				tone={tone}
				action={
					tagGlyph || fold ? (
						<>
							{fold && (
								<ChevronRight
									aria-hidden="true"
									className="order-first size-3.5 shrink-0 rotate-90 text-ink-dim"
								/>
							)}
							{tagGlyph && (
								<Tag
									aria-hidden="true"
									data-chat-tag-glyph=""
									// A real gap to the name (the flex row's own), not a negative margin.
									className="order-first size-3 shrink-0 text-ink-dim"
									style={
										appearance.colourful && tag !== null
											? { color: tagDotColour(tag) }
											: undefined
									}
								/>
							)}
							{fold && (
								<span
									data-sidebar-heading-count=""
									className="shrink-0 text-ink-dim text-meta"
								>
									{count}
								</span>
							)}
						</>
					) : undefined
				}
			/>
		</div>
	);
};

/*
 * THE SAMPLE DESTINATIONS the navigation styles are shown on: the app's own labels
 * (nothing new to translate), and one count of each kind a Badge style tells apart:
 * two that wait on the reader (Agents, Browser), one that only informs
 * (Notifications), and one with none (Library, which must draw no mark in any style).
 */
const NAV_SAMPLES: readonly {
	id: string;
	icon: LucideIcon;
	label: () => string;
	count: number;
	needsYou: boolean;
}[] = [
	{
		id: "agents",
		icon: Bot,
		label: () => t("ui.shell.sidebar_navigation.agents"),
		count: 2,
		needsYou: true,
	},
	{
		id: "notifications",
		icon: Bell,
		label: () => t("ui.notifications.nav.label"),
		count: 3,
		needsYou: false,
	},
	{
		id: "library",
		icon: LibraryBig,
		label: () => t("ui.library.page.title"),
		count: 0,
		needsYou: false,
	},
	{
		id: "browser",
		icon: Globe,
		label: () => t("ui.shell.sidebar_navigation.browser"),
		count: 1,
		needsYou: true,
	},
];

/**
 * The destinations as the sidebar draws them for the chosen Navigation style and
 * Badge style. One keyed list whose items keep their nodes when the style changes
 * (the list's rows and the icon row are the same `<li>`s, restyled), like the chat
 * rows below. The classes are the real rows' (`DESTINATION_ROW`, the 32px icon box).
 */
const PreviewNavigation: FC<{ appearance: SidebarAppearance }> = ({
	appearance,
}) => {
	const icons = appearance.navStyle === "icons";
	return (
		<ul
			data-preview-navigation={appearance.navStyle}
			className={cn(
				"mb-2 flex gap-0.5",
				icons ? "flex-row flex-wrap items-center" : "flex-col",
			)}
		>
			{NAV_SAMPLES.map((sample) => (
				<li
					key={sample.id}
					data-preview-nav-item={sample.id}
					className={cn(
						"flex items-center rounded-md text-body-sm",
						icons
							? "size-8 justify-center"
							: "min-h-[30px] w-full gap-2 px-2 py-1",
						"text-ink-muted",
					)}
				>
					<span className="relative flex size-7 shrink-0 items-center justify-center">
						<sample.icon size={16} aria-hidden="true" />
						{icons && (
							<span className="absolute -top-1 -end-1.5 flex">
								<SidebarAttentionMark
									count={sample.count}
									needsYou={sample.needsYou}
									style={appearance.badgeStyle}
									placement="corner"
								/>
							</span>
						)}
					</span>
					{!icons && (
						<>
							<span className="min-w-0 flex-1 truncate">{sample.label()}</span>
							<span className="inline-flex shrink-0 items-center pe-2">
								<SidebarAttentionMark
									count={sample.count}
									needsYou={sample.needsYou}
									style={appearance.badgeStyle}
								/>
							</span>
						</>
					)}
				</li>
			))}
		</ul>
	);
};

const setInert = (node: HTMLDivElement | null): void => {
	node?.setAttribute("inert", "");
};

export const SidebarAppearancePreview: FC<{
	/** What the list draws; every mode but Time section changes the sample's headings. */
	groupBy: SidebarGroupBy;
	/**
	 * Whether the Time section draws tag sub-headings inside Today: the real list's
	 * own term, `tagsAvailable && view.tagsEnabled` (a backend without the tag
	 * registry, or the View options switch off, draws Today's rows under one heading).
	 */
	tagsInSections: boolean;
	/**
	 * Whether the backend advertises the tag registry (`session_tags`): the real
	 * list's Pinned section splits under "By tag" only with the registry, so without
	 * the capability Pinned draws flat whatever the setting stores.
	 */
	tagsAvailable: boolean;
	appearance: SidebarAppearance;
}> = ({ groupBy, tagsInSections, tagsAvailable, appearance }) => {
	useI18nLocale();
	const all = samples();
	/*
	 * ONE FLAT LIST of heading entries, each with the rows that follow it. Group by
	 * Time draws the tag sub-headings the real list draws INSIDE a time section
	 * (here under Today), so Tag headings has something to restyle in that
	 * arrangement too; the rows are the same four, moved between entries.
	 */
	type Group = {
		key: string;
		label: string | null;
		/** The heading's tag rank (a tag heading) or its section (a time heading). */
		tag?: number;
		section?: string;
		count: number;
		rows: readonly Sample[];
	};
	const tagGroup = (
		key: string,
		tag: "work" | "home",
		rows: readonly Sample[],
	): Group => ({
		key,
		label: t(`${BASE}.preview_tag_${tag}`),
		tag: TAG_RANK[tag],
		count: rows.length,
		rows,
	});
	/*
	 * Pinned is a Time-section thing (Tag mode has no Pinned section), so the two
	 * pinned samples leave their time section only there. In the user's pin order
	 * they read Home then Work; split by tag they read Work then Home, which is what
	 * lets the Pinned chats setting show. "As today" follows `tagsInSections`, so with
	 * the time sections unsplit it is the flat list "One list" is, and "By tag"
	 * splits whatever that setting says - but like the real list it needs the tag
	 * capability (`tagsAvailable`), so without it Pinned draws flat. Today splits by
	 * tag likewise only when `tagsInSections` is on.
	 */
	const pinned = all
		.filter((s) => s.pin !== undefined)
		.sort((a, b) => (a.pin ?? 0) - (b.pin ?? 0));
	const timed = all.filter((s) => s.pin === undefined);
	const today = timed.filter((s) => s.section === "today");
	const week = timed.filter((s) => s.section === "week");
	/** One group per tag that holds a row, as the real list omits an empty one. */
	const tagGroups = (prefix: string, rows: readonly Sample[]): Group[] =>
		(["work", "home"] as const).flatMap((tag) => {
			const held = rows.filter((s) => s.tag === tag);
			return held.length > 0 ? [tagGroup(`${prefix}-${tag}`, tag, held)] : [];
		});
	const pinnedFlat =
		appearance.pinnedChats === "list" ||
		(appearance.pinnedChats === "today" && !tagsInSections) ||
		(appearance.pinnedChats === "tag" && !tagsAvailable);
	const arrangedGroups: Group[] =
		groupBy === "tag"
			? tagGroups("tag", all)
			: groupBy === "flat"
				? [{ key: "flat", label: null, count: all.length, rows: all }]
				: [
						{
							key: "pinned",
							label: t(SIDEBAR_SECTION_LABEL.pinned),
							section: "pinned",
							count: pinned.length,
							rows: pinnedFlat ? pinned : [],
						},
						...(pinnedFlat ? [] : tagGroups("pinned-tag", pinned)),
						{
							key: "today",
							label: t("ui.chat.sidebar_view.section.today"),
							section: "today",
							count: today.length,
							rows: tagsInSections ? [] : today,
						},
						...(tagsInSections ? tagGroups("today-tag", today) : []),
						{
							key: "week",
							label: t("ui.chat.sidebar_view.section.week"),
							section: "week",
							count: week.length,
							rows: week,
						},
					];
	/*
	 * AGENT AND TEAM is its own arrangement, not a Time section: the real list draws
	 * `groupRows`' headings (a bound agent's name, then the residual Ungrouped) with
	 * no time, Pinned or tag heading, and pinned chats lead their own agent's group
	 * in the pin order. So no Pinned chats or tag setting reaches it; the first
	 * heading stands in for a named agent with the Default agent's label.
	 */
	const byAgent = (bound: boolean): Group["rows"] =>
		[...pinned, ...timed].filter((s) => (s.agent !== null) === bound);
	const agentGroups: Group[] = [
		{
			key: "agent-default",
			label: t("ui.chat.draft_target.default_agent"),
			count: byAgent(true).length,
			rows: byAgent(true),
		},
		{
			key: "agent-ungrouped",
			label: t("ui.chat.sidebar_view.ungrouped"),
			count: byAgent(false).length,
			rows: byAgent(false),
		},
	];
	const groups = groupBy === "agent" ? agentGroups : arrangedGroups;
	const tagDot = appearance.rowDots === "unread-tag";
	const clear = appearance.tagHeadings === "clear";
	return (
		<div
			data-sidebar-appearance-preview=""
			data-preview-group-by={groupBy}
			data-preview-density={appearance.density}
			// The card of the Agent picture size sample (`agent-avatar-size-setting`):
			// the same surface, border and padding. `w-fit max-w-full` keeps it in the
			// text column and no wider than the sidebar it holds.
			className="w-fit max-w-full rounded-md border border-hairline bg-surface p-3"
		>
			<div className="pb-2 text-ink-dim text-meta">
				{t(`${BASE}.preview_caption`)}
			</div>
			<div
				ref={setInert}
				aria-hidden="true"
				data-preview-sidebar=""
				// A real sidebar's width and its right edge, so a row's time and status
				// sit where they do in the app. No gap between rows: the row's own
				// `min-h-8` / `min-h-7` is the pitch, as in the list.
				style={{ width: SIDEBAR_DEFAULT_WIDTH }}
				className="flex max-w-full flex-col border-hairline border-e p-2 text-ink"
			>
				{/*
				 * ONE FLAT LIST of keyed siblings, headings among the rows: a row that
				 * changes group is MOVED by React rather than unmounted under another
				 * parent, so a regrouping keeps every row's node.
				 */}
				<PreviewNavigation appearance={appearance} />
				{groups.flatMap((group) => [
					...(group.label === null
						? []
						: [
								<PreviewHeading
									key={`heading-${group.key}`}
									label={group.label}
									tag={group.tag ?? null}
									section={group.section ?? null}
									count={group.count}
									appearance={appearance}
									clear={clear}
								/>,
							]),
					...group.rows.map((sample) => (
						<PreviewRow
							key={`row-${sample.id}`}
							sample={sample}
							appearance={appearance}
							tagDot={tagDot}
						/>
					)),
				])}
			</div>
		</div>
	);
};
