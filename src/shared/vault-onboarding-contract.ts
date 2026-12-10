import { z } from "zod";

// Match Core's UUID/legacy identity grammar without changing the spelling on
// the wire: both account and Team comparisons are against the captured ID.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const vaultOnboardingTenantIdSchema = z.string().regex(uuid);
export const vaultOnboardingAccountIdSchema = z.union([
	z.string().regex(/^acc_[A-Za-z0-9_-]{1,64}$/),
	vaultOnboardingTenantIdSchema,
]);

const workspaceSchema = z
	.object({
		tenant_id: vaultOnboardingTenantIdSchema,
		name: z.string().refine((value) => value.trim().length > 0),
	})
	.strict();

const vaultOnboardingResultSchema = z
	.object({
		version: z.literal(1),
		account_id: vaultOnboardingAccountIdSchema,
		workspaces: z.array(workspaceSchema),
		tenant_id: vaultOnboardingTenantIdSchema.nullable(),
		state: z.enum([
			"select_workspace",
			"enroll_required",
			"device_confirmed_no_access",
			"access_approved",
			"paused",
			"unavailable",
		]),
		setup: z.enum([
			"available",
			"identity_binding_unavailable",
			"unsupported",
			"not_applicable",
		]),
	})
	.strict();

export type VaultOnboardingResult = z.infer<typeof vaultOnboardingResultSchema>;

/** A syntactically valid receipt cannot pick a Team for an ambiguous read. */
function vaultOnboardingMatchesRequest(
	result: VaultOnboardingResult,
	accountId: string,
	tenantId?: string,
): boolean {
	const { workspaces, state, setup } = result;
	if (result.account_id !== accountId) return false;
	if (
		new Set(workspaces.map((row) => row.tenant_id.toLowerCase())).size !==
		workspaces.length
	)
		return false;
	if (result.tenant_id === null) {
		return (
			tenantId === undefined &&
			setup === "not_applicable" &&
			((state === "select_workspace" && workspaces.length > 1) ||
				(state === "unavailable" && workspaces.length === 0))
		);
	}
	return (
		state !== "select_workspace" &&
		(tenantId === undefined
			? workspaces.length === 1
			: result.tenant_id === tenantId) &&
		workspaces.some((row) => row.tenant_id === result.tenant_id)
	);
}

export function parseVaultOnboardingResult(
	value: unknown,
	accountId: string,
	tenantId?: string,
): VaultOnboardingResult | null {
	const result = vaultOnboardingResultSchema.safeParse(value);
	return result.success &&
		vaultOnboardingMatchesRequest(result.data, accountId, tenantId)
		? result.data
		: null;
}
