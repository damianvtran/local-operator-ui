# UI #2011 — visible-inactive animation control

Linux Electron/Xvfb via the repo renderer driver, exact UI `60ff4ead3abe7e285160192db066008e800c1dd6` (244 retained output hashes), isolated core `v0.118.22`, one official 3000 MiB lease (sampled aggregate peak 2313.2 MiB), all owned groups reaped. Model: `openai/gpt-6.2-sol`. The retained app's inactive path called `showInactive`; a pre-window Node inspector probe changed only the in-memory `focusable` flag to false. The window was visible only on the private Xvfb display `:201`. `backgroundThrottling: false`, document visibility and absence of focus were read back. The disclosure was expanded with a DOM click, and the screenshots and hit tests are renderer evidence, not OS input proof. No source, gate, or merge changes.

**arm1-light-clipped — NO_OVERLAP_ACTION_HIT.** 60 rAF callbacks in the 1,000 ms pre-expansion window. 0.5s=502.1 ms; 1s=1001.2 ms; 2s=2001.1 ms; 3s=3001.0 ms. 0.5s: Ask top 349.78, relay bottom 333.78, action hit same; 1s: Ask top 349.78, relay bottom 333.78, action hit same; 2s: Ask top 349.78, relay bottom 333.78, action hit same; 3s: Ask top 349.78, relay bottom 333.78, action hit same. At 3s, Ask top minus relay bottom: +16.00 CSS px (marker top: 316.390625).

**arm1-dark-clipped — NO_OVERLAP_ACTION_HIT.** 60 rAF callbacks in the 1,000 ms pre-expansion window. 0.5s=502.1 ms; 1s=1001.3 ms; 2s=2001.0 ms; 3s=3001.1 ms. 0.5s: Ask top 349.78, relay bottom 333.78, action hit same; 1s: Ask top 349.78, relay bottom 333.78, action hit same; 2s: Ask top 349.78, relay bottom 333.78, action hit same; 3s: Ask top 349.78, relay bottom 333.78, action hit same. At 3s, Ask top minus relay bottom: +16.00 CSS px (marker top: 316.390625).

- [build.json](build.json)
- [run-receipt.json](run-receipt.json)
- [teardown.json](teardown.json)
- [fixture-clipped.json](fixture-clipped.json)
- [arm1-light-clipped-preflight.json](arm1-light-clipped-preflight.json)
- [arm1-light-clipped-collapsed.json](arm1-light-clipped-collapsed.json)
- [arm1-light-clipped-geometry.json](arm1-light-clipped-geometry.json)
- [a-inline-ask-arm1-light-clipped.png](a-inline-ask-arm1-light-clipped.png)
- [arm1-dark-clipped-preflight.json](arm1-dark-clipped-preflight.json)
- [arm1-dark-clipped-collapsed.json](arm1-dark-clipped-collapsed.json)
- [arm1-dark-clipped-geometry.json](arm1-dark-clipped-geometry.json)
- [a-inline-ask-arm1-dark-clipped.png](a-inline-ask-arm1-dark-clipped.png)
