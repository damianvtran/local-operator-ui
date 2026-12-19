# Evidence: sidebar appearance settings and live preview

Real Storybook renders of the new "Sidebar" group in Settings > Appearance (`Settings/Sidebar appearance` stories) at the head of this PR. 1280x720 frames (848 px content width) unless the name says `narrow` (414 px content width). The default sidebar itself is unchanged: `scripts/chat-sidebar-today-identity.test.mjs` and its golden pass without a re-record.

| Frame | Shows |
|---|---|
| `settings-default-light.png`, `settings-default-dark.png` | The four rows at their defaults (Time section, Comfortable, Time on, Picture for every agent Off) and the preview card |
| `preview-compact-dark.png` | Row height Compact: preview rows 28 px, like the real rows |
| `preview-time-off-pictures-on-compact-dark.png` | Time Off, pictures On, Compact together: picture plate for agents without their own, 16 px spacer for a chat with no agent, running spinner stays |
| `preview-group-by-tag-dark.png` | Group by Tag: the preview regroups under tag names |
| `settings-default-light-narrow.png`, `settings-customised-dark-narrow.png` | 414 px: rows wrap, controls stay right, nothing overflows |
| `baseline-agent-picture-size-light.png` | The existing Agent picture size row and its sample card, for comparison |
| `real-sidebar-rows-light.png` | The real sidebar story rows (32 px, no gap) the preview mirrors |

The preview updates in place: the card, its sample list and its rows keep the same DOM nodes when any setting changes (asserted in `scripts/sidebar-appearance-settings.test.mjs`).

Not shown: the "Other (set in View options)" state for an Agent/One-list grouping (copy read, no story seeds it), and the keyboard focus ring on the tab controls beyond one frame the design pass took.
