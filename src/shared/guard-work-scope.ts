/**
 * Radient Guard C4 work-only sharing contract: wire schemas and pure state
 * helpers shared across Settings, in-session controls, and tests.
 *
 * WHY PARSED, NEVER CAST. Every route under `/v1/desktop/guard/*` may come from
 * an older or skewed daemon, and privacy-bearing surfaces must fail closed to
 * "unshared / hidden" rather than rendering a partial object as a claim.
 *
 * UNTRUSTED NAMES ARE SANITISED HERE. Organization and team display names are
 * authored outside this app (an org admin or a local team file) and are stripped
 * with `sanitizeOrgName` at parse time so every caller inherits the same control
 * and bidi-strip invariant, then rendered inside `<bdi>` by the UI.
 *
 * ZERO GRANT OR CONTENT PAYLOADS. Nothing here can grant a Guard scope or carry
 * session content; report sending carries ONLY the closed report kind enum.
 */

import { z } from "zod";
import { guardOrgNameSchema, sanitizeOrgName } from "./guard-consent";
import type { GuardOrg } from "./guard-status";

/** The typed-op name for agent-proposed Guard work-scope settings updates. */
export const GUARD_WORK_SCOPE_OPERATION = "guard_work_scope" as const;

export const GUARD_WORK_TEAM_SOURCES = ["org", "local"] as const;
export type GuardWorkTeamSource = (typeof GUARD_WORK_TEAM_SOURCES)[number];

export const GUARD_WORK_AGENT_SOURCES = ["org", "local"] as const;
export type GuardWorkAgentSource = (typeof GUARD_WORK_AGENT_SOURCES)[number];

export const GUARD_TEAM_SCOPE_MODES = [
	"none",
	"selected",
	"all_org_teams",
	"all_teams",
] as const;
export type GuardTeamScopeMode = (typeof GUARD_TEAM_SCOPE_MODES)[number];

export const GUARD_AGENT_SCOPE_MODES = ["none", "selected", "all"] as const;
export type GuardAgentScopeMode = (typeof GUARD_AGENT_SCOPE_MODES)[number];

export const GUARD_LOCAL_CHECKER_STATUSES = [
	"deterministic",
	"local_llm",
	"unavailable",
] as const;
export type GuardLocalCheckerStatus =
	(typeof GUARD_LOCAL_CHECKER_STATUSES)[number];

/** Closed report-kind enum for deliberate reports (`POST /v1/desktop/guard/reports/send`). */
export const GUARD_REPORT_KINDS = [
	"credential_exposure",
	"excessive_guardrail",
	"other",
] as const;
export type GuardReportKind = (typeof GUARD_REPORT_KINDS)[number];

export const GUARD_SESSION_SHARE_STATES = [
	"unshared",
	"eligible",
	"checking",
	"queued",
	"shared",
	"not_shared",
	"private",
] as const;
export type GuardSessionShareState =
	(typeof GUARD_SESSION_SHARE_STATES)[number];

const fallbackDisplayLabel = (id: string): string => sanitizeOrgName(id) || "—";

export const guardWorkTeamSchema = z
	.object({
		id: z.string().min(1).max(160),
		name: z.string().max(256).transform(sanitizeOrgName),
		source: z.enum(GUARD_WORK_TEAM_SOURCES),
		assigned_tenant_id: z.string().max(160).nullable().optional().default(null),
		needs_reselect: z.boolean().default(false),
	})
	.transform((team) => ({
		...team,
		name: team.name || fallbackDisplayLabel(team.id),
	}));
export type GuardWorkTeam = z.infer<typeof guardWorkTeamSchema>;

export const guardWorkAgentSchema = z
	.object({
		id: z.string().min(1).max(160),
		name: z.string().max(256).transform(sanitizeOrgName),
		source: z.enum(GUARD_WORK_AGENT_SOURCES),
		assigned_tenant_id: z.string().max(160).nullable().optional().default(null),
	})
	.transform((agent) => ({
		...agent,
		name: agent.name || fallbackDisplayLabel(agent.id),
	}));
