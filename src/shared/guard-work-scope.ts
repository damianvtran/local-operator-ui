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
 * ZERO CONTENT PAYLOADS. Nothing here carries session content; deliberate report
 * sending carries ONLY the closed report kind enum. The one grant-shaped reply is
 * the purpose-limited agent-report offer (`guardWorkFalsePositive`), which can name
 * no scope and no content: its accept echoes two opaque host values.
 */

import { z } from "zod";
import { sanitizeOrgName } from "./guard-consent";
import type { GuardOrg } from "./guard-status";

export const GUARD_WORK_TEAM_SOURCES = ["org", "local"] as const;
export type GuardWorkTeamSource = (typeof GUARD_WORK_TEAM_SOURCES)[number];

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

export const guardWorkScopeSchema = z.object({
	tenant_id: z.string().min(1).max(160),
	available: z.boolean(),
	unavailable_reason: z.string().max(256).nullable().optional(),
	paused: z.boolean().default(false),
	policy_gen: z.number().int().nonnegative().default(0),
	selected_team_ids: z.array(z.string().min(1).max(160)).max(256).default([]),
	teams: z.array(guardWorkTeamSchema).max(512).default([]),
	local_checker_status: z
		.enum(GUARD_LOCAL_CHECKER_STATUSES)
		.default("unavailable"),
});
export type GuardWorkScope = z.infer<typeof guardWorkScopeSchema>;

export function guardWorkScope(value: unknown): GuardWorkScope | null {
	const parsed = guardWorkScopeSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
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

/* ------------------------------------------------------------------ */
/* Agent-reported mistaken blocks (`work_false_positive_v1` purpose)    */
/* ------------------------------------------------------------------ */

export const GUARD_WORK_FALSE_POSITIVE_STATES = [
	"unavailable",
	"off",
	// A grant the host started but could not confirm (lost reply, crash): neither
	// "on" nor "off", never sending, recoverable only by an explicit fresh `/offer`.
	"granting",
	"active",
	"withdrawal_pending",
] as const;
export type GuardWorkFalsePositiveState =
	(typeof GUARD_WORK_FALSE_POSITIVE_STATES)[number];

/**
 * The closed delivery vocabulary the HOST reports for the last agent report.
 * It mirrors the model-visible outcome set plus the specific local statuses only a
 * first-party member surface may show (`refused`, `expired`, `quota`).
 */
export const GUARD_WORK_FALSE_POSITIVE_DELIVERY_STATUSES = [
	"submitted",
	"already_submitted",
	"pending",
	"delivery_unknown",
	"refused",
	"expired",
	"quota",
	"failed",
] as const;
export type GuardWorkFalsePositiveDeliveryStatus =
	(typeof GUARD_WORK_FALSE_POSITIVE_DELIVERY_STATUSES)[number];

/**
 * Characters that must never reach the screen inside the server's verbatim
 * disclosure. The text is digest-bound English that the member is asked to read
 * as written, so it is NOT sanitised (a sanitiser would change what was hashed);
 * a disclosure carrying controls or bidi overrides is instead refused whole, which
 * fails the control closed. Newline (U+000A) and tab stay legal.
 */
const DISCLOSURE_FORBIDDEN =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point of this pattern.
	/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uE000]/u;

const boundedOpaque = (max: number) => z.string().min(1).max(max);

/**
 * The host's own grammars (core `server/models/desktop_guard.py`): a 32-hex offer id
 * and a `sha256:` + 64-hex digest. Mirrored so a skewed or hostile reply fails closed
 * to `null` instead of reaching an accept body; still ECHOED, never computed, here.
 */
export const GUARD_WORK_FALSE_POSITIVE_OFFER_ID = /^[a-f0-9]{32}$/;
export const GUARD_WORK_FALSE_POSITIVE_DIGEST = /^sha256:[a-f0-9]{64}$/;

export const guardWorkFalsePositiveDeliverySchema = z.object({
	status: z.enum(GUARD_WORK_FALSE_POSITIVE_DELIVERY_STATUSES),
	/** UTC reporting day as the host formatted it; shown verbatim, never reparsed into local time. */
	day: z.string().min(1).max(32),
	receipt_id: boundedOpaque(160).nullable().optional().default(null),
});
export type GuardWorkFalsePositiveDelivery = z.infer<
	typeof guardWorkFalsePositiveDeliverySchema
