import { radientProxy } from "./proxy";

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