export type GuardWorkAgent = z.infer<typeof guardWorkAgentSchema>;

export const guardWorkScopeSchema = z.object({
	tenant_id: z.string().min(1).max(160),
	available: z.boolean(),
	unavailable_reason: z.string().max(256).nullable().optional(),
	paused: z.boolean().default(false),
	policy_gen: z.number().int().nonnegative().default(0),
	team_scope_mode: z.enum(GUARD_TEAM_SCOPE_MODES).default("selected"),
	selected_team_ids: z.array(z.string().min(1).max(160)).max(256).default([]),
	teams: z.array(guardWorkTeamSchema).max(512).default([]),
	agent_scope_mode: z.enum(GUARD_AGENT_SCOPE_MODES).default("none"),
	selected_agent_ids: z.array(z.string().min(1).max(160)).max(256).default([]),
	agents: z.array(guardWorkAgentSchema).max(512).default([]),
	include_chief_of_staff: z.boolean().default(false),
	local_checker_status: z
		.enum(GUARD_LOCAL_CHECKER_STATUSES)
		.default("unavailable"),
});
export type GuardWorkScope = z.infer<typeof guardWorkScopeSchema>;

export type GuardWorkScopePatch = {
	teamScopeMode: GuardTeamScopeMode;
	teamIds: string[];
	agentScopeMode: GuardAgentScopeMode;
	agentIds: string[];
	includeChiefOfStaff: boolean;
};

