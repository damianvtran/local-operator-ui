import type { HubTeam, HubTeamMember } from "@shared/api/radient/types";
import { hubDisplayName, normalizeHubKey } from "../display-name";

/**
 * Maximum nesting depth expanded in the roster org chart.
 *
 * Root is depth 0; direct members sit at depth 1. Sub-teams at depths 1..3
 * expand their own internal tree, and any sub-team encountered at depth >= 4
 * renders as a compact leaf Team card with its member count preserved so deep
 * hierarchies never nest indefinitely inside a modal dialog.
 */
export const MAX_ROSTER_TREE_DEPTH = 4;

/** Layout modes a single team level can choose at wide container widths. */
export type RosterLayoutMode =
	| "empty"
	| "single"
	| "horizontal"
	| "paired-spine"
	| "branch-spine";

/** Normalized manager identity for a team level. */
export type RosterManager = {
	/** Raw trimmed handle from wire data. */
	raw: string;
	/** True when the handle is the generic `"manager"` token (case-insensitive). */
	isGeneric: boolean;
};

/** Resolution and expansion metadata for a `kind: "team"` roster slot. */
export type RosterTeamRef = {
	/** Whether the slot matched a team in the loaded catalogue (or an ancestor). */
	resolved: boolean;
	/** Matched team's id when known. */
	teamId: string | null;
	/** True when expanding this slot would revisit an ancestor on the current path. */
	cycle: boolean;
	/** True when expansion stopped at `MAX_ROSTER_TREE_DEPTH` with content hidden. */
	depthCapped: boolean;
	/** Total declared member count of the resolved sub-team (manager excluded). */
	memberCount: number;
	/** Resolved sub-team's normalized manager (retained even when depth-capped). */
	manager: RosterManager | null;
	/** Expanded internal org chart when resolved, acyclic, within depth cap, and non-empty. */
	subtree: RosterTeamTree | null;
};

/** One sanitized member slot in a team level. */
export type RosterMemberNode = {
	/** Deterministic unique key incorporating tree path and slot index. */
	id: string;
	/** Raw trimmed role handle from wire data. */
	role: string;
	/** Display label: `hubDisplayName(...)` for teams, raw trimmed `role` otherwise. */
	displayName: string;
	/** Raw trimmed kind string (may be empty). */
	kind: string;
	/** True when `kind.toLowerCase() === "team"`. */
	isTeam: boolean;
	/** Normalized positive integer count (>= 1). */
	count: number;
	/** Depth of this member node (direct members of root are depth 1). */
	depth: number;
	/** Sub-team metadata when `isTeam` is true; null for leaf agents/roles. */
	teamRef: RosterTeamRef | null;
	/** Horizontal leaf column span required if laid out horizontally. */
	leafSpan: number;
};

/** One team level of the roster org chart (root or expanded sub-team). */
export type RosterTeamTree = {
	/** Deterministic path identifier for this level. */
	id: string;
	/** Depth of this team level (0 for root, 1+ for expanded sub-teams). */
	depth: number;
	/** Normalized manager for this level, or null when absent/blank. */
	manager: RosterManager | null;
	/** Sanitized member nodes in declared wire order. */
	members: readonly RosterMemberNode[];
	/** Sum of `count` across sanitized members (manager excluded). */
	totalMemberCount: number;
	/** True when any direct member has an expanded sub-team subtree. */
	hasExpandedSubteam: boolean;
	/** Total horizontal leaf column span for this level. */
	leafSpan: number;
	/** Deterministic layout mode chosen for wide container widths. */
	layout: RosterLayoutMode;
};

type SanitizedSlot = {
	role: string;
	kind: string;
	isTeam: boolean;
	count: number;
};

type TeamLookupIndex = {
	byExactName: Map<string, HubTeam>;
	byNormalizedKey: Map<string, HubTeam>;
};

const MULTIPLE_SPACES = /\s+/g;

/**
 * Maximum character length for a label in a 4–5 leaf horizontal row before
 * switching to the 2-column paired-spine layout so long handles do not collapse
 * into narrow multi-line towers inside the 672px dialog.
 */
const WIDE_LEAF_LABEL_THRESHOLD = 26;

