# Evidence: remove Search, New agent or team and Open agent from the chat toolbar

Real renders of the `Chat sidebar/Tags` Storybook stories (the real `ChatSidebar`), before at `a588e0788a` (`origin/main`) and after at the head of this PR. 1280x720 frames; the sidebar is 260 px unless the name says otherwise. No code or copy differs between a pair except the three controls.

What changed: the band above the list drew Search, View options, New agent or team and Open agent. It now draws View options alone, right-aligned, with no label. Everything below the band sits at the same pixel position before and after (the band keeps its height and margin).

| Pair | Before | After |
|---|---|---|
| Group by tag, light | `before-light.png` | `after-light.png` |
| Group by tag, dark | `before-dark.png` | `after-dark.png` |
| Group by time, light | `before-light-timemode.png` | `after-light-timemode.png` |
| Group by time, dark | `before-dark-timemode.png` | `after-dark-timemode.png` |
| 320 px, dark | `before-dark-320.png` | `after-dark-320.png` |
| 220 px, View options open, dark | `before-dark-220-viewoptions-open.png` | `after-dark-220-viewoptions-open.png` |

Also: `after-dark-220.png` (220 px), and `after-light-filter-open.png` / `after-dark-filter-open.png` (typing on a focused row opens the "Search chats and agents" field; the band is unchanged).

Where each removed control is still reached: Search through typing on any row, the palette chord, and the title-bar search button; New agent or team through the Agents and Teams heading buttons, the palette, and `/agents?create=agent|team`; Open agent through `@` in the palette.

Not shown: the keyboard focus ring (the background browser tab never matched `:focus-visible`); the button component is unchanged in this PR.
