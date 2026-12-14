import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
/**
 * The tab's view switcher and the choice's persistence.
 *
 * THE CONTROL IS THE APP'S OWN SEGMENTED ONE: `Tabs`/`TabsList`/`TabsTrigger`
 * — whose own docstring calls the primitive "a segmented control" — rather
 * than a bespoke row of buttons, so selection reads as the same lightness step
 * every other segmented control in the app uses, and arrow keys move within
 * the group for free.
 *
 * WHERE THE CHOICE IS STORED, AND WHY NOT THE URL: `localStorage` under
 * `projects-view`, the key style the app already uses for layout choices it
 * keeps between sessions (`chat-sidebar-disclosures`, `onboarding-storage`).
 * The URL stays the tab's own two routes (`/projects`, `/projects/:projectId`)
 * — a view is how the SAME objects are drawn, not a different document, and
 * encoding it in the URL would make three addresses that all mean "the
 * projects list" (and break every existing link's meaning on a default
 * change). The design's "persisted the way the app persists layout choices"
 * is this paragraph.
 *
 * A LOCKED STORE IS NOT A VIEW CHANGE'S PROBLEM: reads and writes are guarded
 * and fall back to the default — the page must still switch views in a session
 * whose storage is unavailable.
 */

import { Tabs, TabsList, TabsTrigger } from "@shared/components/ui";
import {
	ChartNoAxesGantt,
	Columns3,
	List,
	type LucideIcon,
} from "lucide-react";
import type { FC } from "react";

export type ProjectsView = "list" | "board" | "timeline";

export const PROJECTS_VIEW_STORAGE_KEY = "projects-view";

const VIEWS: { value: ProjectsView; label: string; icon: LucideIcon }[] = [
	{
		value: "list",
		icon: List,
		get label() {
			return t("ui.projects.projects_view_switcher.list");
		},
	},
	{
		value: "board",
		icon: Columns3,
		get label() {
			return t("ui.projects.projects_view_switcher.board");
		},
	},
	{
		value: "timeline",
		icon: ChartNoAxesGantt,
		get label() {
			return t("ui.projects.projects_view_switcher.timeline");
		},
	},
];

/**
 * The stored choice, or `board` for anything else — the design's default,
 * which since the search/filter workstream is the BOARD: a missing key or an
 * unrecognised token reads as "never chosen", and only a never-chosen value
 * takes the new default. A reader who chose `list` or `timeline` keeps their
 * choice, because "unset" and "explicitly list" are different states (the
 * storage key and its format are unchanged — no migration, no new key).
 */
export function readProjectsView(): ProjectsView {
	try {
		const stored = localStorage.getItem(PROJECTS_VIEW_STORAGE_KEY);
		if (stored === "board" || stored === "timeline" || stored === "list")
			return stored;
	} catch {
		/* storage unavailable: the default is the honest answer */
	}
	return "board";
}

export function writeProjectsView(view: ProjectsView): void {
	try {
		localStorage.setItem(PROJECTS_VIEW_STORAGE_KEY, view);
	} catch {
		/* see above: a failed persist must not fail the switch */
	}
}

export const ProjectsViewSwitcher: FC<{
	value: ProjectsView;
	onChange: (view: ProjectsView) => void;
}> = ({ value, onChange }) => {
	useI18nLocale();
	return (
		<Tabs
			value={value}
			onValueChange={(next) => onChange(next as ProjectsView)}
		>
			<TabsList
				aria-label={t("ui.projects.projects_view_switcher.project_view")}
				data-tour-tag="projects-view-switcher"
				className="h-8 gap-1 bg-transparent p-0"
			>
				{VIEWS.map((view) => (
					<TabsTrigger
						key={view.value}
						value={view.value}
						title={view.label}
						aria-label={view.label}
						className="h-7 px-2 hover:bg-row-hover data-[state=active]:bg-surface forced-colors:data-[state=active]:outline"
					>
						<view.icon
							aria-hidden="true"
							className="@[28rem]:hidden @[52rem]:block"
						/>
						<span className="hidden @[28rem]:inline">{view.label}</span>
					</TabsTrigger>
				))}
			</TabsList>
		</Tabs>
	);
};
