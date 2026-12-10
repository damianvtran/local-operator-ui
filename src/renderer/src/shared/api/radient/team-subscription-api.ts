import { radientProxy } from "./proxy";

function confirmedEnabled(result: unknown): boolean {
	// Missing/malformed data is not an off preference or a durable write ack.
	const enabled = (result as { enabled?: unknown } | null)?.enabled;
	if (typeof enabled !== "boolean")
		throw new Error("Invalid team subscription response");
	return enabled;
}

export async function getOrgTeamSubscription(
	tenantId: string,
): Promise<boolean> {
	return confirmedEnabled(
		await radientProxy<unknown>({
			operation: "org_team_subscription.get",
			tenantId,
		}),
	);
}

export async function setOrgTeamSubscription(
	tenantId: string,
	enabled: boolean,
	requestId: string,
): Promise<boolean> {
	const confirmed = confirmedEnabled(
		await radientProxy<unknown>({
			operation: "org_team_subscription.set",
			tenantId,
			requestId,
			payload: { enabled },
		}),
	);
	if (confirmed !== enabled)
		throw new Error("Team subscription change was not acknowledged");
	return confirmed;
}
