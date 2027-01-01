/**
 * Radient access through the backend's narrow proxy.
 *
 * Every account, credits, usage, agent-catalogue and comment call goes through
 * `POST /v1/desktop/radient` on the desktop control plane. The backend resolves
 * and refreshes the Radient credential from its AuthStore; the renderer never
 * holds an access token, a refresh token, or a keytar entry, and there is no
 * token getter or exchange proxy to misuse.
 *
 * The proxy returns the upstream JSON envelope with secrets stripped
 * (`{msg, result}`, the `RadientApiResponse` shape the old direct clients
 * returned). `radientProxyEnvelope` hands that back untouched for callers
 * that read `.result` themselves; `radientProxy` unwraps `result`.
 */

import { desktopResult } from "@shared/api/local-operator/desktop-api";
import type { RadientApiResponse } from "./types";

export type RadientOperation =
	| "account"
	| "prices"
	| "credits"
	| "usage"
	| "provision"
	| "application.create"
	| "agents.list"
	| "agents.get"
	| "agents.create"
	| "agents.update"
	| "agents.delete"
	| "agents.revisions"
	| "agents.rollback"
	| "agents.archive"
	| "agents.restore"
	/* Lifecycle + history for the hub families (design: hub history/archive).
	 * Public teams/skills also gain authenticated list ops so archived rows
	 * can be read through the stored credential; their active listings remain
	 * the existing anonymous public read. */
	| "teams.list"
	| "teams.revisions"
	| "teams.rollback"
	| "teams.archive"
	| "teams.restore"
	| "teams.delete"
	| "skills.list"
	| "skills.revisions"
	| "skills.rollback"
	| "skills.archive"
	| "skills.restore"
	| "skills.delete"
	| "agents.like"
	| "agents.unlike"
	| "agents.liked"
	| "agents.like_count"
	| "agents.favourite"
	| "agents.unfavourite"
	| "agents.favourited"
	| "agents.favourite_count"
	| "agents.download_count"
	/*
	 * The viewer's own like/favourite state for a whole page of agents, in one
	 * call. `agents.liked` and `agents.favourited` answer the same question for
	 * one agent each, which is why a twelve-card hub page used to fire
	 * twenty-four of them; this op exists so the page asks once. It is additive,
	 * and a backend that predates it answers 404 - the hub treats that as "no
	 * viewer state" rather than as a failure (see `use-agent-statuses-query`).
	 */
	| "agents.statuses"
	| "comments.list"
	| "comments.create"
	| "comments.update"
	| "comments.delete"
	| "account.agents"
	/*
	 * The organization operations (design §4.7/§8.4): the org selector's own
	 * membership list, the org workspace's agent list, and the two team reads.
	 * They are ADDITIVE in the same way `agents.statuses` is — an older backend
	 * refuses an unknown operation at the `Literal` it validates against, so a
	 * renderer newer than its backend loses the org surface rather than
	 * mis-serving it — and each spends the account's stored bearer on the BACKEND
	 * side, exactly like every op above: the renderer still never holds one.
	 *
	 * The names are a three-way contract with `desktop_radient.py`'s
	 * `RadientRequest` Literal and its `endpoint()` mapping (local-operator PR G,
	 * merged); a rename on either side is a cross-repository break.
	 */
	| "memberships.list"
	| "org_agents.list"
	| "org_team.get"
	| "org_teams.list"
	| "org_team_subscription.get"
	| "org_team_subscription.set"
	| "org_auto_sync.get"
	| "org_auto_sync.set"
	| "org_skills.list"
	| "org_skill.get"
	| "org_agents.revisions"
	| "org_agents.rollback"
	| "org_agents.archive"
	| "org_agents.restore"
	| "org_agents.delete"
	| "org_teams.revisions"
	| "org_teams.rollback"
	| "org_teams.archive"
	| "org_teams.restore"
	| "org_teams.delete"
	| "org_skills.revisions"
	| "org_skills.rollback"
	| "org_skills.archive"
	| "org_skills.restore"
	| "org_skills.delete"
	/*
	 * The verification-email resend the quota notice offers on an unverified
	 * Radient account (core PR2). It maps to the upstream's JWT-only
	 * `POST /auth/signup/resend` and takes no payload beyond its required
	 * `request_id`; its own refusal codes are `signup_resend_rate_limited`
	 * (429) and `signup_resend_nothing_to_resend` (409), and an older backend
	 * answers the op itself with a masked 422. A three-way contract with
	 * `desktop_radient.py`'s Literal and `desktop-contract.ts`'s request
	 * schema, like every op above.
	 */
	| "signup.resend"
	/*
	 * The Radient Team free trial (teams-trial design §3, local-operator PR
	 * #3386): the eligibility read, the one start call (names the home org and
	 * records the Terms acceptance; `source: "lop"` is pinned by the backend),
	 * and the trial-state read behind the Team Bridge paused state. Additive like
	 * the ops above: an older backend answers with a masked 422, which
	 * `team-trial-api.ts` reads as "no trial offered".
	 */
	| "team_trial.eligibility"
	| "team_trial.start"
	| "team_trial.status";