>;

/**
 * `GET|POST /v1/desktop/guard/work-false-positive[/offer|/accept|/withdraw]`.
 *
 * `paused` is REQUIRED (no default): a reply that omits it must not read as "not
 * paused". `offer_id` and `disclosure_digest` are opaque host values that the
 * accept request echoes unchanged; this app never hashes or compares them.
 */
export const guardWorkFalsePositiveSchema = z.object({
	tenant_id: z.string().min(1).max(160),
	state: z.enum(GUARD_WORK_FALSE_POSITIVE_STATES),
	paused: z.boolean(),
	offer_id: z
		.string()
		.regex(GUARD_WORK_FALSE_POSITIVE_OFFER_ID)
		.nullable()
		.optional()
		.default(null),
	disclosure_digest: z
		.string()
		.regex(GUARD_WORK_FALSE_POSITIVE_DIGEST)
		.nullable()
		.optional()
		.default(null),
	disclosure: z
		.string()
		.min(1)
		.max(4000)
		.refine((value) => !DISCLOSURE_FORBIDDEN.test(value))
		.nullable()
		.optional()
		.default(null),
	receipt_id: boundedOpaque(160).nullable().optional().default(null),
	delivery: guardWorkFalsePositiveDeliverySchema
		.nullable()
		.optional()
		.default(null),
});
export type GuardWorkFalsePositive = z.infer<
	typeof guardWorkFalsePositiveSchema
>;

/** Fail closed: anything malformed or skewed is `null`, never a partial claim. */
export function guardWorkFalsePositive(
	value: unknown,
): GuardWorkFalsePositive | null {
	const parsed = guardWorkFalsePositiveSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

/**
 * Whether this purpose may be sending (or may still send) reports right now, which
 * is the one condition under which "nothing is shared until Finish" copy and the
 * timing / no-recall limitation must be adjusted. Only the host saying `active` or
 * `withdrawal_pending` counts; `off`, `unavailable` and an unreadable answer never
 * claim it.
 */
export function guardWorkFalsePositiveMaySend(
	value: Pick<GuardWorkFalsePositive, "state"> | null | undefined,
): boolean {
	return value?.state === "active" || value?.state === "withdrawal_pending";
}

/**
 * Which limitation sentence (if any) belongs beside privacy / Pause / Stop / Finish.
 * `active`: the host says reports may be sending. `conditional`: the feature exists but
 * the host says anything else (off, granting, unavailable) or its state is unknown /
 * unreadable: unavailable can follow a revoked permission after earlier sends, so it
 * still gets the conditional sentence while the row itself stays generic. `none`: only
 * when the host does not advertise the feature at all.
 */
export type GuardWorkFalsePositiveLimitsMode =
	| "none"
	| "conditional"
	| "active";

export function guardWorkFalsePositiveLimitsMode(
	featureEnabled: boolean,
	value: Pick<GuardWorkFalsePositive, "state"> | null | undefined,
): GuardWorkFalsePositiveLimitsMode {
	if (!featureEnabled) return "none";
	if (!value) return "conditional";
	return guardWorkFalsePositiveMaySend(value) ? "active" : "conditional";
}

/** A fresh offer is usable only when it carries all three host values the accept echoes. */
export function guardWorkFalsePositiveOffer(
	value: GuardWorkFalsePositive | null | undefined,
): { offerId: string; disclosureDigest: string; disclosure: string } | null {
	// `granting` can also carry a new offer triple (explicit recovery); it is still a
	// fresh, unchecked choice that must be read and ticked again.
	if (!value || (value.state !== "off" && value.state !== "granting")) {
		return null;
	}
	if (!value.offer_id || !value.disclosure_digest || !value.disclosure) {
		return null;
	}
	return {
		offerId: value.offer_id,
		disclosureDigest: value.disclosure_digest,
		disclosure: value.disclosure,
	};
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
		const teams = selectedWorkTeams(scope);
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