/**
 * Compact label ceilings for side-by-side expanded sub-teams at depth 0.
 * Tighter when two sub-teams share the same row because each sub-team's own
 * horizontal children split half the chart width.
 */
const HORIZONTAL_SINGLE_SUBTEAM_LABEL_MAX = 24;
const HORIZONTAL_MULTI_SUBTEAM_LABEL_MAX = 18;

/** Normalize a team name/role into a collapsed lookup key matching `hubDisplayName`. */
const normalizeLookupKey = (raw: string): string =>
	normalizeHubKey(raw.trim()).replace(MULTIPLE_SPACES, " ").trim();

const normalizeManager = (
	raw: string | null | undefined,
): RosterManager | null => {
	const trimmed = (raw ?? "").trim();
	if (trimmed === "") return null;
	return {
		raw: trimmed,
		isGeneric: trimmed.toLowerCase() === "manager",
	};
};

/**
 * Sanitize raw wire member slots without losing author intent.
 *
 * Malformed blank-role slots are dropped; all valid slots stay in wire order
 * without deduplication and without dropping a member whose role matches the
 * team's manager (wire rosters are unvalidated author data).
 */
const sanitizeSlots = (
	rawMembers: readonly HubTeamMember[] | null | undefined,
): SanitizedSlot[] => {
	if (!Array.isArray(rawMembers)) return [];
	const sanitized: SanitizedSlot[] = [];
	for (const slot of rawMembers) {
		const role = (slot?.role ?? "").trim();
		if (role === "") continue;
		const kind = (slot?.kind ?? "").trim();
		const count =
			typeof slot?.count === "number" &&
			Number.isFinite(slot.count) &&
			slot.count > 0
				? Math.floor(slot.count)
				: 1;
		sanitized.push({
			role,
			kind,
			isTeam: kind.toLowerCase() === "team",
			count,
		});
	}
	return sanitized;
};

const sumSlotCounts = (slots: readonly SanitizedSlot[]): number =>
	slots.reduce((total, slot) => total + slot.count, 0);

const buildLookupIndex = (
	rootTeam: HubTeam,
	catalogueTeams?: readonly HubTeam[],
): TeamLookupIndex => {
	const byExactName = new Map<string, HubTeam>();
	const byNormalizedKey = new Map<string, HubTeam>();

	const register = (candidate: HubTeam | null | undefined) => {
		if (!candidate) return;
		const trimmed = (candidate.name ?? "").trim();
		if (trimmed === "") return;
		const exact = trimmed.toLowerCase();
		if (!byExactName.has(exact)) {
			byExactName.set(exact, candidate);
		}
		const normalized = normalizeLookupKey(trimmed);
		if (normalized !== "" && !byNormalizedKey.has(normalized)) {
			byNormalizedKey.set(normalized, candidate);
		}
	};

	if (catalogueTeams) {
		for (const candidate of catalogueTeams) {
			register(candidate);
		}
	}
	// Include the root team as a fallback entry so mutual cycles (A -> B -> A)
	// still resolve cleanly even when callers pass only sibling teams.
	register(rootTeam);

	return { byExactName, byNormalizedKey };
};

const resolveTeam = (
	role: string,
	index: TeamLookupIndex,
): HubTeam | undefined => {
	const exact = role.trim().toLowerCase();
	if (exact !== "") {
		const exactMatch = index.byExactName.get(exact);
		if (exactMatch) return exactMatch;
	}
	const normalized = normalizeLookupKey(role);
	if (normalized !== "") {
		return index.byNormalizedKey.get(normalized);
	}
	return undefined;
};

const teamDisplayName = (rawName: string): string => {
	const trimmed = rawName.trim();
	const derived = hubDisplayName(trimmed);
	return derived || trimmed;
};

const maxHorizontalLabelLength = (
	members: readonly RosterMemberNode[],
): number => {
	let longest = 0;
	for (const member of members) {
		longest = Math.max(longest, member.displayName.length);
		const subtree = member.teamRef?.subtree;
		if (subtree) {
			if (subtree.manager && !subtree.manager.isGeneric) {
				longest = Math.max(longest, subtree.manager.raw.length);
			}
			for (const child of subtree.members) {
				longest = Math.max(longest, child.displayName.length);
			}
		}
	}
	return longest;
};

