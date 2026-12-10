import figmaOnDark from "./figma-on-dark.png";
import figmaOnLight from "./figma-on-light.png";
import linearOnDark from "./linear-on-dark.png";
import linearOnLight from "./linear-on-light.png";
import posthogOnDark from "./posthog-on-dark.png";
import posthogOnLight from "./posthog-on-light.png";
import supabase from "./supabase.png";

type LogoScheme = "light" | "dark";
type PluginLogo = string | Readonly<Partial<Record<LogoScheme, string>>>;

// Only reviewed provider IDs have artwork (docs/design/plugins-brand-assets.md).
// The catalog ID is wire data, never a filename; omissions stay neutral.
const logos: ReadonlyMap<string, PluginLogo> = new Map<string, PluginLogo>([
	["figma", { light: figmaOnLight, dark: figmaOnDark }],
	["linear", { light: linearOnLight, dark: linearOnDark }],
	["posthog", { light: posthogOnLight, dark: posthogOnDark }],
	["supabase", supabase],
]);

/** Choose the mark for the surface behind it, not the system color preference. */
export function pluginLogoSrc(
	id: string,
	scheme: LogoScheme = "light",
): string | undefined {
	const logo = logos.get(id);
	if (typeof logo === "string") return logo;
	return scheme === "dark" ? logo?.dark : logo?.light;
}
