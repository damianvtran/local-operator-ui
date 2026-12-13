/**
 * The New chat header's agent/team chip: who will answer this conversation,
 * chosen before the first send.
 *
 * WHAT IT IS FOR (operator request, 2026-11-11): "make it so that new chat also
 * allows for the selection of agent/team" - the pane's header held only the
 * device chip, so choosing an identity meant finding the sidebar's teams list
 * or knowing `/agent` `/team`. This chip is that choice where the reader is
 * already looking. The rules (when it shows, what it lists, what a pick does)
 * are `chat-header-draft-target-model.ts`; this file maps them onto pixels.
 *
 * ONE ACT, THREE DOORS. A pick uses `restageDraft`, the action the `/agent`
 * and `/team` draft routes and the picker dialog use. The recipient changes
 * without moving the composer. The title and the first send's `sessions.create`
 * read the same `target`, including when the draft was opened from the sidebar.
 *
 * THE DEVICE CHIP'S SIBLING, BY CONSTRUCTION. Same 20px `rounded-xs` geometry,
 * same zero-width baseline carrier, same `DropdownMenu` idiom (arrow keys,
 * typeahead, Escape returns focus to the trigger) - `chat-header-device.tsx`
 * carries the measurements behind each of those choices. It sits before the
 * device chip because identity precedes placement on a live header too.
 */

import type { DesktopCapabilities } from "@shared/api/local-operator/desktop-api";
import { desktopFeatureEnabled } from "@shared/api/local-operator/desktop-hooks";
import {
	type ChatTarget,
	useProfiles,
	useTeams,
} from "@shared/api/local-operator/profile-hooks";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	Input,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { Bot, Check, ChevronDown, Search, Users } from "lucide-react";
import { type FC, type ReactNode, useMemo, useRef, useState } from "react";
import { errorText } from "../pickers/use-picker-backend";
import {
	type DraftTargetRow,
	draftTargetChipClass,
	draftTargetFilterRows,
	draftTargetGlyphClass,
	draftTargetIsCurrent,
	draftTargetLabel,
	draftTargetPick,
	draftTargetQuickPickClass,
	draftTargetRecentAgents,
	draftTargetRecentTeams,
	draftTargetRoster,
	draftTargetSearchShown,
	draftTargetShowRecentsBand,
} from "./chat-header-draft-target-model";

export type ChatHeaderDraftTargetProps = {
	/** The draft row's staged identity; absent means the default agent. */
	target?: ChatTarget;
	/** The capabilities document, for the two catalogue gates. */
	capabilities?: DesktopCapabilities | null;
	/**
	 * A send is in flight from this draft. Re-staging now would flip the key the
	 * admission is finishing under, so the chip stands down instead.
	 */
	busy?: boolean;
	onComposerFocus?: () => void;
};

/** One section's state rows: loading, a load failure, or an empty roster. */
const SectionState: FC<{ children: ReactNode; tone?: "danger" }> = ({
	children,
	tone,
}) => (
	<p
		className={cn(
			"px-2 py-1.5 text-meta",
			tone === "danger" ? "text-danger" : "text-ink-dim",
		)}
	>
		{children}
	</p>
);

const TargetItem: FC<{
	row: DraftTargetRow | null;
	label: string;
	current: boolean;
	band?: "recent" | "all";
	onPick: () => void;
}> = ({ row, label, current, band, onPick }) => {
	const Glyph = row?.kind === "team" ? Users : Bot;
	return (
		<DropdownMenuItem
			data-draft-target-row={row ? `${row.kind}:${row.name}` : "default"}
			data-draft-target-band={band}
			data-draft-target-current={current ? "" : undefined}
			// Typeahead matches what the row shows (a team's label, not its slug).
			textValue={label}
			onSelect={onPick}
			// The row truncates in a 288px menu; two long slugs sharing a prefix
			// (design D-2) are told apart by the full name one hover away.
			title={label}
			className="gap-2 py-1.5"
		>
			<Glyph aria-hidden="true" className="size-3.5 shrink-0 text-ink-dim" />
			<span className="min-w-0 flex-1 truncate text-body-sm">{label}</span>
			{current ? (
				<Check
					aria-hidden="true"
					className="size-3.5 shrink-0 text-ink-muted"
				/>
			) : null}
		</DropdownMenuItem>
	);
};

