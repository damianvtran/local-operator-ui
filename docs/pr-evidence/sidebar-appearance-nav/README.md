# Evidence: icon-row navigation and badge style

Real Storybook renders of the real sidebar navigation and of the Settings preview at the head of this PR. Both settings are off by default and the default sidebar is unchanged.

| Frame | Shows |
|---|---|
| `1-icons-badges-count-dot-off.png` | Icons mode in the real sidebar (count, light and dark); the Settings preview with Badges = Count, Dot, Off in both themes |
| `2-current-page-bar.png` | The current destination is marked by a 2 px accent bar under its icon (light with focus ring, dark, right-to-left, and on More when the page lives inside it) |
| `3-wrapped-row-menu.png` | The row wraps at 7 icons per line; the row menu (Move, Move to More, Reset) open on an icon; right-to-left mirrored |
| `4-settings-rows-preview.png` | The two new Settings rows and the preview card, light and dark |

Limits, stated plainly: the browser tool captures at 1x, so crops are enlarged without smoothing. The real sidebar story always uses Badges = Count, so Dot and Off are shown in the Settings preview only (same anchor and size rules).