export function guardWorkScope(value: unknown): GuardWorkScope | null {
	const parsed = guardWorkScopeSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

/* ---------------- agent-proposed work-scope typed approval card */

const workScopeDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const optionalIdList = z
	.array(z.string().min(1).max(160))
	.max(256)
	.nullable()
	.optional()
	.transform((items) => items ?? []);
const optionalSanitizedNameList = z
	.array(z.string().max(256).transform(sanitizeOrgName))
	.max(256)
	.nullable()
	.optional()
	.transform((items) => (items ?? []).filter(Boolean));

/**
 * What an agent-proposed `guard_work_scope` approval card asks to change.
 * Unknown keys are stripped (never rendered) so additive host metadata does
 * not break parsing, while every displayed string is sanitized and bounded.
 */
export const guardWorkScopeDisclosureSchema = z.object({
	version: z.literal(1),
	operation: z.literal(GUARD_WORK_SCOPE_OPERATION).optional(),
	approval_id: z.string().min(1).max(64).optional(),
	tenant: z.string().min(1).max(160),
	org_display_name: guardOrgNameSchema,
	team_scope_mode: z
		.enum(GUARD_TEAM_SCOPE_MODES)
		.nullable()
		.optional()
		.default(null),
	team_ids: optionalIdList,
	team_names: optionalSanitizedNameList,
	agent_scope_mode: z
		.enum(GUARD_AGENT_SCOPE_MODES)
		.nullable()
		.optional()
		.default(null),
	agent_ids: optionalIdList,
	agent_names: optionalSanitizedNameList,
	include_chief_of_staff: z.boolean().nullable().optional().default(null),
	paused: z.boolean().nullable().optional().default(null),
	summary: z
		.string()
		.max(2000)
		.nullable()
		.optional()
		.transform((value) => (value ? sanitizeOrgName(value) || null : null)),
	expires_at: z.number().finite().nullable().optional(),
	signing_principal: z.string().max(160).nullable().optional(),
});
export type GuardWorkScopeDisclosure = z.infer<
	typeof guardWorkScopeDisclosureSchema
>;

export const guardWorkScopeTypedApprovalSchema = z.object({
	action: z.string().min(1).max(64),
	operation: z.literal(GUARD_WORK_SCOPE_OPERATION),
	request_digest: workScopeDigest,
	assurance: z.string().max(64).optional(),
	unproven_human: z.boolean().optional(),
	disclosure: guardWorkScopeDisclosureSchema.nullable().optional(),
	disclosure_digest: workScopeDigest.optional(),
	/** The host's own answer to "may THIS host sign it"; absent reads false. */
	signable_here: z.boolean(),
	refusal: z.string().max(64).optional(),
	refusal_message: z.string().max(2000).optional(),
	apply_outcome: z
		.object({
			code: z.string().max(64),
			retryable: z.boolean(),
			reason: z.string().max(2000),
			remedy: z.string().max(2000),
		})
		.nullable()
		.optional(),
	upgrade: z
		.object({ available: z.boolean(), helper: z.string().max(64) })
		.optional(),
});
export type GuardWorkScopeTypedApproval = z.infer<
	typeof guardWorkScopeTypedApprovalSchema
>;

/**
 * Parse a `guard_work_scope` typed approval block. When `typed_approval.disclosure`
 * is present it is authoritative (the signed disclosure the digest binds); only
 * when `disclosure` is absent/null does it fall back to `what.guard_work_scope`.
 */
export function guardWorkScopeTypedApproval(
	typedValue: unknown,
	whatPayload?: unknown,
): GuardWorkScopeTypedApproval | null {
	const parsed = guardWorkScopeTypedApprovalSchema.safeParse(typedValue);
	if (!parsed.success) return null;
	if (parsed.data.disclosure) return parsed.data;
	if (whatPayload !== undefined) {
		const fallback = guardWorkScopeDisclosureSchema.safeParse(whatPayload);
		if (fallback.success) {
			return { ...parsed.data, disclosure: fallback.data };
		}
	}
	return parsed.data;
}

/**
 * Parse a `POST /v1/desktop/guard/work-scope/pause` or `/resume` reply.
 * Accepts either a full `GuardWorkScope` object or a minimal `{paused}` / `{ok}`
 * confirmation so the desktop confirms host pause honestly without coupling to
 * one reply verbosity.
 */
export type GuardWorkToggleAck = {
	scope: GuardWorkScope | null;
	paused: boolean | null;
};

export function guardWorkToggleAck(value: unknown): GuardWorkToggleAck {
	const full = guardWorkScope(value);
	if (full) return { scope: full, paused: full.paused };
	if (value && typeof value === "object") {
		const paused = (value as { paused?: unknown }).paused;
		if (typeof paused === "boolean") return { scope: null, paused };
	}
	return { scope: null, paused: null };
}

export const guardReportReceiptSchema = z.object({
	receipt_id: z.string().min(1).max(160),
	action_id: z.string().min(1).max(160),
	committed_at: z.union([z.string().max(128), z.number().finite()]),
});
export type GuardReportReceipt = z.infer<typeof guardReportReceiptSchema>;

export function guardReportReceipt(value: unknown): GuardReportReceipt | null {
	const parsed = guardReportReceiptSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

const optionalSanitizedName = z
	.string()
	.max(256)
	.nullable()
	.optional()
	.transform((value) =>
		value ? sanitizeOrgName(value) || undefined : undefined,
	);

export const guardSessionScopeSchema = z.object({
	session_id: z.string().min(1).max(128),
	bound: z.boolean().default(false),
	tenant_id: z
		.string()
		.max(160)
		.nullable()
		.optional()
		.transform((value) => value || undefined),
	org_name: optionalSanitizedName,
	team_id: z
		.string()
		.max(160)
		.nullable()
		.optional()
		.transform((value) => value || undefined),
	team_name: optionalSanitizedName,
	private: z.boolean().default(false),
	temporary: z.boolean().default(false),
	sealed: z.boolean().default(false),
	share_state: z.enum(GUARD_SESSION_SHARE_STATES).default("unshared"),
});
export type GuardSessionScope = z.infer<typeof guardSessionScopeSchema>;

export function guardSessionScope(value: unknown): GuardSessionScope | null {
	const parsed = guardSessionScopeSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

/**
 * Older `local-operator` daemons predate the C4 work-scope routes and answer
 * 404 (or 405/501). Callers treat those as "feature absent" and hide all
 * work-session controls cleanly without raising an error state.
 */
export function isWorkScopeUnsupportedError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const status = (error as { status?: unknown }).status;
	return status === 404 || status === 405 || status === 501;
}

/** Whether Guard is currently active/sharing for this org (not stopped/declined/paused). */
export function isGuardOrgSharing(org: Pick<GuardOrg, "state">): boolean {
	return org.state === "sharing" || org.state === "sharing_pending";
}

/**
 * Whether a team is already bound to a DIFFERENT org. A team assigned to
 * another organization cannot be selected here until it is removed there first.
 */
export function isTeamAssignedToOtherOrg(
	team: GuardWorkTeam,
	tenantId: string,
): boolean {
	return (
		Boolean(team.assigned_tenant_id) && team.assigned_tenant_id !== tenantId
	);
}

/**
 * Whether a team checkbox in the Team Picker can be selected and sent in
 * `PUT /v1/desktop/guard/work-scope` for `tenantId`. Excludes teams requiring
 * reselection and teams assigned to another org (preventing live HTTP 409).
 */
export function canSelectWorkTeam(
	team: GuardWorkTeam,
	tenantId: string,
): boolean {
	return !team.needs_reselect && !isTeamAssignedToOtherOrg(team, tenantId);
}

/** Whether a standalone agent is already assigned to a different organization. */
export function isAgentAssignedToOtherOrg(
	agent: GuardWorkAgent,
	tenantId: string,
): boolean {
	return (
		Boolean(agent.assigned_tenant_id) && agent.assigned_tenant_id !== tenantId
	);
}

/** Whether a standalone agent checkbox can be selected for `tenantId`. */
export function canSelectWorkAgent(
	agent: GuardWorkAgent,
	tenantId: string,
): boolean {
	return !isAgentAssignedToOtherOrg(agent, tenantId);
}

/**
 * Selected standalone agents eligible for sharing under this org, in agent-list
 * order (excluding any agent assigned to another organization).
 */
export function selectedWorkAgents(scope: GuardWorkScope): GuardWorkAgent[] {
	const selected = new Set(scope.selected_agent_ids);
	return scope.agents.filter(
		(agent) =>
			selected.has(agent.id) && canSelectWorkAgent(agent, scope.tenant_id),
	);
}

/**
 * Effective teams eligible under `scope.team_scope_mode`:
 * - `"none"`: zero teams;
 * - `"all_org_teams"`: all selectable org teams;
 * - `"all_teams"`: all selectable org + local teams;
 * - `"selected"`: explicitly selected selectable teams.
 */
export function effectiveWorkTeams(scope: GuardWorkScope): GuardWorkTeam[] {
	if (scope.team_scope_mode === "none") return [];
	if (scope.team_scope_mode === "all_org_teams") {
		return scope.teams.filter(
			(team) =>
				team.source === "org" && canSelectWorkTeam(team, scope.tenant_id),
		);
	}
	if (scope.team_scope_mode === "all_teams") {
		return scope.teams.filter((team) =>
			canSelectWorkTeam(team, scope.tenant_id),
		);
	}
	return selectedWorkTeams(scope);
}

/** Whether any sharing scope (teams, standalone agents, or Chief of Staff) is active. */
export function hasAnyWorkScopeEnabled(scope: GuardWorkScope): boolean {
	const teamsActive =
		scope.team_scope_mode === "all_org_teams" ||
		scope.team_scope_mode === "all_teams" ||
		(scope.team_scope_mode === "selected" &&
			selectedWorkTeams(scope).length > 0);
	const agentsActive =
		scope.agent_scope_mode === "all" ||
		(scope.agent_scope_mode === "selected" &&
			selectedWorkAgents(scope).length > 0);
	return teamsActive || agentsActive || scope.include_chief_of_staff;
}

/**
 * Whether a C4 host responded 200 OK but work-session sharing is currently
 * unavailable (either `available === false` or the local checker is
 * unavailable on this device).
 */
export function isWorkScopeUnavailable(scope: GuardWorkScope): boolean {
	return !scope.available || scope.local_checker_status === "unavailable";
}

/**
 * Partition teams into the four C4 Addendum §4 picker sections. Every team
 * lands in exactly one section so none is duplicated or dropped.
 */
export type GuardWorkTeamGroups = {
	orgTeams: GuardWorkTeam[];
	localConfirmed: GuardWorkTeam[];
	needsReselect: GuardWorkTeam[];
	localUnassigned: GuardWorkTeam[];
};

export function partitionWorkScopeTeams(
	scope: GuardWorkScope,
): GuardWorkTeamGroups {
	const orgTeams: GuardWorkTeam[] = [];
	const localConfirmed: GuardWorkTeam[] = [];
	const needsReselect: GuardWorkTeam[] = [];
	const localUnassigned: GuardWorkTeam[] = [];

	for (const team of scope.teams) {
		if (team.needs_reselect) {
			needsReselect.push(team);
		} else if (team.source === "org") {
			orgTeams.push(team);
		} else if (team.assigned_tenant_id === scope.tenant_id) {
			localConfirmed.push(team);
		} else {
			localUnassigned.push(team);
		}
	}

	return { orgTeams, localConfirmed, needsReselect, localUnassigned };
}

/**
 * Selected work teams eligible for binding new work sessions, in team-list
 * order (falling back to unknown selected ids only when absent from `teams`).
 */
export function selectedWorkTeams(scope: GuardWorkScope): GuardWorkTeam[] {
	const selected = new Set(scope.selected_team_ids);
	return scope.teams.filter(
		(team) =>
			selected.has(team.id) &&
			!team.needs_reselect &&
			canSelectWorkTeam(team, scope.tenant_id),
	);
}

/** Count of teams in this scope that currently require reselection. */
export function needsReselectCount(scope: GuardWorkScope): number {
	return scope.teams.filter((team) => team.needs_reselect).length;
}

/**
 * An org with active Guard sharing, work-scope available, not paused, and at
 * least one eligible selected team can start a new work session.
 */
export type EligibleWorkOrg = {
	tenantId: string;
	orgName: string;
	teams: GuardWorkTeam[];
};

export function eligibleWorkOrgs(
	orgs: readonly GuardOrg[],
	scopesByTenant: ReadonlyMap<string, GuardWorkScope | null | undefined>,
): EligibleWorkOrg[] {
	const result: EligibleWorkOrg[] = [];
	for (const org of orgs) {
		if (!isGuardOrgSharing(org)) continue;
		const scope = scopesByTenant.get(org.tenant);
		if (!scope || isWorkScopeUnavailable(scope) || scope.paused) continue;
		const teams = effectiveWorkTeams(scope);
		if (teams.length === 0) continue;
		result.push({
			tenantId: org.tenant,
			orgName: org.org,
			teams,
		});
	}
	return result;
}

/**
 * Deliberate reports work while Guard is active/sharing — INCLUDING during Work
 * Pause — and are blocked only when Guard itself is stopped (or not sharing).
 */
export function canSendGuardReport(org: Pick<GuardOrg, "state">): boolean {
	return isGuardOrgSharing(org);
}

/**
 * Whether a session is read-only under Guard work-only rules. Finishing seals a
 * session permanently; reopened finished sessions stay read-only so users
 * continue in a fresh unshared session without mutating checked history.
 */
export function isGuardSessionReadOnly(
	session: GuardSessionScope | null | undefined,
): boolean {
	if (!session) return false;
	return (
		session.sealed ||
		session.share_state === "checking" ||
		session.share_state === "queued" ||
		session.share_state === "shared" ||
		session.share_state === "not_shared"
	);
}

/** Whether the session scope should keep polling for local check / upload completion. */
export function isGuardSessionInProgress(
	session: GuardSessionScope | null | undefined,
): boolean {
	if (!session) return false;
	return session.share_state === "checking" || session.share_state === "queued";
}
