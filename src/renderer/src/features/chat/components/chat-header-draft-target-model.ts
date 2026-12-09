/**
 * The New chat header's agent/team chip, as pure rules.
 *
 * WHY THIS EXISTS (operator request, 2026-11-11): a New chat pane offered no way
 * to choose who answers it - the only doors were the sidebar's "New chat with
 * <name>" rows and the `/agent` `/team` slash commands, neither discoverable
 * from the pane itself. The chip is a third door onto the SAME act: a pick
 * stages the draft's `target` through `restageDraft` (the dispatcher's draft
 * route and the sidebar's row stage exactly this), and the first send's
 * `sessions.create` carries it. Nothing here is a new source of truth; the
 * draft row's `target` is the only state the chip reads or writes.
 *
 * Kept free of React and `t()` so the rules are pinned by
 * `scripts/draft-target-chip.test.mjs` without a renderer; the component maps
 * the answers onto pixels and copy.
 */

import type {
	ChatTarget,
	ReusableProfile,
	ReusableTeam,
} from "@shared/api/local-operator/profile-hooks";
import { teamDisplayName } from "@shared/api/local-operator/team-display";

/** One pickable row: the slug the wire takes and the name the reader sees. */
export type DraftTargetRow = {
	kind: ChatTarget["kind"];
	name: string;
	label: string;
};

/**
 * Minimal session shape needed to backfill recent team/agent picks from
 * existing conversation history without coupling this pure model to the store.
 */
export type DraftTargetSessionBinding = {
	archived?: boolean | null;
	mtime?: number | null;
	binding?: {
		team?: string | null;
		agent?: string | null;
	} | null;
};

/** Max recent teams/agents shown in the dropdown recents band and splash chips. */
export const DRAFT_TARGET_RECENTS_LIMIT = 4;

/** Show the compact search field once combined teams + agents exceed 8 rows. */
export const DRAFT_TARGET_SEARCH_THRESHOLD = 8;

/**
 * Derive recent teams or agents by combining explicit preference picks
 * (priority 1, shared with `ChatHeaderIdentity`) with observed non-archived
 * session history sorted by `mtime` descending (priority 2), then intersecting
 * against the live roster so deleted or unregistered entries never appear.
 */
function deriveRecentTargets(input: {
	kind: ChatTarget["kind"];
	profileRecents?: readonly string[] | null;
	sessions?: readonly DraftTargetSessionBinding[] | null;
	roster: readonly DraftTargetRow[];
	limit?: number;
}): DraftTargetRow[] {
	const limit = input.limit ?? DRAFT_TARGET_RECENTS_LIMIT;
	if (limit <= 0 || input.roster.length === 0) return [];
	const byName = new Map(input.roster.map((row) => [row.name, row]));
	const seen = new Set<string>();
	const result: DraftTargetRow[] = [];

	const push = (name: string | null | undefined) => {
		if (!name || seen.has(name) || result.length >= limit) return;
		const row = byName.get(name);
		if (!row) return;
		seen.add(name);
		result.push(row);
	};

	for (const name of input.profileRecents ?? []) {
		push(name);
	}

	if (result.length < limit && input.sessions && input.sessions.length > 0) {
		const liveSessions = input.sessions
			.filter((row) => !row.archived)
			.slice()
			.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
		for (const session of liveSessions) {
			const slug =
				input.kind === "team" ? session.binding?.team : session.binding?.agent;
			push(slug);
			if (result.length >= limit) break;
		}
	}

	return result;
}

/** Recent teams for the new-chat dropdown recents band and 1-click splash chips. */
export function draftTargetRecentTeams(input: {
	profileRecents?: readonly string[] | null;
	sessions?: readonly DraftTargetSessionBinding[] | null;
	rosterTeams: readonly DraftTargetRow[];
	limit?: number;
}): DraftTargetRow[] {
	return deriveRecentTargets({
		kind: "team",
		profileRecents: input.profileRecents,
		sessions: input.sessions,
		roster: input.rosterTeams,
		limit: input.limit,
	});
}

