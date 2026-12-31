/**
 * Hub lifecycle and version-history operations through the closed Radient
 * proxy (`op: "radient.request"`).
 *
 * Every mutation carries a stable `request_id`; permanent delete additionally
 * requires `confirmed: true`, matching the proxy's own DELETE contract. Archive
 * and restore are recoverable state changes and never send `confirmed`.
 *
 * Family ops are built from one naming table so a rename on either side of the
 * three-way contract (this file's op names, `proxy.ts`'s `RadientOperation`
 * union and `desktop-contract.ts`'s request enum) is a compile/test failure
 * rather than a runtime 422.
 */

import { type RadientOperation, radientProxyEnvelope } from "./proxy";
import type { RadientApiResponse } from "./types";

export type HubFamily = "agent" | "team" | "skill";

/** Public hub or one organization tenant. */
export type HubLifecycleScope =
	| { visibility: "public" }
	| { visibility: "org"; tenantId: string };

export type HubRevisionSummary = {
	content_revision: number;
	/** Strong ETag of that revision. */
	revision: string;
	operation: string;
	actor_account_id?: string;
	version?: string;
	created_at: string;
	current: boolean;
};

export type HubRevisionsResult = {
	family: HubFamily;
	item_id: string;
	content_revision: number;
	revision: string;
	max_retained_revisions?: number;
	revisions: HubRevisionSummary[];
	archived_at?: string;
	archived_by?: string;
	sync_contract?: Record<string, unknown>;
};

export type HubRollbackResult = {
	content_revision: number;
	revision: string;
	rolled_back_to: number;
	sync_contract?: Record<string, unknown>;
};

type Action = "revisions" | "rollback" | "archive" | "restore" | "delete";

const FAMILY_PLURAL: Record<HubFamily, "agents" | "teams" | "skills"> = {
	agent: "agents",
	team: "teams",
	skill: "skills",
};

/** The closed operation name for one family, scope and action. */
export const hubLifecycleOperation = (
	family: HubFamily,
	scope: HubLifecycleScope,
	action: Action,
): RadientOperation => {
	const collection = FAMILY_PLURAL[family];
	return (
		scope.visibility === "org"
			? `org_${collection}.${action}`
			: `${collection}.${action}`
	) as RadientOperation;
};

function controlFor(
	family: HubFamily,
	scope: HubLifecycleScope,
	itemId: string,
) {
	return {
		...(family === "agent" ? { agentId: itemId } : {}),
		...(family === "team" ? { teamId: itemId } : {}),
		...(family === "skill" ? { skillId: itemId } : {}),
		...(scope.visibility === "org" ? { tenantId: scope.tenantId } : {}),
	};
}

const newRequestId = () => crypto.randomUUID();

export async function listHubRevisions(
	family: HubFamily,
	scope: HubLifecycleScope,
	itemId: string,
): Promise<RadientApiResponse<HubRevisionsResult>> {
	return radientProxyEnvelope<HubRevisionsResult>({
		operation: hubLifecycleOperation(family, scope, "revisions"),
		...controlFor(family, scope, itemId),
	});
}

export async function rollbackHubItem(
	family: HubFamily,
	scope: HubLifecycleScope,
	itemId: string,
	input: { contentRevision: number; ifMatch: string },
): Promise<RadientApiResponse<HubRollbackResult>> {
	return radientProxyEnvelope<HubRollbackResult>({
		operation: hubLifecycleOperation(family, scope, "rollback"),
		...controlFor(family, scope, itemId),
		payload: {
			content_revision: input.contentRevision,
			if_match: input.ifMatch,
		},
		requestId: newRequestId(),
	});
}

export async function archiveHubItem(
	family: HubFamily,
	scope: HubLifecycleScope,
	itemId: string,
	ifMatch?: string,
): Promise<RadientApiResponse<unknown>> {
	return radientProxyEnvelope<unknown>({
		operation: hubLifecycleOperation(family, scope, "archive"),
		...controlFor(family, scope, itemId),
		payload: ifMatch ? { if_match: ifMatch } : {},
		requestId: newRequestId(),
	});
}

export async function restoreHubItem(
	family: HubFamily,
	scope: HubLifecycleScope,
	itemId: string,
	ifMatch?: string,
): Promise<RadientApiResponse<unknown>> {
	return radientProxyEnvelope<unknown>({
		operation: hubLifecycleOperation(family, scope, "restore"),
		...controlFor(family, scope, itemId),
		payload: ifMatch ? { if_match: ifMatch } : {},
		requestId: newRequestId(),
	});
}

/**
 * Permanent delete: only valid after archive (server answers 409
 * `archive_required` otherwise) and always carries `confirmed: true`.
 */
export async function deleteHubItem(
	family: HubFamily,
	scope: HubLifecycleScope,
	itemId: string,
): Promise<RadientApiResponse<unknown>> {
	return radientProxyEnvelope<unknown>({
		operation: hubLifecycleOperation(family, scope, "delete"),
		...controlFor(family, scope, itemId),
		requestId: newRequestId(),
		confirmed: true,
	});
}
