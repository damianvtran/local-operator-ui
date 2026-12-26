import type { HubTeam, HubTeamMember } from "@shared/api/radient/types";
import { bareStarterRoleLabel } from "../../agents/utils/role-label";
import {
	hubDisplayName,
	normalizeHubKey,
	orgTeamDisplayName,
} from "../display-name";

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
	/**
	 * Catalogue display name for teams; for non-team leaves the localized
	 * built-in starter role label when `role` is an exact seed slug, raw
	 * `role` otherwise. `role` itself always stays canonical.
	 */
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
	scope: "org" | "public";
};

type AncestorPath = {
	teams: ReadonlySet<HubTeam>;
	ids: ReadonlySet<string>;
	exactNames: ReadonlySet<string>;
	keys: ReadonlySet<string>;
};

const MULTIPLE_SPACES = /\s+/g;
const TOKEN_SPLIT = /[\s-]+/;

/**
 * Label budgets for 4–5 leaf horizontal columns at depth 0 inside the 672px
 * preview dialog. Ordinary 5-member rosters (`architect`, `reviewer`,
 * `designer`, `copy-reviewer`) stay classic horizontal, while longer handles
 * or long unbroken tokens promote cleanly to the 2-column paired-spine layout
 * rather than wrapping mid-word.
 */
const WIDE_LEAF_LABEL_MAX = 20;
const WIDE_LEAF_TOKEN_MAX = 14;

/**
 * Compact label ceilings for side-by-side expanded sub-teams at depth 0.
 * Tighter when two sub-teams share the same row because each branch gets half
 * the chart width.
 */
const HORIZONTAL_SINGLE_SUBTEAM_LABEL_MAX = 18;
const HORIZONTAL_MULTI_SUBTEAM_LABEL_MAX = 12;

/** Runtime guard for unvalidated wire fields that may arrive as non-strings. */
const trimString = (value: unknown): string =>
	typeof value === "string" ? value.trim() : "";

/** Normalize a team name/role into a collapsed lookup key matching `hubDisplayName`. */
const normalizeLookupKey = (raw: string): string =>
	normalizeHubKey(raw.trim()).replace(MULTIPLE_SPACES, " ").trim();