export const ChatHeaderDraftTarget: FC<ChatHeaderDraftTargetProps> = ({
	target,
	capabilities,
	busy = false,
	onComposerFocus,
}) => {
	useI18nLocale();
	const handedOff = useRef(false);
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const agentsOffered = desktopFeatureEnabled(
		capabilities,
		"profile_catalogue",
	);
	const teamsOffered = desktopFeatureEnabled(capabilities, "team_catalogue");
	const profileRecents = useUiPreferencesStore((state) => state.profileRecents);
	const sessions = useCanonicalSessionsStore((state) => state.sessions);
	/*
	 * Lazy for agents (loaded on first open), while teams rides the sidebar's
	 * shared `["desktop","teams"]` query cache so staged team labels and recent
	 * team chips resolve immediately without an extra request.
	 */
	const profiles = useProfiles(open && agentsOffered);
	const teams = useTeams(teamsOffered && (open || target?.kind === "team"));
	const roster = useMemo(
		() => draftTargetRoster({ profiles: profiles.data, teams: teams.data }),
		[profiles.data, teams.data],
	);
	const teamLabelFor = useMemo(() => {
		const labels = new Map(roster.teams.map((row) => [row.name, row.label]));
		return (name: string) => labels.get(name) ?? name;
	}, [roster.teams]);
	const recentTeams = useMemo(
		() =>
			draftTargetRecentTeams({
				profileRecents: profileRecents.team,
				sessions,
				rosterTeams: roster.teams,
			}),
		[profileRecents.team, sessions, roster.teams],
	);
	const recentAgents = useMemo(
		() =>
			draftTargetRecentAgents({
				profileRecents: profileRecents.agent,
				sessions,
				rosterAgents: roster.agents,
			}),
		[profileRecents.agent, sessions, roster.agents],
	);
	const showSearch = draftTargetSearchShown(roster);
	const trimmedQuery = query.trim();
	const filtering = trimmedQuery.length > 0;
	const filteredTeams = useMemo(
		() =>
			filtering
				? draftTargetFilterRows(roster.teams, trimmedQuery)
				: roster.teams,
		[filtering, roster.teams, trimmedQuery],
	);
	const filteredAgents = useMemo(
		() =>
			filtering
				? draftTargetFilterRows(roster.agents, trimmedQuery)
				: roster.agents,
		[filtering, roster.agents, trimmedQuery],
	);

	// A backend publishing neither catalogue has nothing to offer but the
	// default, and a menu of one row is a control that cannot change anything.
	if (!agentsOffered && !teamsOffered) return null;

	const label =
		draftTargetLabel(target, teamLabelFor) ??
		t("ui.chat.draft_target.default_agent");
	const sentence = t("ui.chat.draft_target.aria_label", { target: label });
	const Glyph = target?.kind === "team" ? Users : Bot;

	const pick = (row: DraftTargetRow | null) => {
		if (busy) return;
		const next = draftTargetPick(target, row);
		if (!next) return;
		const key = useCanonicalSessionsStore.getState().restageDraft(next.target);
		if (!key) return;
		if (row)
			useUiPreferencesStore.getState().rememberProfile(row.kind, row.name);
		// Give the first keystroke to the composer now. The animated menu's
		// later focus return must not undo this or a newer explicit focus.
		if (onComposerFocus) {
			handedOff.current = true;
			onComposerFocus();
		}
	};

	const section = (
		kind: "agents" | "teams",
		rows: DraftTargetRow[],
		recents: DraftTargetRow[],
		queryState: typeof profiles | typeof teams,
	) => {
		const showRecents =
			!filtering && draftTargetShowRecentsBand(recents.length, rows.length);
		if (filtering && rows.length === 0) return null;
		const allHeading =
			kind === "teams"
				? showRecents
					? t("ui.chat.header_identity.band_all_teams")
					: t("ui.agents.pages.tab.teams")
				: showRecents
					? t("ui.chat.header_identity.band_all_agents")
					: t("ui.agents.pages.tab.agents");
		return (
			<>
				{showRecents ? (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuLabel className="text-meta text-ink-dim">
							{kind === "teams"
								? t("ui.chat.header_identity.band_recent_teams")
								: t("ui.chat.header_identity.band_recent_agents")}
						</DropdownMenuLabel>
						{recents.map((row) => (
							<TargetItem
								key={`recent:${row.kind}:${row.name}`}
								row={row}
								label={row.label}
								band="recent"
								current={draftTargetIsCurrent(target, row)}
								onPick={() => pick(row)}
							/>
						))}
					</>
				) : null}
				<DropdownMenuSeparator />
				<DropdownMenuLabel className="text-meta text-ink-dim">
					{allHeading}
				</DropdownMenuLabel>
				{queryState.isLoading ? (
					<SectionState>
						{t("ui.chat.header_identity.loading", { kind })}
					</SectionState>
				) : queryState.isError ? (
					<SectionState tone="danger">
						{errorText(queryState.error)}
					</SectionState>
				) : rows.length === 0 ? (
					<SectionState>
						{kind === "teams"
							? t("ui.chat.pickers.destination_pickers.no_teams_are_registered")
							: t(
									"ui.chat.pickers.destination_pickers.no_agents_are_registered",
								)}
					</SectionState>
				) : (
					rows.map((row) => (
						<TargetItem
							key={`${row.kind}:${row.name}`}
							row={row}
							label={row.label}
							band="all"
							current={draftTargetIsCurrent(target, row)}
							onPick={() => pick(row)}
						/>
					))
				)}
			</>
		);
	};

	const noFilteredMatches =
		filtering &&
		(!teamsOffered || filteredTeams.length === 0) &&
		(!agentsOffered || filteredAgents.length === 0);

	return (
		<DropdownMenu
			modal={false}
			open={open}
			onOpenChange={(next) => {
				const resolved = busy ? false : next;
				setOpen(resolved);
				if (resolved) handedOff.current = false;
				else setQuery("");
			}}
		>
			<DropdownMenuTrigger asChild>
				<button
					type="button"
					data-draft-target-chip={target ? target.kind : "default"}
					aria-label={sentence}
					aria-disabled={busy || undefined}
					title={sentence}
					className={draftTargetChipClass(busy, Boolean(target))}
				>
					<Glyph aria-hidden="true" className={draftTargetGlyphClass(busy)} />
					<span className="max-w-[24ch] truncate">{label}</span>
					<ChevronDown
						aria-hidden="true"
						className={draftTargetGlyphClass(busy)}
					/>
				</button>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="center"
				side="bottom"
				data-draft-target-menu=""
				onCloseAutoFocus={(event) => {
					if (handedOff.current) event.preventDefault();
					handedOff.current = false;
				}}
				// Capped at the design's 26rem when there is room and at the room
				// Radix found when there is not (the composer directory menu's idiom),
				// so a short window scrolls the list instead of pushing rows off-screen.
				className="flex max-h-[min(26rem,var(--radix-dropdown-menu-content-available-height))] w-72 flex-col overflow-hidden"
			>
				{showSearch ? (
					<div className="relative shrink-0 px-1 pt-1 pb-1">
						<Search
							aria-hidden="true"
							className="-translate-y-1/2 pointer-events-none absolute start-3 top-1/2 size-3.5 text-ink-dim"
						/>
						<Input
							data-draft-target-search=""
							value={query}
							onChange={(event) => setQuery(event.target.value)}
							onKeyDown={(event) => {
								// Keep Radix DropdownMenu typeahead from stealing keystrokes
								// while the user types a filter query; Escape still closes.
								if (event.key !== "Escape") event.stopPropagation();
							}}
							placeholder={t("ui.chat.draft_target.search_placeholder")}
							aria-label={t("ui.chat.draft_target.search_placeholder")}
							className="h-8 ps-8 text-body-sm"
							autoComplete="off"
							spellCheck={false}
						/>
					</div>
				) : null}
				<div className="min-h-0 flex-1 overflow-y-auto">
					{!filtering ? (
						<>
							<DropdownMenuLabel className="text-meta text-ink-dim">
								{t("ui.chat.draft_target.menu_heading")}
							</DropdownMenuLabel>
							<TargetItem
								row={null}
								label={t("ui.chat.draft_target.default_agent")}
								current={draftTargetIsCurrent(target, null)}
								onPick={() => pick(null)}
							/>
						</>
					) : null}
					{/*
					 * Teams before Agents (UX round 1, U-2): a real roster holds a dozen
					 * agents and a handful of teams, and finding teams from New chat is
					 * the operator's request - listed last, they sat below the fold.
					 */}
					{teamsOffered
						? section("teams", filteredTeams, recentTeams, teams)
						: null}
					{agentsOffered
						? section("agents", filteredAgents, recentAgents, profiles)
						: null}
					{noFilteredMatches ? (
						<SectionState>{t("ui.chat.draft_target.no_matches")}</SectionState>
					) : null}
				</div>
			</DropdownMenuContent>
		</DropdownMenu>
	);
};

