import figmaOnDark from "./figma-on-dark.png";
import figmaOnLight from "./figma-on-light.png";
import linearOnDark from "./linear-on-dark.png";
import linearOnLight from "./linear-on-light.png";
import minervaOnDark from "./minerva-on-dark.png";
import minervaOnLight from "./minerva-on-light.png";
import posthogOnDark from "./posthog-on-dark.png";
import posthogOnLight from "./posthog-on-light.png";
import supabase from "./supabase.png";

type Scheme = "light" | "dark";
const png = (light: string, dark = light) => ({
	kind: "image" as const,
	light,
	dark,
});
const monogram = (text: string) => ({ kind: "monogram" as const, text });
type Artwork = ReturnType<typeof png> | ReturnType<typeof monogram>;

// Catalog IDs are wire data, never filenames or configurable MCP names. Use
// plain app typography, not replicas, where no bundled logo has been cleared
// for this use. See docs/design/plugins-brand-assets.md for each decision.
const marks: ReadonlyMap<string, Artwork> = new Map<string, Artwork>([
	["atlassian", monogram("AT")],
	["figma", png(figmaOnLight, figmaOnDark)],
	["github", monogram("GH")],
	["gitlab", monogram("GL")],
	["google-developer-knowledge", monogram("DK")],
	["google-workspace", monogram("GW")],
	["hubspot", monogram("HS")],
	["linear", png(linearOnLight, linearOnDark)],
	["microsoft-365", monogram("365")],
	["minerva", png(minervaOnLight, minervaOnDark)],
	["notion", monogram("NT")],
	["posthog", png(posthogOnLight, posthogOnDark)],
	["sentry", monogram("SE")],
	["slack", monogram("SL")],
	["stripe", monogram("ST")],
	["supabase", png(supabase)],
	["vercel", monogram("VC")],
]);

export function hasPluginArtwork(id: string): boolean {
	return marks.has(id);
}

/** Choose the mark for the surface behind it, not the system color preference. */
export function pluginArtwork(id: string, scheme: Scheme) {
	const mark = marks.get(id);
	return mark?.kind === "image" ? { kind: mark.kind, src: mark[scheme] } : mark;
}