const chooseLayoutMode = (
	depth: number,
	members: readonly RosterMemberNode[],
	hasExpandedSubteam: boolean,
	totalLeafSpan: number,
): RosterLayoutMode => {
	if (members.length === 0) return "empty";
	if (members.length === 1) return "single";

	if (hasExpandedSubteam) {
		// Never nest horizontal sub-team branches inside another horizontal row:
		// nested levels with sub-teams use the full-width start-spine instead.
		if (depth > 0 || totalLeafSpan > 4) return "branch-spine";
		const expandedCount = members.filter((member) =>
			Boolean(member.teamRef?.subtree),
		).length;
		const ceiling =
			expandedCount >= 2
				? HORIZONTAL_MULTI_SUBTEAM_LABEL_MAX
				: HORIZONTAL_SINGLE_SUBTEAM_LABEL_MAX;
		if (maxHorizontalLabelLength(members) > ceiling) {
			return "branch-spine";
		}
		return "horizontal";
	}

	if (members.length >= 6) return "paired-spine";

	if (members.length >= 4) {
		const maxDirectLen = members.reduce(
			(max, member) => Math.max(max, member.displayName.length),
			0,
		);
		if (maxDirectLen >= WIDE_LEAF_LABEL_THRESHOLD) {
			return "paired-spine";
		}
	}

	return "horizontal";
};

