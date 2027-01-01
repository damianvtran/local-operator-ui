import type { FC, ReactNode } from "react";
import { createContext, useContext, useId, useState } from "react";
import type { SettingsPanelId } from "../settings-target";
import { SettingsHeadingRoleContext } from "./settings-section";

type SettingsPanelProps = {
	id: SettingsPanelId;
	active: boolean;
	/** False where the index uses only section or registry entries. */
	indexRows?: boolean;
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

/** Search reads the live, localized row labels, including in unopened panels. */
export const SettingsSearchOpen = createContext(false);
const Visited = createContext(true);

/** Skip expensive, unindexed controls when only their siblings are being read. */
export const AfterPanelVisit: FC<{ children: ReactNode }> = ({ children }) =>
	useContext(Visited) ? children : null;

/**
 * Mount only what the reader opens. Keep a visited panel under `hidden` for
 * the rest of this dialog session so switching panels never drops a draft.
 * A search temporarily includes unvisited panels for `buildRenderedEntries`;
 * merely searching must not keep the entire dialog alive on later switches.
 */
export const SettingsPanel: FC<SettingsPanelProps> = ({
	id,
	active,
	indexRows = true,
	title,
	description,
	tourTag,
	children,
}) => {
	const headingId = useId();
	const searching = useContext(SettingsSearchOpen);
	const [visited, setVisited] = useState(active);
	if (active && !visited) setVisited(true);
	if (!active && !visited && !(searching && indexRows)) return null;
	const body = (
		<Visited.Provider value={active || visited}>{children}</Visited.Provider>
	);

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
						<div className="flex flex-col gap-8">{body}</div>
					</SettingsHeadingRoleContext.Provider>
				</>
			) : (
				<SettingsHeadingRoleContext.Provider value="lead">
					{body}
				</SettingsHeadingRoleContext.Provider>
			)}
		</section>
	);
};
