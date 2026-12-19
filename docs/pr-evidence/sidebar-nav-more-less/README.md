# Evidence: the navigation fold reads More / Less

Real Storybook renders of the real `SidebarNavigation` (expanded, ~260 px), before (`origin/main` `606c971c54`) and after.

| Frame | Shows |
|---|---|
| `before-closed-light.png` | Closed: reads "More". The after frame is pixel-identical (full-frame diff empty, light and dark). |
| `before-open-light.png` / `after-open-light.png` | Open: "More" before, "Less" after. Only the label pixels differ; the button stays 244x30 at the same place, the chevron still points up. |
| `compare-open-light-dark.png` | Open state, before vs after, light and dark (left of each pair is before). |
| `compare-ru.png`, `compare-ur-rtl.png` | Longest label (ru "Свернуть") fits; right-to-left mirrors correctly. |
| `compare-rail-tooltip.png` | The collapsed rail's button name flips too ("More destinations" / "Less destinations"). |
| `compare-hover-focus.png` | Hover and keyboard focus ring on the open button: unchanged. |

Not shown: an on-screen capture of the open state with a count on a hidden item (the real stories and tests cover it: the name stays "Less, 4 waiting").
