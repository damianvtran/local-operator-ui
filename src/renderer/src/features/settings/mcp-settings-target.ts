import { parseMcpIntent } from "@features/chat/pickers/mcp-command";

export type McpTarget =
	| { kind: "matched"; name: string; unresolved: string | null }
	| { kind: "miss"; asked: string }
	| null;

/** Resolve a saved `?mcp=` argument against the loaded configuration, not the provider directory. */
export function resolveMcpServerTarget(
	raw: string | undefined,
	names: readonly string[],
): McpTarget {
	const asked = raw?.trim();
	if (!asked) return null;
	const intent = parseMcpIntent(asked, names);
	return intent.kind === "auth"
		? { kind: "matched", name: intent.name, unresolved: null }
		: { kind: "miss", asked };
}
