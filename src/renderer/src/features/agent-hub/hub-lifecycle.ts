/**
 * Hub lifecycle authority and refusal classification.
 *
 * One pure helper owns the role rules so no surface compares role strings ad
 * hoc (the same reason `org-access.ts` exists for entitlement). The rules
 * mirror the server's own authorization matrix:
 *
 * - public scope: rollback/archive/restore/delete belong to the item's owner;
 * - organization scope: archive/restore/delete need admin or owner; rollback
 *   needs admin or owner for agents and teams, and member or above for skills.
 *
 * Lifecycle state is part of the rule: permanent delete and restore are only
 * offered on an archived row, archive only on an active one, and rollback is
 * unavailable while archived (the server refuses it with `item_archived`).
 */

import type {
	HubFamily,
	HubLifecycleScope,
} from "@shared/api/radient/hub-lifecycle-api";

/** Query prefix holding every family's revision lists. */
export const HUB_REVISIONS_KEY = ["hub-revisions"] as const;

/** One item's revision-list cache key (scope distinguishes public vs tenant). */
export const hubRevisionCacheKey = (
	family: HubFamily,
	scope: HubLifecycleScope,
	itemId: string,
) =>
	[
		...HUB_REVISIONS_KEY,
		family,
		scope.visibility,
		scope.visibility === "org" ? scope.tenantId : null,
		itemId,
	] as const;

/**
 * Cache prefixes a lifecycle write invalidates: the family's detail queries,
 * BOTH its public and organization list prefixes (active and archived views
 * live under these prefixes), and its revision lists.
 */
export const hubLifecycleInvalidationPrefixes = (
	family: HubFamily,
): readonly (readonly unknown[])[] => {
	const common: (readonly unknown[])[] = [HUB_REVISIONS_KEY];
	if (family === "agent") {
		return [...common, ["agent-details"], ["public-agents"], ["org-agents"]];
	}
	if (family === "team") {
		return [...common, ["public-teams"], ["org-teams"]];
	}
	return [...common, ["hub-skills"], ["hub-skill"]];
};

export type HubLifecycleAuthorityInput = {
	family: HubFamily;
	visibility: "public" | "org";
	/** Organization membership role; ignored for the public scope. */
	role?: string | null;
	/** Whether the viewer owns this public item (`item.account_id` match). */
	isOwner?: boolean;
	/** Whether the row is currently archived. */
	archived?: boolean;
};

export type HubLifecycleAuthority = {
	canArchive: boolean;
	canRestore: boolean;
	canDeletePermanently: boolean;
	canRollback: boolean;
	/** History rides the rollback authority; no rollback means no history action. */
	canViewHistory: boolean;
};

export const isOrgAdminRole = (role: string | null | undefined): boolean =>
	role === "owner" || role === "admin";

export const isOrgMemberOrAbove = (role: string | null | undefined): boolean =>
	isOrgAdminRole(role) || role === "member";

export const hubLifecycleAuthority = ({
	family,
	visibility,
	role,
	isOwner,
	archived = false,
}: HubLifecycleAuthorityInput): HubLifecycleAuthority => {
	const isOrg = visibility === "org";
	const mutateAuthority = isOrg ? isOrgAdminRole(role) : isOwner === true;
	const rollbackAuthority = isOrg
		? family === "skill"
			? isOrgMemberOrAbove(role)
			: isOrgAdminRole(role)
		: isOwner === true;
	const canRollback = rollbackAuthority && !archived;
	return {
		canArchive: mutateAuthority && !archived,
		canRestore: mutateAuthority && archived,
		canDeletePermanently: mutateAuthority && archived,
		canRollback,
		canViewHistory: canRollback,
	};
};

/** The lifecycle scope for one public/org surface. */
export const publicLifecycleScope = (): HubLifecycleScope => ({
	visibility: "public",
});

export const orgLifecycleScope = (tenantId: string): HubLifecycleScope => ({
	visibility: "org",
	tenantId,
});

export type HubLifecycleRefusalKind =
	| "archive_required"
	| "item_archived"
	| "already_current_revision"
	| "revision_not_found"
	| "precondition_required"
	| "remote_revision_changed"
	| "unsupported_precondition"
	| "not_owner"
	| "insufficient_role"
	| "not_a_member"
	| "revision_bundle_unavailable"
	| "unsupported"
	| null;

const KNOWN_CODES: Record<string, HubLifecycleRefusalKind> = {
	archive_required: "archive_required",
	item_archived: "item_archived",
	already_current_revision: "already_current_revision",
	revision_not_found: "revision_not_found",
	precondition_required: "precondition_required",
	"remote-revision-changed": "remote_revision_changed",
	"unsupported-precondition": "unsupported_precondition",
	not_owner: "not_owner",
	insufficient_role: "insufficient_role",
	not_a_member: "not_a_member",
	revision_bundle_unavailable: "revision_bundle_unavailable",
};

const UNSUPPORTED_OP_HINT =
	/operation|literal|unknown|unsupported|validation|invalid/i;

/**
 * Classify a failed lifecycle call into a copy key, or null when it is an
 * ordinary failure the shared backend diagnosis should describe.
 *
 * An older local-operator answers an unknown relay operation with a 4xx:
 * either an unknown-operation code, a missing/method-rejected route whose
 * message names the operation, or the desktop bridge's 422 flattened
 * validation detail ("The request has invalid fields."). Those render as
 * "this backend is too old for history/archive". A 422 whose message carries
 * no validation/invalid hint is not assumed to be that case, because newer
 * backends can reject a malformed request the same way. A real item-not-found
 * carries its own family code and is not caught here.
 */
export const hubLifecycleRefusal = (
	error: unknown,
): HubLifecycleRefusalKind => {
	if (!error || typeof error !== "object") return null;
	const candidate = error as {
		code?: unknown;
		status?: unknown;
		message?: unknown;
	};
	const code = typeof candidate.code === "string" ? candidate.code : "";
	if (code in KNOWN_CODES) return KNOWN_CODES[code] ?? null;
	const status = typeof candidate.status === "number" ? candidate.status : null;
	const message =
		typeof candidate.message === "string" ? candidate.message : "";
	if (
		(status === 400 || status === 404 || status === 405 || status === 422) &&
		UNSUPPORTED_OP_HINT.test(message)
	)
		return "unsupported";
	if (
		code === "invalid_operation" ||
		code === "unknown_operation" ||
		code === "unsupported_operation"
	)
		return "unsupported";
	return null;
};
