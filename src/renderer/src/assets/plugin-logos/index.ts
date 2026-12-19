import airtableOnDark from "./airtable-on-dark.png";
import airtableOnLight from "./airtable-on-light.png";
import amplitudeOnLight from "./amplitude-on-light.png";
import asanaOnLight from "./asana-on-light.png";
import atlassianOnDark from "./atlassian-on-dark.png";
import atlassianOnLight from "./atlassian-on-light.png";
import boxOnLight from "./box-on-light.png";
import canvaOnLight from "./canva-on-light.png";
import clickupOnLight from "./clickup-on-light.png";
import cloudflareOnLight from "./cloudflare-on-light.png";
import databricksOnLight from "./databricks-on-light.png";
import datadogOnDark from "./datadog-on-dark.png";
import datadogOnLight from "./datadog-on-light.png";
import docusignOnLight from "./docusign-on-light.png";
import dropboxOnLight from "./dropbox-on-light.png";
import figmaOnDark from "./figma-on-dark.png";
import figmaOnLight from "./figma-on-light.png";
import firefliesOnLight from "./fireflies-on-light.png";
import githubOnDark from "./github-on-dark.png";
import githubOnLight from "./github-on-light.png";
import gitlabOnLight from "./gitlab-on-light.png";
import googleDeveloperKnowledgeOnLight from "./google-developer-knowledge-on-light.png";
import googleWorkspaceOnLight from "./google-workspace-on-light.png";
import grafanaCloudOnLight from "./grafana-cloud-on-light.png";
import granolaOnDark from "./granola-on-dark.png";
import granolaOnLight from "./granola-on-light.png";
import hubspotOnLight from "./hubspot-on-light.png";
import intercomOnDark from "./intercom-on-dark.png";
import intercomOnLight from "./intercom-on-light.png";
import linearOnDark from "./linear-on-dark.png";
import linearOnLight from "./linear-on-light.png";
import microsoft365OnLight from "./microsoft-365-on-light.png";
import minervaOnDark from "./minerva-on-dark.png";
import minervaOnLight from "./minerva-on-light.png";
import miroOnLight from "./miro-on-light.png";
import mondayOnLight from "./monday-on-light.png";
import netlifyOnDark from "./netlify-on-dark.png";
import netlifyOnLight from "./netlify-on-light.png";
import notionOnLight from "./notion-on-light.png";
import pagerdutyOnLight from "./pagerduty-on-light.png";
import paypalOnLight from "./paypal-on-light.png";
import pergamonOnDark from "./pergamon-on-dark.png";
import pergamonOnLight from "./pergamon-on-light.png";
import plaidOnDark from "./plaid-on-dark.png";
import plaidOnLight from "./plaid-on-light.png";
import posthogOnDark from "./posthog-on-dark.png";
import posthogOnLight from "./posthog-on-light.png";
import salesforceOnLight from "./salesforce-on-light.png";
import sentryOnDark from "./sentry-on-dark.png";
import sentryOnLight from "./sentry-on-light.png";
import shopifyOnLight from "./shopify-on-light.png";
import slackOnLight from "./slack-on-light.png";
import snowflakeOnLight from "./snowflake-on-light.png";
import squareOnDark from "./square-on-dark.png";
import squareOnLight from "./square-on-light.png";
import stripeOnLight from "./stripe-on-light.png";
import supabase from "./supabase.png";
import trelloOnLight from "./trello-on-light.png";
import vercelOnDark from "./vercel-on-dark.png";
import vercelOnLight from "./vercel-on-light.png";
import webflowOnLight from "./webflow-on-light.png";
import wixOnDark from "./wix-on-dark.png";
import wixOnLight from "./wix-on-light.png";
import zapierOnLight from "./zapier-on-light.png";
import zoomOnLight from "./zoom-on-light.png";

type Scheme = "light" | "dark";
// A shared light file remains the legacy dark fallback, but it is not a dedicated
// dark asset. Keep that distinction as metadata rather than inferring it from pixels.
const png = (light: string, dark?: string) => ({
	light,
	dark: dark ?? light,
	hasDedicatedDark: dark !== undefined,
});

// Wire IDs are exact keys, never filenames or editable MCP names. Import each
// mark explicitly to keep the catalog independent of provider requests.
const marks = new Map([
	["airtable", png(airtableOnLight, airtableOnDark)],
	["amplitude", png(amplitudeOnLight)],
	["asana", png(asanaOnLight)],
	["atlassian", png(atlassianOnLight, atlassianOnDark)],
	["box", png(boxOnLight)],
	["canva", png(canvaOnLight)],
	["clickup", png(clickupOnLight)],
	["cloudflare", png(cloudflareOnLight)],
	["databricks", png(databricksOnLight)],
	["datadog", png(datadogOnLight, datadogOnDark)],
	["docusign", png(docusignOnLight)],
	["dropbox", png(dropboxOnLight)],
	["figma", png(figmaOnLight, figmaOnDark)],
	["fireflies", png(firefliesOnLight)],
	["github", png(githubOnLight, githubOnDark)],
	["gitlab", png(gitlabOnLight)],
	["google-developer-knowledge", png(googleDeveloperKnowledgeOnLight)],
	["google-workspace", png(googleWorkspaceOnLight)],
	["grafana-cloud", png(grafanaCloudOnLight)],
	["granola", png(granolaOnLight, granolaOnDark)],
	["hubspot", png(hubspotOnLight)],
	["intercom", png(intercomOnLight, intercomOnDark)],
	["linear", png(linearOnLight, linearOnDark)],
	["microsoft-365", png(microsoft365OnLight)],
	["minerva", png(minervaOnLight, minervaOnDark)],
	["miro", png(miroOnLight)],
	["monday", png(mondayOnLight)],
	["netlify", png(netlifyOnLight, netlifyOnDark)],
	["notion", png(notionOnLight)],
	["pagerduty", png(pagerdutyOnLight)],
	["paypal", png(paypalOnLight)],
	["pergamon", png(pergamonOnLight, pergamonOnDark)],
	["plaid", png(plaidOnLight, plaidOnDark)],
	["posthog", png(posthogOnLight, posthogOnDark)],
	["salesforce", png(salesforceOnLight)],
	["sentry", png(sentryOnLight, sentryOnDark)],
	["shopify", png(shopifyOnLight)],
	["slack", png(slackOnLight)],
	["snowflake", png(snowflakeOnLight)],
	["square", png(squareOnLight, squareOnDark)],
	["stripe", png(stripeOnLight)],
	["supabase", png(supabase)],
	["trello", png(trelloOnLight)],
	["vercel", png(vercelOnLight, vercelOnDark)],
	["webflow", png(webflowOnLight)],
	["wix", png(wixOnLight, wixOnDark)],
	["zapier", png(zapierOnLight)],
	["zoom", png(zoomOnLight)],
]);

export function hasPluginArtwork(id: string): boolean {
	return marks.has(id);
}

/** Choose the mark for the surface behind it, not the system color preference. */
export function pluginArtwork(id: string, scheme: Scheme) {
	return marks.get(id)?.[scheme];
}

/**
 * Return an asset dedicated to this scheme, without the legacy shared-light fallback.
 * Existing pluginArtwork callers keep their behavior; new surfaces opt into this API.
 */
export function dedicatedPluginArtwork(id: string, scheme: Scheme) {
	const mark = marks.get(id);
	if (!mark) return undefined;
	if (scheme === "light") return mark.light;
	return mark.hasDedicatedDark ? mark.dark : undefined;
}