const buildLevel = (
	team: HubTeam,
	depth: number,
	pathId: string,
	ancestorIds: ReadonlySet<string>,
	ancestorKeys: ReadonlySet<string>,
	index: TeamLookupIndex,
): RosterTeamTree => {
	const manager = normalizeManager(team.manager);
	const slots = sanitizeSlots(team.members);
	const totalMemberCount = sumSlotCounts(slots);
	const memberDepth = depth + 1;

	const members: RosterMemberNode[] = slots.map((slot, slotIndex) => {
		const nodeId = `${pathId}/${slotIndex}:${slot.role}`;

		if (!slot.isTeam) {
			return {
				id: nodeId,
				role: slot.role,
				displayName: slot.role,
				kind: slot.kind,
				isTeam: false,
				count: slot.count,
				depth: memberDepth,
				teamRef: null,
				leafSpan: 1,
			};
		}

		const resolvedTeam = resolveTeam(slot.role, index);
		const resolvedId = resolvedTeam?.id?.trim() || null;
		const resolvedKey = resolvedTeam
			? normalizeLookupKey(resolvedTeam.name)
			: "";
		const roleKey = normalizeLookupKey(slot.role);

		const isCycle =
			(resolvedId !== null && ancestorIds.has(resolvedId)) ||
			(resolvedKey !== "" && ancestorKeys.has(resolvedKey)) ||
			(roleKey !== "" && ancestorKeys.has(roleKey));

		const displayName = teamDisplayName(resolvedTeam?.name ?? slot.role);

		if (isCycle) {
			const subManager = resolvedTeam
				? normalizeManager(resolvedTeam.manager)
				: null;
			const subCount = resolvedTeam
				? sumSlotCounts(sanitizeSlots(resolvedTeam.members))
				: 0;
			return {
				id: nodeId,
				role: slot.role,
				displayName,
				kind: slot.kind,
				isTeam: true,
				count: slot.count,
				depth: memberDepth,
				teamRef: {
					resolved: resolvedTeam !== undefined,
					teamId: resolvedId,
					cycle: true,
					depthCapped: false,
					memberCount: subCount,
					manager: subManager,
					subtree: null,
				},
				leafSpan: 1,
			};
		}

		if (!resolvedTeam) {
			return {
				id: nodeId,
				role: slot.role,
				displayName,
				kind: slot.kind,
				isTeam: true,
				count: slot.count,
				depth: memberDepth,
				teamRef: {
					resolved: false,
					teamId: null,
					cycle: false,
					depthCapped: false,
					memberCount: 0,
					manager: null,
					subtree: null,
				},
				leafSpan: 1,
			};
		}

		const subManager = normalizeManager(resolvedTeam.manager);
		const subSlots = sanitizeSlots(resolvedTeam.members);
		const subCount = sumSlotCounts(subSlots);
		const hasSubContent = subManager !== null || subSlots.length > 0;

		if (!hasSubContent) {
			return {
				id: nodeId,
				role: slot.role,
				displayName,
				kind: slot.kind,
				isTeam: true,
				count: slot.count,
				depth: memberDepth,
				teamRef: {
					resolved: true,
					teamId: resolvedId,
					cycle: false,
					depthCapped: false,
					memberCount: 0,
					manager: null,
					subtree: null,
				},
				leafSpan: 1,
			};
		}

		if (memberDepth >= MAX_ROSTER_TREE_DEPTH) {
			return {
				id: nodeId,
				role: slot.role,
				displayName,
				kind: slot.kind,
				isTeam: true,
				count: slot.count,
				depth: memberDepth,
				teamRef: {
					resolved: true,
					teamId: resolvedId,
					cycle: false,
					depthCapped: true,
					memberCount: subCount,
					manager: subManager,
					subtree: null,
				},
				leafSpan: 1,
			};
		}

		// Track ancestors along THIS branch only so diamond DAGs (the same
		// sub-team referenced by two sibling branches) expand cleanly in both.
		const nextAncestorIds = new Set(ancestorIds);
		if (resolvedId !== null) nextAncestorIds.add(resolvedId);
		const nextAncestorKeys = new Set(ancestorKeys);
		if (resolvedKey !== "") nextAncestorKeys.add(resolvedKey);
		if (roleKey !== "") nextAncestorKeys.add(roleKey);

		const subtree = buildLevel(
			resolvedTeam,
			memberDepth,
			nodeId,
			nextAncestorIds,
			nextAncestorKeys,
			index,
		);

		// A sub-team whose own internal layout is multi-row or contains nested
		// sub-teams claims a full-width span (5) so its parent routes to
		// `branch-spine` instead of squeezing it alongside siblings.
		const subtreeSpan =
			subtree.layout === "paired-spine" ||
			subtree.layout === "branch-spine" ||
			subtree.hasExpandedSubteam
				? 5
				: Math.max(1, subtree.leafSpan);

		return {
			id: nodeId,
			role: slot.role,
			displayName,
			kind: slot.kind,
			isTeam: true,
			count: slot.count,
			depth: memberDepth,
			teamRef: {
				resolved: true,
				teamId: resolvedId,
				cycle: false,
				depthCapped: false,
				memberCount: subtree.totalMemberCount,
				manager: subtree.manager,
				subtree,
			},
			leafSpan: subtreeSpan,
		};
	});

	const hasExpandedSubteam = members.some((member) =>
		Boolean(member.teamRef?.subtree),
	);
	const totalLeafSpan = members.reduce(
		(sum, member) => sum + member.leafSpan,
		0,
	);
	const layout = chooseLayoutMode(
		depth,
		members,
		hasExpandedSubteam,
		totalLeafSpan,
	);

	return {
		id: pathId,
		depth,
		manager,
		members,
		totalMemberCount,
		hasExpandedSubteam,
		leafSpan: Math.max(1, totalLeafSpan),
		layout,
	};
};

/**
 * Build the pure, DOM-independent org-chart tree for a hub team's roster.
 *
 * Resolves `kind: "team"` member slots against the already-loaded catalogue
 * (client-only, zero extra fetches), detects ancestor cycles while allowing
 * diamond DAG reuse across sibling branches, caps expansion at
 * `MAX_ROSTER_TREE_DEPTH`, and classifies the responsive layout mode per level.
 */
export function buildTeamRosterTree(
	team: HubTeam,
	catalogueTeams?: readonly HubTeam[],
): RosterTeamTree {
	const index = buildLookupIndex(team, catalogueTeams);
	const ancestorIds = new Set<string>();
	const rootId = (team.id ?? "").trim();
	if (rootId !== "") ancestorIds.add(rootId);
	const ancestorKeys = new Set<string>();
	const rootKey = normalizeLookupKey(team.name ?? "");
	if (rootKey !== "") ancestorKeys.add(rootKey);

	return buildLevel(team, 0, "root", ancestorIds, ancestorKeys, index);
}
