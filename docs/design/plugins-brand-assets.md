# Plugin provider artwork

This inventory covers the 48 provider IDs in the Desktop Plugins catalog. At
operator direction, the catalog uses original, publicly retrievable provider
artwork to identify the named integrations instead of text abbreviations. The
marks are decorative: plugin names stay text, and the artwork does not signal
partnership, endorsement, authorization, or connection status. This is a
provenance record, not a claim that the marks are openly licensed.

## Renderer contract

`pluginArtwork(id, scheme)` resolves only exact catalog IDs. `scheme` is the
painted theme behind the tile (including a custom theme), not the OS setting.
Every mark uses the same 24px slot. Render PNGs at their original aspect ratio
and keep their clear space. Do not tint, stretch, add effects to, or combine
one mark with another. A new `<id>-on-light.png` is reused in both schemes
unless the provider publishes a distinct `<id>-on-dark.png` variant. Keep the
existing Figma and PostHog insets and Linear label spacing.

Imports are local PNGs, not URL templates, SVG, or runtime downloads. Vite can
emit a packaged image or inline it as `data:image/png`; both are covered by the
existing image CSP. Unknown discovery IDs retain neutral category glyphs.
Neither an MCP server's name nor its URL is an artwork lookup key: configured
rows (including imports, customs and exact-name matches) and their credential
dialogs never receive discovery marks or provider docs. All keeps curated
catalog tiles visible after installation; Installed retains its existing
redundant status suppression. Use suite artwork rather than a single app from
that suite. For an API with no distinct public mark, identify the publisher
with its documented artwork and keep the API name explicit.

## Source and usage decisions

