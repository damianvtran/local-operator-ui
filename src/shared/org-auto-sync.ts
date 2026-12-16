import { z } from "zod";

// A partial or coerced preference cannot stand in for a confirmed selection.
// Keep the main-process write boundary and renderer acknowledgments identical.
export const orgAutoSyncSchema = z
	.object({ team: z.boolean(), agent: z.boolean(), skill: z.boolean() })
	.strict();
export type OrgAutoSync = z.infer<typeof orgAutoSyncSchema>;
