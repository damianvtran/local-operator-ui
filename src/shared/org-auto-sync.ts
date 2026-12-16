import { z } from "zod";

// A partial or coerced preference cannot stand in for a confirmed selection.
// Keep the main-process write boundary and renderer acknowledgments identical.
export const orgAutoSyncSchema = z
	.object({
		team: z.boolean(),
		agent: z.boolean(),
		skill: z.boolean(),
		subscribe: z.boolean(),
	})
	.strict();
export type OrgAutoSync = z.infer<typeof orgAutoSyncSchema>;

// A whole-selection write must compare against exactly what the user saw.
// Neither reads nor receipts include this precondition.
export const orgAutoSyncWriteSchema = orgAutoSyncSchema.extend({
	expected: orgAutoSyncSchema,
});
export type OrgAutoSyncWrite = z.infer<typeof orgAutoSyncWriteSchema>;

export function sameOrgAutoSync(a: OrgAutoSync, b: OrgAutoSync): boolean {
	return orgAutoSyncSchema.keyof().options.every((key) => a[key] === b[key]);
}
