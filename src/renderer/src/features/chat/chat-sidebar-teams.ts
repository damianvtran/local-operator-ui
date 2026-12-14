/**
 * The chat sidebar's Teams roster: usage aggregation and frecency-first ordering
 * with alphabetical tie-breaking by visible display name.
 *
 * WHY A MODULE, the same reason `chat-sidebar-agents.ts` and
 * `chat-list-sections.ts` beside it give: this repository's `node:test` suite
 * cannot render `ChatSidebar` (it reads the router, the canonical-sessions store
 * and the desktop capability hooks), so a sorting rule written inline in JSX is
 * a rule no unit test can drive directly. `scripts/chat-sidebar-teams.test.mjs`
 * bundles and tests THIS file.
 *
 * WHAT IT ANSWERS. The Teams section used to draw `teams.list` order (raw slug
 * alphabetical), capped at `SIDEBAR_SECTION_ROWS` (8). A heavily used team such
 * as `lopdev` or `minervadev` sat below unused teams and behind `Show N more`,
 * and teams whose visible `label` differs from their slug (for example
 * `fashiondash` labelled `LooksByHala: Lash Dash`) appeared out of alphabetical
 * order by visible label.
 *
 * THREE DECISIONS, EACH STRUCTURAL:
 *
 *   - FREQUENCY + RECENCY (`teamFrecencyScore`): matches the repository's
 *     established frecency formula in `src/main/browser/history-store.ts`:
 *       score = log2(1 + count) + 0.5 ** (ageDays / 7)
 *     Log-scaled session count keeps habitually used teams near the top without
 *     drowning out recent work; a 7-day exponential half-life lets an actively
 *     used team overtake a stale low-count team while decaying gracefully.
 *   - BAND PARTITION + TOTAL TIE-BREAK (`orderTeamRows`): used teams (any
 *     positive count or finite recency timestamp) are strictly partitioned
 *     ahead of never-used teams, so an ancient timestamp whose exponential term
 *     decays to `0` can never sink behind an unused team. Within the used band,
 *     ties break by `score` desc, `count` desc, `recencyMs` desc (known before
 *     unknown), then display name alphabetically; within the unused band, teams
 *     sort strictly alphabetically by `teamDisplayName` (case-insensitive with
 *     natural numeric ordering, then exact locale order, then slug `name`).
 *   - STABLE EXPANSION (`scopeOnlySessionIds` + `teamUsageMap`): clicking to
 *     expand an older team lazily loads its sessions into `catalogueScopes`.
 *     Excluding IDs held only by loaded scopes (absent from `head.pageIds` and
 *     `head.tailIds`) stops an expanded team from suddenly gaining a head-page
 *     recency timestamp and jumping upward out from under the user's cursor.
 *     Full-catalogue `catalogueCounts` (`kind === "team"`) still provide
 *     authoritative session counts across the 50-row head page, merged via
 *     `Math.max(entry.total, heldCount)` so freshly created sessions count
 *     immediately before the next census poll and legacy daemons (`counts ===
 *     null`) fall back seamlessly to held sessions.
 */

import { teamDisplayName } from "@shared/api/local-operator/team-display";
import type {
	CanonicalSessionRow,
	CatalogueHeadState,
	CatalogueScopeCounts,
	CatalogueScopeState,
} from "@shared/store/canonical-sessions-store";
import { rowTimeMs } from "./chat-list-sections";

/** Recency half-life for team frecency scoring, in days (matches `history-store.ts`). */
export const TEAM_RECENCY_HALF_LIFE_DAYS = 7;

const DAY_MS = 86_400_000;

/**
 * Minimal roster row required for team ordering: `name` is the wire slug used
 * for usage correlation and final tie-breaking; `label` is the optional display
 * name read through `teamDisplayName`.
 */
export type TeamRosterRow = {
	name: string;
	label?: string | null;
};

/**
 * Aggregated usage signal for one team slug: total non-archived session count
 * and newest activity timestamp in epoch milliseconds (or `null` when unknown).
 */