/** Recent agents for the new-chat dropdown recents band. */
export function draftTargetRecentAgents(input: {
	profileRecents?: readonly string[] | null;
	sessions?: readonly DraftTargetSessionBinding[] | null;
	rosterAgents: readonly DraftTargetRow[];
	limit?: number;
}): DraftTargetRow[] {
	return deriveRecentTargets({
		kind: "agent",
		profileRecents: input.profileRecents,
		sessions: input.sessions,
		roster: input.rosterAgents,
		limit: input.limit,
	});
}

/**
 * Show a Recents band only when there is at least one recent item AND it is a
 * strict subset of the roster (never an empty heading, and never a verbatim
 * duplicate of the full list).
 */
export function draftTargetShowRecentsBand(
	recentsCount: number,
	rosterCount: number,
): boolean {
	return recentsCount > 0 && recentsCount < rosterCount;
}

/** Whether the dropdown should mount the compact search input. */
export function draftTargetSearchShown(roster: {
	teams: readonly DraftTargetRow[];
	agents: readonly DraftTargetRow[];
}): boolean {
	return (
		roster.teams.length + roster.agents.length > DRAFT_TARGET_SEARCH_THRESHOLD
	);
}

/** Case-insensitive substring filter over display labels and wire slugs. */
export function draftTargetFilterRows(
	rows: readonly DraftTargetRow[],
	query: string,
): DraftTargetRow[] {
	const needle = query.trim().toLowerCase();
	if (!needle) return [...rows];
	return rows.filter(
		(row) =>
			row.label.toLowerCase().includes(needle) ||
			row.name.toLowerCase().includes(needle),
	);
}

/**
 * Whether the chip exists on this pane: a NEW chat only.
 *
 * A live session keeps the header's identity switchers and the slash commands
 * (re-addressing a running conversation is a different act - `sessions.command`,
 * not a staged target). A draft whose create has already answered
 * (`draftSessionId`) is a conversation too: re-staging it would fork a fresh
 * draft out from under the failed message the row is holding for retry.
 */
export function draftTargetChipShown(input: {
	sessionId?: string | null;
	draftKey?: string | null;
	draftSessionId?: string | null;
}): boolean {
	return !input.sessionId && Boolean(input.draftKey) && !input.draftSessionId;
}

/**
 * The roster the menu offers, in the catalogue's own order.
 *
 * Agents are the NON-BUILTIN profiles - the sidebar's "agents you have" and the
 * project start-session picker's rule: a packaged profile that is not installed
 * cannot answer a session, so offering it would be a row that refuses on send.
 * Teams are every authored team, shown by label with the slug kept as `name`.
 */
export function draftTargetRoster(input: {
	profiles?: readonly ReusableProfile[] | null;
	teams?: readonly ReusableTeam[] | null;
}): { agents: DraftTargetRow[]; teams: DraftTargetRow[] } {
	return {
		agents: (input.profiles ?? [])
			.filter((profile) => profile.source !== "builtin")
			.map((profile) => ({
				kind: "agent" as const,
				name: profile.name,
				label: profile.name,
			})),
		teams: (input.teams ?? []).map((team) => ({
			kind: "team" as const,
			name: team.name,
			label: teamDisplayName(team),
		})),
	};
}

/**
 * The chip's label for a staged target, or `null` for the default agent (the
 * component owns that copy). A team reads by its label, resolved through the
 * caller's lookup - the same `teamLabelFor` the draft title uses, so the chip
 * and "New chat with …" can never name one team two ways.
 */
export function draftTargetLabel(
	target: ChatTarget | undefined,
	teamLabelFor: (name: string) => string,
): string | null {
	if (!target) return null;
	return target.kind === "team" ? teamLabelFor(target.name) : target.name;
}