const normalizeManager = (raw: unknown): RosterManager | null => {
	const trimmed = trimString(raw);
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
 * team's manager (wire rosters are unvalidated author data). Any non-finite or
 * sub-1 count (including positive fractions such as 0.5) normalizes to 1.
 */
const sanitizeSlots = (
	rawMembers: readonly HubTeamMember[] | null | undefined,
): SanitizedSlot[] => {
	if (!Array.isArray(rawMembers)) return [];
	const sanitized: SanitizedSlot[] = [];
	for (const slot of rawMembers) {
		const role = trimString(slot?.role);
		if (role === "") continue;
		const kind = trimString(slot?.kind);
		const count =
			typeof slot?.count === "number" &&
			Number.isFinite(slot.count) &&
			slot.count >= 1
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
	scope: TeamLookupIndex["scope"],
	catalogueTeams?: readonly HubTeam[],
	rootTeam?: HubTeam,
): TeamLookupIndex => {
	const byExactName = new Map<string, HubTeam>();
	const byNormalizedKey = new Map<string, HubTeam>();

	const register = (candidate: HubTeam | null | undefined) => {
		if (!candidate) return;
		const trimmed = trimString(candidate.name);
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

	return { byExactName, byNormalizedKey, scope };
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

/** One index for all private summaries and previews, built before filtering.
 * Resolve only keys, never labels: two teams can share a human-readable name. */
export function buildOrgTeamCatalogue(teams: readonly HubTeam[]) {
	const index = buildLookupIndex("org", teams);
	return {
		index,
		slotName(slot: HubTeamMember) {
			if (trimString(slot.kind).toLowerCase() !== "team") return undefined;
			const team = resolveTeam(trimString(slot.role), index);
			return team && orgTeamDisplayName(team);
		},
	};
}

export type OrgTeamCatalogue = ReturnType<typeof buildOrgTeamCatalogue>;

const teamDisplayName = (rawName: string): string => {
	const trimmed = trimString(rawName);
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
		const expandedCount = members.filter((member) =>
			Boolean(member.teamRef?.subtree),
		).length;
		// Never nest horizontal sub-team branches inside another horizontal row,
		// and avoid squeezing crowded mixed rows or 3+ sub-teams side-by-side.
		if (
			depth > 0 ||
			totalLeafSpan > 4 ||
			expandedCount > 2 ||
			members.length > 3
		) {
			return "branch-spine";
		}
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

	// Nested sub-teams with 4-5 leaf reports sit inside a framed branch with
	// less horizontal budget than depth 0; 2-column paired-spine keeps cards wide.
	if (depth > 0 && members.length >= 4) return "paired-spine";

	if (members.length >= 4) {
		let maxDirectLen = 0;
		let maxUnbrokenTokenLen = 0;
		for (const member of members) {
			maxDirectLen = Math.max(maxDirectLen, member.displayName.length);
			for (const token of member.displayName.split(TOKEN_SPLIT)) {
				maxUnbrokenTokenLen = Math.max(maxUnbrokenTokenLen, token.length);
			}
		}
		if (
			maxDirectLen > WIDE_LEAF_LABEL_MAX ||
			maxUnbrokenTokenLen > WIDE_LEAF_TOKEN_MAX
		) {
			return "paired-spine";
		}
	}

	return "horizontal";
};

const buildLevel = (
	team: HubTeam,
	depth: number,
	pathId: string,
	ancestors: AncestorPath,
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
				displayName: bareStarterRoleLabel(slot.role) ?? slot.role,
				kind: slot.kind,
				isTeam: false,
				count: slot.count,
				depth: memberDepth,
				teamRef: null,
				leafSpan: 1,
			};
		}

		const resolvedTeam = resolveTeam(slot.role, index);
		const resolvedId = resolvedTeam
			? trimString(resolvedTeam.id) || null
			: null;
		const resolvedName = resolvedTeam ? trimString(resolvedTeam.name) : "";
		const resolvedExact = resolvedName.toLowerCase();
		const resolvedKey = normalizeLookupKey(resolvedName);
		const roleExact = slot.role.toLowerCase();
		const roleKey = normalizeLookupKey(slot.role);

		// Match cycles by identity (object/id) whenever the resolved team carries a
		// non-empty id so distinct teams sharing a normalized key (e.g. `data-ops`
		// and `data_ops`) are not falsely flagged. Fall back to exact name (covers
		// separator-only names like `---`) and normalized key when id is absent or
		// the target is unresolved.
		let isCycle: boolean;
		if (resolvedTeam !== undefined) {
			if (resolvedId !== null) {
				isCycle =
					ancestors.teams.has(resolvedTeam) || ancestors.ids.has(resolvedId);
			} else {
				isCycle =
					ancestors.teams.has(resolvedTeam) ||
					(resolvedExact !== "" && ancestors.exactNames.has(resolvedExact)) ||
					(resolvedKey !== "" && ancestors.keys.has(resolvedKey));
			}
		} else {
			isCycle =
				(roleExact !== "" && ancestors.exactNames.has(roleExact)) ||
				(roleKey !== "" && ancestors.keys.has(roleKey));
		}

		const displayName =
			index.scope === "org" && resolvedTeam
				? orgTeamDisplayName(resolvedTeam) || resolvedName
				: teamDisplayName(resolvedName || slot.role);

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
		const nextTeams = new Set(ancestors.teams);
		nextTeams.add(resolvedTeam);
		const nextIds = new Set(ancestors.ids);
		if (resolvedId !== null) nextIds.add(resolvedId);
		const nextExactNames = new Set(ancestors.exactNames);
		if (resolvedExact !== "") nextExactNames.add(resolvedExact);
		const nextKeys = new Set(ancestors.keys);
		if (resolvedKey !== "") nextKeys.add(resolvedKey);

		const subtree = buildLevel(
			resolvedTeam,
			memberDepth,
			nodeId,
			{
				teams: nextTeams,
				ids: nextIds,
				exactNames: nextExactNames,
				keys: nextKeys,
			},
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
	orgCatalogue?: OrgTeamCatalogue,
): RosterTeamTree {
	const index =
		orgCatalogue?.index ?? buildLookupIndex("public", catalogueTeams, team);
	const rootId = trimString(team.id);
	const rootName = trimString(team.name);
	const rootExact = rootName.toLowerCase();
	const rootKey = normalizeLookupKey(rootName);

	const ancestors: AncestorPath = {
		teams: new Set([team]),
		ids: new Set(rootId !== "" ? [rootId] : []),
		exactNames: new Set(rootExact !== "" ? [rootExact] : []),
		keys: new Set(rootKey !== "" ? [rootKey] : []),
	};

	return buildLevel(team, 0, "root", ancestors, index);
}
