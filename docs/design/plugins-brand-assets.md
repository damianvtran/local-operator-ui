# Plugin provider artwork

This inventory covers the 17 provider IDs in the Desktop Plugins catalog. At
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
| `atlassian` | [Atlassian-published `@atlaskit/logo` 23.4.0](https://registry.npmjs.org/@atlaskit/logo/-/logo-23.4.0.tgz) | Standalone Atlassian icon and exact per-appearance brand blues from the package, not Jira or Confluence. |
| `figma` | [Figma logo kit](https://static.figma.com/uploads/4fbf4d754dbbc027ba1530205f8747cd97d532e5) and [Brand Book](https://static.figma.com/uploads/6645755656177435f83e10b48d9947645b55a033) | Existing mono-line icon: black on light and white on dark, with the source inset. |
| `github` | [GitHub Brand Toolkit](https://brand.github.com/foundations/logo) and [GitHub logo kit](https://brand.github.com/GitHub_Logos.zip) | Invertocat artwork without a wordmark: original black on light and white on dark. |
| `gitlab` | [GitLab Press Kit](https://about.gitlab.com/press/press-kit/) and [RGB logomark SVG](https://about.gitlab.com/images/press/gitlab-logo-500-rgb.svg) | Full-color tanuki in both schemes, without a backing plate. |
| `google-developer-knowledge` | [Exact Google-published Antigravity Marketplace listing](https://antigravity.google/docs/marketplace/#plugin-official-google-developer-knowledge) and its [Google for Developers chevrons](https://www.gstatic.com/images/branding/productlogos/google_developers/v8/192px.svg) | The artwork Google uses for this exact integration, not a dedicated API logo. Reused in both schemes. |
| `google-workspace` | [Google Workspace homepage](https://workspace.google.com/) links the [standard gradient G site icon](https://www.gstatic.com/images/branding/googleg_gradient/1x/googleg_gradient_standard_20dp.png); we use [Google’s matching higher-resolution PNG](https://www.gstatic.com/images/branding/googleg_gradient/2x/googleg_gradient_standard_48dp.png) | The compact publisher identity used by the Workspace site, not a bespoke suite logo or a Gmail/Drive substitution. The suite wordmark is about 24×3px in this slot. Reused in both schemes. |
| `hubspot` | [HubSpot Company News](https://www.hubspot.com/company-news), `.blog-nav-logo-sprocket` → [standalone sprocket SVG](https://www.hubspot.com/hubfs/Media%20Assets/Blog/Navigation/sprocket.svg) | Original orange standalone sprocket in both schemes. The media kit’s full wordmark is not the source of this mark. |
| `linear` | [Linear Brand Guidelines](https://linear.app/brand) and [brand assets v3](https://static.linear.app/design-assets/Linear-Brand-Assets.zip?v=3) | Existing standalone logomark: dark ink on light and white on dark. |
| `microsoft-365` | [Pinned archive of Microsoft’s 2022 rebrand page](https://web.archive.org/web/20221016005450/https://www.microsoft365.com/): `svg#image-2` before `h1#hero-header` (“Office is becoming Microsoft 365”) | Original gradient Microsoft 365 suite loop in both schemes, not the Copilot mark or corporate Microsoft squares. |
| `minerva` | [Minerva](https://www.gominerva.com/) and its [MCP announcement](https://www.gominerva.com/post/october-2026-product-updates-screening-improvements-and-mcp); first-party SVG exports containing the [white wing](https://www.gominerva.com/_next/static/media/logo-mark-light.0l5bhiuudme_-.svg) and [dark-purple wing](https://www.gominerva.com/_next/static/media/logo-mark.2j2xu8jguhfqk.svg) | The operator-requested wing only, unchanged: dark purple on light and white on dark. |
| `notion` | [Notion product page](https://www.notion.com/product) and [Notion Block Sticker SVG](https://www.notion.com/front-static/shared/logos/block-sticker.svg) | The first-party site asset depicts the same standalone N cube as the masthead. Its original black and white artwork works in both schemes. |
| `posthog` | [PostHog square logomarks](https://brand.posthog.com/logo): [gradient PNG](https://brand.posthog.com/logo/posthog-logomark-square.png) and [white PNG](https://brand.posthog.com/logo/posthog-logomark-square-white.png) | Existing square integration logomark: gradient on light and white on dark, not the mascot. |
| `sentry` | [Sentry’s official logo exporter](https://sentry.io/branding/), `div[data-logo-tool][data-glyph]` and the [exporter script](https://sentry.io/_astro/logo-tool.astro_astro_type_script_index_0_lang.DRps0VwO.js?dpl=dpl_7FKjrkBMQiu5vVNszfeZ8KnUhoVd) | Glyph / Transparent / Fit, no added clear space, using the exporter’s dark ink on light and white on dark. |
| `slack` | [Slack Media Kit](https://slack.com/media-kit) and [Slack homepage](https://slack.com/) → [standalone logo SVG](https://a.slack-edge.com/1f40066/marketing/img/nav/logo.svg) | Multicolor hash in both schemes; no wordmark or Salesforce lockup. |
| `stripe` | [Stripe homepage](https://stripe.com/) → [first-party compact brand SVG](https://images.stripeassets.com/fzn2n1nzq965/1hgcBNd12BfT9VLgbId7By/01d91920114b124fb4cf6d448f9f06eb/favicon.svg) | The homepage calls this shape the parallelogram logo; use its original white symbol and blurple plate in both schemes. The link is the site icon, not a substitute from a third-party favicon service or a constructed S. |
| `supabase` | [Supabase Brand Guidelines](https://supabase.com/brand) and [transparent green icon](https://supabase.com/brand-assets/supabase-icon-green-transparent.png) | Existing `supabase.png`, unchanged and reused in both schemes. |
| `vercel` | [Vercel Geist Brand Assets](https://vercel.com/geist/brands.md): [black SVG](https://vercel.com/geist/brands/assets/vercel-symbol-black.svg) and [white SVG](https://vercel.com/geist/brands/assets/vercel-symbol-white.svg) | Standalone Vercel triangle, black on light and white on dark. |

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

Total: 25 local PNGs (109,093 bytes), covering all 17 catalog IDs in both
appearances. The nine pre-existing files were left unchanged.
