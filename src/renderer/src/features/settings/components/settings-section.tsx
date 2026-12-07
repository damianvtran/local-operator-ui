import { cn } from "@shared/lib/utils";
import type { LucideIcon } from "lucide-react";
import { createContext, useContext } from "react";
import type { FC, ReactNode, RefObject } from "react";

/**
 * How a `SettingsSection` heading reads inside the settings dialog.
 *
 * - `lead`: the section is the only block of a single-block panel, so its
 *   title and description become the panel's header (the reference design's
 *   "General / one-line description" head) instead of a second "Appearance"
 *   under an "Appearance" panel title.
 * - `block`: one of several blocks under a panel header (`SettingsPanel`
 *   renders the `h2`), so the section steps down to `h3`.
 *
 * A context rather than a prop because the single-block sections
 * (notifications, speech, MCP, privacy, imports, updates…) each render their
 * own `SettingsSection` deep inside their own component; threading a prop
 * through every one would touch all of them for a heading level.
 */
export type SettingsHeadingRole = "lead" | "block" | undefined;
export const SettingsHeadingRoleContext =
	createContext<SettingsHeadingRole>(undefined);

/**
 * A grouping on the settings page.
 *
 * ## Why this is not a card any more
 *
 * It used to be `Card > CardContent > Typography`, drawing a `divider` border
 * and 24px of padding around every group — and because the groups themselves
 * contain bordered rows and bordered info tiles, the page rendered a boundary
 * inside a boundary inside a boundary. Three nested edges say nothing that one
 * says, and the fix for a busy panel is removing a border rather than
 * tightening the spacing (branding § 5).
 *
 * So the boundary is gone and the heading does its job: a group is a heading, a
 * one-line description, and its fields, separated from the next group by a
 * section-tier gap that the page owns. Anything that genuinely needs a panel —
 * a nested list of credentials, a callout — reaches for `Card` explicitly, and
 * that panel is then the only edge in view.
 *
 * Rendered as a `div`: refs to it are `RefObject<HTMLDivElement>`. (The tour's
 * General anchor is the settings dialog's General PANEL now, a `section`, and
 * its selector no longer names an element.)
 */
type SettingsSectionProps = {
	title: string;
	description?: string;
	icon?: LucideIcon;
	children: ReactNode;
	/**
	 * Replaces the whole default heading row. For a section whose title needs
	 * to carry something beside it — a brand mark, a connection state — rather
	 * than for restyling the title.
	 */
	titleComponent?: ReactNode;
	/** Scroll target for the settings sidebar. */
	sectionRef?: RefObject<HTMLDivElement>;
	dataTourTag?: string;
	className?: string;
	/** An anchor for a jump that must land on this section (see its `tabIndex`). */
	id?: string;
	/**
	 * The sidebar section this group is part of, for settings search. The root
	 * carries `data-search-section` and its own label, because the `h2` inside
	 * names the GROUP ("User profile"), not the destination the jump lands in.
	 */
	searchSection?: string;
	searchSectionLabel?: string;
	/** Why this group's controls are deliberately out of the search's scope. */
	searchIgnore?: string;
};

export const SettingsSection: FC<SettingsSectionProps> = ({
	title,
	description,
	icon: Icon,
	children,
	titleComponent,
	sectionRef,
	dataTourTag,
	className,
	id,
	searchSection,
	searchSectionLabel,
	searchIgnore,
}) => {
	const role = useContext(SettingsHeadingRoleContext);
	const lead = role === "lead";
	/*
	 * A lead section's heading IS its panel's title (`text-title`, no glyph,
	 * like the reference); a block inside a multi-block panel steps down to
	 * `h3` under the panel's own `h2`. Outside the dialog (stories, the
	 * language dialog) neither applies and the route-era `h2` renders.
	 */
	const Heading = role === "block" ? "h3" : "h2";
	return (
		<div
			ref={sectionRef}
			id={id}
			data-search-section={searchSection}
			data-search-section-label={searchSectionLabel}
			data-search-ignore={searchIgnore}
			// Focusable so a jump can LAND here without adding a tab stop to the page.
			tabIndex={id ? -1 : undefined}
			data-tour-tag={dataTourTag}
			className={cn("w-full", className)}
		>
			{titleComponent ??
				(lead ? (
					<Heading className="text-title text-ink">{title}</Heading>
				) : (
					<Heading className="flex items-center gap-2 text-heading text-ink">
						{Icon && <Icon size={16} className="shrink-0 text-ink-dim" />}
						{title}
					</Heading>
				))}
			{description && (
				<p className="mt-1 max-w-2xl text-body-sm text-ink-muted">
					{description}
				</p>
			)}
			{/* Sections nested inside a lead render as blocks, never as a second title. */}
			<SettingsHeadingRoleContext.Provider value={lead ? "block" : role}>
				<div className={lead ? "mt-6" : "mt-4"}>{children}</div>
			</SettingsHeadingRoleContext.Provider>
		</div>
	);
};

/**
 * A read-only label/value pair.
 *
 * Was a filled, bordered tile — `action.hover` ground plus a `divider` edge —
 * repeated four to six times per group. A grid of six such tiles is six boxes
 * of chrome carrying no information the label above the value does not already
 * carry, so both the fill and the edge are gone and the type scale separates
 * them instead: `meta` dim for the label, `body-sm` ink for the value.
 */
type InfoItemProps = {
	label: ReactNode;
	value: ReactNode;
	className?: string;
	/**
	 * Overrides the value's ink run.
	 *
	 * WHY this is a prop rather than a `className` on the value node: the value
	 * sits inside a container that already sets `text-ink`, and two ink utilities
	 * on nested elements are ordered by the stylesheet, not by intent - the
	 * collision AGENTS.md warns about, where one of the two is dropped silently.
	 * Passing the role here keeps the choice in the one `cn()` call that renders
	 * the value.
	 */
	valueClassName?: string;
};

export const InfoItem: FC<InfoItemProps> = ({
	label,
	value,
	className,
	valueClassName,
}) => (
	<div className={cn("min-w-0", className)}>
		<div className="flex items-center gap-1.5 text-meta text-ink-dim">
			{label}
		</div>
		<div
			className={cn(
				"mt-0.5 break-words text-body-sm",
				valueClassName ?? "text-ink",
			)}
		>
			{value}
		</div>
	</div>
);

/**
 * The grid `InfoItem`s sit in. `auto-fit` rather than a fixed column count so
 * the same grid works in the page's wide content column and in a narrow window.
 */
export const InfoGrid: FC<{ children: ReactNode; className?: string }> = ({
	children,
	className,
}) => (
	<div
		className={cn(
			"grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-x-6 gap-y-4",
			className,
		)}
	>
		{children}
	</div>
);
