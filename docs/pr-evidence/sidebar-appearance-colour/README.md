# Evidence: colour, row tag marks, clear tag headings and foldable headings

Real Storybook renders of the real sidebar and of the Settings preview at the head of this PR (the `Chat sidebar/*` and `Settings/Sidebar appearance` stories). Every new setting is off by default and the default sidebar is unchanged.

| Frame | Shows |
|---|---|
| `default-before-dark.png` / `default-after-dark.png`, `default-tags-before-dark.png` / `default-tags-after-dark.png` | The default sidebar before (`f88649bec7`) and after, same stories: identical apart from the live spinner (the design pass diffed every pixel) |
| `colourful-clear-tags-220-dark.png` | Colourful + Clear tag headings + Row dots "Unread + tag", 220 px: tag glyph, inset line, one calm hue per tag, a square mark beside each row |
| `themes-default-light.png`, `themes-default-dark.png`, `themes-warm-light.png`, `themes-cool-dark.png` | The Settings preview in four themes with Colourful on |
| `tag-marks-time-on-light.png`, `tag-marks-time-on-dark.png`, `tag-marks-time-off-dark.png` | The tag mark is a sharp 6 px square; the unread dot stays round. With "Time on rows" off both sit at the row's right edge, so shape (not colour) tells them apart |
| `tag-square-vs-unread-dot-12x.png` | Pixel model at 12x: the tag square next to the round unread dot in the same colour |
| `fold-hover-running-3x.png`, `fold-focus-older-3x.png` | Foldable headings: hover ground, left chevron, focus ring clear of the label |
| `settings-preview-default-dark.png` | The Settings preview at its defaults |

Colours: a tag's colour is its rank in the user's tag order (mod 8), drawn from OKLCH tokens that follow each theme's light or dark scheme. `scripts/check-sidebar-tag-contrast.mjs` (run by `scripts/sidebar-tag-colour.test.mjs`) measures 59 themes x 8 slots x 4 grounds: tag mark at least 3:1, tag name at least 4.5:1, plus distance floors from each theme's accent, warning and danger colours and from the section-heading colours.

Not shown: a story with a row that is both unread and tagged does not exist, so the unread dot beside a tag square is a pixel model (above) plus the real frames; the keyboard focus ring beyond the one frame shown.
