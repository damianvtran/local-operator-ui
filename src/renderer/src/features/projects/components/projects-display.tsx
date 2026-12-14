import {
	Button,
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { SlidersHorizontal } from "lucide-react";
import type { ProjectsView } from "./projects-view-switcher";

// These settings change layout only. In particular, a grouped List should
// never cause the Board to split sparse projects into separate lanes.
type ProjectsDisplay = {
	grouped: Record<ProjectsView, boolean>;
	showEmptyColumns: boolean;
};
const STORAGE_KEY = "projects-display";

export function readProjectsDisplay(): ProjectsDisplay {
	let stored: Partial<ProjectsDisplay> | null = null;
	try {
		stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
	} catch {
		// Storage is optional; never opt into grouping from an unreadable value.
	}
	return {
		grouped: {
			list: stored?.grouped?.list === true,
			board: stored?.grouped?.board === true,
			timeline: stored?.grouped?.timeline === true,
		},
		showEmptyColumns: stored?.showEmptyColumns === true,
	};
}

export function writeProjectsDisplay(display: ProjectsDisplay) {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(display));
	} catch {
		// The page still owns the selection when storage is locked.
	}
}

export function ProjectsDisplayMenu({
	view,
	value,
	onChange,
}: {
	view: ProjectsView;
	value: ProjectsDisplay;
	onChange: (display: ProjectsDisplay) => void;
}) {
	useI18nLocale();
	const label = t("ui.projects.display.options");
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button
					size="sm"
					variant="ghost"
					title={label}
					aria-label={label}
					className="px-2 text-ink-muted data-[state=open]:bg-row-hover"
				>
					<SlidersHorizontal aria-hidden="true" />
					<span className="hidden @[58rem]:inline">{label}</span>
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" aria-label={label}>
				<DropdownMenuCheckboxItem
					checked={value.grouped[view]}
					onCheckedChange={(checked) =>
						onChange({
							...value,
							grouped: { ...value.grouped, [view]: checked === true },
						})
					}
				>
					{t("ui.projects.display.group_by_team")}
				</DropdownMenuCheckboxItem>
				{view === "board" && (
					<DropdownMenuCheckboxItem
						checked={value.showEmptyColumns}
						onCheckedChange={(checked) =>
							onChange({ ...value, showEmptyColumns: checked === true })
						}
					>
						{t("ui.projects.display.show_empty_columns")}
					</DropdownMenuCheckboxItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
