import type { DesktopPlugin } from "../../../../shared/desktop-control-contract";

// #5051 authorizes this exact English owner-intent grammar. Translate the UI,
// not this editable protocol phrase, and never send it on the owner's behalf.
export const MICROSOFT_SETUP_DRAFT = "Set up Outlook for me";

export type PluginAction =
	| { kind: "install" }
	| { kind: "settings"; credential: "oauth" | "token"; server: string }
	| { kind: "microsoft" };

/** Installation is configuration only. Never infer credentials from the row. */
export function pluginAction(
	plugin: DesktopPlugin,
	microsoftSetupAvailable: boolean,
): PluginAction | null {
	switch (plugin.setup_action) {
		case "oauth":
		case "token":
			if (!plugin.installed) return { kind: "install" };
			return plugin.server_name
				? {
						kind: "settings",
						credential: plugin.setup_action,
						server: plugin.server_name,
					}
				: null;
		case "native_microsoft":
			return microsoftSetupAvailable ? { kind: "microsoft" } : null;
		default:
			// Provider-setup rows are documentation, and Google cannot offer public
			// sign-in before verification. Neither belongs on the install route.
			return null;
	}
}

/** A catalogue link is documentation, not an auth or app-protocol redirect. */
export function pluginDocsUrl(value: string | null): string | null {
	if (!value) return null;
	try {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password
			? url.href
			: null;
	} catch {
		return null;
	}
}