export type TeamUsage = {
	count: number;
	recencyMs: number | null;
};

/** Inputs to `orderTeamRows`: a usage lookup per team and an optional reference clock. */
export type TeamOrderInputs<T extends TeamRosterRow> = {
	usage: (row: T) => TeamUsage | undefined;
	now?: number;
};

/**
 * Session IDs held exclusively by lazily expanded scopes (`catalogueScopes`),
 * i.e. absent from both `head.pageIds` and `head.tailIds`.
 *
 * Passing this set to `teamUsageMap`'s `excludeSessionIds` ensures that
 * expanding an older team to inspect its history does not inject an out-of-head
 * recency timestamp that re-ranks the team upward under the pointer.
 */
export function scopeOnlySessionIds(
	scopes: Record<string, CatalogueScopeState>,
	head: Pick<CatalogueHeadState, "pageIds" | "tailIds">,
): Set<string> {
	const headIds = new Set<string>();
	for (const id of head.pageIds) headIds.add(id);
	for (const id of head.tailIds) headIds.add(id);

	const scopeOnly = new Set<string>();
	for (const scope of Object.values(scopes)) {
		for (const id of scope.ids) {
			if (!headIds.has(id)) scopeOnly.add(id);
		}
	}
	return scopeOnly;
}

/**
 * Build a per-team usage map from in-memory canonical sessions and optional
 * full-catalogue scope counts.
 *
 * Always reads the `active` clock through `rowTimeMs(row, "active")` (matching
 * `agentRecencyMs`), so changing the sidebar's chat-list time basis never
 * silently re-sorts the Teams roster. Ignores rows listed in
 * `excludeSessionIds`, archived rows (`row.archived === true`), and rows with
 * no team binding. Merges `counts?.scopes` where `kind === "team"` using
 * `Math.max(entry.total, heldCount)` so census counts remain authoritative past
 * the head page while newly created live sessions take effect immediately.
 */
export function teamUsageMap(
	rows: readonly CanonicalSessionRow[],
	counts: CatalogueScopeCounts | null,
	options?: { excludeSessionIds?: ReadonlySet<string> },
): Map<string, TeamUsage> {
	const exclude = options?.excludeSessionIds;
	const usage = new Map<string, TeamUsage>();

	for (const row of rows) {
		if (exclude?.has(row.session_id)) continue;
		if (row.archived === true) continue;
		const team = row.binding?.team;
		if (!team) continue;

		const at = rowTimeMs(row, "active");
		const existing = usage.get(team);
		if (existing) {
			existing.count += 1;
			if (
				at !== null &&
				(existing.recencyMs === null || at > existing.recencyMs)
			) {
				existing.recencyMs = at;
			}
		} else {
			usage.set(team, { count: 1, recencyMs: at });
		}
	}

	if (counts) {
		for (const entry of counts.scopes) {
			if (entry.kind !== "team" || !entry.name) continue;
			const total =
				typeof entry.total === "number" &&
				Number.isFinite(entry.total) &&
				entry.total > 0
					? Math.floor(entry.total)
					: 0;
			const existing = usage.get(entry.name);
			if (existing) {
				existing.count = Math.max(existing.count, total);
			} else if (total > 0) {
				usage.set(entry.name, { count: total, recencyMs: null });
			}
		}
	}

	return usage;
}

/**
 * Compute a team's frecency score at instant `now` (epoch ms):
 *   `log2(1 + count) + 0.5 ** (ageDays / TEAM_RECENCY_HALF_LIFE_DAYS)`
 *
 * Negative/non-finite counts are clamped to `0`; non-finite or `null` recency
 * contributes `0`; future timestamps (clock skew where `recencyMs > now`) clamp
 * `ageDays` to `0` so the recency term stays bounded in `[0, 1]`.
 */
