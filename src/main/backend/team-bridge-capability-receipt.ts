import type { DesktopResponse } from "../../shared/desktop-contract";

const REMOVAL = "team_bridge_endpoint_member_removal";
const LEAVE = "team_bridge_leave_withdraws_agent";
const RELEASE_VERSION = /^(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}$/;

export const TEAM_BRIDGE_CAPABILITY_RECEIPT =
	"[desktop-team-bridge-capabilities]";

const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

function feature(features: Record<string, unknown>, key: string) {
	if (!Object.prototype.hasOwnProperty.call(features, key)) return "missing";
	return features[key] === 1 ? 1 : "unsupported";
}

/** Read only the two approved wire keys; even a malformed value is never printed. */
export function teamBridgeCapabilityReceipt(
	response: DesktopResponse,
	version: string,
): string | undefined {
	const { body, status } = response;
	if (
		status !== 200 ||
		!record(body) ||
		body.status !== 200 ||
		typeof body.message !== "string"
	)
		return;
	const result = body.result;
	if (
		!record(result) ||
		result.desktop_available !== true ||
		result.desktop_auth !== "bearer" ||
		result.desktop_contract !== 1 ||
		!record(result.features)
	)
		return;

	// Only a bounded numeric release version from the selected attachment may
	// attest a version. Do not trim, coerce or copy labels from /health or the body.
	const backendVersion = RELEASE_VERSION.test(version) ? version : "unknown";
	return JSON.stringify({
		backendVersion,
		[REMOVAL]: feature(result.features, REMOVAL),
		[LEAVE]: feature(result.features, LEAVE),
	});
}
