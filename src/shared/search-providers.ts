import { z } from "zod";

/** Only the engine chooses a service URL or a stored key to remove. */
export const searchProviderId = z.enum([
	"serpapi",
	"tavily",
	"brave",
	"exa",
	"parallel",
	"perplexity",
	"keenable",
]);
export type SearchProviderId = z.infer<typeof searchProviderId>;

export const searchProviderControl = z.discriminatedUnion("action", [
	z.object({ action: z.literal("login"), provider: searchProviderId }).strict(),
	z
		.object({
			action: z.enum(["logout", "remove_key"]),
			provider: searchProviderId,
			confirmed: z.literal(true),
		})
		.strict(),
	z
		.object({
			action: z.enum(["status", "cancel"]),
			operation_id: z.string().regex(/^[a-f0-9]{32}$/),
		})
		.strict(),
]);
export type SearchProviderControl = z.infer<typeof searchProviderControl>;
