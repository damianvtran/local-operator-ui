# UI #2011 — instrumented inline Ask evidence

Existing Linux Electron/Xvfb driver; exact UI `60ff4ead3abe7e285160192db066008e800c1dd6` (244 retained output hashes), isolated core `v0.118.22`, one official 3000 MiB lease (sampled aggregate peak 2441.8 MiB), hidden/unfocused windows and verified exact-group teardown. The isolated fixture returned the typed clipped tool record via history and open-frame, plus one answered Ask. These are hidden renderer frames and DOM hit tests, not OS-level click or focus proof. No source, gate, or merge changes.

**Light: APP DEFECT.** clippedRelayRow: unrelated in-viewport hit (p); clipMarker: unrelated in-viewport hit (p); clipLabel: unrelated in-viewport hit (p); openFullOutput: unrelated in-viewport hit (p). Collapsed: `Worked · 1 step`; expanded=`false`, clipped row mounted=`False`, marker count 0, answered Ask count 1, question count 1 (header hit `same`). Clock: `aria-expanded mutation`; nominal callback → actual elapsed: 0.5s=501.8 ms, 1s=2006.3 ms, 2s=2007.7 ms, 3s=3001.6 ms. The nominal 1s callback was delivered after 2s; there is no actual 1s observation. No target rectangle changed between the actual 2s and 3s reads. `Open full output` center (727.953, 325.086) resolves to the answered Ask question paragraph (same Chromium backend node 574), not a descendant or ancestor. The untouched frame shows the Ask over the expanded relay controls. Viewport 1380×900; scroller clientHeight=603, scrollTop=0. Center hits: workedHeader=same (button / button / Worked · 1 step); clippedRelayRow=unrelated (p / paragraph); clipMarker=unrelated (p / paragraph); clipLabel=unrelated (p / paragraph); openFullOutput=unrelated (p / paragraph); answeredAskCard=descendant (p / paragraph); askQuestion=same (p / paragraph).

Dark was not launched after the Light result. This is a diagnostic receipt, not a pass.

- [build.json](build.json)
- [fixture.json](fixture.json)
- [run-receipt.json](run-receipt.json)
- [teardown.json](teardown.json)
- [light-collapsed.json](light-collapsed.json)
- [light-geometry.json](light-geometry.json)
- [a-inline-ask-light.png](a-inline-ask-light.png)