| Catalog ID | First-party source | Artwork used |
| --- | --- | --- |
| `airtable` | [Airtable homepage](https://www.airtable.com/) header inline `<svg viewBox="0 0 200 170">` (`style="shape-rendering:geometricPrecision"`) | Standalone monochrome Airtable isometric mark without wordmark: original dark ink `#181D26` on light and white `#FFFFFF` on dark. |
| `amplitude` | [Amplitude Docs](https://amplitude.com/docs) → [first-party brand favicon PNG](https://amplitude.com/docs/images/brand/favicon.png) | Signature Amplitude blue circular badge with white wave-A mark in both schemes. |
| `asana` | [Asana homepage](https://asana.com/) header inline `<svg aria-labelledby="asana-logo-title">` → `path.styles_logo-link__asana-icon__*` | Standalone three-dot coral mark (`#F06A6A`) without wordmark, reused in both schemes. |
| `atlassian` | [Atlassian-published `@atlaskit/logo` 23.4.0](https://registry.npmjs.org/@atlaskit/logo/-/logo-23.4.0.tgz) | Standalone Atlassian icon and exact per-appearance brand blues from the package, not Jira or Confluence. |
| `box` | [Box Developer Portal](https://developer.box.com/) → [sidebar brand SVG](https://mintlify.s3.us-west-1.amazonaws.com/box/images/sidebar/box.svg) | Official `#0061D5` rounded square with white `box` mark in both schemes. |
| `canva` | [Canva homepage](https://www.canva.com/) → [first-party site icon PNG](https://static.canva.com/domain-assets/canva/static/images/android-192x192-2.png) | Full-color teal-to-violet gradient circle with white script C on transparent canvas in both schemes. |
| `clickup` | [ClickUp Brand Guidelines](https://clickup.com/brand) → [v4 gradient logomark SVG](https://clickup.com/assets/brand/v4/Logomark-gradient.svg) | Standalone ClickUp gradient logomark in both schemes, without wordmark. |
| `cloudflare` | [Cloudflare homepage](https://www.cloudflare.com/) → [standalone cloud SVG](https://www.cloudflare.com/logo.svg) | Official orange-gold Cloudflare cloud without wordmark, reused in both schemes. |
| `databricks` | [Databricks Press Kit](https://www.databricks.com/company/newsroom/press-kit) → [standalone icon SVG](https://www.databricks.com/sites/default/files/2024-10/Databricks-Logo-Icon.svg?v=1730232694) | Standalone `#FF3621` stacked diamonds mark in both schemes, without wordmark. |
| `datadog` | [Datadog Newsroom](https://www.datadoghq.com/newsroom/press-releases/) → [official Logo Assets ZIP](https://corp.dd-static.net/zip/Logo_Assets.zip) | Standalone Bits icon SVGs from the press kit: purple RGB (`dd_icon_rgb.svg`) on light and white (`dd_icon_white.svg`) on dark for dark-canvas legibility. |
| `docusign` | [DocuSign Brand Site](https://brand.docusign.com/) → [first-party webClip icon PNG](https://cdn.prod.website-files.com/67d160f23e7ffa1df49339fc/67f630081f892ee61553e31f_webClip%20(1).png) | Official 2024 violet and coral overlapping D mark on transparent canvas in both schemes. |
| `dropbox` | [Dropbox homepage](https://www.dropbox.com/) → [nav icon SVG](https://fjord.dropboxstatic.com/warp/conversion/dropbox/warp/icons/Dropbox-logo-nav.svg?id=d587e174-e284-42e8-a18c-85c0d8e57e9e) | The four unchanged `#0061FE` diamond paths from Dropbox’s nav icon on a transparent canvas without the white container tile, reused in both schemes. |
| `figma` | [Figma logo kit](https://static.figma.com/uploads/4fbf4d754dbbc027ba1530205f8747cd97d532e5) and [Brand Book](https://static.figma.com/uploads/6645755656177435f83e10b48d9947645b55a033) | Existing mono-line icon: black on light and white on dark, with the source inset. |
| `fireflies` | [Fireflies.ai homepage](https://fireflies.ai/) → [first-party icon PNG](https://fireflies.ai/icon.png) | Standalone magenta-to-violet gradient F mark on transparent canvas in both schemes (excess transparent margin trimmed to fit 88×88 on 96×96). |
| `github` | [GitHub Brand Toolkit](https://brand.github.com/foundations/logo) and [GitHub logo kit](https://brand.github.com/GitHub_Logos.zip) | Invertocat artwork without a wordmark: original black on light and white on dark. |
| `gitlab` | [GitLab Press Kit](https://about.gitlab.com/press/press-kit/) and [RGB logomark SVG](https://about.gitlab.com/images/press/gitlab-logo-500-rgb.svg) | Full-color tanuki in both schemes, without a backing plate. |
| `google-developer-knowledge` | [Exact Google-published Antigravity Marketplace listing](https://antigravity.google/docs/marketplace/#plugin-official-google-developer-knowledge) and its [Google for Developers chevrons](https://www.gstatic.com/images/branding/productlogos/google_developers/v8/192px.svg) | The artwork Google uses for this exact integration, not a dedicated API logo. Reused in both schemes. |
| `google-workspace` | [Google Workspace homepage](https://workspace.google.com/) links the [standard gradient G site icon](https://www.gstatic.com/images/branding/googleg_gradient/1x/googleg_gradient_standard_20dp.png); we use [Google’s matching higher-resolution PNG](https://www.gstatic.com/images/branding/googleg_gradient/2x/googleg_gradient_standard_48dp.png) | The compact publisher identity used by the Workspace site, not a bespoke suite logo or a Gmail/Drive substitution. The suite wordmark is about 24×3px in this slot. Reused in both schemes. |
| `grafana-cloud` | Official [Grafana repository](https://github.com/grafana/grafana) → [standalone Grafana icon SVG](https://raw.githubusercontent.com/grafana/grafana/main/public/img/grafana_icon.svg) | Official orange-gold Grafana swirl mark without wordmark, reused in both schemes. |
| `granola` | [Granola homepage](https://www.granola.ai/) header inline `<svg viewBox="0 0 5017 1350">` spiral subpath | Standalone Granola spiral mark without wordmark: original `#1E1E1E` on light and `#FFFFFF` on dark, trimmed and centered at 88×88 on 96×96. |
| `hubspot` | [HubSpot Company News](https://www.hubspot.com/company-news), `.blog-nav-logo-sprocket` → [standalone sprocket SVG](https://www.hubspot.com/hubfs/Media%20Assets/Blog/Navigation/sprocket.svg) | Original orange standalone sprocket in both schemes. The media kit’s full wordmark is not the source of this mark. |
| `intercom` | [Intercom Sign-in](https://app.intercom.com/admins/sign_in) inline `<svg viewBox="0 0 37 36">` | Standalone Intercom chat-bubble mark without wordmark: original black on light and `#FFFFFF` on dark. |
| `linear` | [Linear Brand Guidelines](https://linear.app/brand) and [brand assets v3](https://static.linear.app/design-assets/Linear-Brand-Assets.zip?v=3) | Existing standalone logomark: dark ink on light and white on dark. |
| `microsoft-365` | [Pinned archive of Microsoft’s 2022 rebrand page](https://web.archive.org/web/20221016005450/https://www.microsoft365.com/): `svg#image-2` before `h1#hero-header` (“Office is becoming Microsoft 365”) | Original gradient Microsoft 365 suite loop in both schemes, not the Copilot mark or corporate Microsoft squares. |
| `minerva` | [Minerva](https://www.gominerva.com/) and its [MCP announcement](https://www.gominerva.com/post/october-2026-product-updates-screening-improvements-and-mcp); first-party SVG exports containing the [white wing](https://www.gominerva.com/_next/static/media/logo-mark-light.0l5bhiuudme_-.svg) and [dark-purple wing](https://www.gominerva.com/_next/static/media/logo-mark.2j2xu8jguhfqk.svg) | The operator-requested wing only, unchanged: dark purple on light and white on dark. |
| `miro` | [Miro homepage](https://miro.com/) `link[rel="icon"]` → [first-party icon PNG](https://framerusercontent.com/images/6FBG66PBxjV2QFaDfIdUi5mi9A.png) | Official yellow rounded-square Miro M icon on transparent canvas, reused in both schemes. |
| `monday` | [monday.com homepage](https://monday.com/) → [standalone symbol SVG](https://dapulse-res.cloudinary.com/image/upload/remote_mondaycom_static/img/monday-logo-2.svg) | Original `#FB275D` / `#FFCC00` / `#00CA72` three-shape mark without its white container `<rect>`, reused in both schemes. |
| `netlify` | [Netlify homepage](https://www.netlify.com/) → [first-party adaptive icon SVG](https://www.netlify.com/favicon/v2/icon.svg) | Standalone Netlify spark using the SVG’s own light (`#131619`) and dark (`@media (prefers-color-scheme: dark)` → `#FFFFFF`) fills. |
| `notion` | [Notion product page](https://www.notion.com/product) and [Notion Block Sticker SVG](https://www.notion.com/front-static/shared/logos/block-sticker.svg) | The first-party site asset depicts the same standalone N cube as the masthead. Its original black and white artwork works in both schemes. |
| `pagerduty` | [PagerDuty homepage](https://www.pagerduty.com/) → [first-party icon SVG](https://www.pagerduty.com/favicon/prod/icon.svg) | Official `#04AC38` green tile with white P monogram, reused in both schemes. |
| `paypal` | [PayPal Newsroom Media Resources](https://newsroom.paypal-corp.com/media-resources) → [2024 Monogram ZIP](https://newsroom.paypal-corp.com/download/PayPal-Monogram-Logo-2024.zip) | Official 2024 full-color double-P monogram (`PayPal-Monogram-FullColor-RGB.png`) on transparent canvas in both schemes. |
| `pergamon` | [Pergamon](https://www.pergamonhq.com/) and its [MCP documentation](https://docs.pergamonhq.com/mcp); first-party PNG marks from `@pergamon/brand` (`pergamon-icon-transparent.png` and `pergamon-icon-dark.png`) | Standalone winged-lion mark on transparent canvas: dark navy and orange (`pergamon-icon-transparent.png`) on light, light blue and orange (`pergamon-icon-dark.png`) on dark. |
| `plaid` | [Plaid homepage](https://plaid.com/) → [first-party pinned-tab SVG](https://plaid.com/assets/img/favicons/safari-pinned-tab.svg) | Standalone Plaid woven grid mark without wordmark: original black on light and `#FFFFFF` on dark. |
| `posthog` | [PostHog square logomarks](https://brand.posthog.com/logo): [gradient PNG](https://brand.posthog.com/logo/posthog-logomark-square.png) and [white PNG](https://brand.posthog.com/logo/posthog-logomark-square-white.png) | Existing square integration logomark: gradient on light and white on dark, not the mascot. |
| `salesforce` | [Salesforce Newsroom](https://www.salesforce.com/news/) → [first-party cloud SVG](https://www.salesforce.com/news/wp-content/uploads/sites/3/2026/07/salesforce-favicon.svg) | Standalone `#00A1E0` Salesforce cloud without wordmark, reused in both schemes. |
| `sentry` | [Sentry’s official logo exporter](https://sentry.io/branding/), `div[data-logo-tool][data-glyph]` and the [exporter script](https://sentry.io/_astro/logo-tool.astro_astro_type_script_index_0_lang.DRps0VwO.js?dpl=dpl_7FKjrkBMQiu5vVNszfeZ8KnUhoVd) | Glyph / Transparent / Fit, no added clear space, using the exporter’s dark ink on light and white on dark. |
| `shopify` | [Shopify Brand Assets](https://www.shopify.com/brand-assets) → [official brand ZIP](https://shopify-assets.shopifycdn.com/static/brand-assets/shopify-brand-assets.zip) | Official standalone green shopping bag glyph (`02-glyph/svg/glyph-color.svg`) in both schemes, without wordmark. |
| `slack` | [Slack Media Kit](https://slack.com/media-kit) and [Slack homepage](https://slack.com/) → [standalone logo SVG](https://a.slack-edge.com/1f40066/marketing/img/nav/logo.svg) | Multicolor hash in both schemes; no wordmark or Salesforce lockup. |
| `snowflake` | [Snowflake Newsroom](https://www.snowflake.com/en/news/press-releases/) → [standalone bug SVG](https://www.snowflake.com/content/dam/snowflake-site/general/icons/navigation/nav-icon_snowflake-bug.svg) | Official `#29B5E8` cyan snowflake mark without wordmark, reused in both schemes. |
| `square` | [Square Press Logo Kit](https://squareup.com/us/en/press/logo) → [official Square Logo ZIP](https://assets.ctfassets.net/2d5q1td6cyxq/3xNJXOyxBSmmJ1lUafqHGJ/0d3bcea3bf9426dbf9a54f424e3d1fab/Square_Logo.zip) | Standalone Square 2025 jewel (501.43×501.43 viewport of the official black and white lockup SVGs): black on light and white on dark. |
| `stripe` | [Stripe homepage](https://stripe.com/) → [first-party compact brand SVG](https://images.stripeassets.com/fzn2n1nzq965/1hgcBNd12BfT9VLgbId7By/01d91920114b124fb4cf6d448f9f06eb/favicon.svg) | The homepage calls this shape the parallelogram logo; use its original white symbol and blurple plate in both schemes. The link is the site icon, not a substitute from a third-party favicon service or a constructed S. |
| `supabase` | [Supabase Brand Guidelines](https://supabase.com/brand) and [transparent green icon](https://supabase.com/brand-assets/supabase-icon-green-transparent.png) | Existing `supabase.png`, unchanged and reused in both schemes. |
| `trello` | [Atlassian-published `@atlaskit/logo` 23.4.0](https://registry.npmjs.org/@atlaskit/logo/-/logo-23.4.0.tgz) (`artifacts/logo-components/trello/icon.js`) | Official Atlassian Trello icon (`#1558BC` rounded tile with white columns), reused in both schemes per `@atlaskit/logo`’s `brand` appearance map. |
| `vercel` | [Vercel Geist Brand Assets](https://vercel.com/geist/brands.md): [black SVG](https://vercel.com/geist/brands/assets/vercel-symbol-black.svg) and [white SVG](https://vercel.com/geist/brands/assets/vercel-symbol-white.svg) | Standalone Vercel triangle, black on light and white on dark. |
| `webflow` | [Webflow homepage](https://webflow.com/) → [official blue mark SVG](https://dhygzobemt712.cloudfront.net/Mark/Mark_Logo_Blue.svg) | Standalone `#146EF5` blue W mark without wordmark, reused in both schemes. |
| `wix` | [Wix Design Assets](https://www.wix.com/about/design-assets) → [official logo ZIP](https://9ab0d111-ec70-4f4c-900e-a9399b76d84c.usrfiles.com/archives/9ab0d1_a1c94e33202642618be2265c769c77b9.zip) | Official Wix SVG wordmarks from the press kit: black ink (`Wix logoW.svg`, for white/light backgrounds) on light and white ink (`Wix logoB.svg`, for black/dark backgrounds) on dark. |
| `zapier` | [Zapier CDN](https://cdn.zapier.com/zapier/images/logos/zapier-logomark.png) (matching [Zapier Brand Guidelines](https://brand.zapier.com/) App Icon) | Official `#FF4F00` rounded-square logomark with white `zapier`, transparent rounded corners, reused in both schemes. |
| `zoom` | [Zoom Download & Sign-in](https://zoom.us/download) → [first-party 180×180 site icon PNG](https://st1.zoom.us/zoom-180x180.png) | Official blue circular `zm` icon on transparent canvas, reused in both schemes. |

Artwork remains the property of its respective owners. Keep the provenance
record with the assets and do not imply permission for reuse on other surfaces.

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
and only scaled by the renderer. The two Minerva source SVGs were rasterized
into sanitized 54×80 RGBA PNGs, preserving the original wing path, aspect
ratio, transparent silhouette and fills (white `#FFFFFF`, dark purple
`#180E33`). Neither output includes a wordmark or any SVG in the renderer.

| Bundled PNG | First-party original (ZIP member or direct URL above) | Size | Original SHA-256 | Bundled SHA-256 |
| --- | --- | --- | --- | --- |
| `figma-on-dark.png` | `Figma Brand Assets/Figma Icon (Mono-line)/Figma Icon (Mono-line white).png` | 58×72, 1,040 B | `32eddd8c7895de61989fb82187561c904d9e6ad99d38dc81befd8e98d0d1e21a` | `077227f1d9fef3bc15852bda134b5cf7545adbb6b6d89732f7b24fb588e343bf` |
| `figma-on-light.png` | `Figma Brand Assets/Figma Icon (Mono-line)/Figma Icon (Mono-line black).png` | 58×72, 890 B | `9dd7d75dd109797d61fc853925af02c2b0c6ea62f8a9b0046414d46d97a095e2` | `e46d9cf3a5fa1b45fc49c82d5bfdc5ab77b780871434081fececd2ac0163dedf` |
| `linear-on-dark.png` | `logo-light.png` | 400×400, 2,364 B | `2f026d66fd785721263785bb297194a50182e28e865e637a45eadf6e4e54e359` | Same (original) |
| `linear-on-light.png` | `logo-dark.png` | 400×400, 2,472 B | `1fb31df139bb786a3c5662bc53b3f82bd6804629fd7ea6002ec603bb6eafb113` | Same (original) |
| `minerva-on-dark.png` | `logo-mark-light.0l5bhiuudme_-.svg` | 54×80, 1,569 B | `e23dd52124ee39aaf4205ce1562be1786d76084ccba0d9be94b47ce843ab9ef5` | `77435ede481d59b8fa7a69d268c52e5d6492eb51b24df6dee0271fbb9ff23610` |
| `minerva-on-light.png` | `logo-mark.2j2xu8jguhfqk.svg` | 54×80, 2,445 B | `03afc04a70238741aae81cbc4f57ee44e1809d197922d23b771c00cfb237684d` | `e943cc2914d96deff697ddc2f04f60d8c781c97f9798a6a2e96c0b67687d5151` |
| `posthog-on-dark.png` | `posthog-logomark-square-white.png` | 72×72, 1,577 B | `23256174f8b093a619f6bb109bf9546b9ec046f85e258bc3d9834ef3f1fa7a49` | `d258647cef262f857fdb90d7895715bf6d8c8878c97c72809b28e7290fbbc412` |
| `posthog-on-light.png` | `posthog-logomark-square.png` | 72×72, 2,050 B | `33a43032529f4f71c8190fa19d1a5ef7ecac1493d2ff520d666a3bbe8a87f47f` | `cc96c29cfe042d7d8bc360d5152f6109e173a913cbfc5dc486ed1518fc6ce3af` |
| `supabase.png` | `supabase-icon-green-transparent.png` | 436×449, 48,650 B | `8c424a771aad730f80e38b9b1d25b2164c8df73dd6544e992487a9018bf6ddf9` | Same (original) |

### Added artwork

First-party sources checked 2026-12-10. The GitHub ZIP SHA-256 is
`05273b4e3255e68c82fabe1343c42fc4f8233c38f67a785422959f6d2c47bbcf`.
The Atlassian tarball SHA-256 is
`e05c203bc6b223fbabc6fd320d3104ac2f543c617e27e4fff815c9358853e5f5`.
Its `package/dist/esm/legacy-logos/atlassian/icon.js` is pinned by
`a99e181c19b544f5077e605365bbda8c2f6fc881106475c08adbebad6b44c247`;
`package/dist/esm/legacy-logos/get-colors-from-appearance.js` is pinned by
`840c92daf5cdb34ef67aa7acd4858db1f913727c0d64fb2fc57809ca129df431`.
The SVG wrappers use those exact path and fill values (`#1868DB` on light,
`#357DE8` on dark), without executing package code.

Sentry’s glyph path SHA-256 is
`1ebdf925782dc59eb8f725ee77ccfe6810ada4cea331fc00767de819692c037f`.
The exporter script SHA-256 is
`913149bb0b9fe40fd5475d1af0a555b6239ea4cfaea26881d5a99f30f068d264`.
It supplies the fitted viewBox and ink (`#181225` on light; `#FFFFFF` on dark)
for the unchanged path in the two export-equivalent SVG wrappers. Microsoft’s
inline SVG only needed the usual HTML-to-SVG attribute and element case
normalization; the canonical SVG input SHA-256 is
`411f9a2b6bab777076dfad9deab0708bbec517c5ec3480c8ce7c724da30197b1`.

The new vector inputs were inspected as offline XML and rasterized with
rsvg-convert 2.62.3 to at most 96px on the long edge, preserving the artwork’s
shape and aspect. ImageMagick 7.1.2-18 re-encoded them as metadata-free 8-bit
RGBA. GitLab alone was first rasterized at 760×760, trimmed of excess
transparent margin, then fit within 88×88 on a centered 96×96 transparent
canvas. Google Workspace’s 96×96 PNG is unchanged from Google. Stripe’s plate
is part of the supplied artwork; no renderer background was added.

| Bundled PNG | Exact source or extraction (linked above) | Size | Source SHA-256 | Bundled SHA-256 |
| --- | --- | --- | --- | --- |
| `atlassian-on-dark.png` | Atlassian package icon and dark `appearance=brand` fill, render SVG | 96×96, 1,560 B | `f29158daf78e340cc4acbe0b9bf56ead24a5960ca3a665a40cf17bf02509a72d` | `b139b2f214cf560773fd0920c59d4b842c404a0fcb19576951aa60fa1228c7dd` |
| `atlassian-on-light.png` | Atlassian package icon and light `appearance=brand` fill, render SVG | 96×96, 1,578 B | `a24f1f9a10b6ee234733e5c6b6b81485feb185d0936b46470c0c26e9fd21a914` | `9abd6dede27f475997db110fa357fa9bc444b73e739952122bcaafaff4b133e3` |
| `github-on-dark.png` | `GitHub Logos/SVG/GitHub_Invertocat_White.svg` | 96×95, 2,458 B | `ccd84c89b1056345608fc3489357f8acc7397e49a3cdc2d418b6c8016911d47b` | `b82167b6d694c759824f39cd010ff71b6fddb63221a7f697a766f5c3258dc129` |
| `github-on-light.png` | `GitHub Logos/SVG/GitHub_Invertocat_Black.svg` | 96×95, 2,057 B | `693d7abe6f899646cc2e96856723b45e95f71885a54910b2749f6decdf7e1ee1` | `4657a3a4e607cc49bc9d59e529f8c8929e6d264324653f352a7b8379b8af290e` |
| `gitlab-on-light.png` | `gitlab-logo-500-rgb.svg` | 96×96, 4,132 B | `d8522f9bb83b35bcf0ab6e7fc25a312c26120028af308bec1dd9d20e15c1a615` | `573b8373f8f7c27cdaead51021fba53ea33c0085328d716c5debd384b9257bcc` |
| `google-developer-knowledge-on-light.png` | Listing `#plugin-official-google-developer-knowledge` → `img[data-plugin-logo][data-logo-src]` → `google_developers/v8/192px.svg` | 96×96, 2,604 B | `faa3af73731f1166cda932f0ab8051bf76ff7acb83d62ecc1b0627d3dc7fdc9b` | `f9783301910ebf0591470e7563d6b80b58eb5c6b831bab9bf618ce72218d23ec` |
| `google-workspace-on-light.png` | `2x/googleg_gradient_standard_48dp.png` | 96×96, 5,648 B | `a234b6a61296ad61eb5dae6279f861930c08906d6a31aa0d9087527fba22290f` | `a234b6a61296ad61eb5dae6279f861930c08906d6a31aa0d9087527fba22290f` |
| `hubspot-on-light.png` | `Blog/Navigation/sprocket.svg` | 93×96, 2,654 B | `4ba0147cc1b2b3533f1b6555da306efee422b25db28f76f25d1ca308f9a964fb` | `1e45bb49fa2d442dd0fdfd045177bbbe31c7dbcefd7867010b502bea68f7d68b` |
| `microsoft-365-on-light.png` | Archived hero `svg#image-2` inline bytes | 96×96, 6,248 B | `e4f4dc1179b6464b314d4b036cb487519e91b9329499bada594eb05969f767fd` | `cd44c6828f2f520d52f2754b47935507754bac7f065d2a1b976a42dc6607de0a` |
| `notion-on-light.png` | `front-static/shared/logos/block-sticker.svg` | 93×96, 3,290 B | `d4ce4fbc5006dc93a6cb191f04620daecfc7f3fdb2e1ab9bb919a389f11bc392` | `62c9aedd7becd40679ed248b3fa0d76b78c42741142dea8513cc38a44e5e62b0` |
| `sentry-on-dark.png` | Exporter `data-glyph`, white, export-equivalent SVG | 96×85, 2,611 B | `165b0f3f12f31a166c3f2690c6002b194ac535f240503f853dc3e631f6aa1113` | `0a18073395fc603979181c2d641d6055507d4b53c82644910f1f991c651812f6` |
| `sentry-on-light.png` | Exporter `data-glyph`, dark ink, export-equivalent SVG | 96×85, 4,796 B | `4a547060e37836a51f2793d60d81152ee79208a11c4f5e02072bc0ca38953894` | `8f394456f834658fe61d4c2503f34615a6d1bbea992dab6c0c9f518ab6f4af50` |
| `slack-on-light.png` | `marketing/img/nav/logo.svg` | 96×96, 2,906 B | `1f40066b694020057218c46eb2a11982b278d89b2dc8f96a21e4ea04e2b9db3b` | `fad026ea0ca741bba9d8e75b84f53a61993ca8777c64befb8e87b281612d3bee` |
| `stripe-on-light.png` | Homepage `link[rel="icon"][type="image/svg+xml"]` → `favicon.svg` | 96×96, 1,116 B | `7253e3eb4657773723a696a1f4ad9c8f62794191b9f09c1359db74a51d2d3ae5` | `b70bcda76bf2dbffab61be6ac8c4ad43061589000c621e2c89121503ef9f4dc9` |
| `vercel-on-dark.png` | `vercel-symbol-white.svg` | 96×84, 1,334 B | `b9d0609118db4332f29e69efae32a8992136e3396a556c24467222992d5b6ead` | `bbc7fe91af3d1e36c3460b3ebb796229523871fd29c34535cca34f1d7113e588` |
| `vercel-on-light.png` | `vercel-symbol-black.svg` | 96×84, 1,044 B | `1c1507a4a4742f992a689fcb6b61ac8c48c62e1110509b68121356154e67ed91` | `812f203d762084666abee524520dfd9ac41bed7e363a6a5051976f7c96f774e0` |

### Expanded catalog artwork (30 added providers)

First-party sources checked 2026-12-13. Archive SHA-256 digests:

- Datadog `Logo_Assets.zip`: `1c0e257aec1eb350b791b892fd3c484effe0358e59f67fb461fbefd1347926e3`
- PayPal `PayPal-Monogram-Logo-2024.zip`: `47e65edd9b1932ab8bdb7b4fa741d342fffbafd9ddadffb5bfea9d9a153ab430`
- Shopify `shopify-brand-assets.zip`: `d2f649cdb708dbf65641355d2795a7800da209218bbdd717c44cac28c54e3e7e`
- Square `Square_Logo.zip`: `f7a4ff1249cd07994fe8ded18b4d9bf36cbc25c949204c0c651c1b67a98e4a03` (inner `Square_Logo_2025_Black.svg`: `645252c865cb981bce85265ffa79869ce07fde96a0e0857f055e428bc7d094dd`; `Square_Logo_2025_White.svg`: `82c1a213b5c76d4152512e7774774b9382f66c14e00e255bfd411f4d52ff90da`)
- Wix design-assets ZIP: `1745bbc5e468c3699de707df975d12d76d62ddd9199356d73488ee746edccb52`
- Atlassian `@atlaskit/logo` 23.4.0 tarball (reused from above): `package/dist/esm/artifacts/logo-components/trello/icon.js` is pinned by `37519ce34e366f08718838c57213fdf2434e74c186e4d7291a17b043818a8713`
- Granola homepage inline header SVG (`viewBox="0 0 5017 1350"`): `de41e1d214b70b8ca349197f1a6169b7cc90e98dff701b52f1bead345ea4af3b`

Vector inputs were inspected as offline XML and rasterized with `rsvg-convert`
2.62.3 to at most 96px on the long edge (preserving aspect ratio), then
re-encoded with ImageMagick 7.1.2-18 (`-strip -define png:compression-level=9
PNG32:`) as metadata-free 8-bit RGBA. Raster first-party PNGs (`amplitude`,
`canva`, `docusign`, `fireflies`, `miro`, `paypal`, `zapier`, `zoom`) were
downsampled with ImageMagick Mitchell filter (`-resize '96x96>'`). Like GitLab
above, `fireflies` and `granola` were trimmed of excess transparent margin and
centered within 88×88 on a 96×96 transparent canvas; `dropbox` and `monday`
omitted their white container `<rect>` elements and trimmed transparent margin
while keeping natural aspect ratio.

| Bundled PNG | Exact source or extraction (linked above) | Size | Source SHA-256 | Bundled SHA-256 |
| --- | --- | --- | --- | --- |
| `airtable-on-dark.png` | Homepage inline geometricPrecision mark SVG, white fill (#FFFFFF) | 96×82, 1,507 B | `ab796d511a27bae19a55f2575db68ca1a7c2267098c500f40d4323f5a7d4e0e8` | `f8ba4b5ff62357ddf9642ea63bc01dc4db3fb38731797adb7b80153a91dd51ed` |
| `airtable-on-light.png` | Homepage inline geometricPrecision mark SVG (#181D26) | 96×82, 2,061 B | `d1551bf2bb189bd928d19020b43111a8592ad38efaae1c9e4123895a5cd61940` | `9dbb50f3e6d2473fd542b170d3b8ea1f6b7a5f286974eeb0079d22a7c34bca6f` |
| `amplitude-on-light.png` | `docs/images/brand/favicon.png` (180×180) | 96×96, 6,338 B | `a86c0cd54059860c0e837ebea7f917bc1e7ca1a6ad01dc9781eea436b9a20b5f` | `29f8d4a0e99e828fe8855984d42dba44deeb8138b40260c1fa7ea02f9a9a2310` |
| `asana-on-light.png` | Homepage header inline `path.styles_logo-link__asana-icon__*` SVG (#F06A6A) | 96×89, 2,437 B | `4dc264ca75700bd3af0c062690fbfbbf6bfbd0104a4703d68faccf6d6369f713` | `c5b03fcc51acd8c5999b3f1a2780042dd6cbc45d7dcb9dbfe8efbe53a50ebd9a` |
| `box-on-light.png` | Developer portal sidebar `box.svg` (#0061D5) | 96×96, 3,133 B | `e873809e08da591a6e161ff06ff20cb8d0e0c09464a36421b75f2d11130c2884` | `921909a0baacb69f4a32421a88de6a3ebc0fd62347f4a3bd901b3d4f06c048a8` |
| `canva-on-light.png` | `android-192x192-2.png` | 96×96, 9,131 B | `ede510e40cb6191b2eb42ae7aebe8d0c45a4714eac2c80ab4bacb2d53d54ed4a` | `1064952155541badf9d5e3a110e3083263ef26b2c5cf865e6f3179ecf4e9777b` |
| `clickup-on-light.png` | `assets/brand/v4/Logomark-gradient.svg` | 96×96, 3,157 B | `a8b08e70df4a7d7c949a423b4f3caa04671e209617c8b73bc24cff846ae2e017` | `e314e99fa4daf45ae19d33b0360a2def6622076e1899d20f0d2222776eca9ee9` |
| `cloudflare-on-light.png` | `cloudflare.com/logo.svg` | 96×44, 1,591 B | `c9ec1d5d5e4b0924666756a70179395c26b010372f8d7eec3539575281cebf1b` | `024a435ad9e781873993180fb8e1cdb6e8d740eda06b0ca57cff0cbffaa3a002` |
| `databricks-on-light.png` | `2024-10/Databricks-Logo-Icon.svg` | 85×96, 3,778 B | `7de87fef1567963690991896469ad7ed29e29c57c12c42822fca78e3f09f40e2` | `835287ed3e7a3b78cce33593408122e7738cbce02c4c1516b9383dcbe4c3f306` |
| `datadog-on-dark.png` | `Logo Assets/DD Vector Logos/Icon/SVG/dd_icon_white.svg` | 85×96, 3,279 B | `846d2ee9685255f043eb26f067bb01b1a1411790f0808b8b137fe2caed271b17` | `115a5803d59df46e8335e5bca3fc4fe32ccb9435baac6b314ce772c55af0e370` |
| `datadog-on-light.png` | `Logo Assets/DD Vector Logos/Icon/SVG/dd_icon_rgb.svg` | 90×96, 6,084 B | `6152f2da16af0e769dc44d62613eb4129af93796d9ca7dba2d50b4f12d274d90` | `7d7e770208fd17814cbce9890631b9aafc6e0fa90316a846346df07e13f1bc18` |
| `docusign-on-light.png` | `brand.docusign.com` webClip icon PNG (256×256) | 96×96, 1,420 B | `1a96aa984d83d0bdbf7f500df10671115769dfcf179328b7db8110cef3aa9d3e` | `b6a8ab3342b0ad58a10d95cba6e0f1535b211cda162e7031b40152ca433e5f77` |
| `dropbox-on-light.png` | `Dropbox-logo-nav.svg` blue diamond paths without container tile | 96×80, 2,294 B | `e2c05d2a02b18dad5859a63a72199f6a4e2650790c74013aaf9155dd9a9cd4ce` | `3545f15ce72044b66a5d5fc2c3f64c5d72332520c77549536c2cc4b741a3cabb` |
| `fireflies-on-light.png` | `fireflies.ai/icon.png` (512×512, trimmed excess margin, centered 88×88 on 96×96) | 96×96, 4,706 B | `ae4bf3e2208a6e3eebf4b33e469f0eb8fdfb0393a4873cffeb70aa1b1f5bee9d` | `082b2280c1b49777a1b1e68a7e60c6a114a0ccaec78d7ef62664ac1a2cea5241` |
| `grafana-cloud-on-light.png` | `grafana/grafana` `public/img/grafana_icon.svg` | 93×96, 4,302 B | `50806d5a65779e79f746398570e0fc322d5de55e19f0be87a275963f0947bb5e` | `6925a34700e6fbced26cb3972653032f83b314b5f797a3e22f46d6ded85c41c5` |
| `granola-on-dark.png` | Homepage header inline spiral subpath SVG, white fill (#FFFFFF) | 96×96, 3,501 B | `adb8a6d9e718c1a21a0a00d9775d95cc7666431040f440255aad3fd68cec0530` | `bfe6a12197de0e887d8eb7be1999eb012b81765356cbc4e2b1cbb41f7e763a63` |
| `granola-on-light.png` | Homepage header inline spiral subpath SVG (#1E1E1E) | 96×96, 4,551 B | `8fadac9380da65be04d6b8d7cb4f3081fc071ce1d466a89a3009e21b9f4ce650` | `90032925fb0cef819542e108b6061c5b26ad5c90d81da8ad9ac56dfcce6b934e` |
| `intercom-on-dark.png` | `app.intercom.com/admins/sign_in` inline 37×36 SVG, white fill (#FFFFFF) | 96×96, 1,823 B | `cad96ad5723fda8ae302247ced12dcfac083ca59fa5323d881e0e6c2dd25eb98` | `bda6dd27b1a541f4f6350456dd398f1ca72a659cb1efa639137985f3a4a96270` |
| `intercom-on-light.png` | `app.intercom.com/admins/sign_in` inline 37×36 SVG (black) | 96×96, 1,607 B | `cdc531213d1a5c5eaeaaf0c7620d79b21f021d16fe2af344de6dc5aa31512599` | `9b6b381339217f49b57058fef3afebeabe68b7164c905029c5d8c9cd9bdf5581` |
| `miro-on-light.png` | `miro.com` `link[rel="icon"]` PNG (128×128) | 96×96, 5,231 B | `6d1a97e6922fee40efab035b669d1feb74d54074721b968321183a715213b605` | `8150f80d86b7a653551d641453f4fe0a696527fd1c3825d1bdcad410edb9fe25` |
| `monday-on-light.png` | `remote_mondaycom_static/img/monday-logo-2.svg` without white backing rect | 96×56, 2,763 B | `447bfacf85c11a4ca30fbb1a6631fbff25a7bf0639ab6cfb5234a99ab60017d5` | `a6355244e71203b808564e89a2e3b03191647027978880b7bb153a0a304a1322` |
| `netlify-on-dark.png` | `favicon/v2/icon.svg` dark media-query fill (#FFFFFF) | 96×96, 1,138 B | `7df36fe6bffba33990216059a13d2ea43580799a991cacf6b9960fea9e762852` | `48b4755f4f0f21eeb0b77fe6b7fc2d6abf6ea0b310d2d2f9c33acdb4b3b95253` |
| `netlify-on-light.png` | `favicon/v2/icon.svg` light fill (#131619) | 96×96, 1,645 B | `7df36fe6bffba33990216059a13d2ea43580799a991cacf6b9960fea9e762852` | `b24eca5fd3e64b911579a8f9cbeba784f430b5bdf8d88e547131a0bbd099a832` |
| `pagerduty-on-light.png` | `pagerduty.com/favicon/prod/icon.svg` | 96×96, 1,158 B | `cd5e1aab481e30ae9b874aa652011560aae097e411b38c76426743caf0518291` | `ee9d7ad26097b4210fa9d2bd0a959d2d8c2beb1d0e19fcc5fa13c4e17c279258` |
| `paypal-on-light.png` | `Monogram/PayPal-Monogram-FullColor-RGB.png` | 80×96, 2,302 B | `defb3ea3cd1f5ac2548c92ed55d4b6a250691f580eb6583fd6300440d6afeb9e` | `3d7ffd838dcad209cc969e6110839c70152223e547e9238255254f31095c4489` |
| `plaid-on-dark.png` | `assets/img/favicons/safari-pinned-tab.svg`, white fill (#FFFFFF) | 96×96, 2,239 B | `55107d8a99d8236a868c5a9546d133de16cbeadae44483abbae65eea2b431bfa` | `600bf626e80ac4be353e316d56c43d6e75415960ad7a954fc86d7b67316c9a9e` |
| `plaid-on-light.png` | `assets/img/favicons/safari-pinned-tab.svg` | 96×96, 2,090 B | `4e9187891fd62d9fad057d95503bc508fdc53a5e17b1fd49587d537d978d4d8b` | `deebf2211c9052bb169a4367a252b95f35f25ffd2e27b9c80053c899c85712b5` |
| `salesforce-on-light.png` | `salesforce-favicon.svg` | 96×96, 1,574 B | `0e47c10118bdcdfe537f7c533dc29bf5451a6eef5be9a85b14dd532728bf7225` | `481912b6045221e37e57633accde5c20e19cfb78bd0a44a596b32030e9661d4b` |
| `shopify-on-light.png` | `shopify-brand-assets/02-glyph/svg/glyph-color.svg` | 85×96, 3,763 B | `4db7a16ed5734680c24ed2cee13f132f4c9592727014c2e21b1bdc21bf14faee` | `7c58bc5476b12a2087f53f7804d6584e52dde300450ccd1760464c1d11b2cb97` |
| `snowflake-on-light.png` | `nav-icon_snowflake-bug.svg` | 96×96, 4,561 B | `cfd1b104dfeb76457df026576e5b7ca9481dab96fdd4073350e5ea9eeacb9f44` | `30c35bcdfb7268a524fec01e016c8066bb9bd981bfaa348ed4e69291f8df95e3` |
| `square-on-dark.png` | `White/Square_Logo_2025_White.svg` jewel viewport (`0 0 501.42 501.42`) | 96×96, 1,007 B | `3ff411a0f86da96588629df09df689d8e52717b4576078bf4d7385dfdb4dfd8d` | `7d08dce3f9ed84e35e489a5dd2b86d81f9037e51a12af2afe024cb90c7d71b03` |
| `square-on-light.png` | `Black/Square_Logo_2025_Black.svg` jewel viewport (`0 0 501.43 501.43`) | 96×96, 888 B | `f800e1a44e979eae4fed0e6cd3ed1210461424814fcd3ccb646528cbd24a3603` | `76f40a3004b23ee6e1a1f75b8815a20d5793288b48edbdaa1c128b0e4b326587` |
| `trello-on-light.png` | `@atlaskit/logo` 23.4.0 `artifacts/logo-components/trello/icon.js` render SVG | 96×96, 1,568 B | `b4b59a5ebb1c87a82d996e0ce6fa53bdf557fb2957c880afda73b627a7011bfe` | `046f697133453373805b4bb2e8adaa1a83edcfe8262ff22af23bf6f96549be9c` |
| `webflow-on-light.png` | `Mark/Mark_Logo_Blue.svg` | 96×60, 1,686 B | `6535b9c9a2b083f3b9603324b01c745b1af096d25cc36f8288233a415456f9aa` | `bd657c672d679a8c8143d7d3cf65b1b5d2dca9a95659fc6cf6c9bdbe4fea5e05` |
| `wix-on-dark.png` | `WixLogoNew/SVG/Wix logoB.svg` (white ink for dark/black backgrounds) | 96×38, 1,754 B | `aaba8010180c83b94798a8fee848b01651bb62ce7827bb8df1bb951f3ca0423d` | `896fbfd5d1de2a02d097f52926ea863ac5cee816d8cce15f2ebfd6b428a0a404` |
| `wix-on-light.png` | `WixLogoNew/SVG/Wix logoW.svg` (black ink for light/white backgrounds) | 96×38, 1,616 B | `e9a4e09c0a4a4383c098957cc9d9262aa2b875ce93ea6dc6ac3af213815eb58b` | `0687bc3e0a93f7c431dbdbd6f905f29d57ba59a1bd2a0d34d1dc18133b05bc43` |
| `zapier-on-light.png` | `cdn.zapier.com/zapier/images/logos/zapier-logomark.png` (1200×1200) | 96×96, 3,155 B | `8e5b4085efef9d074464a8ad1b40c75705160eaab492742674cfde4b099d2e25` | `e278dff6ce8fef1ee3fa2639a03d2165101b47a14af1faf6b9b8ee2e943abd8c` |
| `zoom-on-light.png` | `st1.zoom.us/zoom-180x180.png` | 96×96, 9,198 B | `40a8a4df3859ee01f662437e3d9fd05a9d798826ac85c2af69e12e2f4a1c7261` | `ee44748c89bd2e51718ffe33e9c36bdca28ee6a82e67f99a67c51bc97dfbe4dc` |

### Pergamon catalog artwork

First-party `@pergamon/brand` PNG marks (`708×709` transparent RGBA) checked
2026-12-16 and downsampled with ImageMagick 7.1.2-18 Mitchell filter
(`-background none -filter Mitchell -resize '96x96>' -strip -define
png:compression-level=9 PNG32:`), preserving aspect ratio, transparent canvas,
and original brand colors (`pergamon-icon-transparent.png` dark navy + orange
for light surfaces; `pergamon-icon-dark.png` light blue + orange for dark
surfaces).

| Bundled PNG | First-party source (`@pergamon/brand`) | Size | Source SHA-256 | Bundled SHA-256 |
| --- | --- | --- | --- | --- |
| `pergamon-on-dark.png` | `packages/brand/src/assets/pergamon-icon-dark.png` (708×709) | 96×96, 7,855 B | `2504cf589a93ddb8c35e01d0697ef2cdab67eb6d65de0c21cd37af56d34dec4c` | `d3ce7739dbb02baebe9eca1da9207329a23ed89979a41d32d9cba7f962efd07a` |
| `pergamon-on-light.png` | `packages/brand/src/assets/pergamon-icon-transparent.png` (708×709) | 96×96, 10,440 B | `2e5b3b1e276dc7c653d28176cee7530344bb46d6dea67d390d4ab86f4b321759` | `2eb20eca465d24df1e78e3758b666fc8589d3f0922910c9fc694d3ec4898522c` |

Total: 65 local PNGs (243,424 bytes), covering all 48 catalog IDs in both
appearances. The 63 pre-existing files (225,129 bytes) were left unchanged.
