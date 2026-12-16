import {
	type OrgAutoSync,
	orgAutoSyncSchema,
} from "../../../../../shared/org-auto-sync";
import { radientProxy, radientProxyData } from "./proxy";

export type { OrgAutoSync };

export async function getOrgAutoSync(
	accountId: string,
	tenantId: string,
): Promise<OrgAutoSync> {
	return orgAutoSyncSchema.parse(
		await radientProxyData<unknown>({
			operation: "org_auto_sync.get",
			accountId,
			tenantId,
		}),
	);
}

export async function setOrgAutoSync(
	accountId: string,
	tenantId: string,
	payload: OrgAutoSync,
	requestId: string,
): Promise<OrgAutoSync> {
	const confirmed = orgAutoSyncSchema.parse(
		await radientProxyData<unknown>({
			operation: "org_auto_sync.set",
			accountId,
			tenantId,
			requestId,
			payload,
		}),
	);
	// Even a one-checkbox change submits the full selection. Don't acknowledge
	// a reply that silently changed a different kind in the same operation.
	if (
		confirmed.team !== payload.team ||
		confirmed.agent !== payload.agent ||
		confirmed.skill !== payload.skill
	)
		throw new Error("Auto-sync change was not acknowledged");
	return confirmed;
}

function confirmedEnabled(result: unknown): boolean {
	// Missing/malformed data is not an off preference or a durable write ack.
	const enabled = (result as { enabled?: unknown } | null)?.enabled;
	if (typeof enabled !== "boolean")
		throw new Error("Invalid team subscription response");
	return enabled;
}

// The account is an expectation, not a credential selector: Core refuses if
// the credential it resolves now no longer matches the displayed identity.
export async function getOrgTeamSubscription(
	accountId: string,
	tenantId: string,
): Promise<boolean> {
	return confirmedEnabled(
		await radientProxy<unknown>({
			operation: "org_team_subscription.get",
			accountId,
			tenantId,
		}),
	);
}

export async function setOrgTeamSubscription(
	accountId: string,
	tenantId: string,
	enabled: boolean,
	requestId: string,
): Promise<boolean> {
	const confirmed = confirmedEnabled(
		await radientProxy<unknown>({
			operation: "org_team_subscription.set",
			accountId,
			tenantId,
			requestId,
			payload: { enabled },
		}),
	);
	if (confirmed !== enabled)
		throw new Error("Team subscription change was not acknowledged");
	return confirmed;
}
