import atlassianOnDark from "./atlassian-on-dark.png";
import atlassianOnLight from "./atlassian-on-light.png";
import figmaOnDark from "./figma-on-dark.png";
import figmaOnLight from "./figma-on-light.png";
import githubOnDark from "./github-on-dark.png";
import githubOnLight from "./github-on-light.png";
import gitlabOnLight from "./gitlab-on-light.png";
import googleDeveloperKnowledgeOnLight from "./google-developer-knowledge-on-light.png";
import googleWorkspaceOnLight from "./google-workspace-on-light.png";
import hubspotOnLight from "./hubspot-on-light.png";
import linearOnDark from "./linear-on-dark.png";
import linearOnLight from "./linear-on-light.png";
import microsoft365OnLight from "./microsoft-365-on-light.png";
import minervaOnDark from "./minerva-on-dark.png";
import minervaOnLight from "./minerva-on-light.png";
import notionOnLight from "./notion-on-light.png";
import posthogOnDark from "./posthog-on-dark.png";
import posthogOnLight from "./posthog-on-light.png";
import sentryOnDark from "./sentry-on-dark.png";
import sentryOnLight from "./sentry-on-light.png";
import slackOnLight from "./slack-on-light.png";
import stripeOnLight from "./stripe-on-light.png";
import supabase from "./supabase.png";
import vercelOnDark from "./vercel-on-dark.png";
import vercelOnLight from "./vercel-on-light.png";

type Scheme = "light" | "dark";
const png = (light: string, dark = light) => ({ light, dark });

// Wire IDs are exact keys, never filenames or editable MCP names. Import each
// mark explicitly to keep the catalog independent of provider requests.
const marks = new Map([
	["atlassian", png(atlassianOnLight, atlassianOnDark)],
	["figma", png(figmaOnLight, figmaOnDark)],
	["github", png(githubOnLight, githubOnDark)],
	["gitlab", png(gitlabOnLight)],
	["google-developer-knowledge", png(googleDeveloperKnowledgeOnLight)],
	["google-workspace", png(googleWorkspaceOnLight)],
	["hubspot", png(hubspotOnLight)],
	["linear", png(linearOnLight, linearOnDark)],
	["microsoft-365", png(microsoft365OnLight)],
	["minerva", png(minervaOnLight, minervaOnDark)],
	["notion", png(notionOnLight)],
	["posthog", png(posthogOnLight, posthogOnDark)],
	["sentry", png(sentryOnLight, sentryOnDark)],
	["slack", png(slackOnLight)],
	["stripe", png(stripeOnLight)],
	["supabase", png(supabase)],
	["vercel", png(vercelOnLight, vercelOnDark)],
]);

export function hasPluginArtwork(id: string): boolean {
	return marks.has(id);
}

/** Choose the mark for the surface behind it, not the system color preference. */
export function pluginArtwork(id: string, scheme: Scheme) {
	return marks.get(id)?.[scheme];
}
