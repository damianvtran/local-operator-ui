import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import type { FC, ReactNode } from "react";
import {
	SETTINGS_PANELS,
	SETTINGS_PANEL_GROUPS,
	type SettingsPanelDef,
} from "../settings-panels";
import type { SettingsPanelId } from "../settings-target";

type SettingsSidebarProps = {
	/** The panel on show. */
	activePanel: SettingsPanelId;
	/** A row click: switch panels instantly (no scroll, no route change). */
	onSelectPanel: (id: SettingsPanelId) => void;
	onPanelIntent?: (id: SettingsPanelId) => void;
	/** The panels this build shows, in rail order (conditional ones filtered). */
	panels: readonly SettingsPanelDef[];
	/** The settings search field, under the "Settings" label (global across panels). */
	search?: ReactNode;
};

/**
 * THE SETTINGS DIALOG'S RAIL.
 *
 * ## Why plain list markup
 *
 * A nav rail is a list of destinations, so it is `nav > ul > li > button` and
 * nothing more: a row must be a real control to be reachable by keyboard, and
 * the active row carries `aria-current="page"` as well as its colour, because
 * colour alone is not a state.
 *
 * Destinations share one resting ground, including the current one (the
 * operator requested matching backgrounds). Current-panel ink, semibold
 * weight, an accent glyph and a decorative dot in the gutter carry the state;
 * `aria-current` carries it for assistive technology. The dot is absolute so
 * labels never reflow.
 *
 * ## Density
 *
 * 28px rows (the reference design's), 16px marks, 13px labels, 8px between
 * mark and label, 16px between groups. The first cut used the app rail's 32px
 * rows and 20px group gaps, and at the 1024×720 floor the thirteen rows
 * needed ~670px of a 608px plate, so "About" was clipped behind a rail
 * scrollbar (design review round 1, D3). At 28/16 the rail is ~600px and the
 * last row is fully on screen there; a fourteenth row (agent messages, when
 * the server offers it) still scrolls at that one size, which is what
 * `overflow-y-auto` is for.
 *
 * ## "Settings" at the top, and groups
 *
 * The route-era rail had no title because the page carried one beside it. In
 * the dialog the rail IS the dialog's head (the reference design), so the
 * "Settings" label tops it, with the search field under it. Groups are by
 * theme and purpose (`settings-panels.ts`); the first group has no heading.
 *
 * ## Always labelled
 *
 * The route-era rail collapsed to 48px icons below 1040px because it sat
 * beside the 220px app rail. In the dialog the app rail is under the scrim, so
 * the rail keeps its labels at every width: at the 727px zoomed floor the
 * content column is still about 470px.
 *
 * ## Ground
 *
 * The rail's ground is `surface` and its rows sit directly on it; the hover
 * role is authored against `surface` (`docs/design/row-states-refinement.md`
 * § 4). Against the dialog's `canvas` content the boundary is a tone step, so
 * the rail draws no edge. `scripts/chat-sidebar-selection.test.mjs` pins the
 * nav's ground by name and requires the group `<ul>` to carry no ground of its
 * own (the mismatched-blocks defect the operator reported on 2026-09-30).
 */
export const SettingsSidebar: FC<SettingsSidebarProps> = ({
	activePanel,
	onSelectPanel,
	onPanelIntent,
	panels,
	search,
}) => {
	useI18nLocale();

	const renderPanel = (panel: SettingsPanelDef) => {
		const isActive = activePanel === panel.id;
		const prepare = () => onPanelIntent?.(panel.id);
		return (
			<li key={panel.id}>
				<button
					type="button"
					onPointerEnter={prepare}
					onPointerDown={prepare}
					onFocus={prepare}
					onClick={() => onSelectPanel(panel.id)}
					aria-current={isActive ? "page" : undefined}
					data-settings-rail-row={panel.id}
					data-tour-tag={panel.tourTag}
					className={cn(
						"relative flex min-h-7 w-full items-center justify-start gap-2 rounded-sm bg-transparent px-3 py-1 text-start text-body-sm hover:bg-row-hover hover:text-ink",
						"transition-colors duration-fast ease-out-quart",
						isActive ? "font-semibold text-ink" : "text-ink-muted",
					)}
				>
					{isActive && (
						<span
							aria-hidden="true"
							className="absolute start-1 top-1/2 size-1 -translate-y-1/2 rounded-full bg-accent"
						/>
					)}
					<span
						aria-hidden="true"
						className={cn(
							"flex size-4 shrink-0 items-center justify-center",
							isActive ? "text-accent" : "text-ink-dim",
						)}
					>
						<panel.icon size={16} />
					</span>
					<span className="truncate">{panel.label}</span>
				</button>
			</li>
		);
	};

	return (
		<nav
			aria-label={t(
				"ui.settings.navigation.settings_sidebar.settings_sections",
			)}
			data-glass-region="page-sidebar"
			className="flex h-full w-full flex-col overflow-visible rounded-s-xl bg-surface"
		>
			<div className="flex flex-col gap-2 px-2 pt-4 pb-2">
				<div className="px-3 text-meta text-ink-dim">
					{t("ui.settings.page.title")}
				</div>
				{search}
			</div>
			{/* `gap-4` between groups rather than a margin on each: a stacking
			    margin needs a `last:` reset to stop it adding a phantom row of
			    space under the final group. */}
			<div
				data-lo-pane-edge-cues=""
				className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2 pt-2 pb-3"
			>
				{SETTINGS_PANEL_GROUPS.map((group) => {
					const groupPanels = panels.filter((p) => p.group === group.id);
					if (groupPanels.length === 0) return null;
					return (
						<div key={group.id}>
							{/* Sentence case, dim, one step below the rows: a group label
							    is a divider that happens to have a name. */}
							{group.label && (
								<div className="px-3 pb-1 text-meta text-ink-dim">
									{group.label}
								</div>
							)}
							{/* No ground of its own: the rows sit on the rail's `surface`. */}
							<ul className="flex flex-col gap-0.5">
								{groupPanels.map(renderPanel)}
							</ul>
						</div>
					);
				})}
			</div>
		</nav>
	);
};

/**
 * Every panel, unfiltered. Kept under its route-era name for the palette and
 * the stories that render the rail: the palette's "settings section" rows are
 * the rail's panels (their `?section=` ids resolve through the alias table).
 */
export const DEFAULT_SETTINGS_SECTIONS: readonly SettingsPanelDef[] =
	SETTINGS_PANELS;
