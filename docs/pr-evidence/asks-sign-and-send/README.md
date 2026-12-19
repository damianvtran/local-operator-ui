# PR #2570 — "Sign and send…" rendered before/after evidence

- Before: `a0c297cbeb34b37f73152beca06563e8fa348f18` (worktree `.worktrees/sign-and-send-before`, read-only)
- After: `603df4bdcecc6b8c8b353495b193f8ec634a3475` (worktree `.worktrees/sign-and-send-copy`, read-only)
- Locales: en, es, fr, hi, ru, ur (RTL), vi, zh-CN. Theme: the Storybook preview default. DPR 2.
- Viewer: the Local Operator desktop app's Browser Canvas (harness `browser` tool). Origin `http://127.0.0.1:6230` was the only one used, serving before and then after.

## How the frames were rendered

The scratch Vite rigs used for the captures (`rig-before/` and `rig-after/`, copies of the same scratch rig) are not committed in this pack — their `node_modules` were absolute symlinks to that worktree's own `node_modules`. Only the rendered frames, contact sheets, manifest and metrics are committed; the frames were reproduced with the commands below.

- Vite runs with `root` set to the worktree and `cacheDir` set to scratch, so nothing is written to either worktree.
- The rig uses the same aliases as `.storybook/main.ts` `viteFinal`, plus `@vitejs/plugin-react` and `@tailwindcss/vite`.
- `main.tsx` runs `setProjectAnnotations(<worktree>/.storybook/preview)` and then `composeStory(...)`. This means the frames go through the real preview decorators (ThemeFrame, LocaleFrame and the `dir`/`lang` writer), the real `ask-drawer.stories.tsx` fixtures and the real `AskPanel`/`AskBar` components.

### States

| state | source | interaction |
|---|---|---|
| `menu` | `ConfirmIdle` story, drawer 400 px | `pointerdown` on `[data-lo-ask-more]` opens More actions, where the label is a menuitem |
| `bar` | `AskBar` with `onConfirm` and a complete draft, 672 px (the story's `max-w-2xl`) | none; the `[data-lo-ask-bar-confirm]` button |
| `unconfirmed` | `ConfirmChangeWithheld` story | click the localized "Change answer"; the `refusal.answer_unconfirmed` sentence renders |
| `refused` | `ConfirmRefused` story; `outcomes.refused` = `askAttestRefusalSentence(DesktopControlError(409,…,"ask_attest_refused",…,{reason:"not_consent_bearing"}))`, the real mapping | none |
| `bar-refused` | `AskBar` footer with the same real `not_consent_bearing` sentence | none |
| `after-356/*` | `menu` and `refused` at the 356 px drawer floor (after only) | as above |

### Commands, run once per rig on the same port

Run from each scratch rig directory (not committed in this pack):

```
cd rig-<before|after>
RIG_WT=<worktree> RIG_DIR=$PWD node node_modules/vite/bin/vite.js --config $PWD/vite.config.mjs   # process-group leader, reaped by kill -- -<pid>
# browser: goto http://127.0.0.1:6230/__rig?state=<state>&locale=<loc>&w=<400|356>
# wait for #lo-metrics "LOMETRICS{…}END", screenshot, crop to the reported surface rect
```

Each page's metrics come from `getBoundingClientRect`, `scrollWidth/Height` against `clientWidth/Height`, the computed `direction` and `-webkit-line-clamp`, and a scan of every element in the surface that has non-visible `overflow-x` and `scrollWidth > clientWidth`.

## Files

- `frames/before/<state>-<locale>.png`, `frames/after/<state>-<locale>.png`: 80 frames. `frames/after-356/`: 16 frames.
- `compare/<state>.png`: before/after contact sheets for each locale (focus region, scaled to 0.5).
- `manifest.json`: every frame with its pack-relative path (`frames/...`), SHA-256, pixel size, URL, the changed text, its rect, direction and overflow/clip flags; sheet paths are pack-relative (`compare/...`).
- `metrics/*.json`: the raw page metrics (each file's `frame` path is pack-relative, `frames/...`).

## Results

- The label changed in all 8 locales on both surfaces (drawer menu item and AskBar button). The second menu item (Decline/…) did not change. The `confirm_change` and `confirming` catalogue lines are untouched in the diff.
- No horizontal overflow on any changed string in either rig (80/80 `h_overflow=false`). The list of overflowing elements is the same before and after for every page. The only entries are `sr-only` spans and a pre-existing `truncate` header span in `unconfirmed`.
- Widths change only slightly: the label's width moves by −42 to +16 CSS px. The menu item keeps its 120 px minimum, its height (31.9) is unchanged, and so is the bar button height (28). The `refused` paragraph is the same height or shorter: es and ru lose one line, and zh-CN goes from 59.6 to 39.8.
- At the 356 px floor (after only), none of the 16 frames overflow or clip.
- RTL (ur): `html dir=rtl`, and the label and both sentences compute to `rtl`. The ellipsis and the quoted action name lay out the same way as before.
- Pre-existing, and the same before and after: the AskBar footer refusal is `line-clamp-2`. In 7 of 8 locales (all but zh-CN) the `not_consent_bearing` sentence is clipped (`scrollH` 54–90 > `clientH` 36), so the action name at the end is hidden in the bar both before and after. The drawer shows it in full.
- zh-CN: the label is now `签名并发送……`, a two-character ellipsis, while its siblings `确认修改…` and `正在确认…` keep a single `…`. The two edited sentences now say `审批`, but the hint and the other refusals in the same namespace say `批准`.
