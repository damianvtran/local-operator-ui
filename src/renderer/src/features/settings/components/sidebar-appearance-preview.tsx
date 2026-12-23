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
import type { SidebarGroupBy } from "@features/chat/chat-sidebar-view";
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
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import type { CanonicalSessionRow } from "@shared/store/canonical-sessions-store";
import { Bot } from "lucide-react";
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
};

const samples = (): readonly Sample[] => [
	{
		id: "launch",
		title: t(`${BASE}.preview_chat_launch`),
		section: "today",
		tag: "work",
		agent: "own",
		time: { unit: "minute", count: 5 },
	},
	{
		id: "report",
		title: t(`${BASE}.preview_chat_report`),
		section: "today",
		tag: "home",
		agent: "plain",
		running: true,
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
}> = ({ sample, appearance }) => {
	const density = sidebarRowDensityClass(appearance.density);
	const mark =
		sample.agent === "own" ? (
			<OwnPicture />
		) : appearance.agentPictures ? (
			sample.agent === "plain" ? (
				<SessionMarkPlate />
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

const setInert = (node: HTMLDivElement | null): void => {
	node?.setAttribute("inert", "");
};

export const SidebarAppearancePreview: FC<{
	/** What the list draws; every mode but Time section changes the sample's headings. */
	groupBy: SidebarGroupBy;
	appearance: SidebarAppearance;
}> = ({ groupBy, appearance }) => {
	useI18nLocale();
	const all = samples();
	const groups =
		groupBy === "tag"
			? [
					{
						key: "tag-work",
						label: t(`${BASE}.preview_tag_work`),
						rows: all.filter((s) => s.tag === "work"),
					},
					{
						key: "tag-home",
						label: t(`${BASE}.preview_tag_home`),
						rows: all.filter((s) => s.tag === "home"),
					},
				]
			: groupBy === "flat"
				? [{ key: "flat", label: null, rows: all }]
				: groupBy === "agent"
					? // The real list's own two kinds of heading: a bound agent's name
						// (stood in for by the Default agent) and the residual Ungrouped,
						// last. A chat with an agent is bound; the no-agent chat is not.
						[
							{
								key: "agent-default",
								label: t("ui.chat.draft_target.default_agent"),
								rows: all.filter((s) => s.agent !== null),
							},
							{
								key: "agent-ungrouped",
								label: t("ui.chat.sidebar_view.ungrouped"),
								rows: all.filter((s) => s.agent === null),
							},
						]
					: [
							{
								key: "today",
								label: t("ui.chat.sidebar_view.section.today"),
								rows: all.filter((s) => s.section === "today"),
							},
							{
								key: "week",
								label: t("ui.chat.sidebar_view.section.week"),
								rows: all.filter((s) => s.section === "week"),
							},
						];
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
				{groups.flatMap((group) => [
					...(group.label === null
						? []
						: [
								<SidebarSectionHeading
									key={`heading-${group.key}`}
									label={group.label}
									sticky={false}
								/>,
							]),
					...group.rows.map((sample) => (
						<PreviewRow
							key={`row-${sample.id}`}
							sample={sample}
							appearance={appearance}
						/>
					)),
				])}
			</div>
		</div>
	);
};
