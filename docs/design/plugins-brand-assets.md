# Plugin provider artwork

This inventory covers the 17 provider IDs in the Desktop Plugins catalog. Checked
against first-party sources on 2026-12-10. A publicly downloadable mark is not
by itself permission to redistribute it. We bundle marks only where the owner's
public terms support using that artwork to identify the exact provider in this
third-party UI. The plugin name remains text; the image is decorative and does
not indicate a partnership, endorsement, or connection status.

## Renderer contract

`pluginLogoSrc(id, scheme?)` resolves only reviewed, exact catalog IDs. `scheme`
defaults to `light` and describes the background behind the image, not the OS
setting. Use the artwork at its original aspect ratio with clear space around
it. Do not tint, crop, stretch, add effects to, or combine it with another mark.
Figma and PostHog include their official transparent insets: keep them intact.
For Linear, leave space between the logomark and the neighboring label.

Imports are local PNGs, not URL templates, SVG, or runtime downloads. Vite can
emit a packaged image or inline it as `data:image/png`; both are covered by the
existing image CSP. Use the neutral icon on `undefined` (including every omitted
and unknown ID). Do not substitute an individual app mark for a suite, a vendor
corporate logo for an API, or a favicon for an unavailable mark.

## Source and usage decisions

| Catalog ID | First-party asset or identity source | Policy and decision |
| --- | --- | --- |
| `google-workspace` | [Workspace suite](https://workspace.google.com/); [Workspace developer product art](https://developers.google.com/workspace) | **Omitted.** Google's [Product icons](https://partnermarketinghub.withgoogle.com/brands/google/branding-guidelines/how-to-show-googles-brand/#product-icons) directs third parties to request permission. [Product compatibility guidance](https://partnermarketinghub.withgoogle.com/brands/google/use-cases/product-co-branding/#showing-product-compatibility) prefers plain text and limits product icons to cases where necessary. No approved standalone artwork for this whole suite was verified; Gmail, Drive, and the Google G don't represent the catalog ID. |
| `microsoft-365` | [Microsoft 365 suite](https://www.microsoft.com/en-us/microsoft-365); Microsoft 365 lockups and product icons identified in the [official brand guide](https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks) | **Omitted.** The guide's Dos and Don'ts section requires an express license for logos and product icons; the text-only reference guidance is not a graphical license. No Microsoft 365 license was verified. Do not substitute Copilot, Outlook, or the Microsoft corporate mark. |
| `slack` | [Slack Media Kit](https://slack.com/media-kit) → [official logo collection](https://salesforce.widencollective.com/c/yn6bxnam) | **Omitted.** [Slack Brand Terms](https://slack.com/terms-of-service/slack-brand), Trademarks → Logo use guidelines, says not to distribute or make available the logos, marks, or assets. No separate permission for bundling verified. |
| `linear` | [Linear Brand Guidelines](https://linear.app/brand) → [brand assets v3](https://static.linear.app/design-assets/Linear-Brand-Assets.zip?v=3) | **Bundled.** The Logo section explicitly allows the standalone logomark for tight layouts; Usage calls for separation and prohibits alteration or implied affiliation. Use the unmodified dark-ink original on light, and the unmodified white original on dark. |
| `github` | [GitHub Brand Toolkit, Logo](https://brand.github.com/foundations/logo) → [GitHub logo kit](https://brand.github.com/GitHub_Logos.zip) (Invertocat) | **Omitted.** The Legal section recommends a *permitted* logo for showing integration, but also requires express written permission for the marks/artwork. No separate permission covering this distribution was verified. The asset kit is not that permission. |
| `gitlab` | [GitLab Press Kit](https://about.gitlab.com/press/press-kit/), [RGB logomark PNG](https://about.gitlab.com/images/press/gitlab-logo-500-rgb.png) | **Omitted.** The [GitLab Trademark Guidelines](https://handbook.gitlab.com/handbook/marketing/brand-experience/trademark-guidelines/) (2024-07-03) prohibit logo use under the published guidelines except §3.1 (unmodified GitLab CE distribution) and specifically call out product/integration UIs. The text naming rules in §1 are separate. |
| `posthog` | [Official PostHog square logomarks](https://brand.posthog.com/logo), [gradient PNG](https://brand.posthog.com/logo/posthog-logomark-square.png), [white PNG](https://brand.posthog.com/logo/posthog-logomark-square-white.png) | **Bundled.** [Third-party usage and asset guidance](https://posthog.com/handbook/brand/assets#logo-and-brand-usage-for-third-parties) allows the unmodified logo as secondary branding and specifies a square mark for integrations, gradient on light and white on dark. This is the logomark, not mascot art. Keep its original square canvas and the [prescribed clear space](https://posthog.com/handbook/brand/visual-identity#logo); only resolution changed. |
| `hubspot` | [HubSpot Newsroom Media Kit](https://www.hubspot.com/newsroom), [official logo kit](https://www.hubspot.com/hubfs/WBZ%202025%20Rebrand/HubSpot%20Logo/HubSpot%20Logo%20Zip/HubSpot%20Logos_2025.zip) | **Omitted.** [HubSpot Trademark Usage Guidelines](https://legal.hubspot.com/tm-usage-guidelines) allow referential text but require express written permission for stylized logos, the sprocket, and product icons outside applicable agreements. No such permission verified. |
| `minerva` | [Minerva](https://www.gominerva.com/) and its [first-party MCP announcement](https://www.gominerva.com/post/october-2026-product-updates-screening-improvements-and-mcp) confirm the AML provider | **Omitted.** [Minerva Terms & Conditions](https://www.gominerva.com/legal/terms), Intellectual Property Ownership (v2026-07), grant no name/logo license for browsing; other rights depend on agreements. No public redistributable kit or permission verified. |
| `notion` | [Notion product identity](https://www.notion.com/product), [Notion MCP](https://www.notion.com/help/notion-mcp), and the [Notion media resources contact](https://www.notion.com/help/contact-notion-for-press-and-media-inquiries) | **Omitted.** The [Marketplace guidelines](https://www.notion.com/help/template-gallery-guidelines-and-terms#notion-brand-guidelines) require compliance with Notion's [brand](https://www.notion.so/notion/Notion-s-brand-usage-guidelines-How-to-use-Notion-s-brand-in-your-marketing-30a5510bc5644475a28844e427008bee) and [trademark](https://www.notion.so/Notion-Trademark-Usage-Guidelines-9826313c686a4f6e9d8a48347162714b) guidelines. The linked public page shells did not expose the usage text in the source check; no asset and permission covering this catalog were verified. |
| `atlassian` | [Atlassian Press Kit](https://www.atlassian.com/company/news/press-kit) and [official logo library](https://atlassian.design/resources/logo-library) | **Omitted.** The [Trademark Guidelines](https://www.atlassian.com/legal/trademark) distinguish necessary public identification from graphics used by authorized partners and vendors; written approval is required outside the specified logo uses. The text label identifies the provider, and no graphic permission applicable to this catalog was verified. Do not substitute Jira or Confluence. |
| `sentry` | [Sentry's official logo exporter](https://sentry.io/branding/) (Glyph option), also linked from [Media Resources](https://sentry.io/about/media-resources/#logo) | **Omitted.** The exporter identifies reporters and partners, not general third-party redistribution. [Service Terms](https://sentry.io/terms/) reserve rights not expressly granted. No applicable license for a bundled catalog glyph was verified. |
| `stripe` | [Stripe Newsroom Information and assets](https://stripe.com/newsroom/information), [official logo kit](https://assets.stripeassets.com/fzn2n1nzq965/7q0dJGs6fRS1LRmMpChoAF/87def4edfbb7fd5aef4ab9baf904b2db/Stripe_logo_kit.zip) | **Omitted.** [Marks Usage Terms](https://stripe.com/legal/marks) and [Services Agreement §5.3](https://stripe.com/legal/ssa#general-terms) describe non-transferable, scoped use by Stripe users. They do not establish license for this Desktop publisher to bundle the artwork for users' Stripe connections; no such license was verified. |
| `supabase` | [Supabase Brand Guidelines](https://supabase.com/brand) → [green transparent icon PNG](https://supabase.com/brand-assets/supabase-icon-green-transparent.png) | **Bundled.** Usage authorizes the logo to refer to Supabase and says not to change files or colors. The same icon is explicitly offered for light and dark; use the original file byte for byte. |
| `vercel` | [Vercel Geist Brand assets](https://vercel.com/geist/brands.md), [black symbol PNG](https://vercel.com/geist/brands/assets/vercel-symbol-black.png), [white symbol PNG](https://vercel.com/geist/brands/assets/vercel-symbol-white.png) | **Omitted.** Usage allows the specified descriptive/customer references, reserves other uses to written permission, and requires conspicuous attribution for permitted logo use. Neither applicable permission for bundling in this catalog nor an attribution placement was verified. |
| `figma` | [Figma trademark guidelines](https://www.figma.com/using-the-figma-brand/) → [logo kit](https://static.figma.com/uploads/4fbf4d754dbbc027ba1530205f8747cd97d532e5) and [Brand Book PDF](https://static.figma.com/uploads/6645755656177435f83e10b48d9947645b55a033) | **Bundled.** Using the Figma Marks permits truthful, non-misleading identification. The Brand Book permits the icon in tight spaces and specifically permits the mono outline on colored surfaces (full-color is black/white-background only). Use black on light and white on dark with the original inset; only resolution changed. |
| `google-developer-knowledge` | [Google Developer Knowledge MCP](https://developers.google.com/knowledge/mcp) | **Omitted.** No approved mark for this API was identified, and [Google's Referring to Google APIs guidance](https://partnermarketinghub.withgoogle.com/brands/google/use-cases/product-co-branding/#referring-to-google-apis) calls for plain text. [Google APIs Terms, §6](https://developers.google.com/terms/) limits brand features to authorized purposes. Do not substitute the Google G, Workspace, Cloud, or a Google for Developers mark. |

No files, source/output image digests, transformations, or image attributions
apply to the omitted IDs. The bundled marks remain the property of their
respective owners; the cited permission is limited to the stated identifying
use, not an open-source license for the artwork. No separate logo-attribution
line is specified by the applicable clauses for these four identifiers. Keep
this source record with the bundled artwork. Recheck both policy and artwork
before updating the files or reusing them in another surface.

## Image integrity

The Linear ZIP is pinned by `v=3` and SHA-256
`94e12fb9c93933e85e2e81cfeb535636ae535a82303fe9ee355e93cd35cc920a`.
The Figma logo ZIP is pinned by SHA-256
`79615c11b3a407d978753ce79359a7f1f765cd3332066a61f49ea637031298a0` and its
Brand Book PDF by `65a85491e9cda17b5ff81a1e1edd4fef1b3892a7bd36bfcb7e4c5b8148c1bc10`.
Direct first-party files are pinned by content digest below rather than by
assuming the public URL will never change.

PostHog and Figma were downsampled with ImageMagick 7.1.2-18 to fit a 72×72
bounding box, retaining aspect ratio, transparent canvas, and artwork colors.
No paths were edited; no image was traced, recolored, cropped, or composited.
Run `magick png:- -background none -filter Mitchell -resize '72x72>' -strip -define png:compression-level=9 PNG32:-`
with the verified PNG on stdin to reproduce the downsample. Linear and Supabase
explicitly instruct against file edits, so their originals are kept unchanged
and only scaled by the renderer.

| Bundled PNG | First-party original (ZIP member or direct URL above) | Size | Original SHA-256 | Bundled SHA-256 |
| --- | --- | --- | --- | --- |
| `figma-on-dark.png` | `Figma Brand Assets/Figma Icon (Mono-line)/Figma Icon (Mono-line white).png` | 58×72, 1,040 B | `32eddd8c7895de61989fb82187561c904d9e6ad99d38dc81befd8e98d0d1e21a` | `077227f1d9fef3bc15852bda134b5cf7545adbb6b6d89732f7b24fb588e343bf` |
| `figma-on-light.png` | `Figma Brand Assets/Figma Icon (Mono-line)/Figma Icon (Mono-line black).png` | 58×72, 890 B | `9dd7d75dd109797d61fc853925af02c2b0c6ea62f8a9b0046414d46d97a095e2` | `e46d9cf3a5fa1b45fc49c82d5bfdc5ab77b780871434081fececd2ac0163dedf` |
| `linear-on-dark.png` | `logo-light.png` | 400×400, 2,364 B | `2f026d66fd785721263785bb297194a50182e28e865e637a45eadf6e4e54e359` | Same (original) |
| `linear-on-light.png` | `logo-dark.png` | 400×400, 2,472 B | `1fb31df139bb786a3c5662bc53b3f82bd6804629fd7ea6002ec603bb6eafb113` | Same (original) |
| `posthog-on-dark.png` | `posthog-logomark-square-white.png` | 72×72, 1,577 B | `23256174f8b093a619f6bb109bf9546b9ec046f85e258bc3d9834ef3f1fa7a49` | `d258647cef262f857fdb90d7895715bf6d8c8878c97c72809b28e7290fbbc412` |
| `posthog-on-light.png` | `posthog-logomark-square.png` | 72×72, 2,050 B | `33a43032529f4f71c8190fa19d1a5ef7ecac1493d2ff520d666a3bbe8a87f47f` | `cc96c29cfe042d7d8bc360d5152f6109e173a913cbfc5dc486ed1518fc6ce3af` |
| `supabase.png` | `supabase-icon-green-transparent.png` | 436×449, 48,650 B | `8c424a771aad730f80e38b9b1d25b2164c8df73dd6544e992487a9018bf6ddf9` | Same (original) |

Total: seven transparent PNGs (59,043 bytes) for four providers; the other
13 IDs retain neutral icons.