export type RadientProxyArgs = {
	operation: RadientOperation;
	tenantId?: string;
	accountId?: string;
	agentId?: string;
	commentId?: string;
	/**
	 * The published TEAM document an `org_team.get` pull names (design §4.5): a
	 * hub id, not a local registry row's id, because the pull addresses the
	 * document that was published.
	 */
	teamId?: string;
	/** Published skill identity, never the local alias or a filesystem path. */
	skillId?: string;
	query?: Record<string, string | number>;
	payload?: Record<string, unknown>;
	/** Mutations need a stable request id, reused across retries. */
	requestId?: string;
	/** DELETE operations require explicit confirmation. */
	confirmed?: boolean;
};

type ProxyEnvelope<T> = RadientApiResponse<T>;

function control(args: RadientProxyArgs) {
	return {
		operation: args.operation,
		...(args.tenantId ? { tenant_id: args.tenantId } : {}),
		...(args.accountId ? { account_id: args.accountId } : {}),
		...(args.agentId ? { agent_id: args.agentId } : {}),
		...(args.commentId ? { comment_id: args.commentId } : {}),
		...(args.teamId ? { team_id: args.teamId } : {}),
		...(args.skillId ? { skill_id: args.skillId } : {}),
		...(args.query ? { query: args.query } : {}),
		...(args.payload ? { payload: args.payload } : {}),
		...(args.requestId ? { request_id: args.requestId } : {}),
		...(args.confirmed ? { confirmed: true } : {}),
	};
}

/** Local preferences return data directly. Don't unwrap a stray nested
 * `result` as an acknowledgment of a device preference write. */
export async function radientProxyData<T>(args: RadientProxyArgs): Promise<T> {
	const response = await desktopResult<{ data: T }>({
		op: "radient.request",
		control: control(args),
	});
	return response.data;
}

/** Full upstream envelope, for callers that keep the `{msg, result}` shape. */
export function radientProxyEnvelope<T>(
	args: RadientProxyArgs,
): Promise<ProxyEnvelope<T>> {
	return radientProxyData<ProxyEnvelope<T>>(args);
}

/**
 * Run one closed Radient operation through the backend proxy and return the
 * upstream `result`. A 409 means no Radient credential is stored: sign in
 * through the provider grid (backend auth operations), not through a
 * renderer-held OIDC flow.
 */
export async function radientProxy<T>(args: RadientProxyArgs): Promise<T> {
	const envelope = await radientProxyEnvelope<T>(args);
	if (envelope && typeof envelope === "object" && "result" in envelope) {
		return envelope.result as T;
	}
	return envelope as unknown as T;
}