/**
 * Centered new-chat splash target controls (`redesign-spec.md` §1.5):
 * primary Team/Agent selector pill + conditional multi-device pill, followed
 * by a quiet row of up to 4 one-click recent team chips when recent teams exist.
 * Suggestions remain visible and selectable even after typing has begun in the
 * composer.
 */
export const ChatSplashTarget: FC<
	ChatHeaderDraftTargetProps & {
		deviceSlot?: ReactNode;
	}
> = ({ target, capabilities, busy = false, deviceSlot, onComposerFocus }) => {
	useI18nLocale();
	const teamsOffered = desktopFeatureEnabled(capabilities, "team_catalogue");
	const agentsOffered = desktopFeatureEnabled(
		capabilities,
		"profile_catalogue",
	);
	const profileRecents = useUiPreferencesStore((state) => state.profileRecents);
	const sessions = useCanonicalSessionsStore((state) => state.sessions);
	const teams = useTeams(teamsOffered);
	const roster = useMemo(
		() => draftTargetRoster({ teams: teams.data }),
		[teams.data],
	);
	const recentTeams = useMemo(
		() =>
			draftTargetRecentTeams({
				profileRecents: profileRecents.team,
				sessions,
				rosterTeams: roster.teams,
			}),
		[profileRecents.team, sessions, roster.teams],
	);

	if (!agentsOffered && !teamsOffered && !deviceSlot) return null;

	const toggleQuickTeam = (row: DraftTargetRow) => {
		if (busy) return;
		const clear = draftTargetIsCurrent(target, row);
		const key = useCanonicalSessionsStore
			.getState()
			.restageDraft(clear ? undefined : { kind: "team", name: row.name });
		if (!key) return;
		if (!clear)
			useUiPreferencesStore.getState().rememberProfile("team", row.name);
		onComposerFocus?.();
	};

	return (
		<div
			data-lo-splash-target-group=""
			className="flex w-full flex-col items-center gap-2"
		>
			<div className="flex flex-wrap items-center justify-center gap-1">
				<ChatHeaderDraftTarget
					target={target}
					capabilities={capabilities}
					busy={busy}
					onComposerFocus={onComposerFocus}
				/>
				{deviceSlot ? (
					<span
						data-splash-device-slot=""
						className="hidden items-center gap-1 has-[button]:inline-flex"
					>
						{agentsOffered || teamsOffered ? (
							<span
								aria-hidden="true"
								className="select-none text-ink-disabled text-meta"
							>
								·
							</span>
						) : null}
						{deviceSlot}
					</span>
				) : null}
			</div>
			{teamsOffered && recentTeams.length > 0 ? (
				<fieldset
					data-lo-splash-recent-teams=""
					aria-label={t("ui.chat.draft_target.recent_teams_group")}
					// Yield the redundant quick-pick row on very short windows before
					// crowding the heading/primary selector (the dropdown above keeps
					// the full Recent teams band reachable).
					className="m-0 flex flex-wrap items-center justify-center gap-1 border-0 p-0 [@media(max-height:540px)]:hidden"
				>
					{recentTeams.map((row) => {
						const active = draftTargetIsCurrent(target, row);
						return (
							<button
								key={row.name}
								type="button"
								data-splash-recent-team={row.name}
								aria-pressed={active}
								aria-disabled={busy || undefined}
								title={row.label}
								onClick={() => toggleQuickTeam(row)}
								className={draftTargetQuickPickClass(active, busy)}
							>
								<span className="truncate">{row.label}</span>
							</button>
						);
					})}
				</fieldset>
			) : null}
		</div>
	);
};