export function teamFrecencyScore(usage: TeamUsage, now: number): number {
	const count =
		typeof usage.count === "number" &&
		Number.isFinite(usage.count) &&
		usage.count > 0
			? usage.count
			: 0;
	const hasRecency =
		usage.recencyMs !== null &&
		typeof usage.recencyMs === "number" &&
		Number.isFinite(usage.recencyMs);

	if (count <= 0 && !hasRecency) return 0;

	const freqTerm = count > 0 ? Math.log2(1 + count) : 0;
	const recencyTerm =
		hasRecency && Number.isFinite(now)
			? 0.5 **
				(Math.max(0, now - (usage.recencyMs as number)) /
					(TEAM_RECENCY_HALF_LIFE_DAYS * DAY_MS))
			: 0;
	return freqTerm + recencyTerm;
}

type DecoratedRow<T extends TeamRosterRow> = {
	row: T;
	displayName: string;
	count: number;
	recencyMs: number | null;
	score: number;
};

/**
 * Total, deterministic alphabetical order over visible display names:
 * 1. Case-insensitive natural numeric order (`team-2` before `team-10`),
 * 2. Exact locale order for case/diacritic variants of the same base string,
 * 3. Raw wire slug `name` so two distinct teams sharing a label never oscillate.
 */
function compareAlphabetical<T extends TeamRosterRow>(
	a: DecoratedRow<T>,
	b: DecoratedRow<T>,
): number {
	const base = a.displayName.localeCompare(b.displayName, undefined, {
		sensitivity: "base",
		numeric: true,
	});
	if (base !== 0) return base;
	const exact = a.displayName.localeCompare(b.displayName);
	if (exact !== 0) return exact;
	return a.row.name < b.row.name ? -1 : a.row.name > b.row.name ? 1 : 0;
}

function compareUsed<T extends TeamRosterRow>(
	a: DecoratedRow<T>,
	b: DecoratedRow<T>,
): number {
	if (a.score !== b.score) return b.score - a.score;
	if (a.count !== b.count) return b.count - a.count;
	if (a.recencyMs !== b.recencyMs) {
		if (a.recencyMs === null) return 1;
		if (b.recencyMs === null) return -1;
		return b.recencyMs - a.recencyMs;
	}
	return compareAlphabetical(a, b);
}

/**
 * Order a team roster without mutating the input array:
 * - Used teams (`count > 0` or finite `recencyMs`) strictly precede unused teams
 *   so an ancient timestamp that decays to `0` can never drop below an unused team.
 * - Used teams order by frecency score descending, then session count descending,
 *   then recency descending (`non-null` before `null`), then display name
 *   alphabetically.
 * - Unused teams order strictly alphabetically by `teamDisplayName`.
 */
export function orderTeamRows<T extends TeamRosterRow>(
	rows: readonly T[],
	inputs: TeamOrderInputs<T>,
): T[] {
	const now = inputs.now ?? Date.now();
	const used: DecoratedRow<T>[] = [];
	const unused: DecoratedRow<T>[] = [];

	// Compute usage, score and display name once per row before sorting so the
	// comparator never re-invokes caller callbacks or recalculates `Date.now()`.
	for (const row of rows) {
		const raw = inputs.usage(row);
		const count =
			raw &&
			typeof raw.count === "number" &&
			Number.isFinite(raw.count) &&
			raw.count > 0
				? raw.count
				: 0;
		const recencyMs =
			raw &&
			raw.recencyMs !== null &&
			typeof raw.recencyMs === "number" &&
			Number.isFinite(raw.recencyMs)
				? raw.recencyMs
				: null;
		const isUsed = count > 0 || recencyMs !== null;
		const entry: DecoratedRow<T> = {
			row,
			displayName: teamDisplayName(row),
			count,
			recencyMs,
			score: isUsed ? teamFrecencyScore({ count, recencyMs }, now) : 0,
		};
		(isUsed ? used : unused).push(entry);
	}

	used.sort(compareUsed);
	unused.sort(compareAlphabetical);

	return [
		...used.map((entry) => entry.row),
		...unused.map((entry) => entry.row),
	];
}