/** Whether `row` (or the default row, `null`) is what the draft has staged. */
export function draftTargetIsCurrent(
	current: ChatTarget | undefined,
	row: Pick<DraftTargetRow, "kind" | "name"> | null,
): boolean {
	if (!row) return !current;
	return current?.kind === row.kind && current.name === row.name;
}

/**
 * What a pick does: `null` when it would change nothing (re-picking the staged
 * row), otherwise the target to re-stage - `undefined` meaning the default
 * agent. A no-op pick must not reach `restageDraft`: a bare draft re-staged
 * mints a NEW `draft:<uuid>` row, so re-picking "Default agent" would orphan
 * the row the reader is standing on.
 */
export function draftTargetPick(
	current: ChatTarget | undefined,
	row: Pick<DraftTargetRow, "kind" | "name"> | null,
): { target: ChatTarget | undefined } | null {
	if (draftTargetIsCurrent(current, row)) return null;
	return { target: row ? { kind: row.kind, name: row.name } : undefined };
}

/*
 * The chip's classes, here so the busy state is pinned without a renderer.
 *
 * BUSY STEPS COLOUR, NEVER OPACITY (design round 1, D-1; AGENTS.md "Design and
 * branding", `docs/branding.md` "Disabled changes colour, never opacity"):
 * opacity also fades the ground, producing a colour nobody designed. Busy is
 * seen on every first send from a New chat, so it takes `ink-disabled` on the
 * label, glyph and chevron, and drops the hover and open grounds entirely -
 * a control that will not open must not answer the pointer.
 *
 * The open ground is `bg-elevated`, the live identity chips' (`TRIGGER_BOX` in
 * `chat-header-identity.tsx`; design D-3): `row-hover` on `canvas` is 1.01:1 in
 * light, so the open state was imperceptible there.
 */
const CHIP_BOX =
	// Subtle inline ghost trigger on the new-chat splash (`bg-transparent` at rest,
	// `bg-row-selected` once a non-default target is staged, 6px `rounded-sm`).
	"inline-flex h-7 max-w-full shrink-0 items-center gap-1.5 rounded-sm px-2 select-none whitespace-nowrap text-body-sm transition-colors duration-fast ease-out-quart";

// Plain literals joined, not a template literal: the row-state guard in
// `scripts/chat-sidebar-selection.test.mjs` reads string literals only, and it
// refuses a `hover:bg-row-hover` that shares a template with a substitution.
// Not `cn()` either: tailwind-merge may drop or reorder tokens it reads as
// conflicting, and this string must resolve exactly as written.
export const draftTargetChipClass = (busy: boolean, active = false): string =>
	[
		CHIP_BOX,
		busy
			? "cursor-default bg-transparent text-ink-disabled"
			: active
				? "cursor-pointer bg-row-selected font-medium text-ink hover:bg-row-hover hover:text-ink data-[state=open]:bg-elevated data-[state=open]:text-ink"
				: "cursor-pointer bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink data-[state=open]:bg-elevated data-[state=open]:text-ink",
	].join(" ");

export const draftTargetGlyphClass = (busy: boolean): string =>
	busy
		? "size-3.5 shrink-0 text-ink-disabled"
		: "size-3.5 shrink-0 text-ink-dim";

const QUICK_PICK_BOX =
	"inline-flex h-6 min-h-6 max-w-[14rem] shrink-0 items-center gap-1 rounded-sm px-2 select-none whitespace-nowrap text-meta transition-colors duration-fast ease-out-quart";

/** Class contract for the splash's 1-click recent team quick-pick buttons. */
export const draftTargetQuickPickClass = (
	active: boolean,
	busy: boolean,
): string =>
	[
		QUICK_PICK_BOX,
		busy
			? "cursor-default bg-transparent text-ink-disabled"
			: active
				? "cursor-pointer bg-row-selected font-medium text-ink"
				: "cursor-pointer bg-transparent text-ink-dim hover:bg-row-hover hover:text-ink",
	].join(" ");
