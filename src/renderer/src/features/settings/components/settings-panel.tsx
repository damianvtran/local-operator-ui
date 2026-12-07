import type { FC, ReactNode } from "react";
import { useId } from "react";
import type { SettingsPanelId } from "../settings-target";
import { SettingsHeadingRoleContext } from "./settings-section";

type SettingsPanelProps = {
	id: SettingsPanelId;
	active: boolean;
	/**
	 * The panel's own header, for MULTI-block panels (General, Models,
	 * Advanced, About). Omit it for a single-block panel: its one
	 * `SettingsSection` is promoted to the header instead (`lead`), so the panel
	 * never reads "Appearance" over "Appearance".
	 */
	title?: string;
	description?: string;
	/** An onboarding-tour anchor on the panel itself. */
	tourTag?: string;
	children: ReactNode;
};

/**
 * ONE PANEL OF THE SETTINGS DIALOG.
 *
 * WHY EVERY PANEL STAYS MOUNTED AND ONLY THE ACTIVE ONE IS SHOWN (`hidden`),
 * rather than unmounting the inactive ones: the settings search builds its
 * page-row half from the RENDERED DOM (`buildRenderedEntries` reads every
 * `[data-search-row]`, hidden ones included), so unmounted panels would vanish
 * from search, and the documented alternative is a hand-written catalogue the
 * search module warns against. The jump already skips `[hidden]` rows and
 * polls a few frames, so "show the panel, then jump" needs no change to the
 * search modules. Mount cost is what the scrolling page paid already (it
 * mounted everything), and switching back to a panel keeps its unsaved state.
 *
 * The header follows the reference design: a `text-title` heading and a
 * one-line description, then the panel's blocks.
 */
export const SettingsPanel: FC<SettingsPanelProps> = ({
	id,
	active,
	title,
	description,
	tourTag,
	children,
}) => {
	const headingId = useId();
	return (
		<section
			data-settings-panel={id}
			hidden={!active}
			aria-labelledby={title ? headingId : undefined}
			data-tour-tag={tourTag}
			className="flex flex-col"
		>
			{title ? (
				<>
					<header className="mb-6">
						<h2 id={headingId} className="text-title text-ink">
							{title}
						</h2>
						{description && (
							<p className="mt-1 text-body-sm text-ink-muted">{description}</p>
						)}
					</header>
					<SettingsHeadingRoleContext.Provider value="block">
						<div className="flex flex-col gap-8">{children}</div>
					</SettingsHeadingRoleContext.Provider>
				</>
			) : (
				<SettingsHeadingRoleContext.Provider value="lead">
					{children}
				</SettingsHeadingRoleContext.Provider>
			)}
		</section>
	);
};
