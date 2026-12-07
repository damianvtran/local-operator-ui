# UI #2011 — native capture evidence

Capture only, not a review or sign-off. Head `94f56286efd18b104bd738fd7c01a8cad45d9262`; before arm is the head's pinned main parent `e7b5a8651716be099a255822d2340ca5e377340d` (not the newer, test-only #2272 main tip). Both prebuilt outputs were read-only; 244 file hashes per arm were rechecked. Same journal bytes and pinned installed core `v0.118.22` on isolated loopback. Native Electron 45.1.0, Xvfb, 1380 × 900 CSS px at 1×.

| Case | Light PNG | Dark PNG | Observed |
|---|---|---|---|
| A — clipped row and action | [Light](A-marker-light.png) | [Dark](A-marker-dark.png) | “Output truncated — showing 1.6 MB of 4.4 MB”; “Open full output” is hit-testable. |
| B — complete viewer | [Light](B-viewer-light.png) | [Dark](B-viewer-dark.png) | Five successful real core range GETs per theme; both seed sentinels and all 4,396,842 text characters present in `<pre>`. |
| C — same clipped seed, pinned main parent | [Light](C-before-light.png) | — | Preview rendered without a clipped-output marker or full-output action. |
| D — first range request pending | [Light](D-pending-light.png) | [Dark](D-pending-dark.png) | The proxy held the viewer's actual offset-zero request. Loading showed `0 B of 4.4 MB` with Cancel. |
| D — failed range and Retry | [Light](D-retry-light.png) | [Dark](D-retry-dark.png) | Releasing the held request returned one fixture 503. Pressing Try again in each theme restarted at zero and completed via five real core responses. |

## Geometry and contrast

The root scroll extent and client area are both **1380 × 900** in all nine frames (no root scrollbar). B dialog `(x=306, y=90, w=768, h=720)` fills 80% of viewport height. Its `<pre>` is `712 × 560`, with scroll extent `712 × 1,310,483`: vertical scrolling is internal and there is no horizontal overflow. D pending dialog is `768 × 189.28`; D failure is `768 × 179.39`.

| Text against background | Light | Dark |
|---|---:|---:|
| A marker label | 7.66:1 | 9.09:1 |
| A Open full output | 4.81:1 | 7.97:1 |
| B title (native title background sample) | 16.34:1 | 11.15–11.48:1 |
| B viewer body | 13.36:1 | 15.72:1 |
| D Try again | 5.33:1 | 8.58:1 |

Ratios use WCAG relative luminance on computed sRGB pairs with corresponding exact foreground/background PNG pixel counts. The dark title sits over a gradient; [title-pixel-contrast.json](title-pixel-contrast.json) uses exact foreground and samples the actual adjacent title-row background instead of the underlying CSS solid. Each PNG has a same-name JSON with its DOM geometry and pixel counts. The first light shutter in the independent A/B launches returned stale compositor pixels and was **not** published. The same head was captured again in the combined D launch: two native shutters, pixel corroboration, manual image inspection. The published B frames are the complete viewers after successful retries; clean initial opens also completed through the same real range path in the independent B launch.

[Artifact attestation](artifacts.json) · [Fixture and clipping counts](fixture.json) · [Range trace](range-events.json) · [Run and cleanup receipt](run-receipt.json)

The ≥8 MiB old-refusal and pre-#4337 refusal cases were deliberately dropped: this installed core clips rows at 1,572,864 bytes before transport, so amplifying the seed cannot reproduce that old client refusal. C is a genuine clipped-row preview, not a substitute refusal screenshot. Linux/Xvfb only; no macOS, live state, rebuild, reinstall, or product changes.
